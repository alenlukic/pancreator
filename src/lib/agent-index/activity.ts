/**
 * Agent index readers for the watch: per-agent events, open calls, stop
 * records, linked shell heartbeats, and the activity summary.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  SCHEMA_VERSION,
  SHELL_TOOLS,
  agentEventFile,
  findAgent,
  isRecord,
  readIndex,
  resolveCanonicalId,
  type AgentEntry,
  type AgentEvent,
  type AgentIndex,
  type AgentStatus,
  type AgentStopRecord,
  type EventKind,
} from './store.js'
import {
  readTranscriptState,
  transcriptLastTaskDigest,
  type TranscriptState,
} from './transcript.js'
import {
  entryFromSubagentTranscript,
  linkUnclaimedTranscript,
} from './transcript-link.js'
import {
  readAgentShellRecords,
  type AgentShellRecord,
} from './shell-records.js'
import { invocationEvidenceIds } from '../workflow-artifacts/aliases.js'
import { agentLiveness, type AgentLiveness } from '../watch/liveness.js'

// A pan-run record that started this long before a shell call cannot be its.
const PAN_RUN_LINK_LEAD_MS = 2_000
const PAN_RUN_LINK_WINDOW_MS = 30_000
// Linux and WSL filesystems can stamp mtime a few milliseconds, or one
// whole second, behind Date.now() used at registration. A stop whose
// recorded time falls inside this lead of the latest start is still
// current; a stop older than that belongs to an earlier attempt.
const TRANSCRIPT_STOP_LEAD_MS = 2_000

// ---------------------------------------------------------------------------
// Reader helpers for watch integration
// ---------------------------------------------------------------------------

export function loadEventsForEntry(
  root: string,
  agent: AgentEntry,
): AgentEvent[] {
  const events: AgentEvent[] = []

  for (const id of [agent.agent_id, ...agent.aliases]) {
    const file = agentEventFile(root, id)

    if (!existsSync(file)) {
      continue
    }

    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.length === 0) {
        continue
      }

      try {
        const event = JSON.parse(line) as unknown

        if (isRecord(event) && event.schema_version === SCHEMA_VERSION) {
          events.push(event as unknown as AgentEvent)
        }
      } catch {
        // A torn final line from a concurrent append is skipped.
      }
    }
  }

  return events.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
}

/** Load every event for an agent, merging the event files of its aliases. */
export function loadAgentEvents(root: string, agentId: string): AgentEvent[] {
  const agent = getAgentEntry(root, agentId)

  return agent ? loadEventsForEntry(root, agent) : []
}

/**
 * The newest event recorded for an agent across its alias event files, or null
 * when the agent is unknown or has no events.
 */
export function getLatestEvent(
  root: string,
  agentId: string,
): AgentEvent | null {
  const events = loadAgentEvents(root, agentId)

  return events[events.length - 1] ?? null
}

function openCallIn(events: AgentEvent[]): AgentEvent | null {
  const open = new Map<string, AgentEvent>()

  for (const event of events) {
    const id = event.tool_use_id ?? ''

    if (event.kind === 'call_started') {
      open.set(id, event)
    } else if (event.kind === 'call_finished' || event.kind === 'call_failed') {
      open.delete(id)
    } else if (event.kind === 'stopped') {
      open.clear()
    }
  }

  return [...open.values()].pop() ?? null
}

/** The call that started without finishing, when one is open. */
export function getOpenCall(root: string, agentId: string): AgentEvent | null {
  return openCallIn(loadAgentEvents(root, agentId))
}

/** The agent's recorded stop, or null when it is unknown or has not stopped. */
export function getStopRecord(
  root: string,
  agentId: string,
): AgentStopRecord | null {
  return getAgentEntry(root, agentId)?.stop ?? null
}

/**
 * Look up an agent's index entry by its canonical id or any alias.
 *
 * The hooks key a subagent by its launch's tool call id, while the parent
 * holds the child's conversation id, which also names its transcript. A
 * background launch never returns its handle to a hook, and a child that
 * calls no tool never names its conversation, so the two ids can meet only
 * in the transcript. An entry no transcript candidate names is linked to the
 * unclaimed transcript whose first task matches its launch digest and whose
 * creation fits its registration, and an unindexed id that names a subagent
 * transcript resolves to the entry that transcript matches, only when that
 * pairing is unique both ways. Each link is recorded as an alias. An
 * unindexed transcript no entry uniquely matches yields an unsaved entry
 * that carries only that transcript. Returns null when neither the index nor
 * a transcript knows the id.
 */
export function getAgentEntry(
  root: string,
  agentId: string,
): AgentEntry | null {
  const index = readIndex(root)
  const canonical = resolveCanonicalId(index, agentId)
  const entry = canonical !== null ? findAgent(index, canonical) : null

  return entry
    ? linkUnclaimedTranscript(root, index, entry)
    : entryFromSubagentTranscript(root, index, agentId)
}

/** The newest agent registered for one run invocation. */
export function getAgentByRunInvocation(
  root: string,
  runId: string,
  invocationId: string,
): AgentEntry | null {
  const ids = new Set(invocationEvidenceIds(root, runId, invocationId))
  return (
    readIndex(root)
      .agents.filter(
        (a) =>
          a.run_id === runId &&
          a.invocation_id !== null &&
          ids.has(a.invocation_id),
      )
      .sort((a, b) => b.registered_at.localeCompare(a.registered_at))[0] ?? null
  )
}

/**
 * Read the agent index, returning an empty index when the file is missing or
 * unreadable.
 */
export function readAgentIndex(root: string): AgentIndex {
  return readIndex(root)
}

// ---------------------------------------------------------------------------
// Activity view for watch wakes
// ---------------------------------------------------------------------------

/** Whether a tool name is one `bin/pan-run` wraps, so a linked heartbeat applies. */
export function isShellTool(toolName: string): boolean {
  return SHELL_TOOLS.has(toolName)
}

/**
 * The shell tool of Claude Code and Codex. Those hosts run commands without
 * `bin/pan-run`, so an open call with no heartbeat is a command still running.
 */
export const NATIVE_SHELL_TOOL = 'Bash'

const ALLOWLISTED_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
])
const ALLOWLISTED_SIMPLE_COMMANDS = new Set(['ls', 'rg', 'cat', 'pwd', 'ps'])

/**
 * True when the open Shell summary is a DELEGATE-001 allowlisted command.
 * Those commands MUST run unwrapped, so they never write a pan-run heartbeat
 * and must not be treated as a stalled wrapper.
 */
export function allowlistedUnwrappedShell(
  summary: string | undefined,
): boolean {
  if (summary === undefined || summary.length === 0) {
    return false
  }

  if (/\bpan-run\b/u.test(summary)) {
    return false
  }

  const stripped = summary
    .replace(/^(?:rtk(?:\s+bypass)?\s+)/u, '')
    .replace(/^(?:cd\s+\S+\s*&&\s*)+/u, '')
    .trim()
  const segments = stripped.split(/\s*(?:&&|\|\||\||;)\s*/u)

  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0)
  ) {
    return false
  }

  return segments.every((segment) => {
    const words = segment.trim().split(/\s+/u)
    const command = words[0]

    if (command === 'git') {
      const subcommand = words[1]

      return (
        subcommand !== undefined && ALLOWLISTED_GIT_SUBCOMMANDS.has(subcommand)
      )
    }

    return command !== undefined && ALLOWLISTED_SIMPLE_COMMANDS.has(command)
  })
}

export interface ShellHeartbeat {
  record_path: string
  heartbeat_at: string
  age_seconds: number
  /** From the linked record.json; null when absent or unreadable. */
  label: string | null
  pid: number | null
  /** From the linked heartbeat.json; null/empty when the file holds `{}`. */
  elapsed_seconds: number | null
  log_bytes: number | null
  last_output_at: string | null
  recent_lines: string[]
}

export interface AgentActivity {
  agent_id: string
  aliases: string[]
  /** Harness-relative event file of the canonical id. */
  event_file: string
  event_count: number
  last_event_kind: EventKind | null
  last_event_tool: string | null
  last_event_at: string | null
  last_event_age_seconds: number | null
  open_call: {
    tool: string
    tool_use_id?: string | null
    started_at: string
    summary?: string
    shell_heartbeat: ShellHeartbeat | null
    shell_record_state?: AgentShellRecord['process_state'] | null
    shell_link?: 'conversation_id' | 'time_window' | null
  } | null
  shell_records?: AgentShellRecord[]
  liveness?: AgentLiveness
  /**
   * An open call holds off a stall verdict. A wrapped shell call holds it only
   * while its linked `bin/pan-run` heartbeat is younger than two cadences. An
   * allowlisted unwrapped shell has no heartbeat by policy and also holds it.
   */
  stall_suppressed: boolean
  stop: {
    status: AgentStatus
    recorded_at: string
    transcript_path: string | null
    /** `process`: an external executor's recorded process exit. */
    source: 'hook' | 'transcript' | 'process'
    /** The stop left a readable, non-empty transcript behind. */
    terminal_output_present: boolean
  } | null
  transcript: TranscriptState | null
  /** Changes whenever an event lands or the stop record changes. */
  signature: string
}

function shellRecordDirectoryMs(name: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/u.exec(name)

  if (!match) {
    return null
  }

  const [, y, mo, d, h, mi, s] = match

  return Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  )
}

interface RunningShellRecord {
  directory: string
  record: Record<string, unknown>
}

/**
 * The command a hook payload's `tool_input.command` carries can differ in
 * whitespace from the array `bin/pan-run` recorded, so this compares on
 * collapsed, trimmed text rather than an exact match.
 */
function commandTextMatchesSummary(command: unknown, summary: string): boolean {
  if (!Array.isArray(command) || command.length === 0) {
    return false
  }

  if (!command.every((word): word is string => typeof word === 'string')) {
    return false
  }

  const commandText = command.join(' ').trim().replace(/\s+/gu, ' ')

  if (commandText.length === 0) {
    return false
  }

  return summary.replace(/\s+/gu, ' ').includes(commandText)
}

/**
 * The `bin/pan-run` record an open shell call started, among every record
 * that began within the link window and has not ended. With no way to
 * attribute a shell call to its exact wrapper (no hook-supplied identity
 * crosses the child shell), several in-window running records are
 * ambiguous; a summary that names the linked record's own command breaks
 * the tie, and the earliest candidate otherwise does, matching this link's
 * original single-candidate behavior.
 */
function heartbeatFromDirectory(
  root: string,
  directory: string,
  record: Record<string, unknown>,
  nowMs: number,
): ShellHeartbeat | null {
  try {
    const heartbeatPath = path.join(directory, 'heartbeat.json')
    const heartbeatMs = statSync(heartbeatPath).mtimeMs
    const heartbeatRaw: unknown = JSON.parse(
      readFileSync(heartbeatPath, 'utf8'),
    )
    const heartbeat = isRecord(heartbeatRaw) ? heartbeatRaw : {}

    const recentLines = Array.isArray(heartbeat.recent_lines)
      ? heartbeat.recent_lines.filter(
          (line): line is string => typeof line === 'string',
        )
      : []

    return {
      record_path: path.relative(root, path.join(directory, 'record.json')),
      heartbeat_at: new Date(heartbeatMs).toISOString(),
      age_seconds: Math.max(0, (nowMs - heartbeatMs) / 1000),
      label: typeof record.label === 'string' ? record.label : null,
      pid: typeof record.pid === 'number' ? record.pid : null,
      elapsed_seconds:
        typeof heartbeat.elapsed_seconds === 'number'
          ? heartbeat.elapsed_seconds
          : null,
      log_bytes:
        typeof heartbeat.log_bytes === 'number' ? heartbeat.log_bytes : null,
      last_output_at:
        typeof heartbeat.last_output_at === 'string'
          ? heartbeat.last_output_at
          : null,
      recent_lines: recentLines,
    }
  } catch {
    return null
  }
}

function recordCommandMatchesSummary(
  recordPath: string,
  root: string,
  summary: string,
): boolean {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(resolveInsideRecord(root, recordPath), 'utf8'),
    )
    return (
      isRecord(parsed) && commandTextMatchesSummary(parsed.command, summary)
    )
  } catch {
    return false
  }
}

function resolveInsideRecord(root: string, relative: string): string {
  return path.join(root, relative)
}

/** Prefer the agent's own `bin/pan-run` record by conversation id; fall back to the time window. */
export function linkOpenShellCall(
  root: string,
  callStartedAt: string,
  nowMs: number,
  summary: string | undefined,
  shellRecords: AgentShellRecord[],
  agentIds: ReadonlySet<string>,
): {
  heartbeat: ShellHeartbeat | null
  shell_record_state: AgentShellRecord['process_state'] | null
  shell_link: 'conversation_id' | 'time_window' | null
} {
  const startedMs = Date.parse(callStartedAt)

  if (!Number.isFinite(startedMs)) {
    return {
      heartbeat: null,
      shell_record_state: null,
      shell_link: null,
    }
  }

  const owned = shellRecords.filter((record) => {
    if (record.ended_at !== null) {
      return false
    }

    const id = record.cursor_conversation_id

    if (!id || !agentIds.has(id)) {
      return false
    }

    const recordMs = record.started_at ? Date.parse(record.started_at) : NaN

    return (
      Number.isFinite(recordMs) && recordMs >= startedMs - PAN_RUN_LINK_LEAD_MS
    )
  })

  const topLevel = owned.filter((record) => record.parent_record === null)
  const pool = topLevel.length > 0 ? topLevel : owned
  const preferred =
    summary !== undefined
      ? pool.find((record) =>
          recordCommandMatchesSummary(record.record_path, root, summary),
        )
      : undefined
  const chosen = preferred ?? pool[0] ?? null

  if (chosen) {
    const directory = path.join(root, path.dirname(chosen.record_path))

    try {
      const recordJson: unknown = JSON.parse(
        readFileSync(path.join(directory, 'record.json'), 'utf8'),
      )
      const record = isRecord(recordJson) ? recordJson : {}

      return {
        heartbeat: heartbeatFromDirectory(root, directory, record, nowMs),
        shell_record_state: chosen.process_state,
        shell_link: 'conversation_id',
      }
    } catch {
      return {
        heartbeat: null,
        shell_record_state: chosen.process_state,
        shell_link: 'conversation_id',
      }
    }
  }

  const fallback = linkedShellHeartbeatTimeWindow(
    root,
    callStartedAt,
    nowMs,
    summary,
  )

  return {
    heartbeat: fallback,
    shell_record_state: null,
    shell_link: fallback ? 'time_window' : null,
  }
}

function linkedShellHeartbeatTimeWindow(
  root: string,
  callStartedAt: string,
  nowMs: number,
  summary?: string,
): ShellHeartbeat | null {
  const startedMs = Date.parse(callStartedAt)
  const shellDir = path.join(root, 'runtime', 'logs', 'shell')

  if (!Number.isFinite(startedMs)) {
    return null
  }

  let names: string[]

  try {
    names = readdirSync(shellDir)
  } catch {
    return null
  }

  const candidates = names
    .map((name) => ({ name, ms: shellRecordDirectoryMs(name) }))
    .filter(
      (item): item is { name: string; ms: number } =>
        item.ms !== null &&
        item.ms >=
          Math.floor((startedMs - PAN_RUN_LINK_LEAD_MS) / 1000) * 1000 &&
        item.ms <= startedMs + PAN_RUN_LINK_WINDOW_MS,
    )
    .sort((a, b) => a.ms - b.ms)

  const running: RunningShellRecord[] = []

  for (const { name } of candidates) {
    const directory = path.join(shellDir, name)

    try {
      const record = JSON.parse(
        readFileSync(path.join(directory, 'record.json'), 'utf8'),
      ) as unknown

      if (!isRecord(record) || record.ended_at !== null) {
        continue
      }

      running.push({ directory, record })
    } catch {
      continue
    }
  }

  if (running.length === 0) {
    return null
  }

  const preferred = summary
    ? running.find(({ record }) =>
        commandTextMatchesSummary(record.command, summary),
      )
    : undefined
  const ordered = preferred
    ? [preferred, ...running.filter((item) => item !== preferred)]
    : running

  for (const { directory, record } of ordered) {
    try {
      const heartbeatPath = path.join(directory, 'heartbeat.json')
      const heartbeatMs = statSync(heartbeatPath).mtimeMs
      const heartbeatRaw: unknown = JSON.parse(
        readFileSync(heartbeatPath, 'utf8'),
      )
      const heartbeat = isRecord(heartbeatRaw) ? heartbeatRaw : {}

      const recentLines = Array.isArray(heartbeat.recent_lines)
        ? heartbeat.recent_lines.filter(
            (line): line is string => typeof line === 'string',
          )
        : []

      return {
        record_path: path.relative(root, path.join(directory, 'record.json')),
        heartbeat_at: new Date(heartbeatMs).toISOString(),
        age_seconds: Math.max(0, (nowMs - heartbeatMs) / 1000),
        label: typeof record.label === 'string' ? record.label : null,
        pid: typeof record.pid === 'number' ? record.pid : null,
        elapsed_seconds:
          typeof heartbeat.elapsed_seconds === 'number'
            ? heartbeat.elapsed_seconds
            : null,
        log_bytes:
          typeof heartbeat.log_bytes === 'number' ? heartbeat.log_bytes : null,
        last_output_at:
          typeof heartbeat.last_output_at === 'string'
            ? heartbeat.last_output_at
            : null,
        recent_lines: recentLines,
      }
    } catch {
      continue
    }
  }

  return null
}

function transcriptPresent(transcriptPath: string | null): boolean {
  if (!transcriptPath) {
    return false
  }

  try {
    return statSync(transcriptPath).size > 0
  } catch {
    return false
  }
}

function transcriptStopStatus(turnStatus: string | null): AgentStatus {
  if (turnStatus === 'success') {
    return 'completed'
  }

  return turnStatus === 'aborted' ? 'aborted' : 'error'
}

type ResolvedStop = {
  status: AgentStatus
  recorded_at: string
  transcript_path: string | null
  source: 'hook' | 'transcript' | 'process'
}

/**
 * The agent's stop from its index record, else from its latest kept
 * `stopped` line, because lock contention can drop the index update, else
 * from a transcript whose last turn ended.
 *
 * A resumed subagent keeps its earlier stop and its ended transcript turn
 * until it stops again, so a stop is current only when no registration or
 * call started after it and it is not older than `notBeforeMs`. A watch
 * passes the creation time of the invocation it observes there, because a
 * stop recorded before that invocation existed belongs to an earlier attempt.
 */
function resolveStop(
  agent: AgentEntry,
  events: AgentEvent[],
  nowMs: number,
  notBeforeMs: number | null,
): ResolvedStop | null {
  const lastStartMs = events.reduce(
    (latest, event) =>
      event.kind === 'call_started' || event.kind === 'registered'
        ? Math.max(latest, Date.parse(event.timestamp))
        : latest,
    Number.NEGATIVE_INFINITY,
  )
  const current = (
    recordedAt: string,
    leadMs = 0,
    invocationLeadMs = 0,
  ): boolean => {
    const recordedMs = Date.parse(recordedAt)

    return (
      Number.isFinite(recordedMs) &&
      !(recordedMs + leadMs < lastStartMs) &&
      (notBeforeMs === null || !(recordedMs + invocationLeadMs < notBeforeMs))
    )
  }

  if (agent.stop && current(agent.stop.recorded_at)) {
    return {
      status: agent.stop.status,
      recorded_at: agent.stop.recorded_at,
      transcript_path: agent.transcript_path,
      source: 'hook',
    }
  }

  const stoppedLine = [...events]
    .reverse()
    .find((event) => event.kind === 'stopped' && event.status !== undefined)

  if (stoppedLine?.status !== undefined && current(stoppedLine.timestamp)) {
    return {
      status: stoppedLine.status,
      recorded_at: stoppedLine.timestamp,
      transcript_path: stoppedLine.transcript_path ?? agent.transcript_path,
      source: 'hook',
    }
  }

  const transcript = readTranscriptState(agent, nowMs)
  const transcriptRecordedAt = transcript
    ? new Date(transcript.mtime_ms).toISOString()
    : null

  let registeredCount = 0
  let hasCallSinceRegistration = false
  let callBoundary: AgentEvent['transcript_before_call']

  for (const event of events) {
    if (event.kind === 'registered') {
      registeredCount += 1
      hasCallSinceRegistration = false
      callBoundary = undefined
    } else if (event.kind === 'call_started') {
      hasCallSinceRegistration = true
      callBoundary = event.transcript_before_call
    }
  }

  const lastTaskDigest =
    transcript?.turn_ended && registeredCount > 1
      ? transcriptLastTaskDigest(transcript.path)
      : null
  const awaitingResumedPrompt =
    registeredCount > 1 &&
    agent.prompt_digest !== null &&
    lastTaskDigest !== null &&
    lastTaskDigest !== agent.prompt_digest

  // A resumed session reuses its JSONL. If its file grew after registration,
  // a complete new turn is evidence even when WSL's mtime lags the hook clock.
  // Without that size evidence, never apply the mtime tolerance on a resume:
  // an old turn_ended may be inside the same filesystem timestamp window.
  const atRegistration = agent.transcript_at_registration
  const appendedSinceRegistration =
    registeredCount > 1 &&
    atRegistration != null &&
    transcript?.path === atRegistration.path &&
    transcript.size > atRegistration.size
  const sameCallTranscript =
    callBoundary?.path === transcript?.path && callBoundary !== undefined
  const appendedAfterCall =
    sameCallTranscript &&
    callBoundary !== undefined &&
    transcript?.last_record_start !== undefined &&
    transcript.last_record_start >= callBoundary.size

  // Even on the initial attempt, a newly appended terminal record can be
  // stamped just before the tool hook clock. Conversely, an old terminal
  // record must not become current just because its mtime changed.
  const transcriptLeadMs =
    (registeredCount === 1 && !hasCallSinceRegistration) ||
    (appendedSinceRegistration && !hasCallSinceRegistration) ||
    appendedAfterCall
      ? TRANSCRIPT_STOP_LEAD_MS
      : 0
  const appendedInInvocation =
    appendedAfterCall && (notBeforeMs === null || lastStartMs >= notBeforeMs)

  if (
    transcript?.turn_ended &&
    !awaitingResumedPrompt &&
    (!sameCallTranscript || appendedAfterCall) &&
    transcriptRecordedAt !== null &&
    current(
      transcriptRecordedAt,
      transcriptLeadMs,
      (appendedSinceRegistration && !hasCallSinceRegistration) ||
        appendedInInvocation
        ? TRANSCRIPT_STOP_LEAD_MS
        : 0,
    )
  ) {
    return {
      status: transcriptStopStatus(transcript.turn_status),
      recorded_at: transcriptRecordedAt,
      transcript_path: transcript.path,
      source: 'transcript',
    }
  }

  return null
}

/**
 * The agent's current stop, or null when the index does not know the id or
 * the agent has not stopped since `notBeforeMs`. It reads only what the stop
 * decision needs, so a watch can ask it between wakes.
 */
export function readAgentStop(
  root: string,
  agentId: string,
  nowMs: number,
  notBeforeMs: number | null = null,
): ResolvedStop | null {
  const agent = getAgentEntry(root, agentId)

  return agent
    ? resolveStop(agent, loadEventsForEntry(root, agent), nowMs, notBeforeMs)
    : null
}

/**
 * Everything one watch wake records about an agent. Returns null when the
 * index does not know the id yet. A stop older than `notBeforeMs` is not
 * reported; see `resolveStop`.
 */
export function readAgentActivity(
  root: string,
  agentId: string,
  nowMs: number,
  cadenceSeconds: number,
  notBeforeMs: number | null = null,
): AgentActivity | null {
  const agent = getAgentEntry(root, agentId)

  if (!agent) {
    return null
  }

  const events = loadEventsForEntry(root, agent)
  const latest = events[events.length - 1] ?? null
  const openEvent = openCallIn(events)
  const lastEventAt = latest?.timestamp ?? agent.last_event_at

  const lastMs = Date.parse(lastEventAt)
  const transcript = readTranscriptState(agent, nowMs)
  const agentIds = new Set([agent.agent_id, ...agent.aliases])
  const registeredMs = Date.parse(agent.registered_at)

  const shellRecords = Number.isFinite(registeredMs)
    ? readAgentShellRecords(root, agentIds, registeredMs, nowMs)
    : []
  const stopRecord = resolveStop(agent, events, nowMs, notBeforeMs)
  let openCall: AgentActivity['open_call'] = null
  let stallSuppressed = false

  if (openEvent && stopRecord === null) {
    const tool = openEvent.tool_name ?? 'unknown'
    const shell = SHELL_TOOLS.has(tool)
    const link = shell
      ? linkOpenShellCall(
          root,
          openEvent.timestamp,
          nowMs,
          openEvent.summary,
          shellRecords,
          agentIds,
        )
      : {
          heartbeat: null,
          shell_record_state: null,
          shell_link: null,
        }

    openCall = {
      tool,
      tool_use_id: openEvent.tool_use_id ?? null,
      started_at: openEvent.timestamp,
      ...(openEvent.summary ? { summary: openEvent.summary } : {}),
      shell_heartbeat: link.heartbeat,
      shell_record_state: link.shell_record_state,
      shell_link: link.shell_link,
    }
    stallSuppressed = shell
      ? (link.heartbeat !== null &&
          link.heartbeat.age_seconds < 2 * cadenceSeconds) ||
        (link.heartbeat === null && tool === NATIVE_SHELL_TOOL) ||
        allowlistedUnwrappedShell(openEvent.summary)
      : true
  }

  const stop = stopRecord
    ? {
        ...stopRecord,
        terminal_output_present: transcriptPresent(stopRecord.transcript_path),
      }
    : null
  const signature = createHash('sha256')
    .update(
      [
        agent.agent_id,
        events.length,
        latest?.timestamp ?? '',
        latest?.kind ?? '',
        latest?.tool_use_id ?? '',
        stopRecord?.status ?? '',
        stopRecord?.recorded_at ?? '',
        transcript?.size ?? '',
        transcript?.mtime_ms ?? '',
      ].join(':'),
    )
    .digest('hex')
    .slice(0, 16)

  const activityBody = {
    agent_id: agent.agent_id,
    aliases: [...agent.aliases],
    event_file: path.relative(root, agentEventFile(root, agent.agent_id)),
    event_count: events.length,
    last_event_kind: latest?.kind ?? agent.last_event_kind,
    last_event_tool: latest?.tool_name ?? null,
    last_event_at: lastEventAt,
    last_event_age_seconds: Number.isFinite(lastMs)
      ? Math.max(0, (nowMs - lastMs) / 1000)
      : null,
    open_call: openCall,
    stall_suppressed: stallSuppressed,
    stop,
    transcript,
    signature,
    shell_records: shellRecords,
  }

  return {
    ...activityBody,
    liveness: agentLiveness({
      ...activityBody,
      stop,
      transcript,
      open_call: openCall,
    }),
  }
}

/** Activity signature for progress fingerprinting, or null for an unknown id. */
export function agentActivitySignature(
  root: string,
  agentId: string,
): string | null {
  return readAgentActivity(root, agentId, Date.now(), 60)?.signature ?? null
}

/** @deprecated Prefer linkOpenShellCall; kept for callers that need the window only. */
export function linkedShellHeartbeat(
  root: string,
  callStartedAt: string,
  nowMs: number,
  summary?: string,
): ShellHeartbeat | null {
  return linkedShellHeartbeatTimeWindow(root, callStartedAt, nowMs, summary)
}
