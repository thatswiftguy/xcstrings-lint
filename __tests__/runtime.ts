import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AnnotationProperties } from '@actions/core'
import type { ActionRuntime } from '../src/action/run.js'
import { lint } from '../src/lint.js'

/**
 * A fake runner for `runAction`: records every call the action makes to the
 * outside world, so a test can assert on what a real step would have shown.
 */

export interface Annotated {
  message: string
  properties?: AnnotationProperties | undefined
}

export interface Recorded {
  errors: Annotated[]
  warnings: Annotated[]
  infos: string[]
  failed: string[]
  outputs: Record<string, string>
  summaries: string[]
  /** Every comment body the run tried to post. */
  comments: string[]
  /** The instance each of those was posted for. */
  commentInstances: string[]
}

export interface FakeRuntimeOptions {
  cwd: string
  inputs?: Record<string, string>
  /** What `detectBaseRef` would have found. */
  baseRef?: string
  postComment?: ActionRuntime['postComment']
}

export function fakeRuntime(options: FakeRuntimeOptions): { rt: ActionRuntime; seen: Recorded } {
  const seen: Recorded = {
    errors: [],
    warnings: [],
    infos: [],
    failed: [],
    outputs: {},
    summaries: [],
    comments: [],
    commentInstances: [],
  }
  const inputs = options.inputs ?? {}
  const rt: ActionRuntime = {
    getInput: (name) => inputs[name] ?? '',
    info: (message) => void seen.infos.push(message),
    warning: (message, properties) => void seen.warnings.push({ message, properties }),
    error: (message, properties) => void seen.errors.push({ message, properties }),
    setFailed: (message) => {
      // core.setFailed is an error annotation too, and counts against the cap.
      seen.failed.push(message)
      seen.errors.push({ message })
    },
    setOutput: (name, value) => void (seen.outputs[name] = value),
    writeSummary: async (markdown) => void seen.summaries.push(markdown),
    postComment: async (body, instance) => {
      seen.comments.push(body)
      seen.commentInstances.push(instance)
      await options.postComment?.(body, instance)
    },
    lint: (actionInputs, hooks) =>
      lint({
        cwd: options.cwd,
        configPath: actionInputs.configPath,
        configExplicit: actionInputs.configExplicit,
        mode: actionInputs.mode,
        threshold: actionInputs.threshold,
        thresholdExplicit: actionInputs.thresholdExplicit,
        baseRef: options.baseRef,
        onNotice: hooks.onNotice,
        onWarning: hooks.onWarning,
      }),
  }
  return { rt, seen }
}

/** Issue annotations only: the setFailed line is not one of them. */
export function issueAnnotations(seen: Recorded): Annotated[] {
  return [...seen.errors, ...seen.warnings].filter((a) => a.properties?.file !== undefined)
}

export const catalog = (strings: Record<string, unknown>): string =>
  JSON.stringify({ sourceLanguage: 'en', strings, version: '1.0' }, null, 2)

export const unit = (state: string, value: string) => ({ stringUnit: { state, value } })

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
}

/** A throwaway project directory, cleaned up after `body`. */
export async function withProject(
  files: Record<string, string>,
  body: (dir: string) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-run-'))
  try {
    write(dir, files)
    await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export interface RepoOptions {
  /**
   * Start the branch with no history in common with `main`, so no merge base
   * exists -- what a shallow clone looks like to the comparison.
   */
  unrelated?: boolean
}

/** A throwaway git repo: `base` committed on `main`, `head` on a branch. */
export async function withRepo(
  base: Record<string, string>,
  head: Record<string, string>,
  body: (dir: string) => Promise<void> | void,
  options: RepoOptions = {},
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'xcstrings-lint-run-git-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] })
  try {
    git('init', '--initial-branch=main')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'test')
    write(dir, base)
    git('add', '-A')
    git('commit', '-m', 'base')
    git('checkout', options.unrelated ? '--orphan' : '-b', 'feature')
    write(dir, head)
    git('add', '-A')
    git('commit', '--allow-empty', '-m', 'head')
    await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
