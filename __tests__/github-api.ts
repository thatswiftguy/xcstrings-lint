import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as github from '@actions/github'
import type { CommentContext, CommentLog } from '../src/action/comment.js'

/**
 * A stand-in for the slice of the GitHub REST and GraphQL API the sticky
 * comment uses, served on 127.0.0.1 so `postComment` runs through the real
 * Octokit -- pagination, the endpoint methods, error mapping and all -- rather
 * than through a mock of it. A dependency bump that changes any of that fails
 * here instead of silently losing the comment on every consumer's PR.
 */

export interface FakeUser {
  login: string
  type: 'Bot' | 'User'
}

export interface FakeComment {
  id: number
  body: string
  user: FakeUser
}

export const ACTIONS_BOT: FakeUser = { login: 'github-actions[bot]', type: 'Bot' }
export const ALICE: FakeUser = { login: 'alice', type: 'User' }

export const OWNER = 'acme'
export const REPO = 'app'
export const PR = 7

export interface FakeGitHubOptions {
  /** Who the token acts as: the author of every comment it creates. */
  as?: FakeUser
  /** What GraphQL `viewer` answers: a login, or an HTTP status for a refusal. */
  viewer?: string | number
  comments?: Array<Omit<FakeComment, 'id'> & { id?: number }>
  /**
   * Refuse requests whose "METHOD /path" starts with a key, with that status;
   * or only after letting the first `after` of them through.
   */
  refuse?: Record<string, number | { status: number; after: number }>
  pageSize?: number
  /**
   * Answer none of the first this-many comment listings until all of them
   * have arrived, so that many runs all list before any of them can write.
   *
   * A delay on every listing stood in for this and made it a race: a run
   * whose listing arrived 10 ms after another's was answered after the other
   * run had already created its comment, found it, and never created its own.
   */
  holdListings?: number
}

export interface FakeGitHub {
  url: string
  comments: FakeComment[]
  /** "METHOD /path" of every request, in order. */
  calls: string[]
  close(): Promise<void>
}

export async function startFakeGitHub(options: FakeGitHubOptions = {}): Promise<FakeGitHub> {
  const as = options.as ?? ACTIONS_BOT
  const pageSize = options.pageSize ?? 100
  let nextId = 1000
  const comments: FakeComment[] = (options.comments ?? []).map((comment) => ({
    ...comment,
    id: comment.id ?? nextId++,
  }))
  const calls: string[] = []
  let heldListings = 0
  let releaseListings = () => {}
  const listingsReleased = new Promise<void>((resolve) => (releaseListings = resolve))

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const call = `${req.method} ${url.pathname}`
    calls.push(call)
    const payload = await readJson(req)

    for (const [prefix, rule] of Object.entries(options.refuse ?? {})) {
      if (!call.startsWith(prefix)) continue
      const { status, after } = typeof rule === 'number' ? { status: rule, after: 0 } : rule
      if (calls.filter((seen) => seen.startsWith(prefix)).length > after) {
        return send(res, status, { message: 'Resource not accessible by integration' })
      }
    }

    const issueComments = `/repos/${OWNER}/${REPO}/issues/${PR}/comments`
    const oneComment = new RegExp(`^/repos/${OWNER}/${REPO}/issues/comments/(\\d+)$`)
    const id = Number(oneComment.exec(url.pathname)?.[1])
    const existing = comments.find((comment) => comment.id === id)

    if (call === 'POST /graphql') {
      if (typeof options.viewer === 'number') {
        return send(res, options.viewer, { message: 'Resource not accessible by integration' })
      }
      return send(res, 200, { data: { viewer: { login: options.viewer ?? as.login } } })
    }
    if (call === `GET ${issueComments}`) {
      const hold = options.holdListings ?? 0
      if (heldListings < hold) {
        if (++heldListings === hold) releaseListings()
        // Every held listing reads the comments only after the last one has
        // arrived, and none of their runs can have written anything by then.
        await listingsReleased
      }
      const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 30), pageSize)
      const page = Number(url.searchParams.get('page') ?? 1)
      const slice = comments.slice((page - 1) * perPage, page * perPage)
      if (page * perPage < comments.length) {
        const next = new URL(url)
        next.searchParams.set('page', String(page + 1))
        res.setHeader('Link', `<http://${req.headers.host}${next.pathname}${next.search}>; rel="next"`)
      }
      return send(res, 200, slice)
    }
    if (call === `POST ${issueComments}`) {
      const created = { id: nextId++, body: String(payload.body), user: as }
      comments.push(created)
      return send(res, 201, created)
    }
    if (req.method === 'PATCH' && existing) {
      existing.body = String(payload.body)
      return send(res, 200, existing)
    }
    if (req.method === 'DELETE' && existing) {
      comments.splice(comments.indexOf(existing), 1)
      return send(res, 204)
    }
    return send(res, 404, { message: 'Not Found' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    comments,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** A real Octokit pointed at the fake. */
export function octokitFor(api: FakeGitHub): ReturnType<typeof github.getOctokit> {
  return github.getOctokit('fake-token', { baseUrl: api.url, request: { fetch: globalThis.fetch } })
}

/** A pull_request event context for PR #7, from a fork when `headRepo` says so. */
export function prContext(headRepo: string | null = `${OWNER}/${REPO}`): CommentContext {
  return {
    eventName: 'pull_request',
    repo: { owner: OWNER, repo: REPO },
    payload: {
      repository: { full_name: `${OWNER}/${REPO}`, name: REPO, owner: { login: OWNER } },
      pull_request: {
        number: PR,
        head: { repo: headRepo === null ? null : { full_name: headRepo } },
      },
    },
  }
}

export interface RecordingLog extends CommentLog {
  infos: string[]
  warnings: string[]
}

export function recordingLog(): RecordingLog {
  const log: RecordingLog = {
    infos: [],
    warnings: [],
    info: (message) => void log.infos.push(message),
    warning: (message) => void log.warnings.push(message),
    debug: () => {},
  }
  return log
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of req) text += String(chunk)
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  res.statusCode = status
  if (body === undefined) return void res.end()
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}
