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
            ru: plural({
              one: '%lld файл',
              few: '%lld файла',
              many: '%lld файлов',
              other: '%lld файла',
            }),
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

  describe('under a device variation only the translation has', () => {
    // Shapes xcstringstool compiles. It refuses a `device.other` that varies
    // further ("Fallback value cannot be further varied"), so a plural
    // under every device class with no `other`, or a plain `other`, it is.
    const CLASSES = ['iphone', 'ipod', 'ipad', 'mac', 'appletv', 'applewatch', 'applevision']
    const devices = (branches: Record<string, unknown>) => ({ variations: { device: branches } })
    const everyDevice = (value: unknown, overrides: Record<string, unknown> = {}) =>
      devices({ ...Object.fromEntries(CLASSES.map((d) => [d, value])), ...overrides })
    const check = (localizations: Record<string, unknown>) => {
      const result = analyzeStrings({ '%lld messages': { localizations: { en, ...localizations } } })
      return { issues: described(result.issues), coverage: result.coverage }
    }
    const de = plural({ one: '%lld Nachricht', other: '%lld Nachrichten' })

    it('accepts each device branch saying the source’s plural', () => {
      // Regression: every target path carried a device step the source's
      // `plural.one` did not, so a complete German string was "missing
      // plural.one, plural.other" and counted untranslated. xcstringstool
      // compiles both, and they print "1 Nachricht" and "5 Nachrichten".
      const ja = devices({ iphone: plural({ other: '%lld件のメッセージ' }), other: unit('%lld件') })
      const { issues, coverage } = check({ de: everyDevice(de), ja })
      expect(issues).toEqual([])
      expect(coverage.de).toMatchObject({ translated: 1 })
      expect(coverage.ja).toMatchObject({ translated: 1 })
    })

    it('reports the device branch that is short, and only it', () => {
      const { issues } = check({
        de: everyDevice(de, { iphone: plural({ one: '%lld Nachricht' }) }),
      })
      expect(issues).toEqual(['error missing %lld messages de missing device.iphone / plural.other'])
    })

    it('still wants each device branch to vary by plural where the source does', () => {
      const flat = unit('%lld Nachrichten')
      const { issues } = check({ de: devices({ iphone: flat, other: flat }) })
      expect(issues).toEqual([
        'error missing %lld messages de missing device.iphone / plural.one, device.iphone / plural.other, ' +
          'device.other / plural.one, device.other / plural.other',
      ])
      // A plain `other` is no plural either.
      expect(check({ de: devices({ iphone: de, other: flat }) }).issues).toEqual([
        'error missing %lld messages de missing device.other / plural.one, device.other / plural.other',
      ])
    })

    it('wants other unless every device is listed', () => {
      // Foundation finds no German string on a device the group leaves out:
      // `<<MISSING>>` on a Mac for an iPhone-only group. Before the device
      // fix this was blocked, then it passed at 100%.
      for (const listed of [{ iphone: de }, { iphone: de, ipad: de, mac: de }]) {
        const { issues, coverage } = check({ de: devices(listed) })
        expect(issues).toEqual([
          'error missing %lld messages de missing device.other / plural.one, device.other / plural.other',
        ])
        expect(coverage.de).toMatchObject({ translated: 0 })
      }
      // Under a plain source too.
      const plain = analyzeStrings({
        greeting: {
          extractionState: 'manual',
          localizations: { en: unit('Hello'), de: devices({ iphone: unit('Hallo iPhone') }) },
        },
      })
      expect(described(plain.issues)).toEqual(['error missing greeting de missing device.other'])
    })

    describe('in a legacy table', () => {
      // xcstringstool compiles a catalog's device.other into the .strings
      // file and leaves `other` out of the stringsdict's device rule
      // ("Fallback value must be written to .strings file"). Foundation shows
      // that flat string on a device the rule does not list: "Tippen" on a
      // Mac. Regression: blocked as "missing device.other", at 0%.
      const plist = (key: string, body: string) =>
        `<?xml version="1.0"?><plist version="1.0"><dict><key>${key}</key><dict>${body}</dict></dict></plist>`
      const rule = (branches: string) =>
        `<key>NSStringDeviceSpecificRuleType</key><dict>${branches}</dict>`
      const files = (one: string, other: string) =>
        '<key>NSStringLocalizedFormatKey</key><string>%1$#@files@</string>' +
        '<key>files</key><dict><key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
        '<key>NSStringFormatValueTypeKey</key><string>lld</string>' +
        `<key>one</key><string>${one}</string><key>other</key><string>${other}</string></dict>`
      const table = (files: Record<string, string>) =>
        analyze(
          assembleLegacyCatalogs(
            Object.entries(files).map(([path, text]) => ({ path: `App/${path}`, buffer: Buffer.from(text) })),
          ),
          defaultConfig(),
        )

      it('takes the .strings value for the device rule’s other', () => {
        const tap = (strings: boolean) =>
          table({
            ...(strings ? { 'de.lproj/L.strings': '"Tap" = "Tippen";\n' } : {}),
            'de.lproj/L.stringsdict': plist(
              'Tap',
              rule('<key>iphone</key><string>Tippen</string><key>mac</key><string>Klicken</string>'),
            ),
            'en.lproj/L.strings': '"Tap" = "Tap";\n',
          })
        const complete = tap(true)
        expect(complete.issues).toEqual([])
        expect(complete.coverage.de).toMatchObject({ translated: 1 })
        // Without it, Foundation finds no German string on an iPad.
        expect(described(tap(false).issues)).toEqual(['error missing Tap de missing device.other'])
      })

      it('takes it for the other of a source that varies by device', () => {
        const tap = (strings: boolean) =>
          described(
            table({
              ...(strings ? { 'de.lproj/L.strings': '"Tap" = "Klicken";\n' } : {}),
              'de.lproj/L.stringsdict': plist('Tap', rule('<key>iphone</key><string>Tippen</string>')),
              'en.lproj/L.stringsdict': plist(
                'Tap',
                rule('<key>iphone</key><string>Tap</string><key>other</key><string>Click</string>'),
              ),
            }).issues,
          )
        expect(tap(true)).toEqual([])
        expect(tap(false)).toEqual(['error missing Tap de missing device.other'])
      })

      it('takes it beside a branch that uses a substitution', () => {
        const strings = table({
          'de.lproj/L.strings': '"%lld files" = "%lld Dateien";\n',
          'de.lproj/L.stringsdict': plist(
            '%lld files',
            rule(`<key>iphone</key><dict>${files('%1$lld Datei', '%1$lld Dateien')}</dict>`),
          ),
          'en.lproj/L.stringsdict': plist('%lld files', files('%1$lld file', '%1$lld files')),
        })
        expect(strings.issues).toEqual([])
      })
    })

    it('blocks an other branch that varies further, which xcstringstool refuses', () => {
      const refused = 'device.other cannot vary further (xcstringstool refuses the catalog)'
      expect(check({ de: devices({ iphone: de, other: de }) }).issues).toEqual([
        `error missing %lld messages de ${refused}`,
      ])
      // Through a substitution too, though the source uses the same one.
      const files = {
        files: {
          argNum: 1,
          formatSpecifier: 'lld',
          ...plural({ one: '%arg Datei', other: '%arg Dateien' }),
        },
      }
      const substituted = (other: string) => ({
        ...devices({ iphone: unit('%#@files@'), other: unit(other) }),
        substitutions: files,
      })
      const missing = (localization: unknown) =>
        described(
          analyzeStrings({
            '%lld files': {
              localizations: { en: { ...unit('%#@files@'), substitutions: files }, de: localization },
            },
          }).issues,
        )
      expect(missing(substituted('%#@files@'))).toEqual([`error missing %lld files de ${refused}`])
      // A plain fallback beside a branch that uses it compiles.
      expect(missing(substituted('%lld Dateien'))).toEqual([])
    })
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

describe('substitution branches', () => {
  /** A localization whose format string names substitutions, as Xcode writes it. */
  const substituted = (
    root: string,
    substitutions: Record<string, { argNum?: number; formatSpecifier?: string; forms: Record<string, string> }>,
  ) => ({
    ...unit(root),
    substitutions: Object.fromEntries(
      Object.entries(substitutions).map(([name, { forms, ...rest }]) => [name, { ...rest, ...plural(forms) }]),
    ),
  })
  const filesInFolders = (files: Record<string, string>, folders: Record<string, string>) =>
    substituted('%1$#@files@ in %2$#@folders@', {
      files: { argNum: 1, formatSpecifier: 'lld', forms: files },
      folders: { argNum: 2, formatSpecifier: 'lld', forms: folders },
    })
  const en = filesInFolders(
    { one: '%arg file', other: '%arg files' },
    { one: '%arg folder', other: '%arg folders' },
  )
  const formatIssues = (strings: Record<string, unknown>, yaml = '') =>
    analyzeStrings(strings, yaml).issues.filter((i) => i.class === 'formatSpecifier')

  it('accepts a correct translation of a string with two substitutions', () => {
    // Regression: each branch was compared with the whole format string, and
    // `%arg Ordner` was "missing %2$#@folders@" -- four blocking errors on a
    // German string that renders "3 Dateien in 1 Ordner".
    const de = filesInFolders(
      { one: '%arg Datei', other: '%arg Dateien' },
      { one: '%arg Ordner', other: '%arg Ordnern' },
    )
    const { issues, coverage } = analyzeStrings({ '%lld files in %lld folders': { localizations: { en, de } } })
    expect(issues).toEqual([])
    expect(coverage.de).toMatchObject({ translated: 1 })
  })

  it('accepts a correct translation of a plural beside another argument', () => {
    const photos = (root: string, one: string, other: string) =>
      substituted(root, { photos: { argNum: 2, formatSpecifier: 'lld', forms: { one, other } } })
    const { issues } = analyzeStrings({
      '%@ uploaded %lld photos': {
        localizations: {
          en: photos('%1$@ uploaded %2$#@photos@', '%arg photo', '%arg photos'),
          de: photos('%1$@ hat %2$#@photos@ hochgeladen', '%arg Foto', '%arg Fotos'),
        },
      },
    })
    expect(issues).toEqual([])
  })

  describe('an unpositioned %#@name@ beside another argument', () => {
    // xcstringstool writes it as `%<argNum>$#@name@`, which leaves the next
    // plain specifier reading argument 1.
    const photos = (root: string, argNum: number, one: string, other: string) =>
      substituted(root, { photos: { argNum, formatSpecifier: 'lld', forms: { one, other } } })

    it('accepts a translation that moves it, as the compiled string reads', () => {
      // "5 Fotos von Anna", "5枚の写真（Anna）".
      const { issues } = analyzeStrings({
        '%@ has %lld photos': {
          localizations: {
            en: photos('%@ has %#@photos@', 2, '%arg photo', '%arg photos'),
            de: photos('%#@photos@ von %@', 2, '%arg Foto', '%arg Fotos'),
            ja: photos('%#@photos@枚の写真（%@）', 2, '%arg', '%arg'),
          },
        },
      })
      expect(issues).toEqual([])
    })

    it('blocks a translation whose plain %@ then reads the count', () => {
      // Compiled to "%1$#@photos@ von %@", which crashes on (3, "Anna").
      const issues = formatIssues({
        '%lld photos by %@': {
          localizations: {
            en: photos('%1$#@photos@ by %2$@', 1, '%arg photo', '%arg photos'),
            de: photos('%#@photos@ von %@', 1, '%arg Foto', '%arg Fotos'),
          },
        },
      })
      expect(issues.map((i) => [i.severity, i.language, i.message])).toEqual([
        ['error', 'de', 'de: expected %1$#@photos@ at position 1, found %@'],
        ['error', 'de', 'de: expected %2$@ at position 2, found nothing'],
      ])
    })

    it('blocks the same mistake in the source language, against the key', () => {
      const issues = formatIssues({
        '%lld photos by %@': {
          localizations: { en: photos('%#@photos@ by %@', 1, '%arg photo', '%arg photos') },
        },
      })
      // As in the translation: the %@ reads the count, and nothing reads the name.
      expect(issues.map((i) => [i.severity, i.language, i.message])).toEqual([
        ['error', 'en', 'en: expected %lld at position 1, found %@'],
        [
          'error',
          'en',
          'en: expected %@ at position 2, found nothing; %@ reads argument 1 again, ' +
            'as xcstringstool writes %#@photos@ as %1$#@photos@',
        ],
      ])
    })

    it('blocks a source whose next plain specifier reads the count again, not the translation', () => {
      // xcstringstool compiles en to "%1$#@photos@ and %lld videos": "5 photos
      // and 5 videos" for (5, 3). The positional German shows "5 Fotos und 3
      // Videos" and was blamed for a %2$lld "the source does not have"; the
      // French copy of the English mistake passed.
      const issues = formatIssues({
        '%lld photos and %lld videos': {
          localizations: {
            en: photos('%#@photos@ and %lld videos', 1, '%arg photo', '%arg photos'),
            de: photos('%1$#@photos@ und %2$lld Videos', 1, '%arg Foto', '%arg Fotos'),
            fr: photos('%#@photos@ et %lld vidéos', 1, '%arg photo', '%arg photos'),
          },
        },
      })
      expect(issues.map((i) => [i.severity, i.language, i.message])).toEqual([
        [
          'error',
          'en',
          'en: expected %lld at position 2, found nothing; %lld reads argument 1 again, ' +
            'as xcstringstool writes %#@photos@ as %1$#@photos@',
        ],
        ['error', 'fr', 'fr: expected %lld at position 2, found nothing'],
      ])
    })

    it('blocks a source that reads one argument twice and leaves out the next', () => {
      const issues = formatIssues({
        '%lld photos and %lld videos': {
          localizations: {
            en: unit('%1$lld photos and %1$lld videos'),
            de: unit('%1$lld Fotos und %2$lld Videos'),
          },
        },
      })
      expect(issues.map((i) => [i.severity, i.language, i.message])).toEqual([
        ['error', 'en', 'en: expected %lld at position 2, found nothing; %1$lld reads argument 1 again'],
      ])
    })

    it('lets a source repeat a name on purpose and leave out the count', () => {
      // Foundation shows "Ann invited some people. Thanks, Ann!" for both: the
      // repeated %1$@ reads no count, so nothing points to a lost argument.
      const issues = formatIssues({
        '%@ invited %lld people': {
          localizations: {
            en: unit('%1$@ invited some people. Thanks, %1$@!'),
            de: unit('%1$@ hat Leute eingeladen. Danke, %1$@!'),
          },
        },
      })
      expect(issues).toEqual([])
    })

    it('still lets a source leave out its last argument', () => {
      const issues = formatIssues({
        '%lld photos and %lld videos': {
          localizations: { en: unit('%lld photos'), de: unit('%lld Fotos') },
        },
      })
      expect(issues).toEqual([])
    })
  })

  it('reports a branch that reads the count as an object, once, naming the substitution', () => {
    const de = filesInFolders(
      { one: '%arg Datei', other: '%arg Dateien' },
      { one: '%arg Ordner', other: '%@ Ordnern' },
    )
    const issues = formatIssues({ '%lld files in %lld folders': { localizations: { en, de } } })
    expect(issues.map((i) => [i.severity, i.message, i.detail, i.fingerprint])).toEqual([
      [
        'error',
        'de [folders / plural.other]: expected %arg at position 1, found %@',
        'source: %arg folders',
        JSON.stringify(['folders / plural.other', 1, 'type']),
      ],
    ])
  })

  it('still reports a substitution declared with another type, at the format string', () => {
    const de = substituted('%1$#@files@ in %2$#@folders@', {
      files: { argNum: 1, formatSpecifier: '@', forms: { one: '%arg Datei', other: '%arg Dateien' } },
      folders: { argNum: 2, formatSpecifier: 'lld', forms: { one: '%arg Ordner', other: '%arg Ordnern' } },
    })
    const issues = formatIssues({ '%lld files in %lld folders': { localizations: { en, de } } })
    // Each side's declared type, since the token alone reads the same on both.
    expect(issues.map((i) => i.message)).toEqual([
      'de: expected %1$#@files@ (%lld) at position 1, found %1$#@files@ (%@)',
      'de [files / plural.one]: expected %arg (%lld) at position 1, found %arg (%@)',
      'de [files / plural.other]: expected %arg (%lld) at position 1, found %arg (%@)',
    ])
  })

  it('checks a branch against its own substitution when the key is the source string', () => {
    // No English block to go by: what the substitution declares stands in.
    const de = substituted('%#@files@', {
      files: { argNum: 1, formatSpecifier: 'lld', forms: { one: '%arg Datei', other: '%@ Dateien' } },
    })
    const issues = formatIssues({ '%lld files': { localizations: { de } } })
    expect(issues.map((i) => [i.message, i.detail])).toEqual([
      ['de [files / plural.other]: expected %arg at position 1, found %@', 'files reads %lld'],
    ])
  })

  it('names the substitution in the state of a branch', () => {
    const de = filesInFolders(
      { one: '%arg Datei', other: '%arg Dateien' },
      { one: '%arg Ordner', other: '' },
    )
    const { issues } = analyzeStrings({ '%lld files in %lld folders': { localizations: { en, de } } })
    expect(described(issues)).toEqual([
      'error empty %lld files in %lld folders de folders / plural.other',
    ])
  })

  const stringsdict = (entries: Record<string, string>) =>
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
    Object.entries(entries)
      .map(([key, body]) => `<key>${key}</key><dict>${body}</dict>`)
      .join('') +
    '</dict></plist>'
  const variable = (name: string, type: string, one: string, other: string) =>
    `<key>${name}</key><dict><key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>` +
    `<key>NSStringFormatValueTypeKey</key><string>${type}</string>` +
    `<key>one</key><string>${one}</string><key>other</key><string>${other}</string></dict>`
  const format = (value: string) => `<key>NSStringLocalizedFormatKey</key><string>${value}</string>`
  const legacy = (en: Record<string, string>, de: Record<string, string>) =>
    analyze(
      assembleLegacyCatalogs([
        { path: 'App/en.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(en)) },
        { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(de)) },
      ]),
      defaultConfig(),
    )

  it('accepts Apple’s two-variable stringsdict, and a variable beside an object', () => {
    const { issues } = legacy(
      {
        files_in_folders:
          format('%#@files@ in %#@folders@') +
          variable('files', 'd', '%d file', '%d files') +
          variable('folders', 'd', '%d folder', '%d folders'),
        shared: format('%@ shared %#@files@') + variable('files', 'd', '%d file', '%d files'),
      },
      {
        files_in_folders:
          format('%#@files@ in %#@folders@') +
          variable('files', 'd', '%d Datei', '%d Dateien') +
          variable('folders', 'd', '%d Ordner', '%d Ordnern'),
        shared: format('%@ hat %#@files@ geteilt') + variable('files', 'd', '%d Datei', '%d Dateien'),
      },
    )
    expect(issues).toEqual([])
  })

  it('follows a stringsdict variable the translator renamed', () => {
    const { issues } = legacy(
      { files: format('%@ shared %#@files@') + variable('files', 'd', '%d file', '%d files') },
      { files: format('%@ hat %#@dateien@ geteilt') + variable('dateien', 'd', '%d Datei', '%@ Dateien') },
    )
    expect(issues.map((i) => i.message)).toEqual([
      'de [dateien / plural.other]: expected %d at position 1, found %@',
    ])
  })

  it('names both value types when a stringsdict variable is retyped', () => {
    const { issues } = legacy(
      { folders: format('%#@folders@') + variable('folders', 'd', '%d folder', '%d folders') },
      { folders: format('%#@folders@') + variable('folders', '@', '%d Ordner', '%d Ordnern') },
    )
    expect(issues.map((i) => i.message)).toEqual([
      'de: expected %#@folders@ (%d) at position 1, found %#@folders@ (%@)',
    ])
  })

  it('names both value types when a retyped variable is also repositioned or renamed', () => {
    // Foundation crashes on both; the position and the name alone are legal.
    const en = {
      folders: format('%1$#@folders@') + variable('folders', 'd', '%d folder', '%d folders'),
    }
    expect(
      legacy(en, {
        folders: format('%#@folders@') + variable('folders', '@', '%d Ordner', '%d Ordner'),
      }).issues.map((i) => i.message),
    ).toEqual(['de: expected %1$#@folders@ (%d) at position 1, found %#@folders@ (%@)'])
    const renamed = {
      folders: format('%#@folders@') + variable('folders', 'd', '%d folder', '%d folders'),
    }
    expect(
      legacy(renamed, {
        folders: format('%#@ordner@') + variable('ordner', '@', '%d Ordner', '%d Ordner'),
      }).issues.map((i) => i.message),
    ).toEqual(['de: expected %#@folders@ (%d) at position 1, found %#@ordner@ (%@)'])
    // The same position and name differences with the type kept pass.
    expect(
      legacy(en, {
        folders: format('%#@folders@') + variable('folders', 'd', '%d Ordner', '%d Ordner'),
      }).issues,
    ).toEqual([])
    expect(
      legacy(renamed, {
        folders: format('%#@ordner@') + variable('ordner', 'd', '%d Ordner', '%d Ordner'),
      }).issues,
    ).toEqual([])
  })

  it('blocks a stringsdict that swaps two variables of one type without positions', () => {
    // Each %#@var@ reads the argument at its own place in the format key:
    // "In %#@folders@: %#@files@" shows "In 1 Ordner: 5 Dateien" for 1 file
    // in 5 folders. Writing the positions out is the fix.
    const en = (type: string) => ({
      k:
        format('%#@files@ in %#@folders@') +
        variable('files', type, `%${type} file`, `%${type} files`) +
        variable('folders', type, `%${type} folder`, `%${type} folders`),
    })
    const de = (value: string, type: string, files = 'files') => ({
      k:
        format(value) +
        variable(files, type, `%${type} Datei`, `%${type} Dateien`) +
        variable('folders', type, `%${type} Ordner`, `%${type} Ordnern`),
    })
    for (const type of ['d', 'lld']) {
      const swapped = legacy(en(type), de('In %#@folders@: %#@files@', type)).issues
      expect(swapped.map((i) => [i.severity, i.message, i.fingerprint])).toEqual([
        [
          'error',
          'de: expected %#@files@ at position 1, found %#@folders@',
          JSON.stringify(['', 1, 'substitution']),
        ],
        [
          'error',
          'de: expected %#@folders@ at position 2, found %#@files@',
          JSON.stringify(['', 2, 'substitution']),
        ],
      ])
      expect(legacy(en(type), de('In %2$#@folders@: %1$#@files@', type)).issues).toEqual([])
    }
    // A variable the translator renamed in place reads the same argument.
    expect(legacy(en('d'), de('%#@dateien@ in %#@folders@', 'd', 'dateien')).issues).toEqual([])
  })

  it('blocks a catalog reorder that is not the one xcstringstool compiles', () => {
    const files = { one: '%arg file', other: '%arg files' }
    const folders = { one: '%arg folder', other: '%arg folders' }
    const dateien = { one: '%arg Datei', other: '%arg Dateien' }
    const ordner = { one: '%arg Ordner', other: '%arg Ordnern' }
    const both = (root: string, argNums: [number, number] | [], german = false) =>
      substituted(root, {
        files: { formatSpecifier: 'lld', forms: german ? dateien : files, argNum: argNums[0] },
        folders: { formatSpecifier: 'lld', forms: german ? ordner : folders, argNum: argNums[1] },
      })
    const messages = (en: unknown, de: unknown) =>
      formatIssues({ '%lld files in %lld folders': { localizations: { en, de } } }).map((i) => i.message)
    const swapped = [
      'de: expected %#@files@ at position 1, found %#@folders@',
      'de: expected %#@folders@ at position 2, found %#@files@',
    ]
    // With argNum, an unpositioned reorder compiles to "In %2$#@folders@:
    // %1$#@files@" and renders "In 5 Ordnern: 1 Datei".
    const en = both('%#@files@ in %#@folders@', [1, 2])
    expect(messages(en, both('In %#@folders@: %#@files@', [1, 2], true))).toEqual([])
    // Without it, the reorder stays as written: "In 1 Ordner: 5 Dateien".
    const bare = both('%#@files@ in %#@folders@', [])
    expect(messages(bare, both('In %#@folders@: %#@files@', [], true))).toEqual(swapped)
    // A position written out is kept whatever argNum says, and picks the
    // plural form from that argument: "In 5 Ordner: 1 Dateien".
    expect(messages(en, both('In %1$#@folders@: %2$#@files@', [1, 2], true))).toEqual([
      'de: expected %#@files@ at position 1, found %1$#@folders@',
      'de: expected %#@folders@ at position 2, found %2$#@files@',
    ])
    // argNums that swap are reported once each, by the argNum check.
    expect(messages(en, both('In %#@folders@: %#@files@', [2, 1], true))).toEqual([
      "de [files]: the substitution reads argument 2, but the source's reads argument 1",
      "de [folders]: the substitution reads argument 1, but the source's reads argument 2",
    ])
  })

  describe('a written position its argNum contradicts', () => {
    // xcstringstool keeps a written `%1$#@files@`, so argument 1 picks the
    // plural form, but compiles the branches' `%arg` to `%2$lld` when argNum
    // is 2: "5 Datei in 5 Ordnern" for 1 file in 5 folders.
    const lld = (argNum: number | undefined, forms: Record<string, string>) => ({
      formatSpecifier: 'lld',
      forms,
      ...(argNum === undefined ? {} : { argNum }),
    })
    const files = (argNum?: number) => lld(argNum, { one: '%arg file', other: '%arg files' })
    const folders = (argNum?: number) => lld(argNum, { one: '%arg folder', other: '%arg folders' })
    const dateien = (argNum?: number) => lld(argNum, { one: '%arg Datei', other: '%arg Dateien' })
    const ordner = (argNum?: number) => lld(argNum, { one: '%arg Ordner', other: '%arg Ordnern' })
    const en = substituted('%#@files@ in %#@folders@', { files: files(), folders: folders() })
    const messages = (localizations: Record<string, unknown>, key = '%lld files in %lld folders') =>
      formatIssues({ [key]: { localizations } }).map((i) => [i.language, i.message, i.fingerprint])
    const contradicted = (language: string) => [
      language,
      `${language} [files]: %1$#@files@ picks its form from argument 1, but its branches show argument 2`,
      JSON.stringify(['files', 1, 'writtenArgNum']),
    ]

    it('blocks a translation when the source has no argNum', () => {
      // Regression: passed once the unpositioned %#@folders@ was read at its
      // argNum 2, where the source reads it.
      const de = substituted('%1$#@files@ in %#@folders@', { files: dateien(2), folders: ordner(2) })
      expect(messages({ en, de })).toEqual([contradicted('de')])
      const both = substituted('%1$#@files@ in %2$#@folders@', { files: dateien(2), folders: ordner(2) })
      expect(messages({ en, de: both })).toEqual([contradicted('de')])
    })

    it('blocks the source language itself', () => {
      const source = substituted('%1$#@files@ in %2$#@folders@', { files: files(2), folders: folders(2) })
      expect(messages({ en: source })).toEqual([contradicted('en')])
    })

    it('blocks a translation with no source string to compare with', () => {
      const de = substituted('%1$#@files@ in %2$#@folders@', { files: dateien(2), folders: ordner(2) })
      expect(messages({ de }, 'files.count')).toEqual([contradicted('de')])
    })

    it('accepts a written position that is its argNum, and branches that show no count', () => {
      const de = substituted('%1$#@files@ in %#@folders@', { files: dateien(1), folders: ordner(2) })
      expect(messages({ en, de })).toEqual([])
      // Worded branches show no argument, so argNum changes nothing they show.
      const worded = substituted('%1$#@files@ in %2$#@folders@', {
        files: lld(2, { one: 'eine Datei', other: 'mehrere Dateien' }),
        folders: ordner(2),
      })
      expect(messages({ en, de: worded }).filter(([, message]) => message?.includes('picks'))).toEqual([])
    })
  })

  it('pairs a renamed catalog substitution by the argument its argNum reads', () => {
    // Regression: renamed ones were paired by where they are written, which
    // is not where xcstringstool reads them. German "%#@fotos@ von %@" with
    // argNum 2 compiles to "%2$#@fotos@ von %@" and renders "5 Fotos von
    // Anna", but was "missing photos / plural.one, photos / plural.other";
    // the two-substitution reorder, "In 5 Ordnern: 1 Datei", was paired
    // crosswise and blocked as two swapped argNums.
    const photos = (root: string, name: string, one: string, other: string) =>
      substituted(root, { [name]: { argNum: 2, formatSpecifier: 'lld', forms: { one, other } } })
    const anna = analyzeStrings({
      '%@ has %lld photos': {
        localizations: {
          en: photos('%@ has %#@photos@', 'photos', '%arg photo', '%arg photos'),
          de: photos('%#@fotos@ von %@', 'fotos', '%arg Foto', '%arg Fotos'),
        },
      },
    })
    expect(anna.issues).toEqual([])
    expect(anna.coverage.de).toMatchObject({ translated: 1 })

    const lld = (argNum: number, one: string, other: string) => ({
      argNum,
      formatSpecifier: 'lld',
      forms: { one, other },
    })
    const de = substituted('In %#@ordner@: %#@dateien@', {
      dateien: lld(1, '%arg Datei', '%arg Dateien'),
      ordner: lld(2, '%arg Ordner', '%arg Ordnern'),
    })
    const en = substituted('%#@files@ in %#@folders@', {
      files: lld(1, '%arg file', '%arg files'),
      folders: lld(2, '%arg folder', '%arg folders'),
    })
    const strings = { '%lld files in %lld folders': { localizations: { en, de } } }
    expect(analyzeStrings(strings).issues).toEqual([])

    // Still held to the branches of the one it translates.
    const broken = analyzeStrings({
      '%@ has %lld photos': {
        localizations: {
          en: photos('%@ has %#@photos@', 'photos', '%arg photo', '%arg photos'),
          de: photos('%#@fotos@ von %@', 'fotos', '%arg Foto', '%@ Fotos'),
        },
      },
    })
    expect(described(broken.issues)).toEqual([
      'error formatSpecifier %@ has %lld photos de source: %arg photos',
    ])
  })

  it('checks every branch of the substitutions xcstringstool writes under each device', () => {
    // Regression: an identical German copy of this read as eight errors.
    const device = (body: string) =>
      '<key>NSStringDeviceSpecificRuleType</key><dict>' +
      `<key>iphone</key><dict>${body}</dict><key>mac</key><dict>${body}</dict></dict>`
    const body = (a: [string, string], b: [string, string]) =>
      format('%1$#@a@ in %2$#@b@') + variable('a', 'lld', ...a) + variable('b', 'lld', ...b)
    const { issues } = legacy(
      { files: device(body(['%1$lld file', '%1$lld files'], ['%2$lld folder', '%2$lld folders'])) },
      { files: device(body(['%1$lld Datei', '%1$lld Dateien'], ['%2$lld Ordner', '%2$lld Ordnern'])) },
    )
    expect(issues).toEqual([])
  })

  it('blocks a crash in a substitution branch that a change adds, in ratchet mode', () => {
    withTempDir((dir) => {
      const strings = (folders: string) =>
        json({
          '%lld files in %lld folders': {
            localizations: {
              en,
              de: filesInFolders(
                { one: '%arg Datei', other: '%arg Dateien' },
                { one: '%arg Ordner', other: folders },
              ),
            },
          },
        })
      branchRepo(dir, { 'App/L.xcstrings': strings('%arg Ordnern') }, { 'App/L.xcstrings': strings('%@ Ordnern') })
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues.map((i) => i.message)).toEqual([
        'de [folders / plural.other]: expected %arg at position 1, found %@',
      ])
      expect(result.report.preExisting).toEqual([])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('holds a branch copied from English to the same English branch, with identicalToSource on', () => {
    const files = (one: string, other: string) =>
      substituted('%#@files@', { files: { argNum: 1, formatSpecifier: 'lld', forms: { one, other } } })
    const { issues } = analyzeStrings(
      {
        '%lld files': {
          localizations: { en: files('%arg file', '%arg files'), de: files('%arg file', '%arg Dateien') },
        },
      },
      'identicalToSource: warn',
    )
    // Not the format string, which is nothing but the substitution in every
    // language.
    expect(issues.filter((i) => i.class === 'identicalToSource').map((i) => i.message)).toEqual([
      'de [files / plural.one] is identical to the en source string',
    ])
  })
})

describe('duplicate source strings in substitutions', () => {
  const photos = (verb: string) => ({
    ...unit('%#@photos@'),
    substitutions: {
      photos: {
        argNum: 1,
        formatSpecifier: 'lld',
        ...plural({ one: `%arg photo ${verb}`, other: `%arg photos ${verb}` }),
      },
    },
  })
  const duplicates = (strings: Record<string, unknown>) =>
    analyzeStrings(strings).issues.filter((i) => i.class === 'duplicateValue').map((i) => i.key)

  it('tells apart two plurals that share a format string', () => {
    // Regression: every key after the first was "the same source text".
    expect(
      duplicates({
        'photos.uploaded': { localizations: { en: photos('uploaded') } },
        'photos.deleted': { localizations: { en: photos('deleted') } },
      }),
    ).toEqual([])
  })

  it('still reports two that say the same thing in every branch', () => {
    expect(
      duplicates({
        'photos.uploaded': { localizations: { en: photos('uploaded') } },
        'photos.sent': { localizations: { en: photos('uploaded') } },
      }),
    ).toEqual(['photos.sent'])
  })

  it('tells apart two stringsdict plurals that share %#@count@', () => {
    const entry = (thing: string) =>
      `<key>NSStringLocalizedFormatKey</key><string>%#@count@</string><key>count</key><dict>` +
      '<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
      '<key>NSStringFormatValueTypeKey</key><string>lld</string>' +
      `<key>one</key><string>%lld ${thing}</string><key>other</key><string>%lld ${thing}s</string></dict>`
    const table = (entries: Record<string, string>) =>
      '<?xml version="1.0"?><plist version="1.0"><dict>' +
      Object.entries(entries)
        .map(([key, body]) => `<key>${key}</key><dict>${body}</dict>`)
        .join('') +
      '</dict></plist>'
    const issuesFor = (second: string) =>
      analyze(
        assembleLegacyCatalogs([
          {
            path: 'App/en.lproj/L.stringsdict',
            buffer: Buffer.from(table({ photos_count: entry('photo'), files_count: entry(second) })),
          },
        ]),
        defaultConfig(),
      ).issues.filter((i) => i.class === 'duplicateValue').map((i) => i.key)
    expect(issuesFor('file')).toEqual([])
    expect(issuesFor('photo')).toEqual(['files_count'])
  })

  it('tells apart two strings that swap texts between their substitutions', () => {
    // "3 photos in 2 albums" and "3 albums in 2 photos" share every branch
    // text; only which substitution says what differs.
    const counted = (first: string, second: string) => ({
      localizations: {
        en: {
          ...unit('%1$#@a@ in %2$#@b@'),
          substitutions: {
            [first]: { argNum: 1, formatSpecifier: 'lld', ...plural({ other: '%arg photos' }) },
            [second]: { argNum: 2, formatSpecifier: 'lld', ...plural({ other: '%arg albums' }) },
          },
        },
      },
    })
    expect(duplicates({ 'photos.in': counted('a', 'b'), 'albums.in': counted('b', 'a') })).toEqual(
      [],
    )
    expect(duplicates({ 'photos.in': counted('a', 'b'), 'photos.also': counted('a', 'b') })).toEqual(
      ['photos.also'],
    )
  })

  it('quotes what a duplicated plural says, not its bare format string', () => {
    const found = analyzeStrings({
      'photos.uploaded': { localizations: { en: photos('uploaded') } },
      'photos.sent': { localizations: { en: photos('uploaded') } },
    }).issues.filter((i) => i.class === 'duplicateValue')
    expect(found.map((i) => i.detail)).toEqual(['"%arg photos uploaded" — also on line 4'])
  })
})

describe('plural coverage of a substitution', () => {
  const counted = (files: Record<string, string>, folders: Record<string, string>) => ({
    ...unit('%1$#@files@ in %2$#@folders@'),
    substitutions: {
      files: { argNum: 1, formatSpecifier: 'lld', ...plural(files) },
      folders: { argNum: 2, formatSpecifier: 'lld', ...plural(folders) },
    },
  })
  const en = counted(
    { one: '%arg file', other: '%arg files' },
    { one: '%arg folder', other: '%arg folders' },
  )
  const complete = { one: '%arg plik', few: '%arg pliki', many: '%arg plików', other: '%arg pliku' }
  const short = { one: '%arg plik', other: '%arg pliku' }
  const messages = (pl: unknown) =>
    analyzeStrings({ '%lld files in %lld folders': { localizations: { en, pl } } })
      .issues.filter((i) => i.class === 'pluralCoverage')
      .map((i) => i.message)

  it('names the substitution that is short', () => {
    expect(messages(counted(complete, short))).toEqual([
      'pl [folders] is missing the few, many plural categories',
    ])
  })

  it('gives two short substitutions two different lines', () => {
    expect(messages(counted(short, short))).toEqual([
      'pl [files] is missing the few, many plural categories',
      'pl [folders] is missing the few, many plural categories',
    ])
  })

  it('names a stringsdict variable the same way', () => {
    const variable = (name: string, forms: Record<string, string>) =>
      `<key>${name}</key><dict><key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>` +
      '<key>NSStringFormatValueTypeKey</key><string>d</string>' +
      Object.entries(forms)
        .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
        .join('') +
      '</dict>'
    const table = (files: Record<string, string>, folders: Record<string, string>) =>
      '<?xml version="1.0"?><plist version="1.0"><dict><key>count</key><dict>' +
      '<key>NSStringLocalizedFormatKey</key><string>%#@files@ in %#@folders@</string>' +
      variable('files', files) +
      variable('folders', folders) +
      '</dict></dict></plist>'
    const { issues } = analyze(
      assembleLegacyCatalogs([
        {
          path: 'App/en.lproj/L.stringsdict',
          buffer: Buffer.from(
            table({ one: '%d file', other: '%d files' }, { one: '%d folder', other: '%d folders' }),
          ),
        },
        {
          path: 'App/pl.lproj/L.stringsdict',
          buffer: Buffer.from(
            table(
              { one: '%d plik', few: '%d pliki', many: '%d plików', other: '%d pliku' },
              { one: '%d folder', other: '%d folderów' },
            ),
          ),
        },
      ]),
      defaultConfig(),
    )
    expect(issues.filter((i) => i.class === 'pluralCoverage').map((i) => i.message)).toEqual([
      'pl [folders] is missing the few, many plural categories',
    ])
  })
})

describe('the count in a plural branch', () => {
  const formatIssues = (localizations: Record<string, unknown>, key = 'message.count') =>
    analyzeStrings({ [key]: { extractionState: 'manual', localizations } }).issues.filter(
      (i) => i.class === 'formatSpecifier',
    )
  const shown = (issues: Issue[]) => issues.map((i) => `${i.severity} ${i.message}`)
  const wordsForOne = plural({ one: 'One message', other: '%lld messages' })
  const russian = (one: string, few = '%lld сообщения') =>
    plural({ one, few, many: '%lld сообщений', other: '%lld сообщения' })
  const countInOne = plural({ one: '%lld message', other: '%lld messages' })

  it('accepts a Russian, Ukrainian, Croatian or French one that shows the count English leaves out', () => {
    // Regression: "found %lld at position 1, which the source does not have"
    // -- pushing the translator to drop the number that 21 needs.
    const issues = formatIssues({
      en: wordsForOne,
      ru: russian('%lld сообщение'),
      uk: plural({
        one: '%lld повідомлення',
        few: '%lld повідомлення',
        many: '%lld повідомлень',
        other: '%lld повідомлення',
      }),
      hr: plural({ one: '%lld poruka', few: '%lld poruke', other: '%lld poruka' }),
      fr: plural({ one: '%lld message', many: '%lld de messages', other: '%lld messages' }),
    })
    expect(shown(issues)).toEqual([])
  })

  it('accepts a German one that says the count in words', () => {
    const de = plural({ one: 'Eine Nachricht', other: '%lld Nachrichten' })
    const issues = formatIssues({ en: countInOne, de })
    expect(shown(issues)).toEqual([])
  })

  it('accepts Arabic and Hebrew branches that are only ever one number', () => {
    const issues = formatIssues({
      en: countInOne,
      ar: plural({
        zero: 'لا توجد رسائل',
        one: 'رسالة واحدة',
        two: 'رسالتان',
        few: '%lld رسائل',
        many: '%lld رسالة',
        other: '%lld رسالة',
      }),
      he: plural({ one: 'הודעה אחת', two: 'שתי הודעות', other: '%lld הודעות' }),
    })
    expect(shown(issues)).toEqual([])
  })

  it('accepts a zero form without the count, in a language that has none of its own', () => {
    const issues = formatIssues({
      en: plural({ zero: 'No messages', one: '%lld message', other: '%lld messages' }),
      de: plural({ zero: 'Keine Nachrichten', one: '%lld Nachricht', other: '%lld Nachrichten' }),
    })
    expect(shown(issues)).toEqual([])
  })

  it('blocks a Russian one that leaves the count out, naming the numbers it covers', () => {
    // Today's false negative: with the English one in words, this passed.
    for (const en of [wordsForOne, countInOne]) {
      const issues = formatIssues({
        en,
        ru: russian('Одно сообщение'),
      })
      expect(shown(issues)).toEqual([
        'error ru [plural.one]: expected %lld at position 1, found nothing (ru uses one for 1, 21, 31, …)',
      ])
    }
  })

  it('blocks a French one without the count, which 0 uses too, unless French has a zero form', () => {
    const one = { one: 'Un message', many: '%lld de messages', other: '%lld messages' }
    expect(shown(formatIssues({ en: countInOne, fr: plural(one) }))).toEqual([
      'error fr [plural.one]: expected %lld at position 1, found nothing (fr uses one for 0, 1)',
    ])
    expect(shown(formatIssues({ en: countInOne, fr: plural({ zero: 'Aucun message', ...one }) }))).toEqual([])
  })

  it('tells European Portuguese from Brazilian', () => {
    const one = { one: 'Uma mensagem', many: '%lld de mensagens', other: '%lld mensagens' }
    expect(shown(formatIssues({ en: countInOne, 'pt-PT': plural(one), 'pt-BR': plural(one) }))).toEqual([
      'error pt-BR [plural.one]: expected %lld at position 1, found nothing (pt-BR uses one for 0, 1)',
    ])
  })

  it('only warns when the language has no plural rules to go by', () => {
    expect(shown(formatIssues({ en: countInOne, xx: plural({ one: 'Un', other: '%lld xx' }) }))).toEqual([
      'warn xx [plural.one]: expected %lld at position 1, found nothing',
    ])
  })

  it('still blocks a branch that reads the count as an object', () => {
    const issues = formatIssues({
      en: wordsForOne,
      ru: russian('%lld сообщение', '%@ сообщения'),
    })
    expect(shown(issues)).toEqual(['error ru [plural.few]: expected %lld at position 1, found %@'])
  })

  it('still blocks a one that drops the count before another argument', () => {
    // The %@ moves to the count's argument: a crash, not a worded count.
    const issues = formatIssues({
      en: plural({ one: '%lld item in %@', other: '%lld items in %@' }),
      de: plural({ one: 'Ein Element in %@', other: '%lld Elemente in %@' }),
    })
    expect(shown(issues)).toEqual([
      'error de [plural.one]: expected %lld at position 1, found %@',
      'error de [plural.one]: expected %@ at position 2, found nothing',
    ])
  })

  it('still blocks a specifier that the source other does not have', () => {
    const de = plural({ one: '%lld Nachricht von %@', other: '%lld Nachrichten' })
    expect(shown(formatIssues({ en: countInOne, de }))).toEqual([
      'error de [plural.one]: found %@ at position 2, which the source does not have',
    ])
  })

  it('accepts a Japanese string that does not vary by plural where English says one in words', () => {
    expect(shown(formatIssues({ en: wordsForOne, ja: unit('%lld件のメッセージ') }))).toEqual([])
  })

  it('holds a plural under a device branch to the same device’s other', () => {
    const tree = (ipad: Record<string, string>) => ({
      variations: { device: { ipad: plural(ipad), iphone: unit('Swipe') } },
    })
    const issues = formatIssues({
      en: tree({ one: 'One item', other: '%lld items' }),
      ru: tree({
        one: '%lld элемент',
        few: '%lld элемента',
        many: '%lld элементов',
        other: '%@ элемента',
      }),
    })
    expect(shown(issues)).toEqual([
      'error ru [device.ipad / plural.other]: expected %lld at position 1, found %@',
    ])
  })

  it('accepts a substitution branch that says the count in words, and blocks one that reads it wrongly', () => {
    const files = (one: string, other: string) => ({
      ...unit('%#@files@'),
      substitutions: { files: { argNum: 1, formatSpecifier: 'lld', ...plural({ one, other }) } },
    })
    const de = (one: string) => files(one, '%arg Dateien')
    expect(shown(formatIssues({ en: files('%arg file', '%arg files'), de: de('eine Datei') }))).toEqual([])
    expect(shown(formatIssues({ en: files('One file', '%arg files'), de: de('%@ Datei') }))).toEqual([
      'error de [files / plural.one]: expected %arg at position 1, found %@',
    ])
  })

  it('leaves identicalToSource comparing a branch with the same branch', () => {
    const { issues } = analyzeStrings(
      {
        'message.count': {
          extractionState: 'manual',
          localizations: {
            en: plural({ one: 'Message', other: 'Messages' }),
            de: plural({ one: 'Message', other: 'Nachrichten' }),
            nl: plural({ one: 'Bericht', other: 'Message' }),
          },
        },
      },
      'identicalToSource: warn',
    )
    expect(issues.filter((i) => i.class === 'identicalToSource').map((i) => i.message)).toEqual([
      'de [plural.one] is identical to the en source string',
    ])
  })
})

describe('a substitution that is not all there', () => {
  type Forms = Record<string, string>
  const withFiles = (root: string | undefined, files?: { argNum?: number; forms: Forms }) => ({
    ...(root === undefined ? {} : unit(root)),
    ...(files === undefined
      ? {}
      : {
          substitutions: {
            files: { argNum: files.argNum ?? 1, formatSpecifier: 'lld', ...plural(files.forms) },
          },
        }),
  })
  const en = withFiles('%#@files@', { forms: { one: '%arg file', other: '%arg files' } })
  const check = (localizations: Record<string, unknown>, key = '%lld files') => {
    const result = analyzeStrings({ [key]: { localizations: { en, ...localizations } } })
    return { issues: described(result.issues), coverage: result.coverage }
  }

  it('blocks a format string whose substitution was dropped', () => {
    // Foundation shows "%#@files@" as typed.
    const { issues, coverage } = check({ de: withFiles('%#@files@') })
    expect(issues).toEqual(['error missing %lld files de %#@files@ names no substitution'])
    expect(coverage.de).toMatchObject({ translated: 0 })
  })

  it('blocks a reference to a substitution under another name', () => {
    const { issues } = check({
      de: withFiles('%#@dateien@', { forms: { one: '%arg Datei', other: '%arg Dateien' } }),
    })
    expect(issues).toEqual(['error missing %lld files de %#@dateien@ names no substitution'])
  })

  it('blocks a substitution without other, in every language', () => {
    // German users see "(null)" for 5 files. It was a plural-coverage
    // warning, and nothing at all in a language with no plural data.
    for (const language of ['de', 'xx']) {
      const { issues, coverage } = check({
        [language]: withFiles('%#@files@', { forms: { one: '%arg Datei' } }),
      })
      expect(issues).toEqual([`error missing %lld files ${language} missing files / plural.other`])
      expect(coverage[language]).toMatchObject({ translated: 0 })
    }
  })

  it('blocks a substitution without other that only the translation uses', () => {
    // Regression: the check ran only for substitutions the source's format
    // string uses. Under a plain English source, German shipped "(null)" for
    // 5 files at 100%, with a plural-coverage warning -- and a language with
    // no plural data had nothing at all.
    for (const en of [undefined, unit('%lld files')]) {
      const result = analyzeStrings({
        '%lld files': {
          localizations: {
            ...(en ? { en } : {}),
            de: withFiles('%#@files@', { forms: { one: '%arg Datei' } }),
            xx: withFiles('%#@files@', { forms: { one: '%arg xx' } }),
            fr: withFiles('%#@files@', { forms: { one: '%arg fichier', other: '%arg fichiers' } }),
          },
        },
      })
      expect(described(result.issues)).toEqual([
        'error missing %lld files de missing files / plural.other',
        'error missing %lld files xx missing files / plural.other',
      ])
      expect(result.coverage.de).toMatchObject({ translated: 0 })
      expect(result.coverage.fr).toMatchObject({ translated: 1 })
    }
  })

  it('blocks a substitution without other that is used only inside another one', () => {
    // Regression: only references in the format string itself were followed.
    // xcstringstool compiles `%2$#@folders@` inside the branches of `files`,
    // and Foundation shows "5 Dateien in (null)": a plural-coverage warning,
    // or nothing at all in a language with no plural data, at 100%.
    const nested = (files: [string, string], folders: Forms) => ({
      ...unit('%#@files@'),
      substitutions: {
        files: {
          argNum: 1,
          formatSpecifier: 'lld',
          ...plural({ one: `%arg ${files[0]} in %#@folders@`, other: `%arg ${files[1]} in %#@folders@` }),
        },
        folders: { argNum: 2, formatSpecifier: 'lld', ...plural(folders) },
      },
    })
    const english = nested(['file', 'files'], { one: '%arg folder', other: '%arg folders' })
    for (const en of [english, undefined]) {
      const result = analyzeStrings({
        k: {
          extractionState: 'manual',
          localizations: {
            ...(en ? { en } : {}),
            de: nested(['Datei', 'Dateien'], { one: '%arg Ordner' }),
            xx: nested(['xx', 'xx'], { one: '%arg xx' }),
            fr: nested(['fichier', 'fichiers'], { one: '%arg dossier', other: '%arg dossiers' }),
          },
        },
      })
      expect(described(result.issues).filter((i) => !i.includes('orphanKey'))).toEqual([
        'error missing k de missing folders / plural.other',
        'error missing k xx missing folders / plural.other',
      ])
      expect(result.coverage.de).toMatchObject({ translated: 0 })
      expect(result.coverage.fr).toMatchObject({ translated: 1 })
    }
  })

  describe('a reference inside a substitution with nothing behind it', () => {
    // Regression: only references in the format string itself were looked
    // up. Foundation shows the nested `%#@ordner@` as typed.
    const files = (one: string, other: string) => ({
      argNum: 1,
      formatSpecifier: 'lld',
      ...plural({ one, other }),
    })
    const folders = (one: string, other: string) => ({
      argNum: 2,
      formatSpecifier: 'lld',
      ...plural({ one, other }),
    })
    const nested = (file: [string, string], folder?: [string, string]) => ({
      ...unit('%1$#@files@'),
      substitutions: {
        files: files(...file),
        ...(folder === undefined ? {} : { folders: folders(...folder) }),
      },
    })
    const en = nested(['%arg file in %#@folders@', '%arg files in %#@folders@'], ['%arg folder', '%arg folders'])
    const issues = (localizations: Record<string, unknown>) =>
      analyzeStrings({ '%lld files in %lld folders': { localizations } }).issues.map(
        (i) => `${i.severity} ${i.class} ${i.language} ${i.message}`,
      )
    const ordner: [string, string] = ['%arg Ordner', '%arg Ordnern']

    it('blocks a translation that names one', () => {
      const dropped = nested(['%arg Datei in %#@folders@', '%arg Dateien in %#@folders@'])
      expect(issues({ en, de: dropped })).toEqual([
        'error missing de no de translation (%#@folders@ names no substitution)',
      ])
      const misspelt = nested(['%arg Datei in %#@ordner@', '%arg Dateien in %#@ordner@'], ordner)
      expect(issues({ en, de: misspelt })).toEqual([
        'error missing de no de translation (%#@ordner@ names no substitution)',
      ])
      const once = nested(['%arg Datei in %#@folders@', '%arg Dateien in %#@folder@'], ordner)
      expect(issues({ en, de: once })).toEqual([
        'error missing de no de translation (%#@folder@ names no substitution)',
      ])
      const de = nested(['%arg Datei in %#@folders@', '%arg Dateien in %#@folders@'], ordner)
      expect(issues({ en, de })).toEqual([])
    })

    it('blocks the source language that names one, under the substitution', () => {
      const broken = nested(['%arg file in %#@folders@', '%arg files in %#@folder@'], ['%arg folder', '%arg folders'])
      expect(issues({ en: broken }).filter((i) => i.includes(' en '))).toEqual([
        'error formatSpecifier en en [files]: %#@folder@ names no substitution',
      ])
    })

    it('blocks a stringsdict that names one', () => {
      const variable = (name: string, one: string, other: string) =>
        `<key>${name}</key><dict><key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>` +
        '<key>NSStringFormatValueTypeKey</key><string>d</string>' +
        `<key>one</key><string>${one}</string><key>other</key><string>${other}</string></dict>`
      const entry = (body: string) =>
        `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key><dict>${body}</dict></dict></plist>`
      const table = (folders: string, inner: string) =>
        entry(
          '<key>NSStringLocalizedFormatKey</key><string>%1$#@files@</string>' +
            variable('files', `%1$d Datei in %2$#@${folders}@`, `%1$d Dateien in %2$#@${folders}@`) +
            inner,
        )
      const legacy = (de: string) =>
        described(
          analyze(
            assembleLegacyCatalogs([
              {
                path: 'App/en.lproj/L.stringsdict',
                buffer: Buffer.from(
                  entry(
                    '<key>NSStringLocalizedFormatKey</key><string>%1$#@files@</string>' +
                      variable('files', '%1$d file in %2$#@folders@', '%1$d files in %2$#@folders@') +
                      variable('folders', '%d folder', '%d folders'),
                  ),
                ),
              },
              { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(de) },
            ]),
            defaultConfig(),
          ).issues,
        )
      expect(legacy(table('ordner', variable('folders', '%d Ordner', '%d Ordnern')))).toEqual([
        'error missing k de %#@ordner@ names no substitution',
      ])
      expect(legacy(table('folders', variable('folders', '%d Ordner', '%d Ordnern')))).toEqual([])
    })
  })

  it('leaves alone a substitution the translation defines and does not use', () => {
    const { issues } = analyzeStrings({
      '%lld files': {
        localizations: {
          en: unit('%lld files'),
          de: {
            ...unit('%lld Dateien'),
            substitutions: {
              files: { argNum: 1, formatSpecifier: 'lld', ...plural({ one: '%arg Datei' }) },
            },
          },
        },
      },
    })
    expect(described(issues)).toEqual([])
  })

  it('blocks a German substitution without the one form the source has', () => {
    const { issues } = check({ de: withFiles('%#@files@', { forms: { other: '%arg Dateien' } }) })
    expect(issues).toEqual(['error missing %lld files de missing files / plural.one'])
  })

  it('accepts a Japanese substitution with only other, and Polish one and other', () => {
    const result = analyzeStrings({
      '%lld files': {
        localizations: {
          en,
          ja: withFiles('%#@files@', { forms: { other: '%arg個のファイル' } }),
          pl: withFiles('%#@files@', { forms: { one: '%arg plik', other: '%arg pliku' } }),
        },
      },
    })
    expect(described(result.issues)).toEqual([])
    expect(result.issues.map((i) => `${i.class} ${i.language}`)).toEqual(['pluralCoverage pl'])
  })

  describe('in the source language itself', () => {
    const dateien = { one: '%arg Datei', other: '%arg Dateien' }
    const sourceIssues = (localizations: Record<string, unknown>, key = 'files.count') =>
      analyzeStrings({ [key]: { localizations } }).issues.map((i) => [
        i.severity,
        i.class,
        i.language,
        i.message,
        i.fingerprint ?? null,
      ])

    it('blocks a source format string whose substitution is not there', () => {
      // English users see "%#@files@" as typed, and nothing said so: only a
      // translation that copied it was checked.
      const de = withFiles('%#@files@', { forms: dateien })
      expect(sourceIssues({ en: withFiles('%#@files@'), de })).toEqual([
        [
          'error',
          'formatSpecifier',
          'en',
          'en: %#@files@ names no substitution',
          JSON.stringify(['files', 'undefinedSubstitution']),
        ],
      ])
    })

    it('reports it once for the source, and each translation that copied it for its own gap', () => {
      // German shows the token too, and still lacks its plural forms once
      // English is fixed, so its own `missing` stays; the source's problem is
      // not repeated per language.
      expect(sourceIssues({ en: withFiles('%#@files@'), de: withFiles('%#@files@') })).toEqual([
        [
          'error',
          'formatSpecifier',
          'en',
          'en: %#@files@ names no substitution',
          JSON.stringify(['files', 'undefinedSubstitution']),
        ],
        ['error', 'missing', 'de', 'no de translation (%#@files@ names no substitution)', null],
      ])
    })

    it('names the branch and the reference, and leaves a key-as-source alone', () => {
      // `other` says it without the substitution: xcstringstool refuses a
      // fallback that varies further.
      const en = {
        variations: {
          device: {
            iphone: unit('%#@files@ on iPhone'),
            other: unit('%lld files'),
          },
        },
        substitutions: { files: { argNum: 1, formatSpecifier: 'lld', ...plural(dateien) } },
      }
      expect(sourceIssues({ en, de: en })).toEqual([])
      const iphone = unit('%#@fils@ on iPhone')
      const misspelt = { ...en, variations: { device: { ...en.variations.device, iphone } } }
      expect(sourceIssues({ en: misspelt, de: en }).map((i) => i[3])).toEqual([
        'en [device.iphone]: %#@fils@ names no substitution',
      ])
      // No source block: the key is what English shows, and it names nothing.
      const de = withFiles('%#@files@', { forms: dateien })
      expect(sourceIssues({ de }, '%#@files@')).toEqual([])
    })

    it('blocks it in a stringsdict source too', () => {
      const issues = analyze(
        assembleLegacyCatalogs([
          { path: 'App/en.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(format)) },
          {
            path: 'App/de.lproj/L.stringsdict',
            buffer: Buffer.from(stringsdict(format + files(forms('%d Datei', '%d Dateien')))),
          },
        ]),
        defaultConfig(),
      ).issues
      expect(issues.map((i) => [i.severity, i.class, i.language, i.message])).toEqual([
        ['error', 'formatSpecifier', 'en', 'en: %#@files@ names no substitution'],
      ])
    })
  })

  it('blocks substitutions with no format string to use them', () => {
    // xcstringstool refuses this, and the parser reads it as no string at
    // all; the stringsdict form is below.
    const de = withFiles(undefined, { forms: { one: '%arg Datei', other: '%arg Dateien' } })
    expect(check({ de }).issues).toEqual(['error missing %lld files de'])
  })

  it('wants the plural forms of a translation that dropped the substitution, unless it needs only other', () => {
    const photos = (root: string, one: string, other: string) => ({
      ...unit(root),
      substitutions: { photos: { argNum: 2, formatSpecifier: 'lld', ...plural({ one, other }) } },
    })
    const result = analyzeStrings({
      '%@ uploaded %lld photos': {
        localizations: {
          en: photos('%1$@ uploaded %2$#@photos@', '%arg photo', '%arg photos'),
          de: unit('%1$@ hat %2$lld Fotos hochgeladen'),
          ja: unit('%1$@が%2$lld枚の写真をアップロードしました'),
        },
      },
    })
    expect(described(result.issues)).toEqual([
      'error missing %@ uploaded %lld photos de missing photos / plural.one, photos / plural.other',
    ])
  })

  describe('a plural said with the substitution on one side and without it on the other', () => {
    // xcstringstool compiles each language on its own, and a plural on the
    // localization varies by the one number its string reads: German
    // `variations.plural` against an English `%#@files@` prints "1 Datei" and
    // "5 Dateien", and so does the mirror image.
    const de = plural({ one: '%lld Datei', other: '%lld Dateien' })

    it('accepts a translation that varies by plural itself', () => {
      // Regression: German was held to `[[]]`, a plain string, and was
      // "missing files / plural.one, files / plural.other" at 0% coverage.
      const { issues, coverage } = check({
        de,
        fr: plural({ one: '%lld fichier', other: '%lld fichiers' }),
        ru: plural({
          one: '%lld файл',
          few: '%lld файла',
          many: '%lld файлов',
          other: '%lld файла',
        }),
      })
      expect(issues).toEqual([])
      for (const language of ['de', 'fr', 'ru']) {
        expect(coverage[language]).toMatchObject({ translated: 1 })
      }
    })

    it('accepts it where the source says more around the one number', () => {
      for (const [key, root, argNum, translation] of [
        [
          'Found %lld files',
          'Found %#@files@',
          1,
          plural({ one: '%lld Datei gefunden', other: '%lld Dateien gefunden' }),
        ],
        [
          '%@ uploaded %lld photos',
          '%1$@ uploaded %2$#@files@',
          2,
          plural({ one: '%1$@ hat %2$lld Foto hochgeladen', other: '%1$@ hat %2$lld Fotos hochgeladen' }),
        ],
      ] as const) {
        const source = withFiles(root, { argNum, forms: { one: '%arg file', other: '%arg files' } })
        const { issues } = analyzeStrings({ [key]: { localizations: { en: source, de: translation } } })
        expect(described(issues)).toEqual([])
      }
    })

    it('still wants the forms its language uses, and other', () => {
      expect(check({ de: plural({ other: '%lld Dateien' }) }).issues).toEqual([
        'error missing %lld files de missing plural.one',
      ])
      expect(check({ de: plural({ one: '%lld Datei' }) }).issues).toEqual([
        'error missing %lld files de missing plural.other',
      ])
    })

    it('does not guess which of two numbers a plural varies by', () => {
      // xcstringstool cannot infer it either, and asks for a substitution.
      const source = withFiles('%1$lld of %2$#@files@', {
        argNum: 2,
        forms: { one: '%arg file', other: '%arg files' },
      })
      const translation = plural({ one: '%1$lld von %2$lld Datei', other: '%1$lld von %2$lld Dateien' })
      const { issues } = analyzeStrings({
        '%lld of %lld files': { localizations: { en: source, de: translation } },
      })
      expect(described(issues)).toEqual([
        'error missing %lld of %lld files de missing files / plural.one, files / plural.other',
      ])
    })

    it('accepts a substitution in a translation of a plural the source varies by itself', () => {
      // The mirror image, which main blocked too.
      const en = plural({ one: '%lld file', other: '%lld files' })
      const files = (forms: Forms) => withFiles('%#@files@', { forms })
      const result = analyzeStrings({
        '%lld files': {
          localizations: {
            en,
            de: files({ one: '%arg Datei', other: '%arg Dateien' }),
            fr: files({ other: '%arg fichiers' }),
          },
        },
      })
      expect(described(result.issues)).toEqual(['error missing %lld files fr missing files / plural.one'])
      expect(result.coverage.de).toMatchObject({ translated: 1 })
    })
  })

  it('blocks a substitution that reads another argument than the source’s', () => {
    const photos = (root: string, argNum: number, one: string, other: string) => ({
      ...unit(root),
      substitutions: { photos: { argNum, formatSpecifier: 'lld', ...plural({ one, other }) } },
    })
    const { issues } = analyzeStrings({
      '%@ uploaded %lld photos': {
        localizations: {
          en: photos('%1$@ uploaded %2$#@photos@', 2, '%arg photo', '%arg photos'),
          de: photos('%1$@ hat %2$#@photos@ hochgeladen', 1, '%arg Foto', '%arg Fotos'),
        },
      },
    })
    expect(issues.map((i) => [i.severity, i.class, i.message, i.fingerprint])).toEqual([
      [
        'error',
        'formatSpecifier',
        "de [photos]: the substitution reads argument 1, but the source's reads argument 2",
        JSON.stringify(['photos', 2, 'argNum']),
      ],
    ])
  })

  const stringsdict = (body: string) =>
    `<?xml version="1.0"?><plist version="1.0"><dict><key>file_count</key><dict>${body}</dict></dict></plist>`
  const files = (branches: string, spec = '<key>NSStringFormatValueTypeKey</key><string>d</string>') =>
    '<key>files</key><dict>' +
    `<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>${spec}${branches}` +
    '</dict>'
  const format = '<key>NSStringLocalizedFormatKey</key><string>%#@files@</string>'
  const forms = (one: string, other: string) =>
    `<key>one</key><string>${one}</string><key>other</key><string>${other}</string>`
  const legacy = (de: string) =>
    described(
      analyze(
        assembleLegacyCatalogs([
          {
            path: 'App/en.lproj/L.stringsdict',
            buffer: Buffer.from(stringsdict(format + files(forms('%d file', '%d files')))),
          },
          { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(de)) },
        ]),
        defaultConfig(),
      ).issues,
    )

  it('blocks the same gaps in a stringsdict', () => {
    // Each passed, at 100%, while Foundation showed "%#@files@", "(null)",
    // or threw for the missing format key.
    expect(legacy(format + files(forms('%d Datei', '%d Dateien')))).toEqual([])
    expect(legacy(files(forms('%d Datei', '%d Dateien')))).toEqual([
      'error missing file_count de no format string for its substitutions',
    ])
    expect(legacy(format)).toEqual(['error missing file_count de %#@files@ names no substitution'])
    expect(legacy(format + files(''))).toEqual([
      'error missing file_count de %#@files@ names no substitution',
    ])
    const miscased = '<key>One</key><string>%d Datei</string><key>Other</key><string>%d Dateien</string>'
    expect(legacy(format + files(miscased))).toEqual([
      'error missing file_count de %#@files@ names no substitution',
    ])
    expect(legacy(format + files('<key>one</key><string>%d Datei</string>'))).toEqual([
      'error missing file_count de missing files / plural.other',
    ])
    expect(legacy(format + files('<key>one</key><string/><key>other</key><string/>'))).toEqual([
      'error empty file_count de files / plural.one',
    ])
  })

  describe('a plural variable with no value type', () => {
    // Foundation shows "(null)" for every count of a stringsdict variable
    // without NSStringFormatValueTypeKey, whatever its branches say.
    const typeless = (en: string, de: string) =>
      analyze(
        assembleLegacyCatalogs([
          { path: 'App/en.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(en)) },
          { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(de)) },
        ]),
        defaultConfig(),
      ).issues.map((i) => [i.severity, i.class, i.language, i.message, i.fingerprint])
    const typed = format + files(forms('%d file', '%d files'))
    const untyped = (spec: string) => format + files(forms('%d Datei', '%d Dateien'), spec)
    const reported = (language: string) => [
      'error',
      'formatSpecifier',
      language,
      `${language} [files]: the variable has no NSStringFormatValueTypeKey, so Foundation shows (null)`,
      JSON.stringify(['files', 'valueType']),
    ]

    const blank = (language: string, name = 'files') => [
      'error',
      'formatSpecifier',
      language,
      `${language} [${name}]: the variable's NSStringFormatValueTypeKey is empty, so Foundation shows (null)`,
      JSON.stringify([name, 'valueType']),
    ]

    it('blocks it in a translation, absent, empty or only spaces', () => {
      expect(typeless(typed, untyped(''))).toEqual([reported('de')])
      const empty = '<key>NSStringFormatValueTypeKey</key><string></string>'
      expect(typeless(typed, untyped(empty))).toEqual([blank('de')])
      const spaces = '<key>NSStringFormatValueTypeKey</key><string> </string>'
      expect(typeless(typed, untyped(spaces))).toEqual([blank('de')])
    })

    it('blocks one used only inside another variable', () => {
      // "%1$d Dateien in %2$#@folders@" renders "1 Datei in (null)".
      const nested = (folders: string, a: string, b: string, file: string, many: string) =>
        '<key>NSStringLocalizedFormatKey</key><string>%#@files@</string>' +
        files(forms(`%1$d ${file} in %2$#@folders@`, `%1$d ${many} in %2$#@folders@`)) +
        '<key>folders</key><dict>' +
        `<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>${folders}` +
        forms(`%d ${a}`, `%d ${b}`) +
        '</dict>'
      const d = '<key>NSStringFormatValueTypeKey</key><string>d</string>'
      const en = (spec: string) => nested(spec, 'folder', 'folders', 'file', 'files')
      const de = (spec: string) => nested(spec, 'Ordner', 'Ordnern', 'Datei', 'Dateien')
      const folders = (language: string) => [
        'error',
        'formatSpecifier',
        language,
        `${language} [folders]: the variable has no NSStringFormatValueTypeKey, so Foundation shows (null)`,
        JSON.stringify(['folders', 'valueType']),
      ]
      expect(typeless(en(d), de(d))).toEqual([])
      expect(typeless(en(d), de(''))).toEqual([folders('de')])
      expect(typeless(en(''), de(d))).toEqual([folders('en')])
    })

    it('blocks it with no source file to compare with', () => {
      // A table with only de.lproj, and a key only de has: each renders
      // "(null)", and passed with no issue or an orphan warning.
      const only = analyze(
        assembleLegacyCatalogs([
          { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(untyped(''))) },
        ]),
        defaultConfig(),
      ).issues.map((i) => [i.severity, i.class, i.language, i.message, i.fingerprint])
      expect(only).toEqual([reported('de')])

      const orphan = analyze(
        assembleLegacyCatalogs([
          {
            path: 'App/en.lproj/L.stringsdict',
            buffer: Buffer.from(stringsdict('<key>x</key><string>y</string>')),
          },
          { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(untyped(''))) },
        ]),
        defaultConfig(),
      ).issues.filter((i) => i.class === 'formatSpecifier')
      expect(orphan.map((i) => [i.language, i.message])).toEqual([[reported('de')[2], reported('de')[3]]])
    })

    it('blocks a device branch whose one plural has none', () => {
      // A device branch with a single plural is read as that branch's own
      // plural; its missing value type still renders "(null)" on that device.
      const device = (mac: string) =>
        '<key>NSStringDeviceSpecificRuleType</key><dict>' +
        `<key>mac</key><dict>${format}${files(forms('%d Datei', '%d Dateien'), mac)}</dict>` +
        `<key>iphone</key><dict>${format}${files(forms('%d Datei', '%d Dateien'))}</dict>` +
        '</dict>'
      const english = device('<key>NSStringFormatValueTypeKey</key><string>d</string>')
        .replaceAll('Dateien', 'files')
        .replaceAll('Datei', 'file')
      expect(typeless(english, device('<key>NSStringFormatValueTypeKey</key><string>d</string>'))).toEqual(
        [],
      )
      expect(typeless(english, device('')).map((i) => [i[0], i[2], i[3]])).toEqual([
        [
          'error',
          'de',
          'de [files (device.mac)]: the variable has no NSStringFormatValueTypeKey, so Foundation shows (null)',
        ],
      ])
    })

    it('blocks it in the source, once', () => {
      const en = format + files(forms('%d file', '%d files'), '')
      expect(typeless(en, untyped(''))).toEqual([reported('de'), reported('en')])
      expect(typeless(en, format + files(forms('%d Datei', '%d Dateien')))).toEqual([reported('en')])
    })

    it('leaves alone a variable the format string does not use', () => {
      const unused = '<key>NSStringLocalizedFormatKey</key><string>Dateien</string>'
      const de = unused + files(forms('%d Datei', '%d Dateien'), '')
      expect(typeless(typed, de).map((i) => i[3])).toEqual([
        'de: expected %#@files@ at position 1, found nothing',
      ])
    })
  })

  it('blocks a catalog substitution with no formatSpecifier whose branches use %arg', () => {
    // xcstringstool copies the source's type but leaves `%arg` as typed, so
    // German shows "0x1p-1074rg Datei". Written as `%lld` it renders.
    const de = (one: string, other: string) => ({
      ...unit('%#@files@'),
      substitutions: { files: { argNum: 1, ...plural({ one, other }) } },
    })
    const issues = (localization: unknown) =>
      analyzeStrings({ files_k: { extractionState: 'manual', localizations: { en, de: localization } } })
        .issues.filter((i) => i.class === 'formatSpecifier')
        .map((i) => [i.severity, i.message, i.fingerprint])
    expect(issues(de('%arg Datei', '%arg Dateien'))).toEqual([
      [
        'error',
        'de [files]: the substitution has no formatSpecifier, so xcstringstool leaves %arg as typed and it shows as a hex number',
        JSON.stringify(['files', 'valueType']),
      ],
    ])
    expect(issues(de('eine Datei', '%lld Dateien'))).toEqual([])
  })

  it('blocks a catalog substitution whose formatSpecifier is empty, whatever its branches say', () => {
    // xcstringstool writes NSStringFormatValueTypeKey "" (or " ") as it is,
    // and Foundation shows "(null)" for every count, `%lld` branches too.
    const de = (formatSpecifier: string, one: string, other: string) => ({
      ...unit('%#@files@'),
      substitutions: { files: { argNum: 1, formatSpecifier, ...plural({ one, other }) } },
    })
    const issues = (localizations: Record<string, unknown>) =>
      analyzeStrings({ files_k: { extractionState: 'manual', localizations } })
        .issues.filter((i) => i.class === 'formatSpecifier')
        .map((i) => [i.language, i.message])
    const empty = "the substitution's formatSpecifier is empty, so Foundation shows (null)"
    expect(issues({ en, de: de('', 'eine Datei', '%lld Dateien') })).toEqual([['de', `de [files]: ${empty}`]])
    expect(issues({ en, de: de('', '%arg Datei', '%arg Dateien') })).toEqual([['de', `de [files]: ${empty}`]])
    expect(issues({ en, de: de(' ', '%arg Datei', '%arg Dateien') })).toEqual([['de', `de [files]: ${empty}`]])
    // In the source too: xcstringstool compiles it, and English shows "(null)".
    expect(issues({ en: de('', '%arg file', '%arg files') })).toEqual([['en', `en [files]: ${empty}`]])
  })

  it('blocks an untyped catalog substitution used only inside another one', () => {
    // xcstringstool compiles it; German renders "1 Datei in 0x1p-1073rg Ordnern".
    const sub = (argNum: number, one: string, other: string, formatSpecifier?: string) => ({
      argNum,
      ...(formatSpecifier === undefined ? {} : { formatSpecifier }),
      ...plural({ one, other }),
    })
    const localization = (files: [string, string], folders: [string, string], type?: string) => ({
      ...unit('%#@files@'),
      substitutions: {
        files: sub(1, `%arg ${files[0]} in %#@folders@`, `%arg ${files[1]} in %#@folders@`, 'lld'),
        folders: sub(2, `%arg ${folders[0]}`, `%arg ${folders[1]}`, type),
      },
    })
    const english = localization(['file', 'files'], ['folder', 'folders'], 'lld')
    const issues = (de: unknown) =>
      analyzeStrings({ k: { extractionState: 'manual', localizations: { en: english, de } } })
        .issues.filter((i) => i.class === 'formatSpecifier')
        .map((i) => i.message)
    expect(issues(localization(['Datei', 'Dateien'], ['Ordner', 'Ordnern'], 'lld'))).toEqual([])
    expect(issues(localization(['Datei', 'Dateien'], ['Ordner', 'Ordnern']))).toEqual([
      'de [folders]: the substitution has no formatSpecifier, so xcstringstool leaves %arg as typed and it shows as a hex number',
    ])
  })

  it('blocks an untyped substitution only the translation has whose branches misread the count', () => {
    // Regression: with no source substitution to hold its branches to and no
    // formatSpecifier of its own, a branch was compared with nothing.
    // xcstringstool types it from the key's argument -- `lld` for `%lld
    // files`, even under an English `%d files` -- and keeps `%@ Dateien` as
    // written: German crashed for 5 files, at 100%.
    const de = (root: string, argNum: number, one: string, other: string) => ({
      ...unit(root),
      substitutions: { files: { argNum, ...plural({ one, other }) } },
    })
    const issues = (key: string, en: unknown, localization: unknown) =>
      analyzeStrings({ [key]: { localizations: { en, de: localization } } })
        .issues.filter((i) => i.class === 'formatSpecifier' && i.language === 'de')
        .map((i) => `${i.severity} ${i.message} | ${i.detail}`)
    const english = plural({ one: '%lld file', other: '%lld files' })
    expect(issues('%lld files', english, de('%#@files@', 1, '%@ Datei', '%@ Dateien'))).toEqual([
      'error de [files / plural.one]: expected %arg at position 1, found %@ | files reads %lld, as the key does',
      'error de [files / plural.other]: expected %arg at position 1, found %@ | files reads %lld, as the key does',
    ])
    // Under a plain English string, at the argument it reads.
    const has = de('%@ hat %#@files@', 2, '%lld Datei', '%@ Dateien')
    expect(issues('%@ has %lld files', unit('%@ has %lld files'), has)).toEqual([
      'error de [files / plural.other]: expected %arg at position 1, found %@ | files reads %lld, as the key does',
    ])
    // Read as the key's type, it renders "5 Dateien".
    const typed = de('%#@files@', 1, '%lld Datei', '%lld Dateien')
    expect(issues('%lld files', unit('%d files'), typed)).toEqual([])
    // One that declares its type is held to that, as before.
    const declared = {
      ...unit('%#@files@'),
      substitutions: { files: { argNum: 1, formatSpecifier: 'lld', ...plural({ one: '%arg Datei', other: '%@ Dateien' }) } },
    }
    expect(issues('%lld files', english, declared)).toEqual([
      'error de [files / plural.other]: expected %arg at position 1, found %@ | files reads %lld',
    ])
    // A key with no number to go by: xcstringstool refuses the catalog.
    expect(issues('files', english, de('%#@files@', 1, '%@ Datei', '%@ Dateien'))).toEqual([])
  })

  it('blocks a stringsdict entry with no format string in a table with no source file', () => {
    // Regression: with no en.lproj, the identifier key had no source string,
    // and the check for a format key only ran against one. German passed at
    // 100% while Foundation threw looking it up; adding en.lproj made the
    // same German entry a blocking `missing`.
    const { issues, coverage } = analyze(
      assembleLegacyCatalogs([
        {
          path: 'App/de.lproj/L.stringsdict',
          buffer: Buffer.from(stringsdict(files(forms('%d Datei', '%d Dateien')))),
        },
        {
          path: 'App/fr.lproj/L.stringsdict',
          buffer: Buffer.from(stringsdict(format + files(forms('%d fichier', '%d fichiers')))),
        },
      ]),
      defaultConfig(),
    )
    expect(described(issues)).toEqual([
      'error missing file_count de no format string for its substitutions',
    ])
    expect(coverage.de).toMatchObject({ translated: 0 })
    expect(coverage.fr).toMatchObject({ translated: 1 })
  })

  it('blocks a stringsdict device branch with no format string, with or without a source', () => {
    // Regression: the branch's one plural was folded into it, so it looked
    // translated, and only a source's own device.mac leaf showed the gap.
    // Foundation throws looking the key up on a Mac either way.
    const device = (mac: string, iphone: string) =>
      '<key>NSStringDeviceSpecificRuleType</key><dict>' +
      `<key>mac</key><dict>${mac}</dict><key>iphone</key><dict>${iphone}</dict></dict>`
    const english = format + files(forms('%d file', '%d files'))
    const complete = format + files(forms('%d Datei', '%d Dateien'))
    const hollow = files(forms('%d Datei', '%d Dateien'))
    const run = (withSource: boolean, de: string) =>
      analyze(
        assembleLegacyCatalogs([
          ...(withSource
            ? [
                {
                  path: 'App/en.lproj/L.stringsdict',
                  buffer: Buffer.from(stringsdict(device(english, english))),
                },
              ]
            : []),
          { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(de)) },
          {
            path: 'App/fr.lproj/L.stringsdict',
            buffer: Buffer.from(stringsdict(device(complete, complete).replaceAll('Datei', 'fichier'))),
          },
        ]),
        defaultConfig(),
      )
    for (const withSource of [false, true]) {
      const { issues, coverage } = run(withSource, device(hollow, complete))
      expect(described(issues), `source: ${withSource}`).toEqual([
        'error missing file_count de device.mac has no format string',
      ])
      expect(coverage.de).toMatchObject({ translated: 0 })
      expect(coverage.fr).toMatchObject({ translated: 1 })
      expect(described(run(withSource, device(complete, complete)).issues)).toEqual([])
    }
  })

  it('blocks a stringsdict variable without other where the source has no plural', () => {
    // Regression: a flat English string, or no English file at all, left
    // the German variable unchecked, at 100%.
    const de = {
      path: 'App/de.lproj/L.stringsdict',
      buffer: Buffer.from(stringsdict(format + files('<key>one</key><string>%d Datei</string>'))),
    }
    const fr = {
      path: 'App/fr.lproj/L.stringsdict',
      buffer: Buffer.from(stringsdict(format + files(forms('%d fichier', '%d fichiers')))),
    }
    const flat = { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"file_count" = "%d files";\n') }
    for (const table of [[flat, de, fr], [de, fr]]) {
      const { issues, coverage } = analyze(assembleLegacyCatalogs(table), defaultConfig())
      expect(described(issues)).toEqual(['error missing file_count de missing files / plural.other'])
      expect(coverage.de).toMatchObject({ translated: 0 })
      expect(coverage.fr).toMatchObject({ translated: 1 })
    }
  })

  it('blocks a stringsdict variable without other used only inside another variable', () => {
    // "%d Dateien in %#@folders@" with folders {one} shows "5 Dateien in (null)".
    const nested = (folders: string, file: string, many: string) =>
      format +
      files(forms(`%1$d ${file} in %2$#@folders@`, `%1$d ${many} in %2$#@folders@`)) +
      '<key>folders</key><dict>' +
      '<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>' +
      `<key>NSStringFormatValueTypeKey</key><string>d</string>${folders}</dict>`
    const table = (de: string) => [
      {
        path: 'App/en.lproj/L.stringsdict',
        buffer: Buffer.from(stringsdict(nested(forms('%d folder', '%d folders'), 'file', 'files'))),
      },
      { path: 'App/de.lproj/L.stringsdict', buffer: Buffer.from(stringsdict(de)) },
    ]
    const short = nested('<key>one</key><string>%d Ordner</string>', 'Datei', 'Dateien')
    const { issues, coverage } = analyze(assembleLegacyCatalogs(table(short)), defaultConfig())
    expect(described(issues)).toEqual(['error missing file_count de missing folders / plural.other'])
    expect(coverage.de).toMatchObject({ translated: 0 })
    const complete = nested(forms('%d Ordner', '%d Ordnern'), 'Datei', 'Dateien')
    expect(described(analyze(assembleLegacyCatalogs(table(complete)), defaultConfig()).issues)).toEqual([])
  })

  it('blocks a dropped substitution that a change makes, in ratchet mode', () => {
    withTempDir((dir) => {
      const strings = (de: unknown) => json({ '%lld files': { localizations: { en, de } } })
      branchRepo(
        dir,
        {
          'App/L.xcstrings': strings(
            withFiles('%#@files@', { forms: { one: '%arg Datei', other: '%arg Dateien' } }),
          ),
        },
        { 'App/L.xcstrings': strings(withFiles('%#@files@')) },
      )
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues.map((i) => `${i.class} ${i.language}`)).toEqual(['missing de'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })
})

describe('the source language against the key Xcode extracted', () => {
  const formatIssues = (strings: Record<string, unknown>) =>
    analyzeStrings(strings)
      .issues.filter((i) => i.class === 'formatSpecifier')
      .map((i) => `${i.severity} ${i.language} ${i.message} | ${i.detail}`)
  const messages = (en: unknown, de: unknown, extra: Record<string, unknown> = {}) =>
    formatIssues({ '%lld messages': { ...extra, localizations: { en, de } } })

  it('blames English, not the correct German, for an English branch that breaks the key', () => {
    // Regression: "de [plural.other]: expected %@ at position 1, found %lld".
    expect(
      messages(
        plural({ one: '%lld message', other: '%@ messages' }),
        plural({ one: '%lld Nachricht', other: '%lld Nachrichten' }),
      ),
    ).toEqual([
      'error en en [plural.other]: expected %lld at position 1, found %@ | key: %lld messages',
    ])
  })

  it('blocks a German copy of the English mistake, which passed', () => {
    expect(
      messages(
        plural({ one: '%lld message', other: '%@ messages' }),
        plural({ one: '%lld Nachricht', other: '%@ Nachrichten' }),
      ),
    ).toEqual([
      'error en en [plural.other]: expected %lld at position 1, found %@ | key: %lld messages',
      'error de de [plural.other]: expected %lld at position 1, found %@ | key: %lld messages',
    ])
  })

  it('checks a plain English override too', () => {
    expect(messages(unit('%@ new messages'), unit('%@ neue Nachrichten'))).toEqual([
      'error en en: expected %lld at position 1, found %@ | key: %lld messages',
      'error de de: expected %lld at position 1, found %@ | key: %lld messages',
    ])
  })

  it('accepts English branches that say the count in words', () => {
    expect(
      messages(
        plural({ zero: 'No messages', one: 'One message', other: '%lld messages' }),
        plural({ zero: 'Keine Nachrichten', one: 'Eine Nachricht', other: '%lld Nachrichten' }),
      ),
    ).toEqual([])
  })

  it('accepts substitutions and reordered arguments in English', () => {
    const photos = (root: string) => ({
      ...unit(root),
      substitutions: {
        photos: {
          argNum: 2,
          formatSpecifier: 'lld',
          ...plural({ one: '%arg photo', other: '%arg photos' }),
        },
      },
    })
    expect(
      formatIssues({
        '%@ has %lld photos': {
          localizations: { en: photos('%1$@ has %2$#@photos@'), de: photos('%1$@ hat %2$#@photos@') },
        },
        '%@ sent %lld photos': {
          localizations: { en: unit('%2$lld photos sent by %1$@'), de: unit('%1$@ hat %2$lld Fotos gesendet') },
        },
      }),
    ).toEqual([])
  })

  it('leaves alone a key that is not the argument list', () => {
    for (const extractionState of ['manual', 'extracted_with_value', 'migrated', 'stale']) {
      expect(messages(unit('%@ messages'), unit('%@ Nachrichten'), { extractionState })).toEqual([])
    }
    const legacy = assembleLegacyCatalogs([
      { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"%d items" = "%@ items";\n') },
      { path: 'App/de.lproj/L.strings', buffer: Buffer.from('"%d items" = "%@ Artikel";\n') },
    ])
    expect(analyze(legacy, defaultConfig()).issues).toEqual([])
  })

  it('blocks the change that breaks the English string, in ratchet mode, and names English', () => {
    withTempDir((dir) => {
      const strings = (other: string) =>
        json({
          '%lld messages': {
            localizations: {
              en: plural({ one: '%lld message', other }),
              de: plural({ one: '%lld Nachricht', other: '%lld Nachrichten' }),
            },
          },
        })
      branchRepo(
        dir,
        { 'App/L.xcstrings': strings('%lld messages') },
        { 'App/L.xcstrings': strings('%@ messages') },
      )
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues.map((i) => `${i.class} ${i.language}`)).toEqual(['formatSpecifier en'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })
})

describe('a key that is the source text', () => {
  const formatIssues = (strings: Record<string, unknown>) =>
    analyzeStrings(strings)
      .issues.filter((i) => i.class === 'formatSpecifier')
      .map((i) => `${i.key} ${i.language} ${i.message} | ${i.detail}`)

  it('catches a translation that adds an argument the text does not have', () => {
    // Regression: with no `en` block -- how Xcode writes a literal key -- no
    // translation of it was checked; with one, the same German was an error.
    expect(
      formatIssues({
        'Delete this photo?': { localizations: { de: unit('%@ löschen?') } },
        Cancel: { localizations: { de: unit('%lld Abbrechen') } },
        Save: { extractionState: 'extracted_with_value', localizations: { de: unit('%@ speichern') } },
      }),
    ).toEqual([
      'Delete this photo? de de: found %@ at position 1, which the source does not have | source: Delete this photo?',
      'Cancel de de: found %lld at position 1, which the source does not have | source: Cancel',
      'Save de de: found %@ at position 1, which the source does not have | source: Save',
    ])
  })

  it('checks each plural branch of its translation', () => {
    expect(
      formatIssues({
        'Delete the photos?': {
          localizations: { de: plural({ one: 'Das Foto löschen?', other: '%lld Fotos löschen?' }) },
        },
      }),
    ).toEqual([
      'Delete the photos? de de [plural.other]: found %lld at position 1, which the source does not have | source: Delete the photos?',
    ])
  })

  it('stays silent for correct translations, and for a percent sign in French prose', () => {
    expect(
      formatIssues({
        'Delete this photo?': { localizations: { de: unit('Foto löschen?') } },
        'Save on everything': {
          localizations: { fr: unit("Économisez 20 % aujourd'hui"), de: unit('Heute 20 % sparen') },
        },
      }),
    ).toEqual([])
  })

  it('stays silent for a key that is an identifier', () => {
    expect(
      formatIssues({
        photo_delete_confirm: { localizations: { de: unit('%@ löschen?') } },
        payment_count: { extractionState: 'manual', localizations: { de: unit('%lld Zahlungen') } },
      }),
    ).toEqual([])
  })

  it('leaves a legacy key with no source string to the orphan check', () => {
    const { issues } = analyze(
      assembleLegacyCatalogs([
        { path: 'App/en.lproj/L.strings', buffer: Buffer.from('"title" = "Title";\n') },
        {
          path: 'App/de.lproj/L.strings',
          buffer: Buffer.from('"title" = "Titel";\n"Delete this photo?" = "%@ löschen?";\n'),
        },
      ]),
      defaultConfig(),
    )
    expect(issues.map((i) => i.class)).toEqual(['orphanKey'])
  })

  it('counts a translation that was already wrong as old news in ratchet mode', () => {
    withTempDir((dir) => {
      const strings = (extra: Record<string, unknown>) =>
        json({ 'Delete this photo?': { localizations: { de: unit('%@ löschen?') } }, ...extra })
      branchRepo(
        dir,
        { 'App/L.xcstrings': strings({}) },
        { 'App/L.xcstrings': strings({ Done: { localizations: { de: unit('Fertig') } } }) },
      )
      const result = lint({
        cwd: dir,
        configPath: '.xcstrings-lint.yml',
        config: defaultConfig(),
        baseRef: 'main',
        mode: 'ratchet',
      })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => i.class)).toEqual(['formatSpecifier'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})
