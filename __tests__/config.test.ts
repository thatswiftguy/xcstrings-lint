import { describe, expect, it } from 'vitest'
import {
  ConfigError,
  createIgnoreMatchers,
  createPathMatcher,
  defaultConfig,
  loadConfig,
  parseConfig,
} from '../src/core/config.js'

describe('defaults', () => {
  const config = defaultConfig()

  it('matches every catalog format out of the box', () => {
    expect(config.paths).toEqual(['**/*.xcstrings', '**/*.strings', '**/*.stringsdict'])
  })

  it('fails on missing, empty, new, duplicate keys and format specifiers', () => {
    expect(config.severity).toEqual({
      missing: 'error',
      empty: 'error',
      new: 'error',
      needsReview: 'warn',
      stale: 'warn',
      formatSpecifier: 'error',
      pluralCoverage: 'warn',
      duplicateKey: 'error',
      duplicateValue: 'warn',
      orphanKey: 'warn',
      // Off by default: proper nouns are legitimately identical everywhere.
      identicalToSource: 'off',
    })
  })

  it('gates on every language it finds and overrides no source language', () => {
    expect(config.required).toBeUndefined()
    expect(config.sourceLanguage).toBeUndefined()
  })

  it('always skips vendored and derived directories', () => {
    const matches = createPathMatcher(config)
    expect(matches('App/Localizable.xcstrings')).toBe(true)
    expect(matches('Pods/Lib/Localizable.xcstrings')).toBe(false)
    expect(matches('node_modules/x/a.strings')).toBe(false)
    expect(matches('.build/checkouts/a/b.xcstrings')).toBe(false)
    expect(matches('DerivedData/x.xcstrings')).toBe(false)
    expect(matches('App/README.md')).toBe(false)
  })

  it('always skips vendored frameworks, whose tables are compiled build products', () => {
    const matches = createPathMatcher(config)
    expect(
      matches('Frameworks/Acme.xcframework/ios-arm64/Acme.framework/de.lproj/Localizable.strings'),
    ).toBe(false)
    expect(matches('Vendor/Foo.framework/Resources/fr.lproj/Localizable.strings')).toBe(false)
    expect(matches('Vendor/Foo.framework/Versions/A/Resources/fr.lproj/L.stringsdict')).toBe(false)
  })

  it('still reads source tables in bundles and packages', () => {
    // Settings.bundle is translated by hand; skipping every .bundle would hide
    // its gaps for good, since nothing can take an entry off the list again.
    const matches = createPathMatcher(config)
    expect(matches('App/Settings.bundle/de.lproj/Root.strings')).toBe(true)
    expect(matches('Pkg/Sources/Pkg/Resources/de.lproj/Localizable.strings')).toBe(true)
  })
})

describe('parsing', () => {
  it('treats an empty file as defaults', () => {
    expect(parseConfig('').severity).toEqual(defaultConfig().severity)
    expect(parseConfig('# just a comment\n').paths).toEqual(defaultConfig().paths)
  })

  it('reads a full config', () => {
    const config = parseConfig(`
paths:
  - 'Sources/**/*.xcstrings'
sourceLanguage: en
required: [de, fr, ja]
failOn: [missing, empty]
warnOn: [needsReview, stale]
ignore:
  keys: ['app_name', 'OK']
  patterns: ['debug_*']
  files: ['**/Tests/**']
formatSpecifiers: error
pluralCoverage: warn
`)
    expect(config.paths).toEqual(['Sources/**/*.xcstrings'])
    expect(config.sourceLanguage).toBe('en')
    expect(config.required).toEqual(['de', 'fr', 'ja'])
    expect(config.ignoreKeys).toEqual(['app_name', 'OK'])
    expect(config.ignoreFiles).toContain('**/Tests/**')
  })

  it('lets an explicit failOn replace the default rather than extend it', () => {
    const config = parseConfig('failOn: [missing]')
    expect(config.severity.missing).toBe('error')
    expect(config.severity.empty).toBe('off')
    expect(config.severity.new).toBe('off')
    // warnOn was not touched, so its default still applies.
    expect(config.severity.needsReview).toBe('warn')
  })

  it('lets warnOn alone downgrade a class the default failOn has', () => {
    // Regression: `warnOn: [missing]` left missing at error, with no config
    // error either, so a missing translation still blocked the merge.
    const config = parseConfig('warnOn: [missing]')
    expect(config.severity.missing).toBe('warn')
    expect(config.severity.empty).toBe('error')
    expect(config.severity.new).toBe('error')
    // An explicit list still replaces the default warnOn.
    expect(config.severity.needsReview).toBe('off')
    expect(config.severity.stale).toBe('off')

    expect(parseConfig('warnOn: [new, needsReview, stale]').severity).toMatchObject({
      missing: 'error',
      empty: 'error',
      new: 'warn',
      needsReview: 'warn',
      stale: 'warn',
    })
  })

  it('lets failOn alone escalate a class the default warnOn has', () => {
    expect(parseConfig('failOn: [needsReview]').severity).toMatchObject({
      needsReview: 'error',
      stale: 'warn',
    })
  })

  it('lets every class be turned off entirely', () => {
    const config = parseConfig(
      [
        'failOn: []',
        'warnOn: []',
        'pluralCoverage: off',
        'formatSpecifiers: off',
        'duplicateKeys: off',
        'duplicateValues: off',
        'orphanKeys: off',
        'identicalToSource: off',
      ].join('\n'),
    )
    expect(Object.values(config.severity).every((s) => s === 'off')).toBe(true)
  })

  it('reads a severity for each of the newer checks', () => {
    const config = parseConfig(
      ['duplicateKeys: warn', 'duplicateValues: error', 'orphanKeys: off', 'identicalToSource: error'].join(
        '\n',
      ),
    )
    expect(config.severity.duplicateKey).toBe('warn')
    expect(config.severity.duplicateValue).toBe('error')
    expect(config.severity.orphanKey).toBe('off')
    expect(config.severity.identicalToSource).toBe('error')
  })
})

describe('invalid configuration', () => {
  const message = (text: string): string => {
    try {
      parseConfig(text)
      throw new Error('expected a ConfigError')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      return (error as ConfigError).message
    }
  }

  it('rejects an unknown severity with the allowed values', () => {
    expect(message('pluralCoverage: loud')).toContain(
      "pluralCoverage: Invalid enum value. Expected 'error' | 'warn' | 'off', received 'loud'",
    )
  })

  it('rejects a misspelled top-level key', () => {
    expect(message('sourcelanguage: en')).toContain("Unrecognized key(s) in object: 'sourcelanguage'")
  })

  it('rejects a misspelled nested key', () => {
    expect(message('ignore:\n  keyz: [a]')).toContain("ignore: Unrecognized key(s) in object: 'keyz'")
  })

  it('points structural checks at their own option', () => {
    expect(message('failOn: [formatSpecifiers]')).toContain(
      '"formatSpecifiers" is configured with the top-level "formatSpecifiers:" option, not in failOn',
    )
  })

  it('rejects a class listed as both failing and warning', () => {
    expect(message('failOn: [missing]\nwarnOn: [missing]')).toContain(
      '"missing" listed in both failOn and warnOn',
    )
  })

  it('rejects an empty paths list', () => {
    expect(message('paths: []')).toContain('must list at least one glob')
    // Once: an empty list is not also "only negated globs".
    expect(message('paths: []')).not.toContain('negated')
  })

  it('reports a YAML syntax error with a line, once', () => {
    const text = message('required: [de\n')
    expect(text).toContain('invalid YAML (line 2)')
    expect(text).not.toMatch(/at line \d+, column \d+/)
  })

  it('rejects a top-level list', () => {
    expect(message('- a\n- b')).toContain('expected the file to contain a mapping of options')
  })

  it('never leaks a stack trace', () => {
    for (const bad of ['pluralCoverage: loud', 'paths: 3', '- a']) {
      expect(message(bad)).not.toContain('    at ')
    }
  })
})

describe('loading from disk', () => {
  it('falls back to defaults when the default path is absent', () => {
    const config = loadConfig('does-not-exist.yml')
    expect(config.source).toBeUndefined()
    expect(config.paths).toEqual(defaultConfig().paths)
  })

  it('fails when a user-named path is absent', () => {
    expect(() => loadConfig('nope.yml', true)).toThrowError(/config file not found: nope\.yml/)
  })
})

describe('ignore matching', () => {
  const config = parseConfig(`
ignore:
  keys: ['app_name', 'OK']
  patterns: ['debug_*', 'internal.**']
  files: ['**/Tests/**']
`)
  const { ignoresKey, ignoresFile } = createIgnoreMatchers(config)

  it('matches exact keys', () => {
    expect(ignoresKey('app_name')).toBe(true)
    expect(ignoresKey('OK')).toBe(true)
    expect(ignoresKey('ok')).toBe(false)
  })

  it('matches glob patterns', () => {
    expect(ignoresKey('debug_panel_title')).toBe(true)
    expect(ignoresKey('internal.tools.reset')).toBe(true)
    expect(ignoresKey('payment_title')).toBe(false)
  })

  it('matches file globs', () => {
    expect(ignoresFile('App/Tests/Localizable.xcstrings')).toBe(true)
    expect(ignoresFile('App/Sources/Localizable.xcstrings')).toBe(false)
  })

  it('lets * in a key pattern match across a slash, because a key is not a path', () => {
    // Regression: `debug_*` skipped debug_flags and kept reporting
    // debug_menu/title, because picomatch stopped `*` at the `/`.
    const keys = createIgnoreMatchers(
      parseConfig("ignore:\n  patterns: ['debug_*', '*.debug', 'internal.**']"),
    )
    expect(keys.ignoresKey('debug_flags')).toBe(true)
    expect(keys.ignoresKey('debug_menu/title')).toBe(true)
    expect(keys.ignoresKey('debug_url/staging')).toBe(true)
    expect(keys.ignoresKey('feature/x.debug')).toBe(true)
    expect(keys.ignoresKey('internal.tools.reset')).toBe(true)
    // Still anchored at both ends.
    expect(keys.ignoresKey('xdebug_y')).toBe(false)
    expect(keys.ignoresKey('payment/debug_x')).toBe(false)
  })

  it('lets * in a key pattern match across a line break, because keys are often the text', () => {
    // Regression: bash mode compiles `*` to a `.`-based regex, and `.` stops
    // at a line terminator, so `Welcome*` no longer covered the key
    // "Welcome!\nTap to start" and the ignored key blocked again.
    const keys = createIgnoreMatchers(
      parseConfig("ignore:\n  patterns: ['Welcome*', '*start', 'Line*', 'a*b', 'x**']"),
    )
    expect(keys.ignoresKey('Welcome!\nTap to start')).toBe(true)
    expect(keys.ignoresKey('Line1\r\nLine2')).toBe(true)
    expect(keys.ignoresKey('Line1 Line2')).toBe(true)
    expect(keys.ignoresKey('a\nb')).toBe(true)
    expect(keys.ignoresKey('x/y\nz')).toBe(true)
    // Still anchored at both ends: a line break is not a key boundary.
    expect(keys.ignoresKey('Say Welcome!\nTap')).toBe(false)
    expect(keys.ignoresKey('a\nb\nc')).toBe(false)
    expect(createIgnoreMatchers(parseConfig("ignore:\n  patterns: ['abc']")).ignoresKey('abc\n')).toBe(
      false,
    )
  })

  it('keeps path semantics for file patterns', () => {
    const files = createIgnoreMatchers(parseConfig("ignore:\n  files: ['*.xcstrings']"))
    expect(files.ignoresFile('Root.xcstrings')).toBe(true)
    expect(files.ignoresFile('App/Root.xcstrings')).toBe(false)
  })
})

describe('path selection', () => {
  const matcher = (yaml: string) => createPathMatcher(parseConfig(yaml))

  it('treats an ignored directory name as everything under it, like .gitignore', () => {
    // fast-glob prunes these directories while walking the working tree; the
    // base branch is listed by git, so the matcher has to do the same itself.
    const matches = matcher('ignore:\n  files: [Tests, "**/Fixtures", UITests/]')
    expect(matches('Tests/Fixtures/Broken.xcstrings')).toBe(false)
    expect(matches('AppTests/Fixtures/Broken.xcstrings')).toBe(false)
    expect(matches('UITests/Pseudo.xcstrings')).toBe(false)
    // A bare name only matches at the root, and only a whole segment.
    expect(matches('App/Tests/Inner.xcstrings')).toBe(true)
    expect(matches('UITestsSupport/Other.xcstrings')).toBe(true)
    expect(matches('App/Localizable.xcstrings')).toBe(true)

    const anywhere = matcher('ignore:\n  files: ["**/Tests"]')
    expect(anywhere('App/Tests/Inner.xcstrings')).toBe(false)
    expect(anywhere('Tests/Inner.xcstrings')).toBe(false)
  })

  it('agrees with the analyzer about which files are ignored', () => {
    const { ignoresFile } = createIgnoreMatchers(parseConfig('ignore:\n  files: [Tests]'))
    expect(ignoresFile('Tests/Fixtures/Broken.xcstrings')).toBe(true)
    expect(ignoresFile('App/Localizable.xcstrings')).toBe(false)
  })

  it('applies a negated paths entry as an exclusion, not as a match for everything else', () => {
    const matches = matcher('paths: ["**/*.xcstrings", "!**/Tests/**"]')
    expect(matches('App/Localizable.xcstrings')).toBe(true)
    expect(matches('Tests/Fixtures/Broken.xcstrings')).toBe(false)
    expect(matches('App/Tests/Inner.xcstrings')).toBe(false)
    expect(matches('Sources/App.swift')).toBe(false)
    expect(matches('README.md')).toBe(false)
  })

  it('ignores a leading "./" on a glob', () => {
    expect(matcher('paths: ["./App/**/*.xcstrings"]')('App/Localizable.xcstrings')).toBe(true)
    expect(matcher('ignore:\n  files: ["./App/Tests/**"]')('App/Tests/T.xcstrings')).toBe(false)
  })

  it('rejects a paths list that only takes files away', () => {
    expect(() => parseConfig('paths: ["!**/Tests/**"]')).toThrowError(
      /paths: must list at least one glob that is not negated/,
    )
  })

  it('rejects globs that leave the repository', () => {
    const cases: Array<[string, RegExp]> = [
      ['paths: ["../victim/**/*.strings"]', /paths\.0: must stay inside the repository/],
      ['paths: ["App/../../victim/*.strings"]', /paths\.0: must stay inside the repository/],
      ['paths: ["**/*.xcstrings", "!../x/**"]', /paths\.1: must stay inside the repository/],
      ['paths: ["/home/runner/work/app/**/*.xcstrings"]', /paths\.0: must be relative to the repository root/],
      ['paths: ["C:\\\\work\\\\**\\\\*.xcstrings"]', /paths\.0: must be relative to the repository root/],
      ['ignore:\n  files: ["../**"]', /ignore\.files\.0: must stay inside the repository/],
      ['ignore:\n  files: ["/tmp/**"]', /ignore\.files\.0: must be relative/],
    ]
    for (const [yaml, expected] of cases) {
      expect(() => parseConfig(yaml), yaml).toThrowError(ConfigError)
      expect(() => parseConfig(yaml), yaml).toThrowError(expected)
    }
    // A name that merely contains two dots is fine.
    expect(parseConfig('paths: ["App/v1..2/*.xcstrings"]').paths).toEqual(['App/v1..2/*.xcstrings'])
  })

  it('rejects a negated ignore, which would un-ignore everything else', () => {
    expect(() => parseConfig('ignore:\n  files: ["!App/**"]')).toThrowError(
      /ignore\.files\.0: cannot be negated/,
    )
  })
})
