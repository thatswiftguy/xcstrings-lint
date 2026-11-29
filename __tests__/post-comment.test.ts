import { afterEach, describe, expect, it } from 'vitest'
import { postComment, type PostCommentOptions } from '../src/action/comment.js'
import { instanceOf, stampInstance } from '../src/action/comment-instance.js'
import { COMMENT_MARKER, isOurComment } from '../src/report/comment.js'
import {
  ACTIONS_BOT,
  ALICE,
  octokitFor,
  OWNER,
  PR,
  prContext,
  recordingLog,
  REPO,
  startFakeGitHub,
  type FakeGitHub,
  type FakeGitHubOptions,
} from './github-api.js'

/**
 * `postComment` against a fake GitHub API. Every self-check job runs with
 * `comment: false` and every failure here is deliberately non-fatal, so
 * nothing else would notice this path breaking.
 */

const report = (verdict: string) => `### xcstrings-lint — **${verdict}**\n\n<sub>1 file checked · ${COMMENT_MARKER}</sub>`
const LIST = `GET /repos/${OWNER}/${REPO}/issues/${PR}/comments`
const CREATE = `POST /repos/${OWNER}/${REPO}/issues/${PR}/comments`
const update = (id: number) => `PATCH /repos/${OWNER}/${REPO}/issues/comments/${id}`
const remove = (id: number) => `DELETE /repos/${OWNER}/${REPO}/issues/comments/${id}`

const DEFAULT = 'config=.xcstrings-lint.yml'
const APP = 'config=app.yml'
const WIDGET = 'config=widget.yml'
const stamped = (verdict: string, instance: string) => stampInstance(report(verdict), { id: instance })

let api: FakeGitHub | undefined
afterEach(async () => {
  await api?.close()
  api = undefined
})

async function post(body: string, setup: FakeGitHubOptions = {}, options: Partial<PostCommentOptions> = {}) {
  api = await startFakeGitHub(setup)
  const log = recordingLog()
  await postComment(body, {
    token: 'fake-token',
    instance: DEFAULT,
    context: prContext(),
    octokit: octokitFor(api),
    log,
    ...options,
  })
  // What it changed on the PR; reads and the identity lookup are not writes.
  const writes = api.calls.filter((call) => !call.startsWith('GET ') && call !== 'POST /graphql')
  return { api, log, writes }
}

describe('isOurComment', () => {
  it('needs the marker to close the body, where the renderer puts it', () => {
    expect(isOurComment(report('passed'))).toBe(true)
    expect(isOurComment(`${report('passed')}\n`)).toBe(true)
    expect(isOurComment(`truncated\n${COMMENT_MARKER}`)).toBe(true)
    expect(isOurComment(`see \`${COMMENT_MARKER}\` in the README`)).toBe(false)
    expect(isOurComment(`\`\`\`\n${report('passed')}\n\`\`\``)).toBe(false)
  })
})

describe('postComment', () => {
  it('creates the comment when the PR has none', async () => {
    const { api, writes } = await post(report('failed'))
    expect(writes).toEqual([CREATE])
    expect(api.comments).toHaveLength(1)
    expect(api.comments[0]?.body).toBe(report('failed'))
  })

  it('updates its comment in place on the next run', async () => {
    const { api, writes } = await post(report('passed'), {
      comments: [{ id: 5, body: report('failed'), user: ACTIONS_BOT }],
    })
    expect(writes).toEqual([update(5)])
    expect(api.comments.map((c) => c.body)).toEqual([report('passed')])
  })

  it('finds its comment past the first page', async () => {
    const chatter = Array.from({ length: 150 }, (_, i) => ({ body: `comment ${i}`, user: ALICE }))
    const { api, writes } = await post(report('passed'), {
      comments: [...chatter, { id: 99, body: report('failed'), user: ACTIONS_BOT }],
    })
    expect(api.calls.filter((call) => call.startsWith(LIST))).toHaveLength(2)
    expect(writes).toEqual([update(99)])
  })

  it('prefers the comment the bot wrote over a human one quoting the marker', async () => {
    const { writes } = await post(report('passed'), {
      comments: [
        { id: 3, body: `what is this? ${COMMENT_MARKER}`, user: ALICE },
        { id: 4, body: report('failed'), user: ACTIONS_BOT },
      ],
    })
    expect(writes).toEqual([update(4)])
  })

  describe('adopts only a comment its own token wrote', () => {
    // The marker is invisible, so anyone can plant it. Updating their comment
    // would put the report under their name, where they can edit the verdict.
    const planted = { id: 3, body: `Approved by legal. ${COMMENT_MARKER}`, user: ALICE }

    it('creates its own rather than take over a human comment with the marker', async () => {
      const { api, writes } = await post(report('failed'), { comments: [planted] })
      expect(writes).toEqual([CREATE])
      expect(api.comments.find((c) => c.id === 3)?.body).toBe(planted.body)
    })

    it('matches a personal token by its login', async () => {
      const me = { login: 'ci-user', type: 'User' as const }
      const { writes } = await post(report('passed'), {
        as: me,
        comments: [
          { id: 3, body: report('passed'), user: { login: 'mallory', type: 'User' } },
          { id: 9, body: report('failed'), user: me },
        ],
      })
      expect(writes).toEqual([update(9)])
    })

    it('matches GraphQL and REST spellings of a bot login', async () => {
      const { writes } = await post(report('passed'), {
        viewer: 'github-actions',
        comments: [{ id: 4, body: report('failed'), user: ACTIONS_BOT }],
      })
      expect(writes).toEqual([update(4)])
    })

    it('leaves another bot alone', async () => {
      const { writes } = await post(report('passed'), {
        comments: [{ id: 4, body: report('failed'), user: { login: 'other-app[bot]', type: 'Bot' } }],
      })
      expect(writes).toEqual([CREATE])
    })

    it('falls back to bots only when GitHub will not say who the token is', async () => {
      const refused = await post(report('passed'), { viewer: 403, comments: [planted] })
      expect(refused.writes).toEqual([CREATE])
      await api?.close()

      const bot = await post(report('passed'), {
        viewer: 403,
        comments: [planted, { id: 4, body: report('failed'), user: ACTIONS_BOT }],
      })
      expect(bot.writes).toEqual([update(4)])
    })

    it('does not take its own comment that only quotes the marker', async () => {
      const quoted = { id: 4, body: `Docs: put \`${COMMENT_MARKER}\` in the body.\n\nDone.`, user: ACTIONS_BOT }
      const { writes } = await post(report('passed'), { comments: [quoted] })
      expect(writes).toEqual([CREATE])
    })

    it('asks who it is only when there is a comment to judge', async () => {
      const { api } = await post(report('passed'))
      expect(api.calls).not.toContain('POST /graphql')
    })
  })

  it('skips an event with no pull request', async () => {
    const { log, api } = await post(report('passed'), {}, { context: { ...prContext(), payload: {} } })
    expect(api.calls).toEqual([])
    expect(log.infos.join('\n')).toMatch(/no pull request/)
  })

  it('skips without a token', async () => {
    const { log, api } = await post(report('passed'), {}, { token: '' })
    expect(api.calls).toEqual([])
    expect(log.infos.join('\n')).toMatch(/no github-token/)
  })

  it('is a notice, not a failure, on a fork whose token is read-only', async () => {
    const { log } = await post(report('passed'), { refuse: { [CREATE]: 403 } }, { context: prContext('someone/app') })
    expect(log.warnings).toEqual([])
    expect(log.infos.join('\n')).toMatch(/fork/)
  })

  it('treats a deleted fork, whose head repo is null, as a fork', async () => {
    const { log } = await post(report('passed'), { refuse: { [CREATE]: 403 } }, { context: prContext(null) })
    expect(log.warnings).toEqual([])
    expect(log.infos.join('\n')).toMatch(/fork/)
  })

  it.each([
    ['creating the comment', CREATE, 403],
    ['listing comments', LIST, 404],
  ])('warns on a same-repo PR refused when %s: the workflow lacks the permission', async (_, call, status) => {
    const { log } = await post(report('passed'), { refuse: { [call]: status } })
    expect(log.infos.join('\n')).not.toMatch(/fork/)
    expect(log.warnings).toHaveLength(1)
    expect(log.warnings[0]).toContain('pull-requests: write')
    expect(log.warnings[0]).toContain('Resource not accessible by integration')
    expect(log.warnings[0]).toContain(`HTTP ${status}`)
  })

  it('warns, and does not throw, on any other API error', async () => {
    const { log } = await post(report('passed'), { refuse: { [LIST]: 500 } })
    expect(log.warnings.join('\n')).toMatch(/Could not post the comment/)
  })
})

describe('one sticky comment per instance', () => {
  /** Several runs against one PR, as successive jobs or pushes would be. */
  function onePr(setup: FakeGitHubOptions = {}) {
    let server: Promise<FakeGitHub> | undefined
    return async (body: string, instance: string) => {
      server ??= startFakeGitHub(setup).then((started) => (api = started))
      const started = await server
      await postComment(body, {
        token: 'fake-token',
        instance,
        context: prContext(),
        octokit: octokitFor(started),
        log: recordingLog(),
      })
    }
  }
  const bodies = () => api!.comments.map((c) => c.body)

  it('keeps jobs that check different configs on separate comments', async () => {
    const run = onePr()
    await run(stamped('failed', APP), APP)
    await run(stamped('passed', WIDGET), WIDGET)
    // The widget job passing must not replace the app job's failure.
    expect(bodies()).toEqual([stamped('failed', APP), stamped('passed', WIDGET)])

    await run(stamped('passed', APP), APP)
    expect(bodies()).toEqual([stamped('passed', APP), stamped('passed', WIDGET)])
  })

  it('adopts its comment from before instances existed, and stamps it', async () => {
    const { writes, api } = await post(stamped('passed', DEFAULT), {
      comments: [{ id: 5, body: report('failed'), user: ACTIONS_BOT }],
    })
    expect(writes).toEqual([update(5)])
    expect(instanceOf(api.comments[0]?.body)).toBe(DEFAULT)
  })

  it('never touches a comment stamped for another instance', async () => {
    const theirs = { id: 5, body: stamped('failed', WIDGET), user: ACTIONS_BOT }
    const { writes, api } = await post(stamped('passed', APP), { comments: [theirs] }, { instance: APP })
    expect(writes).toEqual([CREATE])
    expect(api.comments.find((c) => c.id === 5)?.body).toBe(theirs.body)
  })

  it('prefers its stamped comment over an unstamped one', async () => {
    const { writes } = await post(
      stamped('passed', APP),
      {
        comments: [
          { id: 5, body: report('failed'), user: ACTIONS_BOT },
          { id: 6, body: stamped('failed', APP), user: ACTIONS_BOT },
        ],
      },
      { instance: APP },
    )
    expect(writes).toEqual([update(6)])
  })

  it('removes duplicates of its own comment, and nobody else’s', async () => {
    const { writes, log } = await post(
      stamped('passed', APP),
      {
        comments: [
          { id: 5, body: stamped('failed', APP), user: ACTIONS_BOT },
          { id: 6, body: stamped('failed', APP), user: ACTIONS_BOT },
          { id: 7, body: stamped('failed', APP), user: ALICE },
          { id: 8, body: stamped('failed', WIDGET), user: ACTIONS_BOT },
        ],
        // A duplicate that cannot be removed is not worth a warning.
        refuse: { [remove(6)]: 403 },
      },
      { instance: APP },
    )
    expect(writes).toEqual([update(5), remove(6)])
    expect(log.warnings).toEqual([])
  })

  it('does not warn when only the duplicate check after posting fails', async () => {
    const { writes, log } = await post(stamped('passed', APP), { refuse: { [LIST]: { status: 500, after: 1 } } }, { instance: APP })
    expect(writes).toEqual([CREATE])
    expect(log.warnings).toEqual([])
  })

  it('ends with one comment when two runs both found none and both created one', async () => {
    // Neither run's listing is answered until both have asked, so both find
    // none and both create one, however the two happen to be scheduled.
    const run = onePr({ holdListings: 2 })
    await Promise.all([run(stamped('first', APP), APP), run(stamped('second', APP), APP)])
    expect(api!.calls.filter((call) => call === CREATE)).toHaveLength(2)
    expect(api!.comments).toHaveLength(1)
    expect(instanceOf(api!.comments[0]?.body)).toBe(APP)
  })
})
