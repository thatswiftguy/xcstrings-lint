import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { defaultConfig, parseConfig } from '../src/core/config.js'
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
