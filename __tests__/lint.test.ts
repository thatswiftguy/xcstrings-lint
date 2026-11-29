import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { ConfigError } from '../src/core/config.js'
import { BaseRefError, exitCodeFor, lint } from '../src/lint.js'
import { branchRepo, git as gitIn, withTempDir } from './git-fixture.js'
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

  it('degrades to no comparison in full mode when the base cannot be resolved', () => {
    withRepo({ 'App/L.xcstrings': before }, { 'App/L.xcstrings': after }, (dir) => {
      const notices: string[] = []
      const { report } = run(dir, { baseRef: 'no-such-branch', onNotice: (m) => notices.push(m) })
      // Still a complete check; it just cannot say which problems are new.
      expect(report.comparedToBase).toBe(false)
      expect(report.blocking.map((i) => i.key).sort()).toEqual(['fresh_gap', 'old_gap'])
      expect(notices.join(' ')).toMatch(/could not resolve the base branch/)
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
      const result = run(dir, { baseRef: 'main', onNotice: (m) => notices.push(m) })
      // The repair this pull request makes is exactly what should pass.
      expect(result.parseErrors).toEqual([])
      expect(result.report.comparedToBase).toBe(false)
      expect(exitCodeFor(result)).toBe(0)
      expect(notices.join('\n')).toContain(`could not read 1 catalog file(s) at ${base}`)
      expect(notices.join('\n')).toContain('App/L.xcstrings (invalid JSON')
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
