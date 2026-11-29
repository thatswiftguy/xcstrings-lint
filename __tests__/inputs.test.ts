import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { detectBaseRef, readInputs } from '../src/action/inputs.js'
import { ConfigError } from '../src/core/config.js'

const reader =
  (values: Record<string, string> = {}) =>
  (name: string): string =>
    values[name] ?? ''

describe('action inputs', () => {
  it('falls back to the documented defaults when nothing is set', () => {
    expect(readInputs(reader())).toEqual({
      configPath: '.xcstrings-lint.yml',
      configExplicit: false,
      mode: 'full',
      threshold: 100,
      thresholdExplicit: false,
      comment: true,
      annotations: true,
      fail: true,
    })
  })

  it('treats a named config path as explicit, so "not found" is fatal', () => {
    expect(readInputs(reader({ config: 'ci/lint.yml' }))).toMatchObject({
      configPath: 'ci/lint.yml',
      configExplicit: true,
    })
  })

  it('does not treat the default path as explicit', () => {
    expect(readInputs(reader({ config: '.xcstrings-lint.yml' })).configExplicit).toBe(false)
  })

  it('accepts the casings a workflow actually produces', () => {
    for (const raw of ['true', 'True', 'TRUE']) {
      expect(readInputs(reader({ comment: raw })).comment).toBe(true)
    }
    for (const raw of ['false', 'False', 'FALSE']) {
      expect(readInputs(reader({ comment: raw })).comment).toBe(false)
    }
  })

  it('rejects a boolean it cannot read, rather than guessing', () => {
    expect(() => readInputs(reader({ fail: 'yes' }))).toThrowError(ConfigError)
    expect(() => readInputs(reader({ fail: 'yes' }))).toThrowError(/fail must be true or false/)
  })

  it('accepts a threshold in range and rejects one outside it', () => {
    expect(readInputs(reader({ threshold: '80' })).threshold).toBe(80)
    expect(readInputs(reader({ threshold: '0' })).threshold).toBe(0)
    for (const raw of ['-1', '101', 'lots', 'NaN']) {
      expect(() => readInputs(reader({ threshold: raw }))).toThrowError(ConfigError)
    }
  })

  it('tells a threshold that was set, 100 included, from one that was not', () => {
    // Regression: action.yml defaulted the input to '100', so an explicit
    // `threshold: 100` in ratchet mode looked like no threshold at all.
    const read = (values: Record<string, string>) => {
      const { threshold, thresholdExplicit } = readInputs(reader(values))
      return { threshold, thresholdExplicit }
    }
    expect(read({ threshold: '100' })).toEqual({ threshold: 100, thresholdExplicit: true })
    expect(read({ threshold: '90' })).toEqual({ threshold: 90, thresholdExplicit: true })
    for (const unset of [{}, { threshold: '' }, { threshold: '  ' }]) {
      expect(read(unset)).toEqual({ threshold: 100, thresholdExplicit: false })
    }
  })

  it('gives the threshold no default in action.yml, which would hide that it was set', () => {
    const actionYml = join(dirname(fileURLToPath(import.meta.url)), '..', 'action.yml')
    const action = parseYaml(readFileSync(actionYml, 'utf8')) as {
      inputs: Record<string, { default?: unknown; description: string }>
    }
    const threshold = action.inputs.threshold
    expect(threshold).toBeDefined()
    expect(threshold).not.toHaveProperty('default')
    expect(threshold?.description).toContain('(mode: full only)')
  })

  it('reads both modes, and defaults to the full scan', () => {
    expect(readInputs(reader()).mode).toBe('full')
    expect(readInputs(reader({ mode: 'full' })).mode).toBe('full')
    expect(readInputs(reader({ mode: 'ratchet' })).mode).toBe('ratchet')
  })

  it('still accepts the old name for the full scan', () => {
    expect(readInputs(reader({ mode: 'absolute' })).mode).toBe('full')
  })

  it('rejects a mode it does not know', () => {
    expect(() => readInputs(reader({ mode: 'strict' }))).toThrowError(
      /mode must be "full" or "ratchet"/,
    )
  })
})

describe('finding a base to compare against', () => {
  const sha = (digit: string) => digit.repeat(40)

  it('prefers the pull request base branch', () => {
    expect(
      detectBaseRef({
        pullRequestBase: 'develop',
        environment: 'main',
        mergeGroupBase: 'refs/heads/release',
        pushBefore: 'abc123',
      }),
    ).toEqual({ branch: 'develop' })
  })

  it('carries the base commit a pull request event was computed against', () => {
    expect(detectBaseRef({ pullRequestBase: 'main', pullRequestBaseSha: sha('c') })).toEqual({
      branch: 'main',
      mergeParent: sha('c'),
    })
    expect(detectBaseRef({ environment: 'main', pullRequestBaseSha: sha('c') })).toEqual({
      branch: 'main',
      mergeParent: sha('c'),
    })
  })

  it('falls back to the environment, then to the previous push', () => {
    expect(detectBaseRef({ environment: 'main', pushBefore: 'abc123' })).toEqual({ branch: 'main' })
    // A push compares against the commit it replaced, not against a branch.
    expect(detectBaseRef({ pushBefore: 'abc123' })).toEqual({ commit: 'abc123' })
  })

  it('reads a merge group: the commit it was built on, and its branch as a fallback', () => {
    // A required check in a repository with a merge queue has to run on
    // merge_group too, and the payload has neither pull_request nor before.
    expect(
      detectBaseRef({ mergeGroupBase: 'refs/heads/main', mergeGroupBaseSha: sha('a') }),
    ).toEqual({ branch: 'main', commit: sha('a') })
    expect(detectBaseRef({ mergeGroupBase: 'refs/heads/main' })).toEqual({ branch: 'main' })
    expect(detectBaseRef({ mergeGroupBaseSha: sha('a') })).toEqual({ commit: sha('a') })
  })

  it('prefers a merge group over a push', () => {
    expect(
      detectBaseRef({ mergeGroupBase: 'refs/heads/main', pushBefore: sha('b') }),
    ).toEqual({ branch: 'main' })
  })

  it('compares nothing against the all-zero sha a brand new branch pushes, and says why', () => {
    // No commit or branch, so still no base: only the reason ratchet mode gives.
    expect(detectBaseRef({ pushBefore: '0000000000000000000000000000000000000000' })).toEqual({
      createdByPush: true,
    })
  })

  it('ignores payload values that are not what they should be', () => {
    expect(detectBaseRef({ pushBefore: 42, pullRequestBase: '', mergeGroupBaseSha: '--upload-pack=x' }))
      .toBeUndefined()
  })

  it('returns nothing when the event offers nothing', () => {
    expect(detectBaseRef({})).toBeUndefined()
  })
})
