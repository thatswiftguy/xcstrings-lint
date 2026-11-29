import { meetsThreshold, type ThresholdShortfall } from '../core/coverage.js'
import type { IssueClass } from '../core/types.js'
import {
  blockingSplit,
  carriedIssues,
  code,
  cutToFit,
  newWarningCount,
  percent,
  pluralise,
  renderBaseCaveats,
  renderIssueBreakdown,
  renderKeySections,
  renderLanguageTable,
  showsCatalogs,
  warningIssues,
  type KeySectionOptions,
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

interface RowBudget {
  /** Rows per section that blocks. */
  detail: number
  /** Context, not the finding -- show less of it. */
  context: number
}

/**
 * Rows per section, tried in order until the comment fits. Long keys -- SwiftUI
 * makes a paragraph of legal text a key -- can push the full 40 past GitHub's
 * limit. Fewer rows keeps every section, its count and the footer; cutting the
 * body would lose whatever came last.
 */
const ROW_BUDGETS: readonly RowBudget[] = [
  { detail: 40, context: 20 },
  { detail: 20, context: 10 },
  { detail: 10, context: 5 },
  { detail: 3, context: 1 },
  { detail: 0, context: 0 },
]

/**
 * Render the sticky comment.
 *
 * Layout is deliberately two-tier. A reviewer opening the PR should learn what
 * is broken and where in about three seconds -- one headline, one grouped
 * table -- and everything past that is collapsed until they ask for it. The
 * detail matters, but not before they know whether it concerns them.
 */
export function renderComment(input: ReportInput): string {
  let body = ''
  for (const rows of ROW_BUDGETS) {
    body = renderWithin(input, rows)
    if (body.length <= MAX_COMMENT_LENGTH) return body
  }
  return truncate(body)
}

function renderWithin(input: ReportInput, rows: RowBudget): string {
  const status = input.passed ? '**passed**' : '**failed**'
  const lines: string[] = [`### 🌍 xcstrings-lint — ${status}`, '', headline(input), '']
  for (const caveat of renderBaseCaveats(input)) lines.push(caveat, '')

  const summary = renderLanguageTable(input.result.languages, input.blocking)
  if (summary) lines.push(summary, '')

  // In full mode with a base the backlog blocks too. The author's own issues
  // come first with their own row budget, so a long backlog cannot push them
  // out of the comment, and the rest are labelled for what they are.
  const { introduced, carried } = blockingSplit(input)
  const note = carried.length > 0 ? 'new in this change' : undefined
  for (const section of renderKeySections(introduced, input.result.languages, rows.detail, {
    ...rowOptions(input),
    note,
  })) {
    lines.push(section, '')
  }
  lines.push(...collapsedSection(input, carried, 'Already on the base branch', 'still blocking', rows))

  // Everything that does not block gets a section of its own rather than a bare
  // count, and pre-existing problems are kept apart from warnings. A reviewer
  // who wants to know what else is off should not have to guess which of these
  // two very different things they are looking at.
  lines.push(
    ...collapsedSection(input, carriedIssues(input), 'Pre-existing issues', 'not introduced by this change', rows),
    ...collapsedSection(input, warningIssues(input), 'Warnings', warningsNote(input), rows),
  )

  if (input.fixed.length > 0) {
    lines.push(`✅ ${pluralise(input.fixed.length, 'issue')} fixed by this change.`, '')
  }

  lines.push(footer(input))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}

function collapsedSection(
  input: ReportInput,
  issues: ReportInput['issues'],
  label: string,
  note: string,
  rows: RowBudget,
): string[] {
  if (issues.length === 0) return []
  return [
    `<details><summary><b>${label}</b> · ${issues.length} — ${note}</summary>`,
    '',
    renderIssueBreakdown(issues, input.result.languages, rows.context, rowOptions(input)),
    '',
    '</details>',
    '',
  ]
}

/**
 * The comment is a glance and leaves rows out; the job summary names every key,
 * so the line counting what is left out says where to find it.
 */
function rowOptions(input: ReportInput): KeySectionOptions {
  return { showCatalog: showsCatalogs(input), overflowHint: 'see the job summary' }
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
  const noun = input.mode === 'ratchet' ? 'new issue' : 'issue'
  const against =
    input.mode === 'ratchet'
      ? ` vs ${base}`
      : input.comparedToBase
        ? ` (${blockingSplit(input).introduced.length} new vs ${base})`
        : ''
  const where = languagesAffected(input)

  const issues = `**${pluralise(input.blocking.length, noun)}**${against} — ${pluralise(keys, 'key')}${where}.`

  const residual = residualShortfalls(input)
  if (residual.length === 0) return issues
  const fixing = input.blocking.length === 1 ? 'it' : 'them'
  return `${issues} Fixing ${fixing} still leaves ${belowThresholdSentence(residual, input.threshold)}.`
}

/**
 * ` across 2 languages`, ` across 1 language and the source language`, or
 * ` in the source language`.
 *
 * A language that is not a target is a source language: an empty English
 * string is not one more language waiting on a translator, and counting it
 * made "across 2 languages" of a project with one. A duplicate or stale key
 * belongs to no language at all; "across 0 languages" is not a fact anyone
 * needs, so nothing is said.
 */
function languagesAffected(input: ReportInput): string {
  const targets = new Set(input.result.languages)
  const affected = new Set<string>()
  for (const issue of input.blocking) if (issue.language) affected.add(issue.language)
  const translated = [...affected].filter((language) => targets.has(language)).length
  const sources = affected.size - translated

  const source =
    sources === 0 ? '' : sources === 1 ? 'the source language' : `${sources} source languages`
  if (translated === 0) return source ? ` in ${source}` : ''
  const across = ` across ${pluralise(translated, 'language')}`
  return source ? `${across} and ${source}` : across
}

function belowThresholdSentence(shortfalls: ThresholdShortfall[], threshold: number): string {
  return (
    // The threshold as the user wrote it: rounding 99.95 to one place says 100.
    `**${pluralise(shortfalls.length, 'language')}** below the ${threshold}% threshold: ` +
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
    // The gate's own comparison, on the counts after the fix. Dividing first
    // put 29 of 100 at 28.999...%, so the comment said a fix that clears a 29%
    // gate would still leave the language below it.
    return !meetsThreshold(shortfall.translated + fixable, shortfall.translatable, shortfall.threshold)
  })
}

/**
 * A pass is not the same as complete. With a threshold under 100, or with
 * `missing` moved to warnOn, a run passes with strings still untranslated, and
 * "fully translated" would be a claim the job summary's coverage table -- and
 * the comment's own Warnings section -- contradicts.
 */
function passingCoverage(input: ReportInput): string {
  const measured = Object.values(input.result.coverage)
  // Only source languages: nothing was measured, so "every language is fully
  // translated" would be true of nothing and read as a result.
  if (measured.length === 0) {
    return `No target languages to check across ${pluralise(input.filesScanned, 'file')}.`
  }
  // Counts, not the rounded percentage, for the same reason the gate uses them.
  const lowest = measured
    .filter((coverage) => coverage.translated < coverage.translatable)
    .sort((a, b) => a.percent - b.percent || a.language.localeCompare(b.language))[0]
  if (!lowest) return `Every language is fully translated across ${pluralise(input.filesScanned, 'file')}.`
  return (
    `Every language meets the ${input.threshold}% threshold — ` +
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
 *
 * The footer is kept whole rather than rebuilt around the marker: it is the
 * line that says how many annotations were dropped and where to find them,
 * and a report big enough to be cut is exactly the one that needs it. The
 * notice goes outside every `<details>`, or nobody would see it.
 */
export function truncate(body: string, limit = MAX_COMMENT_LENGTH): string {
  if (body.length <= limit) return body

  const notice = '_Report truncated._ The full list is in the job summary.'
  const bare = `<sub>${COMMENT_MARKER}</sub>`
  const lastBreak = body.lastIndexOf('\n')
  const lastLine = body.slice(lastBreak + 1)
  const hasFooter = lastLine.startsWith('<sub>') && lastLine.includes(COMMENT_MARKER)
  const head = hasFooter ? body.slice(0, Math.max(0, lastBreak)) : body
  // A footer that would crowd out the report itself is not worth keeping.
  const footer = hasFooter && lastLine.length <= limit / 4 ? lastLine : bare

  const fits = (text: string) => text.length <= limit
  const cut = cutToFit(head, `${notice}\n\n${footer}`, fits)
  if (fits(cut)) return cut
  // A limit too small for the notice: the marker is the one thing that must stay.
  return fits(bare) ? bare : COMMENT_MARKER
}

/**
 * Whether a body is a report this action rendered: the marker has to close it,
 * where footer() and truncate() put it. Anywhere else -- in a code fence, in
 * prose -- it is someone quoting the marker, not our report.
 */
export function isOurComment(body: string | undefined | null): boolean {
  if (typeof body !== 'string') return false
  const end = body.trimEnd()
  return end.endsWith(COMMENT_MARKER) || end.endsWith(`${COMMENT_MARKER}</sub>`)
}
