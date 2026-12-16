/**
 * Invocation preparation: the card, the supervisor procedure, and the delivery
 * packet a stage worker receives.
 */

import {
  currentIntegrationEvidence,
  evidenceLines,
} from '../integration-evidence.js'
import { sameWorkspaceRepository } from '../repository-checks/paths.js'
import { proceduralExceptionContext } from '../procedural-exceptions.js'
import { initialPolicyReminder } from '../policy-delivery.js'
import { recordClauseReceipt } from '../policy-clause.js'
import { writeTextAtomic, resolveInside } from '../io.js'
import { prepareVerificationExecution } from './verification-execution.js'
import { scaffoldStageOutput } from '../requirements/scaffold.js'
import {
  prepareVerificationEvidence,
  verificationEvidencePacketPath,
} from '../verification-evidence.js'

import { assertCohortRunUnblocked } from '../cohorts/chunks.js'
import {
  buildInvocationInputs,
  operatorStageRepairContext,
  remediationReturn,
  scopedReturnForStage,
  summarizePriorFailure,
} from '../context.js'
import { resolveBriefVocabulary } from '../briefs/scaffold.js'
import { invariant } from '../errors.js'
import { withOperationMutex } from '../io.js'
import { stageWriteRoots } from '../executors/scope-custody.js'
import {
  assertSupervisorCardAttested,
  renderSupervisorCard,
} from '../governance/supervisor-card.js'
import { makeStageArtifactId } from '../naming.js'
import { evidenceWorkerAttemptPaths, resolveRunLayout } from '../run-layout.js'
import { buildSuiteProfileSummary } from '../suite-profile.js'
import { buildFastWallStageSummary } from '../fast-wall-series.js'
import {
  OPERATOR_ARTIFACT_PROFILE_HEADINGS,
  operatorArtifactProfileForStage,
} from '../operator-artifact-profiles.js'
import {
  operatorArtifactsRequested,
  requestStageOperatorArtifacts,
} from '../operator-artifacts.js'
import {
  harnessPathPrefix,
  isSelfDevelopmentInstallation,
  isTargetInstallation,
  panCommand,
} from '../project-config.js'
import { registerPreparedInvocation } from '../hypervisor.js'
import { resolvePolicies } from '../policies.js'
import { resolveRequirements } from '../requirements/resolve.js'
import { resolvePersonaMapping } from '../pipeline-config.js'
import {
  cursorAgentTarget,
  policyDeliveryPlan,
  workerCardHost,
} from '../projection.js'
import {
  operationMutexPath,
  loadState,
  nextStageSequence,
  now,
} from '../state.js'
import type { Invocation, PersonaExecutorKind } from '../types.js'
import { delegationPath } from '../validation.js'
import { loadStagePrompt, stageBySlug } from '../workflow.js'
import { snapshotEntryPath } from '../git.js'
import { selectChanges } from '../goals/change-scope.js'
import { PROTECTED_PATH_RULE } from '../workspace/protected-paths.js'

import {
  ensureMutatingWorkflowInitialized,
  loadRunPipelineConfig,
  loadRunWorkflow,
  persistRun,
  readInvocation,
  readInvocationRecord,
  recordRunAdvisories,
  runPipelineConfigAdvisories,
  workspaceDirectory,
  workspaceSnapshotForRun,
} from './core.js'
import { writeFunctionIndex } from '../function-index.js'
import { stageFieldContract } from '../validation/stage-field-contract.js'
import {
  ensureWorkflowRepositoryCheckBaselines,
  ensureWorkspaceProvisioned,
  repositoryCheckBaselineGaps,
} from './baselines.js'
import { pauseForLimit } from './limits.js'
import { executeHarnessPreflightStage } from './preflight.js'
import { runStageEntryGate } from './entry-gate.js'
import {
  recordDefaultModelEvidence,
  runUsesModelEvidenceContract,
} from './model-evidence.js'
import {
  harnessBaseline,
  pauseForVerificationRecommendation,
  pendingVerificationRecommendation,
  type PrepareInvocationOptions,
  type PrepareInvocationResult,
  refreshReturningVerifyProfiles,
  resolveStageForAttempt,
  scheduleEvidenceWorkers,
} from './prepare-helpers.js'
import { finishDelegation } from './prepare-delegation.js'
import {
  routeMaterialChange,
  resolveReusablePriorEvidenceWorkers,
} from './dispatch-reuse.js'
import {
  buildInvocationDelegation,
  installationModeOf,
  writeInvocationArtifacts,
} from './prepare-artifacts.js'

/** Agent-registry bookkeeping a lifecycle call owes once its state is durable. */
interface PreparedInvocationRegistration {
  run_id: string
  invocation_id: string
  persona: string
  executor: PersonaExecutorKind
  model: string | null
}

/**
 * Prepares the next worker invocation of a running run under its operation
 * mutex: refreshes the supervisor card and requires its attestation, records
 * pipeline-config advisories, spends a stage attempt, runs the workspace,
 * baseline, and entry-gate preflights, then writes the invocation card and
 * artifacts and persists `invocation_prepared`. Returns the already-prepared
 * invocation when one is pending. Returns a null invocation when a limit,
 * verification recommendation, baseline gap, or entry gate paused or rerouted
 * the run.
 *
 * The agent registry entry is written after the mutex is released. Throws
 * `RUN_NOT_RUNNING`, `INVALID_RUN_ACTION`, or `COHORT_PREDECESSOR_UNSATISFIED`,
 * among others.
 */
export function prepareInvocation(
  root: string,
  runId: string,
  options: PrepareInvocationOptions = {},
): PrepareInvocationResult {
  // The agent registry is bookkeeping, not run state, and the hypervisor
  // reconcile already tolerates a registry one event behind. Collect the write
  // here and perform it once the mutex is released, so the command returns as
  // soon as the run state is durable.
  const deferred: { registration: PreparedInvocationRegistration | null } = {
    registration: null,
  }
  const result = withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)

    invariant(
      state.status === 'running',
      `Run is not running: ${state.status}`,
      {
        code: 'RUN_NOT_RUNNING',
      },
    )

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

    if (options.operatorArtifacts) {
      const stageSlug = state.current_stage

      invariant(
        stageSlug,
        'Run has no current stage to request artifacts for.',
        {
          code: 'INVALID_RUN_ACTION',
        },
      )

      if (requestStageOperatorArtifacts(state, stageSlug)) {
        persistRun(root, state, 'operator_artifacts_requested', {
          scope: 'stage',
          stage: stageSlug,
        })
      }
    }

    if (
      state.pending_action.type === 'invoke_agent' &&
      state.current_invocation
    ) {
      const prepared = readInvocation(root, state.current_invocation.json_path)

      if (prepared.stage.persona === 'verifier') {
        prepareVerificationEvidence(root, state, prepared)
        if (prepareVerificationExecution(root, state, prepared)) {
          scaffoldStageOutput(root, prepared, prepared.output.path)
        }
      }

      return { state, invocation: prepared, advisories }
    }

    invariant(
      state.pending_action.type === 'prepare_invocation',
      'Run is not ready to prepare an invocation.',
      {
        code: 'INVALID_RUN_ACTION',
        details: { pending: state.pending_action },
      },
    )

    const workflow = loadRunWorkflow(root, state)
    let stage = resolveStageForAttempt(
      root,
      state,
      stageBySlug(workflow, state.current_stage),
    )

    if (routeMaterialChange(root, state, stage)) {
      stage = resolveStageForAttempt(
        root,
        state,
        stageBySlug(workflow, state.current_stage),
      )
    }

    if (stage.executor === 'harness' && stage.slug === 'preflight') {
      const preflight = executeHarnessPreflightStage(
        root,
        state,
        workflow,
        stage,
        { onProgress: options.onProgress },
      )

      if (!preflight.ready) {
        return { state, invocation: null, advisories }
      }

      stage = resolveStageForAttempt(
        root,
        state,
        stageBySlug(workflow, state.current_stage),
      )
    }

    const mapping = resolvePersonaMapping(pipelineConfig, stage.persona)
    const model = mapping.model_spec
    const externalExecutor =
      mapping.executor !== 'cursor' ? mapping.executor : undefined

    // An invocation that was prepared but never submitted did no work, so it
    // must not spend an attempt. This happens whenever a card is superseded —
    // most often after an operator pause — and previously the discarded card
    // permanently consumed one of the stage's retries.
    const recordedAttempt = state.attempts[stage.slug] ?? 0
    const lastAttemptSubmitted =
      recordedAttempt === 0 ||
      state.stage_history.some(
        (item) => item.stage === stage.slug && item.attempt === recordedAttempt,
      )
    const attempt = lastAttemptSubmitted ? recordedAttempt + 1 : recordedAttempt

    // An operator refinement round is not a failed attempt. It raises the
    // ceiling instead of consuming budget reserved for failures, so directing a
    // plan through several revisions cannot exhaust the retry allowance the
    // stage still needs if it later fails on its own.
    const grantedRevisions = state.operator_revisions?.[stage.slug] ?? 0
    const attemptCeiling = state.limits.max_stage_attempts + grantedRevisions

    if (attempt > attemptCeiling) {
      const reason =
        `Stage '${stage.slug}' exceeded ${attemptCeiling} attempts ` +
        `(${state.limits.max_stage_attempts} configured` +
        (grantedRevisions > 0
          ? ` plus ${grantedRevisions} operator revision${grantedRevisions === 1 ? '' : 's'}`
          : '') +
        ').'

      const candidateFailed = pauseForLimit(root, state, reason)

      persistRun(
        root,
        state,
        candidateFailed ? 'candidate_failed' : 'run_paused',
        { reason },
      )

      return { state, invocation: null, advisories }
    }

    state.attempts[stage.slug] = attempt

    const recommendation = pendingVerificationRecommendation(root, state)

    if (recommendation) {
      pauseForVerificationRecommendation(root, state, recommendation)
      persistRun(root, state, 'run_paused', { reason: state.pause_reason })

      return { state, invocation: null, advisories }
    }

    ensureMutatingWorkflowInitialized(root, state, stage)
    const environmentBlocked =
      ensureWorkspaceProvisioned(root, state, workflow, options.onProgress) ||
      ensureWorkflowRepositoryCheckBaselines(
        root,
        state,
        workflow,
        stage,
        options.onProgress,
      )

    if (environmentBlocked) {
      persistRun(root, state, 'run_paused', { reason: state.pause_reason })

      return { state, invocation: null, advisories }
    }

    // VERIFY-001: a baseline gap is unavailable evidence, never a reason to
    // stop the run. The gate records the gap instead of failing on it, so
    // preparation records it here and delegates the stage.
    const baselineGaps = repositoryCheckBaselineGaps(root, state, stage)

    if (baselineGaps.length > 0) {
      recordRunAdvisories(
        state,
        { kind: 'evidence_gap', source: 'prepare', stage: stage.slug },
        baselineGaps,
      )
      persistRun(root, state, 'repository_check_baseline_gap', {
        stage: stage.slug,
        gaps: baselineGaps,
      })
    }

    // INDEX-001: regenerate orientation only in a Pancreator checkout.
    if (
      isSelfDevelopmentInstallation(root) &&
      sameWorkspaceRepository(root, workspaceDirectory(root, state))
    ) {
      try {
        writeFunctionIndex(workspaceDirectory(root, state))
      } catch {
        // The index is orientation, never a precondition of the stage.
      }
    }

    // The release gate runs here, on the workspace verify approved and before
    // the release steward commits anything, so a failure routes to repair
    // without a release commit to unwind. The gate records its result once
    // per visit; the ship submission reuses it.
    if (runStageEntryGate(root, state, stage, options.onProgress) !== 'pass') {
      return { state, invocation: null, advisories }
    }

    const invocationId = makeStageArtifactId(
      nextStageSequence(root, runId),
      stage.slug,
      attempt,
    )

    if (
      refreshReturningVerifyProfiles(
        root,
        state,
        workflow,
        stage,
        invocationId,
        options.onProgress,
      ) !== 'pass'
    ) {
      return { state, invocation: null, advisories }
    }

    const layout = resolveRunLayout(root, runId)

    const outputPath = layout.output(invocationId).relative
    const briefSourcePath = layout.artifactJson(
      `${invocationId}.brief.json`,
    ).relative
    const briefRenderedPath = layout.operatorHtml(invocationId).relative

    const jsonPath = layout.invocation(invocationId, '.json').relative
    const markdownPath = layout.invocation(invocationId, '.md').relative
    const supervisorProcedurePath = layout.invocation(
      invocationId,
      '.supervisor.md',
    ).relative
    const delegationArtifactPath = delegationPath(runId, invocationId, root)

    const artifactsRequested = operatorArtifactsRequested(state, stage.slug)
    const workspace = workspaceSnapshotForRun(root, state)
    const invocationInputs = buildInvocationInputs({
      root,
      state,
      stage,
      attempt,
      invocationId,
      workspaceFingerprint: workspace.fingerprint,
      workspace,
    })
    // Keep passing artifacts on retries and wait for outstanding writers.
    const initialSchedule = scheduleEvidenceWorkers(root, state, stage)
    const reuseResult =
      initialSchedule.workers && initialSchedule.workers.length > 0
        ? resolveReusablePriorEvidenceWorkers(
            root,
            state,
            stage,
            initialSchedule.workers,
            invocationInputs.references,
          )
        : undefined
    if (reuseResult?.decision.in_flight_roles.length) {
      const handles = reuseResult.decision.in_flight_roles.map(
        (role) => role.agent_id,
      )
      return {
        state,
        invocation: null,
        advisories: [
          ...advisories,
          'Wait for active producers before preparing the join: ' +
            handles.join(', '),
        ],
      }
    }
    const scheduledWorkers = reuseResult
      ? reuseResult.workers
      : initialSchedule.workers
    const evidenceWorkerSkips = [
      ...(initialSchedule.skips ?? []),
      ...(reuseResult?.skips ?? []),
    ]
    const references = invocationInputs.references
    for (const ref of reuseResult?.reusedReferences ?? []) {
      if (!references.some((existing) => existing.path === ref.path))
        references.push(ref)
    }
    // A return visit that serves a small repair runs the stage worker alone;
    // the stage declares the limits and the harness decides from the record.
    // A committed removal disappears from porcelain status. Compare to the
    // first invocation's actual starting tree, not the current branch tip.
    const deletedPaths = workspace.entries
      .filter((entry) => entry.slice(0, 2).includes('D'))
      .map(snapshotEntryPath)
    let deletionScopeUnknown = false
    if (
      stage.scoped_return &&
      scheduledWorkers?.length &&
      remediationReturn(root, state, stage)
    ) {
      try {
        const first = state.stage_history[0]
        invariant(first, 'No initial invocation')
        const base = readInvocationRecord(root, state, first.invocation_id)
          .invocation.workspace_before.head
        invariant(base, 'Initial comparison commit unavailable')
        for (const change of selectChanges(workspaceDirectory(root, state), {
          kind: 'dirty',
          base,
        }).changes)
          if (
            change.before !== null &&
            change.after === null &&
            !deletedPaths.includes(change.path)
          )
            deletedPaths.push(change.path)
        // No generic authoritative target test inventory exists in v10.
        // A removed target file cannot safely qualify for the reduced topology.
        deletionScopeUnknown =
          isTargetInstallation(root) && deletedPaths.length > 0
      } catch {
        deletionScopeUnknown = true
      }
    }
    const scopedDecision =
      stage.persona !== 'orchestrator'
        ? scopedReturnForStage(
            root,
            state,
            stage,
            deletedPaths,
            scheduledWorkers,
            deletionScopeUnknown,
          )
        : undefined
    const scopedReturn = scopedDecision?.scoped ?? undefined
    // A full-topology return visit reviews the remediation rather than the
    // whole change, so a worker's return-visit scope replaces its scope.
    const returnVisit =
      scheduledWorkers && !scopedReturn
        ? remediationReturn(root, state, stage)
        : undefined
    const contracts = state.operator_involvement?.contracts ?? []
    // Resolve named workers at prepare time so a missing persona-model
    // mapping fails here rather than silently downgrading at launch.
    const evidenceWorkers =
      scheduledWorkers &&
      scheduledWorkers.length > 0 &&
      stage.persona !== 'orchestrator' &&
      !scopedReturn
        ? scheduledWorkers.map((worker) => {
            const workerMapping = resolvePersonaMapping(
              pipelineConfig,
              worker.persona,
            )
            const agentTarget = cursorAgentTarget(
              root,
              worker.persona,
              state.cursor_agent_suffix,
            )

            const paths = evidenceWorkerAttemptPaths(
              root,
              runId,
              invocationId,
              worker.role,
            )

            return {
              persona: worker.persona,
              role: worker.role,
              policies: resolvePolicies(root, {
                persona: worker.persona,
                workflow: workflow.slug,
                stage: stage.slug,
                contracts,
                operator_artifacts: artifactsRequested
                  ? 'requested'
                  : 'suppressed',
              }),
              // An empty blast radius bounds nothing, so the brief says to
              // execute the scope in full and the first-visit scope stays.
              scope:
                returnVisit &&
                returnVisit.blast_radius.length > 0 &&
                worker.return_scope
                  ? worker.return_scope
                  : worker.scope,
              agent: (agentTarget.split('/').pop() ?? worker.persona).replace(
                /\.md$/u,
                '',
              ),
              model: workerMapping.model_spec,
              ...paths,
              attempts: [{ attempt: 1, ...paths, recorded_at: now() }],
            }
          })
        : undefined

    const policies = resolvePolicies(root, {
      persona: stage.persona,
      workflow: workflow.slug,
      stage: stage.slug,
      contracts,
      operator_artifacts: artifactsRequested ? 'requested' : 'suppressed',
    })
    const requirements = resolveRequirements(root, {
      persona: stage.persona,
      workflow: workflow.slug,
      stage: stage.slug,
      workspace_policy: stage.workspace_policy,
      contracts,
      invocation: {
        output_path: outputPath,
        artifact_paths: artifactsRequested ? [briefRenderedPath] : [],
      },
      operator_artifacts: artifactsRequested ? 'requested' : 'suppressed',
    })
    const nextAction =
      stage.persona === 'orchestrator'
        ? `Complete this stage in the current chat with model '${model}' ` +
          `when available, write ${outputPath}, then submit it.`
        : externalExecutor
          ? `Run the delegate command from the supervisor procedure to ` +
            `execute the '${stage.persona}' stage under the ` +
            `'${externalExecutor}' executor with model '${model}', then ` +
            `submit ${outputPath}.`
          : // The next action must name the first executable step in this
            // invocation's real dependency graph. Naming the consolidating
            // worker while its evidence workers are still unrun sends the
            // supervisor past a precondition the card only states further
            // down, and the worker then correctly reports `blocked`.
            ((evidenceWorkers ?? []).length > 0
              ? `Launch the ${(evidenceWorkers ?? []).length} parallel evidence ` +
                `worker(s) first — ` +
                (evidenceWorkers ?? [])
                  .map((worker) => `${worker.agent} -> ${worker.evidence_path}`)
                  .join(', ') +
                ` — and confirm every report exists and is non-empty. Only ` +
                `then launch `
              : scopedReturn
                ? `Scoped return visit: no evidence worker runs, and the ` +
                  `stage worker records the ` +
                  scopedReturn.dimensions
                    .map((item) => item.role)
                    .join(' and ') +
                  ` dimensions itself. Launch `
                : 'Launch ') +
            `the named Cursor agent for persona '${stage.persona}' ` +
            `(never an ad-hoc subagent; only the named definition runs ` +
            `'${model}') with this card, write delegation evidence to ` +
            `${delegationArtifactPath}, then submit ${outputPath}.`

    const delegation = buildInvocationDelegation({
      root,
      runId,
      state,
      workflow,
      stage,
      externalExecutor,
      invocationId,
      outputPath,
      jsonPath,
      markdownPath,
      delegationArtifactPath,
      supervisorProcedurePath,
    })

    const artifactProfile = operatorArtifactProfileForStage(
      stage.slug,
      workflow.slug,
    )
    // An operator return to this stage supersedes the last recorded attempt
    // of it, so the note is the reason and the older record is not.
    const stageRepair = operatorStageRepairContext(state, stage)
    const priorFailure = stageRepair
      ? null
      : summarizePriorFailure(state, stage, root)
    const briefVocabulary = artifactsRequested
      ? resolveBriefVocabulary(root)
      : undefined

    const requiredData = { ...(stage.required_data ?? {}) }
    const fieldContract = stageFieldContract(
      root,
      workflow.slug,
      stage.slug,
      requirements.validation_requirements,
    )

    if (stage.persona === 'coder' && attempt > 1) {
      requiredData['implementation.remediation'] = 'array'
    }

    // VERIFY-001: QA cases are owed only on a visit that runs QA, either as
    // an evidence worker or as a dimension a scoped return assigns.
    if (
      requiredData.verify === 'object' &&
      [...(evidenceWorkers ?? []), ...(scopedReturn?.dimensions ?? [])].some(
        (worker) => worker.role === 'qa',
      )
    ) {
      requiredData['verify.qa_cases'] = 'array'
    }

    if (
      stage.persona === 'release-steward' &&
      stage.slug === 'ship' &&
      isSelfDevelopmentInstallation(root)
    ) {
      Object.assign(requiredData, {
        'release.versioning': 'object',
        'release.versioning.current_version': 'string',
        'release.versioning.recommendation': 'string',
        'release.versioning.proposed_version': 'string',
        'release.versioning.baseline_commit': 'string',
        'release.versioning.rationale': 'string',
        'release.versioning.compatibility': 'string',
        'release.versioning.updated_files': 'array',
        'release.versioning.release_index_action': 'string',
      })

      if (state.managed_worktree) {
        Object.assign(requiredData, {
          'release.local_release': 'object',
          'release.local_release.fetched_main': 'string',
          'release.local_release.release_commit': 'string',
          'release.local_release.index_commit': 'string',
          'release.local_release.branch': 'string',
        })
      }
    }

    // Advisory: the profiled full run before ship, when the run recorded one.
    const suiteProfile = stage.context.suite_profile
      ? buildSuiteProfileSummary(root, state)
      : null
    const fastWall = stage.context.suite_profile
      ? buildFastWallStageSummary(root, state)
      : null

    const invocation: Invocation = {
      $operator: {
        headline: `${stage.title} is ready`,
        summary:
          `The harness prepared attempt ${attempt} with model '${model}'` +
          (externalExecutor
            ? ` under the '${externalExecutor}' executor`
            : '') +
          `, ${policies.length} scoped policies, and a workspace fingerprint.`,
        next_action: nextAction,
      },
      schema_version: 1,
      invocation_id: invocationId,
      run_id: runId,
      attempt,
      created_at: now(),
      workspace_root: state.workspace_root || '.',
      installation_mode: installationModeOf(root),
      ...(state.managed_worktree
        ? { managed_worktree: state.managed_worktree }
        : {}),
      harness_root: root,
      ...(state.gate_overrides ? { gate_overrides: state.gate_overrides } : {}),
      ...(state.operator_involvement
        ? { operator_involvement: state.operator_involvement }
        : {}),
      ...(state.verification ? { verification: state.verification } : {}),
      workflow: {
        slug: workflow.slug,
        snapshot_path: state.workflow_snapshot.path,
        snapshot_sha256: state.workflow_snapshot.sha256,
      },
      stage: {
        slug: stage.slug,
        title: stage.title,
        persona: stage.persona,
        ...(stage.executor ? { executor: stage.executor } : {}),
        ...(externalExecutor ? { persona_executor: externalExecutor } : {}),
        model,
        model_config: pipelineConfig.name,
        workspace_policy: stage.workspace_policy,
        gate: stage.gate,
      },
      prompt: [
        loadStagePrompt(root, stage),
        ...(stage.slug === 'ship'
          ? evidenceLines(currentIntegrationEvidence(state.stage_history))
          : []),
      ].join('\n'),
      ...(priorFailure ? { prior_failure: priorFailure } : {}),
      ...(stageRepair ? { operator_stage_repair: stageRepair } : {}),
      inputs: invocationInputs,
      ...(evidenceWorkers ? { evidence_workers: evidenceWorkers } : {}),
      ...(evidenceWorkerSkips.length > 0 && stage.persona !== 'orchestrator'
        ? { evidence_worker_skips: evidenceWorkerSkips }
        : {}),
      ...(scopedReturn ? { scoped_return: scopedReturn } : {}),
      ...(suiteProfile ? { suite_profile: suiteProfile } : {}),
      ...(fastWall ? { fast_wall: fastWall } : {}),
      policies,
      context_contract_version: 1,
      capabilities: {
        shell: stageWriteRoots(
          root,
          workspaceDirectory(root, state),
          stage,
        ).includes(workspaceDirectory(root, state)),
        delegation: stage.persona === 'orchestrator',
      },
      policy_delivery: policyDeliveryPlan(root, policies, {
        invocationId,
        executor: externalExecutor ?? 'cursor',
        host: workerCardHost(root),
        mode: installationModeOf(root),
      }),
      requirements,
      rubric: stage.criteria,
      output: {
        path: outputPath,
        template: 'library/templates/stage-output.example.json',
        schema: 'library/schemas/stage-output.schema.json',
        // The exact command, with the JSON snapshot the scaffold interface
        // accepts, so a delegated worker never reconstructs it from the
        // requirement table and never reaches for the Markdown contract.
        ...(stage.persona === 'orchestrator' ||
        requirements.automation_requirements.some(
          (requirement) =>
            requirement.registry_id === 'STAGE-SCAFFOLD-001' &&
            requirement.executor === 'harness',
        )
          ? {}
          : {
              scaffold_command:
                `${panCommand(root)} output scaffold ${runId} ` +
                `--invocation ${jsonPath} --output ${outputPath}`,
            }),
        required_data: requiredData,
        ...(stage.blocked_required_data
          ? { blocked_required_data: { ...stage.blocked_required_data } }
          : {}),
        ...(fieldContract ? { field_contract: fieldContract } : {}),
        ...(artifactsRequested && briefVocabulary
          ? {
              operator_brief: {
                source_path: briefSourcePath,
                rendered_path: briefRenderedPath,
                ...(layout.version === 'v2'
                  ? {
                      source_lifecycle: 'transient' as const,
                      source_transient: true,
                    }
                  : {}),
                schema: 'library/schemas/operator-brief.schema.json',
                renderer: 'pan briefs render',
                profile: artifactProfile,
                required_headings: [
                  ...OPERATOR_ARTIFACT_PROFILE_HEADINGS[artifactProfile],
                ],
                allowed_card_types: briefVocabulary.card_types,
                allowed_section_semantics: briefVocabulary.section_semantics,
              },
            }
          : {}),
      },
      boundaries: [
        'You MUST read this invocation card before broader repository context.',
        ...(isTargetInstallation(root)
          ? [
              `Harness-relative paths beginning runtime/, library/, or governance/ are rooted at ${harnessPathPrefix(root)}/ when accessed from the target repository in Cursor.`,
            ]
          : []),
        `You MUST respect workspace policy '${stage.workspace_policy}'.`,
        PROTECTED_PATH_RULE,
        ...(stage.workspace_policy === 'release_metadata_only'
          ? [
              ...(isSelfDevelopmentInstallation(root)
                ? [
                    'You MAY also edit only CHANGELOG.md, VERSION, package.json, package-lock.json, README.md, and version-bearing Markdown under docs/ as required by VERSION-001.',
                    'You MAY run the declared local release commands to checkpoint eligible source, rebase, and create the release and index commits.',
                  ]
                : []),
              'You MAY repair Pancreator runtime governance and artifact files for this run. You MUST NOT modify target source during ship.',
            ]
          : ['You MUST write only the declared output and evidence.']),
        ...(stage.persona === 'orchestrator'
          ? []
          : externalExecutor
            ? [
                `The harness authors delegation evidence at ${delegationArtifactPath} itself. You MUST NOT write that artifact or workspace-root .delegation.md.`,
              ]
            : [
                `The delegation artifact at ${delegationArtifactPath} is supervisor-owned delivery evidence. You MUST NOT write or modify it, and MUST NOT write workspace-root .delegation.md.`,
              ]),
        'You MUST NOT alter workflow state directly.',
        'While a mutating workflow is active, external edits to tracked files SHOULD be avoided because they make stage attribution ambiguous; pause the run before operator-authored changes.',
        ...(stage.workspace_policy === 'release_metadata_only' &&
        isSelfDevelopmentInstallation(root)
          ? [
              'You MUST NOT push, open or merge a pull request, publish, deploy, rewrite history, or perform other destructive source-control actions.',
            ]
          : [
              'You MUST NOT push, publish, deploy, or perform destructive source-control actions.',
            ]),
      ],
      ...(delegation ? { delegation } : {}),
      ...(!externalExecutor &&
      stage.persona !== 'orchestrator' &&
      runUsesModelEvidenceContract(state)
        ? { model_evidence_required: true }
        : {}),
      ...((state.workspace_directives ?? []).length > 0
        ? { attributed_changes: state.workspace_directives }
        : {}),
      workspace_before: workspace,
      ...harnessBaseline(root, state),
    }

    if (stage.persona === 'verifier') {
      prepareVerificationEvidence(root, state, invocation)
      invocation.inputs.references.push({
        path: verificationEvidencePacketPath(root, runId).relative,
        description:
          'The cumulative incoming verification evidence packet; extend this same packet and preserve its provenance.',
        retrieval: 'required',
      })
    }

    if (stage.persona !== 'orchestrator') {
      const { reminder, coverage, inlined } = initialPolicyReminder(
        invocation,
        jsonPath.replace(/\.json$/u, '.initial-reminder.md'),
        { inlineDeferred: Boolean(externalExecutor) },
      )

      for (const { group } of inlined) {
        recordClauseReceipt(root, invocationId, group, 'inline')
      }

      const host = workerCardHost(root)
      for (const receipt of Object.values(coverage)) receipt.host = host
      invocation.initial_policy_reminder = reminder
      writeTextAtomic(resolveInside(root, reminder.source), reminder.content)
      invocation.policy_delivery = policyDeliveryPlan(root, policies, {
        invocationId,
        executor: externalExecutor ?? 'cursor',
        host,
        coverage,
        mode: installationModeOf(root),
      })
    }

    invocation.procedural_exception_context = proceduralExceptionContext(
      root,
      runId,
      stage.persona,
    )

    writeInvocationArtifacts({
      root,
      runId,
      state,
      stage,
      invocation,
      invocationId,
      delegation,
      evidenceWorkers,
      artifactsRequested,
      artifactProfile,
      briefSourcePath,
      supervisorProcedurePath,
      markdownPath,
      jsonPath,
    })

    const preparedAt = now()

    state.current_invocation = {
      id: invocationId,
      json_path: jsonPath,
      markdown_path: markdownPath,
      output_path: outputPath,
      prepared_at: preparedAt,
      last_activity_at: preparedAt,
    }
    state.pending_action = {
      type: 'invoke_agent',
      persona: stage.persona,
      path: markdownPath,
    }

    persistRun(root, state, 'invocation_prepared', {
      invocation_id: invocationId,
      stage: stage.slug,
      attempt,
      // Audits count scoped and declined return visits from this record.
      ...(scopedDecision
        ? {
            scoped_return: scopedDecision.scoped !== null,
            ...(scopedDecision.scoped === null
              ? { scoped_return_declined: scopedDecision.reason }
              : {}),
          }
        : {}),
      // Audits count the evidence workers a run condition kept off a visit.
      ...(invocation.evidence_worker_skips
        ? {
            evidence_workers_skipped: invocation.evidence_worker_skips.map(
              (skip) => skip.role,
            ),
          }
        : {}),
    })
    recordDefaultModelEvidence(root, state, invocation)
    deferred.registration = {
      run_id: runId,
      invocation_id: invocationId,
      persona: stage.persona,
      executor: invocation.stage.persona_executor ?? 'cursor',
      model: invocation.stage.model,
    }

    return { state, invocation, advisories }
  })

  if (deferred.registration) {
    registerPreparedInvocation(root, deferred.registration)
  }

  return finishDelegation(root, runId, result, options)
}
