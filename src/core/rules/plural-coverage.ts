import { missingPluralCategories } from '../cldr-plurals.js'
import {
  findVariationGroups,
  leafLabel,
  leafPathLabel,
  type FoundVariationGroup,
} from '../parse/value-node.js'
import type { Localization } from '../types.js'
import type { Rule } from './rule.js'

/**
 * CLDR plural categories, per language.
 *
 * Polish needs `one/few/many/other`; a translation that supplies only
 * `one/other` is grammatically wrong for most numbers. Japanese needs only
 * `other`. This runs against the source language too -- an English plural that
 * forgot `one` is just as broken as a Polish one that forgot `few`.
 */
export const pluralCoverageRule: Rule = {
  name: 'plural-coverage',
  classes: ['pluralCoverage'],

  run({ assessment, report }) {
    const languages = [...assessment.targets, assessment.sourceLanguage]

    for (const { entry } of assessment.entries) {
      for (const language of languages) {
        const localization = entry.localizations[language]
        if (!localization) continue

        for (const found of pluralGroups(localization)) {
          const supplied = Object.keys(found.group.branches)
          // Base.lproj is the development language's grammar under another
          // name; CLDR has no `Base`, and an unknown locale is never checked.
          const locale = language === assessment.sourceLanguage ? assessment.sourceLocale : language
          const { missing, known } = missingPluralCategories(locale, supplied)
          // Never report against a locale we have no CLDR data for: the
          // one/other fallback is a guess, and a guessed complaint is worse
          // than silence.
          if (!known || missing.length === 0) continue

          const label = leafPathLabel(found.path)
          // Named after the substitution it is in: a string with `files` and
          // `folders` has a plural group in each, and two identical lines in
          // the comment could not say which argument is short.
          const named = leafLabel(found)
          const where = named === '' ? '' : ` [${named}]`
          report({
            class: 'pluralCoverage',
            key: entry.key,
            language,
            loc: found.loc,
            message: `${language}${where} is missing the ${missing.join(', ')} plural ${
              missing.length === 1 ? 'category' : 'categories'
            }`,
            detail: `has ${supplied.sort().join(', ')}${
              locale === language ? '' : ` (${language} is ${locale})`
            }`,
            // Which group: a string with two pluralising arguments has one per
            // substitution, and the second one breaking is a new problem even
            // when the first was already short a category.
            fingerprint: JSON.stringify([found.substitution ?? null, label]),
          })
        }
      }
    }
  },
}

/**
 * Plural groups on the localization itself and inside every substitution,
 * each with the name of the substitution it is in.
 *
 * A String Catalog puts the plural branches of a multi-argument string in the
 * substitution table rather than on the localization, so a walk that skipped
 * substitutions would find nothing in exactly the strings most likely to be
 * wrong.
 */
function pluralGroups(
  localization: Localization,
): Array<FoundVariationGroup & { substitution?: string }> {
  return [
    ...findVariationGroups(localization, 'plural'),
    ...Object.entries(localization.substitutions ?? {}).flatMap(([substitution, node]) =>
      findVariationGroups(node, 'plural').map((found) => ({ ...found, substitution })),
    ),
  ]
}
