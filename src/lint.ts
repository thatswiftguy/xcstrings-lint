import { execFileSync } from 'node:child_process'
import { isAbsolute, join, posix } from 'node:path'
import { analyze, type AnalysisResult } from './core/analyze.js'
import { compareIssues, unifiedLanguages, type Comparison } from './core/compare.js'
import { ConfigError, createPathMatcher, loadConfig, type ResolvedConfig } from './core/config.js'
import { belowThreshold, type ThresholdShortfall } from './core/coverage.js'
import { legacyFileInfo } from './core/parse/strings.js'
import { isCatalogPath, scan, scanWorkingTree } from './core/scan.js'
import {
  BaseRefError,
  gitRevisionFiles,
  lfsPointers,
  resolveBaseRevision,
  sparseCheckoutExclusions,
  type BaseTarget,
} from './core/revision.js'
import { CatalogParseError, type Catalog, type Issue } from './core/types.js'
import type { ReportInput } from './report/model.js'

/**
 * What decides pass or fail.
 *
 * Both modes read the whole repository and report everything they find. The
 * only difference is the gate: `full` blocks on every problem, `ratchet` blocks
 * only on the ones this change introduced and shows the rest as context.
 */
export type Mode = 'full' | 'ratchet'

/**
 * What a warning from `lint()` is about. A `comparison` warning qualifies the
 * new/pre-existing split, so a report says it beside that split; a
 * `threshold` or `scan` one does not, and saying it there called an exact
 * comparison approximate. `scan` is a file in the working tree that is not
 * checked, though it matched.
 */
export type WarningTopic = 'comparison' | 'threshold' | 'scan'

export interface LintOptions {
  cwd: string
  /** Config file path. Relative paths resolve against `cwd`, not the process. */
  configPath: string
  /** True when the user named the config path, making "not found" fatal. */
  configExplicit?: boolean
  mode?: Mode
  /** Minimum coverage percent per language. Not applied in ratchet mode. Defaults to 100. */
  threshold?: number
  /**
   * True when the user set `threshold`, 100 included, rather than leaving it
   * at the default -- ratchet mode then warns that it is not applied.
   * Defaults to whether `threshold` was passed.
   */
  thresholdExplicit?: boolean
  /** Base branch to compare against, e.g. `main`. Shorthand for `base: { branch }`. */
  baseRef?: string | undefined
  /**
   * What to compare against, as the triggering event describes it -- see
   * `detectBaseRef`. Takes precedence over `baseRef`.
   */
  base?: BaseTarget | undefined
  /** Allow a git fetch when the base ref is missing. On in CI, off locally. */
  allowFetch?: boolean
  onNotice?: ((message: string) => void) | undefined
  /**
   * For something the reader should see, not just find in the log: a base
   * comparison that is only approximate, a threshold the mode does not
   * apply, or a matched file the scan does not check. `topic` says which.
   * Falls back to `onNotice`.
   */
  onWarning?: ((message: string, topic: WarningTopic) => void) | undefined
  /** Injected for tests; defaults to loading from disk. */
  config?: ResolvedConfig | undefined
}

export interface LintResult {
  report: ReportInput
  config: ResolvedConfig
  /**
   * Files that could not be read at all. Always fatal (exit 2): reporting 100%
   * coverage for a file we failed to parse would be worse than stopping.
   *
   * Files in the working tree, plus -- in ratchet mode only -- a file whose
   * copy on the base could not be read while head still has it: a
   * `BaseCatalogParseError`, see `unreadableOnBase`.
   */
  parseErrors: CatalogParseError[]
}

/**
 * The whole check, in one call.
 *
 * Kept separate from `main.ts` so the engine can be exercised without the
 * GitHub Actions runtime: every test drives this directly, and nothing in here
 * touches `@actions/core`.
 */
export function lint(options: LintOptions): LintResult {
  // Resolved against `cwd` so that scanning one directory does not silently
  // pick up a config file belonging to another.
  const configPath = isAbsolute(options.configPath)
    ? options.configPath
    : join(options.cwd, options.configPath)
  const config = options.config ?? loadConfig(configPath, options.configExplicit ?? false)
  const mode = options.mode ?? 'full'
  const threshold = options.threshold ?? 100

  const head = scanWorkingTree(options.cwd, config, {
    onNotice: options.onNotice,
    // A file left out -- English.lproj behind en.lproj, say -- is one its
    // author thinks is checked, so it is a warning, not a line in the log.
    // The base's scan stays silent: this change did not put the file there.
    onWarning: (message) => warnAbout(options)(message, 'scan'),
  })

  // Finding nothing is a configuration error, not a pass. A linter that reports
  // "every language is fully translated" because its globs match no files is
  // worse than one that is switched off, because it looks like it is working.
  if (head.matched.length === 0) {
    throw new ConfigError(
      `no catalog files matched. Searched for:\n` +
        config.paths.map((pattern) => `  - ${pattern}`).join('\n') +
        `\n\nCheck the "paths" option${config.source ? ` in ${config.source}` : ''}, or that the ` +
        'checkout ran before this step.',
    )
  }

  // Files that matched but cannot be catalogs: a .strings outside an .lproj
  // folder has no language. Alongside real catalogs, a stray one is worth a
  // line in the log; with nothing else, the run has read nothing at all,
  // which is the same failure as matching nothing -- a green check over
  // files it never parsed, a broken one included.
  const stray = head.matched.filter((path) => !isReadAsCatalog(path))
  if (head.catalogs.length === 0 && head.errors.length === 0) {
    throw new ConfigError(nothingToCheck(head.matched, stray, config))
  }
  if (stray.length > 0) {
    options.onNotice?.(
      `${stray.length} matched file(s) are not in a <language>.lproj folder, so they have no ` +
        `language and are not checked: ${listed(stray)}`,
    )
  }

  const sparse = sparseCheckoutExclusions(options.cwd)
  if (sparse) noticeSparseCheckout(sparse, config, options.onNotice)

  // Ratchet gates on what a change introduced, never on coverage (see
  // buildReport). A threshold set alongside it is a second gate the reader
  // expects and does not get, so say so where the run is read -- for an
  // explicit 100 as well, which is every string. The default is nobody's
  // request, so it says nothing.
  if (mode === 'ratchet' && (options.thresholdExplicit ?? options.threshold !== undefined)) {
    warnAbout(options)(
      `threshold ${threshold}% is not applied in ratchet mode, which blocks only on new ` +
        'issues. Use mode: full to gate on coverage.',
      'threshold',
    )
  }

  const baseline = resolveBaseline(options, config, mode, sparse)
  const languages = unifiedLanguages(head.catalogs, baseline?.scan.catalogs ?? [])
  const result = analyze(head.catalogs, config, { languages })

  // The base is held to its own languages, not the union: a language this
  // change adds has no backlog to inherit. Assessing the base against it gave
  // every one of its gaps a base twin, so a pull request adding Italian to one
  // key passed ratchet with the rest filed as "not introduced by this change".
  const moves = baseline ? movedCatalogs(baseline, head.catalogs, options) : undefined
  const comparison =
    baseline && moves
      ? compareIssues(result, analyze(baseline.scan.catalogs, config), {
          baseLabel: baseline.label,
          renames: moves.catalogs,
        })
      : undefined

  return {
    config,
    parseErrors: [...head.errors, ...unreadableOnBase(baseline, head.matched, moves)],
    report: buildReport(result, {
      config,
      mode,
      threshold,
      filesScanned: head.matched.length - stray.length,
      ...(comparison ? { comparison } : {}),
    }),
  }
}

interface Baseline {
  label: string
  scan: ReturnType<typeof scan>
}

/** `onWarning`, or `onNotice` for a caller that does not hear warnings apart. */
function warnAbout(options: LintOptions): (message: string, topic: WarningTopic) => void {
  return (message, topic) => {
    if (options.onWarning) options.onWarning(message, topic)
    else options.onNotice?.(message)
  }
}

/** A file the scan reads as (part of) a catalog, rather than skipping. */
function isReadAsCatalog(path: string): boolean {
  return path.endsWith('.xcstrings') || legacyFileInfo(path) !== undefined
}

function listed(paths: string[]): string {
  const more = paths.length > 10 ? `, and ${paths.length - 10} more` : ''
  return `${paths.slice(0, 10).join(', ')}${more}`
}

/** Why a scan that matched files has no catalog to check. */
function nothingToCheck(matched: string[], stray: string[], config: ResolvedConfig): string {
  const where = config.source ? ` in ${config.source}` : ''
  if (stray.length === matched.length) {
    return (
      `matched ${matched.length} file(s), but none is a catalog: .strings and .stringsdict ` +
      'files are only read from inside a <language>.lproj folder, such as ' +
      `de.lproj/Localizable.strings. Matched: ${listed(stray)}.\n\n` +
      `Check the "paths" option${where}.`
    )
  }
  return (
    `matched ${matched.length} catalog file(s), but no catalog was left to check: a legacy ` +
    "table whose source language's file is ignored is not checked at all.\n\n" +
    `Check the "ignore.files" option${where}.`
  )
}

/**
 * A catalog the working tree has that cannot be read on the base it is
 * compared against. The copy here may parse fine, so whatever reports it has
 * to say whose copy is broken, and `revision` says so without anyone having
 * to read the message.
 */
export class BaseCatalogParseError extends CatalogParseError {
  override readonly revision = 'base'

  constructor(file: string, message: string) {
    // No line: one would be the base copy's, and read as pointing at this one.
    super(file, message)
    this.name = 'BaseCatalogParseError'
  }
}

/**
 * Base files ratchet mode could not read, as errors that say the bad copy is
 * the base's.
 *
 * Ratchet stops on these rather than calling every issue in the file new: it
 * has nothing to compare the file with, and failing a change for a hundred
 * problems it did not introduce is the one thing it exists not to do. But the
 * file is broken on the base, not here -- the line is the base copy's, and the
 * copy here may parse fine -- so the message says so and carries no line.
 *
 * A file this change deleted is not one of them: nothing at head can look new
 * for want of it, and stopping would leave no way to merge the deletion. A
 * file it moved is, when its table moved with it: the moved table is compared
 * against the base's, where every key of the unreadable language reads as
 * missing, so any gap at head in that language would pass as pre-existing.
 * It is reported at the path head has.
 */
function unreadableOnBase(
  baseline: Baseline | undefined,
  headFiles: string[],
  moves: Moves | undefined,
): BaseCatalogParseError[] {
  if (!baseline) return []
  const atHead = new Set(headFiles)
  return baseline.scan.errors.flatMap((error) => {
    const file = atHead.has(error.file) ? error.file : movedWithTable(error.file, atHead, moves)
    if (file === undefined) return []
    const was = file === error.file ? '' : ` as ${error.file}`
    return [
      new BaseCatalogParseError(
        file,
        `unreadable at ${baseline.label}${was}, the base this change is compared against: ` +
          `${error.message}. Ratchet mode has nothing to compare this file with, so check ` +
          'the change that repairs it with mode: full.',
      ),
    ]
  })
}

/**
 * Where head has a base file this change moved with its table: the catalog
 * it belongs to is one `movedCatalogs` followed. Undefined otherwise: a file
 * moved out of its table is compared path by path, which errs towards
 * calling an issue new, and a table that no longer has its language at head
 * has nothing to mask.
 *
 * Git's pairing of the file first. But git pairs a file the change rewrote
 * as a deletion and an addition, while the rest of its table still pairs as
 * moved -- re-encoding a broken UTF-16 file as UTF-8 does it -- so the moved
 * table's file for the same language and kind stands in for it.
 */
function movedWithTable(
  file: string,
  atHead: Set<string>,
  moves: Moves | undefined,
): string | undefined {
  if (!moves) return undefined
  const to = moves.files.get(file)
  if (to !== undefined && atHead.has(to)) {
    const move = catalogMove(file, to)
    if (move?.to && moves.catalogs.get(move.from) === move.to) return to
  }
  const old = legacyFileInfo(file)
  if (!old) return undefined
  const table = moves.catalogs.get(posix.join(old.baseDir, `${old.table}.strings`))
  if (table === undefined) return undefined
  return [...atHead].find((path) => {
    const now = legacyFileInfo(path)
    return (
      now !== undefined &&
      posix.join(now.baseDir, `${now.table}.strings`) === table &&
      now.language === old.language &&
      now.extension === old.extension
    )
  })
}

/** What a change moved, from base path to head path. */
interface Moves {
  /** Catalogs: the comparison follows these. */
  catalogs: Map<string, string>
  /** Every catalog file git saw renamed, whether or not its catalog counts as moved. */
  files: Map<string, string>
}

/**
 * Where each catalog this change moved is now: base path -> head path.
 *
 * Moving a catalog, or a `Resources` tree of `.lproj` folders, into a package
 * changes no translation, but every issue in it changed path -- so ratchet
 * blocked a zero-line move on the file's whole backlog, and the comment listed
 * the same keys as new and as fixed. Git's own rename detection decides what
 * moved; the content still has to be the same catalog, which a path alone
 * cannot tell.
 *
 * Only a clean move counts: the old path is gone at head, the new one did not
 * exist at the base, and nothing else moved onto it. A copy, a split or a
 * merge of two catalogs is compared path by path as before, which errs
 * towards calling an issue new. If git cannot say, nothing is mapped.
 */
function movedCatalogs(baseline: Baseline, headCatalogs: Catalog[], options: LintOptions): Moves {
  const before = new Set(baseline.scan.catalogs.map((catalog) => catalog.path))
  const after = new Set(headCatalogs.map((catalog) => catalog.path))
  const moved = new Map<string, string>()
  const files = new Map<string, string>()
  // Nothing left the base's paths, so nothing can have moved: skip the diff.
  if ([...before].every((path) => after.has(path))) return { catalogs: moved, files }

  let output: string
  try {
    output = execFileSync(
      'git',
      [
        'diff',
        '--name-status',
        '-z',
        '--find-renames',
        '--diff-filter=R',
        // Paths relative to `cwd`, as both scans list them.
        '--relative',
        '--no-color',
        baseline.label,
        '--',
        '*.xcstrings',
        '*.strings',
        '*.stringsdict',
      ],
      {
        cwd: options.cwd,
        encoding: 'utf8',
        maxBuffer: Infinity,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim()
    const why = stderr ? ` (${stderr.split('\n').pop()})` : ''
    // A moved catalog's backlog now reads as new, so the split is approximate.
    warnAbout(options)(
      `could not tell which catalogs this change moved${why} -- ` +
        'the issues of a moved catalog are reported as new',
      'comparison',
    )
    return { catalogs: moved, files }
  }

  // `R<score> NUL <old> NUL <new> NUL`, per rename.
  const proposed = new Map<string, string | null>()
  const fields = output.split('\0')
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const from = fields[i + 1] ?? ''
    const to = fields[i + 2] ?? ''
    files.set(from, to)
    const move = catalogMove(from, to)
    if (!move) continue
    // Every file of a legacy table has to go to the same place, or the table
    // was split rather than moved.
    const known = proposed.get(move.from)
    proposed.set(move.from, known === undefined || known === move.to ? move.to : null)
  }

  const destinations = new Map<string, number>()
  for (const to of proposed.values()) {
    if (to !== null) destinations.set(to, (destinations.get(to) ?? 0) + 1)
  }
  for (const [from, to] of proposed) {
    if (to === null || destinations.get(to) !== 1) continue
    if (!before.has(from) || after.has(from) || before.has(to) || !after.has(to)) continue
    moved.set(from, to)
  }
  return { catalogs: moved, files }
}

/**
 * The catalog a renamed file belongs to, before and after. A legacy file is
 * part of a table whose path is synthetic -- the directory above its `.lproj`
 * -- so moving the file moves the table. Null `to` for a legacy file that also
 * changed language: that is not the same table somewhere else.
 */
function catalogMove(from: string, to: string): { from: string; to: string | null } | undefined {
  if (from.endsWith('.xcstrings')) return to.endsWith('.xcstrings') ? { from, to } : undefined
  const old = legacyFileInfo(from)
  const now = legacyFileInfo(to)
  if (!old || !now) return undefined
  return {
    from: posix.join(old.baseDir, `${old.table}.strings`),
    to: old.language === now.language ? posix.join(now.baseDir, `${now.table}.strings`) : null,
  }
}

/**
 * Say which catalogs a sparse checkout leaves unchecked. Scoping a monorepo
 * that way is reasonable, but "every catalog in the repository" is the promise,
 * so narrowing it must not happen silently.
 */
function noticeSparseCheckout(
  excluded: Set<string>,
  config: ResolvedConfig,
  onNotice: LintOptions['onNotice'],
): void {
  const matches = createPathMatcher(config)
  const catalogs = [...excluded].filter((path) => isCatalogPath(path) && matches(path)).sort()
  if (catalogs.length === 0) return
  const shown = catalogs.slice(0, 5).join(', ')
  const more = catalogs.length > 5 ? `, and ${catalogs.length - 5} more` : ''
  onNotice?.(
    `sparse checkout: ${catalogs.length} catalog file(s) outside the checkout are not checked ` +
      `(${shown}${more}). Use the "paths" option to scope the check explicitly.`,
  )
}

/**
 * Load the base revision, if there is one to load.
 *
 * In ratchet mode a missing base is fatal: without it there is nothing to
 * ratchet against and passing everything would be a lie. In full mode it never
 * fails the run -- the check still works, it just cannot say which problems are
 * new. A local run or a `schedule` event, with no base, degrades quietly; a
 * base the event names but this run cannot use gets a warning. A base with a
 * file that cannot be read is the same: in full mode it costs the split, never
 * the run.
 */
function resolveBaseline(
  options: LintOptions,
  config: ResolvedConfig,
  mode: Mode,
  sparse: Set<string> | undefined,
): Baseline | undefined {
  const base = options.base ?? (options.baseRef ? { branch: options.baseRef } : undefined)
  if (!base?.branch && !base?.commit) {
    if (mode === 'ratchet') throw new BaseRefError(noBase(base))
    return undefined
  }

  const warn = warnAbout(options)
  // Everything below warns about is a comparison that is only approximate.
  // Held until the comparison goes ahead: one dropped below leaves nothing for
  // them to qualify, and the report put "Approximate comparison: ... compares
  // against the tip" beside a run that compared against nothing.
  const approximate: string[] = []
  const { revision, problem } = resolveBaseRevision({
    cwd: options.cwd,
    base,
    allowFetch: options.allowFetch ?? false,
    onNotice: options.onNotice,
    onWarning: (message) => approximate.push(message),
  })

  const unavailable = (why: string | undefined): undefined => {
    // The log keeps them; the reader is told why there is no comparison instead.
    for (const message of approximate) options.onNotice?.(message)
    if (mode === 'ratchet') throw new BaseRefError(`Ratchet mode ${why}`)
    // A warning, not a notice: this run was given a base, so its reader
    // expects the split, and in the log alone a run that lost it looked the
    // same as one that never had a base.
    warn(`${why} -- reporting every issue without marking which are new`, 'comparison')
    return undefined
  }

  if (!revision) return unavailable(problem)

  // Part of the base this clone cannot read -- a submodule's commit, an LFS
  // object -- counts as new, so the comparison is approximate: said beside
  // the split, like the tip standing in for a merge base. LFS pointers are
  // said once for all of them; each warning takes an annotation slot.
  const pointers = new Set<string>()
  const files = gitRevisionFiles(revision, options.cwd, {
    allowFetch: options.allowFetch ?? false,
    onNotice: options.onNotice,
    onWarning: (message) => approximate.push(message),
    onLfsPointer: (path) => pointers.add(path),
    // The base is held to what the working tree could have, or everything
    // outside a sparse checkout reads as fixed by this change.
    exclude: sparse ? (path) => sparse.has(path) : undefined,
  })
  let scanned: ReturnType<typeof scan>
  try {
    scanned = scan(files, config)
  } catch (error) {
    // The revision resolved but its files could not even be listed.
    if (error instanceof BaseRefError) return unavailable(error.message)
    throw error
  }
  if (pointers.size > 0) approximate.push(lfsPointers([...pointers], revision))

  // Full mode blocks on every issue whatever the base says, so a broken file
  // there must not stop the run: that exited 2 on the very pull request that
  // repaired it, and again on the push that merged it. The whole split goes,
  // not just that file's, or everything in it would be labelled new.
  if (mode === 'full' && scanned.errors.length > 0) {
    const which = scanned.errors.map((error) => `${error.file} (${error.message})`).join('; ')
    return unavailable(
      `could not read ${scanned.errors.length} catalog file(s) at ${revision}, the base this ` +
        `change is compared against: ${which}`,
    )
  }
  for (const message of approximate) warn(message, 'comparison')
  return { label: revision, scan: scanned }
}

/**
 * Why ratchet mode cannot run without a base, and what to do instead. A push
 * that created its branch or tag is a push already, so "run it on push" --
 * the advice for an event with no base at all -- could not help it.
 */
function noBase(base: BaseTarget | undefined): string {
  if (base?.createdByPush) {
    return (
      'Ratchet mode needs a base to compare against, and this push has none: it created its ' +
      'branch or tag, so no commit came before it.\n\n' +
      'Run ratchet on `pull_request` or `merge_group`, limit its `push` trigger to branches that ' +
      'already exist (such as `branches: [main]`), or use the default `mode: full`.'
    )
  }
  return (
    'Ratchet mode needs a base to compare against, and this run has none.\n\n' +
    'Run it on `pull_request`, `merge_group` or `push`, or use the default `mode: full`.'
  )
}

export interface BuildReportOptions {
  config: ResolvedConfig
  mode: Mode
  threshold: number
  filesScanned: number
  comparison?: Comparison
}

/**
 * Turn an analysis into the shape all three report surfaces read.
 *
 * The verdict lives here and nowhere else. `passed` is the one thing the whole
 * action exists to decide, and having exactly one function compute it means the
 * comment, the summary and the exit code cannot disagree about it.
 */
export function buildReport(result: AnalysisResult, options: BuildReportOptions): ReportInput {
  const { comparison, mode } = options

  // Ratchet mode does not apply the coverage threshold. Adding ten translated
  // strings and one untranslated one moves the percentage *up* while shipping
  // an untranslated string, so a percentage is the wrong gate for "what did
  // this change do" -- the set difference is the whole point.
  const shortfalls =
    mode === 'ratchet'
      ? []
      : belowThreshold(result.coverage, options.threshold, {
          required: options.config.required,
          sourceLanguages: result.sourceLanguages,
        })

  const gated = mode === 'ratchet' && comparison ? comparison.newIssues : result.issues
  const blocking = gated.filter((issue) => issue.severity === 'error')
  const blockingSet = new Set(blocking)

  // Two partitions of the same list, and deliberately kept independent of each
  // other. "Does it block?" and "was it already there?" are different
  // questions, and every field below answers exactly one of them. An earlier
  // cut folded them together -- warnings meant "non-blocking and not
  // pre-existing" -- and the counts built on it were quietly wrong: a run with
  // six warnings the base also had reported zero warnings. Which bucket the
  // report *displays* something in is a rendering decision, made in
  // `carriedIssues` and `warningIssues`, never baked into the data.
  return {
    mode,
    // Coverage at threshold is not the whole story: a format-specifier mismatch
    // crashes at runtime while coverage still reads 100%.
    passed: shortfalls.length === 0 && blocking.length === 0,
    result,
    issues: result.issues,
    blocking,
    nonBlocking: result.issues.filter((issue) => !blockingSet.has(issue)),
    preExisting: comparison?.preExisting ?? [],
    newIssues: comparison?.newIssues ?? [],
    fixed: comparison?.fixed ?? [],
    ...(comparison ? { baseLabel: comparison.baseLabel } : {}),
    comparedToBase: comparison !== undefined,
    shortfalls,
    threshold: options.threshold,
    // The same list `belowThreshold` gated on above, so the report claims a
    // pass, and shows a threshold, only for the languages actually held to it.
    required: options.config.required,
    filesScanned: options.filesScanned,
  }
}

/** Process exit code for a completed run, before `fail: false` is applied. */
export function exitCodeFor(result: LintResult): 0 | 1 | 2 {
  if (result.parseErrors.length > 0) return 2
  return result.report.passed ? 0 : 1
}

export { BaseRefError }
export type { Issue, ThresholdShortfall }
