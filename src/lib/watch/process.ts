/** Generic process watch for waits outside a workflow run. */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import path from 'node:path'

import { sampleProcessTable } from '../agent-index/shell-records.js'
import { invariant } from '../errors.js'
import { gitCommonDir } from '../git/core.js'
import { appendJsonLine, isRecord, resolveInside } from '../io.js'

import {
  DEFAULT_WATCH_CADENCE_SECONDS,
  DEFAULT_WATCH_TIMEOUT_SECONDS,
  WATCH_STOP_POLL_MS,
  WATCH_TIMEOUT_BELOW_CADENCE,
} from './types.js'
import { processRunning, processStartIdentity } from './process-evidence.js'
import { shellSingleQuote } from './completion.js'
import {
  defaultSleep,
  installInterruptionHandlers,
  stopAwareSleep,
} from './session.js'

/**
 * Where a generic watch writes when the caller names no record. The directory
 * lives under the harness runtime tree rather than in any run, because these
 * forms exist for waits outside a workflow.
 */
export const GENERIC_WATCH_RECORD_DIRECTORY = 'runtime/logs/watch'

/** The result states a generic watch can reach. */
export type GenericWatchTerminalState =
  | 'exited'
  | 'elapsed'
  | 'timed_out'
  | 'unverified'
  | 'interrupted'

/** Command termination and output drain do not establish absence of writers. */
export interface CommandObservation {
  exit_record_path: string
  output_drained: boolean | null
  writer_custody: 'unknown'
  command_exit_code: number | null
  signal: string | null
  signal_source: 'wrapper_observed' | null
  signal_status_hint: string | null
}

export interface GenericWatchRecordEntry {
  schema_version: 1
  event: 'session_started' | 'armed' | 'wake'
  /** The process pid, or the opaque handle label for a timer. */
  subject: string
  label: string
  recorded_at: string
  cadence_seconds: number
  wake: number
  watch_session_id: string
  watcher_pid?: number
  watcher_process_identity?: string | null
  timeout_seconds?: number
  subject_identity?: {
    pid: number
    start_identity: string | null
    shell_record: string | null
    exit_record_path: string | null
    exit_record_identity: Record<string, unknown> | null
  }
  wake_due_at?: string
  /** Process liveness observed on this wake, when knowable. */
  process_alive?: boolean
  /** The recorded start identity still matches the live process. */
  process_identity_match?: boolean
  /** Bounded metadata of the watched output file, when one was declared. */
  output?: {
    path: string
    exists: boolean
    size: number | null
    mtime_ms: number | null
    /** Bytes added since the previous wake; null on the first wake or when the file is absent. */
    growth_bytes: number | null
    /** Seconds since the file last grew (now - mtime); null when absent. */
    silent_seconds: number | null
    /** Last non-empty lines, each capped, present only when the file grew (or on the first wake). */
    tail?: string[]
  }
  /**
   * The `bin/pan-run` heartbeat sibling of `--exit-record`, when the exit
   * record path is readable and a heartbeat.json sits beside it.
   */
  heartbeat?: {
    elapsed_seconds: number | null
    log_bytes: number | null
    last_output_at: string | null
    /** Seconds since heartbeat.json was last written. */
    beat_age_seconds: number
  }
  /**
   * A timer wake carries the inspection the caller owes. A generic record
   * never satisfies delegation completion.
   */
  requires_inspection?: boolean
  terminal_state?: GenericWatchTerminalState
  /** Exit status on an `exited` terminal wake of a process watch. */
  exit_status?: 'unknown' | number
  command_observation?: CommandObservation
  interrupted_reason?: string
}

export interface GenericWatchResult {
  state: GenericWatchTerminalState
  label: string
  subject: string
  record_path: string
  cadence_seconds: number
  timeout_seconds: number
  wakes: number
  started_at: string
  ended_at: string
  elapsed_seconds: number
  /**
   * Exit status of the observed process. `'unknown'` means the process was
   * seen to exit but no authoritative exit record was supplied. A number
   * means the exit record (`--exit-record`) was read and held a numeric
   * `exit_code`. `null` means the process did not exit during the watch.
   */
  exit_status: 'unknown' | number | null
  command_observation?: CommandObservation
  watch_session_id: string
  /**
   * Exact command to re-arm the same bounded observation. Present only when
   * state is `timed_out`, so an agent can keep waiting without re-entering
   * --process and --label.
   */
  rearm_command?: string
}

// While the wrapper lives, the settle window must outlast bin/pan-run's
// output drain bound (PAN_RUN_DRAIN_SECONDS, clamped to 60 seconds), after
// which the wrapper writes the code.
const EXIT_RECORD_SETTLE_ATTEMPTS = 325

const EXIT_RECORD_SETTLE_INTERVAL_MS = 200
const WATCH_OUTPUT_TAIL_LINES = 5
const WATCH_OUTPUT_LINE_CHARS = 160
const WATCH_OUTPUT_TAIL_BYTES = 64 * 1024

/** The last non-empty lines of a file, each capped, read from at most the final 64 KiB. */
function readOutputTail(absolute: string, size: number): string[] {
  if (size <= 0) {
    return []
  }

  const length = Math.min(size, WATCH_OUTPUT_TAIL_BYTES)
  const buffer = Buffer.alloc(length)
  let fd: number | null = null

  try {
    fd = openSync(absolute, 'r')
    readSync(fd, buffer, 0, length, size - length)
  } catch {
    return []
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // The file may have been removed between the stat and the read.
      }
    }
  }

  return buffer
    .toString('utf8')
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .slice(-WATCH_OUTPUT_TAIL_LINES)
    .map((line) => line.slice(0, WATCH_OUTPUT_LINE_CHARS))
}

/**
 * The `bin/pan-run` heartbeat sitting beside an `--exit-record` path, when
 * both the exit record path and its heartbeat.json sibling are readable.
 */
function readSiblingHeartbeat(
  exitRecordAbsolute: string | null,
  nowMs: number,
): GenericWatchRecordEntry['heartbeat'] {
  if (exitRecordAbsolute === null) {
    return undefined
  }

  const heartbeatPath = path.join(
    path.dirname(exitRecordAbsolute),
    'heartbeat.json',
  )

  try {
    const stats = statSync(heartbeatPath)
    const raw: unknown = JSON.parse(readFileSync(heartbeatPath, 'utf8'))

    if (!isRecord(raw)) {
      return undefined
    }

    return {
      elapsed_seconds:
        typeof raw.elapsed_seconds === 'number' ? raw.elapsed_seconds : null,
      log_bytes: typeof raw.log_bytes === 'number' ? raw.log_bytes : null,
      last_output_at:
        typeof raw.last_output_at === 'string' ? raw.last_output_at : null,
      beat_age_seconds: Math.max(0, (nowMs - stats.mtimeMs) / 1000),
    }
  } catch {
    return undefined
  }
}

export interface ProcessWatchOptions {
  /** The process to observe. */
  pid: number
  /** Operator-readable name for the wait. */
  label: string
  /** Optional file whose bounded metadata each wake records. */
  outputPath?: string
  /** Harness-relative record path; defaults under `runtime/logs/watch/`. */
  recordPath?: string
  /**
   * Harness-relative path, inside `runtime/logs`, to a `pan-run` exit record
   * (`record.json`). When the process has exited and the record holds a
   * numeric `exit_code`, the result's `exit_status` reports that code instead
   * of `'unknown'`.
   */
  exitRecordPath?: string
  /**
   * The `bin/pan-run` record directory the watch was armed from with
   * `--shell`, so a timeout re-arm command uses the same short form.
   */
  shellRecord?: string
  /** Prior generic ledger whose subject identity a continuation must retain. */
  resumeProcess?: string
  cadenceSeconds?: number
  timeoutSeconds?: number
  sleep?: (milliseconds: number) => Promise<void>
  /**
   * How often a cadence sleep checks for an exit, so the watch wakes when the
   * process ends rather than at the next cadence. Defaults to
   * `WATCH_STOP_POLL_MS`. An injected `sleep` without `pollMs` runs whole
   * cadence sleeps.
   */
  pollMs?: number
  now?: () => number
  /** Injected for tests. Defaults to `processStartIdentity`. */
  identityProbe?: (pid: number) => string | null
  onWake?: (entry: GenericWatchRecordEntry) => void
  onInterrupted?: (signal: string) => void
}

export interface TimerWatchOptions {
  /** Operator-readable name for the wait. */
  label: string
  recordPath?: string
  cadenceSeconds?: number
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
  onWake?: (entry: GenericWatchRecordEntry) => void
  onInterrupted?: (signal: string) => void
}

function resolveInsideRuntimeLogs(
  root: string,
  relative: string,
  subject: string,
): string {
  const absolute = resolveInside(root, relative)
  const logsRoot = resolveInside(root, 'runtime/logs')

  invariant(
    absolute === logsRoot || absolute.startsWith(`${logsRoot}${path.sep}`),
    `${subject} MUST stay inside the runtime tree (runtime/logs): ${relative}`,
    { code: 'PATH_ESCAPE' },
  )

  return absolute
}

/** Where `bin/pan-run` writes one record directory per wrapped command. */
export const SHELL_RECORD_DIRECTORY = 'runtime/logs/shell'

/** What `pan watch --shell` reads from one `bin/pan-run` record directory. */
export interface ShellRecordTarget {
  /**
   * The installation root that holds the record. A linked worktree's
   * `bin/pan-run` writes to its main checkout, so this can differ from the
   * root `pan watch` runs in, and the watch runs against it.
   */
  root: string
  /** Root-relative record directory, pinned to the concrete command. */
  directory: string
  pid: number
  label: string
  output_path: string
  record_path: string
}

/**
 * The roots a `bin/pan-run` record can sit under, in lookup order: this root,
 * then the main checkout of a linked worktree. `bin/pan-run` resolves the
 * same main checkout when it picks where to write.
 */
export function shellRecordRoots(root: string): string[] {
  const roots = [root]

  try {
    if (statSync(path.join(root, '.git')).isFile()) {
      const main = path.dirname(gitCommonDir(root))

      if (
        path.resolve(main) !== path.resolve(root) &&
        existsSync(path.join(main, 'bin', 'pan-run')) &&
        existsSync(path.join(main, 'config.json'))
      ) {
        roots.push(main)
      }
    }
  } catch {
    // Outside Git, or with an unreadable common directory, only this root
    // can hold the record.
  }

  return roots
}

const SHELL_RECORD_HINT =
  'Use the original command’s printed ./bin/pan watch --shell runtime/logs/shell/<record-id>.'

/** The watcher and every enclosing wrapper wait on one another if selected. */
function assertIndependentSubject(pid: number, wrapperPid: unknown): void {
  const table = sampleProcessTable()
  const seen = new Set<number>()
  let current = process.pid

  while (current > 0) {
    invariant(
      current !== pid && current !== wrapperPid,
      'Cannot watch this observer or an enclosing process. ' +
        SHELL_RECORD_HINT,
      { code: 'SHELL_RECORD_SELF_WATCH' },
    )
    const parent = table?.get(current)?.ppid
    invariant(
      parent !== undefined && !seen.has(current),
      'Cannot verify watcher ancestry. ' + SHELL_RECORD_HINT,
      { code: 'SHELL_ANCESTRY_UNAVAILABLE' },
    )
    seen.add(current)
    current = parent
  }
}

/**
 * Resolve a `pan watch --shell` argument to the process and paths of one
 * `bin/pan-run` record. The argument is a record directory path, its bare
 * name under `runtime/logs/shell/`. The record is looked up
 * under this root and then under a linked worktree's main checkout, where
 * that worktree's `bin/pan-run` writes. The pid and label come from the
 * record's `record.json`, which the wrapper writes before it prints the
 * watch command. Throws `PanError` `PATH_ESCAPE` outside `runtime/logs` and
 * `SHELL_RECORD_UNREADABLE` when no `record.json` names a pid.
 */
export function resolveShellRecord(
  root: string,
  reference: string,
): ShellRecordTarget {
  const trimmed = reference.trim().replace(/\/+$/u, '')

  invariant(trimmed.length > 0, '--shell MUST name a pan-run record.', {
    code: 'INVALID_ARGUMENT',
  })

  const named = trimmed.includes('/')
    ? path.posix.normalize(trimmed)
    : path.posix.join(SHELL_RECORD_DIRECTORY, trimmed)

  resolveInsideRuntimeLogs(root, named, 'A --shell record')

  invariant(
    named !== path.posix.join(SHELL_RECORD_DIRECTORY, 'latest'),
    'The latest alias moves on every wrapped command. ' + SHELL_RECORD_HINT,
    { code: 'SHELL_RECORD_ALIAS' },
  )

  const roots = shellRecordRoots(root)
  const recordRoot =
    roots.find((candidate) => {
      try {
        lstatSync(resolveInside(candidate, named))
        return true
      } catch {
        return false
      }
    }) ?? root
  let directory = named
  let absolute = resolveInsideRuntimeLogs(
    recordRoot,
    directory,
    'A --shell record',
  )

  if (existsSync(absolute)) {
    const canonical = realpathSync(absolute)
    directory = path.relative(recordRoot, canonical).split(path.sep).join('/')
    absolute = resolveInsideRuntimeLogs(
      recordRoot,
      directory,
      'A --shell record',
    )
  }

  const recordPath = path.posix.join(directory, 'record.json')
  let raw: unknown

  try {
    raw = JSON.parse(readFileSync(path.join(absolute, 'record.json'), 'utf8'))
  } catch {
    raw = null
  }

  const pid = isRecord(raw) ? raw.pid : undefined

  invariant(
    typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
    `${recordPath} is missing or names no pid. Check the record name, or ` +
      'use the `pan watch --process` form that bin/pan-run prints when it ' +
      'writes no record.json.',
    { code: 'SHELL_RECORD_UNREADABLE' },
  )

  assertIndependentSubject(pid, isRecord(raw) ? raw.wrapper_pid : undefined)

  const recordedLabel =
    isRecord(raw) && typeof raw.label === 'string' ? raw.label.trim() : ''
  const nameLabel = /^\d{8}T\d{6}Z-(.+)-[0-9a-f]+$/u.exec(
    path.posix.basename(directory),
  )?.[1]

  return {
    root: recordRoot,
    directory,
    pid,
    label: recordedLabel || nameLabel || 'shell',
    output_path: path.posix.join(directory, 'output.log'),
    record_path: recordPath,
  }
}

/**
 * Returns the absolute and root-relative path of a generic watch ledger. A
 * caller-supplied path must stay inside `runtime/logs` or the call throws
 * `PATH_ESCAPE`; otherwise a unique timestamped file named from the sanitized
 * label is chosen under `runtime/logs/watch`.
 */
export function genericWatchRecordPath(
  root: string,
  label: string,
  recordPath: string | undefined,
): { absolute: string; relative: string } {
  if (recordPath !== undefined) {
    return {
      absolute: resolveInsideRuntimeLogs(
        root,
        recordPath,
        'A watch record path',
      ),
      relative: recordPath,
    }
  }

  const safeLabel = label
    .replace(/[^a-zA-Z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const relative = path.posix.join(
    GENERIC_WATCH_RECORD_DIRECTORY,
    `${safeLabel || 'watch'}-${stamp}-${randomUUID().slice(0, 8)}.jsonl`,
  )

  return { absolute: resolveInside(root, relative), relative }
}

export function commandStartIdentity(pid: number): string | null {
  if (process.platform !== 'linux') return processStartIdentity(pid)
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat
      .slice(stat.lastIndexOf(') ') + 2)
      .trim()
      .split(/\s+/u)
    const ticks = fields[19]
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return ticks && /^\d+$/u.test(ticks) && boot
      ? `linux:${boot}:${ticks}`
      : null
  } catch {
    return null
  }
}

/**
 * Watch one process by PID and start identity until it exits, its identity
 * changes, or the bound arrives. A numeric `exit_code` in the exit record is
 * an exit whatever the PID now names, because the PID can be reused. Liveness
 * that cannot be observed is `unverified`, never `completed`; an observed
 * exit is reported as an exit, never as a success.
 */
export async function watchProcess(
  root: string,
  options: ProcessWatchOptions,
): Promise<GenericWatchResult> {
  invariant(
    Number.isInteger(options.pid) && options.pid > 0,
    `--process MUST be a positive integer pid, not ${options.pid}.`,
    { code: 'INVALID_ARGUMENT' },
  )
  invariant(options.label.trim().length > 0, '--label MUST name the wait.', {
    code: 'INVALID_ARGUMENT',
  })

  const cadenceSeconds = options.cadenceSeconds ?? DEFAULT_WATCH_CADENCE_SECONDS
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_WATCH_TIMEOUT_SECONDS

  invariant(
    timeoutSeconds >= cadenceSeconds,
    `--timeout-seconds ${timeoutSeconds} is below the resolved cadence ` +
      `${cadenceSeconds}.`,
    { code: WATCH_TIMEOUT_BELOW_CADENCE },
  )

  const sleep = options.sleep ?? defaultSleep
  const now = options.now ?? Date.now
  const shell = options.shellRecord
    ? resolveShellRecord(root, options.shellRecord)
    : null
  invariant(
    !shell || shell.pid === options.pid,
    'The shell record does not name the watched process.',
    { code: 'WATCH_LAUNCH_IDENTITY_MISMATCH' },
  )

  const record = genericWatchRecordPath(root, options.label, options.recordPath)
  const sessionId = randomUUID()

  const startedMs = now()
  const startedAt = new Date(startedMs).toISOString()
  const subject = String(options.pid)
  const exitRecordPath = options.exitRecordPath ?? shell?.record_path

  // The identity captured at arm is what a later liveness answer is compared
  // against: a reused PID is an identity change, not the watched process.
  let identityProbe =
    options.identityProbe ??
    (shell ? commandStartIdentity : processStartIdentity)
  const currentStartIdentity = identityProbe(options.pid)
  let priorIdentity: GenericWatchRecordEntry['subject_identity']
  if (options.resumeProcess !== undefined) {
    const priorPath = resolveInsideRuntimeLogs(
      root,
      options.resumeProcess,
      'A process continuation',
    )
    const first: unknown = JSON.parse(
      readFileSync(priorPath, 'utf8').split('\n')[0]!,
    )
    invariant(
      isRecord(first) &&
        first.schema_version === 1 &&
        first.event === 'session_started' &&
        first.subject === subject &&
        isRecord(first.subject_identity) &&
        first.subject_identity.pid === options.pid &&
        (typeof first.subject_identity.start_identity === 'string' ||
          first.subject_identity.start_identity === null) &&
        first.subject_identity.shell_record === (shell?.directory ?? null) &&
        first.subject_identity.exit_record_path === (exitRecordPath ?? null) &&
        (first.subject_identity.exit_record_identity === null ||
          isRecord(first.subject_identity.exit_record_identity)),
      'The process continuation does not match the pinned subject identity.',
      { code: 'WATCH_LAUNCH_IDENTITY_MISMATCH' },
    )
    priorIdentity = {
      pid: options.pid,
      start_identity: first.subject_identity.start_identity,
      shell_record: shell?.directory ?? null,
      exit_record_path: exitRecordPath ?? null,
      exit_record_identity: first.subject_identity.exit_record_identity,
    }
  }
  let startIdentity = priorIdentity
    ? priorIdentity.start_identity
    : currentStartIdentity
  let continuationMismatch =
    priorIdentity !== undefined &&
    (startIdentity === null || currentStartIdentity !== startIdentity)
  const aliveAtArm = processRunning(options.pid)

  const outputAbsolute = options.outputPath
    ? resolveInside(root, options.outputPath)
    : null
  const exitRecordAbsolute =
    exitRecordPath === undefined
      ? null
      : resolveInsideRuntimeLogs(root, exitRecordPath, 'An --exit-record path')

  assertIndependentSubject(options.pid, undefined)
  let commandObservation: CommandObservation | undefined
  const append = (entry: GenericWatchRecordEntry): void => {
    appendJsonLine(record.absolute, entry)
  }
  let wakes = 0
  const disposeInterruptionHandlers = installInterruptionHandlers((signal) => {
    append({
      schema_version: 1,
      event: 'wake',
      subject,
      label: options.label,
      recorded_at: new Date(now()).toISOString(),
      cadence_seconds: cadenceSeconds,
      wake: wakes + 1,
      watch_session_id: sessionId,
      terminal_state: 'interrupted',
      interrupted_reason: signal,
    })
  }, options.onInterrupted)

  let exitIdentity: Record<string, unknown> | null =
    priorIdentity?.exit_record_identity ?? null
  const readExitRecord = (): {
    exitCode: number | null
    wrapperPid: number
    wrapperIdentity?: string
  } => {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(exitRecordAbsolute as string, 'utf8'))
    } catch {
      // An absent or partly written record reads as no exit code.
      return { exitCode: null, wrapperPid: 0 }
    }
    if (isRecord(raw)) {
      invariant(
        raw.pid === options.pid,
        'The exit record does not name the watched process.',
        { code: 'WATCH_LAUNCH_IDENTITY_MISMATCH' },
      )
      const identity = {
        pid: raw.pid,
        wrapper_pid: raw.wrapper_pid ?? null,
        started_at: raw.started_at ?? null,
        wrapper_process_identity: raw.wrapper_process_identity ?? null,
        command_process_identity: raw.command_process_identity ?? null,
      }
      invariant(
        exitIdentity === null ||
          Object.entries(identity).every(
            ([key, value]) => exitIdentity?.[key] === value,
          ),
        'The pinned shell launch identity changed during observation.',
        { code: 'WATCH_LAUNCH_IDENTITY_MISMATCH' },
      )
      exitIdentity = identity
      if (exitRecordPath !== undefined)
        commandObservation = {
          exit_record_path: exitRecordPath,
          output_drained:
            typeof raw.output_drained === 'boolean' ? raw.output_drained : null,
          writer_custody: 'unknown',
          command_exit_code:
            typeof raw.command_exit_code === 'number'
              ? raw.command_exit_code
              : null,
          signal:
            raw.signal_source === 'wrapper_observed' &&
            typeof raw.signal === 'string'
              ? raw.signal
              : null,
          signal_source:
            raw.signal_source === 'wrapper_observed'
              ? 'wrapper_observed'
              : null,
          signal_status_hint:
            typeof raw.signal_status_hint === 'string'
              ? raw.signal_status_hint
              : null,
        }
      return {
        exitCode: Number.isInteger(raw.exit_code)
          ? (raw.exit_code as number)
          : null,
        ...(typeof raw.wrapper_process_identity === 'string'
          ? { wrapperIdentity: raw.wrapper_process_identity }
          : {}),
        wrapperPid: Number.isInteger(raw.wrapper_pid)
          ? (raw.wrapper_pid as number)
          : 0,
      }
    }

    return { exitCode: null, wrapperPid: 0 }
  }

  const recordedExitCode = (): number | null =>
    exitRecordAbsolute === null ? null : readExitRecord().exitCode
  const waitForWake =
    options.sleep !== undefined && options.pollMs === undefined
      ? sleep
      : stopAwareSleep(
          () => recordedExitCode() !== null || !processRunning(options.pid),
          options.pollMs ?? WATCH_STOP_POLL_MS,
          sleep,
        )

  /**
   * The wrapper writes the exit code after its output drains, so a record
   * without one is re-read briefly while that wrapper is still alive.
   */
  const settleExitStatus = async (): Promise<'unknown' | number> => {
    if (exitRecordAbsolute === null) {
      return 'unknown'
    }

    for (let attempt = 0; ; attempt += 1) {
      const { exitCode, wrapperPid, wrapperIdentity } = readExitRecord()

      if (exitCode !== null) {
        return exitCode
      }

      if (
        attempt >= EXIT_RECORD_SETTLE_ATTEMPTS ||
        wrapperPid <= 0 ||
        !processRunning(wrapperPid) ||
        !wrapperIdentity ||
        processStartIdentity(wrapperPid) !== wrapperIdentity
      ) {
        return 'unknown'
      }

      await sleep(EXIT_RECORD_SETTLE_INTERVAL_MS)
    }
  }

  const finish = (
    state: GenericWatchTerminalState,
    exitStatus: 'unknown' | number | null = null,
  ): GenericWatchResult => {
    const endedMs = now()
    const rearmCommand =
      state === 'timed_out'
        ? options.shellRecord
          ? [
              `./bin/pan watch --shell ${shellSingleQuote(shell!.directory)}`,
              `--timeout-seconds ${timeoutSeconds}`,
              `--resume-process ${shellSingleQuote(record.relative)}`,
            ].join(' ')
          : [
              `./bin/pan watch --process ${options.pid}`,
              `--label ${shellSingleQuote(options.label)}`,
              ...(options.outputPath
                ? [`--output ${shellSingleQuote(options.outputPath)}`]
                : []),
              ...(options.exitRecordPath
                ? [`--exit-record ${shellSingleQuote(options.exitRecordPath)}`]
                : []),
              `--timeout-seconds ${timeoutSeconds}`,
              `--resume-process ${shellSingleQuote(record.relative)}`,
            ].join(' ')
        : undefined

    return {
      state,
      label: options.label,
      subject,
      record_path: record.relative,
      cadence_seconds: cadenceSeconds,
      timeout_seconds: timeoutSeconds,
      wakes,
      started_at: startedAt,
      ended_at: new Date(endedMs).toISOString(),
      elapsed_seconds: (endedMs - startedMs) / 1000,
      exit_status: exitStatus,
      ...(commandObservation
        ? { command_observation: commandObservation }
        : {}),
      watch_session_id: sessionId,
      ...(rearmCommand ? { rearm_command: rearmCommand } : {}),
    }
  }

  try {
    // Read and pin the launch metadata before writing continuation evidence.
    const exitCodeAtArm = recordedExitCode()
    if (
      shell ||
      (exitIdentity &&
        'command_process_identity' in exitIdentity &&
        exitIdentity.command_process_identity !== null)
    ) {
      identityProbe = options.identityProbe ?? commandStartIdentity
      const launchIdentity = exitIdentity?.command_process_identity
      startIdentity = typeof launchIdentity === 'string' ? launchIdentity : null
      continuationMismatch =
        startIdentity === null ||
        (options.identityProbe ?? commandStartIdentity)(options.pid) !==
          startIdentity ||
        (priorIdentity !== undefined &&
          priorIdentity.start_identity !== startIdentity)
    } else if (startIdentity === null) continuationMismatch = true
    append({
      schema_version: 1,
      event: 'session_started',
      subject,
      label: options.label,
      recorded_at: startedAt,
      cadence_seconds: cadenceSeconds,
      wake: 0,
      watch_session_id: sessionId,
      watcher_pid: process.pid,
      watcher_process_identity: processStartIdentity(process.pid),
      timeout_seconds: timeoutSeconds,
      subject_identity: {
        pid: options.pid,
        start_identity: startIdentity,
        shell_record: shell?.directory ?? null,
        exit_record_path: exitRecordPath ?? null,
        exit_record_identity: exitIdentity,
      },
    })

    // Tracked across wakes so a wake can report bytes added since the last
    // one, rather than only the size at this instant.
    let lastObservedSize: number | null = null

    const observeOutput = (
      nowMs: number,
    ): GenericWatchRecordEntry['output'] => {
      if (outputAbsolute === null) {
        return undefined
      }

      let stats: { size: number; mtimeMs: number } | null = null

      try {
        const raw = statSync(outputAbsolute)

        stats = { size: raw.size, mtimeMs: raw.mtimeMs }
      } catch {
        stats = null
      }

      if (stats === null) {
        lastObservedSize = null

        return {
          path: options.outputPath as string,
          exists: false,
          size: null,
          mtime_ms: null,
          growth_bytes: null,
          silent_seconds: null,
        }
      }

      const previousSize = lastObservedSize
      // The first wake always counts as "grown": there is nothing earlier to
      // compare against, and its tail is the whole bounded window so far.
      const grown = previousSize === null || stats.size > previousSize
      const growthBytes =
        previousSize === null ? null : Math.max(0, stats.size - previousSize)
      const silentSeconds = Math.max(0, (nowMs - stats.mtimeMs) / 1000)

      lastObservedSize = stats.size

      return {
        path: options.outputPath as string,
        exists: true,
        size: stats.size,
        mtime_ms: stats.mtimeMs,
        growth_bytes: growthBytes,
        silent_seconds: silentSeconds,
        ...(grown ? { tail: readOutputTail(outputAbsolute, stats.size) } : {}),
      }
    }

    if (continuationMismatch || !aliveAtArm || exitCodeAtArm !== null) {
      // The process was already gone when the watch armed, or its exit
      // record already holds a code. An integer exit code means the process
      // exited and the caller can rely on the status. Without one the
      // observation stays unverified.
      const deadAtArmExitStatus = exitCodeAtArm

      wakes += 1
      const armWakeMs = now()
      const output = observeOutput(armWakeMs)
      const heartbeat = readSiblingHeartbeat(exitRecordAbsolute, armWakeMs)
      const terminalState: GenericWatchTerminalState =
        deadAtArmExitStatus !== null ? 'exited' : 'unverified'
      const entry: GenericWatchRecordEntry = {
        schema_version: 1,
        event: 'wake',
        subject,
        label: options.label,
        recorded_at: new Date(armWakeMs).toISOString(),
        cadence_seconds: cadenceSeconds,
        wake: wakes,
        watch_session_id: sessionId,
        process_alive: aliveAtArm,
        process_identity_match: false,
        ...(output ? { output } : {}),
        ...(heartbeat ? { heartbeat } : {}),
        terminal_state: terminalState,
        ...(commandObservation
          ? { command_observation: commandObservation }
          : {}),
        ...(deadAtArmExitStatus !== null
          ? { exit_status: deadAtArmExitStatus }
          : {}),
      }

      append(entry)
      options.onWake?.(entry)

      return finish(terminalState, deadAtArmExitStatus)
    }

    const cadenceMs = Math.round(cadenceSeconds * 1000)
    const timeoutMs = Math.round(timeoutSeconds * 1000)
    let dueMs = startedMs + cadenceMs

    for (;;) {
      const armedAt = now()

      if (dueMs < armedAt) {
        dueMs = armedAt + cadenceMs
      }

      append({
        schema_version: 1,
        event: 'armed',
        subject,
        label: options.label,
        recorded_at: new Date(armedAt).toISOString(),
        cadence_seconds: cadenceSeconds,
        wake: wakes + 1,
        wake_due_at: new Date(dueMs).toISOString(),
        watch_session_id: sessionId,
        timeout_seconds: timeoutSeconds,
      })

      await waitForWake(Math.max(0, dueMs - now()))
      dueMs += cadenceMs
      wakes += 1

      const recordedExit = recordedExitCode()
      const alive = processRunning(options.pid)
      const identityNow = alive ? identityProbe(options.pid) : null
      // A change is only claimed on evidence: both identities known and
      // different. An unavailable answer never convicts a live process.
      const identityChanged =
        alive &&
        startIdentity !== null &&
        identityNow !== null &&
        identityNow !== startIdentity
      const identityMatch =
        alive && startIdentity !== null && identityNow === startIdentity

      const timedOut = now() - startedMs >= timeoutMs

      let terminal: GenericWatchTerminalState | undefined

      if (recordedExit !== null || !alive || identityChanged) {
        terminal = 'exited'
      } else if (!identityMatch) {
        terminal = 'unverified'
      } else if (timedOut) {
        terminal = 'timed_out'
      }

      const exitStatus =
        recordedExit ??
        (terminal === 'exited' ? await settleExitStatus() : undefined)
      if (
        exitRecordAbsolute !== null &&
        terminal === 'exited' &&
        exitStatus === 'unknown'
      )
        terminal = 'unverified'
      const wakeMs = now()
      const output = observeOutput(wakeMs)
      const heartbeat = readSiblingHeartbeat(exitRecordAbsolute, wakeMs)
      const entry: GenericWatchRecordEntry = {
        schema_version: 1,
        event: 'wake',
        subject,
        label: options.label,
        recorded_at: new Date(wakeMs).toISOString(),
        cadence_seconds: cadenceSeconds,
        wake: wakes,
        watch_session_id: sessionId,
        process_alive: alive,
        process_identity_match: identityMatch,
        ...(output ? { output } : {}),
        ...(heartbeat ? { heartbeat } : {}),
        ...(terminal ? { terminal_state: terminal } : {}),
        ...(commandObservation
          ? { command_observation: commandObservation }
          : {}),
        ...(exitStatus !== undefined ? { exit_status: exitStatus } : {}),
      }

      append(entry)
      options.onWake?.(entry)

      if (terminal) {
        return finish(terminal, exitStatus ?? null)
      }
    }
  } finally {
    disposeInterruptionHandlers()
  }
}

/** Observation without a recorded exit remains distinct from a command code. */
export function processWatchExitCode(
  state: string,
  status?: number | 'unknown' | null,
): number {
  if (state === 'exited')
    return typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 0 &&
      status <= 255
      ? status
      : 0
  if (state === 'timed_out') return 3
  if (state === 'unverified') return 4
  return 130
}

/**
 * Renders one `pan watch --process` wake as the operator-visible lines
 * DELEGATE-001 requires: growth or silence, the tail that justifies it, and
 * the linked `bin/pan-run` heartbeat when one was read.
 */
export function formatProcessWakeLines(entry: GenericWatchRecordEntry): string {
  const header = [
    `[pan watch:${entry.label}] wake ${entry.wake} at ${entry.recorded_at}`,
  ]
  const { output, heartbeat, cadence_seconds: cadenceSeconds } = entry

  // growth_bytes is 0, not null, on a wake with a known previous size that
  // simply did not grow: only a positive delta counts as "growth" here, so a
  // silent wake falls through to the no-new-output branch instead of
  // printing "+0B" forever.
  if (output?.growth_bytes !== undefined && (output.growth_bytes ?? 0) > 0) {
    header.push(`+${output.growth_bytes}B`)
  } else if (
    output?.silent_seconds !== undefined &&
    output.silent_seconds !== null &&
    output.silent_seconds >= 2 * cadenceSeconds
  ) {
    header.push(`no new output for ${Math.floor(output.silent_seconds)}s`)
  }

  if (entry.terminal_state) {
    header.push(`-> ${entry.terminal_state}`)
  }

  const lines = [header.join(' ')]

  if (output?.tail) {
    for (const line of output.tail) {
      lines.push(`  ${line}`)
    }
  }

  if (heartbeat) {
    lines.push(
      `  (pan-run beat ${Math.floor(heartbeat.beat_age_seconds)}s ago, ` +
        `${heartbeat.elapsed_seconds ?? '?'}s elapsed)`,
    )
  }

  return lines.join('\n')
}
