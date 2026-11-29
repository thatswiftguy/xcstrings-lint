import type { ThresholdShortfall } from '../core/coverage.js'
import type { IssueClass } from '../core/types.js'
import {
  blockingSplit,
  carriedIssues,
  code,
  newWarningCount,
  percent,
  pluralise,
  renderIssueBreakdown,
  renderKeySections,
  renderLanguageTable,
  showsCatalogs,
  warningIssues,
  type ReportInput,
} from './model.js'

/**
 * Hidden marker used to find our own comment on re-runs.
 *
 * The comment is sticky: we search the PR for this marker and PATCH the comment
 * that carries it, so a branch with twenty pushes has one comment, not twenty.
 */
export const COMMENT_MARKER = '<!-- xcstrings-lint -->'

/** GitHub rejects comment bodies over 65536 characters. Leave headroom. */
export const MAX_COMMENT_LENGTH = 60000

const MAX_DETAIL_ROWS = 40
/** Context, not the finding -- show less of it. */
const MAX_CONTEXT_ROWS = 20

/**
 * Render the sticky comment.
 *
 * Layout is deliberately two-tier. A reviewer opening the PR should learn what
 * is broken and where in about three seconds -- one headline, one grouped
 * table -- and everything past that is collapsed until they ask for it. The
 * detail matters, but not before they know whether it concerns them.
 */
export function renderComment(input: ReportInput): string {
  const status = input.passed ? '**passed**' : '**failed**'
  const lines: string[] = [`### 🌍 xcstrings-lint — ${status}`, '', headline(input), '']

  const summary = renderLanguageTable(input.result.languages, input.blocking)
  if (summary) lines.push(summary, '')

  // In full mode with a base the backlog blocks too. The author's own issues
  // come first with their own row budget, so a long backlog cannot push them
  // out of the comment, and the rest are labelled for what they are.
  const { introduced, carried } = blockingSplit(input)
  const note = carried.length > 0 ? 'new in this change' : undefined
  const showCatalog = showsCatalogs(input)
  for (const section of renderKeySections(introduced, input.result.languages, MAX_DETAIL_ROWS, {
    note,
    showCatalog,
  })) {
    lines.push(section, '')
  }
  lines.push(...collapsedSection(input, carried, 'Already on the base branch', 'still blocking'))

  // Everything that does not block gets a section of its own rather than a bare
  // count, and pre-existing problems are kept apart from warnings. A reviewer
  // who wants to know what else is off should not have to guess which of these
  // two very different things they are looking at.
  lines.push(
    ...collapsedSection(input, carriedIssues(input), 'Pre-existing issues', 'not introduced by this change'),
    ...collapsedSection(input, warningIssues(input), 'Warnings', warningsNote(input)),
  )

  if (input.fixed.length > 0) {
    lines.push(`✅ ${pluralise(input.fixed.length, 'issue')} fixed by this change.`, '')
  }

  lines.push(footer(input))
  return truncate(lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd())
}

function collapsedSection(
  input: ReportInput,
  issues: ReportInput['issues'],
  label: string,
  note: string,
): string[] {
  if (issues.length === 0) return []
  return [
    `<details><summary><b>${label}</b> · ${issues.length} — ${note}</summary>`,
    '',
    renderIssueBreakdown(issues, input.result.languages, MAX_CONTEXT_ROWS, {
      showCatalog: showsCatalogs(input),
    }),
    '',
    '</details>',
    '',
  ]
}

/** With a base, everything in Warnings is this change's; say so. */
function warningsNote(input: ReportInput): string {
  return input.comparedToBase ? 'new in this change, not blocking' : 'not blocking'
}

function headline(input: ReportInput): string {
  const base = input.baseLabel ? code(input.baseLabel) : 'the base branch'

  if (input.blocking.length === 0) {
    if (input.shortfalls.length > 0) return `${belowThresholdSentence(input.shortfalls, input.threshold)}.`
    if (input.mode === 'ratchet') {
      // Nothing new blocks, which is not the same as nothing new: a fresh
      // needs_review or a %d/%ld change is a warning, so it passes, and it is
      // listed below as this change's own.
      const fresh = newWarningCount(input)
      return fresh > 0
        ? `No new blocking issues vs ${base} — ${pluralise(fresh, 'new warning')}.`
        : `No new localization issues vs ${base}.`
    }
    return passingCoverage(input)
  }

  const keys = new Set(input.blocking.map((issue) => JSON.stringify([issue.catalog, issue.key]))).size
  const languages = new Set(input.blocking.map((issue) => issue.language).filter(Boolean)).size
  const noun = input.mode === 'ratchet' ? 'new issue' : 'issue'
  const against =
    input.mode === 'ratchet'
      ? ` vs ${base}`
      : input.comparedToBase
        ? ` (${blockingSplit(input).introduced.length} new vs ${base})`
        : ''
  // A duplicate or stale key belongs to no language; "across 0 languages" is
  // not a fact anyone needs.
  const where = languages > 0 ? ` across ${pluralise(languages, 'language')}` : ''

  const issues = `**${pluralise(input.blocking.length, noun)}**${against} — ${pluralise(keys, 'key')}${where}.`

  const residual = residualShortfalls(input)
  if (residual.length === 0) return issues
  const fixing = input.blocking.length === 1 ? 'it' : 'them'
  return `${issues} Fixing ${fixing} still leaves ${belowThresholdSentence(residual, input.threshold)}.`
}

function belowThresholdSentence(shortfalls: ThresholdShortfall[], threshold: number): string {
  return (
    `**${pluralise(shortfalls.length, 'language')}** below the ${percent(threshold)} threshold: ` +
    shortfalls.map((s) => `${code(s.language)} at ${percent(s.percent)}`).join(', ')
  )
}

/** The classes that are one untranslated string each, so fixing one lifts coverage. */
const INCOMPLETE: ReadonlySet<IssueClass> = new Set(['missing', 'empty', 'new'])

/**
 * Languages that stay below the threshold once every listed issue is fixed.
 *
 * The comment counts issues and leaves percentages to the job summary, and
 * under the default failOn that is the whole story: every untranslated string
 * blocks, so fixing the list clears the shortfall too. With missing or new
 * moved to warnOn it is not. The run fails on a de crash *and* on fr's
 * coverage, and a comment naming only the crash sends the author back for a
 * second failure it never mentioned.
 */
function residualShortfalls(input: ReportInput): ThresholdShortfall[] {
  return input.shortfalls.filter((shortfall) => {
    // A required language no catalog has: nothing listed can fix that.
    if (shortfall.translatable === 0) return true
    const fixable = input.blocking.filter(
      (issue) => issue.language === shortfall.language && INCOMPLETE.has(issue.class),
    ).length
    // The same comparison belowThreshold makes, on the counts after the fix.
    return ((shortfall.translated + fixable) / shortfall.translatable) * 100 < shortfall.threshold
  })
}

/**
 * A pass is not the same as complete. With a threshold under 100, or with
 * `missing` moved to warnOn, a run passes with strings still untranslated, and
 * "fully translated" would be a claim the job summary's coverage table -- and
 * the comment's own Warnings section -- contradicts.
 */
function passingCoverage(input: ReportInput): string {
  // Counts, not the rounded percentage, for the same reason the gate uses them.
  const lowest = Object.values(input.result.coverage)
    .filter((coverage) => coverage.translated < coverage.translatable)
    .sort((a, b) => a.percent - b.percent || a.language.localeCompare(b.language))[0]
  if (!lowest) return `Every language is fully translated across ${pluralise(input.filesScanned, 'file')}.`
  return (
    `Every language meets the ${percent(input.threshold)} threshold — ` +
    `the lowest is ${code(lowest.language)} at ${percent(lowest.percent)}.`
  )
}

function footer(input: ReportInput): string {
  const parts = [`${pluralise(input.filesScanned, 'file')} checked`]
  if (input.mode === 'ratchet') parts.push('gate: new issues only')
  if (input.annotationsDropped) {
    parts.push(`${input.annotationsDropped} annotations not shown inline — see the job summary`)
  }
  return `<sub>${parts.join(' · ')} · ${COMMENT_MARKER}</sub>`
}

/**
 * Trim an over-long body without losing the marker, which is what makes the
 * comment sticky -- a truncated body that dropped it would orphan the comment
 * and post a fresh one on every push.
 */
export function truncate(body: string, limit = MAX_COMMENT_LENGTH): string {
  if (body.length <= limit) return body

  const notice = '\n\n_Report truncated._\n'
  const marker = body.endsWith('</sub>') ? `\n<sub>${COMMENT_MARKER}</sub>` : `\n${COMMENT_MARKER}`
  const room = limit - notice.length - marker.length
  return `${body.slice(0, Math.max(0, room)).trimEnd()}${notice}${marker}`
}

export function isOurComment(body: string | undefined | null): boolean {
  return typeof body === 'string' && body.includes(COMMENT_MARKER)
}
