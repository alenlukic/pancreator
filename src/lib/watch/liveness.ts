/**
 * Deterministic liveness, stall, and submission refusal helpers.
 */

import type { AgentActivity } from '../agent-index/activity.js'
import type { ShellRecordState } from '../agent-index/shell-records.js'
import { DEFAULT_STALL_TIMEOUT_SECONDS, type WatchStallCause } from './types.js'
import { SHELL_TOOLS } from '../agent-index/store.js'

export type AgentLivenessState =
  | 'finished'
  | 'failed'
  | 'in_shell'
  | 'in_tool'
  | 'generating'
  | 'unknown'

export interface AgentLiveness {
  state: AgentLivenessState
  basis: 'transcript' | 'hook_stop' | 'hook_events' | 'process' | null
  turn_open: boolean
  open_call_tool: string | null
  open_call_age_seconds: number | null
  shell_fault: WatchStallCause | null
}

function shellFaultFromState(state: ShellRecordState): WatchStallCause | null {
  if (state === 'dead') {
    return 'shell_dead'
  }

  if (state === 'stopped') {
    return 'shell_stopped'
  }

  if (state === 'heartbeat_stale') {
    return 'shell_heartbeat_stale'
  }

  return null
}

export function agentLiveness(activity: AgentActivity | null): AgentLiveness {
  if (!activity) {
    return {
      state: 'unknown',
      basis: null,
      turn_open: false,
      open_call_tool: null,
      open_call_age_seconds: null,
      shell_fault: null,
    }
  }

  if (activity.stop) {
    return {
      state: activity.stop.status === 'completed' ? 'finished' : 'failed',
      basis:
        activity.stop.source === 'process'
          ? 'process'
          : activity.stop.source === 'transcript'
            ? 'transcript'
            : 'hook_stop',
      turn_open: false,
      open_call_tool: null,
      open_call_age_seconds: null,
      shell_fault: null,
    }
  }

  const turnOpen =
    activity.transcript?.readable === true &&
    activity.transcript.turn_ended === false

  if (activity.open_call) {
    const startedMs = Date.parse(activity.open_call.started_at)
    const ageSeconds = Number.isFinite(startedMs)
      ? Math.max(0, (Date.now() - startedMs) / 1000)
      : null
    const shellState = activity.open_call.shell_record_state ?? null
    const shellFault = shellState ? shellFaultFromState(shellState) : null

    return {
      state: activity.open_call.shell_heartbeat ? 'in_shell' : 'in_tool',
      basis: activity.liveness?.basis === 'process' ? 'process' : 'hook_events',
      turn_open: turnOpen,
      open_call_tool: activity.open_call.tool,
      open_call_age_seconds: ageSeconds,
      shell_fault: shellFault,
    }
  }

  if (turnOpen) {
    return {
      state: 'generating',
      basis: 'transcript',
      turn_open: true,
      open_call_tool: null,
      open_call_age_seconds: null,
      shell_fault: null,
    }
  }

  return {
    state: 'unknown',
    basis: 'hook_events',
    turn_open: false,
    open_call_tool: null,
    open_call_age_seconds: null,
    shell_fault: null,
  }
}

export function deterministicStallCause(
  current: AgentActivity | null,
  previous: AgentActivity | null,
): WatchStallCause | null {
  if (!current?.open_call || !previous?.open_call) {
    return null
  }

  const currentId = current.open_call.tool_use_id ?? null
  const previousId = previous.open_call.tool_use_id ?? null

  if (!currentId || currentId !== previousId) {
    return null
  }

  const fault = agentLiveness(current).shell_fault

  if (!fault) {
    return null
  }

  return agentLiveness(previous).shell_fault === fault ? fault : null
}

export function quietStallApplies(activity: AgentActivity | null): boolean {
  if (!activity) {
    return true
  }

  return activity.transcript === null || activity.transcript.readable !== true
}

/** A missing close event is not positive liveness evidence forever. Shell
 * calls and readable open transcript turns, however, cannot expire this way.
 * A stale non-shell call is uncertainty, not a stop receipt. */
export function workerActivityState(
  activity: AgentActivity | null | undefined,
  cadenceSeconds: number,
  nowMs = Date.now(),
): 'stopped' | 'active' | 'stale_call' | 'quiet' | 'unknown' {
  if (!activity) {
    return 'unknown'
  }

  if (activity.stop) {
    return 'stopped'
  }

  if (activity.transcript?.readable && !activity.transcript.turn_ended) {
    return 'active'
  }

  if (
    activity.last_event_age_seconds !== null &&
    activity.last_event_age_seconds < cadenceSeconds
  ) {
    return 'active'
  }

  const open = activity.open_call

  if (!open) {
    return 'quiet'
  }

  if (SHELL_TOOLS.has(open.tool) || open.shell_heartbeat) {
    return 'active'
  }

  const started = Date.parse(open.started_at)

  if (
    !Number.isFinite(started) ||
    nowMs - started < DEFAULT_STALL_TIMEOUT_SECONDS * 1000
  ) {
    return 'active'
  }

  return 'stale_call'
}

export function workerActivityRefusal(
  activity: AgentActivity | null,
  confirmedQuiet = false,
  cadenceSeconds = 60,
  nowMs = Date.now(),
): string | null {
  if (!activity || activity.stop) {
    return null
  }

  if (activity.transcript?.readable && !activity.transcript.turn_ended) {
    return (
      `Worker ${activity.agent_id} still has an open transcript turn. ` +
      `Rearm pan watch and resume the subagent if its turn was lost.`
    )
  }

  if (
    activity.open_call &&
    !(
      confirmedQuiet &&
      workerActivityState(activity, cadenceSeconds, nowMs) === 'stale_call'
    )
  ) {
    return (
      `Worker ${activity.agent_id} still has open call ` +
      `'${activity.open_call.tool}' since ${activity.open_call.started_at}. ` +
      `Rearm pan watch before submitting.`
    )
  }
  return null
}
