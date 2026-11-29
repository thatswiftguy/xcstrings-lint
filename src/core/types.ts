/**
 * Domain model shared by the parsers, the analyzer and the reporters.
 *
 * Everything here is format-neutral: a `.xcstrings` String Catalog and a set of
 * legacy `.lproj/*.strings` tables both normalise into a `Catalog`, so the
 * analyzer never has to know which one it came from.
 */

/** A language identifier exactly as it appears in the catalog: `en`, `pt-BR`, `zh-Hans`. */
export type LanguageCode = string

/** Per-language translation state, as written by Xcode into a `stringUnit`. */
export type UnitState = 'translated' | 'new' | 'needs_review' | 'stale' | (string & {})

/**
 * Per-key extraction state, as written by Xcode at the top level of an entry.
 * `stale` is Xcode telling us it can no longer find the key in source code --
 * we take it at its word rather than re-deriving it by parsing Swift.
 */
export type ExtractionState =
  | 'manual'
  | 'migrated'
  | 'extracted_with_value'
  | 'stale'
  | (string & {})

/**
 * How a string varies. `width` is the String Catalog form of a stringsdict
 * `NSStringVariableWidthRuleType`: branches keyed by a width in ems (`1`,
 * `20`), which Xcode writes when it migrates one.
 */
export type VariationKind = 'plural' | 'device' | 'width'

/** A point in a file, for annotations. Lines and columns are 1-based. */
export interface SourceLocation {
  /** Repo-relative POSIX path. */
  file: string
  line: number
  column?: number
}

export interface StringUnit {
  state: UnitState
  value: string
}

/**
 * An App Shortcuts phrase list -- a `stringSet` in `AppShortcuts.xcstrings`:
 * interchangeable phrases sharing one state. Each language lists as many as
 * suit it; xcstringstool compiles them to `#!SET#!_<key>[n]` per language, so
 * the count never has to match the source.
 */
export interface StringSet {
  state: UnitState
  values: Array<{ value: string; loc: SourceLocation }>
}

/**
 * A node that resolves to either one concrete string or a set of variation
 * branches. Variations nest (device -> plural is legal), so this is recursive.
 */
export interface ValueNode {
  unit?: StringUnit
  /** In place of `unit`, for App Shortcuts phrases. */
  set?: StringSet
  /**
   * Variation groups at this level. Xcode normally emits exactly one and nests
   * the rest inside its branches, but the format does not forbid siblings, so
   * this is a list -- dropping a second group would silently lose branches.
   */
  variations?: VariationNode[]
  loc: SourceLocation
}

export interface VariationNode {
  kind: VariationKind
  /**
   * CLDR plural category (`one`, `few`, ...), device class (`iphone`, ...) or
   * width (`20`) -> child.
   */
  branches: Record<string, ValueNode>
}

/**
 * A named substitution, referenced from the parent value as `%#@name@`.
 *
 * This is the String Catalog replacement for `.stringsdict` and is how Xcode
 * encodes a string with more than one independently-pluralising argument
 * ("%1$#@files@ in %2$#@folders@"). The plural branches live in here, not on
 * the localization, so plural coverage has to walk substitutions too.
 */
export interface Substitution extends ValueNode {
  argNum?: number
  /** The bare specifier this substitution stands in for, e.g. `lld`. */
  formatSpecifier?: string
}

export interface Localization extends ValueNode {
  substitutions?: Record<string, Substitution>
  /**
   * Legacy tables only: the language's `.strings` file declares the key
   * beside this `.stringsdict` entry. Foundation shows that flat string on a
   * device the entry's device rule does not list, so it is the rule's
   * `other` -- where xcstringstool compiles a catalog's `device.other` to.
   */
  flatFallback?: boolean
}

export interface CatalogEntry {
  key: string
  comment?: string
  /** Xcode's `shouldTranslate: false` means "never report this key". Defaults to true. */
  shouldTranslate: boolean
  extractionState?: ExtractionState
  localizations: Record<LanguageCode, Localization>
  /** Location of the key itself -- where an annotation about this key should point. */
  loc: SourceLocation
}

export type CatalogFormat = 'xcstrings' | 'strings' | 'stringsdict'

/**
 * The same key declared twice in one file.
 *
 * Recorded at parse time rather than derived later, because both formats
 * resolve a redeclaration by silently keeping one of them -- a String Catalog
 * the first (as xcstringstool does), a legacy table the last (as
 * CoreFoundation does). By the time the analyzer sees the catalog the evidence
 * is gone, so the parser has to hand it over.
 */
export interface DuplicateKey {
  key: string
  /** Where the redeclaration is. */
  loc: SourceLocation
  /** Where the key was first declared. */
  firstLoc: SourceLocation
  /**
   * The language whose file holds it, for legacy tables; for a String Catalog,
   * the localization the repeated name is inside, if any.
   */
  language?: LanguageCode
  /** Which declaration the build keeps. Absent means `last`. */
  kept?: 'first' | 'last'
  /**
   * For a String Catalog name repeated below the key rather than the key
   * itself, where it is relative to the entry: `localizations.de`,
   * `localizations.de.stringUnit.value`.
   */
  path?: string
}

export interface Catalog {
  /**
   * Repo-relative POSIX path. For `.xcstrings` this is the file. For legacy
   * tables it is a synthetic path identifying the table, e.g.
   * `Sources/Resources/Localizable.strings`.
   */
  path: string
  format: CatalogFormat
  sourceLanguage: LanguageCode
  version?: string
  entries: CatalogEntry[]
  /** Every language that appears anywhere in this catalog, sorted. */
  languages: LanguageCode[]
  /** Keys declared more than once. Empty for a well-formed catalog. */
  duplicateKeys: DuplicateKey[]
  /**
   * Legacy tables only: languages whose file for this table matched
   * `ignore.files`. Ignoring one language's file means "do not check this
   * table in that language" -- never "this table has no translations in it".
   * Deliberately not part of `languages`, so an ignored file makes nothing a
   * target anywhere else. Sorted; absent when nothing was ignored.
   */
  excludedLanguages?: LanguageCode[]
}

/**
 * A file we could not parse. These are always fatal (exit 2): a `.xcstrings`
 * that is not valid JSON means something upstream is broken, and silently
 * reporting 100% coverage for it would be worse than stopping.
 */
export class CatalogParseError extends Error {
  readonly file: string
  readonly line?: number
  readonly column?: number
  /**
   * `'base'` when the broken copy is the base branch's and the one in the
   * working tree may parse -- `BaseCatalogParseError` in lint.ts sets it. A
   * report reads whose copy it is from here, not from the message.
   */
  declare readonly revision?: 'base'

  constructor(file: string, message: string, line?: number, column?: number) {
    super(message)
    this.name = 'CatalogParseError'
    this.file = file
    this.line = line
    this.column = column
  }
}

/**
 * Whatever a parser threw, as a parse error that names the file.
 *
 * Everything a parser throws is about the file it was reading -- a stack
 * overflow on absurd nesting included. Letting anything but a
 * `CatalogParseError` escape ended the run with exit 1 and a stack trace that
 * named no file, which reads as "a translation is missing".
 */
export function asCatalogParseError(file: string, error: unknown): CatalogParseError {
  if (error instanceof CatalogParseError) return error
  const reason = error instanceof Error ? error.message : String(error)
  return new CatalogParseError(file, `could not be read: ${reason}`)
}

export interface VariationStep {
  kind: VariationKind
  branch: string
}

/** One concrete string inside a value tree, addressed by its variation path. */
export interface Leaf {
  /** Empty for a plain `stringUnit`; else e.g. `[{device,iphone},{plural,one}]`. */
  path: VariationStep[]
  unit: StringUnit
  loc: SourceLocation
  /**
   * The substitution this string is a branch of, for a leaf from a
   * localization's substitution table. Its `path` is then relative to that
   * substitution, so `files` and `folders` both have a `plural.one`.
   */
  substitution?: string
}

/**
 * Per-(key, language) translation states. These are mutually exclusive: a pair
 * is at most one of them, resolved by `STATE_PRECEDENCE`.
 */
export const STATE_ISSUE_CLASSES = ['missing', 'empty', 'new', 'needsReview', 'stale'] as const
export type StateIssueClass = (typeof STATE_ISSUE_CLASSES)[number]

/**
 * Per-(key, language) checks that are orthogonal to the state classes and to
 * each other. A string can be `needs_review` *and* have a broken specifier.
 */
export const STRUCTURAL_ISSUE_CLASSES = [
  'formatSpecifier',
  'pluralCoverage',
  'identicalToSource',
] as const
export type StructuralIssueClass = (typeof STRUCTURAL_ISSUE_CLASSES)[number]

/**
 * Catalog hygiene: problems with the shape of the catalog itself rather than
 * with any one translation. These are key-scoped, not language-scoped.
 */
export const CATALOG_ISSUE_CLASSES = ['duplicateKey', 'duplicateValue', 'orphanKey'] as const
export type CatalogIssueClass = (typeof CATALOG_ISSUE_CLASSES)[number]

export type IssueClass = StateIssueClass | StructuralIssueClass | CatalogIssueClass

export const ALL_ISSUE_CLASSES: readonly IssueClass[] = [
  ...STATE_ISSUE_CLASSES,
  ...STRUCTURAL_ISSUE_CLASSES,
  ...CATALOG_ISSUE_CLASSES,
]

/**
 * Order in which state classes win when a pair qualifies for several -- a unit
 * with `state: "new"` and `value: ""` is both `new` and `empty`. Reporting it
 * twice would triple-count the same miss and make the totals lie.
 */
export const STATE_PRECEDENCE: readonly StateIssueClass[] = [
  'missing',
  'empty',
  'new',
  'needsReview',
  'stale',
]

export type Severity = 'error' | 'warn' | 'off'
export type ReportedSeverity = 'error' | 'warn'

export interface Issue {
  class: IssueClass
  severity: ReportedSeverity
  catalog: string
  key: string
  /**
   * Undefined for key-scoped issues -- a `stale` key is dead in every language
   * at once, and fanning it out across 30 locales would bury everything else.
   */
  language?: LanguageCode
  loc: SourceLocation
  /** One line, shown in annotations and tables. */
  message: string
  /** Optional extra context for the summary; never shown in an annotation. */
  detail?: string
  /**
   * Stable sub-identity within (catalog, key, language, class), used by the
   * ratchet comparison to tell two issues of the same class apart. Never
   * contains line numbers, so moving an entry does not change it.
   */
  fingerprint?: string
}

export interface LanguageCoverage {
  language: LanguageCode
  /** Keys in scope for this language: translatable, not ignored. */
  translatable: number
  /** Of those, how many have a complete, non-empty translation. */
  translated: number
  /**
   * 0-100, rounded *down* to one decimal. Never rounds up: a catalog with one
   * missing string in three thousand must not read as 100%, because that is
   * exactly the number a `threshold: 100` gate is compared against.
   */
  percent: number
}
