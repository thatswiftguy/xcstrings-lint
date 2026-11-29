import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig } from '../src/core/config.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import { collectLeaves, leafPathLabel, leafShape } from '../src/core/parse/value-node.js'
import { CatalogParseError } from '../src/core/types.js'
import { loadFixture } from './helpers.js'

const parse = (name: string) =>
  parseXcstrings(`Fixtures/${name}`, loadFixture('xcstrings', name))

describe('catalog shape', () => {
  it('reads source language, version and every language present', () => {
    const catalog = parse('complete.xcstrings')
    expect(catalog.sourceLanguage).toBe('en')
    expect(catalog.version).toBe('1.0')
    expect(catalog.format).toBe('xcstrings')
    expect(catalog.path).toBe('Fixtures/complete.xcstrings')
    expect(catalog.languages).toEqual(['de', 'en', 'fr'])
  })

  it('preserves entry order and per-entry metadata', () => {
    const catalog = parse('complete.xcstrings')
    expect(catalog.entries.map((e) => e.key)).toEqual([
      'app.greeting',
      'app.title',
      'settings.done',
    ])
    const greeting = catalog.entries[0]!
    expect(greeting.comment).toBe('Shown on the home screen')
    expect(greeting.extractionState).toBe('manual')
    expect(greeting.shouldTranslate).toBe(true)
    expect(Object.keys(greeting.localizations).sort()).toEqual(['de', 'en', 'fr'])
    expect(greeting.localizations.de!.unit).toEqual({
      state: 'translated',
      value: 'Hallo',
    })
  })
})

describe('line resolution', () => {
  it('points each key at its own line, not line 1', () => {
    const catalog = parse('complete.xcstrings')
    expect(catalog.entries.map((e) => e.loc.line)).toEqual([4, 28, 51])
    expect(catalog.entries[0]!.loc.file).toBe('Fixtures/complete.xcstrings')
  })

  it('points a localization at its stringUnit, which is where a bad value lives', () => {
    const catalog = parse('complete.xcstrings')
    // "de" key is on line 8; its stringUnit opens on line 9.
    expect(catalog.entries[0]!.localizations.de!.loc.line).toBe(9)
  })

  it('falls back to the language key when there is no top-level stringUnit', () => {
    const catalog = parse('variations.xcstrings')
    // inbox.count / "en" is on line 8 and has variations rather than a unit.
    expect(catalog.entries[0]!.localizations.en!.loc.line).toBe(8)
  })

  it('gives every variation branch a distinct line', () => {
    const catalog = parse('variations.xcstrings')
    const en = catalog.entries[0]!.localizations.en!
    const lines = collectLeaves(en).map((l) => l.loc.line)
    expect(new Set(lines).size).toBe(lines.length)
    expect(Math.min(...lines)).toBeGreaterThan(8)
  })
})

describe('variations', () => {
  it('parses a flat plural group', () => {
    const catalog = parse('variations.xcstrings')
    const entry = catalog.entries.find((e) => e.key === 'inbox.count')!
    const en = entry.localizations.en!
    expect(en.variations).toHaveLength(1)
    expect(en.variations![0]!.kind).toBe('plural')
    expect(Object.keys(en.variations![0]!.branches).sort()).toEqual(['one', 'other'])
    expect(Object.keys(entry.localizations.ja!.variations![0]!.branches)).toEqual(['other'])
  })

  it('parses device variations with a nested plural group', () => {
    const catalog = parse('variations.xcstrings')
    const entry = catalog.entries.find((e) => e.key === 'sidebar.hint')!
    const shape = [...leafShape(entry.localizations.en!)].sort()
    expect(shape).toEqual([
      'device.ipad / plural.one',
      'device.ipad / plural.other',
      'device.iphone',
    ])
    expect([...leafShape(entry.localizations.de!)].sort()).toEqual(shape)
  })

  it('collects leaf values in tree order', () => {
    const catalog = parse('variations.xcstrings')
    const entry = catalog.entries.find((e) => e.key === 'sidebar.hint')!
    const leaves = collectLeaves(entry.localizations.en!)
    expect(leaves.map((l) => [leafPathLabel(l.path), l.unit.value])).toEqual([
      ['device.ipad / plural.one', '%lld item in the sidebar'],
      ['device.ipad / plural.other', '%lld items in the sidebar'],
      ['device.iphone', 'Swipe for the menu'],
    ])
  })
})

describe('width variations', () => {
  // The shape Xcode's own "Migrate to String Catalog" writes for a stringsdict
  // NSStringVariableWidthRuleType, and xcstringstool compiles back to one.
  const unit = (value: string, state = 'translated') => ({ stringUnit: { state, value } })
  const widths = (branches: Record<string, unknown>) => ({ variations: { width: branches } })
  const english = widths({ 1: unit('Welcome'), 20: unit('Welcome to the app') })
  const catalog = (de: unknown, en: unknown = english) =>
    parseXcstrings(
      'App/L.xcstrings',
      JSON.stringify({
        sourceLanguage: 'en',
        version: '1.3',
        strings: { welcome_banner: { extractionState: 'migrated', localizations: { en, de } } },
      }),
    )
  const issuesFor = (de: unknown, en?: unknown) =>
    analyze([catalog(de, en)], defaultConfig()).issues.map((i) => [i.class, i.language, i.detail])

  it('reads them as a width group rather than dropping them', () => {
    const de = catalog(widths({ 1: unit('Willkommen'), 20: unit('Willkommen in der App') }))
      .entries[0]!.localizations.de!
    expect(de.variations!.map((g) => g.kind)).toEqual(['width'])
    expect(collectLeaves(de).map((l) => [leafPathLabel(l.path), l.unit.value])).toEqual([
      ['width.1', 'Willkommen'],
      ['width.20', 'Willkommen in der App'],
    ])
  })

  it('still drops a kind xcstringstool rejects', () => {
    const gendered = catalog({ variations: { gender: { male: unit('Er') } } })
    expect(gendered.entries[0]!.localizations.de!.variations).toBeUndefined()
  })

  it('finds nothing wrong with a complete translation, and no orphan either', () => {
    const complete = catalog(widths({ 1: unit('Willkommen'), 20: unit('Willkommen in der App') }))
    const { issues, coverage } = analyze([complete], defaultConfig())
    expect(issues).toEqual([])
    expect(coverage.de).toMatchObject({ translated: 1, percent: 100 })
  })

  it('checks each width branch on its own', () => {
    expect(issuesFor(widths({ 1: unit('Willkommen'), 20: unit('') }))).toEqual([
      ['empty', 'de', 'width.20'],
    ])
    expect(issuesFor(widths({ 1: unit('Willkommen'), 20: unit('Willkommen', 'new') }))).toEqual([
      ['new', 'de', 'width.20'],
    ])
  })

  it('finds width groups nested under a device, and plurals nested under a width', () => {
    const nested = catalog({
      variations: {
        device: {
          iphone: widths({
            1: { variations: { plural: { one: unit('%lld Ding'), other: unit('%lld Dinge') } } },
          }),
        },
      },
    }).entries[0]!.localizations.de!
    expect([...leafShape(nested)]).toEqual([
      'device.iphone / width.1 / plural.one',
      'device.iphone / width.1 / plural.other',
    ])
  })
})

describe('App Shortcuts phrase sets', () => {
  // xcstringstool compiles this fixture without complaint, every language with
  // its own number of phrases.
  const catalog = parse('AppShortcuts.xcstrings')
  const localization = (key: string, language: string) =>
    catalog.entries.find((e) => e.key.startsWith(key))!.localizations[language]!
  const { issues, coverage } = analyze([catalog], defaultConfig())
  const issuesFor = (key: string) =>
    issues
      .filter((i) => i.key.startsWith(key))
      .map((i) => [i.class, i.language, i.severity])
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))

  it('reads every phrase as a leaf at the localization itself, with its own line', () => {
    const leaves = collectLeaves(localization('Log water', 'fr'))
    expect(leaves.map((l) => [leafPathLabel(l.path), l.unit.state])).toEqual([
      ['', 'translated'],
      ['', 'translated'],
      ['', 'translated'],
    ])
    expect(leaves[0]!.unit.value).toBe("Enregistrer de l'eau avec ${applicationName}")
    expect(new Set(leaves.map((l) => l.loc.line)).size).toBe(3)
  })

  it('passes translated sets whatever their size, with no placeholder complaints', () => {
    // en has two phrases, de one, fr three.
    expect(issuesFor('Log water')).toEqual([])
  })

  it('reports an empty or untranslated set as such, not as missing', () => {
    expect(issuesFor('Show my stats')).toEqual([
      ['needsReview', 'de', 'warn'],
      ['empty', 'fr', 'error'],
    ])
    expect(issuesFor('Start a workout')).toEqual([
      ['empty', 'de', 'error'],
      ['missing', 'fr', 'error'],
    ])
  })

  it('counts a set toward coverage like any other translation', () => {
    expect(coverage.de).toMatchObject({ translatable: 3, translated: 2 })
    expect(coverage.fr).toMatchObject({ translatable: 3, translated: 1 })
  })
})

describe('substitutions', () => {
  it('parses named substitutions with their own plural trees', () => {
    const catalog = parse('variations.xcstrings')
    const entry = catalog.entries.find((e) => e.key === 'transfer.summary')!
    const en = entry.localizations.en!
    expect(en.unit!.value).toBe('%1$#@files@ in %2$#@folders@')
    expect(Object.keys(en.substitutions!).sort()).toEqual(['files', 'folders'])

    const files = en.substitutions!.files!
    expect(files.argNum).toBe(1)
    expect(files.formatSpecifier).toBe('lld')
    expect(collectLeaves(files).map((l) => l.unit.value)).toEqual(['%arg file', '%arg files'])
  })
})

describe('tolerated edge cases', () => {
  const catalog = parse('edge.xcstrings')
  const byKey = (k: string) => catalog.entries.find((e) => e.key === k)

  it('skips the empty key rather than crashing', () => {
    expect(catalog.entries.map((e) => e.key)).not.toContain('')
    expect(catalog.entries).toHaveLength(6)
  })

  it('treats an entry with no localizations block as having none', () => {
    expect(byKey('bare.entry')!.localizations).toEqual({})
    expect(byKey('no.localizations')!.localizations).toEqual({})
    expect(byKey('empty.localizations')!.localizations).toEqual({})
  })

  it('defaults a missing state to translated and a missing value to empty', () => {
    expect(byKey('unit.without.state')!.localizations.de!.unit).toEqual({
      state: 'translated',
      value: 'Zustand fehlt',
    })
    expect(byKey('unit.without.value')!.localizations.de!.unit).toEqual({
      state: 'new',
      value: '',
    })
  })

  it('records shouldTranslate: false without dropping the entry', () => {
    expect(byKey('not.translatable')!.shouldTranslate).toBe(false)
  })

  it('still reports every language it saw', () => {
    expect(catalog.languages).toEqual(['de', 'en'])
  })
})

describe('failure modes', () => {
  it('rejects malformed JSON with a file, line and column', () => {
    let thrown: unknown
    try {
      parse('malformed.xcstrings')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CatalogParseError)
    const error = thrown as CatalogParseError
    expect(error.file).toBe('Fixtures/malformed.xcstrings')
    expect(error.line).toBe(1)
    expect(error.message).toMatch(/invalid JSON/)
    expect(error.message).not.toMatch(/undefined/)
  })

  it('rejects a non-object entry with the offending key named', () => {
    expect(() =>
      parseXcstrings('a.xcstrings', '{"strings":{"oops":"not an object"}}'),
    ).toThrowError(/entry "oops" must be a JSON object/)
  })

  it('rejects a top-level array', () => {
    expect(() => parseXcstrings('a.xcstrings', '[]')).toThrowError(/JSON object/)
  })

  it('turns a stack overflow on absurd nesting into a parse error naming the file', () => {
    const deep = '['.repeat(20_000) + ']'.repeat(20_000)
    let thrown: unknown
    try {
      parseXcstrings('App/Deep.xcstrings', `{"strings":{"k":{"x":${deep}}}}`)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(CatalogParseError)
    expect((thrown as CatalogParseError).file).toBe('App/Deep.xcstrings')
  })
})

describe('names that collide with Object.prototype', () => {
  // A language the entry lacks must read as absent, not as the inherited
  // `toString` method -- that "localization" had no location and crashed the
  // issue sort.
  const catalog = parseXcstrings(
    'App/L.xcstrings',
    JSON.stringify({
      sourceLanguage: 'en',
      strings: {
        Hello: { localizations: { toString: { stringUnit: { state: 'translated', value: 'x' } } } },
        Bye: { localizations: { de: { stringUnit: { state: 'translated', value: 'Tschüss' } } } },
        Zed: {},
      },
    }),
  )

  it('keeps them as plain names', () => {
    const bye = catalog.entries.find((e) => e.key === 'Bye')!
    expect(bye.localizations.toString).toBeUndefined()
    expect(bye.localizations.constructor).toBeUndefined()
    expect(catalog.languages).toEqual(['de', 'en', 'toString'])
  })

  it('analyzes the catalog without throwing', () => {
    const { issues } = analyze([catalog], defaultConfig())
    expect(issues.filter((i) => i.language === 'toString').map((i) => [i.key, i.class])).toEqual([
      ['Bye', 'missing'],
      ['Zed', 'missing'],
    ])
  })
})

describe('encoding', () => {
  it('parses a file with a UTF-8 BOM', () => {
    const catalog = parse('bom.xcstrings')
    expect(catalog.entries.map((e) => e.key)).toEqual(['bom.key'])
    expect(catalog.entries[0]!.loc.line).toBe(4)
  })
})
