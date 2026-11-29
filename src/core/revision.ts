import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import fastGlob from 'fast-glob'
import { ALWAYS_IGNORED, ConfigError, pathGlobs, type ResolvedConfig } from './config.js'
import { CatalogParseError } from './types.js'

/**
 * A set of files at one revision.
 *
 * Reading the base branch must not touch the working tree, so file access sits
 * behind this interface: one implementation asks git, the other reads from
 * disk, and the scanner is shared.
 *
 * The two have to agree on what a file is, or the comparison is between two
 * different sets. A symlink is listed under its own path when it leads to a
 * regular file inside the repository -- that is where the build sees it, and
 * for an `.lproj` file the link's directory is what names the language -- and
 * is left out on both sides otherwise. A submodule is not a file.
 */
export interface RevisionFiles {
  /** Repo-relative POSIX paths of every file at this revision. */
  list: () => string[]
  /**
   * The contents of a file list() returned. Throws when it cannot be read:
   * the file is known to exist, so a failure is never "absent" -- treating it
   * that way skipped the catalog and reported everything in it as translated,
   * or, on the base side, as new. Undefined only when the revision has nothing
   * to compare by design: a Git LFS pointer on the base side whose object this
   * clone does not have.
   */
  read: (path: string) => Buffer | undefined
  /**
   * Where a listed symlink leads, as a path in list()'s terms; undefined for a
   * regular file. Lets the scanner check a catalog that is linked into several
   * targets once, instead of reporting everything in it once per link.
   */
  linkTarget?: (path: string) => string | undefined
  /** Human-readable name for messages, e.g. `origin/main`. */
  label: string
}

export interface RevisionOptions {
  onNotice?: ((message: string) => void) | undefined
}

export function workingTreeFiles(
  cwd: string,
  config: ResolvedConfig,
  options: RevisionOptions = {},
): RevisionFiles {
  const links = new Map<string, string>()
  return {
    label: 'the working tree',
    list: () => {
      const found = fastGlob.sync(pathGlobs(config).include, {
        cwd,
        dot: true,
        // Directories and symlinks are told apart below rather than dropped
        // here: a symlinked catalog is still a catalog the app ships.
        onlyFiles: false,
        followSymbolicLinks: false,
        objectMode: true,
        // Only vendored directories are pruned during the walk. Everything the
        // user excludes is left to the path filter in scan(), which is also
        // what filters the base branch's list, so both sides agree by
        // construction rather than by two matchers happening to concur.
        ignore: [...ALWAYS_IGNORED],
      })

      const repository = workingTreeRoot(cwd)
      const files = new Set<string>()
      links.clear()
      for (const entry of found) {
        // fast-glob echoes a pattern's leading `./` onto what it returns. The
        // patterns have it stripped already; this keeps the promise above even
        // so, because paths from git never have one, and a catalog's path is
        // its identity when the two sides are compared.
        const path = posix.normalize(entry.path)
        if (!repository.contains(path)) {
          throw new ConfigError(
            `"paths" matched ${path}, which is outside the repository. ` +
              'Globs must only match files inside the checkout.',
          )
        }
        if (entry.dirent.isSymbolicLink()) {
          const target = repository.resolveLink(path, options.onNotice)
          if (target === undefined) continue
          links.set(path, target)
        } else if (!entry.dirent.isFile()) {
          continue
        }
        files.add(path)
      }
      return [...files]
    },
    read: (path) => readFileSync(join(cwd, path)),
    linkTarget: (path) => links.get(path),
  }
}

function workingTreeRoot(cwd: string) {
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

  return {
    /**
     * Whether a path the walk returned is really inside the repository.
     *
     * Checked on the paths, not on the globs. Brace expansion can spell `..`
     * without ever writing the segment, and a glob that starts in a committed
     * symlink to a directory elsewhere walks straight out of the checkout --
     * the walk only declines to follow links it meets on the way down.
     */
    contains: (path: string): boolean =>
      path !== '..' &&
      !path.startsWith('../') &&
      !posix.isAbsolute(path) &&
      isWithin(root, realDirectory(posix.dirname(path))),

    /**
     * Where a symlink leads, repo-relative, when that is a regular file inside
     * the repository -- the same rule `followLink` applies to the base.
     */
    resolveLink: (path: string, onNotice: RevisionOptions['onNotice']): string | undefined => {
      let real: string
      try {
        real = realpathSync(join(root, path))
      } catch {
        onNotice?.(`${path} is a symlink to a file that does not exist; skipping it`)
        return undefined
      }
      // Never read through a link out of the checkout: on a pull request it
      // could point at anything on the runner.
      if (!isWithin(root, real)) {
        onNotice?.(`${path} is a symlink to a file outside the repository; skipping it`)
        return undefined
      }
      // A link to a directory is a directory, which is not a catalog.
      if (!statSync(real).isFile()) return undefined
      return relative(root, real).split(sep).join('/')
    },
  }
}

function isWithin(root: string, real: string): boolean {
  const fromRoot = relative(root, real)
  if (fromRoot === '') return true
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

const LFS_POINTER = Buffer.from('version https://git-lfs.github.com/spec/')

/** Whether a file is a Git LFS pointer rather than the content it stands for. */
export function isLfsPointer(content: Buffer): boolean {
  return content.subarray(0, LFS_POINTER.length).equals(LFS_POINTER)
}

export interface GitRevisionOptions extends RevisionOptions {
  /** Fetch a submodule commit this clone does not have. On in CI, off locally. */
  allowFetch?: boolean
  /** Paths to leave out of the listing: see `sparseCheckoutExclusions`. */
  exclude?: ((path: string) => boolean) | undefined
  /**
   * For a submodule this clone cannot read at the base, whose catalogs are
   * then compared as if they were new: the comparison is only approximate,
   * which the reader should see rather than find in a log. Falls back to
   * `onNotice`.
   */
  onWarning?: ((message: string) => void) | undefined
  /**
   * A base file that is a Git LFS pointer this clone cannot smudge, so every
   * issue in it is new. Called once per file, so that the caller can say it
   * once for all of them -- see `lfsPointers`. Without it, each one gets a
   * notice.
   */
  onLfsPointer?: ((path: string) => void) | undefined
}

/**
 * Paths a sparse checkout keeps out of the working tree, or undefined when the
 * checkout is not sparse.
 *
 * The working tree only has what the checkout put there, while `git ls-tree`
 * lists the whole repository. Without this, every catalog outside the cone was
 * on the base side only: its issues were credited as "fixed by this change",
 * and its languages became targets for the catalogs that were checked out.
 *
 * Only skip-worktree entries count. A path missing from the index altogether
 * is a file this change deleted, and its issues really are fixed.
 */
export function sparseCheckoutExclusions(cwd: string): Set<string> | undefined {
  if (git(['config', '--bool', 'core.sparseCheckout'], cwd) !== 'true') return undefined
  let out: string
  try {
    out = execFileSync('git', ['ls-files', '-t', '-z'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: Infinity,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return undefined
  }
  const excluded = new Set<string>()
  for (const record of out.split('\0')) {
    // `S <path>`: in the index, deliberately not in the working tree.
    if (record.startsWith('S ')) excluded.add(record.slice(2))
  }
  return excluded
}

export function gitRevisionFiles(
  revision: string,
  cwd: string,
  options: GitRevisionOptions = {},
): RevisionFiles {
  let index: Map<string, RevisionFile> | undefined
  const files = (): Map<string, RevisionFile> =>
    (index ??= indexRevision(revision, cwd, options))

  return {
    label: revision,
    list: () => [...files().keys()],
    read: (path) => {
      const file = files().get(path) ?? { dir: cwd, revision, path }
      let content: Buffer
      try {
        // --filters applies the smudge filter (Git LFS) and line-ending
        // conversion, exactly as checking the file out would. `git show` gave
        // the raw blob: for an LFS-tracked catalog that is the pointer, which
        // failed every pull request as "invalid JSON". `./` resolves the path
        // from `cwd`, as ls-tree lists it, rather than from the repository
        // root. No size cap: the working tree has none either.
        content = execFileSync('git', ['cat-file', '--filters', `${file.revision}:./${file.path}`], {
          cwd: file.dir,
          maxBuffer: Infinity,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        throw new CatalogParseError(path, `could not read this file at ${revision}: ${gitFailure(error)}`)
      }
      if (isLfsPointer(content)) {
        if (options.onLfsPointer) options.onLfsPointer(path)
        else options.onNotice?.(lfsPointers([path], revision))
        return undefined
      }
      return content
    },
    linkTarget: (path) => files().get(path)?.target,
  }
}

/** What to say about base files that are Git LFS pointers this clone cannot smudge. */
export function lfsPointers(paths: string[], revision: string): string {
  if (paths.length === 1) {
    return (
      `${paths[0]} is a Git LFS pointer at ${revision} and this clone cannot fetch its object, ` +
      'so there is nothing to compare it against: every issue in it is reported as new'
    )
  }
  const shown = paths.slice(0, 5).join(', ')
  const more = paths.length > 5 ? `, and ${paths.length - 5} more` : ''
  return (
    `${paths.length} catalog files are Git LFS pointers at ${revision} and this clone cannot ` +
    `fetch their objects (${shown}${more}), so there is nothing to compare them against: every ` +
    'issue in them is reported as new'
  )
}

/** A file at a revision, and where its content is. */
interface RevisionFile {
  /** Repository to read from: the checkout, or a submodule inside it. */
  dir: string
  /** Commit to read at. Inside a submodule, the one the base records for it. */
  revision: string
  /** Path to read, relative to `dir`. For a symlink, where it leads. */
  path: string
  /** Set for a symlink: where it leads, as a listed path. */
  target?: string
}

/** A symlink at a revision: the repository that has its blob, and the blob. */
interface Link {
  dir: string
  object: string
}

interface TreeEntry {
  mode: string
  /** `blob`, or `commit` for a submodule. */
  type: string
  object: string
}

const SYMLINK_MODE = '120000'
const MAX_LINK_HOPS = 8
const MAX_SUBMODULE_DEPTH = 8

/**
 * Every file at a revision, keyed by the path the working tree would have.
 *
 * `git ls-tree` lists a submodule as one entry, a commit, and none of its
 * files -- while the working tree walk goes straight into a checked-out
 * submodule and finds them. So every catalog in a submodule had no base
 * counterpart, every issue in it read as new, and ratchet blocked unrelated
 * pull requests on a vendored backlog. A checked-out submodule is therefore
 * listed at the commit the base records for it, recursively.
 */
function indexRevision(
  revision: string,
  cwd: string,
  options: GitRevisionOptions,
): Map<string, RevisionFile> {
  // A symlink holds its place in the listing as undefined until every file,
  // a submodule's included, is known: it may lead into one.
  const files = new Map<string, RevisionFile | undefined>()
  const links = new Map<string, Link>()

  const visit = (dir: string, commit: string, prefix: string, depth: number): void => {
    let tree: Map<string, TreeEntry>
    try {
      tree = listTree(commit, dir)
    } catch (error) {
      // Without a listing there is no base at all, which is the same as one
      // that could not be resolved: a warning in full mode, fatal in ratchet.
      // Inside a submodule, it is only that submodule that has no base.
      if (prefix === '') {
        throw new BaseRefError(`could not list the files at ${revision}: ${gitFailure(error)}`)
      }
      warnAbout(options)(
        `submodule ${prefix.slice(0, -1)}: could not list its files at ${abbreviate(commit)} ` +
          `(${gitFailure(error)}), so its catalogs are compared as if they were new`,
      )
      return
    }
    for (const [path, entry] of tree) {
      const listed = prefix + path
      if (options.exclude?.(listed)) continue
      if (entry.type === 'commit') {
        if (depth >= MAX_SUBMODULE_DEPTH) continue
        const checkout = submoduleAt(dir, path, entry.object, listed, options)
        if (checkout !== undefined) visit(checkout, entry.object, `${listed}/`, depth + 1)
        continue
      }
      if (entry.type !== 'blob') continue
      if (entry.mode === SYMLINK_MODE) {
        links.set(listed, { dir, object: entry.object })
        files.set(listed, undefined)
      } else {
        files.set(listed, { dir, revision: commit, path })
      }
    }
  }

  visit(cwd, revision, '', 0)

  const listing = new Map<string, RevisionFile>()
  for (const [listed, file] of files) {
    if (file !== undefined) {
      listing.set(listed, file)
      continue
    }
    const target = followLink(listed, files, links)
    const real = target === undefined ? undefined : files.get(target)
    // Read from wherever it leads, which may be another repository.
    if (target !== undefined && real !== undefined) listing.set(listed, { ...real, target })
  }
  return listing
}

/**
 * The checkout of a submodule, when it can be read at the commit the base
 * records for it.
 *
 * An uninitialised submodule is an empty directory in the working tree too, so
 * there is nothing to compare on either side. A commit this clone does not
 * have -- actions/checkout fetches submodules at depth 1 -- is fetched when
 * allowed. If it still cannot be had, the submodule is left out of the base:
 * its catalogs then count as new and stay gated, which is the safe direction.
 * Assuming they were unchanged would let a pull request that bumps the
 * submodule to a worse commit through unnoticed.
 */
function submoduleAt(
  dir: string,
  path: string,
  commit: string,
  listed: string,
  options: GitRevisionOptions,
): string | undefined {
  const checkout = join(dir, path)
  if (!existsSync(join(checkout, '.git'))) return undefined
  if (!hasCommit(checkout, commit) && options.allowFetch) fetchCommit(checkout, commit)
  if (hasCommit(checkout, commit)) return checkout
  warnAbout(options)(
    `submodule ${listed}: commit ${abbreviate(commit)}, which the base records for it, is not in this ` +
      'clone, so its catalogs are compared as if they were new. Fetch the submodule with its history ' +
      '(fetch-depth: 0) for an exact comparison.',
  )
  return undefined
}

/** `onWarning`, or `onNotice` for a caller that does not hear warnings apart. */
function warnAbout(options: GitRevisionOptions): (message: string) => void {
  return (message) => (options.onWarning ?? options.onNotice)?.(message)
}

function hasCommit(cwd: string, commit: string): boolean {
  return git(['cat-file', '-e', `${commit}^{commit}`], cwd) !== undefined
}

/**
 * Fetch one commit by its id. In a shallow clone, just that commit; a full
 * clone negotiates against what it has, transfers only what is missing, and
 * stays a full clone.
 */
function fetchCommit(cwd: string, commit: string): void {
  if (!COMMIT_ID.test(commit)) return
  git(['fetch', '--no-tags', '--quiet', ...(isShallow(cwd) ? ['--depth=1'] : []), 'origin', commit], cwd)
}

/** A full or abbreviated commit id, SHA-1 or SHA-256. Never an option or a refspec. */
const COMMIT_ID = /^[0-9a-f]{4,64}$/i

/** Every entry of a revision's tree, by path relative to `cwd`. */
function listTree(revision: string, cwd: string): Map<string, TreeEntry> {
  const out = execFileSync('git', ['ls-tree', '-r', '-z', revision], {
    cwd,
    encoding: 'utf8',
    maxBuffer: Infinity,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const tree = new Map<string, TreeEntry>()
  for (const record of out.split('\0')) {
    // `<mode> SP <type> SP <object> TAB <path>`
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const [mode = '', type = '', object = ''] = record.slice(0, tab).split(' ')
    tree.set(record.slice(tab + 1), { mode, type, object })
  }
  return tree
}

/**
 * Where a symlink at a revision leads, when that is a regular file in the
 * listing. The base is never checked out, so its links are followed through
 * the listing itself, under the rule the working tree uses on disk: a link
 * that leaves the repository, dangles, or names a directory is not a catalog.
 * Its blob is the target, as text -- which `git show` used to hand to the
 * parser.
 *
 * Every component of the path is checked, as Node's realpath checks it on
 * disk: `ls-tree` lists a symlinked directory as one blob and nothing under
 * it, so a target that ran through one -- `../Link/Strings/L.xcstrings` --
 * was no entry at all, and the catalog went missing from the base alone.
 * Like realpath, each target is joined to its link's directory as text, `..`
 * included, and the walk starts again from the top.
 */
function followLink(
  path: string,
  files: Map<string, RevisionFile | undefined>,
  links: Map<string, Link>,
): string | undefined {
  let current = path
  for (let hop = 0; hop <= MAX_LINK_HOPS; hop++) {
    const parts = current.split('/')
    const at = parts.findIndex((_, i) => links.has(parts.slice(0, i + 1).join('/')))
    // No link left on the way: a file, or nothing a catalog can be.
    if (at === -1) return files.get(current) === undefined ? undefined : current
    const prefix = parts.slice(0, at + 1).join('/')
    const link = links.get(prefix)
    const target = link && git(['cat-file', 'blob', link.object], link.dir)
    if (!target || posix.isAbsolute(target)) return undefined
    current = posix.normalize(posix.join(posix.dirname(prefix), target, ...parts.slice(at + 1)))
    if (current === '..' || current.startsWith('../')) return undefined
  }
  return undefined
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

/** What to compare the working tree against, as the triggering event describes it. */
export interface BaseTarget {
  /**
   * A branch, compared through its merge base with HEAD: a pull request's or
   * a merge group's base branch, e.g. `main`.
   */
  branch?: string | undefined
  /**
   * A commit to compare against directly, with no merge base: the commit a
   * push replaced (`payload.before`), or the one a merge group was built on
   * (`merge_group.base_sha`). Tried before `branch`, which is the fallback
   * when this commit cannot be had.
   */
  commit?: string | undefined
  /**
   * The base tip a pull request event was computed against
   * (`pull_request.base.sha`). Used, instead of a merge base, only when HEAD
   * is the merge commit GitHub built on top of it -- the default checkout of
   * a pull request.
   */
  mergeParent?: string | undefined
  /**
   * Set, with nothing else, by a push that created its branch or tag: its
   * `before` is all zeros, so no commit came before it. Never a base; only
   * why there is none, which ratchet mode's error has to say.
   */
  createdByPush?: boolean | undefined
}

export interface BaseRevisionOptions {
  cwd: string
  base: BaseTarget
  /** Attempt a fetch when the ref is missing. On in CI, off locally. */
  allowFetch?: boolean
  onNotice?: ((message: string) => void) | undefined
  /**
   * For a comparison that is only approximate, which the user should see
   * rather than find in a log. Falls back to `onNotice`.
   */
  onWarning?: ((message: string) => void) | undefined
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
 * A commit the event names is the comparison as it stands. A push compares
 * against the commit it replaced -- after a force-push, a merge base would
 * attribute the whole rewritten branch to the push -- and a merge group
 * against the commit it was built on.
 *
 * A branch is compared through its merge base rather than its tip: comparing
 * against the tip attributes everything that landed on the base branch since
 * you branched to your change, in both directions, which is exactly the unfair
 * complaint this comparison exists to avoid.
 */
export function resolveBaseRevision(options: BaseRevisionOptions): BaseResolution {
  const { cwd, base, allowFetch = false, onNotice } = options

  if (base.commit) {
    const commit = loadCommit(cwd, base.commit, allowFetch, onNotice)
    if (commit) return { revision: commit }
    if (!base.branch) {
      // Not a branch, so neither "base branch" nor the fetch-depth hint fits:
      // a commit a force-push replaced is on no branch any more, and no
      // checkout depth brings it back.
      return {
        problem:
          `could not load commit ${abbreviate(base.commit)} to compare against. On a push this ` +
          'is the commit the branch was at before; after a force-push it may no longer exist.',
      }
    }
    onNotice?.(
      `could not load commit ${abbreviate(base.commit)}; comparing against the base branch ` +
        `"${base.branch}" instead`,
    )
  }

  // The default checkout of a pull request is the merge commit GitHub built
  // on the base tip the event names, and that tip *is* the comparison. It is
  // exact in a depth-1 clone, where no merge base can be found, and still
  // right on a re-run after the base branch has moved on -- where comparing
  // against the current tip blamed the base's own changes on this pull
  // request, and credited it with the base's regressions as fixes.
  if (base.mergeParent && firstParentOfMerge(cwd) === base.mergeParent.toLowerCase()) {
    const commit = loadCommit(cwd, base.mergeParent, allowFetch, onNotice)
    if (commit) return { revision: commit }
  }

  if (!base.branch) return { problem: 'no base to compare against' }
  return resolveBranch(cwd, base.branch, allowFetch, onNotice, options.onWarning ?? onNotice)
}

/**
 * HEAD's first parent, when HEAD is a merge commit. Read from the raw commit,
 * because in a shallow clone the parents are grafted away and `HEAD^1` does
 * not resolve at all.
 */
function firstParentOfMerge(cwd: string): string | undefined {
  const raw = git(['cat-file', 'commit', 'HEAD'], cwd)
  if (!raw) return undefined
  const parents: string[] = []
  for (const line of raw.split('\n')) {
    if (line === '') break
    if (line.startsWith('parent ')) parents.push(line.slice('parent '.length).trim().toLowerCase())
  }
  return parents.length >= 2 ? parents[0] : undefined
}

/** A commit by its id, fetching just that commit when the clone lacks it. */
function loadCommit(
  cwd: string,
  commit: string,
  allowFetch: boolean,
  onNotice: BaseRevisionOptions['onNotice'],
): string | undefined {
  if (!COMMIT_ID.test(commit)) return undefined
  const verify = (): string | undefined =>
    git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], cwd) || undefined
  let resolved = verify()
  if (!resolved && allowFetch) {
    onNotice?.(`commit ${abbreviate(commit)} is not in this clone; fetching it`)
    fetchCommit(cwd, commit)
    resolved = verify()
  }
  return resolved
}

function abbreviate(commit: string): string {
  return commit.slice(0, 12)
}

/** How far to deepen a shallow clone, step by step, looking for a merge base. */
const DEEPEN_STEPS = [50, 250, 1000]

function resolveBranch(
  cwd: string,
  branch: string,
  allowFetch: boolean,
  onNotice: BaseRevisionOptions['onNotice'],
  onWarning: BaseRevisionOptions['onWarning'],
): BaseResolution {
  // Branch names cannot start with a dash; one that does would reach git as
  // an option.
  if (branch.startsWith('-')) return { problem: `"${branch}" is not a branch name` }

  const candidates = [`origin/${branch}`, branch, `refs/remotes/origin/${branch}`]
  const verify = (ref: string): boolean =>
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd) !== undefined
  const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`
  const shallow = isShallow(cwd)

  let resolved = candidates.find(verify)

  if (!resolved && allowFetch) {
    onNotice?.(`base branch "${branch}" is not in this clone; fetching it`)
    // In a shallow clone HEAD's own history stops at the graft, so the base
    // branch's entire history would still not reach a merge base -- it was a
    // full clone's worth of download for nothing. Fetch a slice, and deepen
    // both sides together below when that is not enough. A full clone
    // negotiates against what it has and only transfers what is missing.
    const depth = shallow ? [`--depth=${DEEPEN_STEPS[0]}`] : []
    git(['fetch', '--no-tags', '--quiet', ...depth, 'origin', refspec], cwd)
    resolved = candidates.find(verify)
  }

  if (!resolved) {
    return { problem: `could not resolve the base branch "${branch}".\n\n${FETCH_DEPTH_HINT}` }
  }

  let mergeBase = git(['merge-base', resolved, 'HEAD'], cwd)
  if (!mergeBase && shallow && allowFetch) mergeBase = deepenToMergeBase(cwd, resolved)
  if (mergeBase) return { revision: mergeBase }

  // Comparing against the tip is still far better than nothing, but it is not
  // what the report claims, so say so where people look -- not in the log.
  onWarning?.(
    `no merge base between ${resolved} and HEAD (likely a shallow clone), so this compares ` +
      `against the tip of ${resolved}: changes that landed there since this branch forked may ` +
      'be attributed to it, either way. Set fetch-depth: 0 for an exact comparison.',
  )
  return { revision: resolved }
}

function isShallow(cwd: string): boolean {
  return git(['rev-parse', '--is-shallow-repository'], cwd) === 'true'
}

/**
 * Deepen a shallow clone a bounded step at a time until HEAD and the base
 * branch meet. Both sides: the merge base is as far back as the older fork.
 *
 * Each side is asked for by commit id, in a fetch of its own. A refspec for
 * the base ref is no use: the ref is already up to date, so git leaves it out
 * of the request and deepens only HEAD -- a base branch that had moved more
 * than the first slice since the fork never reached it, and the run compared
 * against its tip. Separate fetches, because one naming both commits was
 * seen (git 2.54) to deepen the second by a single commit.
 */
function deepenToMergeBase(cwd: string, base: string): string | undefined {
  const head = git(['rev-parse', 'HEAD'], cwd)
  const tip = git(['rev-parse', `${base}^{commit}`], cwd)
  if (!head || !tip) return undefined
  for (const step of DEEPEN_STEPS) {
    const deepen = (commit: string): boolean =>
      git(['fetch', '--no-tags', '--quiet', `--deepen=${step}`, 'origin', commit], cwd) !== undefined
    // Both, even when the first fails: HEAD may be a commit only this clone
    // has, and the base alone can still reach the fork.
    const deepened = [deepen(head), deepen(tip)]
    if (!deepened.includes(true)) return undefined
    const mergeBase = git(['merge-base', base, 'HEAD'], cwd)
    if (mergeBase) return mergeBase
    if (!isShallow(cwd)) return undefined
  }
  return undefined
}
