import { ConfigError, DEFAULT_CONFIG_PATH } from '../core/config.js'
import type { BaseTarget } from '../core/revision.js'
import type { Mode } from '../lint.js'

export interface ActionInputs {
  configPath: string
  /** True when the user named the config path, so "not found" is fatal. */
  configExplicit: boolean
  mode: Mode
  /** The input, or 100 when it is not set. */
  threshold: number
  /** True when the workflow set `threshold`, so ratchet mode can say it is not applied. */
  thresholdExplicit: boolean
  comment: boolean
  annotations: boolean
  fail: boolean
}

/** Reads one action input. Injected so this file never imports @actions/core. */
export type InputReader = (name: string) => string

/**
 * Read and validate every input up front.
 *
 * All of it is pure, so the validation rules can be tested without a runner,
 * and every failure lands on the same "you configured this wrong" path (exit 2)
 * rather than surfacing as a stack trace halfway through a run.
 */
export function readInputs(get: InputReader): ActionInputs {
  const configPath = (get('config') || '').trim() || DEFAULT_CONFIG_PATH

  return {
    configPath,
    // The default path is allowed to be absent -- zero-config is supported.
    configExplicit: configPath !== DEFAULT_CONFIG_PATH,
    mode: readMode(get),
    ...readThreshold(get),
    comment: readBoolean(get, 'comment', true),
    annotations: readBoolean(get, 'annotations', true),
    fail: readBoolean(get, 'fail', true),
  }
}

function readMode(get: InputReader): Mode {
  const value = (get('mode') || '').trim()
  if (value === '') return 'full'
  if (value === 'full' || value === 'ratchet') return value
  // `absolute` was the old name for what `full` does now. Accepting it costs a
  // line and saves anyone with it in their workflow a broken run.
  if (value === 'absolute') return 'full'
  throw new ConfigError(`mode must be "full" or "ratchet", got "${value}"`)
}

/**
 * Read a boolean input, falling back rather than throwing when it is absent.
 *
 * `core.getBooleanInput` throws on an empty value. Action defaults mean that
 * normally cannot happen, but a hard crash on a missing input is a poor trade
 * for a check whose whole job is to produce a readable failure.
 */
function readBoolean(get: InputReader, name: string, fallback: boolean): boolean {
  const raw = (get(name) || '').trim()
  if (raw === '') return fallback
  if (['true', 'True', 'TRUE'].includes(raw)) return true
  if (['false', 'False', 'FALSE'].includes(raw)) return false
  throw new ConfigError(`${name} must be true or false, got "${raw}"`)
}

/**
 * The threshold, and whether it was set. action.yml gives the input no
 * default so that the two can be told apart: an explicit 100 is a gate the
 * user asked for, which ratchet mode has to say it does not apply. Empty is
 * unset, as it is for every other input.
 */
function readThreshold(get: InputReader): Pick<ActionInputs, 'threshold' | 'thresholdExplicit'> {
  const raw = (get('threshold') || '').trim()
  if (raw === '') return { threshold: 100, thresholdExplicit: false }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new ConfigError(`threshold must be a number between 0 and 100, got "${raw}"`)
  }
  return { threshold: value, thresholdExplicit: true }
}

/**
 * The parts of the event that say what to compare against. Payload values are
 * passed in untyped, as the event has them, and validated here.
 */
export interface BaseRefSource {
  /** `payload.pull_request.base.ref`, when the event has one. */
  pullRequestBase?: unknown
  /** `payload.pull_request.base.sha`: the base tip the event's merge commit was built on. */
  pullRequestBaseSha?: unknown
  /** `$GITHUB_BASE_REF`. */
  environment?: unknown
  /** `payload.merge_group.base_ref`, e.g. `refs/heads/main`. */
  mergeGroupBase?: unknown
  /** `payload.merge_group.base_sha`: the commit the merge group was built on. */
  mergeGroupBaseSha?: unknown
  /** `payload.before` on a push. */
  pushBefore?: unknown
}

/**
 * Work out what to compare against.
 *
 * Pull requests give a base branch. A merge group gives the exact commit it
 * was built on, with its branch as the fallback -- and a repository with a
 * merge queue has to run a required check on `merge_group` too, or nothing can
 * merge. Pushes give no branch, but `payload.before` is the commit the branch
 * was at, which is the right comparison for a push -- so `on: push` gets the
 * new-versus-pre-existing split too, without anyone having to configure it.
 * Undefined simply means no split; only ratchet mode treats that as fatal.
 */
export function detectBaseRef(source: BaseRefSource): BaseTarget | undefined {
  const pullRequestBranch = text(source.pullRequestBase) ?? text(source.environment)
  if (pullRequestBranch) {
    const mergeParent = commitId(source.pullRequestBaseSha)
    return { branch: pullRequestBranch, ...(mergeParent ? { mergeParent } : {}) }
  }

  const mergeGroupBranch = text(source.mergeGroupBase)?.replace(/^refs\/heads\//, '')
  const mergeGroupCommit = commitId(source.mergeGroupBaseSha)
  if (mergeGroupBranch || mergeGroupCommit) {
    return {
      ...(mergeGroupBranch ? { branch: mergeGroupBranch } : {}),
      ...(mergeGroupCommit ? { commit: mergeGroupCommit } : {}),
    }
  }

  const before = commitId(source.pushBefore)
  if (before) return { commit: before }
  // No base either way, but ratchet mode's error has to say why: told to run
  // on `push`, a push that created its branch had nowhere to go.
  return isZeroId(source.pushBefore) ? { createdByPush: true } : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** The all-zeros id of a push that created its branch or tag. */
function isZeroId(value: unknown): boolean {
  return /^0{4,64}$/.test(text(value) ?? '')
}

/** A commit id from the payload. All zeros means "none": a branch that did not exist before. */
function commitId(value: unknown): string | undefined {
  const id = text(value)
  return id && /^[0-9a-f]{4,64}$/i.test(id) && !/^0+$/.test(id) ? id : undefined
}
