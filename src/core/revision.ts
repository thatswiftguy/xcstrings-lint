import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import fastGlob from 'fast-glob'
import { ALWAYS_IGNORED, ConfigError, pathGlobs, type ResolvedConfig } from './config.js'
import { CatalogParseError } from './types.js'

/**
 * A set of files at one revision.
 *
 * Reading the base branch must not touch the working tree, so file access sits
 * behind this interface: one implementation shells out to `git show`, the other
 * reads from disk, and the scanner is shared.
 */
export interface RevisionFiles {
  /** Repo-relative POSIX paths of every file at this revision. */
  list: () => string[]
  /**
   * The contents of a file list() returned. Throws when it cannot be read:
   * the file is known to exist, so a failure is never "absent" -- treating it
   * that way skipped the catalog and reported everything in it as translated,
   * or, on the base side, as new.
   */
  read: (path: string) => Buffer
  /** Human-readable name for messages, e.g. `origin/main`. */
  label: string
}

export function workingTreeFiles(cwd: string, config: ResolvedConfig): RevisionFiles {
  return {
    label: 'the working tree',
    list: () => {
      const found = fastGlob.sync(pathGlobs(config).include, {
        cwd,
        dot: true,
        onlyFiles: true,
        followSymbolicLinks: false,
        // Only vendored directories are pruned during the walk. Everything the
        // user excludes is left to the path filter in scan(), which is also
        // what filters the base branch's list, so both sides agree by
        // construction rather than by two matchers happening to concur.
        ignore: [...ALWAYS_IGNORED],
      })

      const inside = insideRepository(cwd)
      const files = new Set<string>()
      for (const match of found) {
        // fast-glob echoes a pattern's leading `./` onto what it returns. The
        // patterns have it stripped already; this keeps the promise above even
        // so, because paths from git never have one, and a catalog's path is
        // its identity when the two sides are compared.
        const path = posix.normalize(match)
        if (!inside(path)) {
          throw new ConfigError(
            `"paths" matched ${path}, which is outside the repository. ` +
              'Globs must only match files inside the checkout.',
          )
        }
        files.add(path)
      }
      return [...files]
    },
    read: (path) => readFileSync(join(cwd, path)),
  }
}

/**
 * A test for whether a path the walk returned is really inside the repository.
 *
 * Checked on the paths, not on the globs. Brace expansion can spell `..`
 * without ever writing the segment, and a glob that starts in a committed
 * symlink to a directory elsewhere walks straight out of the checkout -- the
 * walk only declines to follow links it meets on the way down.
 */
function insideRepository(cwd: string): (path: string) => boolean {
  const root = realpathSync(cwd)
  const realDirectories = new Map<string, string>()
  const realDirectory = (directory: string): string => {
    let real = realDirectories.get(directory)
    if (real === undefined) {
      real = realpathSync(join(root, directory))
      realDirectories.set(directory, real)
    }
    return real
  }
  return (path) =>
    path !== '..' &&
    !path.startsWith('../') &&
    !posix.isAbsolute(path) &&
    isWithin(root, realDirectory(posix.dirname(path)))
}

function isWithin(root: string, real: string): boolean {
  const fromRoot = relative(root, real)
  return fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot))
}

export function gitRevisionFiles(revision: string, cwd: string): RevisionFiles {
  return {
    label: revision,
    list: () => {
      const out = execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', revision], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      })
      return out.split('\0').filter((line) => line.length > 0)
    },
    read: (path) => {
      try {
        // `./` resolves the path from `cwd`, as ls-tree lists it, rather than
        // from the repository root. No size cap: the working tree has none, and
        // a base that silently fails to load reads as "every issue is new".
        return execFileSync('git', ['show', `${revision}:./${path}`], {
          cwd,
          maxBuffer: Infinity,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        throw new CatalogParseError(path, `could not read this file at ${revision}: ${gitFailure(error)}`)
      }
    },
  }
}

/** The useful part of a failed git command: its last line of stderr. */
function gitFailure(error: unknown): string {
  const { stderr, code, message } = error as { stderr?: unknown; code?: unknown; message?: unknown }
  const lines = String(stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  return lines[lines.length - 1] ?? (typeof code === 'string' ? code : String(message))
}

/** The base branch could not be resolved. Only fatal in `mode: ratchet`. */
export class BaseRefError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BaseRefError'
  }
}

const FETCH_DEPTH_HINT = [
  'Comparing against the base branch needs it in this clone.',
  'Add fetch-depth: 0 to your checkout step:',
  '',
  '    - uses: actions/checkout@v5',
  '      with:',
  '        fetch-depth: 0',
].join('\n')

function git(args: string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return undefined
  }
}

export interface BaseRevisionOptions {
  cwd: string
  /** Branch name, e.g. `main` -- typically GITHUB_BASE_REF. */
  baseRef: string
  /** Attempt a fetch when the ref is missing. On in CI, off locally. */
  allowFetch?: boolean
  onNotice?: ((message: string) => void) | undefined
}

export interface BaseResolution {
  revision?: string
  /**
   * Why there is no revision, phrased for a human. Returned rather than thrown
   * because whether it is fatal depends on the mode, and that is the caller's
   * call to make, not this function's.
   */
  problem?: string
}

/**
 * Resolve the revision to compare against.
 *
 * Prefers the merge base over the base tip: comparing against the tip
 * attributes everything that landed on the base branch since you branched to
 * your change, in both directions, which is exactly the unfair complaint this
 * comparison exists to avoid.
 */
export function resolveBaseRevision(options: BaseRevisionOptions): BaseResolution {
  const { cwd, baseRef, allowFetch = false, onNotice } = options
  if (!baseRef) return { problem: 'no base branch to compare against' }

  const candidates = [`origin/${baseRef}`, baseRef, `refs/remotes/origin/${baseRef}`]
  const verify = (ref: string): boolean =>
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd) !== undefined

  let resolved = candidates.find(verify)

  if (!resolved && allowFetch) {
    onNotice?.(`base ref "${baseRef}" is not in this clone; fetching it`)
    git(
      ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`],
      cwd,
    )
    resolved = candidates.find(verify)
  }

  if (!resolved) {
    return { problem: `could not resolve the base branch "${baseRef}".\n\n${FETCH_DEPTH_HINT}` }
  }

  const mergeBase = git(['merge-base', resolved, 'HEAD'], cwd)
  if (mergeBase) return { revision: mergeBase }

  // Shallow clones often have the branch tip but not enough history to find a
  // merge base. Comparing against the tip is still far better than nothing.
  onNotice?.(
    `no merge base between ${resolved} and HEAD (likely a shallow clone); ` +
      `comparing against ${resolved} directly. Set fetch-depth: 0 for an exact comparison.`,
  )
  return { revision: resolved }
}
