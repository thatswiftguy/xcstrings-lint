import type { CatalogParseError, Issue } from '../core/types.js'
import {
  blockingSplit,
  carriedIssues,
  code,
  cutToFit,
  escapeText,
  newWarningCount,
  passingCoverage,
  pluralise,
  renderBaseCaveats,
  renderCoverageTable,
  renderIssueBreakdown,
  renderKeySections,
  renderLanguageTable,
  showsCatalogs,
  unreadableCount,
  warningIssues,
  type KeySectionOptions,
  type ReportInput,
} from './model.js'

/**
 * The job summary is the surface that always works.
 *
 * It needs no token, survives fork pull requests where the comment API is
 * read-only, and has no annotation cap -- so it carries the complete picture:
 * every key, every language it is missing from, every detail. The other two
 * surfaces can be lossy because this one is not, and they point here. The one
 * limit it has is GitHub's 1 MiB per summary; a report past that lists fewer
 * rows and says so, and every count stays complete.
 */

/**
 * The runner refuses a step summary over 1 MiB -- measured in UTF-8 bytes, and
 * it drops the whole summary, not the tail. A Japanese or Chinese source
 * catalog, whose keys are the source sentences at three bytes a character,
 * passes 1 MiB long before it passes a million characters. Stay inside it.
 */
export const MAX_SUMMARY_BYTES = 1_000_000

/**
 * Rows per list once a summary is over the limit: as many as fit, so that
 * every key the 1 MiB can hold is named -- nowhere else names the keys the
 * comment and the annotations leave out. Fewer rows keeps every section and
 * the coverage table; cutting the body would lose whatever came last.
 *
 * At 1000 rows or more, the count is searched for and rounded down to a
 * multiple of `ROW_STEP`, so the note can say how many rows each list shows.
 * Fixed rungs once even 1000 do not fit: those summaries are mostly a few
 * huge keys, and a round 50 says more than a searched 37.
 */
const MIN_SEARCHED_ROWS = 1000
const ROW_STEP = 100
const SMALL_ROW_BUDGETS: readonly number[] = [200, 50, 10, 0]

function fitsSummary(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= MAX_SUMMARY_BYTES
}

export function renderSummary(input: ReportInput): string {
  const full = renderWithin(input, Number.POSITIVE_INFINITY, false)
  if (fitsSummary(full)) return full

  const at = (rows: number): string => renderWithin(input, rows, true)
  let body = at(MIN_SEARCHED_ROWS)
  if (fitsSummary(body)) {
    // No list has more rows than there are issues, so that many does not
    // fit either: it renders what `full` did, plus the note.
    let fits = MIN_SEARCHED_ROWS
    let fails = Math.max(rowCeiling(input), fits + 1)
    while (fails - fits > 1) {
      const mid = Math.floor((fits + fails) / 2)
      if (fitsSummary(at(mid))) fits = mid
      else fails = mid
    }
    const round = at(fits - (fits % ROW_STEP))
    return fitsSummary(round) ? round : at(fits)
  }
  for (const maxRows of SMALL_ROW_BUDGETS) {
    body = at(maxRows)
    if (fitsSummary(body)) return body
  }
  return cutToFit(body, "_Summary truncated to fit GitHub's 1 MiB limit._", fitsSummary)
}

/** At least as many rows as the longest list has. */
function rowCeiling(input: ReportInput): number {
  return (
    input.blocking.length +
    carriedIssues(input).length +
    warningIssues(input).length +
    input.fixed.length
  )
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
    for (const section of renderKeySections(introduced, languages, maxRows, {
      ...rowOptions(input),
      note,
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
    renderIssueBreakdown(issues, input.result.languages, maxRows, rowOptions(input)),
    '',
    '</details>',
    '',
  ]
}

/** The summary is the complete record: every language, every detail. */
function rowOptions(input: ReportInput): KeySectionOptions {
  return { showCatalog: showsCatalogs(input), details: true, allLanguages: true }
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
  // attribution line below would say so two lines later. A full-mode pass is
  // worded by the same function as the comment's, so the two agree on what
  // was held to the threshold.
  const fresh = newWarningCount(input)
  const headline =
    input.blocking.length === 0 && input.shortfalls.length === 0
      ? input.mode === 'ratchet'
        ? fresh > 0
          ? `No new blocking issues; ${pluralise(fresh, 'new warning')}.`
          : 'No new localization issues.'
        : passingCoverage(input)
      : [
          input.blocking.length > 0 ? pluralise(input.blocking.length, 'blocking issue') : '',
          input.shortfalls.length > 0
            ? `${pluralise(input.shortfalls.length, 'language')} below the ${input.threshold}% threshold`
            : '',
        ]
          .filter(Boolean)
          .join(', ') + '.'

  return [
    headline,
    '',
    scope,
    ...(attribution ? ['', attribution] : []),
    ...renderBaseCaveats(input).flatMap((caveat) => ['', caveat]),
  ]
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
    `## 🌍 xcstrings-lint — could not read ${unreadableCount(errors, 'file')}`,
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
