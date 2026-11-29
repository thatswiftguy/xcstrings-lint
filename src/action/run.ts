import type { AnnotationProperties } from '@actions/core'
import { ConfigError } from '../core/config.js'
import { BaseRefError } from '../core/revision.js'
import { CatalogParseError, type Issue } from '../core/types.js'
import {
  BaseCatalogParseError,
  exitCodeFor,
  type LintResult,
  type WarningTopic,
} from '../lint.js'
import { DEFAULT_MAX_PER_LEVEL, planAnnotations, type Annotation } from '../report/annotations.js'
import { renderComment, truncate } from '../report/comment.js'
import {
  crashed,
  renderCouldNotRunComment,
  renderCouldNotRunSummary,
  stoppedBy,
  unreadableFiles,
  type RunProblem,
} from '../report/could-not-run.js'
import {
  newWarningCount,
  pluralise,
  unreadableCount,
  warningIssues,
  type ReportInput,
} from '../report/model.js'
import { renderParseErrors, renderSummary } from '../report/summary.js'
import { readCommentInstance, stampInstance, type CommentInstance } from './comment-instance.js'
import { readInputs, type ActionInputs } from './inputs.js'
import { inertLine } from './log.js'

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
  /** Write one line to the log, as it is: `runAction` makes it inert first. */
  info(message: string): void
  warning(message: string, properties?: AnnotationProperties): void
  error(message: string, properties?: AnnotationProperties): void
  setFailed(message: string): void
  setOutput(name: string, value: string): void
  writeSummary(markdown: string): Promise<void>
  /**
   * Upsert the sticky comment belonging to `instance` (a CommentInstance id).
   * Expected never to throw.
   */
  postComment(body: string, instance: string): Promise<void>
  /**
   * The engine call. Injected so the wiring of its options stays in `main.ts`,
   * which passes `hooks` on to `lint()`.
   */
  lint(inputs: ActionInputs, hooks: LintHooks): LintResult
}

/** What the run hands `lint()` to hear from it. */
export interface LintHooks {
  /**
   * `lint()`'s `onNotice`: a line for the log. Notices quote paths from the
   * checkout, so they go through the run's log, which keeps each one a single
   * line no workflow command can hide in.
   */
  onNotice(message: string): void
  /**
   * `lint()`'s `onWarning`: an approximate base comparison, an unapplied
   * threshold, or a matched file that is not checked.
   */
  onWarning(message: string, topic: WarningTopic): void
}

/**
 * Run the check and return the process exit code.
 *
 * Every "you configured this wrong" path has to land on exit 2, including the
 * ones that fire while reading inputs, before the run even starts. Catching
 * them in one place is what keeps that promise honest.
 */
export async function runAction(rt: ActionRuntime): Promise<ExitCode> {
  // Every plain log line, notices included, goes through here: see inertLine.
  return settle({ ...rt, info: (message) => rt.info(inertLine(message)) })
}

/** `runAction`, with a runtime whose log is already safe to write to. */
async function settle(rt: ActionRuntime): Promise<ExitCode> {
  try {
    return await check(rt)
  } catch (error) {
    if (error instanceof ConfigError || error instanceof BaseRefError) {
      return couldNotRun(rt, { code: 2, failure: error.message, problem: stoppedBy(error.message) })
    }
    if (error instanceof CatalogParseError) {
      const message = `${error.file}: ${error.message}`
      return couldNotRun(rt, { code: 2, failure: message, problem: stoppedBy(message) })
    }
    // A bug in the action, not in the code under review, so not exit 2 -- but
    // the comment from the last push is just as stale.
    return couldNotRun(rt, {
      code: 1,
      failure: error instanceof Error ? error.stack || error.message : String(error),
      problem: crashed(error instanceof Error ? error.message : String(error)),
    })
  }
}

async function check(rt: ActionRuntime): Promise<ExitCode> {
  const inputs = readInputs((name) => rt.getInput(name))
  const instance = readCommentInstance((name) => rt.getInput(name))
  // A warning about the comparison went only to the checks UI, while the
  // comment and the summary -- where "new" and "pre-existing" are read --
  // presented it as exact. It goes to all three now. Any other warning stays
  // out of those caveats, but holds an annotation slot all the same.
  const caveats: string[] = []
  let warned = 0
  const result = rt.lint(inputs, {
    onNotice: (message) => rt.info(message),
    onWarning: (message, topic) => {
      warned++
      if (topic === 'comparison') caveats.push(message)
      rt.warning(message)
    },
  })

  if (result.parseErrors.length > 0) {
    // setFailed below is the tenth error, so nine files get an annotation.
    const shown = result.parseErrors.slice(0, DEFAULT_MAX_PER_LEVEL - 1)
    for (const parseError of shown) {
      // A base copy's annotation sits on the file here, which may well parse,
      // so its title says up front whose copy is broken.
      const onBase = parseError instanceof BaseCatalogParseError
      rt.error(parseError.message, {
        title: onBase ? 'Unreadable on the base' : 'Unreadable catalog',
        file: parseError.file,
        ...(parseError.line === undefined ? {} : { startLine: parseError.line }),
      })
    }
    const hidden = result.parseErrors.length - shown.length
    if (hidden > 0) rt.info(`+ ${hidden} more — see the job summary`)
    return couldNotRun(rt, {
      code: 2,
      failure:
        `Could not read ${unreadableCount(result.parseErrors, 'catalog file')}. ` +
        'The job summary lists each one.',
      problem: unreadableFiles(result.parseErrors),
      summary: renderParseErrors(result.parseErrors),
      filesScanned: result.report.filesScanned,
    })
  }

  const report = result.report
  if (caveats.length > 0) report.baseCaveats = caveats
  // exitCodeFor is the single definition of the 0/1/2 contract. Parse errors
  // (2) already returned above, so this is 0 or 1 -- and because the action
  // asks the same function the tests assert on, the two cannot drift. It is
  // asked before anything is emitted, because the line that ends the step
  // needs an annotation slot kept free for it.
  const failing = exitCodeFor(result) !== 0
  const closing = failing ? (inputs.fail ? 'error' : 'warning') : undefined
  if (inputs.annotations) {
    const dropped = emitAnnotations(rt, annotatedIssues(report), closing, warned)
    if (dropped > 0) report.annotationsDropped = dropped
  }

  const body = stampInstance(renderComment(report), instance)
  await rt.writeSummary(renderSummary(report))
  setOutputs(rt, report, body)
  const code = conclude(rt, report, inputs, failing)

  // Last, so that a comment which cannot be posted -- that is a warning -- does
  // not take the slot just kept for the closing line.
  if (inputs.comment) await rt.postComment(body, instance.id)
  return code
}

/** Say how the run ended, as the step's last annotation, and pick the exit code. */
function conclude(
  rt: ActionRuntime,
  report: LintResult['report'],
  inputs: ActionInputs,
  failing: boolean,
): ExitCode {
  if (!failing) {
    rt.info(passingLine(report))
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

/**
 * The log's verdict on a run that passed.
 *
 * It said "No localization issues" on every pass, including a ratchet run over
 * a backlog of errors and a run with warnings -- the log contradicting the
 * comment and the summary beside it. A pass means nothing blocks; what it
 * passed over is counted, as the comment counts it.
 */
function passingLine(report: ReportInput): string {
  const files = pluralise(report.filesScanned, 'file')
  // Nothing blocks on a pass, so everything found is in here.
  const passedOver = report.nonBlocking.length
  if (passedOver === 0) return `No localization issues across ${files}.`
  if (report.mode === 'ratchet' && report.comparedToBase) {
    const fresh = newWarningCount(report)
    const parts = [
      ...(report.preExisting.length > 0 ? [`${report.preExisting.length} pre-existing`] : []),
      ...(fresh > 0 ? [pluralise(fresh, 'new warning')] : []),
    ]
    return `No new blocking localization issues across ${files}: ${parts.join(', ')} — see the job summary.`
  }
  return `No blocking localization issues across ${files}; ${pluralise(passedOver, 'warning')} — see the job summary.`
}

/**
 * The issues worth an inline annotation: what blocks, and the warnings this
 * change is responsible for.
 *
 * Not every non-blocking issue. In ratchet mode the backlog is non-blocking but
 * keeps its error severity, and planAnnotations levels by severity -- so the
 * backlog came out as red errors that took all ten slots ahead of the one new
 * issue that actually failed the step, and showed up on passing runs too. The
 * backlog has its own section in the comment and the summary; it does not
 * need to be in the checks UI as well. With this set every error annotation is
 * a blocking issue, and errors sort first, so what blocks always gets a slot.
 */
export function annotatedIssues(report: ReportInput): Issue[] {
  return [...report.blocking, ...warningIssues(report)]
}

/**
 * Emit inline annotations and return how many the per-level cap discarded.
 *
 * `closing` is the level of the line that will end the step: setFailed is an
 * error annotation, the fail: false summary a warning one. GitHub keeps the
 * first ten of each level per step and drops the rest, so ten issue
 * annotations would push that line -- the only one saying why the step ended
 * -- off the end. It gets the tenth slot instead, and the issue it displaces
 * is counted as dropped so the comment and the summary still add up.
 *
 * `warned` is how many warnings the check raised before this -- an
 * approximate base comparison, an unapplied threshold -- which hold slots of
 * their own.
 */
function emitAnnotations(
  rt: ActionRuntime,
  issues: Issue[],
  closing: Annotation['level'] | undefined,
  warned: number,
): number {
  const plan = planAnnotations(issues)
  const room = {
    error: DEFAULT_MAX_PER_LEVEL - (closing === 'error' ? 1 : 0),
    warning: DEFAULT_MAX_PER_LEVEL - warned - (closing === 'warning' ? 1 : 0),
  }
  // The plan fills each level in order, so the first `room` of a level are
  // exactly the ones a smaller cap would have kept.
  const used = { error: 0, warning: 0 }
  const annotations = plan.annotations.filter(
    (annotation) => used[annotation.level]++ < room[annotation.level],
  )
  const dropped = plan.totalDropped + plan.annotations.length - annotations.length
  for (const annotation of annotations) {
    const properties = {
      title: annotation.title,
      file: annotation.file,
      startLine: annotation.line,
      ...(annotation.column === undefined ? {} : { startColumn: annotation.column }),
    }
    if (annotation.level === 'error') rt.error(annotation.message, properties)
    else rt.warning(annotation.message, properties)
  }
  if (dropped > 0) rt.info(`+ ${dropped} more — see the job summary`)
  return dropped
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

interface Stop {
  /** 2 when the tool is misconfigured, as distinct from failing translations. */
  code: ExitCode
  /** The setFailed line. */
  failure: string
  problem: RunProblem
  /** The job summary, when something better than the generic one exists. */
  summary?: string
  filesScanned?: number
}

/**
 * End a run that never reached a verdict, and say so on every surface.
 *
 * Returning early used to skip the comment and the outputs, so the sticky
 * comment kept the previous push's verdict -- "passed" on a PR whose catalog no
 * longer parses -- and `passed` was empty, which a later step reading
 * `passed == 'false'` takes for a pass. Nothing here can change the exit code:
 * the run already failed, and reporting that is best effort.
 */
async function couldNotRun(rt: ActionRuntime, stop: Stop): Promise<ExitCode> {
  rt.setFailed(stop.failure)
  try {
    // Without a valid instance there is no telling which comment is this
    // job's, so none is touched; the failure above already names the input.
    const instance = commentInstance(rt)
    const rendered = renderCouldNotRunComment(stop.problem)
    const body = instance ? stampInstance(rendered, instance) : rendered
    rt.setOutput('passed', 'false')
    if (stop.filesScanned !== undefined) rt.setOutput('files-scanned', String(stop.filesScanned))
    rt.setOutput('report', truncate(body, MAX_REPORT_OUTPUT))
    await rt.writeSummary(stop.summary ?? renderCouldNotRunSummary(stop.problem))
    if (instance && commentWanted(rt)) await rt.postComment(body, instance.id)
  } catch (error) {
    rt.info(`could not report the failure: ${error instanceof Error ? error.message : String(error)}`)
  }
  return stop.code
}

/**
 * The `comment` input, read without validating it: the input that failed
 * validation may be this one. Only an explicit false keeps the comment off.
 */
function commentWanted(rt: ActionRuntime): boolean {
  return !['false', 'False', 'FALSE'].includes(rt.getInput('comment').trim())
}

function commentInstance(rt: ActionRuntime): CommentInstance | undefined {
  try {
    return readCommentInstance((name) => rt.getInput(name))
  } catch {
    return undefined
  }
}
