/**
 * Structured progress events for every `pan debloat` subcommand.
 *
 * Lines go to stderr so `--json` stdout stays a single result object. Dry-run
 * uses the same steps and marks the line `dry-run` instead of skipping them.
 */

export type DebloatCommand =
  | 'scan'
  | 'adjudicate'
  | 'select'
  | 'impact'
  | 'verify'
  | 'apply'

export interface DebloatProgressEvent {
  command: DebloatCommand
  step: number
  step_count: number
  dry_run: boolean
  phase: string
  detail?: string
}

export type DebloatProgressHandler = (event: DebloatProgressEvent) => void

/** Counted stage reporter. `tick` reprints the current step without advancing it. */
export interface DebloatProgressReport {
  (phase: string, detail?: string): void
  tick(phase: string, detail?: string): void
}

export const DEBLOAT_SCAN_STEPS = 11
export const DEBLOAT_ADJUDICATE_STEPS = 3
export const DEBLOAT_SELECT_STEPS = 3
export const DEBLOAT_IMPACT_STEPS = 4
export const DEBLOAT_VERIFY_STEPS = 5
export const DEBLOAT_APPLY_STEPS = 4

/** One human-readable stderr line for a progress event. */
export function formatDebloatProgress(event: DebloatProgressEvent): string {
  const mode = event.dry_run ? ' dry-run' : ''
  const detail =
    event.detail === undefined || event.detail.length === 0
      ? ''
      : ` ${event.detail}`

  return (
    `[debloat ${event.command}${mode}] ${event.step}/${event.step_count} ` +
    `${event.phase}${detail}\n`
  )
}

/** Default CLI sink: write the formatted line to stderr. */
export function writeDebloatProgress(event: DebloatProgressEvent): void {
  process.stderr.write(formatDebloatProgress(event))
}

/**
 * Counted reporter for one command. Each call advances `step` by one, so the
 * caller MUST emit exactly `stepCount` counted calls. `tick` reuses the
 * current step so a long loop can print every item.
 */
export function createDebloatProgress(
  command: DebloatCommand,
  stepCount: number,
  dryRun: boolean,
  onProgress?: DebloatProgressHandler,
): DebloatProgressReport {
  let step = 0

  const emit = (phase: string, detail?: string): void => {
    onProgress?.({
      command,
      step,
      step_count: stepCount,
      dry_run: dryRun,
      phase,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  const report = ((phase: string, detail?: string) => {
    step += 1
    emit(phase, detail)
  }) as DebloatProgressReport

  report.tick = (phase, detail) => {
    if (step === 0) {
      return
    }

    emit(phase, detail)
  }

  return report
}
