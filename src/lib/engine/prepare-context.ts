import { assertCohortRunUnblocked } from '../cohorts/chunks.js'
import { invariant } from '../errors.js'
import {
  assertSupervisorCardAttested,
  renderSupervisorCard,
} from '../governance/supervisor-card.js'
import type { RunState } from '../types.js'
import {
  loadRunWorkflow,
  loadRunPipelineConfig,
  persistRun,
  recordRunAdvisories,
  runPipelineConfigAdvisories,
} from './core.js'

export function prepareRunContext(root: string, state: RunState) {
  invariant(state.status === 'running', `Run is not running: ${state.status}`, {
    code: 'RUN_NOT_RUNNING',
  })

  // A cohort-bound run is blocked here, not only at `pan cohort start`, so
  // advancing the run directly cannot bypass the ordering blocker.
  assertCohortRunUnblocked(root, state)

  // Refresh the supervisor card first: a changed policy set re-binds the
  // supervisor before any stage work, and an unattested card stops here.
  const supervisorCard = renderSupervisorCard(
    root,
    state,
    loadRunWorkflow(root, state),
  )

  if (supervisorCard.changed) {
    persistRun(root, state, 'supervisor_card_rendered', {
      path: supervisorCard.state.path,
      sha256: supervisorCard.state.sha256,
      first: supervisorCard.first,
      policies: supervisorCard.policies.map((policy) => policy.id),
    })
  }

  // A run created before the card existed gains it on this prepare and is
  // bound from the next lifecycle action on.
  if (!supervisorCard.first) {
    assertSupervisorCardAttested(root, state, 'prepare')
  }

  // Load once, so the advisories and the persona mapping read one snapshot.
  const pipelineConfig = loadRunPipelineConfig(root, state)
  const advisories = runPipelineConfigAdvisories(root, state, pipelineConfig)

  if (advisories.length > 0) {
    recordRunAdvisories(
      state,
      {
        kind: 'pipeline_config',
        source: 'prepare',
        ...(state.current_stage ? { stage: state.current_stage } : {}),
      },
      advisories,
    )
    persistRun(root, state, 'pipeline_config_advisory', {
      stage: state.current_stage,
      advisories,
    })
  }

  return { pipelineConfig, advisories }
}
