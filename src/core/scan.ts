import type { ResolvedConfig } from './config.js'
import { createPathFilter } from './config.js'
import { parseXcstrings } from './parse/xcstrings.js'
import {
  assembleLegacyCatalogs,
  decodeTextFile,
  legacyFileInfo,
  type LegacyFile,
} from './parse/strings.js'
import { workingTreeFiles, type RevisionFiles } from './revision.js'
import { CatalogParseError, type Catalog } from './types.js'

export interface ScanResult {
  catalogs: Catalog[]
  /** Files we could not parse. Always fatal for the run; never silently skipped. */
  errors: CatalogParseError[]
  /** Catalog files that matched the globs, whether or not they parsed. */
  matched: string[]
}

const CATALOG_EXTENSIONS = ['.xcstrings', '.strings', '.stringsdict']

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
  const matched = source
    .list()
    // Only catalog files are ever candidates. A glob broad enough to match
    // source code must not cost a `git show` per Swift file on the base side,
    // nor count a README as a scanned catalog.
    .filter((path) => CATALOG_EXTENSIONS.some((extension) => path.endsWith(extension)))
    .filter((path) => includes(path) && !excludes(path))
    .sort()

  const catalogs: Catalog[] = []
  const errors: CatalogParseError[] = []
  const legacy: LegacyFile[] = []

  for (const path of matched) {
    // A .strings file outside an .lproj directory has no language to attach it
    // to, so there is nothing meaningful to check. Skip it without reading it.
    const isXcstrings = path.endsWith('.xcstrings')
    if (!isXcstrings && !legacyFileInfo(path)) continue

    let buffer: Buffer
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

    try {
      if (isXcstrings) catalogs.push(parseXcstrings(path, decodeTextFile(buffer)))
      else legacy.push({ path, buffer })
    } catch (error) {
      if (error instanceof CatalogParseError) errors.push(error)
      else throw error
    }
  }

  catalogs.push(
    ...assembleLegacyCatalogs(legacy, {
      sourceLanguage: config.sourceLanguage,
      onError: (error) => errors.push(error),
    }),
  )

  return {
    catalogs: catalogs.sort((a, b) => a.path.localeCompare(b.path)),
    errors,
    matched,
  }
}

function describeError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : error instanceof Error ? error.message : String(error)
}

/** Scan the checkout on disk. */
export function scanWorkingTree(cwd: string, config: ResolvedConfig): ScanResult {
  return scan(workingTreeFiles(cwd, config), config)
}
