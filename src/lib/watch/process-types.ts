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
