/** What the live runs of a workspace say about the session that started them. */

import type { RunState } from '../../types.js'
import type { TurnReminderRole } from './registry.js'

/** Stored mode of a conversation whose `/pan-start` has not made a run yet. */
export const PENDING_START = 'pending-start'

/** Whether `pan start` launched this run, so no session supervises it. */
export function launchedLean(run: RunState): boolean {
  return run.supervisor_card?.attested_via === 'launch_packet'
}

/**
 * The supervisor role live runs imply. Long-horizon is never inferred: only a
 * conversation that invoked `/pan-horizon` carries that role.
 */
export function inferredSupervisorRole(
  live: RunState[],
): TurnReminderRole | null {
  const runs = live.filter((run) => !launchedLean(run))

  if (runs.some((run) => run.cohort !== undefined)) {
    return 'cohort-supervisor'
  }

  return runs.length > 0 ? 'regular-supervisor' : null
}

/**
 * Whether a supervisor conversation has only lean runs left, as after the
 * approval of a plan that routes into one. The stored role changes at the next
 * prompt, and the session launches the routed run before that.
 */
export function supervisionEnded(
  stored: { role: string },
  runs: RunState[],
): boolean {
  return (
    (stored.role === 'regular-supervisor' ||
      stored.role === 'cohort-supervisor') &&
    inferredSupervisorRole(runs) === null &&
    runs.some(launchedLean)
  )
}

/**
 * Whether a supervised run appeared since this conversation's `/pan-start`.
 * Codex is exempt: its CLI records the exact route.
 */
export function startedSupervisedRun(
  payload: { host: string | null },
  stored: { mode: string | null; updated_at: string },
  runs: RunState[],
): boolean {
  return (
    stored.mode === PENDING_START &&
    payload.host !== 'codex' &&
    runs.some(
      (run) =>
        !launchedLean(run) &&
        Date.parse(run.created_at) >= Date.parse(stored.updated_at),
    )
  )
}
