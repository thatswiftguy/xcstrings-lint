import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ConfigError, parseConfig } from '../src/core/config.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * ncc copies every production dependency into dist/index.js, so a vulnerable
 * version ships to every consumer even though they never install it. Each
 * entry is the first version that fixes a high-severity advisory.
 */
const patched: Record<string, string> = {
  // Every Octokit call (the sticky comment) goes through undici.fetch.
  // GHSA-2m5v-pch6-74hx, GHSA-xjj6-f33q-929c, GHSA-qrxm-fqhp-jwvm and others.
  undici: '6.29.1',
  // GHSA-mrhx-c7xc-m3w5: unbounded issue accumulation on large arrays.
  zod: '4.6.6',
}

const parts = (version: string): number[] =>
  (version.match(/^(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number)

function atLeast(version: string, minimum: string): boolean {
  const have = parts(version)
  const want = parts(minimum)
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0
    const b = want[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

describe('production dependencies', () => {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { version?: string; dev?: boolean }>
  }

  for (const [name, minimum] of Object.entries(patched)) {
    it(`resolves every copy of ${name} to ${minimum} or later`, () => {
      const copies = Object.entries(lock.packages)
        .filter(([path, entry]) => path.endsWith(`node_modules/${name}`) && entry.dev !== true)
        .map(([path, entry]) => ({ path, version: entry.version ?? '' }))
      expect(copies.length).toBeGreaterThan(0)
      expect(copies.filter(({ version }) => !atLeast(version, minimum))).toEqual([])
    })
  }
})

describe('config errors keep their wording across zod versions', () => {
  const message = (text: string): string => {
    try {
      parseConfig(text)
    } catch (error) {
      if (error instanceof ConfigError) return error.message
      throw error
    }
    throw new Error('expected a ConfigError')
  }

  it('names a rejected value that is not a string by its type', () => {
    expect(message('pluralCoverage: 7')).toContain(
      "pluralCoverage: Invalid enum value. Expected 'error' | 'warn' | 'off', received number",
    )
  })

  it('lists every misspelled key at once', () => {
    expect(message('sourcelanguage: en\nfailon: [missing]')).toContain(
      "(root): Unrecognized key(s) in object: 'sourcelanguage', 'failon'",
    )
  })

  it('points a structural check listed in warnOn at its own option', () => {
    expect(message('warnOn: [missing, duplicateKeys]')).toContain(
      'warnOn.1: "duplicateKeys" is configured with the top-level "duplicateKeys:" option, not in warnOn',
    )
  })

  it('names the allowed values when a state class is misspelled', () => {
    expect(message('failOn: [mising]')).toContain(
      "failOn.0: Invalid enum value. Expected 'missing' | 'empty' | 'new' | 'needsReview' | 'stale', received 'mising'",
    )
  })
})
