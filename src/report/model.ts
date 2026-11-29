import type { AnalysisResult } from '../core/analyze.js'
import type { ThresholdShortfall } from '../core/coverage.js'
import type { Mode } from '../lint.js'
import {
  ALL_ISSUE_CLASSES,
  STATE_ISSUE_CLASSES,
  type CatalogParseError,
  type Issue,
  type IssueClass,
} from '../core/types.js'

/** Everything the three reporting surfaces need, computed once by the caller. */
export interface ReportInput {
  mode: Mode
  passed: boolean
  result: AnalysisResult
  /** Every issue found at head. */
  issues: Issue[]
  /** The issues that decide pass or fail. */
  blocking: Issue[]
  /** Everything else found at head. Reported, never blocking. */
  nonBlocking: Issue[]
  /** Every issue the base branch has too, blocking or not. */
  preExisting: Issue[]
  /** Issues this change introduced, blocking or not. Empty with no base. */
  newIssues: Issue[]
  /** Issues the base had and head does not. Credit, never a gate. */
  fixed: Issue[]
  /** True when a base branch was resolved and the split above is meaningful. */
  comparedToBase: boolean
  /** Revision compared against, for display. */
  baseLabel?: string | undefined
  /**
   * Why that comparison is only approximate, as the base resolution warned --
   * no merge base in a shallow clone, so the base tip stood in for it. Every
   * "new" and "pre-existing" leans on it, so it is said beside them.
   *
   * Or, with `comparedToBase` false, why there is none: full mode was given a
   * base it could not use, and went on without the split.
   */
  baseCaveats?: string[] | undefined
  shortfalls: ThresholdShortfall[]
  threshold: number
  /**
   * The languages held to the threshold, as configured. Undefined holds every
   * target language to it. The rest are assessed and reported, never gated,
   * so a pass says nothing about them.
   */
  required?: string[] | undefined
  /** How many files the globs matched. */
  filesScanned: number
  /** Annotations the per-level cap discarded. */
  annotationsDropped?: number | undefined
}

/**
 * Catalog text reaches every surface -- keys, values quoted in messages, branch
 * names, file paths -- and keys in Apple catalogs are routinely the English
 * text itself: HTML for `NSAttributedString`, SwiftUI Markdown links, a support
 * `@handle`. Rendered raw, that text becomes live links, pings, closed
 * `<details>` and `<!--` comments that swallow the rest of the report. So none
 * of it is ever written into Markdown except through `code()` or `escapeText()`.
 */

/**
 * Line terminators as CommonMark and GFM see them. A lone `\r` ends a line just
 * as `\n` does, and splits a table row in two.
 */
const LINE_BREAKS = /\r\n|[\r\n\u2028\u2029]/g

/** Invisible, and enough to stop GitHub linking `@name` or `#123` after rendering. */
const JOINER = '\u200d'

/**
 * Inline code: the one context Markdown leaves alone -- no HTML, no links, no
 * mentions, no issue references -- so keys and paths go in one.
 *
 * The fence is one backtick longer than the longest run inside the value. A
 * fixed fence lets a value containing exactly that run close the span early,
 * and everything after it renders live.
 */
export function code(value: string): string {
  if (value === '') return '``'
  const text = value.replace(LINE_BREAKS, ' ')
  const longestRun = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(longestRun + 1)
  // A backtick against the fence would merge with it, and CommonMark strips one
  // space from each end when both ends are spaces. Padding keeps both intact.
  const pad =
    text.startsWith('`') || text.endsWith('`') || (/^ [^]* $/.test(text) && text.trim() !== '')
      ? ' '
      : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

/**
 * Catalog text as inert prose, for messages that quote keys and values in
 * running text.
 *
 * Backslash escapes alone are not enough on GitHub: mentions and issue
 * references are linked from the rendered text, after the escapes are gone, so
 * `\@octocat` still pings octocat. A zero-width joiner after the `@` or `#`
 * breaks the pattern without changing what a reader sees.
 */
export function escapeText(value: string): string {
  return value
    .replace(LINE_BREAKS, ' ')
    .replace(/[\\`*~[\]$]/g, '\\$&')
    .replace(/_/g, (match: string, offset: number, all: string) =>
      // `snake_case` cannot open emphasis, and escaping it would make every key
      // in a message harder to read in the raw `report` output.
      isWordChar(all[offset - 1]) && isWordChar(all[offset + 1]) ? match : '\\_',
    )
    .replace(/[&<>]/g, (char) => (char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;'))
    .replace(/@(?=[A-Za-z0-9])|#(?=\d)/g, `$&${JOINER}`)
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char)
}

export function percent(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`
}

export function table(headers: string[], rows: string[][]): string {
  // GFM splits a row on every unescaped pipe, inside code spans too, and turns
  // `\|` back into `|` before reading the cell. Escaping here rather than in
  // code() keeps a key in a list item reading exactly as it is.
  const cells = (row: string[]) => row.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')
  return [
    `| ${cells(headers)} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${cells(row)} |`),
  ].join('\n')
}

export function pluralise(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

/**
 * How many files could not be read, and how many of them only on the base.
 *
 * Ratchet mode stops on a file broken on the base while the copy here may
 * parse. Counted with the rest, "could not read 2 files" sent the author
 * looking in their change for a second broken file that is not there.
 */
export function unreadableCount(errors: CatalogParseError[], noun: string): string {
  const all = pluralise(errors.length, noun)
  const onBase = errors.filter((error) => error.revision === 'base').length
  if (onBase === 0) return all
  if (onBase === errors.length) return `${all} on the base`
  return `${all}, ${onBase} of them on the base`
}

/**
 * Cut Markdown this module rendered down to size, and keep it well formed.
 *
 * The last resort when re-rendering with fewer rows was not enough. A cut at an
 * arbitrary offset lands mid table row, mid code span, or inside an open
 * `<details>` -- which then swallows the notice saying anything was cut -- and
 * can split an emoji in half. So the cut is on a line boundary (nothing we
 * render spans lines: `code()` and `escapeText()` fold every line break), each
 * `<details>` left open is closed after a blank line that ends any table, and
 * `ending` -- the notice, and the comment's footer -- goes after all of it.
 *
 * `fits` measures in whatever unit the destination limits: characters for a
 * comment, UTF-8 bytes for the job summary.
 */
export function cutToFit(body: string, ending: string, fits: (text: string) => boolean): string {
  const lines = body.split('\n')
  const assemble = (count: number): string => {
    const kept = lines.slice(0, count)
    // Only our own tags start a line; catalog text inside one is escaped.
    let open = 0
    for (const line of kept) {
      if (line.startsWith('<details>')) open++
      else if (line === '</details>') open = Math.max(0, open - 1)
    }
    const text = kept.join('\n').trimEnd()
    return text === '' ? ending : `${text}${'\n\n</details>'.repeat(open)}\n\n${ending}`
  }

  // Most lines that fit. Closing tags make the length not quite monotonic in
  // the line count, so this can stop a line short -- never a line over.
  let low = 0
  let high = lines.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(assemble(mid))) low = mid
    else high = mid - 1
  }
  return assemble(low)
}

/**
 * How the two partitions turn into the sections a reader sees.
 *
 * `blocking` and `preExisting` overlap freely -- an old problem still blocks in
 * full mode -- so the display buckets are cut from the non-blocking list and
 * are guaranteed not to print the same issue twice.
 */

/** Non-blocking issues the base branch already had. */
export function carriedIssues(input: ReportInput): Issue[] {
  const preExisting = new Set(input.preExisting)
  return input.nonBlocking.filter((issue) => preExisting.has(issue))
}

/** Non-blocking issues this change is responsible for. */
export function warningIssues(input: ReportInput): Issue[] {
  const preExisting = new Set(input.preExisting)
  return input.nonBlocking.filter((issue) => !preExisting.has(issue))
}

/**
 * Blocking issues, by whether the base branch had them too.
 *
 * Full mode blocks on the backlog as well, so without this a change that adds
 * one gap to a catalog with fifty reads as fifty-one issues with nothing to say
 * which is the author's -- and past the row cap, their key may not be named at
 * all. The old ones still block, so they stay out of `carriedIssues`, whose
 * "not introduced by this change" would read as an excuse for a failure.
 */
export function blockingSplit(input: ReportInput): { introduced: Issue[]; carried: Issue[] } {
  if (!input.comparedToBase) return { introduced: input.blocking, carried: [] }
  const preExisting = new Set(input.preExisting)
  return {
    introduced: input.blocking.filter((issue) => !preExisting.has(issue)),
    carried: input.blocking.filter((issue) => preExisting.has(issue)),
  }
}

/**
 * How many warnings the change introduced. Zero without a base: then nothing
 * is known to be new, and the warnings are simply everything non-blocking.
 */
export function newWarningCount(input: ReportInput): number {
  return input.comparedToBase ? warningIssues(input).length : 0
}

/**
 * A line per reason the base comparison is approximate, or why there is none,
 * for under the verdict.
 *
 * The runner shows the same warning as an annotation, but the comment and the
 * summary are where the split is read, and they presented it as exact. A run
 * that was given a base and lost the split read just like one that never had
 * a base, so that says why too -- never as "approximate", which it is not.
 */
export function renderBaseCaveats(input: ReportInput): string[] {
  const label = input.comparedToBase ? 'Approximate comparison' : 'No base comparison'
  return (input.baseCaveats ?? []).map((caveat) => `> ⚠️ **${label}:** ${escapeText(caveat)}`)
}

/** Whether `language` is held to the threshold: every target is, unless `required` names some. */
export function isGated(input: ReportInput, language: string): boolean {
  return input.required === undefined || input.required.includes(language)
}

/**
 * What a passing run can say about coverage, worded once so the comment and
 * the summary cannot disagree. `where` goes after a claim about every string,
 * e.g. " across 2 files".
 *
 * A pass is not the same as complete. With a threshold under 100, or with
 * `missing` moved to warnOn, a run passes with strings still untranslated, and
 * "fully translated" would be a claim the coverage table -- and the Warnings
 * section -- contradicts. And with `required`, only those languages were held
 * to anything: a language outside it can sit at 50% on a passing run, so the
 * claim is about the required languages, never every language.
 */
export function passingCoverage(input: ReportInput, where = ''): string {
  const measured = Object.values(input.result.coverage)
  // Only source languages: nothing was measured, so "every language is fully
  // translated" would be true of nothing and read as a result.
  if (measured.length === 0) return `No target languages to check${where}.`
  const gated = measured.filter((coverage) => isGated(input, coverage.language))
  // Every required language is a source language, which a pass implies once
  // something was measured: a required language no catalog has falls short.
  if (gated.length === 0) return `No required language to check${where}.`

  const subject = input.required === undefined ? 'Every language' : 'Every required language'
  // Counts, not the rounded percentage, for the same reason the gate uses them.
  const lowest = gated
    .filter((coverage) => coverage.translated < coverage.translatable)
    .sort((a, b) => a.percent - b.percent || a.language.localeCompare(b.language))[0]
  if (!lowest) return `${subject} is fully translated${where}.`
  return (
    `${subject} meets the ${input.threshold}% threshold — ` +
    `the lowest is ${code(lowest.language)} at ${percent(lowest.percent)}.`
  )
}

export interface CoverageRow {
  language: string
  percent: number
  translated: number
  translatable: number
  errors: number
}

export function coverageRows(input: ReportInput): CoverageRow[] {
  const errorsByLanguage = new Map<string, number>()
  for (const issue of input.blocking) {
    if (!issue.language) continue
    errorsByLanguage.set(issue.language, (errorsByLanguage.get(issue.language) ?? 0) + 1)
  }

  return input.result.languages.map((language) => {
    const coverage = input.result.coverage[language]
    return {
      language,
      percent: coverage?.percent ?? 0,
      translated: coverage?.translated ?? 0,
      translatable: coverage?.translatable ?? 0,
      errors: errorsByLanguage.get(language) ?? 0,
    }
  })
}

/**
 * Every target language's standing coverage, and whether it was held to the
 * threshold.
 *
 * Only a language the gate compared gets a threshold and a verdict. Ratchet
 * mode compares none -- it gates on new issues -- so a `✓` beside "100%" on a
 * language at 50% claimed a check that never ran; the columns go, and a line
 * says why. A language outside `required` is reported but never gated, so it
 * reads "not gated" rather than a tick beside a threshold it is below.
 */
export function renderCoverageTable(input: ReportInput): string {
  const rows = coverageRows(input)
  if (rows.length === 0) return '_No target languages found._'

  const standing = (row: CoverageRow) => [
    code(row.language),
    percent(row.percent),
    `${row.translated} / ${row.translatable}`,
  ]
  if (input.mode === 'ratchet') {
    return [
      table(['Language', 'Coverage', 'Translated'], rows.map(standing)),
      '_Not gated: ratchet mode blocks on new issues, not on coverage._',
    ].join('\n\n')
  }

  const shortfalls = new Set(input.shortfalls.map((shortfall) => shortfall.language))
  return table(
    ['Language', 'Coverage', 'Translated', 'Threshold', 'Status'],
    rows.map((row) => {
      if (!isGated(input, row.language)) return [...standing(row), '—', 'not gated']
      return [
        ...standing(row),
        // As configured, as the comment quotes it: percent() rounds to one
        // place, and 99.95 read as a tick against "100.0%".
        `${input.threshold}%`,
        shortfalls.has(row.language) ? '✕ below' : '✓',
      ]
    }),
  )
}

/** Section headings. */
export const CLASS_LABELS: Record<IssueClass, string> = {
  missing: 'Missing translations',
  empty: 'Empty values',
  new: 'Untranslated (new)',
  needsReview: 'Needs review',
  stale: 'Stale keys',
  formatSpecifier: 'Format specifier mismatches',
  pluralCoverage: 'Incomplete plural coverage',
  identicalToSource: 'Identical to the source string',
  duplicateKey: 'Duplicate keys',
  duplicateValue: 'Duplicate source strings',
  orphanKey: 'Orphan keys',
}

/** Short forms, so the summary table stays narrow enough to scan. */
const CLASS_COLUMNS: Record<IssueClass, string> = {
  missing: 'Missing',
  empty: 'Empty',
  new: 'New',
  needsReview: 'Review',
  stale: 'Stale',
  formatSpecifier: 'Format',
  pluralCoverage: 'Plurals',
  identicalToSource: 'Same as source',
  duplicateKey: 'Dup key',
  duplicateValue: 'Dup text',
  orphanKey: 'Orphan',
}

/** Beyond this many codes in one cell, list a few and count the rest. */
const MAX_LANGUAGES_PER_CELL = 8

export interface LanguageGroup {
  languages: string[]
  counts: Record<IssueClass, number>
  total: number
}

/**
 * Group languages that have exactly the same issue counts onto one row.
 *
 * A project shipping eight locales usually breaks all of them the same way, so
 * eight near-identical rows is eight times the reading for the same fact. One
 * row saying `de, es, fr, it, ja, ko, pt-BR, zh-Hans -- 3 missing` is the
 * finding; the per-language split only matters when it actually differs.
 *
 * `languages` are the targets. A source language gets rows of its own, never
 * a share of a target's: an empty English string is fixed in the source, not
 * by a translator, and `de, en` read as two languages being translated.
 */
export function groupLanguagesByIssues(languages: string[], issues: Issue[]): LanguageGroup[] {
  const empty = (): Record<IssueClass, number> =>
    Object.fromEntries(ALL_ISSUE_CLASSES.map((c) => [c, 0])) as Record<IssueClass, number>

  const perLanguage = new Map<string, Record<IssueClass, number>>(
    languages.map((language) => [language, empty()]),
  )
  for (const issue of issues) {
    if (!issue.language) continue
    let counts = perLanguage.get(issue.language)
    if (!counts) {
      // Not a target, so a source language -- but a key declared twice in
      // en.lproj, or an English plural without `one`, is still a problem in
      // en, and dropping it here made the totals disagree with the headline.
      counts = empty()
      perLanguage.set(issue.language, counts)
    }
    counts[issue.class]++
  }

  const targets = new Set(languages)
  const grouped = new Map<string, LanguageGroup>()
  for (const [language, counts] of perLanguage) {
    const key = JSON.stringify([targets.has(language), counts])
    const existing = grouped.get(key)
    if (existing) existing.languages.push(language)
    else {
      grouped.set(key, {
        languages: [language],
        counts,
        total: Object.values(counts).reduce((a, b) => a + b, 0),
      })
    }
  }

  return [...grouped.values()]
    .map((group) => ({ ...group, languages: group.languages.sort() }))
    .sort((a, b) => b.total - a.total || (a.languages[0] ?? '').localeCompare(b.languages[0] ?? ''))
}

/**
 * `de, fr, ja`, or `all 12 languages` when the cell covers every target.
 *
 * Any other language is a source language -- an empty English string, an
 * English plural with a broken specifier -- and is named after the targets
 * and marked as the source. Counted among them, `de, en` in a de/fr project
 * read as "all 2 languages" with fr fully translated.
 */
export function renderLanguageCell(
  languages: string[],
  targets: readonly string[],
  max = MAX_LANGUAGES_PER_CELL,
): string {
  if (languages.length === 0) return '—'
  const isTarget = new Set(targets)
  const unique = [...new Set(languages)]
  const translated = unique.filter((language) => isTarget.has(language))
  const sources = unique
    .filter((language) => !isTarget.has(language))
    .map((language) => `${code(language)} (source)`)

  let named: string
  if (targets.length > 1 && translated.length === targets.length) {
    named = `all ${targets.length} languages`
  } else if (translated.length > max) {
    named = `${translated.slice(0, max).map(code).join(', ')} +${translated.length - max} more`
  } else {
    named = translated.map(code).join(', ')
  }
  return [named, ...sources].filter(Boolean).join(', ')
}

/**
 * Counts per language group, with a column only for the classes that actually
 * occurred. Percentages are deliberately absent: "2 missing" is something a
 * reviewer can act on, "98.8%" is not.
 */
export function renderLanguageTable(languages: string[], issues: Issue[]): string {
  // Languages with nothing wrong are dropped: this is a table of problems, and
  // a row of dashes saying "nothing here" is a line of reading for no finding.
  const groups = groupLanguagesByIssues(languages, issues).filter((group) => group.total > 0)
  if (groups.length === 0) return ''

  const classes = ALL_ISSUE_CLASSES.filter((c) => groups.some((g) => g.counts[c] > 0))
  if (classes.length === 0) return ''

  const headers = ['Languages', ...classes.map((c) => CLASS_COLUMNS[c]), 'Total']
  const rows = groups.map((group) => [
    renderLanguageCell(group.languages, languages),
    ...classes.map((c) => (group.counts[c] === 0 ? '—' : String(group.counts[c]))),
    group.total === 0 ? '✓ clean' : `**${group.total}**`,
  ])
  const rendered = table(headers, rows)

  // A duplicate key or a stale key belongs to no language, so it has no row.
  // Say so, or the table totals come up short of the headline count.
  const unscoped = issues.filter((issue) => !issue.language)
  if (unscoped.length === 0) return rendered
  const labels = [...new Set(unscoped.map((issue) => CLASS_LABELS[issue.class]))]
  return `${rendered}\n\n_+ ${pluralise(unscoped.length, 'issue')} not tied to a language (${labels.join(', ')})._`
}

/**
 * One collapsed block per issue class, naming the keys involved.
 *
 * Split by class rather than one flat list because the classes need different
 * fixes: a missing key needs a translator, a format specifier mismatch needs a
 * developer, and mixing them buries the second in the first.
 */
export interface KeySectionOptions {
  /**
   * Wrap each class in its own `<details>`. Turn this off when the sections
   * already sit inside one -- GitHub renders nested `<details>` but it reads
   * like a filing cabinet inside a filing cabinet.
   */
  collapsed?: boolean
  /** Said after each section's count, e.g. "new in this change". */
  note?: string | undefined
  /**
   * Name the catalog on every row. Decided once for the whole report -- see
   * `showsCatalogs` -- because a class whose rows all come from one catalog
   * says nothing about *which* one when the repository has several.
   */
  showCatalog?: boolean | undefined
  /**
   * Add each structural issue's `detail` -- the source string, the plural
   * categories it has, where a duplicate was first declared -- to its line.
   * Context for the summary; the comment stays compact. The branch a state
   * issue is about is not optional: it is shown either way.
   */
  details?: boolean | undefined
  /**
   * Name every language a key is missing from, rather than the first few and
   * "+4 more". The summary is the complete record; the comment is a glance.
   */
  allLanguages?: boolean | undefined
  /** Where the rows a section leaves out can be found, e.g. "see the job summary". */
  overflowHint?: string | undefined
}

/** What every row renderer needs to know, settled once per section list. */
interface RowOptions {
  showCatalog: boolean
  details: boolean
  maxLanguages: number
  overflowHint: string
}

/**
 * Whether rows need to say which catalog they are in: whenever there is more
 * than one. An app and its widget extension routinely share literal keys like
 * "Cancel", and a row naming only the key sends the reviewer to the wrong file.
 */
export function showsCatalogs(input: ReportInput): boolean {
  return input.result.catalogs.length > 1
}

export function renderKeySections(
  issues: Issue[],
  languages: string[],
  maxRows: number,
  options: KeySectionOptions = {},
): string[] {
  const collapsed = options.collapsed ?? true
  const note = options.note ? ` — ${options.note}` : ''
  const rowOptions: RowOptions = {
    // A list of fixed issues can still span catalogs the head no longer has.
    showCatalog: options.showCatalog || new Set(issues.map((issue) => issue.catalog)).size > 1,
    details: options.details ?? false,
    maxLanguages: options.allLanguages ? Number.POSITIVE_INFINITY : MAX_LANGUAGES_PER_CELL,
    overflowHint: options.overflowHint ? ` — ${options.overflowHint}` : '',
  }
  const sections: string[] = []

  for (const issueClass of ALL_ISSUE_CLASSES) {
    const forClass = issues.filter((issue) => issue.class === issueClass)
    if (forClass.length === 0) continue

    const body = (STATE_ISSUE_CLASSES as readonly string[]).includes(issueClass)
      ? renderKeyTable(forClass, languages, maxRows, rowOptions)
      : renderMessageList(forClass, maxRows, rowOptions)

    sections.push(
      collapsed
        ? [
            `<details><summary><b>${CLASS_LABELS[issueClass]}</b> · ${forClass.length}${note}</summary>`,
            '',
            body,
            '',
            '</details>',
          ].join('\n')
        : [`**${CLASS_LABELS[issueClass]}** · ${forClass.length}${note}`, '', body].join('\n'),
    )
  }

  return sections
}

/**
 * A language table and then every class section, flat, for a block that is
 * already collapsed as a whole.
 *
 * The blank lines between the parts are load-bearing. A GFM table runs until a
 * blank line, so a class heading glued to the row above it renders as one more
 * row of that table, and after a list it becomes part of the last bullet. Both
 * surfaces render through here so neither can drop them again.
 */
export function renderIssueBreakdown(
  issues: Issue[],
  languages: string[],
  maxRows: number,
  options: Omit<KeySectionOptions, 'collapsed'> = {},
): string {
  return [
    renderLanguageTable(languages, issues),
    ...renderKeySections(issues, languages, maxRows, { ...options, collapsed: false }),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * Key -> the languages it is missing from, so each key appears once.
 *
 * Once per branch, when the issue names one. A plural or device variation can
 * be half translated, and "`pl` is missing" sends a reviewer to a catalog where
 * pl plainly has a translation -- what it lacks is `plural.one`. Languages that
 * lack the same branch still share a row.
 */
function renderKeyTable(
  issues: Issue[],
  languages: string[],
  maxRows: number,
  options: RowOptions,
): string {
  interface Row {
    catalog: string
    key: string
    detail: string
    languages: string[]
  }
  const rows = new Map<string, Row>()
  for (const issue of issues) {
    const detail = issue.detail ?? ''
    const id = JSON.stringify([issue.catalog, issue.key, detail])
    let row = rows.get(id)
    if (!row) {
      row = { catalog: issue.catalog, key: issue.key, detail, languages: [] }
      rows.set(id, row)
    }
    if (issue.language) row.languages.push(issue.language)
  }

  const all = [...rows.values()]
  // Widest blast radius first: a key missing everywhere matters more than one
  // missing in a single locale.
  all.sort(
    (a, b) =>
      b.languages.length - a.languages.length ||
      a.key.localeCompare(b.key) ||
      a.detail.localeCompare(b.detail),
  )

  const showDetail = all.some((row) => row.detail !== '')
  const shown = all.slice(0, maxRows)
  const headers = [
    ...(options.showCatalog ? ['Catalog'] : []),
    'Key',
    'Languages',
    ...(showDetail ? ['Detail'] : []),
  ]
  const body = shown.map((row) => [
    ...(options.showCatalog ? [code(row.catalog)] : []),
    code(row.key),
    renderLanguageCell(row.languages.sort(), languages, options.maxLanguages),
    ...(showDetail ? [row.detail === '' ? '—' : escapeText(clip(row.detail))] : []),
  ])

  const hidden = all.length - shown.length
  const more = overflowLine(hidden, shown.length, showDetail ? 'row' : 'key', options.overflowHint)
  if (shown.length === 0) return more
  const rendered = table(headers, body)
  return more ? `${rendered}\n\n${more}` : rendered
}

/** "+ 3 more keys", or, when a size budget left no room for any, "3 keys not listed". */
function overflowLine(hidden: number, shown: number, noun: string, hint: string): string {
  if (hidden === 0) return ''
  return shown === 0
    ? `_${pluralise(hidden, noun)} not listed${hint}._`
    : `_+ ${pluralise(hidden, `more ${noun}`)}${hint}._`
}

/** Structural issues carry a specific message, so they read better as a list. */
function renderMessageList(issues: Issue[], maxRows: number, options: RowOptions): string {
  const shown = issues.slice(0, maxRows)
  // The issue's own file rather than the catalog: for a legacy table that is
  // the one .lproj file a reviewer has to open, not the table's synthetic name.
  const where = (issue: Issue) => (options.showCatalog ? ` in ${code(issue.loc.file)}` : '')
  const extra = (issue: Issue) =>
    // State messages already end in their detail; saying it twice helps nobody.
    options.details && issue.detail && !issue.message.includes(issue.detail)
      ? ` (${escapeText(clip(issue.detail))})`
      : ''
  const lines = shown.map(
    (issue) => `- ${code(issue.key)}${where(issue)} — ${escapeText(issue.message)}${extra(issue)}`,
  )
  const more = overflowLine(issues.length - shown.length, shown.length, 'issue', options.overflowHint)
  if (more) lines.push('', more)
  return lines.join('\n').trimStart()
}

/** Longest detail worth quoting. Some quote a whole source string. */
const MAX_DETAIL_LENGTH = 120

/** Shorten by code point, so an emoji at the cut is not split in half. */
function clip(text: string, max = MAX_DETAIL_LENGTH): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}
