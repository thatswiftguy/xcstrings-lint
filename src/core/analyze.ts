import { assessCatalog, type CatalogAssessment } from './assess.js'
import { createIgnoreMatchers, type ResolvedConfig } from './config.js'
import { computeCoverage } from './coverage.js'
import { BASE, developmentLanguage } from './language.js'
import { legacySourceLanguage } from './parse/strings.js'
import { ALL_RULES, type PendingIssue, type Rule } from './rules/index.js'
import type { Catalog, Issue, LanguageCode, LanguageCoverage } from './types.js'

export interface AnalysisResult {
  catalogs: Catalog[]
  issues: Issue[]
  /** Keyed by language. Source languages are excluded. */
  coverage: Record<LanguageCode, LanguageCoverage>
  /** Target languages actually assessed, sorted. */
  languages: LanguageCode[]
  /**
   * Every language that is the source of at least one catalog, sorted -- and
   * the development language, when a catalog is translated from Base.lproj
   * in its place.
   */
  sourceLanguages: LanguageCode[]
}

export interface AnalyzeOptions {
  /**
   * Force the target language set instead of discovering it from the catalogs.
   * Required languages are added to it either way.
   *
   * The base-branch comparison depends on this for head: if head discovered
   * its own languages, a change that deletes the last German string would make
   * German vanish, and the regression would read as "everything fixed". The
   * base discovers its own, so a language a change adds has no backlog there.
   */
  languages?: string[] | undefined
  /** Run a subset of the checks. Defaults to all of them; injected by tests. */
  rules?: readonly Rule[]
}

/**
 * Check every catalog, against every language, with every enabled rule.
 *
 * The whole repository is in scope on every run. There is no diff, no base
 * branch and no incremental path: whether a German string is missing does not
 * depend on which commit dropped it.
 */
export function analyze(
  catalogs: Catalog[],
  config: ResolvedConfig,
  options: AnalyzeOptions = {},
): AnalysisResult {
  const { ignoresKey, ignoresFile } = createIgnoreMatchers(config)
  // Only a String Catalog's path is a file. A legacy table's is made up --
  // `<dir>/<table>.strings`, even for a table of .stringsdict files alone --
  // and scan() has already applied ignore.files to its real files. Matching
  // the made-up path again dropped every plural table whose name a `.strings`
  // glob happened to fit, with nothing said.
  const inScope = catalogs.filter(
    (catalog) => catalog.format !== 'xcstrings' || !ignoresFile(catalog.path),
  )

  // Every language found anywhere, not per-catalog: a module that is simply
  // absent from one locale is exactly the gap worth surfacing. Plus every
  // required language, so one no catalog has yet is missing everywhere. Never
  // Base, which is the development language under another name.
  //
  // `required` adds languages and decides which ones gate; it never takes
  // one away. It used to be the whole list, so a %lld read as %@ in Japanese
  // -- a crash in a language the app still ships -- went unreported under
  // `required: [de]`, and the comment called every language fully translated.
  const discovered = new Set<LanguageCode>()
  for (const catalog of inScope) for (const language of catalog.languages) discovered.add(language)
  const candidates = [
    ...new Set([...(options.languages ?? discovered), ...(config.required ?? [])]),
  ]
    .filter((language) => language !== BASE)
    .sort()

  // Worked out from every catalog given, as scan() worked it out for the
  // legacy tables it assembled, so the two agree.
  const development = developmentLanguage(catalogs, config.sourceLanguage)

  const rules = (options.rules ?? ALL_RULES).filter((rule) =>
    rule.classes.some((issueClass) => config.severity[issueClass] !== 'off'),
  )

  const issues: Issue[] = []
  const assessments: CatalogAssessment[] = []
  const sourceLanguages = new Set<LanguageCode>()

  for (const catalog of inScope) {
    const sourceLanguage = sourceLanguageOf(catalog, config, development)
    sourceLanguages.add(sourceLanguage)

    // A table translated from Base.lproj has its development-language strings
    // there, so with no file of its own for that language it is not missing
    // one: Xcode's default split, Base.lproj/Localizable.strings next to
    // en.lproj/InfoPlist.strings, read "no en translation" on every key. With
    // an en.lproj file of its own, that file is a localization like any other.
    const developedInBase =
      sourceLanguage === BASE && !catalog.languages.includes(development)
    if (developedInBase) sourceLanguages.add(development)

    const assessment = assessCatalog(catalog, {
      sourceLanguage,
      developmentLanguage: development,
      targets: candidates.filter(
        (language) =>
          // A language whose file of this table the user ignored is not
          // checked in it, even when `required` names it: the ignore is
          // about this file.
          !catalog.excludedLanguages?.includes(language) &&
          !(developedInBase && language === development),
      ),
      ignoresKey,
    })
    assessments.push(assessment)

    const report = (pending: PendingIssue): void => {
      const configured = config.severity[pending.class]
      if (configured === 'off') return
      const { forceWarn, ...rest } = pending
      // A translation outside `required` is checked and reported, but never
      // blocks: that is what "gate only some languages" asks for. The source
      // language is the catalog's own business, so it keeps its severity.
      const ungated =
        config.required !== undefined &&
        pending.language !== undefined &&
        pending.language !== sourceLanguage &&
        !config.required.includes(pending.language)
      issues.push({
        ...rest,
        catalog: catalog.path,
        severity: forceWarn || ungated ? 'warn' : configured,
      })
    }

    for (const rule of rules) rule.run({ assessment, config, ignoresKey, report })
  }

  const coverage = computeCoverage(assessments)

  return {
    catalogs: inScope,
    issues: sortIssues(issues),
    coverage,
    languages: Object.keys(coverage).sort(),
    sourceLanguages: [...sourceLanguages].sort(),
  }
}

/**
 * The language a catalog is translated from, in this scan.
 *
 * A configured `sourceLanguage` overrides what a String Catalog declares. A
 * legacy table declares nothing, so it is chosen the way scan() assembled it
 * -- the configured language if the table has a file for it, else Base.lproj,
 * else the development language -- and redone here so a table assembled
 * without the config is held to it all the same.
 */
function sourceLanguageOf(
  catalog: Catalog,
  config: ResolvedConfig,
  development: LanguageCode,
): LanguageCode {
  if (catalog.format !== 'xcstrings') {
    return legacySourceLanguage(catalog.languages, {
      sourceLanguage: config.sourceLanguage,
      developmentLanguage: development,
    })
  }
  // `sourceLanguage: Base` names the folder legacy tables keep their source
  // in; a String Catalog has none, so it keeps its own.
  return config.sourceLanguage === undefined || config.sourceLanguage === BASE
    ? catalog.sourceLanguage
    : config.sourceLanguage
}

const SEVERITY_ORDER = { error: 0, warn: 1 } as const

function sortIssues(issues: Issue[]): Issue[] {
  return [...issues].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.catalog.localeCompare(b.catalog) ||
      a.loc.line - b.loc.line ||
      a.key.localeCompare(b.key) ||
      (a.language ?? '').localeCompare(b.language ?? '') ||
      a.class.localeCompare(b.class),
  )
}
