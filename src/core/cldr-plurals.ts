/**
 * CLDR cardinal plural categories, as a static table.
 *
 * A translation that only supplies `one` and `other` is grammatically wrong in
 * Polish (which needs `few` and `many`) and redundant in Japanese (which needs
 * only `other`). Xcode's String Catalog editor shows exactly these categories
 * per language, so this table is what makes our plural check agree with what a
 * developer sees in Xcode.
 *
 * Deliberately hand-maintained rather than pulled from a package: it is ~60
 * lines of data that changes roughly never, and a CLDR dependency would be
 * megabytes in the ncc bundle for this one lookup. A language missing from it
 * is not checked at all, so it covers every language Apple's Foundation
 * offers that CLDR has plural data for, and a test holds every row to the
 * runtime's own CLDR (Intl.PluralRules).
 */

export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'

/** Every language shares `other`; the sets below list the full requirement. */
const CATEGORY_SETS: Array<{
  categories: readonly PluralCategory[]
  languages: readonly string[]
}> = [
  {
    categories: ['other'],
    languages: [
      'bm', 'bo', 'dz', 'id', 'ig', 'ii', 'ja', 'jbo', 'jv', 'jw', 'kde', 'kea',
      'km', 'ko', 'lkt', 'lo', 'ms', 'my', 'nqo', 'osa', 'root', 'sah', 'ses',
      'sg', 'su', 'th', 'to', 'vi', 'wo', 'yo', 'yue', 'zh',
    ],
  },
  {
    categories: ['one', 'other'],
    languages: [
      'af', 'ak', 'am', 'an', 'as', 'asa', 'ast', 'az', 'bem', 'bez', 'bg',
      'bho', 'bn', 'brx', 'ce', 'ceb', 'cgg', 'chr', 'ckb', 'csw', 'da', 'de',
      'doi', 'dv', 'ee', 'el', 'en', 'eo', 'et', 'eu', 'fa', 'ff', 'fi', 'fil',
      'fo', 'fur', 'fy', 'gl', 'gsw', 'gu', 'ha', 'haw', 'hi', 'hu', 'hy',
      'ia', 'io', 'is', 'jgo', 'jmc', 'ka', 'kab', 'kaj', 'kcg', 'kk', 'kkj',
      'kl', 'kn', 'ks', 'ksb', 'ku', 'ky', 'lb', 'lg', 'lij', 'ln', 'mas',
      'mg', 'mgo', 'mk', 'ml', 'mn', 'mr', 'nah', 'nb', 'nd', 'ne', 'nl',
      'nn', 'nnh', 'no', 'nr', 'nso', 'ny', 'nyn', 'om', 'or', 'os', 'pa',
      'pap', 'pcm', 'ps', 'rm', 'rof', 'rwk', 'saq', 'sc', 'sd', 'sdh', 'seh',
      'si', 'sn', 'so', 'sq', 'ss', 'ssy', 'st', 'sv', 'sw', 'syr', 'ta', 'te',
      'teo', 'ti', 'tig', 'tk', 'tl', 'tn', 'tr', 'ts', 'tzm', 'ug', 'ur', 'uz',
      've', 'vo', 'vun', 'wa', 'wae', 'xh', 'xog', 'yi', 'zu',
    ],
  },
  {
    // CLDR added `many` for the Romance languages to cover compact forms such
    // as "1 million". Xcode surfaces it, so we do too -- as a warning.
    categories: ['one', 'many', 'other'],
    languages: ['ca', 'es', 'fr', 'it', 'pt', 'scn', 'vec'],
  },
  {
    categories: ['one', 'two', 'other'],
    languages: ['he', 'iu', 'iw', 'naq', 'sat', 'se', 'sma', 'smi', 'smj', 'smn', 'sms'],
  },
  {
    categories: ['zero', 'one', 'other'],
    languages: ['blo', 'ksh', 'lag', 'lv', 'prg'],
  },
  {
    categories: ['one', 'few', 'other'],
    languages: ['bs', 'hr', 'mo', 'ro', 'sh', 'shi', 'sr'],
  },
  {
    categories: ['one', 'few', 'many', 'other'],
    languages: ['be', 'cs', 'lt', 'pl', 'ru', 'sk', 'uk'],
  },
  {
    categories: ['one', 'two', 'few', 'other'],
    languages: ['dsb', 'gd', 'hsb', 'sl'],
  },
  {
    categories: ['one', 'two', 'few', 'many', 'other'],
    languages: ['br', 'ga', 'gv', 'mt'],
  },
  {
    categories: ['zero', 'one', 'two', 'few', 'many', 'other'],
    languages: ['ar', 'ars', 'cy', 'kw'],
  },
]

const TABLE = new Map<string, readonly PluralCategory[]>()
for (const { categories, languages } of CATEGORY_SETS) {
  for (const language of languages) TABLE.set(language, categories)
}

/** Every base language the table covers, so a test can hold it to CLDR. */
export function tabulatedLanguages(): string[] {
  return [...TABLE.keys()].sort()
}

/**
 * Overrides for locales whose plural rules differ from their base language.
 * Empty today -- every region variant Xcode emits (`pt-BR`, `pt-PT`, `zh-Hans`,
 * `es-419`, `en-GB`, `fr-CA`) shares its base language's categories -- but the
 * hook is here so a future divergence is a one-line change.
 */
const LOCALE_OVERRIDES = new Map<string, readonly PluralCategory[]>()

/** `pt-BR` -> `pt`, `zh_Hans` -> `zh`. */
export function baseLanguage(locale: string): string {
  return (locale.split(/[-_]/)[0] ?? locale).toLowerCase()
}

export interface PluralRequirement {
  categories: readonly PluralCategory[]
  /**
   * False when the locale is not in the table and we fell back to `one`/`other`.
   * Callers downgrade unknown locales rather than reporting a guess as fact.
   */
  known: boolean
}

export function requiredPluralCategories(locale: string): PluralRequirement {
  const normalized = locale.replace(/_/g, '-')
  const override = LOCALE_OVERRIDES.get(normalized) ?? LOCALE_OVERRIDES.get(normalized.toLowerCase())
  if (override) return { categories: override, known: true }

  const categories = TABLE.get(baseLanguage(locale))
  if (categories) return { categories, known: true }

  return { categories: ['one', 'other'], known: false }
}

/**
 * Categories required but not supplied. `other` is always required; extra
 * categories beyond the requirement are harmless and never reported.
 */
export function missingPluralCategories(
  locale: string,
  supplied: Iterable<string>,
): { missing: PluralCategory[]; known: boolean } {
  const { categories, known } = requiredPluralCategories(locale)
  const have = new Set(supplied)
  return { missing: categories.filter((category) => !have.has(category)), known }
}

/**
 * The whole numbers below 200 that Foundation shows with a plural group's
 * `category` branch in `locale`, or undefined for a locale we have no plural
 * rules for.
 *
 * Whether a branch may leave the number out depends on this, not on the
 * category's name. German `one` is only ever 1, so "Eine Nachricht" is right;
 * Russian `one` is also 21 and 31, and French `one` is 0 too, so those
 * branches must show the number. The categories come from the table above,
 * but which numbers fall in each comes from the runtime's own CLDR rules
 * (Intl.PluralRules): the sets are too irregular to keep by hand -- Slovenian
 * `one` is 1 and 101, and `pt-PT` differs from `pt` here, though not in its
 * categories.
 *
 * As Foundation does, a number whose category the group has no branch for is
 * shown with `other`, and 0 is shown with `zero` whenever the group has one,
 * in any language.
 */
export function integersShownWith(
  locale: string,
  category: string,
  branches: ReadonlySet<string>,
): number[] | undefined {
  const rules = pluralRules(locale)
  if (!rules) return undefined
  const shown: number[] = []
  for (let n = 0; n < 200; n++) {
    const selected = n === 0 && branches.has('zero') ? 'zero' : rules.select(n)
    if ((branches.has(selected) ? selected : 'other') === category) shown.push(n)
  }
  return shown
}

const RULES = new Map<string, Intl.PluralRules | undefined>()

function pluralRules(locale: string): Intl.PluralRules | undefined {
  // Only the languages the table knows, so this never answers for one the
  // plural-coverage check would call unknown.
  if (!requiredPluralCategories(locale).known) return undefined
  const tag = locale.replace(/_/g, '-')
  if (!RULES.has(tag)) {
    let rules: Intl.PluralRules | undefined
    try {
      // supportedLocalesOf throws on a tag that is not BCP 47, like `Base`.
      if (Intl.PluralRules.supportedLocalesOf([tag]).length > 0) rules = new Intl.PluralRules(tag)
    } catch {
      rules = undefined
    }
    RULES.set(tag, rules)
  }
  return RULES.get(tag)
}
