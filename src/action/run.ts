import type { AnnotationProperties } from '@actions/core'
import { ConfigError } from '../core/config.js'
import { BaseRefError } from '../core/revision.js'
import { CatalogParseError } from '../core/types.js'
import { exitCodeFor, type LintResult } from '../lint.js'
import { planAnnotations } from '../report/annotations.js'
import { renderComment, truncate } from '../report/comment.js'
import { renderParseErrors, renderSummary } from '../report/summary.js'
import { readInputs, type ActionInputs } from './inputs.js'

/** Action outputs have a size limit; the full report lives in the job summary. */
const MAX_REPORT_OUTPUT = 50_000

export type ExitCode = 0 | 1 | 2

/**
 * Everything the run needs from the outside world.
 *
 * `main.ts` wires this to `@actions/core`, the GitHub client and `lint()`;
 * tests wire it to fakes. Keeping every decision on this side of the seam is
 * what lets the 0/1/2 contract, the outputs and the comment be asserted
 * without a runner -- they used to live only in `main.ts`, where nothing could
 * reach them.
 */
export interface ActionRuntime {
  getInput(name: string): string
  info(message: string): void
  warning(message: string, properties?: AnnotationProperties): void
  error(message: string, properties?: AnnotationProperties): void
  setFailed(message: string): void
  setOutput(name: string, value: string): void
  writeSummary(markdown: string): Promise<void>
  /** Upsert the sticky comment. Expected never to throw. */
  postComment(body: string): Promise<void>
  /** The engine call. Injected so the wiring of its options stays in `main.ts`. */
  lint(inputs: ActionInputs): LintResult
}

/**
 * Run the check and return the process exit code.
 *
 * Every "you configured this wrong" path has to land on exit 2, including the
 * ones that fire while reading inputs, before the run even starts. Catching
 * them in one place is what keeps that promise honest.
 */
export async function runAction(rt: ActionRuntime): Promise<ExitCode> {
  try {
    return await check(rt)
  } catch (error) {
    if (error instanceof ConfigError || error instanceof BaseRefError) {
      return misconfigured(rt, error.message)
    }
    if (error instanceof CatalogParseError) {
      return misconfigured(rt, `${error.file}: ${error.message}`)
    }
    rt.setFailed(error instanceof Error ? error.stack || error.message : String(error))
    return 1
  }
}

async function check(rt: ActionRuntime): Promise<ExitCode> {
  const inputs = readInputs((name) => rt.getInput(name))
  const result = rt.lint(inputs)

  if (result.parseErrors.length > 0) {
    for (const parseError of result.parseErrors) {
      rt.error(parseError.message, {
        title: 'Unreadable catalog',
        file: parseError.file,
        ...(parseError.line === undefined ? {} : { startLine: parseError.line }),
      })
    }
    await rt.writeSummary(renderParseErrors(result.parseErrors))
    return misconfigured(
      rt,
      `Could not read ${result.parseErrors.length} catalog file(s). See the annotations above.`,
    )
  }

  const report = result.report
  if (inputs.annotations) {
    const dropped = emitAnnotations(rt, [...report.blocking, ...report.nonBlocking])
    if (dropped > 0) report.annotationsDropped = dropped
  }

  const body = renderComment(report)
  await rt.writeSummary(renderSummary(report))
  if (inputs.comment) await rt.postComment(body)

  setOutputs(rt, report, body)

  // exitCodeFor is the single definition of the 0/1/2 contract. Parse errors
  // (2) already returned above, so this is 0 or 1 -- and because the action
  // asks the same function the tests assert on, the two cannot drift.
  if (exitCodeFor(result) === 0) {
    rt.info(`No localization issues across ${report.filesScanned} file(s).`)
    return 0
  }

  const summary = failureSummary(report.blocking.length, report.shortfalls.length, inputs)
  if (inputs.fail) {
    rt.setFailed(summary)
    return 1
  }
  rt.warning(`${summary} (fail: false, not blocking)`)
  return 0
}

/** Emit inline annotations and return how many the per-level cap discarded. */
function emitAnnotations(rt: ActionRuntime, issues: Parameters<typeof planAnnotations>[0]): number {
  const plan = planAnnotations(issues)
  for (const annotation of plan.annotations) {
    const properties = {
      title: annotation.title,
      file: annotation.file,
      startLine: annotation.line,
      ...(annotation.column === undefined ? {} : { startColumn: annotation.column }),
    }
    if (annotation.level === 'error') rt.error(annotation.message, properties)
    else rt.warning(annotation.message, properties)
  }
  if (plan.totalDropped > 0) rt.info(`+ ${plan.totalDropped} more — see the job summary`)
  return plan.totalDropped
}

function setOutputs(rt: ActionRuntime, report: LintResult['report'], body: string): void {
  rt.setOutput('passed', String(report.passed))
  rt.setOutput(
    'coverage',
    JSON.stringify(
      Object.fromEntries(
        Object.entries(report.result.coverage).map(([language, c]) => [language, c.percent]),
      ),
    ),
  )
  rt.setOutput('issue-count', String(report.blocking.length))
  rt.setOutput('warning-count', String(report.nonBlocking.length))
  rt.setOutput('pre-existing-count', String(report.preExisting.length))
  rt.setOutput('files-scanned', String(report.filesScanned))
  rt.setOutput('report', truncate(body, MAX_REPORT_OUTPUT))
}

function failureSummary(errors: number, shortfalls: number, inputs: ActionInputs): string {
  const parts: string[] = []
  if (errors > 0) {
    const noun = errors === 1 ? 'issue' : 'issues'
    parts.push(
      inputs.mode === 'ratchet'
        ? `${errors} new localization ${noun} introduced by this change`
        : `${errors} localization ${noun} found`,
    )
  }
  if (shortfalls > 0) {
    parts.push(
      `${shortfalls} ${shortfalls === 1 ? 'language is' : 'languages are'} below the ${inputs.threshold}% threshold`,
    )
  }
  return `${parts.join('; ')}.`
}

/** Exit 2: the tool is misconfigured, as distinct from failing translations. */
function misconfigured(rt: ActionRuntime, message: string): ExitCode {
  rt.setFailed(message)
  return 2
}
