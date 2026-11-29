import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectBaseRef } from '../src/action/inputs.js'
import { gitRevisionFiles, workingTreeFiles } from '../src/core/revision.js'
import { BaseRefError, exitCodeFor, lint } from '../src/lint.js'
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
} from './git-fixture.js'

/**
 * Reading the base branch the way a checkout would.
 *
 * The base is never checked out: it is listed with `git ls-tree` and read with
 * `git cat-file`. Everything a checkout does to a file on the way to disk --
 * resolving symlinks, smudging LFS pointers, recursing into submodules,
 * leaving out what a sparse checkout excludes -- has to happen here too, or
 * the two sides of the comparison are not the same files.
 */

const run = (cwd: string, options: Partial<Parameters<typeof lint>[0]> = {}) => {
  const notices: string[] = []
  const result = lint({
    cwd,
    configPath: '.xcstrings-lint.yml',
    onNotice: (message) => notices.push(message),
    ...options,
  })
  return { ...result, notices }
}

const gap = catalog({
  Hello: translated('en', 'de'),
  Bye: { localizations: { en: unit('translated', 'Bye') } },
})

const old = { old: { localizations: { en: unit('translated', 'Old') } } }
const added = { added: { localizations: { en: unit('translated', 'Added') } } }
const done = { done: { localizations: { en: unit('translated', 'Done'), de: unit('translated', 'Fertig') } } }

describe('a push compares against the commit it replaced', () => {
  /**
   * An origin whose main went from `before` (an old gap) to a commit adding a
   * new one, and a clone of it made the way actions/checkout makes one.
   */
  const withPush = (
    clone: { depth?: number; forcePushed?: boolean },
    body: (dir: string, before: string) => void,
  ) =>
    withTempDir((root) => {
      const source = join(root, 'source')
      const origin = join(root, 'origin.git')
      initRepo(source)
      let before = commit(source, { 'App/L.xcstrings': catalog({ ...done, ...old }) })
      const pushed = commit(source, { 'App/L.xcstrings': catalog({ ...done, ...old, ...added }) })
      git(root, 'clone', '--quiet', '--bare', source, origin)
      if (clone.forcePushed) {
        // Rewrite the pushed commit and force-push over it. The next push
        // event's `before` is then on no branch at all -- but still fetchable
        // by id, as GitHub serves it.
        before = pushed
        git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
        git(source, 'commit', '--quiet', '--amend', '-m', 'rewritten')
        git(source, 'push', '--quiet', '--force', origin, 'main')
      }
      const dir = join(root, 'clone')
      const depth = clone.depth ? [`--depth=${clone.depth}`] : []
      git(root, 'clone', '--quiet', ...depth, `file://${origin}`, dir)
      body(dir, before)
    })

  it('fetches that commit into a shallow clone and compares against it', () => {
    withPush({ depth: 1 }, (dir, before) => {
      // The default checkout has only the pushed commit.
      expect(() => git(dir, 'cat-file', '-e', `${before}^{commit}`)).toThrow()
      const result = run(dir, { mode: 'ratchet', base: { commit: before }, allowFetch: true })
      expect(result.report.comparedToBase).toBe(true)
      expect(result.report.blocking.map((i) => i.key)).toEqual(['added'])
      expect(result.report.preExisting.map((i) => i.key)).toEqual(['old'])
      // No merge base to find, so no shallow-clone advice either.
      expect(result.notices.join('\n')).not.toMatch(/fetch-depth|merge base/)
    })
  })

  it('compares against a force-pushed-away commit when the remote still serves it', () => {
    withPush({ forcePushed: true }, (dir, before) => {
      expect(() => git(dir, 'cat-file', '-e', `${before}^{commit}`)).toThrow()
      const result = run(dir, { mode: 'ratchet', base: { commit: before }, allowFetch: true })
      expect(result.report.comparedToBase).toBe(true)
      expect(result.report.newIssues).toEqual([])
    })
  })

  it('says the commit is gone, not that the checkout is too shallow, when it cannot be had', () => {
    withPush({}, (dir) => {
      const gone = 'f'.repeat(40)
      let thrown: unknown
      try {
        run(dir, { mode: 'ratchet', base: { commit: gone }, allowFetch: true })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(BaseRefError)
      const message = (thrown as BaseRefError).message
      expect(message).toMatch(/could not load commit ffffffffffff/)
      expect(message).not.toMatch(/fetch-depth|base branch/)

      // Full mode still checks everything; it just cannot mark what is new.
      const full = run(dir, { mode: 'full', base: { commit: gone }, allowFetch: true })
      expect(full.report.comparedToBase).toBe(false)
      expect(full.notices.join('\n')).toMatch(/could not load commit/)
    })
  })
})

describe('a pull request in a shallow clone', () => {
  const both = (en: string, de: string) => ({
    localizations: { en: unit('translated', en), de: unit('translated', de) },
  })
  const enOnly = (en: string) => ({ localizations: { en: unit('translated', en) } })

  interface Origin {
    root: string
    origin: string
    /** main's tip when the pull request event fired. */
    base: string
    /** The pull request's own commit. */
    head: string
    /** refs/pull/1/merge from that event: head merged into `base`. */
    staleMerge: string
    /** main's tip now. */
    moved: string
    /** The merge commit a fresh event would build, onto `moved`. */
    freshMerge: string
  }

  /**
   * A docs-only pull request whose merge commit was built on main's tip -- and
   * then main moved on: Goodbye got its German, and Hello lost it.
   */
  const withMovedBase = (body: (origin: Origin) => void) =>
    withTempDir((root) => {
      const source = join(root, 'source')
      initRepo(source)
      for (let i = 0; i < 30; i++) commit(source, { [`docs/${i}.md`]: `${i}\n` })
      const base = commit(source, {
        'App/L.xcstrings': catalog({ Hello: both('Hello', 'Hallo'), Goodbye: enOnly('Goodbye') }),
      })
      git(source, 'checkout', '--quiet', '-b', 'feature')
      const head = commit(source, { 'README.md': 'docs only\n' })
      const mergeInto = (target: string, ref: string): string => {
        git(source, 'checkout', '--quiet', '--detach', target)
        git(source, 'merge', '--quiet', '--no-ff', '--no-edit', 'feature')
        git(source, 'update-ref', ref, 'HEAD')
        return git(source, 'rev-parse', 'HEAD')
      }
      const staleMerge = mergeInto(base, 'refs/pull/1/merge')
      git(source, 'checkout', '--quiet', 'main')
      const moved = commit(source, {
        'App/L.xcstrings': catalog({ Hello: enOnly('Hello'), Goodbye: both('Goodbye', 'Tschüss') }),
      })
      const freshMerge = mergeInto(moved, 'refs/pull/2/merge')
      const origin = join(root, 'origin.git')
      git(root, 'clone', '--quiet', '--mirror', source, origin)
      body({ root, origin, base, head, staleMerge, moved, freshMerge })
    })

  /** A depth-1 checkout of one commit, the way actions/checkout makes it. */
  const checkout = (origin: Pick<Origin, 'root' | 'origin'>, commitId: string): string => {
    const dir = join(origin.root, `checkout-${commitId.slice(0, 8)}`)
    initRepo(dir)
    git(dir, 'remote', 'add', 'origin', `file://${origin.origin}`)
    git(dir, 'fetch', '--quiet', '--no-tags', '--depth=1', 'origin', `+${commitId}:refs/remotes/pull/checkout`)
    git(dir, 'checkout', '--quiet', '--detach', commitId)
    return dir
  }

  const event = (base: string) =>
    detectBaseRef({ pullRequestBase: 'main', pullRequestBaseSha: base })

  it('compares a re-run against the base its merge commit was built on', () => {
    withMovedBase((origin) => {
      const dir = checkout(origin, origin.staleMerge)
      const result = run(dir, { mode: 'ratchet', base: event(origin.base), allowFetch: true })
      // Against main's tip, Goodbye read as new and Hello as fixed by a
      // pull request that only touched the README.
      expect(result.report.newIssues).toEqual([])
      expect(result.report.fixed).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Goodbye', 'de']])
      expect(exitCodeFor(result)).toBe(0)
      // One commit fetched, not the base branch's whole history.
      expect(() => git(dir, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main')).toThrow()
    })
  })

  it('still compares a fresh run against the current base', () => {
    withMovedBase((origin) => {
      const dir = checkout(origin, origin.freshMerge)
      const result = run(dir, { mode: 'ratchet', base: event(origin.moved), allowFetch: true })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.fixed).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Hello', 'de']])
    })
  })

  it('deepens a checkout of the pull request head until it finds the merge base', () => {
    withMovedBase((origin) => {
      const dir = checkout(origin, origin.head)
      const warnings: string[] = []
      const result = run(dir, {
        mode: 'ratchet',
        base: event(origin.moved),
        allowFetch: true,
        onWarning: (message) => warnings.push(message),
      })
      expect(result.report.baseLabel).toBe(origin.base)
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Goodbye', 'de']])
      expect(warnings).toEqual([])
    })
  })

  it('deepens the base branch too when it moved on further than the first slice reaches', () => {
    // Regression: the deepening fetch named HEAD and a refspec for a base ref
    // that was already up to date, so git asked only for HEAD's history. The
    // base stayed 50 commits deep, no merge base turned up, and the run
    // compared against main's tip -- blaming this pull request for the
    // German that main gained after the fork.
    withTempDir((root) => {
      const source = join(root, 'source')
      initRepo(source)
      const strings = { Hello: both('Hello', 'Hallo'), Goodbye: enOnly('Goodbye') }
      const fork = commit(source, { 'App/L.xcstrings': catalog(strings) })
      git(source, 'checkout', '--quiet', '-b', 'feature')
      const head = commit(source, {
        'App/L.xcstrings': catalog({ ...strings, Welcome: both('Welcome', 'Willkommen') }),
      })
      git(source, 'checkout', '--quiet', 'main')
      commit(source, { 'App/L.xcstrings': catalog({ ...strings, Goodbye: both('Goodbye', 'Tschüss') }) })
      for (let i = 0; i < 60; i++) git(source, 'commit', '--quiet', '--allow-empty', '-m', `main ${i}`)
      const tip = git(source, 'rev-parse', 'main')
      const origin = join(root, 'origin.git')
      git(root, 'clone', '--quiet', '--mirror', source, origin)

      const dir = checkout({ root, origin }, head)
      const warnings: string[] = []
      const result = run(dir, {
        mode: 'ratchet',
        base: event(tip),
        allowFetch: true,
        onWarning: (message) => warnings.push(message),
      })
      expect(warnings).toEqual([])
      expect(result.report.baseLabel).toBe(fork)
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Goodbye', 'de']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('warns, rather than notes, when it can only compare against the tip', () => {
    withMovedBase((origin) => {
      const dir = checkout(origin, origin.head)
      git(dir, 'fetch', '--quiet', '--no-tags', '--depth=1', 'origin', '+refs/heads/main:refs/remotes/origin/main')
      const warnings: string[] = []
      const result = run(dir, {
        mode: 'ratchet',
        baseRef: 'main',
        onWarning: (message) => warnings.push(message),
      })
      expect(result.report.baseLabel).toBe('origin/main')
      expect(warnings).toEqual([expect.stringMatching(/compares against the tip of origin\/main/)])
      expect(result.notices.join('\n')).not.toMatch(/tip of/)
    })
  })
})

describe('a merge group compares against the commit it was built on', () => {
  const event = (dir: string) =>
    detectBaseRef({
      mergeGroupBase: 'refs/heads/main',
      mergeGroupBaseSha: git(dir, 'rev-parse', 'main'),
    })

  /** main with a backlog, and a merge queue branch on top of it. */
  const withQueue = (head: Record<string, unknown>, body: (dir: string) => void) =>
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, { 'App/L.xcstrings': catalog({ ...done, ...old }) })
      git(dir, 'checkout', '--quiet', '-b', 'gh-readonly-queue/main/pr-7-0123456')
      commit(dir, { 'App/L.xcstrings': catalog({ ...done, ...old, ...head }) })
      body(dir)
    })

  it('passes a clean queue entry in ratchet mode', () => {
    withQueue({ fresh: translated('en', 'de') }, (dir) => {
      const result = run(dir, { mode: 'ratchet', base: event(dir) })
      expect(result.report.preExisting.map((i) => i.key)).toEqual(['old'])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('blocks a queue entry that adds a gap', () => {
    withQueue(added, (dir) => {
      const result = run(dir, { mode: 'ratchet', base: event(dir) })
      expect(result.report.newIssues.map((i) => i.key)).toEqual(['added'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('falls back to the branch when the commit cannot be loaded', () => {
    withQueue(added, (dir) => {
      const result = run(dir, { mode: 'ratchet', base: { branch: 'main', commit: 'e'.repeat(40) } })
      expect(result.report.newIssues.map((i) => i.key)).toEqual(['added'])
      expect(result.notices.join('\n')).toMatch(/comparing against the base branch "main" instead/)
    })
  })

  it('still refuses ratchet mode on an event with no base at all', () => {
    withQueue(added, (dir) => {
      expect(() => run(dir, { mode: 'ratchet', base: detectBaseRef({}) })).toThrowError(
        /`pull_request`, `merge_group` or `push`/,
      )
    })
  })

  it('says a push that created its branch has nothing before it, rather than to run on push', () => {
    // Regression: the first push of a branch was told to "Run it on ... push".
    withQueue(added, (dir) => {
      const base = detectBaseRef({ pushBefore: '0'.repeat(40) })
      let thrown: unknown
      try {
        run(dir, { mode: 'ratchet', base })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(BaseRefError)
      const message = (thrown as BaseRefError).message
      expect(message).toMatch(/this push has none: it created its branch or tag/)
      expect(message).not.toMatch(/or `push`/)

      // Full mode has no split to lose, so it says nothing.
      const full = run(dir, { mode: 'full', base })
      expect(full.report.comparedToBase).toBe(false)
      expect(full.notices).toEqual([])
    })
  })
})

describe('a base whose files cannot be listed', () => {
  const withBrokenBase = (body: (dir: string) => void) =>
    withTempDir((dir) => {
      branchRepo(dir, { 'App/L.xcstrings': catalog({ ...done, ...old }) }, { 'notes.txt': 'docs only' })
      // The commit is there, its tree is not -- as in a clone filtered too hard.
      const tree = git(dir, 'rev-parse', 'main^{tree}')
      rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)))
      body(dir)
    })

  it('is a missing base, not a crash: a notice in full mode', () => {
    withBrokenBase((dir) => {
      const result = run(dir, { mode: 'full', baseRef: 'main' })
      expect(result.report.comparedToBase).toBe(false)
      expect(result.notices.join('\n')).toMatch(/could not list the files at [0-9a-f]{40}/)
      expect(result.report.blocking.map((i) => i.key)).toEqual(['old'])
    })
  })

  it('and fatal in ratchet mode', () => {
    withBrokenBase((dir) => {
      expect(() => run(dir, { mode: 'ratchet', baseRef: 'main' })).toThrowError(BaseRefError)
    })
  })
})

describe('symlinked catalogs', () => {
  it('reads a symlinked catalog at the base as the file it points to', () => {
    withTempDir((dir) => {
      branchRepo(
        dir,
        {
          'Shared/Localizable.xcstrings': gap,
          'Widget/Localizable.xcstrings': { link: '../Shared/Localizable.xcstrings' },
        },
        { 'notes.txt': 'docs only' },
      )
      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, { mode, baseRef: 'main' })
        // `git show` handed the link's target text to the JSON parser.
        expect(result.parseErrors, mode).toEqual([])
        expect(result.report.newIssues, mode).toEqual([])
      }
      const ratchet = run(dir, { mode: 'ratchet', baseRef: 'main' })
      expect(exitCodeFor(ratchet)).toBe(0)
      // One catalog, checked once, at its real path -- not once per link.
      expect(ratchet.report.result.catalogs.map((c) => c.path)).toEqual(['Shared/Localizable.xcstrings'])
      expect(ratchet.report.preExisting.map((i) => [i.catalog, i.key])).toEqual([
        ['Shared/Localizable.xcstrings', 'Bye'],
      ])
    })
  })

  it('checks a language whose .lproj file is a symlink', () => {
    withTempDir((dir) => {
      writeFiles(dir, {
        'App/en.lproj/Localizable.strings': '"a" = "A";\n"b" = "B";\n',
        'App/de.lproj/Localizable.strings': { link: '../../Shared/de.strings' },
        'Shared/de.strings': '"a" = "A";\n',
      })
      const result = run(dir)
      expect(result.report.blocking.map((i) => [i.class, i.key, i.language])).toEqual([
        ['missing', 'b', 'de'],
      ])
    })
  })

  it('compares a symlinked .lproj file against the base without failing on it', () => {
    withTempDir((dir) => {
      branchRepo(
        dir,
        {
          'App/en.lproj/Localizable.strings': '"a" = "A";\n"b" = "B";\n',
          'App/de.lproj/Localizable.strings': { link: '../../Shared/de.strings' },
          'Shared/de.strings': '"a" = "A";\n',
        },
        { 'notes.txt': 'docs only' },
      )
      const result = run(dir, { mode: 'ratchet', baseRef: 'main' })
      expect(result.parseErrors).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['b', 'de']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('does not report a language missing because its file is a link to Base', () => {
    withTempDir((dir) => {
      writeFiles(dir, {
        'App/Base.lproj/Main.strings': '"title" = "Title";\n',
        'App/en.lproj/Main.strings': { link: '../Base.lproj/Main.strings' },
        'App/de.lproj/Main.strings': '"title" = "Titel";\n',
        'App/en.lproj/Other.strings': '"x" = "X";\n',
        'App/de.lproj/Other.strings': '"x" = "X";\n',
      })
      const { report } = run(dir)
      const main = report.issues.filter((i) => i.catalog === 'App/Main.strings')
      expect(main.filter((i) => i.class === 'missing' && i.language === 'en')).toEqual([])
    })
  })

  it('never reads through a symlink that leaves the repository', () => {
    withTempDir((root) => {
      const dir = join(root, 'repo')
      writeFiles(root, { 'outside/de.strings': '"internal.codename" = "X";\n' })
      writeFiles(dir, {
        'App/en.lproj/Localizable.strings': '"a" = "A";\n',
        'App/de.lproj/Localizable.strings': '"a" = "A";\n',
        'App/fr.lproj/Localizable.strings': { link: '../../../outside/de.strings' },
      })
      const result = run(dir)
      expect(JSON.stringify(result.report)).not.toContain('internal.codename')
      expect(result.report.result.languages).toEqual(['de'])
      expect(result.notices.join('\n')).toMatch(/fr\.lproj\/Localizable\.strings is a symlink to a file outside/)
    })
  })

  it('follows a link through a directory symlink at the base as the checkout does', () => {
    // Regression: the base joined the link's target as text and looked it up
    // in ls-tree, where Link/Strings/L.xcstrings is no entry -- Link is one
    // symlink blob. The catalog was dropped from the base without a word,
    // and every pull request was blamed for its whole backlog.
    withTempDir((dir) => {
      branchRepo(
        dir,
        {
          '.xcstrings-lint.yml': 'paths: ["App/**/*.xcstrings"]\n',
          'Shared/Strings/L.xcstrings': gap,
          Link: { link: 'Shared' },
          'App/L.xcstrings': { link: '../Link/Strings/L.xcstrings' },
        },
        { 'notes.txt': 'docs only' },
      )
      const result = run(dir, { mode: 'ratchet', baseRef: 'main' })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Bye', 'de']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('resolves every link the same way on both sides', () => {
    withTempDir((dir) => {
      initRepo(dir)
      commit(dir, {
        'Deep/Dir/f.xcstrings': gap,
        'Deep/Other/L.xcstrings': gap,
        'Other/L.xcstrings': gap,
        'Shared/L.xcstrings': gap,
        Link: { link: 'Deep/Dir' },
        Chain: { link: 'Link' },
        Up: { link: 'Link/../Other' },
        'App/Direct.xcstrings': { link: '../Shared/L.xcstrings' },
        'App/ViaLink.xcstrings': { link: '../Link/f.xcstrings' },
        'App/ViaChain.xcstrings': { link: '../Chain/f.xcstrings' },
        'App/Linked.xcstrings': { link: 'ViaChain.xcstrings' },
        // Node's realpath, which reads the working tree, applies a `..` in a
        // link's target as text before it follows any link in it: these lead
        // to Other/, not Deep/Other/. The base has to agree.
        'App/DotDot.xcstrings': { link: '../Link/../Other/L.xcstrings' },
        'App/Up.xcstrings': { link: '../Up/L.xcstrings' },
        'App/ToDirectory.xcstrings': { link: '../Link' },
        'App/Dangling.xcstrings': { link: '../Link/nowhere.xcstrings' },
        'App/Outside.xcstrings': { link: '../../outside.xcstrings' },
        'App/Loop.xcstrings': { link: 'Loop.xcstrings' },
      })
      const { config } = run(dir)
      const links = (files: ReturnType<typeof gitRevisionFiles>) =>
        files
          .list()
          .filter((path) => path.startsWith('App/'))
          .sort()
          .map((path) => [path, files.linkTarget?.(path)])
      const head = links(workingTreeFiles(dir, config))
      expect(head).toEqual([
        ['App/Direct.xcstrings', 'Shared/L.xcstrings'],
        ['App/DotDot.xcstrings', 'Other/L.xcstrings'],
        ['App/Linked.xcstrings', 'Deep/Dir/f.xcstrings'],
        ['App/Up.xcstrings', 'Other/L.xcstrings'],
        ['App/ViaChain.xcstrings', 'Deep/Dir/f.xcstrings'],
        ['App/ViaLink.xcstrings', 'Deep/Dir/f.xcstrings'],
      ])
      expect(links(gitRevisionFiles('HEAD', dir))).toEqual(head)
    })
  })

  it('lists a submodule as neither a file nor a failure', () => {
    withTempDir((dir) => {
      initRepo(dir)
      const first = commit(dir, { 'App/Localizable.xcstrings': gap })
      // A gitlink whose name happens to look like a catalog.
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${first},Vendor/Kit.xcstrings`)
      git(dir, 'commit', '--quiet', '-m', 'gitlink')
      expect(gitRevisionFiles('HEAD', dir).list()).toEqual(['App/Localizable.xcstrings'])
    })
  })
})

describe('catalogs inside submodules', () => {
  const kitCatalog = (strings: Record<string, unknown>) => ({
    'Sources/Kit/Resources/Kit.xcstrings': catalog(strings),
  })
  const shareGap = { Share: { localizations: { en: unit('translated', 'Share') } } }
  const copyGap = { Copy: { localizations: { en: unit('translated', 'Copy') } } }
  const KIT = 'Vendor/Kit/Sources/Kit/Resources/Kit.xcstrings'

  /** `kit/` with the backlog, and `app/` using it as a submodule on `main`. */
  const withApp = (body: (app: string, kit: string) => void) =>
    withTempDir((root) => {
      const kit = join(root, 'kit')
      const app = join(root, 'app')
      initRepo(kit)
      commit(kit, kitCatalog({ ...shareGap, Done: translated('en', 'de') }))
      initRepo(app)
      writeFiles(app, { 'App/Localizable.xcstrings': catalog({ Hello: translated('en', 'de') }) })
      git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', kit, 'Vendor/Kit')
      commit(app, {}, 'add the kit')
      git(app, 'checkout', '--quiet', '-b', 'feature')
      body(app, kit)
    })

  it('does not blame a submodule backlog on a pull request that never touched it', () => {
    withApp((app) => {
      commit(app, { 'notes.txt': 'docs only' })
      const result = run(app, { mode: 'ratchet', baseRef: 'main' })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.catalog, i.key, i.language])).toEqual([
        [KIT, 'Share', 'de'],
      ])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('follows a link into a submodule at the base as the checkout does', () => {
    withTempDir((root) => {
      const kit = join(root, 'kit')
      const app = join(root, 'app')
      initRepo(kit)
      commit(kit, kitCatalog({ ...shareGap, Done: translated('en', 'de') }))
      initRepo(app)
      writeFiles(app, {
        '.xcstrings-lint.yml': 'paths: ["App/**/*.xcstrings"]\n',
        'App/Kit.xcstrings': { link: `../${KIT}` },
      })
      git(app, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', kit, 'Vendor/Kit')
      commit(app, {}, 'base')
      git(app, 'checkout', '--quiet', '-b', 'feature')
      commit(app, { 'notes.txt': 'docs only' })

      const result = run(app, { mode: 'ratchet', baseRef: 'main' })
      expect(result.report.newIssues).toEqual([])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Share', 'de']])
      expect(exitCodeFor(result)).toBe(0)
    })
  })

  it('blames only what a submodule bump brought in', () => {
    withApp((app, kit) => {
      const bumped = commit(kit, kitCatalog({ ...shareGap, ...copyGap, Done: translated('en', 'de') }))
      const checkout = join(app, 'Vendor/Kit')
      git(checkout, 'fetch', '--quiet', 'origin')
      git(checkout, 'checkout', '--quiet', bumped)
      commit(app, {}, 'bump the kit')

      const result = run(app, { mode: 'ratchet', baseRef: 'main' })
      expect(result.report.newIssues.map((i) => [i.key, i.language])).toEqual([['Copy', 'de']])
      expect(result.report.preExisting.map((i) => [i.key, i.language])).toEqual([['Share', 'de']])
      expect(exitCodeFor(result)).toBe(1)
    })
  })

  it('keeps gating, and says why, when the base commit of a submodule is not in the clone', () => {
    withTempDir((root) => {
      const kit = join(root, 'kit')
      const app = join(root, 'app')
      initRepo(kit)
      const before = commit(kit, kitCatalog(shareGap))
      commit(kit, kitCatalog({ ...shareGap, ...copyGap }))

      // The submodule is a depth-1 clone of the kit's tip, as actions/checkout
      // makes it, while the base still records the older commit.
      initRepo(app)
      git(root, 'clone', '--quiet', '--depth=1', `file://${kit}`, join(app, 'Vendor/Kit'))
      const after = git(join(app, 'Vendor/Kit'), 'rev-parse', 'HEAD')
      writeFiles(app, { 'App/Localizable.xcstrings': catalog({ Hello: translated('en', 'de') }) })
      git(app, 'add', 'App')
      git(app, 'update-index', '--add', '--cacheinfo', `160000,${before},Vendor/Kit`)
      git(app, 'commit', '--quiet', '-m', 'base')
      git(app, 'checkout', '--quiet', '-b', 'feature')
      git(app, 'update-index', '--cacheinfo', `160000,${after},Vendor/Kit`)
      git(app, 'commit', '--quiet', '-m', 'bump')

      const offline = run(app, { mode: 'ratchet', baseRef: 'main' })
      expect(offline.notices.join('\n')).toMatch(/submodule Vendor\/Kit: commit .* is not in this clone/)
      // Nothing is waved through: every kit issue still counts against the bump.
      expect(offline.report.newIssues.map((i) => i.key).sort()).toEqual(['Copy', 'Share'])
      // That makes the split approximate, which the report has to say beside
      // it -- not only the log.
      const warnings: Array<[string, string]> = []
      run(app, { mode: 'ratchet', baseRef: 'main', onWarning: (m, topic) => warnings.push([topic, m]) })
      expect(warnings).toEqual([
        ['comparison', expect.stringMatching(/^submodule Vendor\/Kit: commit .* is not in this clone/)],
      ])

      const fetched = run(app, { mode: 'ratchet', baseRef: 'main', allowFetch: true })
      expect(fetched.report.newIssues.map((i) => i.key)).toEqual(['Copy'])
      expect(fetched.report.preExisting.map((i) => i.key)).toEqual(['Share'])
    })
  })

  it('still checks the submodule backlog in full mode', () => {
    withApp((app) => {
      commit(app, { 'notes.txt': 'docs only' })
      const result = run(app, { mode: 'full', baseRef: 'main' })
      expect(result.report.blocking.map((i) => i.key)).toEqual(['Share'])
      expect(exitCodeFor(result)).toBe(1)
    })
  })
})

describe('a sparse checkout', () => {
  const shop = (extra: Record<string, unknown> = {}) =>
    catalog({ Cart: translated('en', 'de'), Pay: translated('en', 'de'), ...extra })
  const kiosk = catalog({
    Hello: translated('en', 'de', 'ja'),
    Exit: { localizations: { en: unit('translated', 'Exit'), de: unit('translated', '') } },
  })

  /** shop and kiosk on main; the branch adds a translated key to shop; only shop is checked out. */
  const withSparse = (body: (dir: string) => void) =>
    withTempDir((dir) => {
      branchRepo(
        dir,
        { 'apps/shop/Localizable.xcstrings': shop(), 'apps/kiosk/Localizable.xcstrings': kiosk },
        { 'apps/shop/Localizable.xcstrings': shop({ Total: translated('en', 'de') }) },
      )
      git(dir, 'sparse-checkout', 'set', '--cone', 'apps/shop')
      body(dir)
    })

  it('compares only what is checked out, so nothing outside it counts as fixed', () => {
    withSparse((dir) => {
      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, { mode, baseRef: 'main' })
        expect(result.report.fixed, mode).toEqual([])
        // ja only exists in the catalog outside the checkout.
        expect(result.report.result.languages, mode).toEqual(['de'])
        expect(result.report.newIssues, mode).toEqual([])
        expect(exitCodeFor(result), mode).toBe(0)
      }
    })
  })

  it('gives the same verdict with a base as without one', () => {
    withSparse((dir) => {
      expect(exitCodeFor(run(dir, { mode: 'full' }))).toBe(0)
      expect(exitCodeFor(run(dir, { mode: 'full', baseRef: 'main' }))).toBe(0)
    })
  })

  it('says which catalogs it is not checking', () => {
    withSparse((dir) => {
      const { notices } = run(dir)
      expect(notices.join('\n')).toMatch(
        /sparse checkout: 1 catalog file\(s\) outside the checkout are not checked \(apps\/kiosk\/Localizable\.xcstrings\)/,
      )
    })
  })

  it('still credits a catalog the change deleted', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'apps/shop/Localizable.xcstrings': shop(), 'apps/kiosk/Localizable.xcstrings': kiosk }, {})
      git(dir, 'rm', '--quiet', 'apps/kiosk/Localizable.xcstrings')
      git(dir, 'commit', '--quiet', '-m', 'drop the kiosk')
      const { report } = run(dir, { mode: 'ratchet', baseRef: 'main' })
      expect(report.fixed.map((i) => [i.catalog, i.key])).toContainEqual([
        'apps/kiosk/Localizable.xcstrings',
        'Exit',
      ])
    })
  })
})

describe('Git LFS', () => {
  it('reads the base through the smudge filter, as a checkout does', () => {
    withTempDir((dir) => {
      initRepo(dir)
      // A reversible stand-in for git-lfs: the repository stores something
      // that is not JSON, and only the filter turns it back into the catalog.
      git(dir, 'config', 'filter.fakelfs.clean', 'base64')
      git(dir, 'config', 'filter.fakelfs.smudge', 'base64 --decode')
      commit(dir, { '.gitattributes': '*.xcstrings filter=fakelfs\n', 'App/Localizable.xcstrings': gap })
      git(dir, 'checkout', '--quiet', '-b', 'feature')
      commit(dir, { 'notes.txt': 'docs only' })
      expect(git(dir, 'show', 'main:App/Localizable.xcstrings')).not.toContain('{')

      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, { mode, baseRef: 'main' })
        expect(result.parseErrors, mode).toEqual([])
        expect(result.report.preExisting.map((i) => i.key), mode).toEqual(['Bye'])
      }
    })
  })

  const pointer =
    'version https://git-lfs.github.com/spec/v1\n' +
    'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\n' +
    'size 12345\n'

  it('treats a base pointer it cannot smudge as no baseline, not as a broken catalog', () => {
    withTempDir((dir) => {
      branchRepo(dir, { 'App/Localizable.xcstrings': pointer }, { 'App/Localizable.xcstrings': gap })
      for (const mode of ['full', 'ratchet'] as const) {
        const result = run(dir, { mode, baseRef: 'main' })
        expect(result.parseErrors, mode).toEqual([])
        expect(result.notices.join('\n'), mode).toMatch(/Git LFS pointer/)
        expect(result.report.newIssues.map((i) => i.key), mode).toEqual(['Bye'])
      }
    })
  })

  it('says so when the working tree has the pointer instead of the catalog', () => {
    withTempDir((dir) => {
      writeFiles(dir, { 'App/Localizable.xcstrings': pointer })
      const result = run(dir)
      expect(result.parseErrors.map((e) => e.message)).toEqual([
        expect.stringMatching(/Git LFS pointer.*lfs: true/),
      ])
      expect(exitCodeFor(result)).toBe(2)
    })
  })
})
