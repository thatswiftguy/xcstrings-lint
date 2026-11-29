import * as core from '@actions/core'
import * as github from '@actions/github'
import { isOurComment } from '../report/comment.js'

/** What the comment reads from the run: `github.context`, or a stand-in in tests. */
export type CommentContext = Pick<typeof github.context, 'payload' | 'eventName' | 'repo'>

export interface CommentLog {
  info(message: string): void
  warning(message: string): void
  debug(message: string): void
}

export interface PostCommentOptions {
  token: string
  /** Defaults to the runner's: `github.context`, a client for `token`, `@actions/core`. */
  context?: CommentContext
  octokit?: ReturnType<typeof github.getOctokit>
  log?: CommentLog
}

/**
 * Post or update the sticky comment: the oldest comment this token wrote that
 * ends in the marker, or a new one when there is none.
 *
 * Never fatal. On a pull request from a fork the token is read-only and this
 * 403s; that is a permissions fact about forks, not a problem with the code
 * under review, so it degrades to a notice and the annotations and job summary
 * carry the result. Switching to `pull_request_target` to get a writable token
 * would run untrusted code with secrets, which is not a trade worth making.
 * The same 403 on a pull request from the repository itself means the workflow
 * lacks `pull-requests: write`, which its author can fix, so that one warns.
 */
export async function postComment(body: string, options: PostCommentOptions): Promise<void> {
  const context = options.context ?? github.context
  const log = options.log ?? core
  const issueNumber = context.payload.pull_request?.number
  if (!issueNumber) {
    log.info(`no pull request associated with the "${context.eventName}" event; skipping comment`)
    return
  }

  if (!options.token) {
    log.info('no github-token supplied; skipping comment')
    return
  }

  try {
    const octokit = options.octokit ?? github.getOctokit(options.token)
    const { owner, repo } = context.repo

    const comments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: issueNumber,
      per_page: 100,
    })

    const candidates = comments.filter((comment) => isOurComment(comment.body))
    const mine = candidates.length > 0 ? await identify(octokit) : () => false
    // Listed oldest first, so every run settles on the same one.
    const existing = candidates.find((comment) => mine(comment.user))

    if (existing) {
      await octokit.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body })
      log.debug(`updated comment ${existing.id}`)
    } else {
      await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body })
      log.debug('created a new comment')
    }
  } catch (error) {
    const status = (error as { status?: number }).status
    const message = error instanceof Error ? error.message : String(error)
    if ((status === 403 || status === 404) && fromFork(context)) {
      log.info(
        'Cannot comment on a pull request from a fork: GitHub gives its workflow a read-only ' +
          'token. Results are in the annotations and the job summary.',
      )
      return
    }
    if (status === 403 || status === 404) {
      // Not a fork, so the workflow was not given the permission. Since 2023
      // that is GitHub's default for new repositories and organisations.
      log.warning(
        `Could not post the PR comment (HTTP ${status}: ${message}). Give the workflow ` +
          '"permissions: pull-requests: write"; the default GITHUB_TOKEN is read-only in many ' +
          'repositories. Results are in the annotations and the job summary.',
      )
      return
    }
    log.warning(`Could not post the comment: ${message}`)
  }
}

/**
 * Whether the PR comes from another repository. A fork that has since been
 * deleted arrives with a null head repo, and is still a fork.
 */
function fromFork(context: CommentContext): boolean {
  const head: unknown = context.payload.pull_request?.head?.repo?.full_name
  const base = context.payload.repository?.full_name
  if (typeof head !== 'string' || typeof base !== 'string') return true
  return head.toLowerCase() !== base.toLowerCase()
}

type Author = { login: string; type: string } | null | undefined

/**
 * Who the token posts as, so that only a comment it wrote is taken for ours.
 *
 * Anyone else's is never adopted, whatever it contains. The marker is
 * invisible, so anyone can put it in a comment, and updating that comment
 * would put the report under their name -- where they can edit "failed" into
 * "passed" -- or, when GitHub refuses the edit, post no report at all.
 * GraphQL's viewer answers for a personal token and an app token alike, where
 * REST /user refuses the latter. When it will not say, fall back to any bot:
 * the GITHUB_TOKEN and app tokens post as bots, people do not.
 */
async function identify(
  octokit: ReturnType<typeof github.getOctokit>,
): Promise<(author: Author) => boolean> {
  try {
    const { viewer } = await octokit.graphql<{ viewer: { login: string } }>('query { viewer { login } }')
    const me = loginKey(viewer.login)
    return (author) => author != null && loginKey(author.login) === me
  } catch {
    return (author) => author?.type === 'Bot'
  }
}

/** REST says `github-actions[bot]` where GraphQL may say `github-actions`. */
function loginKey(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, '')
}
