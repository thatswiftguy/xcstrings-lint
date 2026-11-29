import { describe, expect, it } from 'vitest'
import { runAction } from '../src/action/run.js'
import { COMMENT_MARKER } from '../src/report/comment.js'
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
        const { rt } = fakeRuntime({ cwd: dir, inputs: { mode: 'ratchet' }, baseRef: 'main' })
        expect(await runAction(rt)).toBe(2)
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

  it('1 for an unexpected crash, with the stack in the log', async () => {
    const { rt, seen } = fakeRuntime({ cwd: CLEAN })
    rt.lint = () => {
      throw new TypeError('boom')
    }
    expect(await runAction(rt)).toBe(1)
    expect(seen.failed.join('\n')).toMatch(/TypeError: boom/)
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
