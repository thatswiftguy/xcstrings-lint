import type { CatalogParseError } from '../core/types.js'
import { COMMENT_MARKER, truncate } from './comment.js'
import { code, escapeText, unreadableCount } from './model.js'

/**
 * Reports for a run that stopped before it reached a verdict.
 *
 * They exist so that stopping is never silent. The sticky comment is edited in
 * place, so a run that returned without touching it left the previous push's
 * verdict standing -- "passed" on a PR whose catalog now holds merge-conflict
 * markers, which is the one failure mode that looks exactly like success.
 */

export interface RunProblem {
  /** One sentence: what stopped the run. */
  headline: string
  /** Markdown under it: the files that could not be read, or the error itself. */
  detail: string
}

export function unreadableFiles(errors: CatalogParseError[]): RunProblem {
  return {
    headline: `Could not read ${unreadableCount(errors, 'catalog file')}, so this commit has no verdict.`,
    detail: [
      // The messages quote what could not be read -- keys, tags, values -- so
      // they are escaped here as the job summary escapes them.
      ...errors.map((error) => `- ${code(error.file)} — ${escapeText(error.message)}`),
      '',
      '_This is a file problem, not a translation gap._',
    ].join('\n'),
  }
}

/** A configuration or base-branch error: the run never got as far as the catalogs. */
export function stoppedBy(message: string): RunProblem {
  return {
    headline: 'The check stopped before it read any translations, so this commit has no verdict.',
    detail: fenced(message),
  }
}

export function crashed(message: string): RunProblem {
  return {
    headline:
      'The action failed unexpectedly, so this commit has no verdict. ' +
      'This is a bug in xcstrings-lint, not a problem with your translations.',
    detail: fenced(message),
  }
}

export function renderCouldNotRunComment(problem: RunProblem): string {
  return truncate(
    [
      '### 🌍 xcstrings-lint — **could not run**',
      '',
      `**${problem.headline}**`,
      '',
      problem.detail,
      '',
      // The marker is what lets the next successful run find this comment and
      // replace it, rather than posting a second one beside it.
      `<sub>no verdict · ${COMMENT_MARKER}</sub>`,
    ].join('\n'),
  )
}

export function renderCouldNotRunSummary(problem: RunProblem): string {
  return ['## 🌍 xcstrings-lint — could not run', '', `**${problem.headline}**`, '', problem.detail].join(
    '\n',
  )
}

/** A code block no backtick run in `text` can close early. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text}\n${fence}`
}
