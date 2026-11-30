import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

/**
 * The workflows decide what gets released and what CI lets through, so they
 * are tested like code: each test runs a real `run:` block from
 * .github/workflows under the shell a GitHub runner would use for it, inside
 * a throwaway directory or git repository.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readRepoFile = (...parts: string[]): string => readFileSync(join(root, ...parts), 'utf8')

interface Step {
  name?: string
  uses?: string
  run?: string
  shell?: string
  env?: Record<string, unknown>
}

interface Defaults {
  defaults?: { run?: { shell?: string } }
}

interface Workflow extends Defaults {
  jobs: Record<string, Defaults & { steps?: Step[] }>
}

const workflowFiles = readdirSync(join(root, '.github', 'workflows')).filter((f) => f.endsWith('.yml'))

const workflow = (file: string): Workflow =>
  parseYaml(readRepoFile('.github', 'workflows', file)) as Workflow

const allSteps = (): { file: string; job: string; step: Step }[] =>
  workflowFiles.flatMap((file) =>
    Object.entries(workflow(file).jobs).flatMap(([job, { steps }]) =>
      (steps ?? []).map((step) => ({ file, job, step })),
    ),
  )

function findStep(file: string, job: string, name: string): Step {
  const step = workflow(file).jobs[job]?.steps?.find((s) => s.name === name)
  if (step?.run === undefined) throw new Error(`${file}: job ${job} has no run step "${name}"`)
  return step
}

/**
 * What the runner does before bash sees anything: every `${{ expr }}` in the
 * script and in the step's `env:` is replaced by its value, as plain text.
 * An expression the test did not supply is a test bug, so it throws.
 */
function expand(text: string, values: Record<string, string>): string {
  return text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression: string) => {
    const value = values[expression]
    if (value === undefined) throw new Error(`no value supplied for \${{ ${expression} }}`)
    return value
  })
}

const sandboxes: string[] = []
afterEach(() => {
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A scratch directory that doubles as $HOME, so nothing reads the developer's dotfiles. */
function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-ci-'))
  sandboxes.push(dir)
  return dir
}

/** The developer's own git config (signing, hooks, default branch) must not leak in. */
function baseEnv(home: string, bin?: string): NodeJS.ProcessEnv {
  return {
    PATH: [bin, process.env.PATH ?? '/usr/bin:/bin'].filter(Boolean).join(':'),
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
}

function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: baseEnv(home),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** Put a fake command on PATH. */
function stub(bin: string, name: string, body: string): void {
  mkdirSync(bin, { recursive: true })
  const path = join(bin, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

interface StepOptions {
  cwd: string
  home: string
  /** Values for the `${{ }}` expressions the step uses. */
  values?: Record<string, string>
  /** Environment the runner would provide, such as GITHUB_REF_NAME. */
  env?: Record<string, string>
  /** A directory of stubs to put first on PATH. */
  bin?: string
}

/**
 * The command a Linux runner runs a step's script with, per GitHub's
 * workflow syntax. They differ: with no shell named anywhere it is
 * `bash -e {0}`, without pipefail, and only an explicit `shell: bash` adds
 * `--noprofile --norc -eo pipefail`. Testing every step under the second
 * failed a first release candidate the runner publishes, because a grep
 * that finds no final tag fails the pipeline only under pipefail.
 */
function shellFor(file: string, job: string, step: Step): string[] {
  const parsed = workflow(file)
  const shell = step.shell ?? parsed.jobs[job]?.defaults?.run?.shell ?? parsed.defaults?.run?.shell
  switch (shell) {
    case undefined:
      return ['bash', '-e']
    case 'bash':
      return ['bash', '--noprofile', '--norc', '-eo', 'pipefail']
    case 'sh':
      return ['sh', '-e']
    default:
      throw new Error(`${file}: job ${job} runs a step with shell ${shell}, which this harness does not emulate`)
  }
}

/** Run one step's script with the shell the runner would use for it. */
function runStep(file: string, job: string, name: string, options: StepOptions) {
  const step = findStep(file, job, name)
  const values = options.values ?? {}
  const script = join(options.home, 'step.sh')
  writeFileSync(script, expand(step.run ?? '', values))
  const stepEnv = Object.fromEntries(
    Object.entries(step.env ?? {}).map(([key, value]) => [key, expand(String(value), values)]),
  )
  const [shell = 'bash', ...flags] = shellFor(file, job, step)
  const result = spawnSync(shell, [...flags, script], {
    cwd: options.cwd,
    encoding: 'utf8',
    env: { ...baseEnv(options.home, options.bin), ...stepEnv, ...options.env },
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('the release workflow', () => {
  /**
   * A bare `origin` plus a working clone to cut tags in. Each release run
   * gets its own fresh clone of origin, as each workflow run gets its own
   * checkout.
   */
  function releaseRepo() {
    const home = sandbox()
    const remote = join(home, 'remote.git')
    const work = join(home, 'work')
    const bin = join(home, 'bin')
    git(home, home, 'init', '-q', '--bare', remote)
    git(home, home, 'init', '-q', '--initial-branch=main', work)
    git(work, home, 'remote', 'add', 'origin', remote)
    // gh: no release exists yet, and `release create <tag>` records its flags.
    stub(
      bin,
      'gh',
      [
        'if [ "$1 $2" = "release view" ]; then exit 1; fi',
        'if [ "$1 $2 $3" = "release create $GITHUB_REF_NAME" ]; then',
        '  shift 3; printf "%s\\n" "$@" > "$GH_LOG"; exit 0',
        'fi',
        'echo "unexpected gh call: $*" >&2; exit 2',
      ].join('\n'),
    )
    let runs = 0

    return {
      /** Commit package.json at the tag's version and push the tag. */
      cut(tag: string, options: { from?: string } = {}) {
        if (options.from !== undefined) git(work, home, 'checkout', '-q', '--detach', options.from)
        writeFileSync(join(work, 'package.json'), `${JSON.stringify({ version: tag.slice(1) })}\n`)
        git(work, home, 'add', 'package.json')
        git(work, home, 'commit', '-q', '-m', tag.slice(1))
        git(work, home, 'tag', tag)
        git(work, home, 'push', '-q', 'origin', `refs/tags/${tag}`)
        if (options.from !== undefined) git(work, home, 'checkout', '-q', 'main')
      },

      /** The checkout a workflow run for this tag starts from. */
      checkout(tag: string): string {
        const dir = join(home, `run-${++runs}`)
        git(home, home, 'clone', '-q', remote, dir)
        git(dir, home, 'checkout', '-q', '--detach', tag)
        return dir
      },

      /** Run the tag-moving and release-creating steps; return the `gh release create` arguments. */
      release(tag: string, dir = this.checkout(tag)): string[] {
        const log = join(home, `gh-${tag}-${++runs}.log`)
        for (const name of ['Move the major tag', 'Create the GitHub release if it does not exist']) {
          const result = runStep('release.yml', 'release', name, {
            cwd: dir,
            home,
            bin,
            env: { GITHUB_REF_NAME: tag, GH_LOG: log },
            values: { 'github.token': 'test-token' },
          })
          expect(result.status, result.output).toBe(0)
        }
        return readFileSync(log, 'utf8').trim().split('\n')
      },

      /** The release (commit subject) origin's major tag points at, if it exists. */
      major(name: string): string | undefined {
        try {
          return git(remote, home, 'log', '-1', '--format=%s', `refs/tags/${name}`)
        } catch {
          return undefined
        }
      },
    }
  }

  it('moves the major tag to each new final release, and marks it Latest', () => {
    const repo = releaseRepo()
    repo.cut('v2.0.0')
    expect(repo.release('v2.0.0')).toEqual(['--generate-notes'])
    expect(repo.major('v2')).toBe('2.0.0')

    repo.cut('v2.1.0')
    expect(repo.release('v2.1.0')).toEqual(['--generate-notes'])
    expect(repo.major('v2')).toBe('2.1.0')
  })

  it('never moves the major tag to a release candidate, and publishes it as a prerelease', () => {
    const repo = releaseRepo()
    repo.cut('v2.1.0')
    repo.release('v2.1.0')

    repo.cut('v2.2.0-rc.1')
    const args = repo.release('v2.2.0-rc.1')
    expect(repo.major('v2')).toBe('2.1.0')
    expect(args).toContain('--prerelease')
    expect(args).toContain('--latest=false')
  })

  it('does not move the major tag backwards for a backport, or make the backport Latest', () => {
    const repo = releaseRepo()
    repo.cut('v2.0.0')
    repo.release('v2.0.0')
    repo.cut('v2.1.0')
    repo.release('v2.1.0')

    repo.cut('v2.0.1', { from: 'v2.0.0' })
    const args = repo.release('v2.0.1')
    expect(repo.major('v2')).toBe('2.1.0')
    expect(args).toContain('--latest=false')
    expect(args).not.toContain('--prerelease')
  })

  it('compares versions numerically, and a re-run of an older tag does not undo a newer one', () => {
    const repo = releaseRepo()
    repo.cut('v2.9.0')
    repo.release('v2.9.0')
    repo.cut('v2.10.0')
    repo.release('v2.10.0')
    expect(repo.major('v2')).toBe('2.10.0')

    repo.release('v2.9.0')
    expect(repo.major('v2')).toBe('2.10.0')
  })

  it('converges when two releases are pushed together and the older one finishes last', () => {
    const repo = releaseRepo()
    repo.cut('v2.1.0')
    // The v2.1.0 run checks out before v2.2.0 exists...
    const slow = repo.checkout('v2.1.0')
    repo.cut('v2.2.0')
    repo.release('v2.2.0')
    // ...and moves the tag after the v2.2.0 run has finished.
    const args = repo.release('v2.1.0', slow)
    expect(repo.major('v2')).toBe('2.2.0')
    expect(args).toContain('--latest=false')
  })

  it('publishes a first release candidate, before any final release, as a prerelease', () => {
    // No final tag exists, so the grep for one matches nothing. The runner
    // runs the step without pipefail and carries on; the harness ran it with
    // pipefail and failed it.
    const repo = releaseRepo()
    repo.cut('v1.0.0-rc.1')
    const args = repo.release('v1.0.0-rc.1')
    expect(repo.major('v1')).toBeUndefined()
    expect(args).toContain('--prerelease')
    expect(args).toContain('--latest=false')
  })

  it('keeps each major line separate', () => {
    const repo = releaseRepo()
    repo.cut('v2.1.0')
    repo.release('v2.1.0')
    repo.cut('v3.0.0-rc.1')
    repo.release('v3.0.0-rc.1')
    // A major with only a release candidate has no major tag yet.
    expect(repo.major('v3')).toBeUndefined()

    repo.cut('v3.0.0')
    expect(repo.release('v3.0.0')).toEqual(['--generate-notes'])
    expect(repo.major('v3')).toBe('3.0.0')
    expect(repo.major('v2')).toBe('2.1.0')

    // A fix to the previous major moves that major's tag, but is not Latest.
    repo.cut('v2.1.1', { from: 'v2.1.0' })
    expect(repo.release('v2.1.1')).toContain('--latest=false')
    expect(repo.major('v2')).toBe('2.1.1')
    expect(repo.major('v3')).toBe('3.0.0')
  })
})

describe('the dist/ drift guards', () => {
  /** A repository whose committed dist/ is what the build writes. */
  function builtRepo() {
    const home = sandbox()
    const work = join(home, 'work')
    git(home, home, 'init', '-q', '--initial-branch=main', work)
    copyFileSync(join(root, '.gitattributes'), join(work, '.gitattributes'))
    mkdirSync(join(work, 'dist'))
    writeFileSync(join(work, 'dist', 'index.js'), 'export {}\n')
    writeFileSync(join(work, 'dist', 'licenses.txt'), 'MIT\n')
    git(work, home, 'add', '-A')
    git(work, home, 'commit', '-q', '-m', 'dist')
    return { home, work, bin: join(home, 'bin') }
  }

  // ncc writes a separate chunk for a dynamic import(). Forgetting to commit
  // it ships a bundle that crashes with ERR_MODULE_NOT_FOUND.
  const chunk = (work: string) => writeFileSync(join(work, 'dist', '701.index.js'), 'export {}\n')

  describe('test.yml', () => {
    const check = (repo: ReturnType<typeof builtRepo>) =>
      runStep('test.yml', 'dist', 'Check for drift', { cwd: repo.work, home: repo.home })

    it('passes when dist/ is what the build writes', () => {
      expect(check(builtRepo()).status).toBe(0)
    })

    it('fails when the build writes a file that was never committed', () => {
      const repo = builtRepo()
      chunk(repo.work)
      const result = check(repo)
      expect(result.status).not.toBe(0)
      expect(result.output).toContain('dist/701.index.js')
    })

    it('fails when a committed file changed', () => {
      const repo = builtRepo()
      writeFileSync(join(repo.work, 'dist', 'index.js'), 'export const changed = 1\n')
      const result = check(repo)
      expect(result.status).not.toBe(0)
      expect(result.output).toContain('dist/index.js')
    })
  })

  describe('release.yml', () => {
    const release = (repo: ReturnType<typeof builtRepo>, build: string) => {
      stub(repo.bin, 'npm', `[ "$1 $2" = "run build" ] || exit 2\n${build}`)
      return runStep('release.yml', 'release', 'Refuse to release a stale dist', {
        cwd: repo.work,
        home: repo.home,
        bin: repo.bin,
      })
    }

    it('releases when the build reproduces the committed dist/', () => {
      expect(release(builtRepo(), 'true').status).toBe(0)
    })

    it('refuses when the build writes a file the tagged commit lacks', () => {
      const result = release(builtRepo(), "echo 'export {}' > dist/701.index.js")
      expect(result.status).not.toBe(0)
      expect(result.output).toContain('dist/701.index.js')
    })

    it('refuses when the build changes a committed file', () => {
      const result = release(builtRepo(), "echo 'export const changed = 1' > dist/index.js")
      expect(result.status).not.toBe(0)
      expect(result.output).toContain('dist/index.js')
    })
  })
})

describe('the Node runtime', () => {
  // CI builds and tests on the Node in .nvmrc. The runtime action.yml
  // declares is the one consumers get, so the two must name the same major,
  // and so must the types the code is checked against.
  const major = Number.parseInt(readRepoFile('.nvmrc').trim(), 10)
  const pkg = JSON.parse(readRepoFile('package.json')) as {
    engines?: { node?: string }
    devDependencies?: Record<string, string>
  }

  it('declares the Node major CI tests on', () => {
    const action = parseYaml(readRepoFile('action.yml')) as { runs?: { using?: string } }
    expect(action.runs?.using).toBe(`node${major}`)
  })

  it('checks types and engines against that same major', () => {
    expect(pkg.engines?.node).toBe(`>=${major}`)
    expect(pkg.devDependencies?.['@types/node']).toMatch(new RegExp(`^\\^${major}\\.`))
  })

  // GitHub removed Node 20 from its runners, and an action on a node20 major
  // runs on a runtime it never declared. These are the first majors of each
  // action that run on node24. An action missing here has to be looked up and
  // added before a workflow can use it.
  const firstNode24Major: Record<string, number> = {
    'actions/checkout': 5,
    'actions/setup-node': 5,
  }

  it('uses only actions that run on node24', () => {
    const outdated = allSteps()
      .map(({ file, step }) => ({ file, uses: step.uses }))
      .filter((s): s is { file: string; uses: string } => s.uses !== undefined && !s.uses.startsWith('./'))
      .filter(({ uses }) => {
        const [name = '', ref = ''] = uses.split('@')
        const minimum = firstNode24Major[name]
        return minimum === undefined || Number.parseInt(ref.replace(/^v/, ''), 10) < minimum
      })
      .map(({ file, uses }) => `${file}: ${uses}`)
    expect(outdated).toEqual([])
  })
})

describe('the self-check workflow', () => {
  // A translation can put any text into the report: a `%1$#@name@` reference
  // runs to the next "@", newlines included, and is quoted back verbatim. This
  // one closes a heredoc whose delimiter is REPORT and runs a command.
  const hostile = (heading: string) =>
    [
      '<!-- xcstrings-lint -->',
      `## xcstrings-lint: ${heading}`,
      '- `Files: %lld` — de: found %9$#@',
      'REPORT',
      'touch pwned',
      "cat <<'REPORT'",
      '@ at position 9, which the source does not have',
      '- Missing translations, Duplicate keys, format specifier',
      "- a key with `backticks`, $(touch pwned-too) and 'quotes'",
    ].join('\n')

  it('never pastes an expression into a script', () => {
    // The runner substitutes `${{ }}` as text before the shell parses the
    // script, so any value containing catalog text can rewrite the script.
    // Values reach scripts through `env:` instead.
    const offenders = allSteps()
      .filter(({ step }) => step.run?.includes('${{'))
      .map(({ file, job, step }) => `${file} > ${job} > ${step.name ?? step.uses ?? '?'}`)
    expect(offenders).toEqual([])
  })

  it('writes the report to disk verbatim, without running any of it', () => {
    const home = sandbox()
    const report = hostile('Pre-existing issues')
    const result = runStep('self-check.yml', 'finds-every-issue-class', 'Assert the report names each kind of problem', {
      cwd: home,
      home,
      values: { 'steps.check.outputs.report': report },
    })
    expect(existsSync(join(home, 'pwned'))).toBe(false)
    expect(existsSync(join(home, 'pwned-too'))).toBe(false)
    expect(result.status, result.output).toBe(0)
    expect(readFileSync(join(home, 'report.md'), 'utf8')).toBe(`${report}\n`)
  })

  it('reads the ratchet report the same way', () => {
    const home = sandbox()
    const report = hostile('Pre-existing issues')
    const result = runStep(
      'self-check.yml',
      'ratchet-separates-new-from-pre-existing',
      'Assert the backlog is reported, not blamed on this PR',
      {
        cwd: home,
        home,
        values: { 'steps.check.outputs.report': report, 'steps.check.outputs.pre-existing-count': '3' },
      },
    )
    expect(existsSync(join(home, 'pwned'))).toBe(false)
    expect(result.status, result.output).toBe(0)
    expect(readFileSync(join(home, 'report.md'), 'utf8')).toBe(`${report}\n`)
  })

  describe('the exit code of a scan that matched nothing', () => {
    // `steps.check.outcome` is "failure" for exit 1 and exit 2 alike, so only
    // running the bundle itself pins the 2 that means "could not run".
    function run(exit: number) {
      const home = sandbox()
      const bin = join(home, 'bin')
      stub(
        bin,
        'node',
        [
          'printf "%s\\n" "$*" > "$HOME/node-args"',
          'printf "%s\\n" "$INPUT_CONFIG" "$INPUT_COMMENT" "$INPUT_ANNOTATIONS" "${GITHUB_STEP_SUMMARY-unset}" > "$HOME/node-env"',
          "echo '::error::no catalog files matched'",
          `exit ${exit}`,
        ].join('\n'),
      )
      const result = runStep('self-check.yml', 'refuses-to-pass-on-nothing', 'Assert it exits 2', {
        cwd: home,
        home,
        bin,
        env: { GITHUB_STEP_SUMMARY: join(home, 'summary.md') },
      })
      const read = (name: string) => readFileSync(join(home, name), 'utf8').trim().split('\n')
      return { ...result, args: read('node-args'), env: read('node-env') }
    }

    it('runs the bundle with the nothing.yml inputs and no comment', () => {
      const result = run(2)
      expect(result.status, result.output).toBe(0)
      expect(result.args).toEqual(['dist/index.js'])
      // The action step before it already wrote the summary for this job.
      expect(result.env).toEqual(['.github/self-check/nothing.yml', 'false', 'false', 'unset'])
      // Its workflow commands go to a log, not to the runner a second time.
      expect(result.output).not.toContain('::error::no catalog files matched')
    })

    it.each([0, 1])('fails when the bundle exits %i', (exit) => {
      const result = run(exit)
      expect(result.status).not.toBe(0)
      expect(result.output).toContain(`exited ${exit}, not 2`)
    })
  })

  it('reads the coverage JSON without letting a language code break out of its quotes', () => {
    const home = sandbox()
    const result = runStep('self-check.yml', 'finds-every-issue-class', 'Assert it caught them', {
      cwd: home,
      home,
      values: {
        'steps.check.outputs.passed': 'false',
        'steps.check.outputs.issue-count': '4',
        'steps.check.outputs.warning-count': '2',
        'steps.check.outputs.coverage': `{"de":50,"x'; touch pwned; echo '":0}`,
      },
    })
    expect(existsSync(join(home, 'pwned'))).toBe(false)
    expect(result.status, result.output).toBe(0)
  })
})
