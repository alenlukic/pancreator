import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { PanError } from './errors.js'
import { fileExists, isRecord, readJson, writeJsonAtomic } from './io.js'
import {
  harnessConfigName,
  isSelfDevelopmentInstallation,
  isTargetInstallation,
  loadProjectConfig,
  readProjectConfig,
} from './project-config.js'
import { parseFileDurationRecord } from './test-file-order.js'
import type {
  FastWallConfig,
  FastWallStagePoint,
  FastWallStageSummary,
  RunState,
} from './types.js'

export type { FastWallStagePoint, FastWallStageSummary } from './types.js'

export const FAST_WALL_SERIES_PATH = 'runtime/fast-wall-series.jsonl'

export const FAST_WALL_SERIES_ROOT_ENV = 'PAN_FAST_WALL_SERIES_ROOT'
export const FAST_WALL_RUN_ID_ENV = 'PAN_FAST_WALL_RUN_ID'
export const FAST_WALL_PHASE_ENV = 'PAN_FAST_WALL_PHASE'
export const FAST_WALL_CALLER_CLASS_ENV = 'PAN_FAST_WALL_CALLER_CLASS'

export const FAST_WALL_CRITERION_ID = 'verify.fast_wall_ceiling'

/** Phase of a run's baseline capture, before the implementation stage. */
export const FAST_WALL_BASELINE_PHASE = 'baseline'
/** Phase of an agent's own `pan repository-check` execution inside a run. */
export const FAST_WALL_AGENT_PHASE = 'agent'
/** Phase of a run the harness did not start, such as a developer's `npm test`. */
export const FAST_WALL_STANDALONE_PHASE = 'standalone'
/** Phase recorded for a schema-1 entry, which carried no phase. */
export const FAST_WALL_LEGACY_PHASE = 'legacy'

export type FastWallCallerClass =
  | 'agent'
  | 'harness_gate'
  | 'prefetch'
  | 'standalone'

const FAST_WALL_QUALIFIED_CALLER: FastWallCallerClass = 'harness_gate'

/**
 * The lane string the reporter writes for the complete `npm test` lane. The
 * integration lane runs before release in the `full` profile, not here.
 */
export const FAST_LANE = 'regression+unit'
/** The lifecycle event under which `npm test` runs the complete fast lane. */
const FAST_LANE_INVOKER = 'test'

/**
 * A target installation has no Pancreator test runner, so the harness records
 * the wall of its own `fast` profile executions under this lane instead.
 */
export const TARGET_FAST_LANE = 'target:fast'
export const TARGET_FAST_PROFILE = 'fast'
const TARGET_FAST_INVOKER = 'repository-check'

/**
 * A calibrated ceiling is the first measured wall times this factor, so an
 * ordinary slower day does not read as a regression.
 */
export const FAST_WALL_CALIBRATION_CUSHION = 1.5

/** The lane and invoker whose rows form an installation's governed population. */
export interface GovernedFastLane {
  lane: string
  invoker: string
}

export const SELF_DEVELOPMENT_FAST_LANE: GovernedFastLane = {
  lane: FAST_LANE,
  invoker: FAST_LANE_INVOKER,
}

export const TARGET_GOVERNED_FAST_LANE: GovernedFastLane = {
  lane: TARGET_FAST_LANE,
  invoker: TARGET_FAST_INVOKER,
}

/**
 * The fast lane and invoker whose runs the fast-wall average counts: the
 * target lane for an embedded or detached installation, otherwise the
 * self-development lane.
 */
export function governedFastLane(root: string): GovernedFastLane {
  const mode = readProjectConfig(root)?.installation_mode

  return mode === 'embedded' || mode === 'detached'
    ? TARGET_GOVERNED_FAST_LANE
    : SELF_DEVELOPMENT_FAST_LANE
}

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

/**
 * One fast-lane run. Schema 3 adds the logical CPU count and caller class used
 * to qualify the advisory population. Earlier schemas retain their observable
 * lane data but are unqualified because they cannot establish that provenance.
 */
export interface FastWallSeriesEntry {
  schema_version: 1 | 2 | 3
  recorded_at: string
  wall_clock_ms: number
  wrapper_wall_clock_ms: number
  wrapper_overhead_ms: number
  test_count: number
  worker_count: number
  load_average: number
  /** Logical CPU count used to normalize load; null on legacy rows. */
  cpu_count: number | null
  /** Origin of the run; null on legacy rows. */
  caller_class: FastWallCallerClass | null
  workspace_fingerprint: string
  invoker: string
  run_id: string
  exit_code: number
  lane: string | null
  phase: string
  summed_file_duration_ms: number | null
}

export interface FastWallSeriesRead {
  records: FastWallSeriesEntry[]
  malformed_lines: number
}

/**
 * `over_ceiling` is a soft verdict: the ceiling is a target the tune pass
 * revisits, so exceeding it never fails a command, a criterion, or a review.
 */
export interface FastWallReport {
  status:
    | 'passed'
    | 'over_ceiling'
    | 'insufficient_samples'
    | 'not_calibrated'
    | 'not_applicable'
  /** Which population the report governs, which decides the tuning action. */
  installation: 'self_development' | 'target'
  series_path: string
  /** Qualified complete fast-lane runs inside the 24-hour window. */
  recorded_runs: number
  /** Rows inside the window that did not qualify for the governed population. */
  unqualified_runs: number
  malformed_lines: number
  window_started_at: string
  evaluated_at: string
  rolling_average_ms: number | null
  permitted_ceiling_ms: number | null
  max_load_average_per_cpu: number | null
  minimum_qualified_samples: number | null
  /** Mean of the per-run marginal cost over the qualified runs that carry one. */
  marginal_wall_ms_per_test: number | null
  /** Qualified runs inside the window that recorded a marginal-cost sample. */
  marginal_samples: number
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0
}

function parseSeriesEntry(value: unknown): FastWallSeriesEntry | null {
  if (
    !isRecord(value) ||
    (value.schema_version !== 1 &&
      value.schema_version !== 2 &&
      value.schema_version !== 3) ||
    typeof value.recorded_at !== 'string' ||
    !finiteNumber(value.wall_clock_ms) ||
    !finiteNumber(value.wrapper_wall_clock_ms) ||
    !finiteNumber(value.wrapper_overhead_ms) ||
    !nonNegativeInteger(value.test_count) ||
    !nonNegativeInteger(value.worker_count) ||
    !finiteNumber(value.load_average) ||
    typeof value.workspace_fingerprint !== 'string' ||
    typeof value.invoker !== 'string' ||
    typeof value.run_id !== 'string' ||
    !nonNegativeInteger(value.exit_code)
  ) {
    return null
  }

  const common = {
    recorded_at: value.recorded_at,
    wall_clock_ms: value.wall_clock_ms,
    wrapper_wall_clock_ms: value.wrapper_wall_clock_ms,
    wrapper_overhead_ms: value.wrapper_overhead_ms,
    test_count: value.test_count,
    worker_count: value.worker_count,
    load_average: value.load_average,
    workspace_fingerprint: value.workspace_fingerprint,
    invoker: value.invoker,
    run_id: value.run_id,
    exit_code: value.exit_code,
  }

  if (value.schema_version === 1) {
    return {
      schema_version: 1,
      ...common,
      cpu_count: null,
      caller_class: null,
      lane: null,
      phase: FAST_WALL_LEGACY_PHASE,
      summed_file_duration_ms: null,
    }
  }

  if (value.schema_version === 2) {
    if (
      typeof value.lane !== 'string' ||
      typeof value.phase !== 'string' ||
      value.phase.length === 0 ||
      (value.summed_file_duration_ms !== null &&
        !finiteNumber(value.summed_file_duration_ms))
    ) {
      return null
    }

    return {
      schema_version: 2,
      ...common,
      cpu_count: null,
      caller_class: null,
      lane: value.lane,
      phase: value.phase,
      summed_file_duration_ms: value.summed_file_duration_ms as number | null,
    }
  }

  if (
    !nonNegativeInteger(value.cpu_count) ||
    value.cpu_count === 0 ||
    !['agent', 'harness_gate', 'prefetch', 'standalone'].includes(
      String(value.caller_class),
    ) ||
    typeof value.lane !== 'string' ||
    typeof value.phase !== 'string' ||
    value.phase.length === 0 ||
    (value.summed_file_duration_ms !== null &&
      !finiteNumber(value.summed_file_duration_ms))
  ) {
    return null
  }

  return {
    schema_version: 3,
    ...common,
    cpu_count: value.cpu_count,
    caller_class: value.caller_class as FastWallCallerClass,
    lane: value.lane,
    phase: value.phase,
    summed_file_duration_ms: value.summed_file_duration_ms as number | null,
  }
}

function readUnknownJson(target: string): unknown {
  try {
    return JSON.parse(readFileSync(target, 'utf8')) as unknown
  } catch {
    return null
  }
}

/** Absolute path of the fast-wall series file, `runtime/fast-wall-series.jsonl`. */
export function fastWallSeriesPath(root: string): string {
  return path.join(root, FAST_WALL_SERIES_PATH)
}

/**
 * Reads the fast-wall series JSONL, returning the parseable entries and a
 * count of malformed lines. A missing file reads as an empty series.
 */
export function readFastWallSeries(
  root: string,
  target = fastWallSeriesPath(root),
): FastWallSeriesRead {
  if (!fileExists(target)) {
    return { records: [], malformed_lines: 0 }
  }

  const records: FastWallSeriesEntry[] = []
  let malformedLines = 0

  for (const line of readFileSync(target, 'utf8').split(/\r?\n/u)) {
    if (line.trim().length === 0) {
      continue
    }

    let value: unknown

    try {
      value = JSON.parse(line) as unknown
    } catch {
      malformedLines += 1
      continue
    }

    const parsed = parseSeriesEntry(value)

    if (parsed) {
      records.push(parsed)
    } else {
      malformedLines += 1
    }
  }

  return { records, malformed_lines: malformedLines }
}

/**
 * Whether an entry is a complete fast-lane run the governed average counts.
 * The append guard is the first defense; this check is re-applied on every
 * read, so a row another writer or an earlier build appended cannot move the
 * number a release gate reads. A run's exit code does not affect
 * qualification: a failing suite run still executes every test, so its wall
 * is a measurement of the same lane.
 */
export function qualifiesAsFastLane(
  entry: FastWallSeriesEntry,
  governed: GovernedFastLane = SELF_DEVELOPMENT_FAST_LANE,
): boolean {
  // Schema 1 recorded no lane, and its writer's fast lane still carried the
  // integration files, so it measured a different population.
  return entry.invoker === governed.invoker && entry.lane === governed.lane
}

/** Whether a complete-lane row belongs to the governed advisory population. */
export function qualifiesForFastWall(
  entry: FastWallSeriesEntry,
  config: FastWallConfig,
  governed: GovernedFastLane = SELF_DEVELOPMENT_FAST_LANE,
): boolean {
  return (
    qualifiesAsFastLane(entry, governed) &&
    entry.caller_class === FAST_WALL_QUALIFIED_CALLER &&
    entry.cpu_count !== null &&
    entry.load_average / entry.cpu_count <= config.max_load_average_per_cpu
  )
}

export interface AppendFastWallInput {
  series_root: string
  workspace_fingerprint: string
  duration_record_path: string
  worker_count: number
  load_average: number
  cpu_count: number
  caller_class: FastWallCallerClass
  wrapper_wall_clock_ms: number
  invoker: string
  run_id: string
  phase: string
  exit_code: number
}

/**
 * Append one completed fast-lane run. The main `npm test` lifecycle and its
 * exact lane combination distinguish it from impacted subsets that happen to
 * select at least one file from every fast lane. The summed per-file time
 * counts only the files this run measured: the duration record accumulates
 * files across runs, and each file it kept from an earlier run carries that
 * run's timestamp.
 */
export function appendFastWallRun(
  input: AppendFastWallInput,
): FastWallSeriesEntry | null {
  const duration = parseFileDurationRecord(
    readUnknownJson(input.duration_record_path),
  )

  if (
    !duration ||
    duration.lane !== FAST_LANE ||
    input.invoker !== FAST_LANE_INVOKER
  ) {
    return null
  }

  if (
    !Number.isInteger(input.worker_count) ||
    input.worker_count <= 0 ||
    !finiteNumber(input.load_average) ||
    !Number.isInteger(input.cpu_count) ||
    input.cpu_count <= 0 ||
    !['agent', 'harness_gate', 'prefetch', 'standalone'].includes(
      input.caller_class,
    ) ||
    !finiteNumber(input.wrapper_wall_clock_ms) ||
    input.wrapper_wall_clock_ms < 0 ||
    !Number.isInteger(input.exit_code) ||
    input.exit_code < 0 ||
    input.workspace_fingerprint.trim().length === 0 ||
    input.run_id.trim().length === 0 ||
    input.phase.trim().length === 0
  ) {
    throw new PanError('Invalid fast-wall runner measurement.', {
      code: 'INVALID_FAST_WALL_MEASUREMENT',
    })
  }

  const measuredFiles = duration.files.filter(
    (entry) =>
      (entry.recorded_at ?? duration.recorded_at) === duration.recorded_at,
  )
  const entry: FastWallSeriesEntry = {
    schema_version: 3,
    recorded_at: new Date().toISOString(),
    wall_clock_ms: duration.wall_clock_ms,
    wrapper_wall_clock_ms: input.wrapper_wall_clock_ms,
    wrapper_overhead_ms: Math.max(
      0,
      input.wrapper_wall_clock_ms - duration.wall_clock_ms,
    ),
    test_count: duration.test_count,
    worker_count: input.worker_count,
    load_average: input.load_average,
    cpu_count: input.cpu_count,
    caller_class: input.caller_class,
    workspace_fingerprint: input.workspace_fingerprint,
    invoker: input.invoker,
    run_id: input.run_id,
    exit_code: input.exit_code,
    lane: duration.lane,
    phase: input.phase,
    summed_file_duration_ms:
      measuredFiles.length === 0
        ? null
        : measuredFiles.reduce((total, file) => total + file.duration_ms, 0),
  }

  appendSeriesEntry(input.series_root, entry)

  return entry
}

function appendSeriesEntry(root: string, entry: FastWallSeriesEntry): void {
  const target = fastWallSeriesPath(root)

  mkdirSync(path.dirname(target), { recursive: true })
  appendFileSync(target, `${JSON.stringify(entry)}\n`, {
    encoding: 'utf8',
    flag: 'a',
  })
}

export interface TargetFastWallInput {
  root: string
  profile: string
  status: 'passed' | 'failed' | 'not_configured'
  wall_clock_ms: number
  load_average: number
  cpu_count: number
  workspace_fingerprint: string
  run_id: string
  phase: string
}

/**
 * Append one harness execution of a target installation's `fast` profile.
 * The target owns its test runner, so the profile's own wall is the only
 * measurement available; test counts and per-file sums stay unknown.
 */
export function appendTargetFastWallRun(
  input: TargetFastWallInput,
): FastWallSeriesEntry | null {
  if (
    input.profile !== TARGET_FAST_PROFILE ||
    input.status === 'not_configured' ||
    !isTargetInstallation(input.root)
  ) {
    return null
  }

  const entry: FastWallSeriesEntry = {
    schema_version: 3,
    recorded_at: new Date().toISOString(),
    wall_clock_ms: input.wall_clock_ms,
    wrapper_wall_clock_ms: input.wall_clock_ms,
    wrapper_overhead_ms: 0,
    test_count: 0,
    worker_count: 0,
    load_average: input.load_average,
    cpu_count: input.cpu_count,
    caller_class: FAST_WALL_QUALIFIED_CALLER,
    workspace_fingerprint: input.workspace_fingerprint,
    invoker: TARGET_FAST_INVOKER,
    run_id: input.run_id,
    exit_code: input.status === 'passed' ? 0 : 1,
    lane: TARGET_FAST_LANE,
    phase: input.phase,
    summed_file_duration_ms: null,
  }

  appendSeriesEntry(input.root, entry)

  return entry
}

export interface FastWallCalibration {
  ceiling_ms: number
  measured_wall_ms: number
  calibrated_at: string
  anchor_date: string
}

/**
 * Set a target installation's empty ceiling from one measured `fast` wall.
 *
 * A target does not inherit Pancreator's own ceiling, because that number
 * describes Pancreator's suite on Pancreator's hardware. The first passing
 * harness baseline of a workflow run is the benchmark instead: the ceiling
 * becomes that wall times the cushion, rounded up to a whole second, and the
 * weekly allowance counts from that day. A calibrated ceiling is never
 * replaced here; an operator edits it directly.
 */
export function calibrateFastWallCeiling(
  root: string,
  measuredWallMs: number,
  at = new Date(),
): FastWallCalibration | null {
  if (!isTargetInstallation(root) || !(measuredWallMs > 0)) {
    return null
  }

  const configured = loadProjectConfig(root).fast_wall

  if (!configured || configured.ceiling_ms !== null) {
    return null
  }

  const configName = harnessConfigName(root)

  if (!configName) {
    return null
  }

  const configPath = path.join(root, configName)
  const raw = readJson(configPath)

  if (!isRecord(raw) || !isRecord(raw.fast_wall)) {
    return null
  }

  const calibration: FastWallCalibration = {
    ceiling_ms:
      Math.ceil((measuredWallMs * FAST_WALL_CALIBRATION_CUSHION) / 1000) * 1000,
    measured_wall_ms: measuredWallMs,
    calibrated_at: at.toISOString(),
    anchor_date: at.toISOString().slice(0, 10),
  }

  writeJsonAtomic(configPath, {
    ...raw,
    fast_wall: {
      ...raw.fast_wall,
      ceiling_ms: calibration.ceiling_ms,
      calibrated_at: calibration.calibrated_at,
      anchor_date: calibration.anchor_date,
    },
  })

  return calibration
}

function utcDate(value: string): number {
  const parsed = Date.parse(`${value}T00:00:00.000Z`)

  if (!Number.isFinite(parsed)) {
    throw new PanError(`Invalid fast-wall anchor date: ${value}`, {
      code: 'INVALID_PROJECT_CONFIG',
    })
  }

  return parsed
}

/** Ceiling on a date, with no decrease before the configured anchor. */
export function permittedFastWallCeiling(
  config: FastWallConfig & { ceiling_ms: number },
  at: Date,
): number {
  const elapsedWeeks = Math.max(
    0,
    Math.floor((at.getTime() - utcDate(config.anchor_date)) / WEEK_MS),
  )

  return config.ceiling_ms + elapsedWeeks * config.weekly_allowance_ms
}

function insideWindow(
  records: FastWallSeriesEntry[],
  at: Date,
): FastWallSeriesEntry[] {
  const start = at.getTime() - DAY_MS

  return records.filter((entry) => {
    const timestamp = Date.parse(entry.recorded_at)

    return timestamp >= start && timestamp <= at.getTime()
  })
}

function mean(values: number[]): number | null {
  return values.length === 0
    ? null
    : values.reduce((total, value) => total + value, 0) / values.length
}

/** Mean wall-clock time of the entries recorded in the 24 hours ending at `at`, or null when none fall inside. */
export function rollingFastWallAverage(
  records: FastWallSeriesEntry[],
  at: Date,
): number | null {
  return mean(insideWindow(records, at).map((entry) => entry.wall_clock_ms))
}

/**
 * The wall one average test adds to this run under the runner's concurrency:
 * the summed per-file test time divided by the worker count and the test
 * count. The wall of a balanced run is its fixed floor plus that summed time
 * spread over the workers, so this ratio is the slope of wall against test
 * count for the run itself, measured from its own durations rather than
 * fitted across runs whose test counts barely differ.
 */
export function marginalFastWallCost(
  entry: Pick<
    FastWallSeriesEntry,
    'summed_file_duration_ms' | 'worker_count' | 'test_count'
  >,
): number | null {
  if (
    entry.summed_file_duration_ms === null ||
    entry.worker_count === 0 ||
    entry.test_count === 0
  ) {
    return null
  }

  return entry.summed_file_duration_ms / (entry.worker_count * entry.test_count)
}

/** Mean per-run marginal cost over the entries that carry a sample. */
export function rollingMarginalFastWallCost(
  records: FastWallSeriesEntry[],
  at: Date,
): { value: number | null; samples: number } {
  const samples = insideWindow(records, at)
    .map((entry) => marginalFastWallCost(entry))
    .filter((value): value is number => value !== null)

  return { value: mean(samples), samples: samples.length }
}

function fastWallConfig(root: string): FastWallConfig {
  const config = loadProjectConfig(root).fast_wall

  if (!config) {
    throw new PanError(
      'config.json.fast_wall is required for self-development wall governance.',
      { code: 'FAST_WALL_NOT_CONFIGURED' },
    )
  }

  return config
}

/**
 * The governed report. Every number describes the same population: the
 * qualified complete fast-lane runs recorded inside the trailing 24 hours.
 */
export function buildFastWallReport(
  root: string,
  at = new Date(),
): FastWallReport {
  const windowStart = at.getTime() - DAY_MS
  const target = isTargetInstallation(root)
  const installation = target ? 'target' : 'self_development'
  const inert = (
    status: 'not_applicable' | 'not_calibrated',
    config?: FastWallConfig,
  ): FastWallReport => ({
    status,
    installation,
    series_path: FAST_WALL_SERIES_PATH,
    recorded_runs: 0,
    unqualified_runs: 0,
    malformed_lines: 0,
    window_started_at: new Date(windowStart).toISOString(),
    evaluated_at: at.toISOString(),
    rolling_average_ms: null,
    permitted_ceiling_ms: null,
    max_load_average_per_cpu: config?.max_load_average_per_cpu ?? null,
    minimum_qualified_samples: config?.minimum_qualified_samples ?? null,
    marginal_wall_ms_per_test: null,
    marginal_samples: 0,
  })

  // A target without the block opted out. Self-development requires it.
  const configured = target
    ? loadProjectConfig(root).fast_wall
    : isSelfDevelopmentInstallation(root)
      ? fastWallConfig(root)
      : undefined

  if (!configured) {
    return inert('not_applicable')
  }

  if (configured.ceiling_ms === null) {
    return inert('not_calibrated', configured)
  }

  const config = { ...configured, ceiling_ms: configured.ceiling_ms }
  const governed = governedFastLane(root)
  const series = readFastWallSeries(root)

  const recent = insideWindow(series.records, at)
  const qualified = recent.filter((entry) =>
    qualifiesForFastWall(entry, config, governed),
  )

  const average = rollingFastWallAverage(qualified, at)
  const permitted = permittedFastWallCeiling(config, at)
  const marginal = rollingMarginalFastWallCost(qualified, at)

  return {
    status:
      qualified.length < config.minimum_qualified_samples
        ? 'insufficient_samples'
        : average !== null && average > permitted
          ? 'over_ceiling'
          : 'passed',
    installation,
    series_path: FAST_WALL_SERIES_PATH,
    recorded_runs: qualified.length,
    unqualified_runs: recent.length - qualified.length,
    malformed_lines: series.malformed_lines,
    window_started_at: new Date(windowStart).toISOString(),
    evaluated_at: at.toISOString(),
    rolling_average_ms: average,
    permitted_ceiling_ms: permitted,
    max_load_average_per_cpu: config.max_load_average_per_cpu,
    minimum_qualified_samples: config.minimum_qualified_samples,
    marginal_wall_ms_per_test: marginal.value,
    marginal_samples: marginal.samples,
  }
}

function seconds(value: number): string {
  return `${(value / 1000).toFixed(1)}s`
}

/**
 * One-line operator summary of a fast-wall report: the rolling average,
 * permitted ceiling, marginal per-test cost, and a PASS, advisory, or
 * insufficient-samples verdict with the tuning action for this installation.
 */
export function formatFastWallReport(report: FastWallReport): string {
  if (report.status === 'not_applicable') {
    return 'Fast wall: not applicable; this installation configures no fast_wall block; PASS.'
  }

  if (report.status === 'not_calibrated') {
    return (
      'Fast wall: no ceiling yet. The first passing fast baseline of a ' +
      `workflow run sets it at ${FAST_WALL_CALIBRATION_CUSHION}x its measured wall; ADVISORY.`
    )
  }

  const tuning =
    report.installation === 'target'
      ? 'review the fast profile cost and fast_wall.ceiling_ms in the harness config.json.'
      : 'run /pan-tune-harness to review the suite and ceiling.'

  const average =
    report.rolling_average_ms === null
      ? 'no qualifying runs'
      : `${seconds(report.rolling_average_ms)} rolling 24h average across ` +
        `${report.recorded_runs} runs`
  const ignored =
    report.unqualified_runs > 0
      ? ` (${report.unqualified_runs} unqualified rows ignored)`
      : ''

  const permitted = seconds(report.permitted_ceiling_ms ?? 0)
  const marginal =
    report.marginal_wall_ms_per_test === null
      ? 'unavailable'
      : `${report.marginal_wall_ms_per_test.toFixed(3)}ms/test across ` +
        `${report.marginal_samples} runs`

  const verdict =
    report.status === 'insufficient_samples'
      ? `INSUFFICIENT SAMPLES (${report.recorded_runs}/${report.minimum_qualified_samples}); ADVISORY.`
      : report.status === 'passed'
        ? 'PASS.'
        : `OVER SOFT CEILING; advisory only. Operator action: ${tuning}`

  return (
    `Fast wall: ${average}${ignored}; permitted ${permitted}; ` +
    `marginal ${marginal}; ${verdict}`
  )
}

function point(entry: FastWallSeriesEntry): FastWallStagePoint {
  return {
    recorded_at: entry.recorded_at,
    wall_clock_ms: entry.wall_clock_ms,
    test_count: entry.test_count,
    worker_count: entry.worker_count,
    phase: entry.phase,
    marginal_wall_ms_per_test: marginalFastWallCost(entry),
  }
}

function latest(
  records: FastWallSeriesEntry[],
): FastWallSeriesEntry | undefined {
  return [...records]
    .sort((left, right) => left.recorded_at.localeCompare(right.recorded_at))
    .at(-1)
}

/**
 * The fast-lane measurements that bracket a run's implementation stage, each
 * selected by the phase that produced it rather than by position.
 *
 * The before point is the run's `fast` baseline. A run adopts a baseline
 * another run captured at the same workspace fingerprint, and a cohort shares
 * one across its chunk runs, so the point is the baseline-phase record at the
 * fingerprint the run's baseline pointer names, whichever run recorded it.
 * The after point is the latest record this run produced in any later phase:
 * an implement-stage gate, or the agent's own recorded pass when that pass
 * satisfied the gate from the cache. A legacy record names no phase, so it
 * can bracket nothing.
 */
export function buildFastWallStageSummary(
  root: string,
  state: Pick<RunState, 'run_id' | 'repository_check_baselines'>,
): FastWallStageSummary | null {
  const governed = governedFastLane(root)
  const records = readFastWallSeries(root).records.filter((entry) =>
    qualifiesAsFastLane(entry, governed),
  )
  const baselineFingerprint =
    state.repository_check_baselines?.fast?.workspace_fingerprint ?? null
  const before = baselineFingerprint
    ? latest(
        records.filter(
          (entry) =>
            entry.phase === FAST_WALL_BASELINE_PHASE &&
            entry.workspace_fingerprint === baselineFingerprint,
        ),
      )
    : undefined

  const after = latest(
    records.filter(
      (entry) =>
        entry.run_id === state.run_id &&
        entry.phase !== FAST_WALL_BASELINE_PHASE &&
        entry.phase !== FAST_WALL_LEGACY_PHASE,
    ),
  )

  if (!before && !after) {
    return null
  }

  return {
    series_path: FAST_WALL_SERIES_PATH,
    before: before ? point(before) : null,
    after: after ? point(after) : null,
  }
}
