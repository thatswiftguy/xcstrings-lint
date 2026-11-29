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
 * Only the separator changes. `pt` and `pt-BR`, or `zh-Hans` and `zh-CN`, are
 * different localizations and stay so; the case is left as written; `Base`
 * has nothing to change. Applied where languages enter -- the parsers and the
 * config -- so every consumer downstream sees the same identifier.
 */
export function canonicalLanguage(language: string): LanguageCode {
  return language.replace(/_/g, '-')
}
