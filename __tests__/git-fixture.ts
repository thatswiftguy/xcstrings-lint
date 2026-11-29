import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Throwaway repositories for the tests that need real git: the base-branch
 * comparison reads through `git ls-tree` and `git cat-file`, so faking git
 * would test the fake.
 */

/** Path -> contents. A value of `{ link }` writes a symlink instead. */
export type Files = Record<string, string | { link: string }>

/** A temporary directory, removed after the body runs. */
export function withTempDir(body: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-'))
  try {
    body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function writeFiles(dir: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(dirname(full), { recursive: true })
    rmSync(full, { force: true })
    if (typeof content === 'string') writeFileSync(full, content)
    else symlinkSync(content.link, full)
  }
}

/** Run git and return its trimmed output. Throws, with git's stderr, on failure. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** A new repository on `main`, independent of the machine's git config. */
export function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '--quiet', '--initial-branch=main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  git(dir, 'config', 'core.symlinks', 'true')
}

/** Write files, stage everything and commit. Returns the new commit. */
export function commit(dir: string, files: Files, message = 'commit'): string {
  writeFiles(dir, files)
  git(dir, 'add', '-A')
  git(dir, 'commit', '--quiet', '--allow-empty', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}

/**
 * The usual shape: `base` committed on `main`, then `head` on a `feature`
 * branch, which is left checked out.
 */
export function branchRepo(dir: string, base: Files, head: Files): void {
  initRepo(dir)
  commit(dir, base, 'base')
  git(dir, 'checkout', '--quiet', '-b', 'feature')
  commit(dir, head, 'head')
}

export const catalog = (strings: Record<string, unknown>): string =>
  JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' })

export const unit = (state: string, value: string) => ({ stringUnit: { state, value } })

let values = 0

/**
 * A key translated into every language given. Every value is distinct, so no
 * two keys built with this look like duplicate translations of each other.
 */
export const translated = (...languages: string[]) => {
  values += 1
  return {
    localizations: Object.fromEntries(
      languages.map((language) => [language, unit('translated', `${language} ${values}`)]),
    ),
  }
}
