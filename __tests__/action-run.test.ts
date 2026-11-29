import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as core from '@actions/core'
import { describe, expect, it, vi } from 'vitest'
import { inertLine, inertText } from '../src/action/log.js'
import { runAction } from '../src/action/run.js'
import { ConfigError } from '../src/core/config.js'
import { CatalogParseError } from '../src/core/types.js'
import { COMMENT_MARKER, isOurComment } from '../src/report/comment.js'
import { git as gitIn } from './git-fixture.js'
import { fixturePath } from './helpers.js'
import {
  catalog,
  fakeRuntime,
  issueAnnotations,
  unit,
  withProject,
  withRepo,
  type Recorded,
} from './runtime.js'

/**
 * `runAction` is everything the step does between reading its inputs and
 * exiting. `lint.test.ts` pins what the engine decides; this pins what the
 * action then *does* with it -- the exit code a workflow sees, the outputs it
 * reads and what it posts -- which used to be reachable only from a runner.
 */

const CLEAN = fixturePath('project-clean')
const BROKEN = fixturePath('project-broken')

const translated = catalog({
  greeting: { localizations: { en: unit('translated', 'Hi'), de: unit('translated', 'Hallo') } },
})

describe('exit codes', () => {
  it('0 when the project is clean', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    expect(await runAction(rt)).toBe(0)
    expect(seen.failed).toEqual([])
    expect(seen.outputs.passed).toBe('true')
  })

  it('1 when there are blocking issues', async () => {
    const { rt, seen } = fakeRuntime({ cwd: BROKEN })
    expect(await runAction(rt)).toBe(1)
    expect(seen.failed).toHaveLength(1)
    expect(seen.failed[0]).toMatch(/localization issues found/)
    expect(seen.outputs.passed).toBe('false')
  })

  it('0 with a warning when fail is false', async () => {
    const { rt, seen } = fakeRuntime({ cwd: BROKEN, inputs: { fail: 'false' } })
    expect(await runAction(rt)).toBe(0)
    expect(seen.failed).toEqual([])
    expect(seen.warnings.map((w) => w.message)).toContainEqual(
      expect.stringContaining('(fail: false, not blocking)'),
    )
  })

  it('2, not 1, when a catalog cannot be parsed', async () => {
    await withProject({ 'App/L.xcstrings': '<<<<<<< HEAD\n{}\n' }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed.join('\n')).toMatch(/Could not read 1 catalog file/)
      expect(seen.errors.some((e) => e.properties?.title === 'Unreadable catalog')).toBe(true)
    })
  })

  it('2 when the base branch cannot be parsed', async () => {
    await withRepo(
      { 'App/L.xcstrings': '{ not json' },
      { 'App/L.xcstrings': translated },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(2)
        // The copy here parses; every surface has to say the broken one is
        // the base's, and none may point at a line of this one.
        const [annotation] = seen.errors.filter((e) => e.properties?.file !== undefined)
        expect(annotation?.properties).toEqual({ title: 'Unreadable on the base', file: 'App/L.xcstrings' })
        for (const text of [annotation?.message, seen.summaries[0], seen.comments[0]]) {
          expect(text).toMatch(/unreadable at [0-9a-f]{40}, the base this change is compared against/)
        }
      },
    )
  })

  it('titles each unreadable copy by whose it is', async () => {
    // Regression: a catalog broken on the base was titled "Unreadable
    // catalog" like one broken here, while the copy here parses.
    await withRepo(
      { 'App/L.xcstrings': '{ not json', 'App/M.xcstrings': translated },
      { 'App/L.xcstrings': translated, 'App/M.xcstrings': '{ nope' },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(2)
        expect(issueAnnotations(seen).map((a) => [a.properties?.file, a.properties?.title])).toEqual([
          ['App/M.xcstrings', 'Unreadable catalog'],
          ['App/L.xcstrings', 'Unreadable on the base'],
        ])
        expect(seen.failed).toEqual([
          'Could not read 2 catalog files, 1 of them on the base. The job summary lists each one.',
        ])
        expect(seen.comments[0]).toContain('Could not read 2 catalog files, 1 of them on the base')
      },
    )
  })

  it.each([
    ['threshold', '90%'],
    ['mode', 'foo'],
    ['comment', 'yes'],
    ['fail', 'maybe'],
  ])('2 when the %s input is invalid (%s)', async (name, value) => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN, inputs: { [name]: value } })
    expect(await runAction(rt)).toBe(2)
    expect(seen.failed.join('\n')).toContain(name)
  })

  it('2 when the globs match nothing', async () => {
    await withProject({ 'README.md': 'no catalogs here' }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed.join('\n')).toMatch(/no catalog files matched/)
    })
  })

  it('2 when a named config file is missing', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN, inputs: { config: 'nope.yml' } })
    expect(await runAction(rt)).toBe(2)
    expect(seen.failed.join('\n')).toMatch(/nope\.yml/)
  })

  it('2 when ratchet mode has no base to compare against', async () => {
    await withRepo({ 'App/L.xcstrings': translated }, {}, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' } })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed.join('\n')).toMatch(/Ratchet mode/)
    })
  })

  it('2 when a parse error escapes the scan instead of being collected', async () => {
    // Every parse error is meant to land in parseErrors, but one thrown out of
    // lint() is still a file that could not be read, not a bug: it must not
    // fall through to the crash path and exit 1 with "a bug in xcstrings-lint".
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    rt.lint = () => {
      throw new CatalogParseError('App/L.xcstrings', 'invalid JSON at line 2, column 1', 2, 1)
    }
    expect(await runAction(rt)).toBe(2)
    expect(seen.failed).toEqual(['App/L.xcstrings: invalid JSON at line 2, column 1'])
    expect(seen.comments[0]).toContain('could not run')
    expect(seen.comments[0]).not.toContain('failed unexpectedly')
    expect(seen.outputs.passed).toBe('false')
  })

  it('1 for an unexpected crash, with the stack in the log', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    rt.lint = () => {
      throw new TypeError('boom')
    }
    expect(await runAction(rt)).toBe(1)
    expect(seen.failed.join('\n')).toMatch(/TypeError: boom/)
  })
})

describe('a run that cannot reach a verdict', () => {
  const conflicted = '{\n<<<<<<< HEAD\n  "sourceLanguage": "en"\n=======\n}\n'

  it('replaces the previous verdict in the sticky comment', async () => {
    await withProject({ 'App/L.xcstrings': translated }, async (dir) => {
      // One comment, edited in place, as postComment does on a real PR.
      let sticky = ''
      const post = async (body: string) => void (sticky = body)

      expect(await runAction(fakeRuntime({ cwd: dir, postComment: post }).rt)).toBe(0)
      expect(sticky).toContain('**passed**')

      writeFileSync(join(dir, 'App/L.xcstrings'), conflicted)
      const { rt, seen } = fakeRuntime({ cwd: dir, postComment: post })
      expect(await runAction(rt)).toBe(2)
      expect(sticky).not.toContain('passed')
      expect(sticky).toContain('could not run')
      expect(sticky).toContain('App/L.xcstrings')
      // The next good run must find this comment rather than post a second one.
      expect(isOurComment(sticky)).toBe(true)
      expect(seen.outputs).toMatchObject({ passed: 'false', 'files-scanned': '1' })
      expect(seen.outputs.report).toBe(sticky)
    })
  })

  it.each([
    ['an invalid input', { threshold: '90%' }, /threshold must be a number/],
    ['an invalid comment input itself', { comment: 'yes' }, /comment must be true or false/],
    ['a missing named config', { config: 'nope.yml' }, /config file not found/],
  ])('reports %s on the comment and in the summary', async (_, inputs, message) => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN, inputs })
    expect(await runAction(rt)).toBe(2)
    expect(seen.comments).toHaveLength(1)
    expect(seen.comments[0]).toContain('could not run')
    expect(seen.comments[0]).toMatch(message)
    expect(seen.summaries[0]).toMatch(message)
    expect(seen.outputs.passed).toBe('false')
    // Nothing was scanned, so that output stays unset rather than claiming 0.
    expect(seen.outputs['files-scanned']).toBeUndefined()
  })

  it('reports globs that match nothing', async () => {
    await withProject({ 'README.md': 'no catalogs here' }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir })
      expect(await runAction(rt)).toBe(2)
      expect(seen.comments[0]).toMatch(/no catalog files matched/)
    })
  })

  it('reports ratchet mode without a base', async () => {
    await withRepo({ 'App/L.xcstrings': translated }, {}, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' } })
      expect(await runAction(rt)).toBe(2)
      expect(seen.comments[0]).toMatch(/Ratchet mode/)
      expect(seen.outputs.passed).toBe('false')
    })
  })

  it('renders the catalog text an unreadable-file message quotes inert', async () => {
    // Regression: the job summary escaped these messages and the comment did
    // not, so a quoted key could ping someone, or open an HTML comment that hid
    // the rest of the report.
    const hostile = JSON.stringify({ sourceLanguage: 'en', strings: { '@octocat <!-- hi': 'flat' } })
    await withProject({ 'App/L.xcstrings': hostile }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir })
      expect(await runAction(rt)).toBe(2)
      const comment = seen.comments[0]!
      expect(comment).toContain('must be a JSON object')
      expect(comment).not.toContain('@octocat')
      expect(comment).toContain('&lt;!-- hi')
      expect(isOurComment(comment)).toBe(true)
    })
  })

  it('still respects comment: false', async () => {
    await withProject({ 'App/L.xcstrings': conflicted }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { comment: 'false' } })
      expect(await runAction(rt)).toBe(2)
      expect(seen.comments).toEqual([])
      expect(seen.outputs.passed).toBe('false')
    })
  })

  it('keeps exit 2 when the comment cannot be posted', async () => {
    await withProject({ 'App/L.xcstrings': conflicted }, async (dir) => {
      const { rt, seen } = fakeRuntime({
        cwd: dir,
        postComment: async () => {
          throw new Error('HTTP 500')
        },
      })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed).toHaveLength(1)
    })
  })

  it('reports a crash too, and keeps it at exit 1', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    rt.lint = () => {
      throw new TypeError('boom')
    }
    expect(await runAction(rt)).toBe(1)
    expect(seen.comments[0]).toContain('failed unexpectedly')
    expect(seen.comments[0]).toContain('```\nboom\n```')
    expect(seen.outputs.passed).toBe('false')
  })

  it('fences an error message that itself contains backticks', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    rt.lint = () => {
      throw new ConfigError('bad `paths`:\n```\n- x\n```')
    }
    expect(await runAction(rt)).toBe(2)
    expect(seen.comments[0]).toContain('````\nbad `paths`')
  })
})

describe('outputs and surfaces on a completed run', () => {
  it('sets every documented output', async () => {
    const { rt, seen } = fakeRuntime({ cwd: BROKEN, inputs: { fail: 'false' } })
    await runAction(rt)
    expect(Object.keys(seen.outputs).sort()).toEqual([
      'coverage',
      'files-scanned',
      'issue-count',
      'passed',
      'pre-existing-count',
      'report',
      'warning-count',
    ])
    expect(Number(seen.outputs['issue-count'])).toBeGreaterThan(0)
    expect(Number(seen.outputs['files-scanned'])).toBe(4)
    expect(JSON.parse(seen.outputs.coverage!)).toHaveProperty('de')
    expect(seen.outputs.report).toContain(COMMENT_MARKER)
  })

  it('posts the comment it reports, and only when asked to', async () => {
    const on = fakeRuntime({ cwd: CLEAN })
    await runAction(on.rt)
    expect(on.seen.comments).toHaveLength(1)
    expect(on.seen.comments[0]).toContain('**passed**')

    const off = fakeRuntime({ cwd: CLEAN, inputs: { comment: 'false' } })
    await runAction(off.rt)
    expect(off.seen.comments).toEqual([])
  })

  describe('says which job the comment belongs to', () => {
    it('stamps the default instance without changing what the comment shows', async () => {
      const { rt, seen } = fakeRuntime({ cwd: CLEAN })
      await runAction(rt)
      expect(seen.commentInstances).toEqual(['config=.xcstrings-lint.yml'])
      expect(seen.comments[0]).toMatch(
        /<sub>1 file checked · <!-- xcstrings-lint:config=\.xcstrings-lint\.yml --><!-- xcstrings-lint --><\/sub>$/,
      )
      expect(seen.outputs.report).toBe(seen.comments[0])
    })

    it('gives a job with its own config its own comment, and names the config', async () => {
      await withProject({ 'App/L.xcstrings': translated, 'ci/app.yml': '' }, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { config: 'ci/app.yml' } })
        expect(await runAction(rt)).toBe(0)
        expect(seen.commentInstances).toEqual(['config=ci/app.yml'])
        expect(seen.comments[0]).toContain('`ci/app.yml` · <!-- xcstrings-lint:config=ci/app.yml -->')
      })
    })

    it('uses comment-tag when given', async () => {
      const { rt, seen } = fakeRuntime({ cwd: CLEAN, inputs: { 'comment-tag': 'ratchet' } })
      await runAction(rt)
      expect(seen.commentInstances).toEqual(['tag=ratchet'])
    })

    it('stamps a could-not-run comment too, so the next good run replaces it', async () => {
      await withProject({ 'App/L.xcstrings': '{ nope', 'ci/app.yml': '' }, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { config: 'ci/app.yml' } })
        expect(await runAction(rt)).toBe(2)
        expect(seen.commentInstances).toEqual(['config=ci/app.yml'])
        expect(seen.comments[0]).toContain('<!-- xcstrings-lint:config=ci/app.yml -->')
      })
    })

    it('exits 2 on a tag that cannot be stamped, and touches no comment', async () => {
      const { rt, seen } = fakeRuntime({ cwd: CLEAN, inputs: { 'comment-tag': 'a b' } })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed.join('\n')).toMatch(/comment-tag/)
      // Without a valid instance there is no knowing which comment is ours.
      expect(seen.comments).toEqual([])
      expect(seen.outputs.passed).toBe('false')
    })
  })

  it('emits no issue annotations when annotations are off', async () => {
    const { rt, seen } = fakeRuntime({ cwd: BROKEN, inputs: { annotations: 'false' } })
    await runAction(rt)
    expect(seen.errors.filter((e) => e.properties?.file)).toEqual([])
    expect(seen.warnings.filter((w) => w.properties?.file)).toEqual([])
  })

  it('writes the job summary', async () => {
    const { rt, seen } = fakeRuntime({ cwd: BROKEN })
    await runAction(rt)
    expect(seen.summaries).toHaveLength(1)
    expect(seen.summaries[0]).toContain('xcstrings-lint — failed')
  })

  describe('the line that ends a passing run', () => {
    const passingLine = (seen: Recorded) => seen.infos.filter((line) => /localization issues/.test(line))

    it('says there are no issues only when there are none', async () => {
      const { rt, seen } = fakeRuntime({ cwd: CLEAN })
      expect(await runAction(rt)).toBe(0)
      expect(passingLine(seen)).toEqual(['No localization issues across 1 file.'])
    })

    it('counts the warnings a full run passed over', async () => {
      // Regression: it said "No localization issues" above a summary of warnings.
      const review = catalog({
        greeting: { localizations: { en: unit('translated', 'Hi'), de: unit('needs_review', 'Hallo') } },
      })
      await withProject({ 'App/L.xcstrings': review }, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir })
        expect(await runAction(rt)).toBe(0)
        expect(passingLine(seen)).toEqual([
          'No blocking localization issues across 1 file; 1 warning — see the job summary.',
        ])
      })
    })

    it('names the backlog and the new warnings a ratchet run passed over', async () => {
      // Regression: a ratchet run over a backlog of errors logged "No
      // localization issues", which the comment beside it contradicted.
      const strings = (extra: Record<string, unknown>) =>
        catalog({
          ok: { localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK') } },
          old_gap: { localizations: { en: unit('translated', 'Old') } },
          ...extra,
        })
      const review = {
        z_review: { localizations: { en: unit('translated', 'Later'), de: unit('needs_review', 'Später') } },
      }
      await withRepo(
        { 'App/L.xcstrings': strings({}) },
        { 'App/L.xcstrings': strings(review) },
        async (dir) => {
          const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
          expect(await runAction(rt)).toBe(0)
          expect(passingLine(seen)).toEqual([
            'No new blocking localization issues across 1 file: 1 pre-existing, 1 new warning — see the job summary.',
          ])
        },
      )
    })
  })
})

describe('a comparison against the base tip instead of the merge base', () => {
  // With no merge base -- a shallow clone that could not be deepened -- the
  // base branch's tip stands in for it, and changes that landed there since
  // the branch forked can be counted as this change's, either way.
  const strings = (extra: Record<string, unknown> = {}) =>
    catalog({
      ok: { localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK') } },
      old_gap: { localizations: { en: unit('translated', 'Old') } },
      ...extra,
    })

  it('says so on the comment and in the summary, not only in the log', async () => {
    // Regression: only a core.warning said so, while the comment and the
    // summary presented the split as exact.
    await withRepo(
      { 'App/L.xcstrings': strings() },
      { 'App/L.xcstrings': strings() },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(0)
        expect(seen.warnings.map((w) => w.message)).toEqual([
          expect.stringMatching(/compares against the tip of main/),
        ])
        for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
          expect(surface).toMatch(/Approximate comparison:\*\* no merge base between main and HEAD/)
          expect(surface).toContain('Set fetch-depth: 0 for an exact comparison.')
        }
      },
      { unrelated: true },
    )
  })

  it('says nothing of the kind when the merge base was found', async () => {
    await withRepo({ 'App/L.xcstrings': strings() }, { 'App/L.xcstrings': strings() }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
      expect(await runAction(rt)).toBe(0)
      expect(seen.warnings).toEqual([])
      expect(seen.comments[0]).not.toContain('Approximate comparison')
      expect(seen.summaries[0]).not.toContain('Approximate comparison')
    })
  })
})

describe('a base this clone can only partly read', () => {
  // Each of these counts part of the base as new on purpose -- blocking is the
  // safe direction -- so the split is approximate, and the report says so
  // beside it. Regression: they were only lines in the log, and the summary
  // read "2 issues new, 0 pre-existing" as if that were exact.
  const gaps = catalog({
    ok: { localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK') } },
    old_gap: { localizations: { en: unit('translated', 'Old') } },
  })
  const pointer =
    'version https://git-lfs.github.com/spec/v1\n' +
    'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\n' +
    'size 12345\n'

  const expectCaveat = (seen: Recorded, caveat: RegExp) => {
    for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
      expect(surface).toMatch(new RegExp(`Approximate comparison:\\*\\* ${caveat.source}`))
    }
  }

  it('says so for catalogs that are Git LFS pointers on the base, once for all of them', async () => {
    await withRepo(
      { 'App/A.xcstrings': pointer, 'App/B.xcstrings': pointer },
      { 'App/A.xcstrings': gaps, 'App/B.xcstrings': gaps },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(1)
        // One warning, not one per file: each takes an annotation slot.
        expect(seen.warnings.map((w) => w.message)).toEqual([
          expect.stringMatching(/^2 catalog files are Git LFS pointers at [0-9a-f]{40} .*\(App\/A\.xcstrings, App\/B\.xcstrings\)/),
        ])
        expectCaveat(seen, /2 catalog files are Git LFS pointers/)
      },
    )
  })

  it('says so when git cannot tell which catalogs the change moved', async () => {
    await withRepo({ 'App/L.xcstrings': gaps }, {}, async (dir) => {
      gitIn(dir, 'mv', 'App/L.xcstrings', 'App/Moved.xcstrings')
      gitIn(dir, 'commit', '--quiet', '-m', 'move')
      // An index git cannot read: the diff fails, the base is still readable.
      writeFileSync(join(dir, '.git', 'index'), 'not an index')
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
      expect(await runAction(rt)).toBe(1)
      expectCaveat(seen, /could not tell which catalogs this change moved/)
    })
  })
})

describe('full mode with a base it cannot use', () => {
  it('warns that it dropped the new/pre-existing split', async () => {
    // Regression: only a log line said so, and a run that had lost the split
    // looked the same in the checks UI as one that never had a base.
    await withRepo({ 'App/L.xcstrings': '{ not json' }, { 'App/L.xcstrings': translated }, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, baseRef: 'main' })
      // The repair passes; it only loses the split.
      expect(await runAction(rt)).toBe(0)
      expect(seen.warnings.map((w) => w.message)).toEqual([
        expect.stringMatching(
          /^could not read 1 catalog file\(s\) at [0-9a-f]{40}, .* -- reporting every issue without marking which are new$/,
        ),
      ])
      expect(seen.infos.join('\n')).not.toContain('could not read')
      // There is no comparison left to call approximate, but the comment and
      // the summary say why there is none.
      for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
        expect(surface).not.toContain('Approximate comparison')
        expect(surface).toMatch(/> ⚠️ \*\*No base comparison:\*\* could not read 1 catalog file\(s\) at /)
      }
    })
  })

  it('does not call a comparison it dropped approximate', async () => {
    // Regression: no merge base put an "Approximate comparison: ... compares
    // against the tip" caveat on the run before the base turned out to be
    // unreadable, so the comment qualified a comparison it never made.
    await withRepo(
      { 'App/L.xcstrings': '{ not json' },
      { 'App/L.xcstrings': translated },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, baseRef: 'main' })
        expect(await runAction(rt)).toBe(0)
        expect(seen.warnings.map((w) => w.message)).toEqual([
          expect.stringMatching(/^could not read 1 catalog file\(s\) at main, /),
        ])
        for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
          expect(surface).not.toContain('Approximate comparison')
          expect(surface).not.toContain('no merge base')
          expect(surface).toContain('**No base comparison:** could not read 1 catalog file(s) at main')
        }
      },
      { unrelated: true },
    )
  })

  it('and still stops in ratchet mode', async () => {
    await withRepo({ 'App/L.xcstrings': translated }, {}, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'no-such-branch' })
      expect(await runAction(rt)).toBe(2)
      expect(seen.failed.join('\n')).toMatch(/^Ratchet mode could not resolve the base branch/)
      expect(seen.warnings).toEqual([])
    })
  })
})

describe('annotations', () => {
  /** `count` keys with no German, and one that has it so German is a target. */
  function backlog(count: number, extra: Record<string, unknown> = {}): string {
    const strings: Record<string, unknown> = {
      ok_translated: {
        localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK') },
      },
    }
    for (let i = 0; i < count; i++) {
      const key = `a_backlog_${String(i).padStart(2, '0')}`
      strings[key] = { localizations: { en: unit('translated', key) } }
    }
    return catalog({ ...strings, ...extra })
  }
  const newGap = { z_new_pay_button: { localizations: { en: unit('translated', 'Pay') } } }
  const errorTitles = (seen: Recorded) =>
    seen.errors.filter((a) => a.properties?.file).map((a) => a.properties?.title)

  it('annotates the issue that blocks in ratchet mode, not the backlog ahead of it', async () => {
    await withRepo(
      { 'App/Localizable.xcstrings': backlog(25) },
      { 'App/Localizable.xcstrings': backlog(25, newGap) },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(1)
        // The comment calls the backlog "not introduced by this change"; the
        // checks UI must not file it as the reason the step failed.
        expect(errorTitles(seen)).toEqual(['Missing translation: z_new_pay_button'])
      },
    )
  })

  it('shows no error annotations on a passing ratchet run with a backlog', async () => {
    await withRepo(
      { 'App/Localizable.xcstrings': backlog(3) },
      { 'App/Localizable.xcstrings': backlog(3) },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(0)
        expect(seen.errors).toEqual([])
        // The counts are still the whole truth; only the annotations narrow.
        expect(seen.outputs['warning-count']).toBe('3')
        expect(seen.outputs['pre-existing-count']).toBe('3')
      },
    )
  })

  it('still annotates the backlog as errors in full mode, where it blocks', async () => {
    await withRepo(
      { 'App/Localizable.xcstrings': backlog(3) },
      { 'App/Localizable.xcstrings': backlog(3, newGap) },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, baseRef: 'main' })
        expect(await runAction(rt)).toBe(1)
        expect(errorTitles(seen)).toEqual([
          'Missing translation: a_backlog_00',
          'Missing translation: a_backlog_01',
          'Missing translation: a_backlog_02',
          'Missing translation: z_new_pay_button',
        ])
      },
    )
  })

  describe('leave room for the line that ends the step', () => {
    // GitHub keeps ten annotations of each level per step and drops the rest.
    // setFailed is an error annotation and the fail: false summary a warning
    // one, and each is the only line that says why the step ended -- so it
    // must not be the eleventh.
    const missing = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `m_${String(i).padStart(2, '0')}`,
          { localizations: { en: unit('translated', 'M') } },
        ]),
      )
    const review = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `r_${String(i).padStart(2, '0')}`,
          { localizations: { en: unit('translated', 'R'), de: unit('needs_review', 'R') } },
        ]),
      )

    it('keeps an error slot for setFailed', async () => {
      await withProject({ 'App/L.xcstrings': backlog(12) }, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir })
        expect(await runAction(rt)).toBe(1)
        expect(errorTitles(seen)).toHaveLength(9)
        expect(seen.errors).toHaveLength(10)
        expect(seen.errors.at(-1)?.message).toMatch(/12 localization issues found/)
        // The reports say how many were left out, and count the one moved aside.
        expect(seen.comments[0]).toContain('3 annotations not shown inline')
        expect(seen.infos).toContain('+ 3 more — see the job summary')
      })
    })

    it('keeps a warning slot for the fail: false summary', async () => {
      await withProject(
        { 'App/L.xcstrings': catalog({ ...missing(1), ...review(12) }) },
        async (dir) => {
          const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { fail: 'false' } })
          expect(await runAction(rt)).toBe(0)
          expect(seen.warnings).toHaveLength(10)
          expect(seen.warnings.at(-1)?.message).toMatch(/not blocking/)
          // Errors are not squeezed when nothing else will claim an error slot.
          expect(seen.errors).toHaveLength(1)
        },
      )
    })

    it('counts a warning the check already raised against the cap', async () => {
      // Regression: the approximate-base warning took a slot before any issue
      // was annotated, so the fail: false summary came out eleventh.
      await withRepo(
        { 'App/L.xcstrings': catalog({ ...missing(1), ...review(1) }) },
        // Warnings are annotated when this change added them.
        { 'App/L.xcstrings': catalog({ ...missing(1), ...review(13) }) },
        async (dir) => {
          const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { fail: 'false' }, baseRef: 'main' })
          expect(await runAction(rt)).toBe(0)
          expect(seen.warnings[0]?.message).toMatch(/tip of main/)
          expect(seen.warnings).toHaveLength(10)
          expect(seen.warnings.at(-1)?.message).toMatch(/not blocking/)
          // 12 new needs_review and 12 new duplicate source strings, 8 shown:
          // the comment counts the rest, the one moved aside included.
          expect(issueAnnotations(seen)).toHaveLength(8 + 1)
          expect(seen.comments[0]).toContain('16 annotations not shown inline')
        },
        { unrelated: true },
      )
    })

    it('posts the comment after the closing line, so its warning cannot take that slot', async () => {
      await withProject(
        { 'App/L.xcstrings': catalog({ ...missing(1), ...review(12) }) },
        async (dir) => {
          const fake = fakeRuntime({
            cwd: dir,
            inputs: { fail: 'false' },
            postComment: async () => fake.rt.warning('Could not post the comment: boom'),
          })
          expect(await runAction(fake.rt)).toBe(0)
          expect(fake.seen.warnings[9]?.message).toMatch(/not blocking/)
          expect(fake.seen.warnings[10]?.message).toMatch(/Could not post/)
        },
      )
    })

    it('reserves nothing on a passing run', async () => {
      await withProject({ 'App/L.xcstrings': catalog(review(12)) }, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir })
        expect(await runAction(rt)).toBe(0)
        expect(seen.warnings).toHaveLength(10)
        expect(seen.errors).toEqual([])
      })
    })

    it('caps unreadable-catalog annotations the same way', async () => {
      const broken = Object.fromEntries(
        Array.from({ length: 11 }, (_, i) => [`App/Bad${i}.xcstrings`, '{ not json']),
      )
      await withProject(broken, async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir })
        expect(await runAction(rt)).toBe(2)
        expect(seen.errors).toHaveLength(10)
        expect(seen.errors.at(-1)?.message).toMatch(/Could not read 11 catalog file/)
        expect(seen.infos.join('\n')).toMatch(/\+ 2 more/)
        // The summary is the full list, so nothing is lost by the cap.
        expect(seen.summaries[0]!.match(/Bad\d+\.xcstrings/g)).toHaveLength(11)
      })
    })
  })

  it('still annotates a new warning in ratchet mode', async () => {
    const review = {
      z_review: {
        localizations: { en: unit('translated', 'Later'), de: unit('needs_review', 'Später') },
      },
    }
    await withRepo(
      { 'App/Localizable.xcstrings': backlog(2) },
      { 'App/Localizable.xcstrings': backlog(2, review) },
      async (dir) => {
        const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(0)
        expect(seen.errors).toEqual([])
        expect(issueAnnotations(seen).map((a) => a.properties?.title)).toEqual([
          'Translation needs review: z_review',
        ])
      },
    )
  })
})

describe('a matched file the scan does not check', () => {
  it('is annotated, without calling anything about the comparison into question', async () => {
    // Regression: the scan's warning reached only lint()'s onNotice, so the
    // step said nothing about an English.lproj it skipped.
    const files = {
      'App/English.lproj/L.strings': '"hello" = "Hello";\n',
      'App/en.lproj/L.strings': '"hello" = "Hello";\n',
      'App/de.lproj/L.strings': '"hello" = "Hallo";\n',
    }
    await withRepo(files, files, async (dir) => {
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
      expect(await runAction(rt)).toBe(0)
      expect(seen.warnings.map((w) => w.message)).toEqual([
        expect.stringMatching(/^App\/English\.lproj\/L\.strings is not checked: /),
      ])
      for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
        expect(surface).not.toContain('Approximate comparison')
        expect(surface).not.toContain('is not checked')
      }
    })
  })
})

describe('a threshold in ratchet mode', () => {
  const strings = catalog({
    ok: { localizations: { en: unit('translated', 'OK'), de: unit('translated', 'OK') } },
    old_gap: { localizations: { en: unit('translated', 'Old') } },
  })

  it('warns that it is not applied, without calling the comparison approximate', async () => {
    // Regression: the warning went through the hook that carries the base
    // caveats, so the comment and the summary printed "Approximate
    // comparison: threshold 90% is not applied" over an exact comparison.
    await withRepo({ 'App/L.xcstrings': strings }, { 'App/L.xcstrings': strings }, async (dir) => {
      const { rt, seen } = fakeRuntime({
        cwd: dir,
        inputs: { mode: 'ratchet', threshold: '90' },
        baseRef: 'main',
      })
      expect(await runAction(rt)).toBe(0)
      expect(seen.warnings.map((w) => w.message)).toEqual([
        expect.stringMatching(/^threshold 90% is not applied in ratchet mode/),
      ])
      for (const surface of [seen.comments[0]!, seen.summaries[0]!]) {
        expect(surface).not.toContain('Approximate comparison')
      }
    })
  })

  it.each([
    ['an explicit 100', '100', ['threshold 100% is not applied in ratchet mode']],
    ['no threshold', undefined, []],
    ['an empty one, which is no threshold', '', []],
  ])('warns about %s accordingly', async (_, threshold, expected) => {
    // Regression: action.yml defaulted the input to '100', so `threshold: 100`
    // looked like no threshold and was never warned about.
    await withRepo({ 'App/L.xcstrings': strings }, { 'App/L.xcstrings': strings }, async (dir) => {
      const inputs = { mode: 'ratchet', ...(threshold === undefined ? {} : { threshold }) }
      const { rt, seen } = fakeRuntime({ cwd: dir, inputs, baseRef: 'main' })
      expect(await runAction(rt)).toBe(0)
      expect(seen.warnings.map((w) => w.message.split(',')[0])).toEqual(expected)
    })
  })
})

describe('the log', () => {
  const weightless = /[\s\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}]/gu

  /**
   * Whether the runner could read `line` as a workflow command, erring wide:
   * `::` first or `##[` anywhere, once what a culture-sensitive .NET
   * comparison skips -- whitespace, zero-width characters -- is taken out.
   */
  const commandLike = (line: string): boolean => {
    const weighty = line.replace(weightless, '')
    return weighty.startsWith('::') || weighty.includes('##[')
  }

  describe('inertLine', () => {
    it.each([
      ['a line break', 'App/x\n::error::forged'],
      ['a carriage return', 'App/x\r::error::forged'],
      ['CRLF', 'App/x\r\n::error::forged'],
      ['a Unicode line separator', 'App/x\u2028::error::forged'],
      ['a leading command', '::error::forged/de.lproj/L.strings is a symlink'],
      ['leading whitespace', ' \t::warning::forged'],
      ['a leading soft hyphen', '\u00ad::error::forged'],
      ['a leading zero-width space', '\u200b::stop-commands::zzz'],
      ['the old syntax', 'App/##[error]forged/x.strings is a symlink'],
      ['the old syntax split by weightless characters', 'App/#\u200b#\u00ad[error]forged'],
    ])('makes %s inert', (_, message) => {
      const line = inertLine(message)
      expect(line).not.toMatch(/[\r\n\u0085\u2028\u2029]/)
      expect(commandLike(line), line).toBe(false)
    })

    it('leaves an ordinary line as it was', () => {
      for (const message of ['No localization issues across 2 files.', '+ 3 more — see the job summary']) {
        expect(inertLine(message)).toBe(message)
      }
    })
  })

  it('keeps the lines of a summary printed to the log, each one inert', () => {
    const text = inertText('## 🌍 xcstrings-lint\n```\n::error::x\n##[warning]y\r\n  ::set-output name=a::b\n```')
    expect(text.split('\n')).toHaveLength(6)
    expect(text.split('\n').filter(commandLike)).toEqual([])
    expect(text.split('\n')[0]).toBe('## 🌍 xcstrings-lint')
  })

  it('leaves annotations and the debug log to @actions/core, which escapes them', () => {
    // Only core.info writes its message raw. The others put it after their own
    // command with CR and LF escaped, so a hostile message stays on one line
    // whose command is theirs.
    const written: string[] = []
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk))
      return true
    })
    try {
      const hostile = 'x\n::error::forged\r::stop-commands::zzz'
      core.warning(hostile, { title: hostile, file: `App/${hostile}.strings` })
      core.error(hostile, { title: hostile, file: `App/${hostile}.strings` })
      core.debug(hostile)
    } finally {
      stdout.mockRestore()
    }
    const lines = written.join('').split(/\r?\n/).filter((line) => line !== '')
    expect(lines.map((line) => line.split(/[ :]/, 3)[2])).toEqual(['warning', 'error', 'debug'])
  })

  it('writes every notice as one inert line', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    const lint = rt.lint
    rt.lint = (inputs, hooks) => {
      hooks.onNotice('App/x\n::error title=Forged::from a file name\n::stop-commands::zzz\n.strings')
      hooks.onNotice('::warning::forged/de.lproj/L.strings is a symlink to a file that does not exist')
      return lint(inputs, hooks)
    }
    expect(await runAction(rt)).toBe(0)
    expect(seen.infos.slice(0, 2)).toEqual([
      'App/x ::error title=Forged::from a file name ::stop-commands::zzz .strings',
      '\\::warning::forged/de.lproj/L.strings is a symlink to a file that does not exist',
    ])
    expect(seen.infos.filter(commandLike)).toEqual([])
  })

  it('never lets a file name in the checkout start a workflow command', async () => {
    // Regression: a pull request could name a file `x\n::error::...`, and the
    // stray-file and symlink notices wrote it to stdout raw -- posting forged
    // annotations and, with ::stop-commands::, hiding every real one after.
    await withProject(
      {
        'App/en.lproj/Localizable.strings': '"a" = "A";\n"missing" = "M";\n',
        'App/de.lproj/Localizable.strings': '"a" = "A";\n',
        'App/x\n::error title=Forged::from a file name\n::stop-commands::zzz\n.strings': '',
        'App/##[warning]old/x.strings': '',
      },
      async (dir) => {
        symlinkSync('nowhere.strings', join(dir, 'App/de.lproj/y\n::warning title=Forged::from a symlink\n.strings'))
        mkdirSync(join(dir, '::error::lead/de.lproj'), { recursive: true })
        symlinkSync('nowhere.strings', join(dir, '::error::lead/de.lproj/L.strings'))

        const { rt, seen } = fakeRuntime({ cwd: dir })
        expect(await runAction(rt)).toBe(1)
        const notices = seen.infos.filter((line) => /not checked|symlink/.test(line))
        expect(notices).toHaveLength(3)
        expect(notices.join('\n')).toContain('::stop-commands::zzz')
        expect(seen.infos.filter(commandLike)).toEqual([])
        // The real annotation is still the only one.
        expect(issueAnnotations(seen).map((a) => a.properties?.title)).toEqual(['Missing translation: missing'])
      },
    )
  })
})
