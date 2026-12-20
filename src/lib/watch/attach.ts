/** `pan watch --attach`: rejoin a detached watch session through its ledger. */

import path from 'node:path'

import { invariant } from '../errors.js'
import { fileExists, isRecord, readText, resolveInside, sha256 } from '../io.js'

import {
  ATTACH_POLL_MS,
  DEFAULT_WATCH_CADENCE_SECONDS,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  WATCH_BLOCK_BOUND_MS,
  WATCH_EXIT_CODES,
  WATCH_PARENT_BACKSTOP_SECONDS,
  WATCH_TIMEOUT_BELOW_CADENCE,
  type WatchStallCause,
} from './types.js'
import { processRunning, processStartIdentity } from './process-evidence.js'
import {
  processWatchExitCode,
  shellRecordRoots,
  type CommandObservation,
} from './process.js'
import { defaultSleep } from './session.js'
import type { AgentLiveness } from './liveness.js'
import { agentLiveness } from './liveness.js'
import { appendBlockingReceipt } from './blocking.js'
import type { AgentActivity } from '../agent-index/activity.js'

/** Exit code the CLI returns when an attach session is orphaned. */
export const WATCH_ATTACH_EXIT_ORPHANED = 5

/** Exit code when the parent backstop returns control to the starting agent. */
export const WATCH_ATTACH_EXIT_WAKE = 7

export const WATCH_ATTACH_NO_SESSION = 'WATCH_ATTACH_NO_SESSION'

const FOLLOWED_VERDICT_EXIT_CODES: Record<string, number> = {
  ...WATCH_EXIT_CODES,
  exited: 0,
  elapsed: 0,
  failed: 1,
  unregistered: 6,
}

export type AttachTerminalState =
  | 'attach_completed'
  | 'attach_timed_out'
  | 'attach_wake'
  | 'orphaned'
  | 'handoff'

export interface AttachLatestWake {
  wake: number
  recorded_at: string
  terminal_state?: string
  exit_status?: number | 'unknown'
  watch_exit_code?: number
  evidence_gate?: import('../engine/evidence-gate.js').EvidenceGateResult | null
  evidence_gate_deferred?: string | null
  command_observation?: CommandObservation
  completion_hold?: string
  stall_cause?: WatchStallCause
  liveness?: AgentLiveness
}

export interface AttachSessionEntry {
  ledger: string
  state: AttachTerminalState | null
  session_terminal_state?: string
  latest_wake?: AttachLatestWake
}

export interface WatchAttachOptions {
  ledgers: string[]
  timeoutSeconds?: number
  cadenceSeconds?: number
  cadenceAuthority?: string
  untilTerminal?: boolean
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Deliver newly observed ledger entries to the live display. */
  onEntry?: (entry: Record<string, unknown>) => void
  identityProbe?: (pid: number) => string | null
}

export interface WatchAttachResult {
  state: AttachTerminalState
  ledgers: AttachSessionEntry[]
  started_at: string
  ended_at: string
  elapsed_seconds: number
  timeout_seconds: number
  cadence_seconds: number
  backstop_seconds: number
  block_bound_ms: number
  cadence_authority?: string
  exit_code: number
  reattach_command: string
}

function readLedgerEntries(
  absolutePath: string,
): Array<Record<string, unknown>> {
  if (!fileExists(absolutePath)) {
    return []
  }

  return readText(absolutePath)
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as unknown

        return isRecord(parsed) ? [parsed] : []
      } catch {
        return []
      }
    })
}

function inspectLedger(
  absolutePath: string,
  pinnedKey?: string,
): {
  watcherPid: number | null
  watcherIdentity: string | null
  terminalState: string | null
  latestWake: AttachLatestWake | null
  entries: Array<Record<string, unknown>>
  sessionId: unknown
  sessionKey?: string
  handedOff: boolean
} {
  const entries = readLedgerEntries(absolutePath)
  const starts = entries.flatMap((entry, i) =>
    entry.event === 'session_started'
      ? [
          {
            entry,
            i,
            key:
              typeof entry.watch_session_id === 'string'
                ? `session:${entry.watch_session_id}`
                : `legacy:${i}:${sha256(entry)}`,
          },
        ]
      : [],
  )
  const selected =
    pinnedKey === undefined
      ? starts.at(-1)
      : starts.find((start) => start.key === pinnedKey)

  if (
    !selected ||
    starts.filter((start) => start.key === selected.key).length !== 1
  ) {
    return {
      watcherPid: null,
      watcherIdentity: null,
      terminalState: null,
      latestWake: null,
      entries: [],
      sessionId: undefined,
      handedOff: false,
    }
  }
  const sessionId = selected.entry.watch_session_id
  const next = starts.find((start) => start.i > selected.i)

  // Historical anonymous ledgers remain readable. Identified sessions accept
  // only exact matches, never a late wake from a sibling or predecessor.
  const sessionEntries = entries
    .slice(selected.i, next?.i)
    .filter((entry) => entry.watch_session_id === sessionId)

  let terminalState: string | null = null
  let latestWake: AttachLatestWake | null = null
  let handedOff = next !== undefined

  for (const entry of sessionEntries.slice(1)) {
    if (entry.event === 'session_ended') {
      handedOff = true
      break
    }

    if (entry.event !== 'wake' || typeof entry.wake !== 'number') {
      continue
    }
    const observation = isRecord(entry.observation)
      ? (entry.observation as { agent_activity?: AgentActivity })
      : undefined
    const activity = observation?.agent_activity ?? null
    const evidenceCompletion =
      entry.terminal_basis === 'evidence_complete' &&
      entry.terminal_state === 'completed'
    // Old evidence ledgers lack the exact exit code. A blocking report must
    // not become success simply because the transport said completed.
    const evidenceExit = evidenceCompletion
      ? entry.watch_exit_code === 0 || entry.watch_exit_code === 5
        ? entry.watch_exit_code
        : Array.isArray(entry.evidence_roles) &&
            entry.evidence_roles.length > 0 &&
            entry.evidence_roles.every(
              (role) => isRecord(role) && role.passes === true,
            )
          ? 0
          : 5
      : undefined
    latestWake = {
      wake: entry.wake,
      recorded_at:
        typeof entry.recorded_at === 'string'
          ? entry.recorded_at
          : new Date(0).toISOString(),
      ...(typeof entry.terminal_state === 'string'
        ? { terminal_state: entry.terminal_state }
        : {}),
      ...(typeof entry.exit_status === 'number' ||
      entry.exit_status === 'unknown'
        ? { exit_status: entry.exit_status }
        : {}),
      ...(evidenceExit !== undefined ? { watch_exit_code: evidenceExit } : {}),
      ...(evidenceCompletion && isRecord(entry.evidence_gate)
        ? {
            evidence_gate:
              entry.evidence_gate as unknown as import('../engine/evidence-gate.js').EvidenceGateResult,
          }
        : {}),
      ...(evidenceCompletion && typeof entry.evidence_gate_deferred === 'string'
        ? { evidence_gate_deferred: entry.evidence_gate_deferred }
        : {}),
      ...(isRecord(entry.command_observation)
        ? {
            command_observation:
              entry.command_observation as unknown as CommandObservation,
          }
        : {}),
      ...(typeof entry.completion_hold === 'string'
        ? { completion_hold: entry.completion_hold }
        : {}),
      ...(typeof entry.stall_cause === 'string'
        ? { stall_cause: entry.stall_cause as WatchStallCause }
        : {}),
      liveness: agentLiveness(activity),
    }

    if (typeof entry.terminal_state === 'string') {
      terminalState = entry.terminal_state
      break
    }
  }

  return {
    watcherPid:
      typeof selected.entry.watcher_pid === 'number'
        ? selected.entry.watcher_pid
        : null,
    watcherIdentity:
      typeof selected.entry.watcher_process_identity === 'string'
        ? selected.entry.watcher_process_identity
        : null,
    terminalState,
    latestWake,
    entries: sessionEntries,
    sessionId,
    sessionKey: selected.key,
    handedOff,
  }
}

function resolveAttachLedger(root: string, ledger: string): string {
  const roots = shellRecordRoots(root)

  if (path.isAbsolute(ledger)) {
    for (const candidate of roots) {
      try {
        const logsRoot = resolveInside(candidate, 'runtime/logs')
        const absolute = resolveInside(candidate, ledger)

        if (
          absolute === logsRoot ||
          absolute.startsWith(`${logsRoot}${path.sep}`)
        ) {
          return absolute
        }
      } catch {
        // An absolute path under a linked worktree's main checkout escapes the
        // linked worktree root; check the remaining candidate roots first.
      }
    }

    const fallbackLogs = resolveInside(root, 'runtime/logs')
    const fallbackAbsolute = resolveInside(root, ledger)

    invariant(
      fallbackAbsolute === fallbackLogs ||
        fallbackAbsolute.startsWith(`${fallbackLogs}${path.sep}`),
      `--attach ledger must be within runtime/logs: ${ledger}`,
      { code: 'PATH_ESCAPE' },
    )
    return fallbackAbsolute
  }

  const primaryLogs = resolveInside(root, 'runtime/logs')
  const primaryAbsolute = resolveInside(root, ledger)

  invariant(
    primaryAbsolute === primaryLogs ||
      primaryAbsolute.startsWith(`${primaryLogs}${path.sep}`),
    `--attach ledger must be within runtime/logs: ${ledger}`,
    { code: 'PATH_ESCAPE' },
  )

  for (const candidate of roots) {
    const candidateAbsolute = resolveInside(candidate, ledger)

    if (fileExists(candidateAbsolute)) {
      return candidateAbsolute
    }
  }

  return primaryAbsolute
}

export async function watchAttach(
  root: string,
  options: WatchAttachOptions,
): Promise<WatchAttachResult> {
  invariant(
    options.ledgers.length > 0,
    '--attach requires at least one ledger.',
    { code: 'INVALID_ARGUMENT' },
  )

  const resolvedLedgers = new Map<string, string>()

  for (const ledger of options.ledgers) {
    const abs = resolveAttachLedger(root, ledger)

    invariant(
      readLedgerEntries(abs).some((entry) => entry.event === 'session_started'),
      `--attach ledger ${ledger} records no watch session to follow. Arm a ` +
        `watch with './bin/pan watch' instead.`,
      { code: WATCH_ATTACH_NO_SESSION },
    )
    resolvedLedgers.set(ledger, abs)
  }

  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS
  const cadenceSeconds = options.cadenceSeconds ?? DEFAULT_WATCH_CADENCE_SECONDS

  invariant(
    timeoutSeconds >= cadenceSeconds,
    `--timeout-seconds ${timeoutSeconds} is below the cadence ${cadenceSeconds}.`,
    { code: WATCH_TIMEOUT_BELOW_CADENCE },
  )

  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? Date.now

  const startedMs = now()
  const startedAt = new Date(startedMs).toISOString()

  const timeoutMs = Math.round(timeoutSeconds * 1000)
  const backstopMs = WATCH_PARENT_BACKSTOP_SECONDS * 1000
  const pollMs = Math.max(
    1,
    Math.min(ATTACH_POLL_MS, Math.round(cadenceSeconds * 1000)),
  )

  const sessions: AttachSessionEntry[] = options.ledgers.map((ledger) => ({
    ledger,
    state: null,
  }))

  const reattachCommand = `./bin/pan watch --attach ${options.ledgers.join(',')}`

  const lastIdentityCheckMs = new Map<string, number>()
  const delivered = new Map<string, { session: unknown; count: number }>()
  const identityProbe = options.identityProbe ?? processStartIdentity
  const pinned = new Map(
    options.ledgers.map((ledger) => [
      ledger,
      inspectLedger(
        resolvedLedgers.get(ledger) ?? resolveAttachLedger(root, ledger),
      ),
    ]),
  )

  for (;;) {
    let allDone = true

    for (const session of sessions) {
      if (session.state !== null) {
        continue
      }

      const abs =
        resolvedLedgers.get(session.ledger) ??
        resolveAttachLedger(root, session.ledger)

      if (!fileExists(abs)) {
        session.state = 'orphaned'
        continue
      }

      const {
        watcherPid,
        watcherIdentity,
        terminalState,
        latestWake,
        entries,
        sessionKey,
        handedOff,
      } = inspectLedger(abs, pinned.get(session.ledger)?.sessionKey)

      if (
        sessionKey === undefined ||
        sessionKey !== pinned.get(session.ledger)?.sessionKey
      ) {
        session.state = 'orphaned'
        continue
      }
      const identity = entries[0]?.watch_session_id
      const prior = delivered.get(session.ledger)
      const offset =
        prior && prior.session === identity && prior.count <= entries.length
          ? prior.count
          : 0

      for (const entry of entries.slice(offset)) {
        options.onEntry?.(entry)
      }

      delivered.set(session.ledger, {
        session: identity,
        count: entries.length,
      })

      session.latest_wake = latestWake ?? undefined

      if (terminalState !== null) {
        session.state = 'attach_completed'
        session.session_terminal_state = terminalState
        continue
      }

      if (handedOff) {
        session.state = 'handoff'
        continue
      }

      if (watcherPid !== null) {
        const alive = processRunning(watcherPid)
        const nowMs = now()
        const lastCheckMs = lastIdentityCheckMs.get(session.ledger)

        const identityDue =
          lastCheckMs === undefined ||
          nowMs - lastCheckMs >= Math.round(cadenceSeconds * 1000)
        const identityNow =
          alive && identityDue ? identityProbe(watcherPid) : null
        const identityMatch =
          alive &&
          (watcherIdentity === null ||
            !identityDue ||
            identityNow === null ||
            identityNow === watcherIdentity)

        if (identityDue) {
          lastIdentityCheckMs.set(session.ledger, nowMs)
        }

        if (!alive || !identityMatch) {
          // A final write can race process exit. Re-read the same session,
          // never adopt a successor simply because it shares the ledger.
          const final = inspectLedger(abs, sessionKey)

          if (final.sessionKey === sessionKey && final.terminalState !== null) {
            for (const entry of final.entries.slice(entries.length)) {
              options.onEntry?.(entry)
            }

            session.latest_wake = final.latestWake ?? undefined
            session.state = 'attach_completed'
            session.session_terminal_state = final.terminalState
          } else {
            session.state =
              final.sessionKey === sessionKey && final.handedOff
                ? 'handoff'
                : 'orphaned'
          }
          continue
        }
      }

      allDone = false
    }

    if (allDone) {
      break
    }

    const elapsedMs = now() - startedMs

    if (
      !options.untilTerminal &&
      elapsedMs >= backstopMs &&
      sessions.some((session) => session.state === null)
    ) {
      for (const session of sessions) {
        if (session.state === null) {
          session.state = 'attach_wake'
        }
      }

      break
    }

    if (elapsedMs >= timeoutMs) {
      for (const session of sessions) {
        if (session.state === null) {
          session.state = 'attach_timed_out'
        }
      }

      break
    }

    await sleep(
      Math.max(
        0,
        Math.min(
          pollMs,
          timeoutMs - elapsedMs,
          options.untilTerminal ? Infinity : backstopMs - elapsedMs,
        ),
      ),
    )
  }

  let overallState: AttachTerminalState = 'attach_completed'

  for (const session of sessions) {
    if (session.state === 'orphaned') {
      overallState = 'orphaned'
      break
    }

    if (session.state === 'handoff') {
      overallState = 'handoff'
    } else if (
      session.state === 'attach_timed_out' &&
      overallState !== 'handoff'
    ) {
      overallState = 'attach_timed_out'
    } else if (
      session.state === 'attach_wake' &&
      overallState === 'attach_completed'
    ) {
      overallState = 'attach_wake'
    }
  }

  const endedMs = now()
  const parentIdentity = identityProbe(process.pid)

  for (const session of sessions) {
    const target = pinned.get(session.ledger)

    if (
      target?.watcherPid &&
      target.watcherIdentity &&
      parentIdentity &&
      typeof target.sessionId === 'string'
    ) {
      const receiptLedger =
        resolvedLedgers.get(session.ledger) ??
        resolveAttachLedger(root, session.ledger)

      appendBlockingReceipt(receiptLedger, {
        schema_version: 1,
        ledger: session.ledger,
        watch_session_id: target.sessionId,
        watcher_pid: target.watcherPid,
        watcher_process_identity: target.watcherIdentity,
        parent_pid: process.pid,
        parent_process_identity: parentIdentity,
        started_at: startedAt,
        ended_at: new Date(endedMs).toISOString(),
        result: session.state ?? 'unknown',
      })
    }
  }

  const exitCode =
    overallState === 'orphaned'
      ? WATCH_ATTACH_EXIT_ORPHANED
      : overallState === 'handoff'
        ? WATCH_EXIT_CODES.unverified
        : overallState === 'attach_timed_out'
          ? WATCH_EXIT_CODES.timed_out
          : overallState === 'attach_wake'
            ? WATCH_ATTACH_EXIT_WAKE
            : Math.max(
                0,
                ...sessions.map((session) =>
                  session.session_terminal_state === 'exited'
                    ? processWatchExitCode(
                        'exited',
                        session.latest_wake?.exit_status,
                      )
                    : (session.latest_wake?.watch_exit_code ??
                      FOLLOWED_VERDICT_EXIT_CODES[
                        session.session_terminal_state ?? ''
                      ] ??
                      1),
                ),
              )

  return {
    state: overallState,
    ledgers: sessions,
    started_at: startedAt,
    ended_at: new Date(endedMs).toISOString(),
    elapsed_seconds: (endedMs - startedMs) / 1000,
    timeout_seconds: timeoutSeconds,
    cadence_seconds: cadenceSeconds,
    backstop_seconds: WATCH_PARENT_BACKSTOP_SECONDS,
    block_bound_ms: WATCH_BLOCK_BOUND_MS,
    ...(options.cadenceAuthority
      ? { cadence_authority: options.cadenceAuthority }
      : {}),
    exit_code: exitCode,
    reattach_command: reattachCommand,
  }
}
