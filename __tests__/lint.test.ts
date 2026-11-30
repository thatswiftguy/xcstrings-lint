import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { ConfigError, parseConfig } from '../src/core/config.js'
import { CatalogParseError } from '../src/core/types.js'
import { BaseCatalogParseError, BaseRefError, exitCodeFor, lint } from '../src/lint.js'
import { renderComment } from '../src/report/comment.js'
import { renderSummary } from '../src/report/summary.js'
import {
  branchRepo,
  commit,
  git as gitIn,
  initRepo,
  withTempDir,
  writeFiles,
  type Files,
} from './git-fixture.js'
import { fixturePath } from './helpers.js'

/**
 * `lint()` is the whole check. `main.ts` only renders its result and maps the
 * exit code, so this is where the behaviour that decides pass or fail is
 * pinned down.
 */

const CLEAN = fixturePath('project-clean')
const BROKEN = fixturePath('project-broken')

/** A throwaway project directory, cleaned up after the test. */
function project(files: Record<string, string>, body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content)
    }
    body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const catalog = (strings: Record<string, unknown>): string =>
  JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' })

const unit = (state: string, value: string) => ({ stringUnit: { state, value } })

const run = (cwd: string, options: Partial<Parameters<typeof lint>[0]> = {}) =>
  lint({ cwd, configPath: '.xcstrings-lint.yml', ...options })

describe('exit codes', () => {
  it('0 when a project is clean', () => {
    const result = run(CLEAN)
    expect(result.report.passed).toBe(true)
    expect(exitCodeFor(result)).toBe(0)
  })

  it('1 when there are blocking issues', () => {
    const result = run(BROKEN)
    expect(result.report.passed).toBe(false)
    expect(exitCodeFor(result)).toBe(1)
  })

  it('2 when a catalog cannot be parsed, rather than 1', () => {
    project({ 'App/L.xcstrings': '{ not json' }, (dir) => {
      const result = run(dir)
      expect(result.parseErrors).toHaveLength(1)
      expect(result.parseErrors[0]!.message).toMatch(/invalid JSON/)
      // An unreadable file must never be reported as fully covered.
      expect(exitCodeFor(result)).toBe(2)
    })
  })

  it('reports a parse error per file instead of stopping at the first', () => {
    project(
      {
        'App/A.xcstrings': '{ not json',
        'App/B.xcstrings': '{ also not json',
        'App/C.xcstrings': catalog({ k: { localizations: { en: unit('translated', 'K') } } }),
      },
      (dir) => {
        const result = run(dir)
        expect(result.parseErrors.map((e) => e.file).sort()).toEqual([
          'App/A.xcstrings',
          'App/B.xcstrings',
        ])
      },
    )
  })
})

describe('a matched file the scan does not check', () => {
  it('is a warning about the scan, not a line in the log', () => {
    // Regression: the scan said it only through onNotice, which the action
    // writes to the log, so English.lproj beside en.lproj went unchecked with
    // nothing on the pull request to say so.
    project(
      {
        'App/English.lproj/L.strings': '"hello" = "Hello";\n',
        'App/en.lproj/L.strings': '"hello" = "Hello";\n',
        'App/de.lproj/L.strings': '"hello" = "Hallo";\n',
      },
      (dir) => {
        const warnings: [string, string][] = []
        const notices: string[] = []
        const result = run(dir, {
          onWarning: (message, topic) => warnings.push([message, topic]),
          onNotice: (message) => notices.push(message),
        })
        expect(result.parseErrors).toEqual([])
        expect(warnings).toEqual([
          [
            'App/English.lproj/L.strings is not checked: App/en.lproj/L.strings is the same table ' +
              'in the same language (en), and an app reads only one of them',
            'scan',
          ],
        ])
        expect(notices.join('\n')).not.toContain('is not checked')
      },
    )
  })
})

describe('the whole repository is the scope', () => {
  it('checks every catalog it finds, not a diff', () => {
    const result = run(BROKEN)
    expect(result.report.result.catalogs.map((c) => c.path).sort()).toEqual([
      'App/Counts.xcstrings',
      'App/Hygiene.xcstrings',
      'App/Localizable.xcstrings',
      'App/Payments.xcstrings',
    ])
    expect(result.report.filesScanned).toBe(4)
  })

  it('finds every class of problem in one pass', () => {
    const classes = new Set(run(BROKEN).report.issues.map((issue) => issue.class))
    expect([...classes].sort()).toEqual([
      'duplicateKey',
      'duplicateValue',
      'empty',
      'formatSpecifier',
      'missing',
      'needsReview',
      'new',
      'orphanKey',
      'pluralCoverage',
      'stale',
    ])
  })

  it('refuses to report a pass when the globs matched nothing', () => {
    project({ 'README.md': 'no catalogs here' }, (dir) => {
      let thrown: unknown
      try {
        run(dir)
      } catch (error) {
        thrown = error
      }
      // Silently passing is the worst possible outcome: the check looks green
      // and is doing nothing at all.
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).message).toMatch(/no catalog files matched/)
      expect((thrown as ConfigError).message).toContain('**/*.xcstrings')
    })
  })
})

describe('a scan that matched files but has nothing to check', () => {
  const thrownBy = (body: () => unknown): unknown => {
    try {
      body()
    } catch (error) {
      return error
    }
    return undefined
  }

  it('is a configuration error when no matched file is in an .lproj folder', () => {
    // Regression: these were skipped one by one, and the run passed with
    // "every language is fully translated across 2 files" -- even with the
    // German file broken.
    for (const german of ['"greeting" = "Hallo";\n', '"greeting" = "Hallo"\n"bye" = ;']) {
      project(
        {
          'Localization/en.strings': '"greeting" = "Hello";\n"bye" = "Bye";\n',
          'Localization/de.strings': german,
        },
        (dir) => {
          const thrown = thrownBy(() => run(dir))
          expect(thrown).toBeInstanceOf(ConfigError)
          expect((thrown as ConfigError).message).toMatch(/none is a catalog/)
          expect((thrown as ConfigError).message).toMatch(/<language>\.lproj/)
          expect((thrown as ConfigError).message).toContain('Localization/de.strings')
        },
      )
    }
  })

  it('is a configuration error when every table was left out by an ignore', () => {
    project(
      {
        '.xcstrings-lint.yml': 'ignore:\n  files: [App/en.lproj/L.strings]\n',
        'App/en.lproj/L.strings': '"a" = "A";\n',
        'App/de.lproj/L.strings': '"b" = "B";\n',
      },
      (dir) => {
        const thrown = thrownBy(() => run(dir))
        expect(thrown).toBeInstanceOf(ConfigError)
        expect((thrown as ConfigError).message).toMatch(/ignore\.files/)
      },
    )
  })

  it('checks the real catalogs and says which stray files it skipped', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
        }),
        'Scripts/template.strings': '"x" = "y";\n',
      },
      (dir) => {
        const notices: string[] = []
        const result = run(dir, { onNotice: (message) => notices.push(message) })
        expect(exitCodeFor(result)).toBe(0)
        // Only what was read counts as checked.
        expect(result.report.filesScanned).toBe(1)
        expect(notices.join('\n')).toContain('Scripts/template.strings')
      },
    )
  })

  it('still reports a catalog that cannot be parsed as a parse error', () => {
    project({ 'App/L.xcstrings': '{ not json' }, (dir) => {
      const result = run(dir)
      expect(exitCodeFor(result)).toBe(2)
    })
  })

  it('does not hold the base to it: a change may add the first catalog', () => {
    withTempDir((dir) => {
      const first = catalog({
        done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
        gap: { localizations: { en: unit('translated', 'G') } },
      })
      branchRepo(dir, { 'README.md': 'nothing yet' }, { 'App/L.xcstrings': first })
      const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.newIssues.map((i) => i.key)).toEqual(['gap'])
    })
  })

  it('rejects an empty required list', () => {
    project(
      {
        '.xcstrings-lint.yml': 'required: []\n',
        'App/L.xcstrings': catalog({ a: { localizations: { en: unit('translated', 'A') } } }),
      },
      (dir) => {
        const thrown = thrownBy(() => run(dir, { configExplicit: true }))
        expect(thrown).toBeInstanceOf(ConfigError)
        expect((thrown as ConfigError).message).toMatch(/required: must list at least one language/)
      },
    )
  })
})

describe('configuration errors surface as ConfigError', () => {
  it('when a named config file is missing', () => {
    expect(() => run(CLEAN, { configPath: 'nope.yml', configExplicit: true })).toThrowError(
      ConfigError,
    )
  })

  it('when the config file is invalid', () => {
    project({ '.xcstrings-lint.yml': 'pluralCoverage: loud\n' }, (dir) => {
      let thrown: unknown
      try {
        run(dir, { configPath: join(dir, '.xcstrings-lint.yml'), configExplicit: true })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(ConfigError)
      expect((thrown as ConfigError).message).toMatch(/Expected 'error' \| 'warn' \| 'off'/)
      expect((thrown as ConfigError).message).not.toMatch(/ {4}at /)
    })
  })
})

describe('the verdict', () => {
  it('fails on a format specifier crash even at 100% coverage', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          count: {
            localizations: {
              en: unit('translated', 'You have %lld items'),
              de: unit('translated', 'Sie haben %@ Artikel'),
            },
          },
        }),
      },
      (dir) => {
        const result = run(dir)
        // Nothing is untranslated, so a coverage gate alone would pass this.
        expect(result.report.result.coverage.de!.percent).toBe(100)
        expect(result.report.shortfalls).toEqual([])
        expect(result.report.passed).toBe(false)
        expect(exitCodeFor(result)).toBe(1)
      },
    )
  })

  it('passes when only warnings remain', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          k: {
            localizations: {
              en: unit('translated', 'Cancel'),
              de: unit('needs_review', 'Abbrechen'),
            },
          },
        }),
      },
      (dir) => {
        const result = run(dir)
        expect(result.report.nonBlocking.map((i) => i.class)).toEqual(['needsReview'])
        expect(result.report.blocking).toEqual([])
        expect(result.report.passed).toBe(true)
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('honours the threshold', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'A') } },
          b: { localizations: { en: unit('translated', 'B') } },
        }),
      },
      (dir) => {
        const strict = run(dir, { threshold: 100 })
        expect(strict.report.shortfalls.map((s) => s.language)).toEqual(['de'])

        const lenient = run(dir, { threshold: 50 })
        expect(lenient.report.shortfalls).toEqual([])
        // The missing string is still an error, so the run still fails.
        expect(lenient.report.passed).toBe(false)
      },
    )
  })

  it('splits issues into the blocking ones and the rest', () => {
    const { report } = run(BROKEN)
    expect(report.blocking.every((i) => i.severity === 'error')).toBe(true)
    expect(report.nonBlocking.every((i) => i.severity === 'warn')).toBe(true)
    expect(report.blocking.length + report.nonBlocking.length).toBe(report.issues.length)
  })
})

describe('configuration is applied', () => {
  it('reads a config file found on disk', () => {
    project(
      {
        '.xcstrings-lint.yml': "ignore:\n  patterns: ['debug_*']\n",
        'App/L.xcstrings': catalog({
          debug_thing: { localizations: { en: unit('translated', 'X') } },
          real_thing: { localizations: { en: unit('translated', 'Y') } },
          keeper: {
            localizations: { en: unit('translated', 'Z'), de: unit('translated', 'Z') },
          },
        }),
      },
      (dir) => {
        const result = run(dir, {
          configPath: join(dir, '.xcstrings-lint.yml'),
          configExplicit: true,
        })
        expect(result.config.source).toBe(join(dir, '.xcstrings-lint.yml'))
        const keys = result.report.issues.map((i) => i.key)
        expect(keys).toContain('real_thing')
        expect(keys).not.toContain('debug_thing')
      },
    )
  })

  it('ignores a key with a slash in it by a prefix pattern', () => {
    project(
      {
        '.xcstrings-lint.yml': "ignore:\n  patterns: ['debug_*']\n",
        'App/L.xcstrings': catalog({
          'debug_menu/title': { localizations: { en: unit('translated', 'Debug') } },
          'menu/title': { localizations: { en: unit('translated', 'Menu') } },
          keeper: {
            localizations: { en: unit('translated', 'Z'), de: unit('translated', 'Z') },
          },
        }),
      },
      (dir) => {
        const result = run(dir)
        const keys = result.report.issues.map((i) => i.key)
        expect(keys).not.toContain('debug_menu/title')
        expect(keys).toContain('menu/title')
      },
    )
  })

  it('runs with no config file at all', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
        }),
      },
      (dir) => {
        const result = run(dir)
        expect(result.config.source).toBeUndefined()
        expect(result.report.passed).toBe(true)
      },
    )
  })

  it('never walks vendored directories', () => {
    project(
      {
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
        }),
        'Pods/Lib/L.xcstrings': catalog({ b: { localizations: { en: unit('translated', 'B') } } }),
        'node_modules/x/L.xcstrings': '{ not json',
      },
      (dir) => {
        const result = run(dir)
        expect(result.report.result.catalogs.map((c) => c.path)).toEqual(['App/L.xcstrings'])
        expect(result.parseErrors).toEqual([])
        expect(result.report.passed).toBe(true)
      },
    )
  })

  it('gates on a language list that includes the source language', () => {
    // Regression: `required` naming the source language used to report it at
    // 0% coverage, because a source language is never a translation target --
    // so a fully translated project failed forever.
    project(
      {
        '.xcstrings-lint.yml': 'required: [en, de]\n',
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
        }),
      },
      (dir) => {
        const result = run(dir, {
          configPath: join(dir, '.xcstrings-lint.yml'),
          configExplicit: true,
        })
        expect(result.report.shortfalls).toEqual([])
        expect(result.report.passed).toBe(true)
      },
    )
  })

  it('still reports a required language no catalog has', () => {
    project(
      {
        '.xcstrings-lint.yml': 'required: [de, xx]\n',
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
        }),
      },
      (dir) => {
        const result = run(dir, {
          configPath: join(dir, '.xcstrings-lint.yml'),
          configExplicit: true,
        })
        expect(result.report.shortfalls.map((s) => s.language)).toEqual(['xx'])
      },
    )
  })

  it('tells the report which languages the gate held to the threshold', () => {
    // Regression: the report was never given `required`, so a pass on de
    // alone read "Every language is fully translated" above ja's warnings,
    // and ja's row in the coverage table carried a threshold nothing held it to.
    project(
      {
        '.xcstrings-lint.yml': 'required: [de]\nwarnOn: [missing]\n',
        'App/L.xcstrings': catalog({
          a: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
          b: { localizations: { en: unit('translated', 'B'), de: unit('translated', 'Be') } },
        }),
        'App/M.xcstrings': catalog({
          c: {
            localizations: {
              en: unit('translated', 'C'),
              de: unit('translated', 'Ce'),
              ja: unit('translated', 'Ci'),
            },
          },
        }),
      },
      (dir) => {
        const result = run(dir)
        expect(result.report.result.coverage['ja']?.percent).toBe(33.3)
        expect(result.report.required).toEqual(['de'])
        expect(result.report.passed).toBe(true)
        const comment = renderComment(result.report)
        expect(comment).toContain('Every required language is fully translated across 2 files.')
        expect(comment).not.toContain('Every language')
        expect(renderSummary(result.report)).toMatch(/\| `ja` \|[^\n]*not gated/)
      },
    )
  })
})

describe('comparing against a base branch', () => {
  /** A throwaway git repo with one commit on `main` and one on a branch. */
  function repo(base: Record<string, string>, head: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-git-'))
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] })

    const write = (files: Record<string, string>) => {
      for (const [path, content] of Object.entries(files)) {
        const full = join(dir, path)
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileSync(full, content)
      }
    }

    git('init', '--initial-branch=main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'test')
    write(base)
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', '-b', 'feature')
    write(head)
    git('add', '-A')
    // --allow-empty: a branch that changes no catalog is a case worth testing.
    git('commit', '--allow-empty', '-m', 'head')
    return dir
  }

  const withRepo = (
    base: Record<string, string>,
    head: Record<string, string>,
    body: (dir: string) => void,
  ) => {
    const dir = repo(base, head)
    try {
      body(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const before = catalog({
    done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
    old_gap: { localizations: { en: unit('translated', 'A') } },
  })
  const after = catalog({
    done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
    old_gap: { localizations: { en: unit('translated', 'A') } },
    fresh_gap: { localizations: { en: unit('translated', 'C') } },
  })

  it('marks which issues the branch introduced', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      const { report } = run(dir, { baseRef: 'main' })
      expect(report.comparedToBase).toBe(true)
      expect(report.newIssues.map((i) => i.key)).toEqual(['fresh_gap'])
      expect(report.issues.map((i) => i.key).sort()).toEqual(['fresh_gap', 'old_gap'])
    })
  })

  it('blocks on the backlog in full mode and only on the new one in ratchet mode', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      const full = run(dir, { baseRef: 'main', mode: 'full' })
      expect(full.report.blocking.map((i) => i.key).sort()).toEqual(['fresh_gap', 'old_gap'])
      expect(exitCodeFor(full)).toBe(1)

      const ratchet = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(ratchet.report.blocking.map((i) => i.key)).toEqual(['fresh_gap'])
      expect(ratchet.report.preExisting.map((i) => i.key)).toEqual(['old_gap'])
      expect(exitCodeFor(ratchet)).toBe(1)
    })
  })

  it('passes in ratchet mode when the branch adds nothing new', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': before }, (dir) => {
      const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.blocking).toEqual([])
      expect(result.report.passed).toBe(true)
      // The backlog is still reported; it is just not this branch's verdict.
      expect(result.report.preExisting.map((i) => i.key)).toEqual(['old_gap'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('lets warnOn alone make a new missing translation a warning in ratchet mode', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      const result = run(dir, {
        baseRef: 'main',
        mode: 'ratchet',
        config: parseConfig('warnOn: [missing]'),
      })
      expect(result.report.newIssues.map((i) => [i.key, i.severity])).toEqual([
        ['fresh_gap', 'warn'],
      ])
      expect(result.report.blocking).toEqual([])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('credits what the branch fixed', () => {
    const fixed = catalog({
      done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
      old_gap: { localizations: { en: unit('translated', 'A'), de: unit('translated', 'Ah') } },
    })
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': fixed }, (dir) => {
      const { report } = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(report.fixed.map((i) => i.key)).toEqual(['old_gap'])
      expect(report.passed).toBe(true)
    })
  })

  it('blocks a branch that deletes a translation the base had flagged for review', () => {
    const flagged = catalog({
      Checkout: {
        localizations: {
          en: unit('translated', 'Checkout'),
          de: unit('needs_review', 'Kasse'),
          fr: unit('translated', 'Caisse'),
        },
      },
    })
    const removed = catalog({
      Checkout: {
        localizations: { en: unit('translated', 'Checkout'), fr: unit('translated', 'Caisse') },
      },
    })
    withRepo({ 'App/L.xcstrings': flagged }, { 'App/L.xcstrings': removed }, (dir) => {
      const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(result.report.blocking.map((i) => [i.class, i.key, i.language])).toEqual([
        ['missing', 'Checkout', 'de'],
      ])
      expect(result.report.preExisting).toEqual([])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('blocks a branch that adds a language and leaves keys untranslated in it', () => {
    const de = (en: string) => ({
      localizations: { en: unit('translated', en), de: unit('translated', `${en} (de)`) },
    })
    const app = (hello: Record<string, unknown>) =>
      catalog({
        Hello: { localizations: { ...de('Hello').localizations, ...hello } },
        Bye: de('Bye'),
      })
    const settings = catalog({ 'Sign out': de('Sign out'), 'Delete account': de('Delete account') })
    withRepo(
      { 'App/L.xcstrings': app({}), 'Settings/S.xcstrings': settings },
      { 'App/L.xcstrings': app({ it: unit('translated', 'Ciao') }) },
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        // The base never shipped Italian: every gap in it is this branch's.
        expect(result.report.newIssues.map((i) => [i.catalog, i.key, i.language])).toEqual([
          ['App/L.xcstrings', 'Bye', 'it'],
          ['Settings/S.xcstrings', 'Delete account', 'it'],
          ['Settings/S.xcstrings', 'Sign out', 'it'],
        ])
        expect(result.report.preExisting).toEqual([])
        expect(result.report.fixed).toEqual([])
        expect(exitCodeFor(result)).toBe(1)
      },
    )
  })

  it('says that ratchet mode does not apply a threshold that was set', () => {
    // Regression: `mode: ratchet` with `threshold: 90` passed with de at 50%
    // and said nothing, and the summary showed the threshold with a tick.
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': before }, (dir) => {
      const said = (options: Partial<Parameters<typeof lint>[0]>) => {
        const warnings: string[] = []
        const result = run(dir, { baseRef: 'main', onWarning: (m) => warnings.push(m), ...options })
        return { warnings, passed: result.report.passed }
      }
      const ratchet = said({ mode: 'ratchet', threshold: 90 })
      expect(ratchet.warnings).toEqual([
        'threshold 90% is not applied in ratchet mode, which blocks only on new issues. ' +
          'Use mode: full to gate on coverage.',
      ])
      // Still the gate it documents: nothing new, so it passes.
      expect(ratchet.passed).toBe(true)
      expect(said({ mode: 'ratchet' }).warnings).toEqual([])
      expect(said({ mode: 'full', threshold: 90 }).warnings).toEqual([])
    })
  })

  it('says so for an explicit 100 too, and not for the default', () => {
    // Regression: only a threshold other than 100 was warned about, because
    // the action could not tell `threshold: 100` from no threshold at all.
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': before }, (dir) => {
      const said = (options: Partial<Parameters<typeof lint>[0]>) => {
        const warnings: string[] = []
        run(dir, { baseRef: 'main', mode: 'ratchet', onWarning: (m) => warnings.push(m), ...options })
        return warnings
      }
      const unapplied = [
        'threshold 100% is not applied in ratchet mode, which blocks only on new issues. ' +
          'Use mode: full to gate on coverage.',
      ]
      expect(said({ threshold: 100, thresholdExplicit: true })).toEqual(unapplied)
      // A caller that does not say is taken at its word: it passed one.
      expect(said({ threshold: 100 })).toEqual(unapplied)
      expect(said({ threshold: 100, thresholdExplicit: false })).toEqual([])
    })
  })

  it('degrades to no comparison in full mode when the base cannot be resolved', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      const notices: string[] = []
      const warnings: string[] = []
      const { report } = run(dir, {
        baseRef: 'no-such-branch',
        onNotice: (m) => notices.push(m),
        onWarning: (m) => warnings.push(m),
      })
      // Still a complete check; it just cannot say which problems are new --
      // and says so as a warning, since the reader is expecting the split.
      expect(report.comparedToBase).toBe(false)
      expect(report.blocking.map((i) => i.key).sort()).toEqual(['fresh_gap', 'old_gap'])
      expect(warnings.join(' ')).toMatch(/could not resolve the base branch/)
      expect(notices.join(' ')).not.toMatch(/could not resolve the base branch/)
    })
  })

  it('is fatal in ratchet mode when there is no base to ratchet against', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      expect(() => run(dir, { mode: 'ratchet' })).toThrowError(BaseRefError)
      expect(() => run(dir, { mode: 'ratchet', baseRef: 'no-such-branch' })).toThrowError(
        BaseRefError,
      )
    })
  })

  it('treats an unparseable base as fatal, not as a wall of new issues', () => {
    withRepo(
      { 'App/L.xcstrings': '{ not json' },
      { 'App/L.xcstrings': after },
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(result.parseErrors).toHaveLength(1)
        expect(exitCodeFor(result)).toBe(2)
      },
    )
  })

  it('marks which unreadable copy is the base’s, not only in the wording', () => {
    // Regression: only the message said the broken copy was the base's, so
    // nothing reporting it could tell without parsing English.
    withRepo(
      { 'App/L.xcstrings': '{ not json', 'App/M.xcstrings': after },
      { 'App/L.xcstrings': after, 'App/M.xcstrings': '{ nope' },
      (dir) => {
        const { parseErrors } = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(parseErrors.map((e) => [e.file, e instanceof BaseCatalogParseError])).toEqual([
          ['App/M.xcstrings', false],
          ['App/L.xcstrings', true],
        ])
        expect(parseErrors[1]).toBeInstanceOf(CatalogParseError)
        expect(parseErrors[1]).toMatchObject({ revision: 'base' })
        expect(parseErrors[0]).not.toHaveProperty('revision')
      },
    )
  })
})

describe('a base with a catalog that cannot be read', () => {
  const translatedOnly = catalog({
    done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
  })
  const withGap = catalog({
    done: { localizations: { en: unit('translated', 'D'), de: unit('translated', 'De') } },
    gap: { localizations: { en: unit('translated', 'G') } },
  })
  // Merge-conflict markers committed to the base branch.
  const conflicted = '{\n<<<<<<< HEAD\n  "sourceLanguage": "en"\n=======\n>>>>>>> other\n}\n'

  it('only costs full mode the new/pre-existing split', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': conflicted }, { 'App/L.xcstrings': translatedOnly })
      const base = gitIn(dir, 'rev-parse', 'main')
      const notices: string[] = []
      const warnings: Array<[string, string]> = []
      const result = run(dir, {
        baseRef: 'main',
        onNotice: (m) => notices.push(m),
        onWarning: (m, topic) => warnings.push([topic, m]),
      })
      // The repair this pull request makes is exactly what should pass.
      expect(result.parseErrors).toEqual([])
      expect(result.report.comparedToBase).toBe(false)
      expect(exitCodeFor(result)).toBe(0)
      // A warning, not a line in the log: the split the reader expects is gone.
      expect(warnings).toEqual([
        ['comparison', expect.stringContaining(`could not read 1 catalog file(s) at ${base}`)],
      ])
      expect(warnings[0]?.[1]).toContain('App/L.xcstrings (invalid JSON')
      expect(warnings[0]?.[1]).toContain('reporting every issue without marking which are new')
      expect(notices.join('\n')).not.toContain('could not read')
    })
  })

  it('does not warn that a comparison it then dropped was approximate', () => {
    // No merge base, so the base tip stood in -- and then could not be read.
    // Regression: "compares against the tip" was a 'comparison' warning, so
    // the report called a comparison it never made approximate.
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, { 'App/L.xcstrings': conflicted }, 'base')
      gitIn(dir, 'checkout', '--quiet', '--orphan', 'feature')
      commit(dir, { 'App/L.xcstrings': translatedOnly }, 'head')
      const notices: string[] = []
      const warnings: Array<[string, string]> = []
      const result = run(dir, {
        baseRef: 'main',
        onNotice: (m) => notices.push(m),
        onWarning: (m, topic) => warnings.push([topic, m]),
      })
      expect(result.report.comparedToBase).toBe(false)
      expect(warnings).toEqual([
        ['comparison', expect.stringMatching(/^could not read 1 catalog file\(s\) at main, /)],
      ])
      // The log still has it.
      expect(notices).toContainEqual(expect.stringMatching(/^no merge base between main and HEAD/))
    })
  })

  it('still blocks on the gaps in full mode', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': conflicted }, { 'App/L.xcstrings': withGap })
      const result = run(dir, { baseRef: 'main' })
      expect(result.parseErrors).toEqual([])
      expect(result.report.blocking.map((i) => i.key)).toEqual(['gap'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('does not stop the push that merges the repair', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': conflicted }, { 'App/L.xcstrings': translatedOnly })
      const before = gitIn(dir, 'rev-parse', 'main')
      const result = run(dir, { base: { commit: before } })
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('passes a change that deletes the broken catalog, in both modes', () => {
    withTempDir((dir) => {
      const broken = '{ "sourceLanguage": "en", '
      branchRepo(dir, { 'App/L.xcstrings': translatedOnly, 'Legacy/Broken.xcstrings': broken }, {})
      gitIn(dir, 'rm', '--quiet', 'Legacy/Broken.xcstrings')
      gitIn(dir, 'commit', '--quiet', '-m', 'drop the broken catalog')
      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, { baseRef: 'main', mode })
        expect(result.parseErrors, mode).toEqual([])
        expect(exitCodeFor(result), mode).toBe(0)
      }
    })
  })

  it('stops ratchet mode, saying the bad copy is on the base', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': conflicted }, { 'App/L.xcstrings': translatedOnly })
      const base = gitIn(dir, 'rev-parse', 'main')
      const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
      expect(exitCodeFor(result)).toBe(2)
      expect(result.parseErrors).toHaveLength(1)
      const [error] = result.parseErrors
      expect(error!.file).toBe('App/L.xcstrings')
      expect(error!.message).toMatch(
        new RegExp(`^unreadable at ${base}, the base this change is compared against: invalid`),
      )
      expect(error!.message).toContain('mode: full')
      // The line is the base copy's; pointing at it in this file would mislead.
      expect(error!.line).toBeUndefined()
    })
  })

  it('still stops on a catalog this change breaks', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': translatedOnly }, { 'App/L.xcstrings': conflicted })
      const result = run(dir, { baseRef: 'main' })
      expect(result.parseErrors.map((e) => e.file)).toEqual(['App/L.xcstrings'])
      expect(result.parseErrors[0]!.line).toBe(2)
      expect(exitCodeFor(result)).toBe(2)
    })
  })
})

describe('a change that moves a catalog', () => {
  const backlog = catalog({
    ok: { localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK (de)') } },
    old_a: { localizations: { en: unit('translated', 'A') } },
    old_b: { localizations: { en: unit('translated', 'B') } },
  })
  const where = (issues: Array<{ catalog: string; key: string }>) =>
    issues.map((i) => `${i.catalog}:${i.key}`).sort()

  /** `base` on main, then `change` run on a feature branch and committed. */
  function moved(base: Files, change: (dir: string) => void, body: (dir: string) => void): void {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, base, 'base')
      gitIn(dir, 'checkout', '--quiet', '-b', 'feature')
      change(dir)
      commit(dir, {}, 'move')
      body(dir)
    })
  }
  const mv = (dir: string, from: string, to: string) => {
    mkdirSync(join(dir, to, '..'), { recursive: true })
    gitIn(dir, 'mv', from, to)
  }

  it('keeps the backlog of a catalog moved into a package pre-existing', () => {
    const to = 'Packages/Core/Sources/Core/Resources/Localizable.xcstrings'
    moved(
      { 'App/Localizable.xcstrings': backlog },
      (dir) => mv(dir, 'App/Localizable.xcstrings', to),
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(result.report.newIssues).toEqual([])
        expect(result.report.fixed).toEqual([])
        expect(where(result.report.preExisting)).toEqual([`${to}:old_a`, `${to}:old_b`])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('follows a move inside the directory being checked', () => {
    moved(
      { 'ios/App/Localizable.xcstrings': backlog },
      (dir) => mv(dir, 'ios/App/Localizable.xcstrings', 'ios/Core/Localizable.xcstrings'),
      (dir) => {
        const result = run(join(dir, 'ios'), { baseRef: 'main', mode: 'ratchet' })
        expect(result.report.newIssues).toEqual([])
        expect(where(result.report.preExisting)).toEqual([
          'Core/Localizable.xcstrings:old_a',
          'Core/Localizable.xcstrings:old_b',
        ])
      },
    )
  })

  it('follows a catalog that was renamed', () => {
    moved(
      { 'App/Localizable.xcstrings': backlog },
      (dir) => mv(dir, 'App/Localizable.xcstrings', 'App/Main.xcstrings'),
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(result.report.newIssues).toEqual([])
        expect(result.report.fixed).toEqual([])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('still blocks on a gap the move brought with it', () => {
    const to = 'Core/Localizable.xcstrings'
    moved(
      { 'App/Localizable.xcstrings': backlog },
      (dir) => {
        mv(dir, 'App/Localizable.xcstrings', to)
        const strings = JSON.parse(backlog).strings
        writeFiles(dir, {
          [to]: catalog({ ...strings, fresh: { localizations: { en: unit('translated', 'F') } } }),
        })
      },
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(where(result.report.newIssues)).toEqual([`${to}:fresh`])
        expect(result.report.fixed).toEqual([])
        expect(exitCodeFor(result)).toBe(1)
      },
    )
  })

  const table = (language: string, keys: string[]) =>
    keys.map((key) => `"${key}" = "${key} (${language})";\n`).join('')
  const legacy = (dir: string): Files => ({
    [`${dir}/en.lproj/Localizable.strings`]: table('en', ['hello', 'bye']),
    [`${dir}/fr.lproj/Localizable.strings`]: table('fr', ['hello']),
    [`${dir}/de.lproj/Localizable.strings`]: table('de', ['hello', 'bye']),
  })

  it('follows a legacy .lproj tree moved into a package', () => {
    const to = 'Packages/Core/Sources/Core/Resources'
    moved(
      legacy('App/Resources'),
      (dir) => mv(dir, 'App/Resources', to),
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(result.report.newIssues).toEqual([])
        expect(result.report.fixed).toEqual([])
        expect(where(result.report.preExisting)).toEqual([`${to}/Localizable.strings:bye`])
        expect(exitCodeFor(result)).toBe(0)
      },
    )
  })

  it('does not treat one language moved out of a table as the table moving', () => {
    moved(
      legacy('App/Resources'),
      (dir) => mv(dir, 'App/Resources/fr.lproj', 'Lib/Resources/fr.lproj'),
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        // French left the table, so every French string in it is missing now.
        expect(where(result.report.newIssues)).toContain('App/Resources/Localizable.strings:hello')
        expect(exitCodeFor(result)).toBe(1)
      },
    )
  })

  it('does not treat two tables moved onto one as either of them', () => {
    moved(
      {
        'App/Resources/en.lproj/Localizable.strings': table('en', ['hello', 'bye']),
        'Lib/Resources/fr.lproj/Localizable.strings': table('fr', ['hello']),
      },
      (dir) => {
        mv(dir, 'App/Resources/en.lproj', 'Core/Resources/en.lproj')
        mv(dir, 'Lib/Resources/fr.lproj', 'Core/Resources/fr.lproj')
      },
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(where(result.report.newIssues)).toEqual(['Core/Resources/Localizable.strings:bye'])
      },
    )
  })

  describe('a table whose language file the base could not read', () => {
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`)
    // The last entry has no `;`: plutil -lint rejects it as well.
    const base: Files = {
      'App/en.lproj/L.strings': table('en', keys),
      'App/de.lproj/L.strings': table('de', keys).replace(/;\n$/, '\n'),
    }

    it('still stops ratchet mode when the change moves the table', () => {
      // Regression: the base error was kept only for a path head still had.
      // Moved, the table was compared against a base whose German read as
      // all missing, so the German this change dropped passed as
      // pre-existing -- and 19 gaps that never existed were "fixed".
      moved(
        base,
        (dir) => {
          mv(dir, 'App/en.lproj', 'Pkg/en.lproj')
          mv(dir, 'App/de.lproj', 'Pkg/de.lproj')
          writeFiles(dir, { 'Pkg/de.lproj/L.strings': table('de', keys.slice(0, 19)) })
        },
        (dir) => {
          const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
          expect(exitCodeFor(result)).toBe(2)
          expect(result.parseErrors.map((e) => [e.name, e.file])).toEqual([
            ['BaseCatalogParseError', 'Pkg/de.lproj/L.strings'],
          ])
          expect(result.parseErrors[0]!.message).toMatch(
            /^unreadable at [0-9a-f]{40} as App\/de\.lproj\/L\.strings, the base this change is compared against: /,
          )
          // Full mode blocks on the gap whatever the base says.
          const full = run(dir, { baseRef: 'main' })
          expect(full.parseErrors).toEqual([])
          expect(full.report.blocking.map((i) => [i.key, i.language])).toEqual([['k19', 'de']])
        },
      )
    })

    it('still stops it when git pairs the rewritten file as a deletion and an addition', () => {
      // Regression: only a file git paired as renamed kept its base error.
      // Rewritten enough -- here every value -- git reports D + A for it
      // while en still pairs R100, so the table is followed and German read
      // as all missing on the base: the dropped k19 passed as pre-existing.
      moved(
        base,
        (dir) => {
          mv(dir, 'App/en.lproj', 'Pkg/en.lproj')
          gitIn(dir, 'rm', '--quiet', 'App/de.lproj/L.strings')
          const rewritten = keys
            .slice(0, 19)
            .map((key) => `"${key}" = "Ganz anderer Text für ${key}";\n`)
            .join('')
          writeFiles(dir, { 'Pkg/de.lproj/L.strings': rewritten })
        },
        (dir) => {
          const status = gitIn(dir, 'diff', '--name-status', '--find-renames', 'main')
          expect(status).toMatch(/^D\tApp\/de\.lproj\/L\.strings$/m)
          expect(status).toMatch(/^A\tPkg\/de\.lproj\/L\.strings$/m)
          const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
          expect(exitCodeFor(result)).toBe(2)
          expect(result.parseErrors.map((e) => [e.name, e.file])).toEqual([
            ['BaseCatalogParseError', 'Pkg/de.lproj/L.strings'],
          ])
          expect(result.parseErrors[0]!.message).toMatch(/ as App\/de\.lproj\/L\.strings, /)
          const full = run(dir, { baseRef: 'main' })
          expect(full.report.blocking.map((i) => [i.key, i.language])).toEqual([['k19', 'de']])
        },
      )
    })

    it('passes a move that deletes that file, as a deletion in place passes', () => {
      moved(
        base,
        (dir) => {
          mv(dir, 'App/en.lproj', 'Pkg/en.lproj')
          gitIn(dir, 'rm', '--quiet', 'App/de.lproj/L.strings')
        },
        (dir) => {
          const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
          expect(result.parseErrors).toEqual([])
          expect(exitCodeFor(result)).toBe(0)
        },
      )
    })
  })

  it('counts the issues of a copy as new, and keeps the original pre-existing', () => {
    moved(
      { 'App/Localizable.xcstrings': backlog },
      (dir) => writeFiles(dir, { 'Core/Localizable.xcstrings': backlog }),
      (dir) => {
        const result = run(dir, { baseRef: 'main', mode: 'ratchet' })
        expect(where(result.report.newIssues)).toEqual([
          'Core/Localizable.xcstrings:old_a',
          'Core/Localizable.xcstrings:old_b',
        ])
        expect(where(result.report.preExisting)).toEqual([
          'App/Localizable.xcstrings:old_a',
          'App/Localizable.xcstrings:old_b',
        ])
      },
    )
  })

  it('says so, and compares path by path, when git cannot tell what moved', () => {
    moved(
      { 'App/Localizable.xcstrings': backlog },
      (dir) => mv(dir, 'App/Localizable.xcstrings', 'Core/Localizable.xcstrings'),
      (dir) => {
        // An index git cannot read: the diff fails, the base is still readable.
        writeFileSync(join(dir, '.git', 'index'), 'not an index')
        const notices: string[] = []
        const result = run(dir, { baseRef: 'main', onNotice: (m) => notices.push(m) })
        expect(result.report.comparedToBase).toBe(true)
        expect(where(result.report.newIssues)).toEqual([
          'Core/Localizable.xcstrings:old_a',
          'Core/Localizable.xcstrings:old_b',
        ])
        expect(notices.join('\n')).toMatch(/could not tell which catalogs this change moved/)
      },
    )
  })
})
