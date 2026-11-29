import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig, parseConfig } from '../src/core/config.js'
import { assembleLegacyCatalogs } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import type { Issue } from '../src/core/types.js'
import { exitCodeFor, lint } from '../src/lint.js'
import { branchRepo, withTempDir } from './git-fixture.js'
import { loadFixture } from './helpers.js'

/**
 * Which branch of a variation tree has to exist, and which source string each
 * branch is held to. Plural branches are grammar and differ per language;
 * device branches are structure; width breakpoints are per language.
 */

const unit = (value: string, state = 'translated') => ({ stringUnit: { state, value } })

const plural = (branches: Record<string, string>) => ({
  variations: {
    plural: Object.fromEntries(Object.entries(branches).map(([k, v]) => [k, unit(v)])),
  },
})

const json = (strings: Record<string, unknown>, sourceLanguage = 'en') =>
  JSON.stringify({ sourceLanguage, strings, version: '1.0' }, null, 2)

const analyzeStrings = (strings: Record<string, unknown>, yaml = '', sourceLanguage = 'en') =>
  analyze([parseXcstrings('App/L.xcstrings', json(strings, sourceLanguage))], parseConfig(yaml))

/** `class key language detail`, for every issue but plural coverage. */
const described = (issues: Issue[]) =>
  issues
    .filter((i) => i.class !== 'pluralCoverage')
    .map((i) => `${i.severity} ${i.class} ${i.key} ${i.language ?? '-'}${i.detail ? ` ${i.detail}` : ''}`)

describe('plural branches a language does not use', () => {
  const en = plural({ one: '%lld message', other: '%lld messages' })

  it('accepts Chinese, Japanese and Korean plurals that have only other', () => {
    // Regression: each was `missing plural.one`, at 0% coverage -- for what
    // Xcode's own editor writes, and xcstringstool compiles.
    const result = analyzeStrings({
      '%lld messages': {
        localizations: {
          en,
          ja: plural({ other: '%lld件のメッセージ' }),
          'zh-Hans': plural({ other: '%lld 条消息' }),
          ko: plural({ other: '메시지 %lld개' }),
        },
      },
    })
    expect(result.issues).toEqual([])
    for (const language of ['ja', 'ko', 'zh-Hans']) {
      expect(result.coverage[language]).toMatchObject({ translatable: 1, translated: 1 })
    }
  })

  it('accepts a Japanese string that does not vary by plural', () => {
    // The only form Japanese has is `other`; a plain string is that form.
    const { issues } = analyzeStrings({
      '%lld messages': { localizations: { en, ja: unit('%lld件のメッセージ') } },
    })
    expect(issues).toEqual([])
  })

  it('still wants a German string to vary by plural when English does', () => {
    const { issues } = analyzeStrings({
      '%lld messages': { localizations: { en, de: unit('%lld Nachrichten') } },
    })
    expect(described(issues)).toEqual([
      'error missing %lld messages de missing plural.one, plural.other',
    ])
  })

  it('still reports a German plural without one', () => {
    const { issues } = analyzeStrings({
      '%lld messages': { localizations: { en, de: plural({ other: '%lld Nachrichten' }) } },
    })
    expect(described(issues)).toEqual(['error missing %lld messages de missing plural.one'])
  })

  it('reports a plural group without other in any language', () => {
    // Foundation shows "(null)" for every number the group has no form for.
    const { issues } = analyzeStrings({
      '%lld messages': {
        localizations: {
          en,
          de: plural({ one: '%lld Nachricht' }),
          ja: plural({ one: '%lld件のメッセージ' }),
        },
      },
    })
    expect(described(issues)).toEqual([
      'error missing %lld messages de missing plural.other',
      'error missing %lld messages ja missing plural.other',
    ])
  })

  it('does not ask German for the zero form an English source opts into', () => {
    const { issues } = analyzeStrings({
      '%lld items': {
        localizations: {
          en: plural({ zero: 'No items', one: '%lld item', other: '%lld items' }),
          de: plural({ one: '%lld Artikel', other: '%lld Artikel' }),
        },
      },
    })
    expect(described(issues)).toEqual([])
  })

  it('still asks Latvian for it, which uses zero', () => {
    const { issues } = analyzeStrings({
      '%lld items': {
        localizations: {
          en: plural({ zero: 'No items', one: '%lld item', other: '%lld items' }),
          lv: plural({ one: '%lld vienums', other: '%lld vienumi' }),
        },
      },
    })
    expect(described(issues)).toEqual(['error missing %lld items lv missing plural.zero'])
  })

  it('does not ask English for the few and many forms of a Russian source', () => {
    const { issues } = analyzeStrings(
      {
        files: {
          extractionState: 'manual',
          localizations: {
            ru: plural({ one: '%lld файл', few: '%lld файла', many: '%lld файлов', other: '%lld файла' }),
            en: plural({ one: '%lld file', other: '%lld files' }),
          },
        },
      },
      '',
      'ru',
    )
    expect(described(issues)).toEqual([])
  })

  it('keeps every source branch for a language it has no plural data for', () => {
    const { issues } = analyzeStrings({
      '%lld messages': { localizations: { en, xx: plural({ other: '%lld xx' }) } },
    })
    expect(described(issues)).toEqual(['error missing %lld messages xx missing plural.one'])
  })

  it('matches device branches exactly and plural branches per language under them', () => {
    const tree = (ipad: Record<string, string>, other: string) => ({
      variations: {
        device: { ipad: plural(ipad), other: unit(other) },
      },
    })
    const { issues } = analyzeStrings({
      sidebar: {
        extractionState: 'manual',
        localizations: {
          en: tree({ one: '%lld item', other: '%lld items' }, 'Swipe'),
          ja: tree({ other: '%lld項目' }, 'スワイプ'),
          ko: { variations: { device: { other: unit('스와이프') } } },
        },
      },
    })
    expect(described(issues)).toEqual([
      'error missing sidebar ko missing device.ipad / plural.other',
    ])
  })

  it('no longer reports the Japanese plurals in the fixtures as missing', () => {
    for (const [name, key] of [
      ['plurals.xcstrings', 'message.count'],
      ['variations.xcstrings', 'inbox.count'],
    ] as const) {
      const { issues, coverage } = analyze(
        [parseXcstrings(`App/${name}`, loadFixture('xcstrings', name))],
        defaultConfig(),
      )
      expect(issues.filter((i) => i.key === key && i.language === 'ja')).toEqual([])
      expect(coverage.ja!.translated).toBe(1)
    }
  })

  it('does not block a change that adds a Japanese plural with only other, in ratchet mode', () => {
    withTempDir((dir) => {
      const strings = (extra: Record<string, unknown>) =>
        json({ Hello: { localizations: { en: unit('Hello'), ja: unit('こんにちは') } }, ...extra })
      branchRepo(
        dir,
        { 'App/L.xcstrings': strings({}) },
        {
          'App/L.xcstrings': strings({
            '%lld messages': { localizations: { en, ja: plural({ other: '%lld件' }) } },
          }),
        },
      )
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('width breakpoints', () => {
  const width = (branches: Record<string, string>) => ({
    variations: {
      width: Object.fromEntries(Object.entries(branches).map(([k, v]) => [k, unit(v)])),
    },
  })

  it('accepts a language that picks its own breakpoints', () => {
    // What Xcode's migrator writes for stringsdict width rules: each language
    // keeps its own, and the runtime picks the nearest. Regression: German
    // read as `missing width.20`.
    const { issues, coverage } = analyzeStrings({
      welcome_banner: {
        extractionState: 'migrated',
        localizations: {
          en: width({ 1: 'Welcome', 20: 'Welcome to the app' }),
          de: width({ 1: 'Willkommen', 50: 'Willkommen in der wunderbaren App' }),
        },
      },
    })
    expect(issues).toEqual([])
    expect(coverage.de).toMatchObject({ translated: 1, percent: 100 })
  })

  it('still checks every width the language has', () => {
    const { issues } = analyzeStrings({
      welcome_banner: {
        extractionState: 'migrated',
        localizations: {
          en: width({ 1: 'Welcome', 20: 'Welcome to the app' }),
          de: width({ 1: 'Willkommen', 50: '' }),
        },
      },
    })
    expect(described(issues)).toEqual(['error empty welcome_banner de width.50'])
  })

  it('keeps device branches strict above the widths', () => {
    const tree = (iphone: Record<string, string>, ipad?: string) => ({
      variations: {
        device: { iphone: width(iphone), ...(ipad === undefined ? {} : { ipad: unit(ipad) }) },
      },
    })
    const { issues } = analyzeStrings({
      hint: {
        extractionState: 'manual',
        localizations: {
          en: tree({ 1: 'Tap', 20: 'Tap to continue' }, 'Tap or click'),
          de: tree({ 1: 'Tippen', 50: 'Zum Fortfahren tippen' }, 'Tippen oder klicken'),
          fr: tree({ 1: 'Touchez', 30: 'Touchez pour continuer' }),
        },
      },
    })
    expect(described(issues)).toEqual(['error missing hint fr missing device.ipad'])
  })

  it('checks a width the source does not have against the same device branch', () => {
    // Regression: German at width 50 was compared with whatever the source
    // listed first -- here the iPad string -- and its crash went unseen.
    const { issues } = analyzeStrings({
      count: {
        extractionState: 'manual',
        localizations: {
          en: {
            variations: {
              device: { ipad: unit('Tap %@'), iphone: width({ 1: '%lld', 20: '%lld items' }) },
            },
          },
          de: {
            variations: {
              device: { ipad: unit('Tippen %@'), iphone: width({ 1: '%lld', 50: '%@ Artikel' }) },
            },
          },
        },
      },
    })
    expect(issues.map((i) => i.message)).toEqual([
      'de [device.iphone / width.50]: expected %lld at position 1, found %@',
    ])
  })

  it('accepts other breakpoints in a legacy stringsdict width rule', () => {
    const table = (branches: Record<string, string>) =>
      '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
      '<key>welcome</key><dict><key>NSStringVariableWidthRuleType</key><dict>' +
      Object.entries(branches)
        .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
        .join('') +
      '</dict></dict></dict></plist>'
    const catalogs = assembleLegacyCatalogs([
      { path: 'App/en.lproj/L.stringsdict', buffer: Buffer.from(table({ 1: 'Hi', 20: 'Welcome' })) },
      { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(table({ 1: 'Hallo', 50: 'Willkommen' })) },
    ])
    const { issues, coverage } = analyze(catalogs, defaultConfig())
    expect(issues).toEqual([])
    expect(coverage.de).toMatchObject({ translated: 1 })
  })

  it('does not call a change of breakpoints new in ratchet mode', () => {
    withTempDir((dir) => {
      const strings = (de: Record<string, string>) =>
        json({
          welcome_banner: {
            extractionState: 'migrated',
            localizations: { en: width({ 1: 'Welcome', 20: 'Welcome to the app' }), de: width(de) },
          },
        })
      branchRepo(
        dir,
        { 'App/L.xcstrings': strings({ 1: 'Willkommen', 20: 'Willkommen in der App' }) },
        { 'App/L.xcstrings': strings({ 1: 'Willkommen', 50: 'Willkommen in der App' }) },
      )
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})
