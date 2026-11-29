import { posix } from 'node:path'
import { ConfigError, DEFAULT_CONFIG_PATH } from '../core/config.js'
import { COMMENT_MARKER, isOurComment } from '../report/comment.js'
import { code } from '../report/model.js'
import type { InputReader } from './inputs.js'

/**
 * Which job's report a sticky comment holds.
 *
 * Every run on a PR used to share the one marker, so two jobs checking
 * different configs -- a matrix, or an app and a widget in one repository --
 * wrote to the same comment and the last to finish won: a passing job replaced
 * a failing job's report, and the PR read "passed" next to a red check.
 *
 * The instance is stamped beside the marker rather than folded into it. The
 * marker itself never changes, so a comment written before instances existed
 * is still recognised, and the first run to find it adopts it instead of
 * leaving it behind with a stale verdict.
 */
export interface CommentInstance {
  /** Hidden identity: `tag=<comment-tag>`, or `config=<config path>`. */
  id: string
  /** Shown in the footer to tell reports apart. The zero-config default shows none. */
  label?: string
}

/** Plain enough to sit inside an HTML comment and a code span unescaped. */
const TAG = /^[A-Za-z0-9._/-]{1,64}$/

/**
 * The `comment-tag` input, or else the config path: jobs that check different
 * configs get a comment each without having to ask. A tag is for the rest --
 * two jobs on one config with different modes, say.
 */
export function readCommentInstance(get: InputReader): CommentInstance {
  const tag = (get('comment-tag') || '').trim()
  if (tag !== '') {
    if (!TAG.test(tag)) {
      throw new ConfigError(
        `comment-tag may only use letters, digits, ".", "_", "/" and "-", up to 64 of them, got "${tag}"`,
      )
    }
    return { id: `tag=${tag}`, label: tag }
  }
  const config = normalise((get('config') || '').trim() || DEFAULT_CONFIG_PATH)
  const id = `config=${encode(config)}`
  return config === DEFAULT_CONFIG_PATH ? { id } : { id, label: config }
}

/** Put the instance on a rendered comment, just ahead of its closing marker. */
export function stampInstance(body: string, instance: CommentInstance): string {
  const stamp = `${instance.label ? `${code(instance.label)} · ` : ''}<!-- xcstrings-lint:${instance.id} -->`
  const at = body.lastIndexOf(COMMENT_MARKER)
  if (at < 0) return `${body}\n\n<sub>${stamp}${COMMENT_MARKER}</sub>`
  return `${body.slice(0, at)}${stamp}${body.slice(at)}`
}

/**
 * The instance a comment was stamped with, or undefined for one of ours from
 * before instances existed. Only the stamp directly ahead of the closing
 * marker counts.
 */
export function instanceOf(body: string | null | undefined): string | undefined {
  if (!body || !isOurComment(body)) return undefined
  const end = body.trimEnd().replace(/<\/sub>$/, '')
  const before = end.slice(0, end.length - COMMENT_MARKER.length)
  return /<!-- xcstrings-lint:(\S+) -->$/.exec(before)?.[1]
}

function normalise(path: string): string {
  return posix.normalize(path.replace(/\\/g, '/')).replace(/^(\.\/)+/, '')
}

/** Percent-encode anything outside the tag alphabet, so no path can close the comment. */
function encode(value: string): string {
  return value.replace(/[^A-Za-z0-9._/-]/gu, (char) =>
    Buffer.from(char)
      .toString('hex')
      .replace(/../g, (byte) => `%${byte.toUpperCase()}`),
  )
}
