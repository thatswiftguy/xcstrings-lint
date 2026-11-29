import * as core from '@actions/core'
import * as github from '@actions/github'
import { postComment } from './action/comment.js'
import { detectBaseRef, type ActionInputs } from './action/inputs.js'
import { inertText } from './action/log.js'
import { runAction, type LintHooks } from './action/run.js'
import { lint, type LintResult } from './lint.js'

/**
 * The entry point, and nothing else: it wires the real runner into
 * `runAction`, which holds every decision and is tested against fakes.
 */
async function main(): Promise<void> {
  try {
    process.exitCode = await runAction({
      getInput: (name) => core.getInput(name),
      info: (message) => core.info(message),
      warning: (message, properties) => core.warning(message, properties),
      error: (message, properties) => core.error(message, properties),
      setFailed: (message) => core.setFailed(message),
      setOutput: (name, value) => core.setOutput(name, value),
      writeSummary,
      postComment: (body, instance) =>
        postComment(body, { token: core.getInput('github-token'), instance }),
      lint: runLint,
    })
  } catch (error) {
    // runAction maps every failure it knows about to an exit code itself, so
    // reaching here is a bug in the action, not in the code under review.
    core.setFailed(error instanceof Error ? error.stack || error.message : String(error))
  }
}

function runLint(inputs: ActionInputs, hooks: LintHooks): LintResult {
  const result: LintResult = lint({
    cwd: process.cwd(),
    configPath: inputs.configPath,
    configExplicit: inputs.configExplicit,
    mode: inputs.mode,
    threshold: inputs.threshold,
    thresholdExplicit: inputs.thresholdExplicit,
    base: detectBaseRef({
      pullRequestBase: github.context.payload.pull_request?.base?.ref,
      pullRequestBaseSha: github.context.payload.pull_request?.base?.sha,
      environment: process.env.GITHUB_BASE_REF,
      mergeGroupBase: github.context.payload.merge_group?.base_ref,
      mergeGroupBaseSha: github.context.payload.merge_group?.base_sha,
      pushBefore: github.context.payload.before,
    }),
    allowFetch: true,
    // Through the run's log, which keeps a path in a notice from starting a
    // line the runner reads as a workflow command.
    onNotice: hooks.onNotice,
    // Through the run, which annotates every warning and puts one about the
    // comparison on the comment and the summary as well.
    onWarning: hooks.onWarning,
  })
  return result
}

async function writeSummary(markdown: string): Promise<void> {
  try {
    await core.summary.addRaw(markdown).write()
  } catch (error) {
    // No $GITHUB_STEP_SUMMARY (a local act run, say). The log still gets it,
    // every line inert: the summary quotes keys and paths from the checkout.
    core.info(inertText(markdown))
    core.debug(`could not write the job summary: ${(error as Error).message}`)
  }
}

void main()
