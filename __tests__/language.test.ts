import { describe, expect, it } from 'vitest'
import { analyze } from '../src/core/analyze.js'
import { parseConfig } from '../src/core/config.js'
import { canonicalLanguage, developmentLanguage } from '../src/core/language.js'
import { assembleLegacyCatalogs, legacyFileInfo } from '../src/core/parse/strings.js'
import { parseXcstrings } from '../src/core/parse/xcstrings.js'
import { exitCodeFor, lint, type LintResult } from '../src/lint.js'
import {
  catalog,
  commit,
  git,
  initRepo,
  translated,
  unit,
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

describe('the long folder names Foundation still reads', () => {
  it('reads English.lproj as en, and the other six old names as their codes', () => {
    const names = ['English', 'French', 'German', 'Italian', 'Dutch', 'Spanish', 'Japanese']
    expect(names.map(canonicalLanguage)).toEqual(['en', 'fr', 'de', 'it', 'nl', 'es', 'ja'])
    expect(legacyFileInfo('App/German.lproj/Localizable.strings')?.language).toBe('de')
    // Only those seven, as Foundation spells them.
    expect(['english', 'Swedish', 'Portuguese', 'Base'].map(canonicalLanguage)).toEqual([
      'english',
      'Swedish',
      'Portuguese',
      'Base',
    ])
    const config = parseConfig('sourceLanguage: English\nrequired: [German, de]')
    expect(config.sourceLanguage).toBe('en')
    expect(config.required).toEqual(['de'])
    // A String Catalog block is compiled into a folder of its name, so it
    // reads the same way; with both, the block spelled as a code is read.
    const parsed = parseXcstrings(
      'App/L.xcstrings',
      '{"sourceLanguage":"English","strings":{"k":{"localizations":{' +
        '"en":{"stringUnit":{"state":"translated","value":"en"}},' +
        '"English":{"stringUnit":{"state":"translated","value":"English"}}}}}}',
    )
    expect(parsed.sourceLanguage).toBe('en')
    expect(parsed.languages).toEqual(['en'])
    expect(parsed.entries[0]!.localizations.en!.unit!.value).toBe('en')
  })

  it('matches an English.lproj table with String Catalogs in en', () => {
    // Regression: "English" and "German" were two more languages, every
    // String Catalog key "no English translation" and "no German translation".
    check(
      {
        'App/English.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Camera' }),
        'App/German.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Kamera' }),
        'App/Localizable.xcstrings': catalog({ 'Hello world': translated('de') }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(result.report.result.languages).toEqual(['de'])
        expect(result.report.result.sourceLanguages).toEqual(['en'])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('reads one file per table and language when both spellings have one, and says so', () => {
    // A bundle loads one file per table and language, looking in en.lproj
    // before English.lproj. Merging the two checked strings the app never
    // shows; dropping one without a word hid that half the table is dead.
    const notices: string[] = []
    withTempDir((dir) => {
      writeFiles(dir, {
        'App/English.lproj/L.strings': strings({ hello: 'Hello', old: 'Old' }),
        'App/en.lproj/L.strings': strings({ hello: 'Hello', bye: 'Bye' }),
        'App/de.lproj/L.strings': strings({ hello: 'Hallo', bye: 'Tschüss' }),
        'App/English.lproj/L.stringsdict': '<plist version="1.0"><dict/></plist>',
      })
      const result = run(dir, '', { onNotice: (message) => notices.push(message) })
      expect(problems(result)).toEqual([])
      expect(result.report.result.coverage.de).toMatchObject({ translatable: 2, translated: 2 })
    })
    expect(notices).toEqual([
      'App/English.lproj/L.strings is not checked: App/en.lproj/L.strings is the same table in ' +
        'the same language (en), and an app reads only one of them',
    ])

    // Whatever order the files come in.
    const file = (path: string, entries: Record<string, string>) => ({
      path,
      buffer: Buffer.from(strings(entries)),
    })
    const english = file('App/English.lproj/L.strings', { a: 'English' })
    const en = file('App/en.lproj/L.strings', { a: 'en' })
    for (const files of [[english, en], [en, english]]) {
      const warnings: string[] = []
      const [table] = assembleLegacyCatalogs(files, { onWarning: (m) => warnings.push(m) })
      expect(table!.entries[0]!.localizations.en!.unit!.value).toBe('en')
      expect(warnings).toHaveLength(1)
    }
  })

  it('still reports a file of the old spelling that cannot be read', () => {
    const files = [
      { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"a" = "A";') },
      { path: 'App/English.lproj/L.strings', buffer: Buffer.from('"a" = ') },
    ]
    const errors: string[] = []
    assembleLegacyCatalogs(files, { onError: (error) => errors.push(error.file) })
    expect(errors).toEqual(['App/English.lproj/L.strings'])
  })

  it('keeps checking a table whose English.lproj copy is ignored', () => {
    // Ignoring the old folder, the usual way around it reading as a
    // language of its own, must not exclude every translation of the table.
    check(
      {
        'App/English.lproj/L.strings': strings({ hello: 'Hello', bye: 'Bye' }),
        'App/en.lproj/L.strings': strings({ hello: 'Hello', bye: 'Bye' }),
        'App/de.lproj/L.strings': strings({ hello: 'Hallo' }),
      },
      'ignore:\n  files: ["**/English.lproj/**"]',
      (result) => {
        expect(problems(result)).toEqual(['error missing App/L.strings bye de'])
      },
    )
  })

  it('sees nothing new when a change renames English.lproj to en.lproj', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'App/English.lproj/L.strings': strings({ greeting: 'Hello', bye: 'Bye' }),
        'App/German.lproj/L.strings': strings({ greeting: 'Hallo' }),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      git(dir, 'mv', 'App/English.lproj', 'App/en.lproj')
      git(dir, 'mv', 'App/German.lproj', 'App/de.lproj')
      commit(dir, {}, 'rename')
      const result = run(dir, '', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.fixed).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['bye', 'de']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('one development language, and Base as its other name', () => {
  const de = (entries: Record<string, string>) => strings(entries)

  it('passes Xcode default split of Base.lproj and en.lproj tables', () => {
    // Regression: every Localizable key read "no en translation" and every
    // InfoPlist key "no Base translation", with Base and en both at 0%.
    check(
      {
        'App/Base.lproj/Localizable.strings': strings({ welcome: 'Welcome', logout: 'Log out' }),
        'App/de.lproj/Localizable.strings': de({ welcome: 'Willkommen', logout: 'Abmelden' }),
        'App/en.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Camera' }),
        'App/de.lproj/InfoPlist.strings': de({ NSCameraUsageDescription: 'Kamera' }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(Object.keys(result.report.result.coverage)).toEqual(['de'])
        expect(result.report.result.sourceLanguages).toEqual(['Base', 'en'])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('never makes Base a target of a String Catalog beside a Base.lproj table', () => {
    check(
      {
        'App/Base.lproj/InfoPlist.strings': strings({ CFBundleDisplayName: 'App' }),
        'App/de.lproj/InfoPlist.strings': de({ CFBundleDisplayName: 'App DE' }),
        'App/Localizable.xcstrings': catalog({
          'Save card': translated('de'),
          'Cancel order': translated('de'),
        }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(result.report.result.languages).toEqual(['de'])
      },
    )
  })

  it('still checks an en.lproj file a Base.lproj table has, as a localization', () => {
    check(
      {
        'App/Base.lproj/L.strings': strings({ a: 'A', b: 'B' }),
        'App/en.lproj/L.strings': strings({ a: 'A' }),
        'App/de.lproj/L.strings': de({ a: 'Ah', b: 'Be' }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual(['error missing App/L.strings b en'])
      },
    )
  })

  it('still reports en missing from a String Catalog developed in German', () => {
    check(
      {
        'A/A.xcstrings': JSON.stringify({ sourceLanguage: 'de', strings: { Hallo: translated('de') } }),
        'B/B.xcstrings': catalog({ Hello: translated('en', 'de') }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual(['error missing A/A.xcstrings Hallo en'])
      },
    )
  })

  it('skips en in required when Base.lproj holds it, and still reports a language nobody has', () => {
    const files = {
      'App/Base.lproj/L.strings': strings({ greeting: 'Hello' }),
      'App/de.lproj/L.strings': de({ greeting: 'Hallo' }),
    }
    check(files, 'required: [en, de]', (result) => {
      expect(result.report.shortfalls).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
    check(files, 'required: [Base, de]', (result) => {
      expect(result.report.shortfalls).toEqual([])
    })
    check(files, 'required: [fr]', (result) => {
      expect(result.report.shortfalls.map((s) => [s.language, s.percent])).toEqual([['fr', 0]])
    })
  })

  it('keeps a configured sourceLanguage from turning Base into a target', () => {
    // Regression: with `sourceLanguage: en`, the README's own example, a
    // Base.lproj table had no en source, so a %lld read as %@ -- a crash --
    // passed, Base became a target and every key an orphan.
    const files = {
      'App/Base.lproj/Localizable.strings': strings({
        items_count: 'You have %lld items',
        title: 'Welcome',
      }),
      'App/de.lproj/Localizable.strings': de({
        items_count: 'Sie haben %@ Artikel',
        title: 'Willkommen',
      }),
    }
    for (const yaml of ['sourceLanguage: en', 'sourceLanguage: en\nrequired: [de]', '']) {
      check(files, yaml, (result) => {
        expect(problems(result), yaml).toEqual([
          'error formatSpecifier App/Localizable.strings items_count de',
        ])
        expect(Object.keys(result.report.result.coverage), yaml).toEqual(['de'])
        expect(exitCodeFor(result), yaml).toBe(1)
      })
    }
  })

  it('reads the configured language from its own file when the table has one', () => {
    check(
      {
        'App/Base.lproj/L.strings': strings({ a: 'Base A' }),
        'App/en.lproj/L.strings': strings({ a: 'A', b: 'B' }),
        'App/de.lproj/L.strings': de({ a: 'Ah' }),
      },
      'sourceLanguage: en',
      (result) => {
        expect(problems(result)).toEqual(['error missing App/L.strings b de'])
        expect(Object.keys(result.report.result.coverage)).toEqual(['de'])
      },
    )
  })

  it('compares translations with a Base source under a configured sourceLanguage', () => {
    check(
      {
        'App/Base.lproj/L.strings': strings({ brand: 'Acme', ok: 'OK', fine: 'OK' }),
        'App/de.lproj/L.strings': de({ brand: 'Acme', ok: 'OK', fine: 'OK', extra: 'Mehr' }),
      },
      'sourceLanguage: en\nidenticalToSource: warn',
      (result) => {
        expect(problems(result)).toEqual([
          'warn identicalToSource App/L.strings brand de',
          'warn identicalToSource App/L.strings ok de',
          'warn duplicateValue App/L.strings fine -',
          'warn identicalToSource App/L.strings fine de',
          // A key German has and Base does not: an orphan, never "no Base".
          'warn orphanKey App/L.strings extra -',
        ])
      },
    )
  })

  it('works out the development language from the String Catalogs', () => {
    const xcstrings = (sourceLanguage: string) => ({ format: 'xcstrings', sourceLanguage })
    const legacy = { format: 'strings', sourceLanguage: 'Base' }
    expect(developmentLanguage([])).toBe('en')
    expect(developmentLanguage([legacy])).toBe('en')
    expect(developmentLanguage([xcstrings('de'), legacy])).toBe('de')
    expect(developmentLanguage([xcstrings('de'), xcstrings('en')])).toBe('en')
    expect(developmentLanguage([xcstrings('de'), xcstrings('de'), xcstrings('en')])).toBe('de')
    expect(developmentLanguage([xcstrings('de')], 'fr')).toBe('fr')
    expect(developmentLanguage([xcstrings('de')], 'Base')).toBe('de')
  })

  it('checks the plural forms of a Base.lproj stringsdict in the development language', () => {
    // Regression: CLDR has no `Base`, so a Base.lproj plural that forgot
    // `one` -- "1 files" for every English user -- was never looked at.
    const plurals = (forms: string) =>
      '<?xml version="1.0"?><plist version="1.0"><dict><key>files</key><dict>' +
      '<key>NSStringLocalizedFormatKey</key><string>%#@n@</string><key>n</key><dict>' +
      '<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
      `<key>NSStringFormatValueTypeKey</key><string>d</string>${forms}</dict></dict></dict></plist>`
    const files = {
      'App/Base.lproj/L.stringsdict': plurals('<key>other</key><string>%d files</string>'),
      'App/de.lproj/L.stringsdict': plurals(
        '<key>one</key><string>%d Datei</string><key>other</key><string>%d Dateien</string>',
      ),
    }
    check(files, '', (result) => {
      const found = result.report.issues.filter((i) => i.class === 'pluralCoverage')
      expect(found.map((i) => [i.language, i.message, i.detail])).toEqual([
        ['Base', 'Base [n] is missing the one plural category', 'has other (Base is en)'],
      ])
    })
    // Held to the development language's grammar, not to English's: Japanese
    // has only `other`.
    check(files, 'sourceLanguage: ja', (result) => {
      expect(result.report.issues.filter((i) => i.class === 'pluralCoverage')).toEqual([])
    })
  })
})

describe('a table with no development-language file', () => {
  const storyboard = (german: Record<string, string>): Files => ({
    'App/Base.lproj/Main.storyboard': '<document/>',
    'App/de.lproj/Main.strings': strings(german),
    'App/fr.lproj/Main.strings': strings({ 'abc-12-xyz.text': 'Bonjour', 'pay-34-btn.normalTitle': 'Payer' }),
    'App/ja.lproj/Main.strings': strings({ 'abc-12-xyz.text': 'こんにちは', 'pay-34-btn.normalTitle': '支払う' }),
    'App/Localizable.xcstrings': catalog({ Hello: translated('en', 'de', 'fr', 'ja') }),
  })

  it('checks every language it has, the alphabetically first included', () => {
    // Regression: de sorted first, so it became the table's "source": its
    // missing button was a mere orphan warning and it vanished from
    // coverage, even with `required: [de, fr, ja]`.
    check(storyboard({ 'abc-12-xyz.text': 'Hallo' }), 'required: [de, fr, ja]', (result) => {
      expect(problems(result)).toEqual(['error missing App/Main.strings pay-34-btn.normalTitle de'])
      expect(result.report.result.coverage.de).toMatchObject({ translatable: 3, translated: 2 })
      expect(result.report.shortfalls.map((s) => s.language)).toEqual(['de'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('passes it when every language has every key, with no orphan warnings', () => {
    check(
      storyboard({ 'abc-12-xyz.text': 'Hallo', 'pay-34-btn.normalTitle': 'Bezahlen' }),
      '',
      (result) => {
        expect(problems(result)).toEqual([])
        expect(result.report.result.languages).toEqual(['de', 'fr', 'ja'])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('reports German missing a camera prompt French has, in an InfoPlist with no en', () => {
    check(
      {
        'App/de.lproj/InfoPlist.strings': strings({ CFBundleDisplayName: 'App' }),
        'App/fr.lproj/InfoPlist.strings': strings({
          CFBundleDisplayName: 'App',
          NSCameraUsageDescription: 'Caméra',
        }),
        'App/en.lproj/Localizable.strings': strings({ hi: 'Hi' }),
        'App/de.lproj/Localizable.strings': strings({ hi: 'Hallo' }),
        'App/fr.lproj/Localizable.strings': strings({ hi: 'Salut' }),
      },
      'required: [de, fr]',
      (result) => {
        expect(problems(result)).toEqual([
          'error missing App/InfoPlist.strings NSCameraUsageDescription de',
        ])
      },
    )
  })

  it('checks a table of long-name folders against its English.lproj', () => {
    check(
      {
        'App/English.lproj/L.strings': strings({ hello: 'Hello', bye: 'Bye' }),
        'App/Dutch.lproj/L.strings': strings({ hello: 'Hallo' }),
        'App/German.lproj/L.strings': strings({ hello: 'Hallo', bye: 'Tschüss' }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual(['error missing App/L.strings bye nl'])
        expect(result.report.result.languages).toEqual(['de', 'nl'])
      },
    )
  })

  it('takes the development language as the source, never a translation', () => {
    const tables = (languages: string[]) =>
      assembleLegacyCatalogs(
        languages.map((language) => ({
          path: `App/${language}.lproj/Main.strings`,
          buffer: Buffer.from('"a" = "A";'),
        })),
      )
    expect(tables(['de', 'fr'])[0]!.sourceLanguage).toBe('en')
    expect(tables(['de', 'fr'])[0]!.languages).toEqual(['de', 'fr'])
    expect(
      assembleLegacyCatalogs(
        [{ path: 'App/de.lproj/T.strings', buffer: Buffer.from('"a" = "A";') }],
        { developmentLanguage: 'fr' },
      )[0]!.sourceLanguage,
    ).toBe('fr')
  })

  it('blocks a change that deletes a German storyboard string, in both modes', () => {
    withTempDir((dir) => {
      const complete = storyboard({ 'abc-12-xyz.text': 'Hallo', 'pay-34-btn.normalTitle': 'Bezahlen' })
      initRepo(dir)
      commit(dir, complete)
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, { 'App/de.lproj/Main.strings': strings({ 'abc-12-xyz.text': 'Hallo' }) })
      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, 'required: [de, fr, ja]', { baseRef: 'main', mode })
        expect(result.report.newIssues.map((i) => `${i.class} ${i.key} ${i.language}`), mode).toEqual([
          'missing pay-34-btn.normalTitle de',
        ])
        expect(exitCodeFor(result), mode).toBe(1)
      }
    })
  })

  it('passes a change that adds a fully translated key to a Base.lproj table', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'App/Base.lproj/L.strings': strings({ welcome: 'Welcome' }),
        'App/de.lproj/L.strings': strings({ welcome: 'Willkommen' }),
        'App/en.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Camera' }),
        'App/de.lproj/InfoPlist.strings': strings({ NSCameraUsageDescription: 'Kamera' }),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, {
        'App/Base.lproj/L.strings': strings({ welcome: 'Welcome', logout: 'Log out' }),
        'App/de.lproj/L.strings': strings({ welcome: 'Willkommen', logout: 'Abmelden' }),
      })
      expect(exitCodeFor(run(dir, '', { baseRef: 'main', mode: 'ratchet' }))).toBe(0)

      commit(dir, { 'App/Base.lproj/L.strings': strings({ welcome: 'Welcome', logout: 'Log out', help: 'Help' }) })
      const result = run(dir, '', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues.map((i) => `${i.class} ${i.key} ${i.language}`)).toEqual([
        'missing help de',
      ])
    })
  })
})

describe('where a legacy key is anchored', () => {
  const locOf = (result: LintResult, key: string, language?: string) => {
    const issue = result.report.issues.find(
      (i) => i.key === key && (language === undefined || i.language === language),
    )!
    return `${issue.loc.file}:${issue.loc.line}`
  }

  it('points a missing translation at the source file, not the first one read', () => {
    // Regression: de.lproj sorts before en.lproj, so "no fr translation" was
    // annotated on a German line.
    check(
      {
        'App/en.lproj/L.strings': strings({ greeting: 'Hello', new_title: 'New' }),
        'App/de.lproj/L.strings': `/* German */\n\n${strings({ greeting: 'Hallo', new_title: 'Neu' })}`,
        'App/fr.lproj/L.strings': strings({ greeting: 'Bonjour' }),
      },
      '',
      (result) => {
        expect(locOf(result, 'new_title', 'fr')).toBe('App/en.lproj/L.strings:2')
      },
    )
  })

  it('names the source file line of the first duplicate', () => {
    check(
      {
        'App/en.lproj/L.strings': strings({ x1: 'X1', x2: 'X2', x3: 'X3', ok_a: 'OK', ok_b: 'OK' }),
        'App/de.lproj/L.strings': strings({ x1: 'Y1', x2: 'Y2', x3: 'Y3', ok_a: 'Gut', ok_b: 'Gut' }),
        'App/ar.lproj/L.strings': strings({ ok_a: 'حسنا' }),
      },
      '',
      (result) => {
        const duplicate = result.report.issues.find((i) => i.class === 'duplicateValue')!
        expect(duplicate.detail).toMatch(/also on line 4$/)
      },
    )
  })

  it('anchors a key only translations have on the first of them', () => {
    check(
      {
        'App/en.lproj/L.strings': strings({ greeting: 'Hello' }),
        'App/de.lproj/L.strings': strings({ greeting: 'Hallo', gone: 'Weg' }),
      },
      '',
      (result) => {
        expect(locOf(result, 'gone')).toBe('App/de.lproj/L.strings:2')
      },
    )
  })

  it('anchors on the configured source language', () => {
    check(
      {
        'App/de.lproj/L.strings': strings({ title: 'Titel', extra: 'Mehr' }),
        'App/en.lproj/L.strings': strings({ title: 'Title' }),
      },
      'sourceLanguage: de',
      (result) => {
        expect(locOf(result, 'extra', 'en')).toBe('App/de.lproj/L.strings:2')
      },
    )
  })
})

describe('required gates languages, and never hides one', () => {
  const app = catalog({
    'You have %lld new messages': {
      localizations: {
        en: unit('translated', 'You have %lld new messages'),
        de: unit('translated', 'Sie haben %lld neue Nachrichten'),
        fr: unit('translated', ''),
        ja: unit('translated', '%@件の新着メッセージ'),
      },
    },
    'Open settings': translated('en', 'de', 'ja'),
  })
  const classes = (issues: LintResult['report']['issues']) =>
    issues.map((i) => `${i.severity} ${i.class} ${i.language ?? '-'}`)

  it('reports a crash and an empty string in languages it does not list, as warnings', () => {
    // Regression: `required: [de]` dropped ja and fr altogether, so a %lld
    // read as %@ -- a crash -- passed with exit 0.
    check({ 'App/L.xcstrings': app }, 'required: [de]', (result) => {
      expect(classes(result.report.issues).sort()).toEqual([
        'warn empty fr',
        'warn formatSpecifier ja',
        'warn missing fr',
      ])
      expect(result.report.blocking).toEqual([])
      expect(result.report.result.languages).toEqual(['de', 'fr', 'ja'])
      // fr is far below 100%, but only de is held to the threshold.
      expect(result.report.shortfalls).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('blocks on the languages it lists', () => {
    check({ 'App/L.xcstrings': app }, 'required: [de, ja]', (result) => {
      expect(classes(result.report.blocking)).toEqual(['error formatSpecifier ja'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('keeps the source language at its own severity', () => {
    const plural = catalog({
      '%lld items': {
        localizations: {
          en: { variations: { plural: { other: unit('translated', '%lld items') } } },
          de: {
            variations: {
              plural: { one: unit('translated', '%lld Ding'), other: unit('translated', '%lld Dinge') },
            },
          },
        },
      },
    })
    check({ 'App/L.xcstrings': plural }, 'required: [de]\npluralCoverage: error', (result) => {
      expect(classes(result.report.issues)).toEqual(['error pluralCoverage en'])
    })
  })

  it('reports a new problem outside required as a new warning in ratchet mode', () => {
    withTempDir((dir) => {
      initRepo(dir)
      const fine = catalog({
        'You have %lld new messages': {
          localizations: {
            en: unit('translated', 'You have %lld new messages'),
            de: unit('translated', 'Sie haben %lld neue Nachrichten'),
            ja: unit('translated', '%lld件の新着メッセージ'),
          },
        },
      })
      commit(dir, { 'App/L.xcstrings': fine })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, { 'App/L.xcstrings': fine.replace('%lld件', '%@件') })
      const result = run(dir, 'required: [de]', { baseRef: 'main', mode: 'ratchet' })
      expect(classes(result.report.newIssues)).toEqual(['warn formatSpecifier ja'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('an empty source string', () => {
  const issuesOf = (strings: Record<string, unknown>, yaml = '') =>
    analyze([parseXcstrings('App/L.xcstrings', catalog(strings))], parseConfig(yaml))
      .issues.map(
        (i) => `${i.severity} ${i.class} ${i.key} ${i.language ?? '-'}${i.detail ? ` ${i.detail}` : ''}`,
      )
      .sort()
  const plural = (one: string, other: string) => ({
    variations: { plural: { one: unit('translated', one), other: unit('translated', other) } },
  })

  it('is reported under the source language, whatever its state', () => {
    // Regression: nothing reported it, while xcstringstool shipped "" to
    // English users.
    expect(
      issuesOf({
        'settings.title': {
          extractionState: 'manual',
          localizations: { en: unit('translated', ''), de: unit('translated', 'Einstellungen') },
        },
        'settings.privacy.title': {
          extractionState: 'manual',
          localizations: { en: unit('new', ''), de: unit('translated', 'Datenschutz') },
        },
      }),
    ).toEqual(['error empty settings.privacy.title en', 'error empty settings.title en'])
  })

  it('stays out of coverage', () => {
    const result = analyze(
      [
        parseXcstrings(
          'App/L.xcstrings',
          catalog({ k: { localizations: { en: unit('translated', ''), de: unit('translated', 'X') } } }),
        ),
      ],
      parseConfig(''),
    )
    expect(Object.keys(result.coverage)).toEqual(['de'])
    expect(result.coverage.de).toMatchObject({ translatable: 1, translated: 1 })
  })

  it('is not blamed on a correct translation', () => {
    // Regression: German was told it had a %lld the source did not have.
    expect(
      issuesOf({
        'inbox.count': {
          extractionState: 'manual',
          localizations: {
            en: plural('%lld message', ''),
            de: plural('%lld Nachricht', '%lld Nachrichten'),
          },
        },
        greeting: {
          extractionState: 'manual',
          localizations: { en: unit('translated', ''), de: unit('translated', 'Hallo %@') },
        },
      }),
    ).toEqual(['error empty greeting en', 'error empty inbox.count en plural.other'])
  })

  it('still compares a branch with the source branch that has text', () => {
    expect(
      issuesOf({
        'inbox.count': {
          extractionState: 'manual',
          localizations: {
            en: plural('', '%lld messages'),
            de: plural('%@ Nachricht', '%lld Nachrichten'),
          },
        },
      }),
    ).toEqual([
      'error empty inbox.count en plural.one',
      'error formatSpecifier inbox.count de source: %lld messages',
    ])
  })

  it('says nothing about a source unit marked new that has a value', () => {
    // How Xcode writes every extracted_with_value key.
    expect(
      issuesOf({
        'settings.privacy.title': {
          extractionState: 'extracted_with_value',
          localizations: { en: unit('new', 'Privacy'), de: unit('translated', 'Datenschutz') },
        },
      }),
    ).toEqual([])
  })

  it('finds one in a substitution branch', () => {
    const substituted = (other: string) => ({
      stringUnit: { state: 'translated', value: '%#@n@' },
      substitutions: {
        n: {
          argNum: 1,
          formatSpecifier: 'lld',
          variations: {
            plural: { one: unit('translated', '%arg file'), other: unit('translated', other) },
          },
        },
      },
    })
    expect(
      issuesOf({
        files: {
          extractionState: 'manual',
          localizations: { en: substituted(''), de: substituted('%arg Dateien') },
        },
      }),
    ).toContain('error empty files en n / plural.other')
  })

  it('is reported in a legacy table too, and blocks', () => {
    check(
      {
        'App/en.lproj/L.strings': strings({ 'settings.privacy.title': '' }),
        'App/de.lproj/L.strings': strings({ 'settings.privacy.title': 'Datenschutz' }),
      },
      '',
      (result) => {
        expect(problems(result)).toEqual(['error empty App/L.strings settings.privacy.title en'])
        expect(result.report.result.coverage.de).toMatchObject({ translated: 1 })
        expect(exitCodeFor(result)).toBe(1)
      },
    )
  })

  it('is new in ratchet mode when a change empties it, and old news when it was empty already', () => {
    withTempDir((dir) => {
      initRepo(dir)
      const table = (title: string, help: string) =>
        strings({ 'settings.title': title, 'help.title': help })
      commit(dir, {
        'App/en.lproj/L.strings': table('Settings', ''),
        'App/de.lproj/L.strings': table('Einstellungen', 'Hilfe'),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, { 'App/en.lproj/L.strings': table('', '') })
      const result = run(dir, '', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues.map((i) => `${i.key} ${i.language}`)).toEqual(['settings.title en'])
      expect(result.report.preExisting.map((i) => `${i.key} ${i.language}`)).toEqual(['help.title en'])
    })
  })
})

describe('which state a pair is reported in', () => {
  const plural = (branches: Record<string, [state: string, value: string]>) => ({
    variations: {
      plural: Object.fromEntries(
        Object.entries(branches).map(([category, [state, value]]) => [category, unit(state, value)]),
      ),
    },
  })
  const strings = {
    'Hello world': { localizations: { en: unit('translated', 'Hello world'), de: unit('new', '') } },
    '%lld items': {
      localizations: {
        en: plural({ one: ['translated', '%lld item'], other: ['translated', '%lld items'] }),
        de: plural({ one: ['translated', ''], other: ['new', '%lld Dinge'] }),
      },
    },
    '%lld files': {
      localizations: {
        en: plural({ one: ['translated', '%lld file'], other: ['translated', '%lld files'] }),
        de: plural({ other: ['new', '%lld Dateien'] }),
      },
    },
    '%lld songs': {
      localizations: {
        en: plural({ one: ['translated', '%lld song'], other: ['translated', '%lld songs'] }),
        de: plural({ one: ['new', '%lld Lied'], other: ['needs_review', '%lld Lieder'] }),
      },
    },
    Bye: translated('en', 'de'),
  }
  const reported = (yaml: string) => {
    const result = analyze([parseXcstrings('App/L.xcstrings', catalog(strings))], parseConfig(yaml))
    return {
      issues: result.issues
        .filter((i) => i.language === 'de' && i.class !== 'pluralCoverage')
        .map((i) => `${i.severity} ${i.class} ${i.key}${i.detail ? ` ${i.detail}` : ''}`)
        .sort(),
      coverage: result.coverage.de,
    }
  }

  it('reports the class the config asks about when a higher one is off', () => {
    // Regression: `empty` won the pair, was off, and the `new` the user had
    // asked to fail on was never reported -- while coverage still counted
    // the strings as untranslated.
    const { issues, coverage } = reported('failOn: [missing, new]\nwarnOn: [needsReview, stale]')
    expect(issues).toEqual([
      'error missing %lld files missing plural.one',
      'error new %lld items plural.other',
      'error new %lld songs plural.one',
      'error new Hello world',
    ])
    expect(coverage).toMatchObject({ translatable: 5, translated: 1 })
  })

  it('reports a branch marked new when a missing branch is not asked about', () => {
    expect(reported('failOn: [empty, new]\nwarnOn: []').issues).toContain(
      'error new %lld files plural.other',
    )
  })

  it('reports needs_review when new is off', () => {
    expect(reported('failOn: [missing, empty]\nwarnOn: [needsReview]').issues).toContain(
      'warn needsReview %lld songs plural.other',
    )
  })

  it('still reports a pair once, as the most important class switched on', () => {
    const { issues } = reported('')
    expect(issues).toEqual([
      'error empty %lld items plural.one',
      'error empty Hello world',
      'error missing %lld files missing plural.one',
      'error new %lld songs plural.one',
    ])
  })

  it('reports the class the config blocks on when a higher one is only a warning', () => {
    // Regression: `empty` won the pair at warn, so the `new` the user still
    // fails on never blocked -- {new, ""} passed where {new, "x"} failed.
    const { issues } = reported('warnOn: [empty]')
    expect(issues).toContain('error new Hello world')
    expect(issues).toContain('error new %lld items plural.other')
    expect(issues).not.toContain('warn empty Hello world')
  })

  it('reports a branch marked new over a missing branch that is only a warning', () => {
    // The README's own `warnOn: [missing]`: a plural short of `one` with its
    // `other` marked new passed, where one with every branch new failed.
    const { issues } = reported('warnOn: [missing]')
    expect(issues).toContain('error new %lld files plural.other')
    expect(issues).not.toContain('warn missing %lld files missing plural.one')
  })

  it('still reports a warning-only pair as its most important class', () => {
    // Within one severity, precedence still decides.
    expect(reported('failOn: []\nwarnOn: [missing, new]').issues).toContain(
      'warn missing %lld files missing plural.one',
    )
  })

  it('blocks a change that adds a new, empty string with empty only a warning, in ratchet mode', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'App/L.xcstrings': catalog({ Hello: { localizations: { en: unit('translated', 'Hello'), de: unit('translated', 'Hallo') } } }),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, {
        'App/L.xcstrings': catalog({ Hello: { localizations: { en: unit('translated', 'Hello'), de: unit('new', '') } } }),
      })
      const result = run(dir, 'warnOn: [empty]', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues.map((i) => `${i.severity} ${i.class} ${i.key}`)).toEqual([
        'error new Hello',
      ])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('counts coverage the same with every class off', () => {
    const { issues, coverage } = reported('failOn: []\nwarnOn: []')
    expect(issues).toEqual([])
    expect(coverage).toMatchObject({ translatable: 5, translated: 1 })
  })

  it('blocks a change that adds a new, empty string with empty switched off, in ratchet mode', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'App/L.xcstrings': catalog({ Hello: { localizations: { en: unit('translated', 'Hello'), de: unit('translated', 'Hallo') } } }),
      })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, {
        'App/L.xcstrings': catalog({ Hello: { localizations: { en: unit('translated', 'Hello'), de: unit('new', '') } } }),
      })
      const result = run(dir, 'failOn: [missing, new]', { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues.map((i) => `${i.class} ${i.key}`)).toEqual(['new Hello'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })
})
