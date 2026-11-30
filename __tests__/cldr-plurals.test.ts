import { describe, expect, it } from 'vitest'
import {
  baseLanguage,
  integersShownWith,
  missingPluralCategories,
  requiredPluralCategories,
  tabulatedLanguages,
} from '../src/core/cldr-plurals.js'

describe('required categories', () => {
  it.each([
    ['en', ['one', 'other']],
    ['de', ['one', 'other']],
    ['ja', ['other']],
    ['zh', ['other']],
    ['ko', ['other']],
    ['pl', ['one', 'few', 'many', 'other']],
    ['ru', ['one', 'few', 'many', 'other']],
    ['cs', ['one', 'few', 'many', 'other']],
    ['hr', ['one', 'few', 'other']],
    ['ro', ['one', 'few', 'other']],
    ['sl', ['one', 'two', 'few', 'other']],
    ['ga', ['one', 'two', 'few', 'many', 'other']],
    ['he', ['one', 'two', 'other']],
    ['lv', ['zero', 'one', 'other']],
    ['ar', ['zero', 'one', 'two', 'few', 'many', 'other']],
    ['cy', ['zero', 'one', 'two', 'few', 'many', 'other']],
    ['fr', ['one', 'many', 'other']],
    ['es', ['one', 'many', 'other']],
  ])('%s', (locale, expected) => {
    expect(requiredPluralCategories(locale).categories).toEqual(expected)
  })

  it('always includes other', () => {
    for (const locale of ['en', 'ja', 'pl', 'ar', 'lv', 'sl', 'qqq']) {
      expect(requiredPluralCategories(locale).categories).toContain('other')
    }
  })
})

describe('locale normalisation', () => {
  it.each([
    ['pt-BR', 'pt'],
    ['pt_PT', 'pt'],
    ['zh-Hans', 'zh'],
    ['zh_Hant', 'zh'],
    ['es-419', 'es'],
    ['en-GB', 'en'],
    ['fr-CA', 'fr'],
  ])('%s resolves through %s', (locale, base) => {
    expect(baseLanguage(locale)).toBe(base)
    expect(requiredPluralCategories(locale).categories).toEqual(
      requiredPluralCategories(base).categories,
    )
    expect(requiredPluralCategories(locale).known).toBe(true)
  })
})

describe('unknown locales', () => {
  it('falls back to one/other and says so', () => {
    const result = requiredPluralCategories('xyz')
    expect(result.categories).toEqual(['one', 'other'])
    expect(result.known).toBe(false)
  })
})

describe('missing categories', () => {
  it('reports what Polish is short of', () => {
    const { missing, known } = missingPluralCategories('pl', ['one', 'other'])
    expect(missing).toEqual(['few', 'many'])
    expect(known).toBe(true)
  })

  it('is satisfied by Japanese supplying only other', () => {
    expect(missingPluralCategories('ja', ['other']).missing).toEqual([])
  })

  it('does not complain about extra categories', () => {
    expect(missingPluralCategories('ja', ['one', 'other']).missing).toEqual([])
    expect(missingPluralCategories('en', ['one', 'few', 'other']).missing).toEqual([])
  })

  it('reports a missing other', () => {
    expect(missingPluralCategories('en', ['one']).missing).toEqual(['other'])
  })

  it('reports all six for Arabic given only one/other', () => {
    expect(missingPluralCategories('ar', ['one', 'other']).missing).toEqual([
      'zero',
      'two',
      'few',
      'many',
    ])
  })
})

describe('the table against CLDR', () => {
  const ORDER = ['zero', 'one', 'two', 'few', 'many', 'other']
  const cldr = (language: string): string[] | undefined => {
    let options: Intl.ResolvedPluralRulesOptions
    try {
      options = new Intl.PluralRules(language).resolvedOptions()
    } catch {
      return undefined // `root` is not a tag ICU accepts.
    }
    // Only when the runtime has data for this very language; for anything
    // else ICU quietly answers for its default locale.
    if (baseLanguage(options.locale) !== language) return undefined
    return [...options.pluralCategories].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b))
  }

  it('agrees with the runtime CLDR on every row it can check', () => {
    const checked = tabulatedLanguages().filter((language) => cldr(language) !== undefined)
    expect(checked.length).toBeGreaterThan(150)
    for (const language of checked) {
      expect([...requiredPluralCategories(language).categories], language).toEqual(cldr(language))
    }
  })

  it.each([
    // Regression: these Apple locales were absent, so their plurals were never
    // checked at all.
    ['gl', ['one', 'other']],
    ['mk', ['one', 'other']],
    ['si', ['one', 'other']],
    ['ti', ['one', 'other']],
    ['ln', ['one', 'other']],
    ['mg', ['one', 'other']],
    ['ak', ['one', 'other']],
    ['ceb', ['one', 'other']],
    ['ff', ['one', 'other']],
    ['kab', ['one', 'other']],
    ['lij', ['one', 'other']],
    ['sc', ['one', 'other']],
    ['pcm', ['one', 'other']],
    ['doi', ['one', 'other']],
    ['tl', ['one', 'other']],
    ['bm', ['other']],
    ['iu', ['one', 'two', 'other']],
    ['se', ['one', 'two', 'other']],
    ['sat', ['one', 'two', 'other']],
  ])('knows %s', (language, expected) => {
    expect(requiredPluralCategories(language)).toEqual({ categories: expected, known: true })
  })
})

describe('the numbers a branch is shown for', () => {
  const all = (...categories: string[]) => new Set(categories)

  it('is one number for a German or English one, several for a Russian one', () => {
    expect(integersShownWith('de', 'one', all('one', 'other'))).toEqual([1])
    expect(integersShownWith('en-GB', 'one', all('one', 'other'))).toEqual([1])
    expect(integersShownWith('ru', 'one', all('one', 'few', 'many', 'other'))).toEqual(
      expect.arrayContaining([1, 21, 31, 101]),
    )
  })

  it('counts 0 under a French one, unless the group has a zero form', () => {
    expect(integersShownWith('fr', 'one', all('one', 'many', 'other'))).toEqual([0, 1])
    expect(integersShownWith('fr', 'one', all('zero', 'one', 'many', 'other'))).toEqual([1])
    expect(integersShownWith('de', 'zero', all('zero', 'one', 'other'))).toEqual([0])
  })

  it('shows a number whose branch is absent with other', () => {
    expect(integersShownWith('ja', 'one', all('one', 'other'))).toEqual([])
    expect(integersShownWith('pl', 'other', all('one', 'other'))).toEqual(
      expect.arrayContaining([0, 2, 5, 22]),
    )
  })

  it('tells regional variants apart where CLDR does', () => {
    expect(integersShownWith('pt-PT', 'one', all('one', 'other'))).toEqual([1])
    expect(integersShownWith('pt_BR', 'one', all('one', 'other'))).toEqual([0, 1])
  })

  it('does not guess for a locale it has no rules for', () => {
    expect(integersShownWith('xx', 'one', all('one', 'other'))).toBeUndefined()
    expect(integersShownWith('Base', 'one', all('one', 'other'))).toBeUndefined()
    expect(integersShownWith('German', 'one', all('one', 'other'))).toBeUndefined()
  })
})
