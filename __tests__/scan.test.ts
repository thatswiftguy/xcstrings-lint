import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, parseConfig, type ResolvedConfig } from '../src/core/config.js'
import { gitRevisionFiles, type RevisionFiles } from '../src/core/revision.js'
import { scan, scanWorkingTree } from '../src/core/scan.js'
import { exitCodeFor, lint } from '../src/lint.js'
import {
  branchRepo,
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
 * Which files a run looks at.
 *
 * The working tree is found by walking the disk and the base branch by asking
 * git, so the rules that pick files have to be one predicate applied to both
 * lists -- or a file can be in scope on one side and not the other, and every
 * comparison built on top of that is wrong.
 */

const run = (dir: string, config: ResolvedConfig, options: Partial<Parameters<typeof lint>[0]> = {}) =>
  lint({ cwd: dir, configPath: '.xcstrings-lint.yml', config, ...options })

const app = catalog({ Hello: translated('en', 'de') })

describe('the working tree and the base branch select the same files', () => {
  const tree: Files = {
    'App/Localizable.xcstrings': app,
    'App/Tests/Inner.xcstrings': catalog({ Bye: translated('en', 'de') }),
    'AppTests/Fixtures/Broken.xcstrings': '{ not json',
    'Tests/Fixtures/Broken.xcstrings': '{ not json',
    'UITests/Pseudo.xcstrings': catalog({ Hello: translated('en', 'en-XA') }),
    'Sources/App.swift': 'let x = 1\n',
    'README.md': '# readme\n',
  }

  const both = ['App/Localizable.xcstrings', 'App/Tests/Inner.xcstrings']
  const appOnly = ['App/Localizable.xcstrings']
  const configs: Array<[label: string, yaml: string, expected: string[]]> = [
    ['bare directory names', 'ignore: { files: [Tests, UITests, AppTests] }', both],
    ['directories anywhere', 'ignore: { files: ["**/Tests", "**/Fixtures", UITests] }', appOnly],
    ['trailing slashes', 'ignore: { files: ["Tests/", "UITests/", "**/Fixtures/"] }', both],
    ['the README form', 'ignore: { files: ["**/Tests/**", "**/Fixtures/**", "UITests/**"] }', appOnly],
    ['negated paths', 'paths: ["**/*.xcstrings", "!**/Tests/**", "!**/Fixtures/**", "!UITests/**"]', appOnly],
    ['a glob for everything', 'paths: ["**/*"]\nignore: { files: [Tests, UITests, "**/Fixtures"] }', both],
  ]

  it.each(configs)('with %s', (_, yaml, expected) => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, tree)
      const config = parseConfig(yaml)
      const head = scanWorkingTree(dir, config)
      const base = scan(gitRevisionFiles('HEAD', dir), config)
      // A directory named in an ignore takes everything under it along, the way
      // a .gitignore entry does -- on both sides.
      expect(head.matched).toEqual(expected)
      expect(base.matched).toEqual(expected)
      expect(head.errors).toEqual([])
      expect(base.errors).toEqual([])
    })
  })

  it('never selects a file that is not a catalog, however broad the glob', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, tree)
      const config = parseConfig('paths: ["**/*", "!**/Tests/**"]\nignore:\n  files: [UITests, "**/Fixtures"]')
      const base = scan(gitRevisionFiles('HEAD', dir), config)
      expect(base.matched).toEqual(['App/Localizable.xcstrings'])
    })
  })

  it('reads only catalogs, so a broad glob costs no git process per source file', () => {
    const reads: string[] = []
    const source: RevisionFiles = {
      label: 'fake',
      list: () => ['App/a.swift', 'App/Localizable.xcstrings', 'README.md', 'Loose.strings'],
      read: (path) => {
        reads.push(path)
        return Buffer.from(app)
      },
    }
    const result = scan(source, parseConfig('paths: ["**/*"]'))
    expect(reads).toEqual(['App/Localizable.xcstrings'])
    // A .strings file outside an .lproj is in scope, just not checkable.
    expect(result.matched).toEqual(['App/Localizable.xcstrings', 'Loose.strings'])
  })
})

describe('an ignored directory stays ignored when there is a base', () => {
  it('does not fail every pull request on a broken fixture the config excludes', () => {
    const files = { 'App/Localizable.xcstrings': app, 'Tests/Fixtures/Broken.xcstrings': '{ not json' }
    for (const ignore of ['Tests', '**/Fixtures', 'Tests/']) {
      withTempDir((dir) => {
        branchRepo(dir, files, { 'notes.txt': 'docs only' })
        const config = parseConfig(`ignore:\n  files: ["${ignore}"]`)
        for (const mode of ['full', 'ratchet'] as const) {
          const result = run(dir, config, { mode, baseRef: 'main' })
          expect(result.parseErrors, `${ignore} in ${mode}`).toEqual([])
          expect(exitCodeFor(result), `${ignore} in ${mode}`).toBe(0)
        }
      })
    }
  })

  it('does not make an ignored pseudo-locale a target for every other catalog', () => {
    const files = {
      'App/Localizable.xcstrings': app,
      'UITests/Pseudo.xcstrings': catalog({ Hello: { localizations: { 'en-XA': unit('translated', 'X') } } }),
    }
    withTempDir((dir) => {
      branchRepo(dir, files, { 'notes.txt': 'docs only' })
      const config = parseConfig('ignore:\n  files: [UITests]')
      const result = run(dir, config, { mode: 'full', baseRef: 'main' })
      expect(result.report.result.languages).toEqual(['de'])
      expect(result.report.blocking).toEqual([])
      // Nothing in an ignored file is credited as fixed by this change either.
      expect(result.report.fixed).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('paths stay inside the repository', () => {
  /** A checkout in `repo/` with a private sibling checkout next to it. */
  const withNeighbour = (body: (repo: string) => void) =>
    withTempDir((root) => {
      const repo = join(root, 'repo')
      writeFiles(join(root, 'outside'), {
        'en.lproj/Localizable.strings': '"internal.codename" = "X";\n"shared" = "S";\n',
        'de.lproj/Localizable.strings': '"shared" = "S";\n',
      })
      writeFiles(repo, {
        'App/en.lproj/Localizable.strings': '"a" = "A";\n',
        'App/de.lproj/Localizable.strings': '"a" = "A";\n',
        linkdir: { link: '../outside' },
      })
      body(repo)
    })

  const refused = (repo: string, config: ResolvedConfig): unknown => {
    try {
      const result = run(repo, config)
      return JSON.stringify(result.report.issues)
    } catch (error) {
      return error
    }
  }

  it('refuses a glob that reaches out through a symlinked directory', () => {
    withNeighbour((repo) => {
      for (const glob of ['linkdir/de.lproj/Localizable.strings', 'linkdir/**/*.strings']) {
        const outcome = refused(repo, parseConfig(`paths: ["${glob}", "App/**/*.strings"]`))
        expect(outcome, glob).toBeInstanceOf(ConfigError)
        expect((outcome as ConfigError).message).toMatch(/outside the repository/)
      }
    })
  })

  it('refuses ".." spelled through brace expansion', () => {
    withNeighbour((repo) => {
      const outcome = refused(repo, parseConfig('paths: [".{.,}/outside/**/*.strings"]'))
      expect(outcome).toBeInstanceOf(ConfigError)
    })
  })

  it('refuses an absolute glob instead of passing with nothing read', () => {
    withNeighbour((repo) => {
      // Injected past the schema, which already rejects it, to check the walk.
      const config = { ...parseConfig(''), paths: [`${repo}/**/*.strings`] }
      expect(refused(repo, config)).toBeInstanceOf(ConfigError)
    })
  })

  it('still follows a glob through a symlinked directory inside the repository', () => {
    withNeighbour((repo) => {
      writeFiles(repo, { Alias: { link: 'App' } })
      const { report } = run(repo, parseConfig('paths: ["Alias/**/*.strings"]'))
      expect(report.result.catalogs.map((c) => c.path)).toEqual(['Alias/Localizable.strings'])
    })
  })

  it('does not walk into a symlinked directory with the default globs', () => {
    withNeighbour((repo) => {
      const { report } = run(repo, parseConfig(''))
      expect(report.result.catalogs.map((c) => c.path)).toEqual(['App/Localizable.strings'])
      expect(JSON.stringify(report.issues)).not.toContain('internal.codename')
    })
  })
})

describe('a catalog that cannot be read', () => {
  const gap = catalog({
    Hello: translated('en', 'de'),
    Bye: { localizations: { en: unit('translated', 'Bye') } },
  })

  it.skipIf(process.getuid?.() === 0)('is an error naming the file, not a pass', () => {
    withTempDir((dir) => {
      writeFiles(dir, { 'App/Localizable.xcstrings': gap })
      const file = join(dir, 'App/Localizable.xcstrings')
      chmodSync(file, 0o000)
      try {
        const result = run(dir, parseConfig(''))
        expect(result.parseErrors.map((e) => e.file)).toEqual(['App/Localizable.xcstrings'])
        expect(result.parseErrors[0]!.message).toMatch(/could not read this file: EACCES/)
        expect(exitCodeFor(result)).toBe(2)
      } finally {
        chmodSync(file, 0o644)
      }
    })
  })

  it('is recorded per file rather than thrown out of the scan', () => {
    const source: RevisionFiles = {
      label: 'fake',
      list: () => ['A.xcstrings', 'B.xcstrings'],
      read: (path) => {
        if (path === 'A.xcstrings') throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return Buffer.from(app)
      },
    }
    const result = scan(source, parseConfig(''))
    expect(result.errors.map((e) => [e.file, e.message])).toEqual([
      ['A.xcstrings', 'could not read this file: ENOENT'],
    ])
    expect(result.catalogs.map((c) => c.path)).toEqual(['B.xcstrings'])
  })

  it('on the base side is fatal, not a reason to call every issue new', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/Localizable.xcstrings': gap }, {
        'App/Localizable.xcstrings': catalog({ ...JSON.parse(gap).strings, New: translated('en', 'de') }),
      })
      // Take the base's copy of the catalog out of the object store, as a
      // blobless clone that cannot reach its promisor remote would.
      const blob = git(dir, 'rev-parse', 'main:App/Localizable.xcstrings')
      rmSync(join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)))

      const result = run(dir, parseConfig(''), { mode: 'ratchet', baseRef: 'main' })
      expect(result.parseErrors).toHaveLength(1)
      expect(result.parseErrors[0]!.file).toBe('App/Localizable.xcstrings')
      expect(result.parseErrors[0]!.message).toMatch(/could not read this file at [0-9a-f]{40}/)
      expect(exitCodeFor(result)).toBe(2)
    })
  })

  it('reads the base relative to the directory being checked', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'ios/App/Localizable.xcstrings': gap }, { 'README.md': 'docs only' })
      const result = lint({
        cwd: join(dir, 'ios'),
        configPath: '.xcstrings-lint.yml',
        mode: 'ratchet',
        baseRef: 'main',
      })
      expect(result.parseErrors).toEqual([])
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.catalog, i.key])).toEqual([
        ['App/Localizable.xcstrings', 'Bye'],
      ])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('ignoring one language of a legacy table', () => {
  const tables: Files = {
    'App/en.lproj/Localizable.strings': '"greeting" = "Hello";\n"bye" = "Bye";\n',
    'App/de.lproj/Localizable.strings': '"greeting" = "Hallo";\n"bye" = "Tschüss";\n',
    'App/en.lproj/InfoPlist.strings': '"CFBundleDisplayName" = "App";\n',
    'App/de.lproj/InfoPlist.strings': '"CFBundleDisplayName" = "App DE";\n',
  }
  const shape = (catalogs: { path: string; languages: string[]; excludedLanguages?: string[] }[]) =>
    catalogs.map(({ path, languages, excludedLanguages }) => ({ path, languages, excludedLanguages }))

  it('records the language as excluded from that table, not as absent from it', () => {
    withTempDir((dir) => {
      writeFiles(dir, tables)
      const result = scanWorkingTree(dir, parseConfig('ignore: { files: [App/de.lproj/Localizable.strings] }'))
      expect(shape(result.catalogs)).toEqual([
        { path: 'App/InfoPlist.strings', languages: ['de', 'en'], excludedLanguages: undefined },
        { path: 'App/Localizable.strings', languages: ['en'], excludedLanguages: ['de'] },
      ])
    })
  })

  it('records the same on the base side', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, tables)
      const config = parseConfig('ignore: { files: ["**/de.lproj/Localizable.strings"] }')
      expect(shape(scan(gitRevisionFiles('HEAD', dir), config).catalogs)).toEqual(
        shape(scanWorkingTree(dir, config).catalogs),
      )
    })
  })

  it('leaves a String Catalog in the same language alone', () => {
    withTempDir((dir) => {
      writeFiles(dir, { ...tables, 'App/Other.xcstrings': app })
      const result = scanWorkingTree(dir, parseConfig('ignore: { files: ["**/de.lproj/**"] }'))
      expect(shape(result.catalogs)).toEqual([
        { path: 'App/InfoPlist.strings', languages: ['en'], excludedLanguages: ['de'] },
        { path: 'App/Localizable.strings', languages: ['en'], excludedLanguages: ['de'] },
        { path: 'App/Other.xcstrings', languages: ['de', 'en'], excludedLanguages: undefined },
      ])
    })
  })

  it('drops a table whose source language file is ignored, rather than report the source missing', () => {
    withTempDir((dir) => {
      writeFiles(dir, tables)
      const config = parseConfig('ignore: { files: [App/en.lproj/Localizable.strings] }')
      const result = run(dir, config)
      expect(result.report.result.catalogs.map((c) => c.path)).toEqual(['App/InfoPlist.strings'])
      expect(result.report.issues.filter((i) => i.language === 'en')).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('never reads an ignored file, so ignoring a broken one clears the error', () => {
    withTempDir((dir) => {
      writeFiles(dir, { ...tables, 'App/de.lproj/Localizable.strings': '"greeting" = ' })
      const result = run(dir, parseConfig('ignore: { files: [App/de.lproj/Localizable.strings] }'))
      expect(result.parseErrors).toEqual([])
    })
  })

  it('emits no table at all when every file of it is ignored', () => {
    withTempDir((dir) => {
      writeFiles(dir, tables)
      const result = scanWorkingTree(dir, parseConfig('ignore: { files: ["**/Localizable.strings"] }'))
      expect(result.catalogs.map((c) => c.path)).toEqual(['App/InfoPlist.strings'])
    })
  })

  it('passes, with de coverage counting only InfoPlist', () => {
    // Regression: de stayed a target of the table through InfoPlist, so each
    // Localizable key was reported as having no de translation.
    withTempDir((dir) => {
      writeFiles(dir, tables)
      const result = run(dir, parseConfig('ignore: { files: [App/de.lproj/Localizable.strings] }'))
      expect(result.report.issues).toEqual([])
      expect(result.report.result.coverage.de).toMatchObject({ translatable: 1, translated: 1 })
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('leaves a language out of the table even when required names it', () => {
    withTempDir((dir) => {
      writeFiles(dir, tables)
      const result = run(
        dir,
        parseConfig('required: [de]\nignore: { files: [App/de.lproj/Localizable.strings] }'),
      )
      expect(result.report.issues).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('ignore.files and the made-up path of a legacy table', () => {
  const plural = (one: string, other: string) =>
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n' +
    '<key>%d files</key><dict>\n' +
    '<key>NSStringLocalizedFormatKey</key><string>%#@n@</string>\n' +
    '<key>n</key><dict>\n' +
    '<key>NSStringFormatSpecTypeKey</key><string>NSStringPluralRuleType</string>\n' +
    '<key>NSStringFormatValueTypeKey</key><string>d</string>\n' +
    `<key>one</key><string>${one}</string>\n` +
    `<key>other</key><string>${other}</string>\n` +
    '</dict></dict>\n</dict></plist>\n'
  const emptyGerman = (table: string): Files => ({
    [`App/en.lproj/${table}.stringsdict`]: plural('%d file', '%d files'),
    [`App/de.lproj/${table}.stringsdict`]: plural('', ''),
  })
  const strings: Files = {
    'App/en.lproj/Localizable.strings': '"hello" = "Hello";\n',
    'App/de.lproj/Localizable.strings': '"hello" = "Hallo";\n',
  }
  const problems = (result: ReturnType<typeof run>) =>
    result.report.issues.map((i) => `${i.class} ${i.key} ${i.language ?? ''}`)

  it('keeps the .stringsdict half of a table whose .strings files are ignored', () => {
    // Regression: the table's path is `App/Localizable.strings` whatever its
    // files are, so ignoring the .strings files dropped the plurals too.
    withTempDir((dir) => {
      writeFiles(dir, { ...strings, ...emptyGerman('Localizable') })
      const result = run(dir, parseConfig('ignore: { files: ["**/Localizable.strings"] }'))
      expect(result.report.result.catalogs.map((c) => c.path)).toEqual(['App/Localizable.strings'])
      expect(problems(result)).toEqual(['empty %d files de'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('keeps a table of .stringsdict files alone that a .strings glob names', () => {
    withTempDir((dir) => {
      writeFiles(dir, emptyGerman('Plurals'))
      const result = run(dir, parseConfig('ignore: { files: ["**/*.strings"] }'))
      expect(problems(result)).toEqual(['empty %d files de'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('keeps a root-level table that no real file of which is ignored', () => {
    withTempDir((dir) => {
      writeFiles(dir, {
        'en.lproj/Localizable.strings': '"hello" = "Hello";\n"bye" = "Bye";\n',
        'de.lproj/Localizable.strings': '"hello" = "Hallo";\n',
      })
      const result = run(dir, parseConfig('ignore: { files: ["*.strings"] }'))
      expect(problems(result)).toEqual(['missing bye de'])
    })
  })

  it('still drops a table every file of which is ignored', () => {
    withTempDir((dir) => {
      writeFiles(dir, { ...strings, ...emptyGerman('Localizable'), 'App/Other.xcstrings': app })
      const result = run(dir, parseConfig('ignore: { files: ["**/*.lproj/**"] }'))
      expect(result.report.result.catalogs.map((c) => c.path)).toEqual(['App/Other.xcstrings'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })
})

describe('a "./" in front of a glob', () => {
  const gap = catalog({
    Hello: translated('en', 'de'),
    Bye: { localizations: { en: unit('translated', 'Bye') } },
  })
  const files = { 'App/Localizable.xcstrings': gap, 'Packages/Core/Core.xcstrings': app }

  it('still finds the catalog, under its plain path', () => {
    withTempDir((dir) => {
      writeFiles(dir, files)
      const { report } = run(dir, parseConfig('paths: ["./App/**/*.xcstrings"]'))
      expect(report.filesScanned).toBe(1)
      expect(report.blocking.map((i) => [i.catalog, i.key, i.language])).toEqual([
        ['App/Localizable.xcstrings', 'Bye', 'de'],
      ])
    })
  })

  it('does not silently drop those catalogs next to a plain glob', () => {
    withTempDir((dir) => {
      writeFiles(dir, files)
      const result = run(dir, parseConfig('paths: ["./App/**/*.xcstrings", "Packages/**/*.xcstrings"]'))
      expect(result.report.filesScanned).toBe(2)
      expect(result.report.blocking.map((i) => i.key)).toEqual(['Bye'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('reads a file matched with and without the prefix once', () => {
    withTempDir((dir) => {
      writeFiles(dir, files)
      const { report } = run(dir, parseConfig('paths: ["./App/**/*.xcstrings", "App/**/*.xcstrings"]'))
      expect(report.filesScanned).toBe(1)
      expect(report.result.catalogs.map((c) => c.path)).toEqual(['App/Localizable.xcstrings'])
    })
  })

  it('compares against the base under the same path, so an old gap stays old', () => {
    withTempDir((dir) => {
      branchRepo(dir, files, { 'notes.txt': 'docs only' })
      const result = run(dir, parseConfig('paths: ["./App/**/*.xcstrings"]'), {
        mode: 'ratchet',
        baseRef: 'main',
      })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => i.key)).toEqual(['Bye'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('applies to ignore.files too', () => {
    withTempDir((dir) => {
      writeFiles(dir, { ...files, 'App/Tests/T.xcstrings': '{ not json' })
      const result = run(dir, parseConfig('ignore:\n  files: ["./App/Tests"]'))
      expect(result.parseErrors).toEqual([])
    })
  })
})
