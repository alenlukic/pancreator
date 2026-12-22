/** Completes the short output a lean worker writes into a full stage output. */

import { errorMessage, PanError } from '../errors.js'
import {
  fileExists,
  isRecord,
  readJson,
  resolveInside,
  writeJsonAtomic,
} from '../io.js'
import { panCommand } from '../project-config.js'
import type { Invocation, RunState, StageOutput } from '../types.js'
import { isHarnessShellCriterion } from '../validation/stage-output.js'
import { readInvocation } from './core.js'

const VERDICTS = ['pass', 'pass_with_warnings', 'fail_remedial', 'fail_severe']

/**
 * The verdict a lean review reports, or null when it names none the harness
 * knows. A blocker finding fails the review whatever the verdict says.
 */
function reviewVerdict(value: Record<string, unknown>): string | null {
  const verify = isRecord(value.data) ? value.data.verify : undefined

  if (!isRecord(verify) || typeof verify.verdict !== 'string') {
    return null
  }

  const verdict = verify.verdict.trim().toLowerCase()
  const blocked =
    Array.isArray(verify.findings) &&
    verify.findings.some(
      (finding) => isRecord(finding) && finding.severity === 'blocker',
    )

  if (!VERDICTS.includes(verdict)) {
    return null
  }

  return blocked && verdict.startsWith('pass') ? 'fail_remedial' : verdict
}

/**
 * Let the verdict decide a review, so a second result cannot contradict it. A
 * review with no usable verdict decides nothing and is returned as null.
 */
function settleReview(
  value: Record<string, unknown>,
): Record<string, unknown> | null {
  const verdict = reviewVerdict(value)

  if (!verdict || !isRecord(value.data) || !isRecord(value.data.verify)) {
    return null
  }

  return {
    ...value,
    data: { ...value.data, verify: { ...value.data.verify, verdict } },
    result: verdict.startsWith('fail') ? 'failure' : 'success',
  }
}

/**
 * Fill in the fields the harness already knows, so the worker writes only what
 * it alone knows: the summary, the data, the result, and the risks. A worker
 * value never overrides a field the harness owns.
 */
export function completeLeanOutput(
  invocation: Invocation,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const { result = 'success', ...rest } = value

  return {
    artifacts: [],
    risks: [],
    unknowns: [],
    ...rest,
    schema_version: 1,
    invocation_id: invocation.invocation_id,
    criteria: invocation.rubric.map(
      (criterion): StageOutput['criteria'][number] => ({
        id: criterion.id,
        result: isHarnessShellCriterion(invocation, criterion.id)
          ? 'pending_harness'
          : 'unevaluated',
        evidence: [],
        explanation: '',
      }),
    ),
    result,
  }
}

/**
 * Complete the active lean invocation's output file in place, when `state`
 * holds one and `submittedPath` names it. Refuses, without spending an
 * attempt, when the worker left no readable output.
 */
export function completeLeanOutputFile(
  root: string,
  state: RunState,
  submittedPath: string,
): void {
  const active = state.current_invocation

  if (
    state.pending_action.type !== 'invoke_agent' ||
    active?.output_path !== submittedPath
  ) {
    return
  }

  const invocation = readInvocation(root, active.json_path)

  if (!invocation.inputs.lean_card) {
    return
  }

  const relaunch = `${panCommand(root)} start --run ${state.run_id}`
  const { path: relative } = invocation.output
  const absolute = resolveInside(root, relative)
  const refuse = (problem: string): never => {
    throw new PanError(
      `${relative} ${problem}. Launch the worker again with ${relaunch}.`,
      { code: 'STAGE_OUTPUT_UNWRITTEN' },
    )
  }

  if (!fileExists(absolute)) {
    refuse('does not exist, so the worker stopped before it reported')
  }

  let value: unknown

  try {
    value = readJson(absolute)
  } catch (error) {
    refuse(`is not valid JSON (${errorMessage(error)})`)
  }

  if (!isRecord(value)) {
    return refuse('does not hold a JSON object')
  }

  const settled =
    invocation.stage.slug === 'verify' && value.result !== 'blocked'
      ? settleReview(value)
      : value

  if (!settled) {
    return refuse(`states no verdict; expected one of ${VERDICTS.join(', ')}`)
  }

  writeJsonAtomic(absolute, completeLeanOutput(invocation, settled))
}

/**
 * The gate advisories a submission reports. A lean launch records no custody,
 * so the note about its absence is dropped and every other one stays.
 */
export function gateAdvisories(
  invocation: Invocation,
  advisories: string[],
): string[] {
  return invocation.workflow.lean
    ? advisories.filter((message) => !message.startsWith('Custody fallback:'))
    : advisories
}
