import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/core/config.js'
import { canonicalLanguage } from '../src/core/language.js'
import { legacyFileInfo } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import { exitCodeFor, lint, type LintResult } from '../src/lint.js'
import {
  catalog,
  commit,
  git,
  initRepo,
  translated,
  withTempDir,
  writeFiles,
  type Files,
} from './git-fixture.js'

/**
 * Which languages there are, and which of them is the one being translated
 * from. Every catalog in a repository has to agree on both, or one catalog's
 * source language becomes a gap in every other.
 */

const run = (dir: string, yaml = '', options: Partial<Parameters<typeof lint>[0]> = {}) =>
  lint({ cwd: dir, configPath: '.xcstrings-lint.yml', config: parseConfig(yaml), ...options })

const check = (files: Files, yaml: string, body: (result: LintResult) => void): void =>
  withTempDir((dir) => {
    writeFiles(dir, files)
    body(run(dir, yaml))
  })

const problems = (result: LintResult) =>
  result.report.issues.map(
    (i) => `${i.severity} ${i.class} ${i.catalog} ${i.key} ${i.language ?? '-'}`,
  )

const strings = (entries: Record<string, string>): string =>
  Object.entries(entries)
    .map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)};\n`)
    .join('')

describe('one spelling per language', () => {
  it('reads pt_BR and pt-BR as one language', () => {
    expect(canonicalLanguage('pt_BR')).toBe('pt-BR')
    expect(canonicalLanguage('zh_Hans')).toBe('zh-Hans')
    expect(canonicalLanguage('Base')).toBe('Base')
    // Different localizations stay different.
    expect(canonicalLanguage('zh_CN')).toBe('zh-CN')
    expect(legacyFileInfo('App/pt_BR.lproj/InfoPlist.strings')?.language).toBe('pt-BR')
  })

  it('matches a pt_BR.lproj table with a String Catalog that writes pt-BR', () => {
    // Regression: each was reported missing the other spelling, with two
    // half-translated coverage rows for one Portuguese.
    check(
      {
        'App/en.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'We need the camera' }),
        'App/pt_BR.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Precisamos' }),
        'App/Localizable.xcstrings': catalog({ 'Hello world': translated('pt-BR') }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(result.report.result.languages).toEqual(['pt-BR'])
        expect(result.report.result.coverage['pt-BR']).toMatchObject({ translatable: 2, translated: 2 })
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('matches two legacy tables that spell the folder differently', () => {
    check(
      {
        'App/en.lproj/Localizable.strings': strings({ greeting: 'Hello' }),
        'App/pt-BR.lproj/Localizable.strings': strings({ greeting: 'Olá' }),
        'Settings.bundle/en.lproj/Root.strings': strings({ Version: 'Version' }),
        'Settings.bundle/pt_BR.lproj/Root.strings': strings({ Version: 'Versão' }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(result.report.result.languages).toEqual(['pt-BR'])
      },
    )
  })

  it('matches required and sourceLanguage in either spelling', () => {
    const config = parseConfig('sourceLanguage: en_GB\nrequired: [pt_BR, pt-BR, zh_Hans]')
    expect(config.sourceLanguage).toBe('en-GB')
    expect(config.required).toEqual(['pt-BR', 'zh-Hans'])

    check(
      { 'App/L.xcstrings': catalog({ Hello: translated('en', 'pt-BR') }) },
      'required: [pt_BR]',
      (result) => {
        expect(result.report.shortfalls).toEqual([])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('reads the block spelled like the catalog when an entry has both', () => {
    const both = (first: string, second: string) =>
      parseXcstrings(
        'App/L.xcstrings',
        `{"sourceLanguage":"en","strings":{"k":{"localizations":{` +
          `"${first}":{"stringUnit":{"state":"translated","value":"${first}"}},` +
          `"${second}":{"stringUnit":{"state":"translated","value":"${second}"}}}}}}`,
      )
    for (const parsed of [both('pt_BR', 'pt-BR'), both('pt-BR', 'pt_BR')]) {
      expect(parsed.languages).toEqual(['en', 'pt-BR'])
      expect(parsed.entries[0]!.localizations['pt-BR']!.unit!.value).toBe('pt-BR')
    }
  })

  it('reads a String Catalog whose sourceLanguage has an underscore', () => {
    const parsed = parseXcstrings('App/L.xcstrings', '{"sourceLanguage":"en_GB","strings":{}}')
    expect(parsed.sourceLanguage).toBe('en-GB')
  })

  it('sees nothing new when a change renames pt_BR.lproj to pt-BR.lproj', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'App/en.lproj/L.strings': strings({ greeting: 'Hello', bye: 'Bye' }),
        'App/pt_BR.lproj/L.strings': strings({ greeting: 'Olá' }),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      git(dir, 'mv', 'App/pt_BR.lproj', 'App/pt-BR.lproj')
      commit(dir, {}, 'rename')
      const result = run(dir, '', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.fixed).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['bye', 'pt-BR']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})
