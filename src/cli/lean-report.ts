/** What a lean run tells the operator session beyond its launch packet. */

import { loadRunWorkflow } from '../lib/engine/core.js'
import { handoffContent } from '../lib/engine/lean-card-context.js'
import { isRecord } from '../lib/io.js'
import { wrapPanCommand } from '../lib/project-config.js'
import type { RunState } from '../lib/types.js'

const ANSWER = '--note-file runtime/inbox/queue/<answer>.md'

/** A complete command that continues the run, in its own worktree. */
export function leanContinuation(
  pan: string,
  state: RunState,
  command: string,
): string {
  const worktree = state.managed_worktree
    ? ` --worktree ${state.managed_worktree.name}`
    : ''
  return `${wrapPanCommand(pan)} ${command}${worktree}`
}

/** The command that launches the next stage of a run, when one is ready. */
export function nextLaunch(
  root: string,
  pan: string,
  state: RunState,
): { next_command?: string } {
  if (state.pending_action.type !== 'prepare_invocation') {
    return {}
  }

  return {
    next_command: loadRunWorkflow(root, state).lean
      ? leanContinuation(pan, state, `start --run ${state.run_id}`)
      : `${pan} prepare ${state.run_id}`,
  }
}

/**
 * The findings of the newest review, one line each. A run that closes renumbers
 * its invocations, so the newest history item names the review, not an id.
 */
export function reviewFindings(root: string, state: RunState): string[] {
  const item = state.stage_history.at(-1)
  const verify = item ? handoffContent(root, item).verify : undefined
  const findings =
    isRecord(verify) && Array.isArray(verify.findings) ? verify.findings : []

  return findings
    .filter(isRecord)
    .map(
      (finding) =>
        `${String(finding.id ?? 'finding')} ` +
        `(${String(finding.severity ?? 'unrated')}): ` +
        String(finding.statement ?? ''),
    )
}

/**
 * What a lean run waits on: the substance to show the operator and the exact
 * command for each answer. Empty when the run waits on nothing. The names stay
 * apart from `next_command`, because only the operator's words fill the note.
 */
export function leanAnswers(
  root: string,
  pan: string,
  state: RunState,
): Record<string, unknown> {
  const item = state.stage_history.at(-1)

  if (!loadRunWorkflow(root, state).lean) {
    return {}
  }

  if (state.pending_action.type === 'operator_approval' && item) {
    return {
      for_operator: handoffContent(root, item),
      after_operator_approves: leanContinuation(
        pan,
        state,
        `decide ${state.run_id} approve`,
      ),
      after_operator_asks_for_changes: leanContinuation(
        pan,
        state,
        `decide ${state.run_id} revise ${ANSWER}`,
      ),
    }
  }

  if (state.status !== 'paused') {
    return {}
  }

  const reviewFailed = item?.stage === 'verify' && item.outcome === 'failure'

  return {
    pause_reason: state.pause_reason,
    after_operator_answers: leanContinuation(
      pan,
      state,
      `resume ${state.run_id}${reviewFailed ? ' --stage remediate' : ''} ${ANSWER}`,
    ),
    ...(reviewFailed
      ? {
          after_operator_accepts_as_is: leanContinuation(
            pan,
            state,
            `waive-gate ${state.run_id} ${ANSWER}`,
          ),
        }
      : {}),
  }
}
