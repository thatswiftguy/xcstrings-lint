import type { LanguageCode } from './types.js'

/**
 * One spelling per language, whichever file it came from.
 *
 * Folders are often named the old way, `pt_BR.lproj` or `zh_Hans.lproj`,
 * while String Catalogs write BCP 47, `pt-BR`. Apple's bundle lookup treats
 * the two as the same locale. Kept apart, they made two languages, each
 * reported missing from every catalog that spelled it the other way, and a
 * coverage table with two half-translated rows for one Portuguese.
 *
 * The same goes for the seven long names Xcode once gave folders, which
 * Foundation still reads as their codes: `English.lproj` is `en`. Left as
 * they were, `English` was one more language, reported missing from every
 * String Catalog key in a repository whose catalogs say `en`.
 *
 * Otherwise only the separator changes. `pt` and `pt-BR`, or `zh-Hans` and
 * `zh-CN`, are different localizations and stay so; the case is left as
 * written; `Base` has nothing to change. Applied where languages enter -- the
 * parsers and the config -- so every consumer downstream sees the same
 * identifier.
 */
export function canonicalLanguage(language: string): LanguageCode {
  return LONG_NAMES.get(language) ?? language.replace(/_/g, '-')
}

/**
 * The long names Foundation's resource lookup pairs with a code (CFBundle's
 * common language names), spelled exactly as it spells them. Nothing else:
 * guessing a code for some other folder name could merge two languages.
 */
const LONG_NAMES = new Map<string, LanguageCode>([
  ['English', 'en'],
  ['French', 'fr'],
  ['German', 'de'],
  ['Italian', 'it'],
  ['Dutch', 'nl'],
  ['Spanish', 'es'],
  ['Japanese', 'ja'],
])

/**
 * `Base.lproj` is not a language. It holds the development language's
 * strings for every locale without a file of its own, so it is only ever a
 * source -- never a translation target, in any catalog.
 */
export const BASE = 'Base'

/**
 * The one language a scan is developed in.
 *
 * Every catalog has to agree on it. When each legacy table picked its own --
 * Base here, en there, the alphabetically first translation where it had
 * neither -- one catalog's source became a gap in every other: each key next
 * to an en InfoPlist.strings read "no Base translation", and each String
 * Catalog key next to a Base.lproj table did too.
 *
 * The configured `sourceLanguage` if there is one (`Base` names no language,
 * so it does not count), else the language the String Catalogs declare --
 * the most common, `en` winning a tie -- else `en`, Xcode's default.
 */
export function developmentLanguage(
  catalogs: ReadonlyArray<{ format: string; sourceLanguage: LanguageCode }>,
  configured?: LanguageCode,
): LanguageCode {
  if (configured !== undefined && configured !== BASE) return configured
  const declared = new Map<LanguageCode, number>()
  for (const catalog of catalogs) {
    if (catalog.format !== 'xcstrings') continue
    declared.set(catalog.sourceLanguage, (declared.get(catalog.sourceLanguage) ?? 0) + 1)
  }
  const ranked = [...declared].sort(
    ([a, m], [b, n]) => n - m || Number(b === 'en') - Number(a === 'en') || a.localeCompare(b),
  )
  return ranked[0]?.[0] ?? 'en'
}
