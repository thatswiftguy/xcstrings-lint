import { describe, expect, it } from 'vitest'
import { instanceOf, readCommentInstance, stampInstance } from '../src/action/comment-instance.js'
import { ConfigError } from '../src/core/config.js'
import { COMMENT_MARKER, isOurComment, truncate } from '../src/report/comment.js'

const read = (inputs: Record<string, string>) => readCommentInstance((name) => inputs[name] ?? '')
const body = `### xcstrings-lint — **passed**\n\n<sub>1 file checked · ${COMMENT_MARKER}</sub>`

describe('readCommentInstance', () => {
  it('is the config path, with nothing shown for the zero-config default', () => {
    expect(read({})).toEqual({ id: 'config=.xcstrings-lint.yml' })
    expect(read({ config: './.xcstrings-lint.yml' })).toEqual({ id: 'config=.xcstrings-lint.yml' })
    expect(read({ config: 'ci/app.yml' })).toEqual({ id: 'config=ci/app.yml', label: 'ci/app.yml' })
    expect(read({ config: './ci/../app.yml' })).toEqual({ id: 'config=app.yml', label: 'app.yml' })
  })

  it('is the comment-tag when one is given', () => {
    expect(read({ 'comment-tag': ' widget ', config: 'app.yml' })).toEqual({
      id: 'tag=widget',
      label: 'widget',
    })
  })

  it.each(['a b', 'x-->', 'two\nlines', 'a'.repeat(65), '`tick`'])(
    'refuses a tag that could break the marker: %j',
    (tag) => {
      expect(() => read({ 'comment-tag': tag })).toThrow(ConfigError)
    },
  )

  it('encodes a config path that could break the marker', () => {
    const { id } = read({ config: 'my config/--> x.yml' })
    expect(id).not.toMatch(/\s|-->/)
    expect(instanceOf(stampInstance(body, { id }))).toBe(id)
  })
})

describe('stampInstance', () => {
  it('sits right before the marker, which stays as it was', () => {
    const stamped = stampInstance(body, { id: 'config=.xcstrings-lint.yml' })
    expect(stamped).toBe(
      `### xcstrings-lint — **passed**\n\n<sub>1 file checked · ` +
        `<!-- xcstrings-lint:config=.xcstrings-lint.yml -->${COMMENT_MARKER}</sub>`,
    )
    expect(isOurComment(stamped)).toBe(true)
  })

  it('names a non-default instance in the footer', () => {
    expect(stampInstance(body, { id: 'tag=widget', label: 'widget' })).toContain(
      '1 file checked · `widget` · <!--',
    )
  })

  it('survives a truncated body', () => {
    const long = `${'x'.repeat(1000)}\n\n<sub>1 file checked · ${COMMENT_MARKER}</sub>`
    expect(instanceOf(stampInstance(truncate(long, 300), { id: 'tag=a' }))).toBe('tag=a')
  })
})

describe('instanceOf', () => {
  it('is undefined for a comment from before instances', () => {
    expect(instanceOf(body)).toBeUndefined()
  })

  it('reads only the stamp that closes the comment', () => {
    const quoting = `<!-- xcstrings-lint:tag=other --> was the old one\n\n${stampInstance(body, { id: 'tag=me' })}`
    expect(instanceOf(quoting)).toBe('tag=me')
    expect(instanceOf(`<!-- xcstrings-lint:tag=other -->\n\n${body}`)).toBeUndefined()
  })
})
