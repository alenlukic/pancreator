/**
 * Aborting a run, reading its status, and recording a long-horizon replan.
 */

import { invariant } from '../errors.js'
import { withOperationMutex } from '../io.js'
import { finishInboxRequest } from '../inbox.js'
import { buildSuiteProfileSummary } from '../suite-profile.js'
import { registryHealthForRun } from '../hypervisor.js'
import { runHasContract } from '../operator-involvement.js'
import { renderStatus } from '../render.js'
import { operationMutexPath, loadState } from '../state.js'
import type { RunState } from '../types.js'
import { loadInvocationValidationStatus } from '../validation.js'

import { dirtyWorkspaceExit, persistRun, runWorkspaceIsGone } from './core.js'
import { recordStoppedPrefetches } from './prefetch.js'

interface StatusOptions {
  json?: boolean
}

/**
 * Cancels a non-terminal run under its operation mutex: moves its inbox request
 * to canceled, clears the stage and invocation, records any uncommitted
 * workspace changes it leaves behind as `dirty_exit`, persists `run_canceled`,
 * and stops surviving prefetch processes. A run whose workspace is gone leaves
 * nothing to record there, so it ends with `workspace_gone` on the event.
 * Throws `RUN_TERMINAL` when the run already finished.
 */
export function abortRun(root: string, runId: string, note = ''): RunState {
  return withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)

    invariant(
      state.status !== 'succeeded' &&
        state.status !== 'failed' &&
        state.status !== 'canceled',
      'Run is already terminal.',
      { code: 'RUN_TERMINAL' },
    )

    // Read before anything changes: a workspace that cannot be inspected must
    // not leave the request canceled under a run that is still open.
    const workspaceGone = runWorkspaceIsGone(root, state)
    const leftBehind = workspaceGone ? null : dirtyWorkspaceExit(root, state)

    const moved = finishInboxRequest(
      root,
      state.request.source_path,
      'canceled',
      state.request.stored_path,
    )

    if (moved) {
      state.request.source_path = moved
    }

    state.status = 'canceled'
    state.current_stage = null
    state.pending_action = { type: 'none' }
    state.current_invocation = null
    state.operator_pause = null

    if (leftBehind) {
      state.dirty_exit = leftBehind
    }

    persistRun(root, state, 'run_canceled', {
      note,
      ...(leftBehind ? { dirty_exit: leftBehind } : {}),
      ...(workspaceGone ? { workspace_gone: true } : {}),
    })
    recordStoppedPrefetches(root, state)

    return state
  })
}

/**
 * Returns the run state augmented with agent registry health when `json` is
 * set, and otherwise the rendered status text including the current
 * invocation's validation status and the suite profile summary. Throws
 * `RUN_NOT_FOUND` for an unknown run.
 */
export function getRunStatus(
  root: string,
  runId: string,
  options: StatusOptions = {},
): RunState | string {
  const state = loadState(root, runId)
  const health = registryHealthForRun(root, runId, state.current_invocation?.id)
  const statusState = health ? { ...state, agent_health: health } : state

  if (options.json) {
    return statusState
  }

  const validationStatus = state.current_invocation
    ? loadInvocationValidationStatus(root, runId, state.current_invocation.id)
    : null

  return renderStatus(
    statusState,
    validationStatus,
    buildSuiteProfileSummary(root, state),
  )
}

/**
 * Loads the persisted state of one run. Throws `RUN_NOT_FOUND` for an unknown
 * run.
 */
export function getRunState(root: string, runId: string): RunState {
  return loadState(root, runId)
}

/** Record the session-owned re-plan rung on the task run. */
export function recordHorizonReplan(root: string, runId: string): RunState {
  return withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)

    invariant(
      runHasContract(state.operator_involvement, 'long_horizon'),
      `Run '${runId}' does not carry the long_horizon contract.`,
      { code: 'HORIZON_CONTRACT_REQUIRED' },
    )

    const ladder = (state.horizon_ladder ??= {
      retries_spent: 0,
      strategy_switches_spent: 0,
      replans_spent: 0,
      last_failure_signature: [],
      approaches_tried: [],
    })
    ladder.replans_spent += 1
    ladder.approaches_tried.push(`scoped re-plan ${ladder.replans_spent}`)

    persistRun(root, state, 'horizon_replan_started', {
      session_id: state.horizon?.session_id ?? null,
      task_id: state.horizon?.task_id ?? null,
      replans_spent: ladder.replans_spent,
      failure_record_path: ladder.failure_record_path ?? null,
    })

    return state
  })
}
