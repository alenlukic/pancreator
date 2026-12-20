/** Bind an inferred watch completion to the actual worker and stable output.
 * A timeout alone never supplies submission authority. */
import type { AgentActivity } from '../agent-index/activity.js'
import type { Invocation } from '../types.js'
import { readLaunchRecord } from './launch.js'
import { workerActivityState } from './liveness.js'
import { lastWakeObservedFinalOutput, readWatchRecord } from './record.js'

export function currentWorkerCompletion(
  root: string,
  invocation: Invocation,
  activity: AgentActivity | null,
): { confirmed: boolean; cadenceSeconds?: number; refusal: string | null } {
  const none = { confirmed: false, refusal: null }

  if (!activity || activity.stop) {
    return none
  }

  const launch = readLaunchRecord(
    root,
    invocation.run_id,
    invocation.invocation_id,
  )
  const last = readWatchRecord(
    root,
    invocation.run_id,
    invocation.invocation_id,
  ).at(-1)

  if (
    last?.event !== 'wake' ||
    last.terminal_state !== 'completed' ||
    !['output_plausible', 'agent_state', 'confirming_wake'].includes(
      last.terminal_basis ?? '',
    ) ||
    !last.observation ||
    !launch ||
    Date.parse(last.recorded_at) < Date.parse(launch.launched_at)
  ) {
    return none
  }

  const observed = last.observation.agent_activity

  if (
    !observed ||
    observed.agent_id !== activity.agent_id ||
    last.observation.output_path !== invocation.output.path ||
    (launch.worker_handle &&
      launch.worker_handle !== activity.agent_id &&
      !activity.aliases.includes(launch.worker_handle))
  ) {
    return none
  }

  if (
    observed.signature !== activity.signature ||
    !lastWakeObservedFinalOutput(root, last)
  ) {
    return {
      confirmed: false,
      refusal: `Worker ${activity.agent_id} or its output changed after watch completion. Rearm pan watch before submitting.`,
    }
  }
  // Do not retrofit an old optimistic completion into a stale-call waiver.
  // The call had to be quiet/stale at the actual confirming wake.
  const observedState = workerActivityState(
    observed,
    last.cadence_seconds,
    Date.parse(last.recorded_at),
  )
  return {
    confirmed: observedState === 'stale_call' || observedState === 'quiet',
    cadenceSeconds: last.cadence_seconds,
    refusal: null,
  }
}
