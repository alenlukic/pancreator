/**
 * The first handoff step: whether the bridge can drive the Agents window.
 */

import {
  abortedResult,
  step,
  type BridgePreflight,
  type DriverOptions,
  type DriverProgress,
  type HandoffResult,
} from './bridge.js'

/**
 * Check the Accessibility permission, the Cursor process, and the Agents
 * window. Records the step and the frontmost pid on `progress`. Returns the
 * `aborted` result when the handoff cannot start, or null when it can.
 */
export async function checkBridgePreflight(
  options: DriverOptions,
  progress: DriverProgress,
): Promise<HandoffResult | null> {
  const { bridge } = options
  const { steps } = progress

  function abort(code: string, message: string): HandoffResult {
    return abortedResult(options, progress, code, message)
  }

  const s = Date.now()
  let preflight: BridgePreflight

  try {
    preflight = await bridge.preflight()
  } catch (err) {
    const e = err as { code?: string; message?: string }
    steps.push(step('preflight', s, false, e.message, e.code))
    return abort(
      e.code ?? 'HANDOFF_HELPER_PROTOCOL',
      e.message ?? 'Preflight failed',
    )
  }
  steps.push(step('preflight', s, true))
  progress.frontmostBefore = preflight.frontmost_pid

  if (!preflight.accessibility_trusted) {
    steps.push(
      step(
        'accessibility_check',
        s,
        false,
        'Accessibility not trusted',
        'HANDOFF_ACCESSIBILITY_DENIED',
      ),
    )
    return abort(
      'HANDOFF_ACCESSIBILITY_DENIED',
      'The process lacks the Accessibility permission.',
    )
  }

  if (preflight.cursor_pid === null) {
    steps.push(
      step(
        'cursor_check',
        s,
        false,
        'No Cursor process',
        'HANDOFF_CURSOR_NOT_RUNNING',
      ),
    )
    return abort('HANDOFF_CURSOR_NOT_RUNNING', 'No Cursor process found.')
  }

  if (!preflight.agents_window_present) {
    steps.push(
      step(
        'agents_window_check',
        s,
        false,
        'No Agents window',
        'HANDOFF_AGENTS_WINDOW_MISSING',
      ),
    )
    return abort(
      'HANDOFF_AGENTS_WINDOW_MISSING',
      'No window titled Cursor Agents.',
    )
  }

  return null
}
