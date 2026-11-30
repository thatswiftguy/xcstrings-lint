import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig, parseConfig } from '../src/core/config.js'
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

  it('reads a missing state as untranslated and a missing value as empty', () => {
    // xcstringstool refuses a unit with no state ("Missing required key
    // 'state'"), so it is no translator's sign-off.
    expect(byKey('unit.without.state')!.localizations.de!.unit).toEqual({
      state: 'new',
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

describe('shapes xcstringstool refuses to compile', () => {
  // Each of these is a hard error in `xcrun xcstringstool compile`, quoted
  // beside it. None may read as a finished translation.
  const unit = (value: string, state = 'translated') => ({ stringUnit: { state, value } })
  const plural = (branches: Record<string, unknown>) => ({ variations: { plural: branches } })
  const catalog = (localizations: Record<string, unknown>) =>
    parseXcstrings(
      'App/L.xcstrings',
      JSON.stringify({ sourceLanguage: 'en', strings: { items: { localizations } } }, null, 2),
    )
  const lint = (localizations: Record<string, unknown>, yaml = '') =>
    analyze([catalog(localizations)], parseConfig(yaml))
  const issuesOf = (localizations: Record<string, unknown>, yaml = '') =>
    lint(localizations, yaml).issues.map((i) => [i.class, i.language, i.severity, i.detail])
  const en = plural({ one: unit('%lld item'), other: unit('%lld items') })

  it('reports an empty branch object instead of counting it as a plural category', () => {
    // "Missing required key 'stringUnit' inside ... 'pl' -> 'variations' -> 'plural' -> 'few'"
    const pl = plural({ one: unit('%lld rzecz'), few: {}, many: {}, other: unit('%lld rzeczy') })
    for (const yaml of ['', 'pluralCoverage: error']) {
      const result = lint({ en, pl }, yaml)
      expect(result.issues.map((i) => [i.class, i.severity, i.detail])).toEqual([
        ['empty', 'error', 'plural.few'],
      ])
      expect(result.coverage.pl).toMatchObject({ translated: 0 })
    }
  })

  it('reads an empty branch or substitution as an untranslated empty string', () => {
    const de = catalog({ de: plural({ one: {}, other: unit('x') }) }).entries[0]!.localizations.de!
    expect(de.variations![0]!.branches.one!.unit).toEqual({ state: 'new', value: '' })
  })

  it('reports a localization whose substitutions have no format string as missing', () => {
    // "Missing required key 'stringUnit' inside 'strings' -> 'items' -> 'localizations' -> 'de'"
    const forms = plural({ one: unit('%arg item'), other: unit('%arg items') })
    const substitutions = { n: { formatSpecifier: 'lld', ...forms } }
    const source = { ...unit('%#@n@ items'), substitutions }
    expect(issuesOf({ en: source, de: { substitutions } })).toEqual([
      ['missing', 'de', 'error', undefined],
    ])
  })

  it('reports an empty substitution, and an empty branch inside one', () => {
    // "Missing required key 'stringUnit' inside ... 'substitutions' -> 'n'"
    const withSub = (n: unknown) => ({ ...unit('%#@n@'), substitutions: { n } })
    const forms = plural({ one: unit('%arg item'), other: unit('%arg items') })
    const source = withSub({ formatSpecifier: 'lld', ...forms })
    // Each named after the substitution it is in. An empty substitution has
    // none of the plural forms the source's has, which is what is reported
    // first; it still blocks, and still counts as untranslated.
    expect(issuesOf({ en: source, de: withSub({ formatSpecifier: 'lld' }) })).toEqual([
      ['missing', 'de', 'error', 'missing n / plural.one, n / plural.other'],
    ])
    expect(issuesOf({ en: source, de: withSub({ formatSpecifier: 'lld' }) }, 'failOn: [empty]')).toEqual([
      ['empty', 'de', 'error', 'n'],
    ])
    const emptyBranch = { formatSpecifier: 'lld', ...plural({ one: {}, other: unit('%arg') }) }
    expect(issuesOf({ en: source, de: withSub(emptyBranch) })).toEqual([
      ['empty', 'de', 'error', 'n / plural.one'],
    ])
  })

  it('blocks on a unit with no state', () => {
    // "Missing required key 'state' inside ... 'de' -> 'stringUnit'"
    const issues = issuesOf({ en: unit('Items'), de: { stringUnit: { value: 'Artikel' } } })
    expect(issues).toEqual([['new', 'de', 'error', undefined]])
  })

  it('rejects a branch or localization that is not an object, naming where it is', () => {
    // "Expected dictionary for key 'few' inside ... 'plural'"
    const branch = () => catalog({ en, pl: plural({ one: unit('x'), few: 'y', other: unit('z') }) })
    expect(branch).toThrow(CatalogParseError)
    expect(branch).toThrow(
      /entry "items": localizations\.pl\.variations\.plural\.few must be a JSON object, found string/,
    )
    expect(branch).toThrow(/at line \d+/)
    // "Expected dictionary for key 'de' inside ... 'localizations'". Skipped,
    // this one made German vanish from the run when it had nothing else.
    expect(() => catalog({ en: unit('Items'), de: 'Artikel' })).toThrow(
      /localizations\.de must be a JSON object, found string/,
    )
    expect(() => catalog({ en: { ...unit('%#@n@'), substitutions: { n: 'x' } } })).toThrow(
      /localizations\.en\.substitutions\.n must be a JSON object/,
    )
  })

  it('leaves alone every shape that does compile', () => {
    const device = {
      variations: {
        device: {
          iphone: plural({ one: unit('%lld Ding'), other: unit('%lld Dinge') }),
          mac: unit('Dinge: %lld'),
        },
      },
    }
    const source = {
      variations: {
        device: {
          iphone: plural({ one: unit('%lld item'), other: unit('%lld items') }),
          mac: unit('Items: %lld'),
        },
      },
    }
    // A branch that only varies further has no unit of its own, and that is fine.
    expect(issuesOf({ en: source, de: device })).toEqual([])
    // A state Xcode does not use still compiles.
    expect(issuesOf({ en: unit('Items'), de: unit('Artikel', 'reviewed') })).toEqual([])
    // As does an empty variations object -- it still says nothing in German.
    expect(issuesOf({ en: unit('Items'), de: { variations: {} } })).toEqual([
      ['missing', 'de', 'error', undefined],
    ])
  })

  it('reads a null localization as no translation, the way xcstringstool compiles it', () => {
    // `xcrun xcstringstool compile` exits 0 on `"de": null`, and the de.lproj
    // table it writes leaves the key out. This used to be an unreadable
    // catalog: exit 2, and every other issue in the file went unreported.
    const parsed = parseXcstrings(
      'App/L.xcstrings',
      JSON.stringify({
        sourceLanguage: 'en',
        strings: {
          items: { localizations: { en: unit('Items'), de: null } },
          bye: { localizations: { en: unit('Bye'), de: unit('Tschüss') } },
        },
      }),
    )
    expect(Object.keys(parsed.entries[0]!.localizations)).toEqual(['en'])
    expect(parsed.languages).toEqual(['de', 'en'])
    const { issues } = analyze([parsed], parseConfig(''))
    expect(issues.map((i) => [i.class, i.key, i.language, i.severity])).toEqual([
      ['missing', 'items', 'de', 'error'],
    ])
    // A language that is null in every entry is not one this catalog has:
    // xcstringstool writes no de.lproj table for it at all. It is still
    // checked when another catalog has it or `required` names it.
    expect(catalog({ en: unit('Items'), de: null }).languages).toEqual(['en'])
    expect(issuesOf({ en: unit('Items'), de: null }, 'required: [de]')).toEqual([
      ['missing', 'de', 'error', undefined],
    ])
    // Only at the language level. Anything else there is still refused --
    // "Expected dictionary for key 'de' inside ... 'localizations'" -- and so
    // is a null one level down: "Missing required value for key 'one' inside
    // ... 'de' -> 'variations' -> 'plural'", and likewise for a substitution.
    for (const de of [3, false, [], 'Artikel']) {
      expect(() => catalog({ en: unit('Items'), de })).toThrow(
        /localizations\.de must be a JSON object/,
      )
    }
    expect(() => catalog({ en, de: plural({ one: null, other: unit('%lld x') }) })).toThrow(
      /localizations\.de\.variations\.plural\.one must be a JSON object, found null/,
    )
    expect(() => catalog({ en: { ...unit('%#@n@'), substitutions: { n: null } } })).toThrow(
      /localizations\.en\.substitutions\.n must be a JSON object, found null/,
    )
  })
})

describe('names declared twice', () => {
  // JSON leaves duplicate names undefined. xcstringstool -- what the build
  // runs -- keeps the first copy at every level, as do JSONDecoder and
  // JSONSerialization. Each catalog is written out by hand, since
  // JSON.stringify cannot repeat a name.
  const unit = (value: string, state = 'translated') =>
    `{"stringUnit":{"state":"${state}","value":"${value}"}}`
  const catalog = (strings: string) =>
    parseXcstrings('App/L.xcstrings', `{"sourceLanguage":"en","strings":{\n${strings}\n}}`)
  const issuesOf = (strings: string) =>
    analyze([catalog(strings)], defaultConfig())
      .issues.map((i) => [i.class, i.language, i.message])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const discarded = (line: number) =>
    `is declared more than once; the declaration on line ${line} is silently discarded`

  it('checks the first copy of a key, which is the one that ships', () => {
    const strings =
      `"hello":{"localizations":{"en":${unit('Hi')},"de":${unit('Hallo')}}},\n` +
      `"farewell":{"localizations":{"en":${unit('Bye')}}},\n` +
      `"farewell":{"localizations":{"en":${unit('Bye')},"de":${unit('Tschüss')}}}`
    expect(issuesOf(strings)).toEqual([
      ['duplicateKey', undefined, `"farewell" ${discarded(4)}`],
      ['missing', 'de', 'no de translation'],
    ])
    expect(analyze([catalog(strings)], defaultConfig()).coverage.de).toMatchObject({
      translatable: 2,
      translated: 1,
    })
  })

  it('checks the first of two language blocks and reports the second', () => {
    const greeting = (first: string, second: string) =>
      `"greeting":{"localizations":{"en":${unit('Hello')},"de":${first},"de":${second}}}`
    expect(issuesOf(greeting(unit('', 'new'), unit('Hallo')))).toEqual([
      ['duplicateKey', 'de', `de: "greeting" (localizations.de) ${discarded(2)}`],
      ['empty', 'de', 'de translation is empty'],
    ])
    expect(issuesOf(greeting(unit('Hallo'), unit(''))).map(([cls]) => cls)).toEqual([
      'duplicateKey',
    ])
  })

  it('reads the first of two values', () => {
    const de = '{"stringUnit":{"state":"translated","value":"","value":"Name"}}'
    expect(issuesOf(`"name":{"localizations":{"en":${unit('Name')},"de":${de}}}`)).toEqual([
      ['duplicateKey', 'de', `de: "name" (localizations.de.stringUnit.value) ${discarded(2)}`],
      ['empty', 'de', 'de translation is empty'],
    ])
  })

  it('reads the first of two plural forms', () => {
    const plural = (one: string, other: string, extra = '') =>
      `{"variations":{"plural":{"one":${unit(one)},${extra}"other":${unit(other)}}}}`
    const en = plural('%lld item', '%lld items')
    const de = plural('%@ Ding', '%lld Dinge', `"one":${unit('%lld Ding')},`)
    expect(issuesOf(`"items":{"localizations":{"en":${en},"de":${de}}}`)).toEqual([
      [
        'duplicateKey',
        'de',
        `de: "items" (localizations.de.variations.plural.one) ${discarded(2)}`,
      ],
      ['formatSpecifier', 'de', 'de [plural.one]: expected %lld at position 1, found %@'],
    ])
  })

  it('reads the first of two substitutions', () => {
    const forms = (one: string) => `{"plural":{"one":${unit(one)},"other":${unit('%arg')}}}`
    const sub = (one: string) => `{"formatSpecifier":"lld","variations":${forms(one)}}`
    const subs = catalog(
      `"n":{"localizations":{"de":{"stringUnit":{"state":"translated","value":"%#@n@"},` +
        `"substitutions":{"n":${sub('')},"n":${sub('%arg')}}}}}`,
    )
    const n = subs.entries[0]!.localizations.de!.substitutions!.n!
    expect(collectLeaves(n).map((l) => l.unit.value)).toEqual(['', '%arg'])
    expect(subs.duplicateKeys.map((d) => d.path)).toEqual(['localizations.de.substitutions.n'])
  })

  it('reads the first of two entry fields', () => {
    const twice = catalog(
      `"logo":{"shouldTranslate":false,"shouldTranslate":true,"localizations":{}}`,
    )
    expect(twice.entries[0]!.shouldTranslate).toBe(false)
    expect(twice.duplicateKeys).toMatchObject([{ key: 'logo', path: 'shouldTranslate' }])
    expect(twice.duplicateKeys[0]!.language).toBeUndefined()
  })

  it('records nothing for a well-formed catalog, or for a repeated comment', () => {
    expect(parse('variations.xcstrings').duplicateKeys).toEqual([])
    expect(parse('complete.xcstrings').duplicateKeys).toEqual([])
    // A comment never reaches the app, so it is no reason to block a merge.
    const comments = catalog(`"logo":{"comment":"A","comment":"B","localizations":{}}`)
    expect(comments.duplicateKeys).toEqual([])
    expect(comments.entries[0]!.comment).toBe('A')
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
