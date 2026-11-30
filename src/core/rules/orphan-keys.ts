import { keyIsAnIdentifier } from '../assess.js'
import { BASE } from '../language.js'
import type { CatalogEntry, LanguageCode } from '../types.js'
import type { Rule } from './rule.js'

/**
 * A key that exists only in translations.
 *
 * Somebody deleted the English string and left eight locales holding a
 * translation of it, or renamed a key in the source table and not in the
 * others. Either way the key can never be looked up at runtime, and every
 * translator who touches the file will translate it again.
 *
 * The two formats need different evidence, because "no source-language entry"
 * means different things in each:
 *
 * - **Legacy tables** declare every key explicitly in every `.lproj` file, so a
 *   key absent from the source language's file is unambiguous.
 * - **String Catalogs** routinely have no source-language block at all, because
 *   with literal keys the key *is* the English text. Reporting those would mean
 *   flagging every well-formed catalog in the world, so the check only fires
 *   for keys that clearly are not source text themselves.
 */
export const orphanKeyRule: Rule = {
  name: 'orphan-keys',
  classes: ['orphanKey'],

  run({ assessment, report }) {
    const { sourceLanguage, catalog } = assessment
    // A legacy table with no file in its source language -- storyboard and
    // InfoPlist strings, whose source is the .storyboard or Info.plist --
    // gives no evidence either way: every key in it lacks a source string.
    if (catalog.format !== 'xcstrings' && !catalog.languages.includes(sourceLanguage)) return

    for (const { entry, source } of assessment.entries) {
      if (source.explicit) continue
      // Xcode has already told us this key is dead; the `stale` check reports
      // it, and saying it twice in different words helps nobody.
      if (entry.extractionState === 'stale') continue
      if (!keyIsAnIdentifier(entry, catalog.format)) continue

      const translated = translatedLanguages(entry, sourceLanguage)
      if (translated.length === 0) continue

      report({
        class: 'orphanKey',
        key: entry.key,
        loc: entry.loc,
        message:
          `"${entry.key}" has no ${sourceLanguage} source string, ` +
          `but is translated into ${translated.join(', ')}`,
        // Xcode found an auto-extracted key in code at its last sync, or it
        // would have marked it stale; what is wrong is that the key, not a
        // sentence, is what the source language shows.
        detail:
          catalog.format === 'xcstrings' && entry.extractionState === undefined
            ? `the key itself is what ${sourceLanguage} shows`
            : 'the source string was probably renamed or deleted',
      })
    }
  },
}

function translatedLanguages(entry: CatalogEntry, sourceLanguage: LanguageCode): LanguageCode[] {
  return Object.keys(entry.localizations)
    // Base.lproj is never a translation, even when a configured source
    // language with a file of its own stands in for it.
    .filter((language) => language !== sourceLanguage && language !== BASE)
    .sort()
}
