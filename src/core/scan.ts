import { posix } from 'node:path'
import type { ResolvedConfig } from './config.js'
import { createPathFilter } from './config.js'
import { parseXcstrings } from './parse/xcstrings.js'
import { developmentLanguage } from './language.js'
import {
  assembleLegacyCatalogs,
  decodeTextFile,
  legacyFileInfo,
  legacySourceLanguage,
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

export interface ScanOptions {
  /**
   * For something the user should fix that does not stop the check: a legacy
   * file that another file of the same table and language stands in front of.
   */
  onWarning?: ((message: string) => void) | undefined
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
export function scan(
  source: RevisionFiles,
  config: ResolvedConfig,
  options: ScanOptions = {},
): ScanResult {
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

  // From the String Catalogs, the only files that declare it; analyze()
  // works it out from the same ones.
  const sources = {
    sourceLanguage: config.sourceLanguage,
    developmentLanguage: developmentLanguage(catalogs, config.sourceLanguage),
  }
  const tables = assembleLegacyCatalogs(legacy, {
    ...sources,
    onError: (error) => errors.push(error),
    onWarning: options.onWarning,
  })
  const keptLegacy = matched.filter((path) => !path.endsWith('.xcstrings'))
  catalogs.push(...withIgnoredLanguages(tables, ignoredLegacy, keptLegacy, sources))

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
 * to skip. A table whose source language has no file left is dropped
 * altogether: ignoring the file the table is translated from leaves nothing
 * to hold the translations to.
 *
 * What counts is whether a language's files were cut the way the source's
 * were. Ignoring `**\/Localizable.strings` takes the `.strings` half out of
 * every language alike, and what is left -- the `.stringsdict` plurals -- is
 * still a whole table to check. Excluding each language for it dropped the
 * table and every empty plural in it. A language cut differently, say only
 * German's `.strings`, is excluded whole, or each flat key would read as
 * missing in German.
 *
 * A kind is cut from a language only when none of its files of that kind is
 * kept. Two folders can spell one language, and ignoring `English.lproj`
 * beside an `en.lproj` that has the same table cuts nothing from English --
 * read as a cut, it set the source apart from every translation and
 * excluded them all.
 *
 * The ignored files are never read, so ignoring a broken one still works.
 */
function withIgnoredLanguages(
  tables: Catalog[],
  ignored: string[],
  kept: string[],
  sources: Parameters<typeof legacySourceLanguage>[1],
): Catalog[] {
  /** table path -> language -> which kinds of file were ignored, and which kept. */
  const byTable = new Map<string, Map<LanguageCode, { ignored: Set<string>; kept: Set<string> }>>()
  const note = (path: string, which: 'ignored' | 'kept'): void => {
    const info = legacyFileInfo(path)
    if (!info) return
    // The same synthetic path assembleLegacyCatalogs gives the table.
    const table = posix.join(info.baseDir, `${info.table}.strings`)
    const languages = byTable.get(table) ?? new Map()
    const files = languages.get(info.language) ?? { ignored: new Set(), kept: new Set() }
    files[which].add(info.extension)
    languages.set(info.language, files)
    byTable.set(table, languages)
  }
  for (const path of ignored) note(path, 'ignored')
  for (const path of kept) note(path, 'kept')

  const cutFrom = (language: { ignored: Set<string>; kept: Set<string> }): Set<string> =>
    new Set([...language.ignored].filter((kind) => !language.kept.has(kind)))

  const result: Catalog[] = []
  for (const table of tables) {
    const files = byTable.get(table.path)
    if (![...(files?.values() ?? [])].some((language) => cutFrom(language).size > 0)) {
      result.push(table)
      continue
    }
    const every = [...new Set([...table.languages, ...(files?.keys() ?? [])])].sort()
    const source = files?.get(legacySourceLanguage(every, sources))
    // Every file of the source ignored: nothing left to compare against. A
    // source with no file in the table at all had nothing of it cut.
    if (source && source.kept.size === 0) continue
    const sourceCut = source ? cutFrom(source) : new Set<string>()

    const cutLikeTheSource = (cut: Set<string>): boolean =>
      cut.size === sourceCut.size && [...cut].every((kind) => sourceCut.has(kind))
    const excluded = [...(files?.entries() ?? [])]
      .filter(([, language]) => !cutLikeTheSource(cutFrom(language)))
      .map(([language]) => language)
      .sort()
    result.push(excluded.length > 0 ? { ...table, excludedLanguages: excluded } : table)
  }
  return result
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)
}

/** Scan the checkout on disk. Warnings go to `onNotice` when there is no `onWarning`. */
export function scanWorkingTree(
  cwd: string,
  config: ResolvedConfig,
  options: RevisionOptions & ScanOptions = {},
): ScanResult {
  return scan(workingTreeFiles(cwd, config, options), config, {
    onWarning: options.onWarning ?? options.onNotice,
  })
}
