import {
  buildFastWallReport,
  formatFastWallReport,
  FAST_WALL_CRITERION_ID,
} from '../fast-wall-series.js'
import { workerInvocationSuiteCost } from '../worker-profile.js'
import type {
  RunState,
  StageDefinition,
  Invocation,
  RunAdvisory,
} from '../types.js'
import type { evaluateDeterministicCriteria } from '../validation.js'
import { persistRun } from './core.js'
import { emitSuiteCostInboxItem } from './submit-helpers.js'

export function recordSuiteCosts(
  root: string,
  state: RunState,
  stage: StageDefinition,
  invocation: Invocation,
  results: ReturnType<typeof evaluateDeterministicCriteria>['results'],
  advise: (kind: RunAdvisory['kind'], messages: string[]) => void,
) {
  // The ceiling is soft, so `pan tests wall` passes over it and the
  // criterion result cannot carry the breach. The report itself does.
  const suiteCostResult = results.find(
    (result) => result.id === FAST_WALL_CRITERION_ID && result.skipped !== true,
  )
  const suiteCostReport = suiteCostResult ? buildFastWallReport(root) : null

  if (suiteCostResult && suiteCostReport?.status === 'over_ceiling') {
    const message = formatFastWallReport(suiteCostReport)
    const intakePath = emitSuiteCostInboxItem(
      root,
      state,
      message,
      suiteCostResult.evidence_path,
    )

    advise('suite_cost', [`${message} Intake: ${intakePath}.`])
    persistRun(root, state, 'suite_cost_advisory', {
      stage: stage.slug,
      invocation_id: invocation.invocation_id,
      criterion: FAST_WALL_CRITERION_ID,
      intake_path: intakePath,
      evidence_path: suiteCostResult.evidence_path ?? null,
    })
  }

  // A source stage's worker iterates on the impacted profile. A gate
  // profile it runs itself, or a file it reads through the shell, spends
  // turns and context the exit gate and the file tools already cover, so
  // each submission records that count where the run audit reads it.
  const workerCost =
    stage.workspace_policy === 'source_allowed'
      ? workerInvocationSuiteCost(
          root,
          state.run_id,
          invocation.invocation_id,
          Date.parse(
            state.current_invocation?.prepared_at ?? invocation.created_at,
          ),
        )
      : null

  if (workerCost) {
    advise('suite_cost', [workerCost.message])
    persistRun(root, state, 'suite_cost_advisory', {
      scope: 'worker_invocation',
      stage: stage.slug,
      invocation_id: invocation.invocation_id,
      worker_gate_profiles: workerCost.worker_gate_profiles,
      shell_browsing_calls: workerCost.shell_browsing_calls,
      transcript_found: workerCost.transcript_found,
    })
  }
}
