import { posix } from 'node:path'
import type { ResolvedConfig } from './config.js'
import { createPathFilter } from './config.js'
import { parseXcstrings } from './parse/xcstrings.js'
import {
  assembleLegacyCatalogs,
  decodeTextFile,
  legacyFileInfo,
  type LegacyFile,
} from './parse/strings.js'
import {
  isLfsPointer,
  workingTreeFiles,
  type RevisionFiles,
  type RevisionOptions,
} from './revision.js'
import { CatalogParseError, type Catalog, type LanguageCode } from './types.js'

export interface ScanResult {
  catalogs: Catalog[]
  /** Files we could not parse. Always fatal for the run; never silently skipped. */
  errors: CatalogParseError[]
  /** Catalog files that matched the globs, whether or not they parsed. */
  matched: string[]
}

const CATALOG_EXTENSIONS = ['.xcstrings', '.strings', '.stringsdict']

/** Whether a path has a catalog's extension. Nothing else is ever scanned. */
export function isCatalogPath(path: string): boolean {
  return CATALOG_EXTENSIONS.some((extension) => path.endsWith(extension))
}

/**
 * Find and parse every catalog at one revision.
 *
 * The whole tree, every time. What the base branch is used for is telling a
 * developer which of these problems they introduced -- never for deciding which
 * files to look at, because a translation that is missing is missing whether or
 * not this change is what dropped it.
 */
export function scan(source: RevisionFiles, config: ResolvedConfig): ScanResult {
  const { includes, excludes } = createPathFilter(config)
  const matched: string[] = []
  const ignoredLegacy: string[] = []
  for (const path of source.list()) {
    // Only catalog files are ever candidates. A glob broad enough to match
    // source code must not cost a `git show` per Swift file on the base side,
    // nor count a README as a scanned catalog.
    if (!isCatalogPath(path) || !includes(path)) continue
    if (!excludes(path)) matched.push(path)
    // Never read, but remembered: see `withIgnoredLanguages`.
    else if (legacyFileInfo(path)) ignoredLegacy.push(path)
  }
  matched.sort()

  const catalogs: Catalog[] = []
  const errors: CatalogParseError[] = []
  const legacy: LegacyFile[] = []
  const matchedSet = new Set(matched)

  for (const path of matched) {
    // A .strings file outside an .lproj directory has no language to attach it
    // to, so there is nothing meaningful to check. Skip it without reading it.
    const isXcstrings = path.endsWith('.xcstrings')
    if (!isXcstrings && !legacyFileInfo(path)) continue

    // A catalog symlinked into several targets is one catalog: check it once,
    // at its real path. Not so for a legacy file, whose language comes from
    // the `.lproj` the link sits in.
    const target = source.linkTarget?.(path)
    if (isXcstrings && target !== undefined && matchedSet.has(target)) continue

    let buffer: Buffer | undefined
    try {
      buffer = source.read(path)
    } catch (error) {
      // Matched but unreadable is an error, never a skip: a skipped catalog
      // reports every language in it as fully translated.
      errors.push(
        error instanceof CatalogParseError
          ? error
          : new CatalogParseError(path, `could not read this file: ${describeError(error)}`),
      )
      continue
    }
    if (buffer === undefined) continue

    if (isLfsPointer(buffer)) {
      errors.push(
        new CatalogParseError(
          path,
          'this is a Git LFS pointer, not the catalog it stands for. ' +
            'Check out with `lfs: true` so the file has its contents.',
        ),
      )
      continue
    }

    try {
      if (isXcstrings) catalogs.push(parseXcstrings(path, decodeTextFile(buffer)))
      else legacy.push({ path, buffer })
    } catch (error) {
      if (error instanceof CatalogParseError) errors.push(error)
      else throw error
    }
  }

  const tables = assembleLegacyCatalogs(legacy, {
    sourceLanguage: config.sourceLanguage,
    onError: (error) => errors.push(error),
  })
  catalogs.push(...withIgnoredLanguages(tables, ignoredLegacy, config))

  return {
    catalogs: catalogs.sort((a, b) => a.path.localeCompare(b.path)),
    errors,
    matched,
  }
}

/**
 * Record ignored legacy files on the tables they belong to.
 *
 * A legacy table is one file per language, so ignoring one of those files has
 * to mean "do not check this table in that language". Simply leaving the file
 * out meant the opposite: the language was gone from the table but still a
 * target through every other catalog that has it, so each key in the table
 * was reported as having no translation -- more noise than before the ignore.
 *
 * The language goes on the catalog as `excludedLanguages`, for the analyzer
 * to skip. A table whose source language's file is ignored is dropped
 * altogether: there is nothing to compare it against, and keeping it would
 * promote another language to source and report the real one as missing.
 *
 * The ignored files are never read, so ignoring a broken one still works.
 */
function withIgnoredLanguages(
  tables: Catalog[],
  ignored: string[],
  config: ResolvedConfig,
): Catalog[] {
  const ignoredByTable = new Map<string, Set<LanguageCode>>()
  for (const path of ignored) {
    const info = legacyFileInfo(path)
    if (!info) continue
    // The same synthetic path assembleLegacyCatalogs gives the table.
    const table = posix.join(info.baseDir, `${info.table}.strings`)
    const languages = ignoredByTable.get(table) ?? new Set<LanguageCode>()
    languages.add(info.language)
    ignoredByTable.set(table, languages)
  }

  const result: Catalog[] = []
  for (const table of tables) {
    const excluded = ignoredByTable.get(table.path)
    if (!excluded) {
      result.push(table)
      continue
    }
    const every = [...new Set([...table.languages, ...excluded])].sort()
    if (excluded.has(config.sourceLanguage ?? legacySourceLanguage(every))) continue
    result.push({ ...table, excludedLanguages: [...excluded].sort() })
  }
  return result
}

/** The source of a legacy table, chosen as assembleLegacyCatalogs chooses it. */
function legacySourceLanguage(languages: LanguageCode[]): LanguageCode {
  if (languages.includes('Base')) return 'Base'
  if (languages.includes('en')) return 'en'
  return languages[0] ?? 'en'
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)
}

/** Scan the checkout on disk. */
export function scanWorkingTree(
  cwd: string,
  config: ResolvedConfig,
  options: RevisionOptions = {},
): ScanResult {
  return scan(workingTreeFiles(cwd, config, options), config)
}
