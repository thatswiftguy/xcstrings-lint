import { readFileSync } from 'node:fs'
import { parse as parseYaml, YAMLParseError } from 'yaml'
import picomatch from 'picomatch'
import { z } from 'zod'
import { canonicalLanguage } from './language.js'
import {
  ALL_ISSUE_CLASSES,
  STATE_ISSUE_CLASSES,
  type IssueClass,
  type Severity,
  type StateIssueClass,
} from './types.js'

/** Anything the user got wrong. Always exit code 2, never a stack trace. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export const DEFAULT_CONFIG_PATH = '.xcstrings-lint.yml'

const DEFAULT_PATHS = ['**/*.xcstrings', '**/*.strings', '**/*.stringsdict']

/**
 * Applied on top of whatever the user lists. These directories hold vendored or
 * derived copies of catalogs; reporting them is always noise.
 *
 * A `.framework` or `.xcframework` is always a build product: its tables are
 * compiled (binary on iOS) and its languages are the vendor's, not the app's.
 * `.bundle` is deliberately not here -- `Settings.bundle` and hand-made
 * resource bundles hold source tables people translate, and nothing a user
 * writes can take an entry off this list again.
 */
const ALWAYS_IGNORED_FILES = [
  '**/node_modules/**',
  '**/Pods/**',
  '**/Carthage/**',
  '**/.build/**',
  '**/DerivedData/**',
  '**/.git/**',
  '**/*.framework/**',
  '**/*.xcframework/**',
]

const DEFAULT_FAIL_ON: StateIssueClass[] = ['missing', 'empty', 'new']
const DEFAULT_WARN_ON: StateIssueClass[] = ['needsReview', 'stale']

/**
 * Severity of each non-state check when the user says nothing.
 *
 * `duplicateKeys` fails: a key declared twice means one of the two definitions
 * is silently discarded by Xcode, so whatever it said is already lost.
 * `identicalToSource` is off, because "Cancel" is a legitimate translation into
 * a dozen languages and a check that cries wolf gets the whole tool switched
 * off. It is one line to enable when a project wants it.
 */
const DEFAULT_CHECK_SEVERITY = {
  formatSpecifier: 'error',
  pluralCoverage: 'warn',
  duplicateKey: 'error',
  duplicateValue: 'warn',
  orphanKey: 'warn',
  identicalToSource: 'off',
} as const satisfies Partial<Record<IssueClass, Severity>>

const severitySchema = z.enum(['error', 'warn', 'off'])
const stateClassSchema = z.enum(['missing', 'empty', 'new', 'needsReview', 'stale'])

const nonEmptyString = z.string().min(1, 'must not be empty')

/**
 * A glob relative to the repository root.
 *
 * Config is read from the branch under test, so a glob that climbs out of the
 * checkout would let a pull request point the check at catalogs elsewhere on
 * the runner and print their keys in its own comment. An absolute glob was no
 * better: it matched, then every read missed, and the run reported a green
 * "fully translated" for files it never opened. Neither has a legitimate use --
 * the action always runs from the repository root.
 *
 * This is the readable first line of defence. Brace expansion can still spell
 * `..` without the segment, so the working tree listing checks every path it
 * resolves as well.
 */
const repoGlob = nonEmptyString.superRefine((pattern, context) => {
  const glob = pattern.startsWith('!') ? pattern.slice(1) : pattern
  if (/^(?:[\\/]|[A-Za-z]:[\\/])/.test(glob)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'must be relative to the repository root, not an absolute path',
    })
  } else if (glob.split(/[\\/]/).includes('..')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'must stay inside the repository; ".." is not allowed',
    })
  }
})

const fileSchema = z
  .object({
    paths: z
      .array(repoGlob)
      .min(1, 'must list at least one glob')
      // Negated entries only take files away; with nothing else listed, the
      // check would match nothing at all.
      .refine((paths) => paths.length === 0 || paths.some((pattern) => !pattern.startsWith('!')), {
        message: 'must list at least one glob that is not negated with "!"',
      })
      .optional(),
    sourceLanguage: nonEmptyString.optional(),
    // Empty would gate nothing and still pass every run; leaving the option
    // out is how to gate every language found.
    required: z
      .array(nonEmptyString)
      .min(1, 'must list at least one language (leave it out to gate every language found)')
      .optional(),
    failOn: z.array(stateClassSchema).optional(),
    warnOn: z.array(stateClassSchema).optional(),
    ignore: z
      .object({
        keys: z.array(z.string()).optional(),
        patterns: z.array(nonEmptyString).optional(),
        files: z
          .array(
            // A negated ignore would un-ignore everything it does not name.
            repoGlob.refine((pattern) => !pattern.startsWith('!'), {
              message: 'cannot be negated with "!"; list only what to skip',
            }),
          )
          .optional(),
      })
      .strict()
      .optional(),
    formatSpecifiers: severitySchema.optional(),
    pluralCoverage: severitySchema.optional(),
    duplicateKeys: severitySchema.optional(),
    duplicateValues: severitySchema.optional(),
    orphanKeys: severitySchema.optional(),
    identicalToSource: severitySchema.optional(),
  })
  .strict()

export type ConfigFile = z.infer<typeof fileSchema>

export interface ResolvedConfig {
  paths: string[]
  /** Overrides each catalog's own `sourceLanguage` when set. */
  sourceLanguage?: string
  /**
   * Languages whose problems fail the run, and that are held to the
   * threshold. Every language found is still checked: outside this list its
   * issues are reported as warnings. Undefined means every language gates.
   */
  required?: string[]
  severity: Record<IssueClass, Severity>
  ignoreKeys: string[]
  ignoreKeyPatterns: string[]
  ignoreFiles: string[]
  /** Where this came from, for error messages. Undefined when defaulted. */
  source?: string
}

export function defaultConfig(): ResolvedConfig {
  return resolve({})
}

/**
 * Load and validate a config file.
 *
 * A missing file is not an error -- zero-config is a supported way to run. Only
 * an unreadable or invalid file is.
 *
 * @param path     path to the YAML file
 * @param explicit true when the user named this path, so "not found" is fatal
 */
export function loadConfig(path: string, explicit = false): ResolvedConfig {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' && !explicit) return defaultConfig()
    if (code === 'ENOENT') throw new ConfigError(`config file not found: ${path}`)
    throw new ConfigError(`could not read config file ${path}: ${(error as Error).message}`)
  }
  return parseConfig(text, path)
}

export function parseConfig(text: string, path = DEFAULT_CONFIG_PATH): ResolvedConfig {
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const line = error.linePos?.[0]?.line
      const where = line === undefined ? '' : ` (line ${line})`
      // yaml repeats "at line N, column M" in the message; we already say it.
      const detail = (error.message.split('\n')[0] ?? error.message).replace(
        / at line \d+, column \d+:?$/,
        '',
      )
      throw new ConfigError(`${path}: invalid YAML${where}: ${detail}`)
    }
    throw new ConfigError(`${path}: invalid YAML: ${(error as Error).message}`)
  }

  // An empty file parses to null. That is a legitimate "use the defaults".
  if (raw === null || raw === undefined) return { ...resolve({}), source: path }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError(
      `${path}: expected the file to contain a mapping of options, found ${
        Array.isArray(raw) ? 'a list' : typeof raw
      }`,
    )
  }

  // reportInput: formatIssues names the value that was rejected.
  const result = fileSchema.safeParse(raw, { reportInput: true })
  if (!result.success) throw new ConfigError(formatIssues(path, result.error))

  const config = result.data
  const overlap = (config.failOn ?? []).filter((c) => (config.warnOn ?? []).includes(c))
  if (overlap.length > 0) {
    throw new ConfigError(
      `${path}: ${overlap.map((c) => `"${c}"`).join(', ')} listed in both failOn and warnOn -- pick one`,
    )
  }

  return { ...resolve(config), source: path }
}

/** Options that are configured at the top level, not inside failOn/warnOn. */
const TOP_LEVEL_CHECKS = [
  'formatSpecifiers',
  'pluralCoverage',
  'duplicateKeys',
  'duplicateValues',
  'orphanKeys',
  'identicalToSource',
]

/**
 * The two mistakes people actually make, a misspelled value or a misspelled
 * key, are worded here rather than by zod, so the message does not change
 * with a zod upgrade. zod 4's own enum message also no longer says what it
 * received, and the received value is what shows the typo.
 */
function formatIssues(path: string, error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join('.') : '(root)'
    let message = issue.message

    if (issue.code === 'invalid_value') {
      const received = issue.input
      // Point people at the right knob instead of just rejecting the value.
      if (
        (where.startsWith('failOn') || where.startsWith('warnOn')) &&
        typeof received === 'string' &&
        TOP_LEVEL_CHECKS.includes(received)
      ) {
        message = `"${received}" is configured with the top-level "${received}:" option, not in ${where.split('.')[0]}`
      } else {
        const allowed = issue.values.map((value) => `'${String(value)}'`).join(' | ')
        message = `Invalid enum value. Expected ${allowed}, received ${describeReceived(received)}`
      }
    } else if (issue.code === 'unrecognized_keys') {
      message = `Unrecognized key(s) in object: ${issue.keys.map((key) => `'${key}'`).join(', ')}`
    }
    return `  - ${where}: ${message}`
  })
  return `${path}: invalid configuration\n${lines.join('\n')}`
}

/** A string is quoted back as written; anything else is named by its type. */
function describeReceived(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function resolve(config: ConfigFile): ResolvedConfig {
  // An explicit list replaces the default outright, so `failOn: [missing]`
  // genuinely means "only missing fails" rather than "missing plus the usual".
  // A class named in an explicit warnOn leaves the *default* failOn, though:
  // `warnOn: [missing]` on its own is a request to warn on missing, and it
  // used to leave missing blocking without a word. The other way round needs
  // nothing, because failOn is consulted first.
  const warnOn = config.warnOn ?? DEFAULT_WARN_ON
  const failOn =
    config.failOn ?? DEFAULT_FAIL_ON.filter((issueClass) => !config.warnOn?.includes(issueClass))

  const severity = Object.fromEntries(
    ALL_ISSUE_CLASSES.map((issueClass) => [issueClass, 'off' as Severity]),
  ) as Record<IssueClass, Severity>

  for (const issueClass of STATE_ISSUE_CLASSES) {
    if (failOn.includes(issueClass)) severity[issueClass] = 'error'
    else if (warnOn.includes(issueClass)) severity[issueClass] = 'warn'
  }

  severity.formatSpecifier = config.formatSpecifiers ?? DEFAULT_CHECK_SEVERITY.formatSpecifier
  severity.pluralCoverage = config.pluralCoverage ?? DEFAULT_CHECK_SEVERITY.pluralCoverage
  severity.duplicateKey = config.duplicateKeys ?? DEFAULT_CHECK_SEVERITY.duplicateKey
  severity.duplicateValue = config.duplicateValues ?? DEFAULT_CHECK_SEVERITY.duplicateValue
  severity.orphanKey = config.orphanKeys ?? DEFAULT_CHECK_SEVERITY.orphanKey
  severity.identicalToSource = config.identicalToSource ?? DEFAULT_CHECK_SEVERITY.identicalToSource

  return {
    paths: config.paths ?? DEFAULT_PATHS,
    // Spelled as the parsers spell them, so `required: [pt_BR]` matches the
    // `pt-BR` a String Catalog writes.
    ...(config.sourceLanguage === undefined
      ? {}
      : { sourceLanguage: canonicalLanguage(config.sourceLanguage) }),
    ...(config.required === undefined
      ? {}
      : { required: [...new Set(config.required.map(canonicalLanguage))] }),
    severity,
    ignoreKeys: config.ignore?.keys ?? [],
    ignoreKeyPatterns: config.ignore?.patterns ?? [],
    ignoreFiles: [...ALWAYS_IGNORED_FILES, ...(config.ignore?.files ?? [])],
  }
}

export interface IgnoreMatchers {
  ignoresKey: (key: string) => boolean
  ignoresFile: (path: string) => boolean
}

/**
 * Compile the ignore lists once.
 *
 * Key patterns are globs, not regexes -- `debug_*` is what a user writes and
 * expects to work, and using one syntax for both key and file patterns means
 * there is only one thing to learn.
 *
 * The syntax is shared, the path model is not. A key is not a path, and keys
 * such as `debug_menu/title` or "Yes/No" are common, so in a key pattern `*`
 * matches any run of characters, `/` included. Path mode let `debug_*` skip
 * `debug_flags` and keep reporting `debug_menu/title`.
 *
 * Line breaks included, too: a String Catalog key is often the English text
 * itself, "Welcome!\nTap to start" among them. Bash mode compiles `*` to a
 * `.`-based regex, and without the `s` flag `.` stops at a line terminator,
 * so `Welcome*` left that key reported.
 */
export function createIgnoreMatchers(config: ResolvedConfig): IgnoreMatchers {
  const exactKeys = new Set(config.ignoreKeys)
  const keyMatcher =
    config.ignoreKeyPatterns.length > 0
      ? picomatch(config.ignoreKeyPatterns, { dot: true, bash: true, flags: 's' })
      : undefined
  const fileMatcher = matchesOrUnder(config.ignoreFiles.map(normalizeGlob))

  return {
    ignoresKey: (key) => exactKeys.has(key) || (keyMatcher?.(key) ?? false),
    ignoresFile: (path) => fileMatcher(stripDotSlash(path)),
  }
}

/**
 * The directories every walk of the working tree skips outright. Exported so
 * the walk can prune them without also pruning the user's own `ignore.files`,
 * which have to stay visible to the shared path filter (see `createPathFilter`).
 */
export const ALWAYS_IGNORED: readonly string[] = ALWAYS_IGNORED_FILES

/**
 * `./App/**` and `App/**` name the same files, and so do `Tests/` and `Tests`.
 * Paths come back from git and from the file system with neither the prefix
 * nor the slash, so a pattern that keeps them silently matches nothing.
 */
function normalizeGlob(pattern: string): string {
  let glob = pattern
  while (glob.startsWith('./')) glob = glob.slice(2)
  while (glob.length > 1 && glob.endsWith('/')) glob = glob.slice(0, -1)
  return glob
}

function stripDotSlash(path: string): string {
  let clean = path
  while (clean.startsWith('./')) clean = clean.slice(2)
  return clean
}

/** The `paths` globs, split into what they include and what a `!` entry takes out. */
export function pathGlobs(config: ResolvedConfig): { include: string[]; exclude: string[] } {
  const include: string[] = []
  const exclude: string[] = []
  for (const pattern of config.paths) {
    if (pattern.startsWith('!')) exclude.push(normalizeGlob(pattern.slice(1)))
    else include.push(normalizeGlob(pattern))
  }
  return { include, exclude }
}

/**
 * A matcher that also matches everything beneath a matching directory.
 *
 * An ignore such as `Tests`, or `Fixtures` at any depth, names a directory,
 * and a directory walk -- fast-glob's, or git's own for .gitignore -- skips
 * everything under it. picomatch only ever tests the whole path, so on its own
 * it let those files straight back in on the base side, which lists files
 * through git rather than by walking directories.
 */
function matchesOrUnder(patterns: string[]): (path: string) => boolean {
  if (patterns.length === 0) return () => false
  const matches = picomatch(patterns, { dot: true })
  return (path) => {
    if (matches(path)) return true
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      if (matches(path.slice(0, slash))) return true
    }
    return false
  }
}

export interface PathFilter {
  /** Matched by one of the `paths` globs. */
  includes: (path: string) => boolean
  /** Taken out again: by a `!` entry in `paths`, by `ignore.files`, or as vendored. */
  excludes: (path: string) => boolean
}

/**
 * Which files are in scope, as one predicate for every revision.
 *
 * The working tree and the base branch list their files in different ways -- a
 * directory walk and `git ls-tree` -- so neither listing may decide anything.
 * Both go through this and nothing else, which is what makes the two sides see
 * the same files. When they did not, a directory the user ignored came back on
 * the base side only: its broken fixtures failed every pull request, and its
 * languages became targets for every other catalog in the repository.
 *
 * Negated `paths` entries are kept apart from the rest on purpose. picomatch
 * ORs a list, so a negated entry handed over with the others matches every
 * file it does not name -- the whole repository, more or less.
 */
export function createPathFilter(config: ResolvedConfig): PathFilter {
  const { include, exclude } = pathGlobs(config)
  const included = include.length > 0 ? picomatch(include, { dot: true }) : () => false
  const excluded = matchesOrUnder([...exclude, ...config.ignoreFiles.map(normalizeGlob)])
  return {
    includes: (path) => included(stripDotSlash(path)),
    excludes: (path) => excluded(stripDotSlash(path)),
  }
}

export function createPathMatcher(config: ResolvedConfig): (path: string) => boolean {
  const { includes, excludes } = createPathFilter(config)
  return (path) => includes(path) && !excludes(path)
}
