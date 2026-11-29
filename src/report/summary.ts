import type { CatalogParseError, Issue } from '../core/types.js'
import {
  blockingSplit,
  carriedIssues,
  code,
  cutToFit,
  escapeText,
  newWarningCount,
  pluralise,
  renderCoverageTable,
  renderIssueBreakdown,
  renderKeySections,
  renderLanguageTable,
  showsCatalogs,
  warningIssues,
  type ReportInput,
} from './model.js'

/**
 * The job summary is the surface that always works.
 *
 * It needs no token, survives fork pull requests where the comment API is
 * read-only, and has no annotation cap -- so it carries the complete picture and
 * the other two surfaces can be lossy without anything being lost.
 */

/**
 * The runner refuses a step summary over 1 MiB -- measured in UTF-8 bytes, and
 * it drops the whole summary, not the tail. A Japanese or Chinese source
 * catalog, whose keys are the source sentences at three bytes a character,
 * passes 1 MiB long before it passes a million characters. Stay inside it.
 */
export const MAX_SUMMARY_BYTES = 1_000_000

/**
 * Rows per list, tried in order until the summary fits. Fewer rows keeps every
 * section and the coverage table; cutting the body would lose whatever came last.
 */
const ROW_BUDGETS: readonly number[] = [200, 50, 10, 0]

function fitsSummary(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= MAX_SUMMARY_BYTES
}

export function renderSummary(input: ReportInput): string {
  let body = ''
  for (const [step, maxRows] of ROW_BUDGETS.entries()) {
    body = renderWithin(input, maxRows, step > 0)
    if (fitsSummary(body)) return body
  }
  return cutToFit(body, "_Summary truncated to fit GitHub's 1 MiB limit._", fitsSummary)
}

function renderWithin(input: ReportInput, maxRows: number, shortened: boolean): string {
  const languages = input.result.languages
  const lines: string[] = [
    `## 🌍 xcstrings-lint — ${input.passed ? 'passed' : 'failed'}`,
    '',
    ...describeRun(input),
    '',
  ]

  if (shortened) {
    lines.push(
      maxRows === 0
        ? "_Keys are not listed: the list is over GitHub's 1 MiB limit for a job summary. The counts are complete._"
        : `_Each list shows at most ${maxRows} rows, to stay under GitHub's 1 MiB limit for a job summary. The counts are complete._`,
      '',
    )
  }

  if (input.blocking.length > 0) {
    lines.push(`### ${input.mode === 'ratchet' ? 'New issues' : 'Issues'}`, '')
    const grouped = renderLanguageTable(languages, input.blocking)
    if (grouped) lines.push(grouped, '')
    // The same split as the comment: the change's own issues, then the backlog
    // that full mode blocks on too.
    const { introduced, carried } = blockingSplit(input)
    const note = carried.length > 0 ? 'new in this change' : undefined
    const showCatalog = showsCatalogs(input)
    for (const section of renderKeySections(introduced, languages, maxRows, {
      note,
      showCatalog,
      details: true,
    })) {
      lines.push(section, '')
    }
    lines.push(
      ...section(input, carried, `Already on the base branch · ${carried.length} — still blocking`, maxRows),
    )
  }

  // Percentages live here and not in the PR comment: this is the surface people
  // open when they want the standing number, rather than the one thing that
  // changed in front of them.
  lines.push('### Coverage', '', renderCoverageTable(input), '')

  const backlog = carriedIssues(input)
  const warnings = warningIssues(input)
  lines.push(
    ...section(input, backlog, `Pre-existing issues · ${backlog.length}`, maxRows),
    ...section(
      input,
      warnings,
      `Warnings · ${warnings.length}${input.comparedToBase ? ' — new in this change' : ''}`,
      maxRows,
    ),
    ...section(input, input.fixed, `Fixed by this change · ${input.fixed.length}`, maxRows),
  )

  if (input.annotationsDropped) {
    lines.push(
      `_${input.annotationsDropped} annotations were not shown inline; GitHub caps them per step._`,
      '',
    )
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}

function section(input: ReportInput, issues: Issue[], title: string, maxRows: number): string[] {
  if (issues.length === 0) return []
  return [
    `<details><summary>${title}</summary>`,
    '',
    renderIssueBreakdown(issues, input.result.languages, maxRows, {
      showCatalog: showsCatalogs(input),
      details: true,
    }),
    '',
    '</details>',
    '',
  ]
}

function describeRun(input: ReportInput): string[] {
  const scope =
    `Checked ${pluralise(input.filesScanned, 'file')} — ` +
    `${pluralise(input.result.catalogs.length, 'catalog')} across ` +
    `${pluralise(input.result.languages.length, 'language')}.`

  const attribution = input.comparedToBase
    ? `${pluralise(input.newIssues.length, 'issue')} new vs ${
        input.baseLabel ? code(input.baseLabel) : 'the base branch'
      }, ${input.preExisting.length} pre-existing.`
    : ''

  // As in the comment: nothing new blocking is not nothing new, and the
  // attribution line below would say so two lines later.
  const fresh = newWarningCount(input)
  const headline =
    input.blocking.length === 0 && input.shortfalls.length === 0
      ? input.mode === 'ratchet'
        ? fresh > 0
          ? `No new blocking issues; ${pluralise(fresh, 'new warning')}.`
          : 'No new localization issues.'
        : `Every language is at or above ${input.threshold}% coverage.`
      : [
          input.blocking.length > 0 ? pluralise(input.blocking.length, 'blocking issue') : '',
          input.shortfalls.length > 0
            ? `${pluralise(input.shortfalls.length, 'language')} below the ${input.threshold}% threshold`
            : '',
        ]
          .filter(Boolean)
          .join(', ') + '.'

  return [headline, '', scope, ...(attribution ? ['', attribution] : [])]
}

/**
 * Parse failures get their own block. These are a different kind of problem
 * from an incomplete translation -- the tool could not read the file at all --
 * and they exit 2 rather than 1.
 */
export function renderParseErrors(errors: CatalogParseError[]): string {
  if (errors.length === 0) return ''
  const footnote = '_This is a configuration or file problem, not a translation gap._'
  const body = [
    `## 🌍 xcstrings-lint — could not read ${pluralise(errors.length, 'file')}`,
    '',
    // Parse errors quote what they could not read: keys, `<key>` tags, values.
    ...errors.map((error) => `- ${code(error.file)} — ${escapeText(error.message)}`),
    '',
    footnote,
  ].join('\n')
  // The same file and the same 1 MiB limit as the report itself.
  return fitsSummary(body)
    ? body
    : cutToFit(body, `_Truncated to fit GitHub's 1 MiB limit._\n\n${footnote}`, fitsSummary)
}
