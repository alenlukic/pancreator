/**
 * The delegation contract and the card artifacts of a prepared invocation.
 */

import { captureMarshalBaseline } from '../standard-marshal.js'
import { writeInvocationSnapshot } from '../artifact-storage.js'
import { scaffoldOperatorBrief } from '../briefs/scaffold.js'
import { initializeDelegationCustody } from '../executors/delegation-live.js'
import { isNativeExecutor } from '../executors/mapping.js'
import {
  ensureDir,
  fileExists,
  resolveInside,
  writeJsonAtomic,
  writeTextAtomic,
} from '../io.js'
import { scaffoldStageOutput } from '../requirements/scaffold.js'
import { resolveRunLayout } from '../run-layout.js'
import { supervisorAttestCommand } from '../governance/supervisor-card.js'
import { redlineRecordPath } from '../watch.js'
import type { WorkflowOperatorArtifactProfile } from '../operator-artifact-profiles.js'
import {
  isDetachedInstallation,
  isSelfDevelopmentInstallation,
  panCommand,
} from '../project-config.js'
import { resolvePolicies } from '../policies.js'
import { recordClauseReceipt } from '../policy-clause.js'
import { initialPolicyReminder } from '../policy-delivery.js'
import {
  nativeAgentTarget,
  policyDeliveryPlan,
  workerCardHost,
} from '../projection.js'
import { renderLeanLaunchPrompt } from '../render/lean-card.js'
import {
  buildInvocationContractManifest,
  renderEvidenceWorkerBrief,
  renderInvocationDeliveryPrompt,
  renderInvocationMarkdown,
  renderSupervisorProcedureMarkdown,
} from '../render.js'
import type {
  ExternalPersonaExecutorKind,
  Invocation,
  InvocationDelegationContract,
  InvocationEvidenceWorker,
  PersonaExecutorKind,
  RunState,
  StageDefinition,
  WorkflowDefinition,
} from '../types.js'
import {
  buildValidationArtifact,
  deliveryPromptPath,
  invocationValidationPath,
  validateInvocationMarkdown,
} from '../validation.js'

import { recordGovernanceArtifactIssues } from './core.js'
import {
  launchesReadOnlyAgent,
  leanCardContext,
  usesLeanCard,
} from './lean-card-context.js'
import { prepareVerificationExecution } from './verification-execution.js'

/** The installation mode an invocation card and its delivery plan record. */
export function installationModeOf(
  root: string,
): 'self_development' | 'detached' | 'embedded' {
  if (isSelfDevelopmentInstallation(root)) {
    return 'self_development'
  }
  return isDetachedInstallation(root) ? 'detached' : 'embedded'
}

/** The `prepareInvocation` locals its delegation contract reads. */
interface InvocationDelegationInput {
  root: string
  runId: string
  state: RunState
  workflow: WorkflowDefinition
  stage: StageDefinition
  personaExecutor: import('../types.js').PersonaExecutorKind
  externalExecutor: ExternalPersonaExecutorKind | undefined
  invocationId: string
  outputPath: string
  jsonPath: string
  markdownPath: string
  delegationArtifactPath: string
  supervisorProcedurePath: string
}

/**
 * The delegation contract a stage worker's card carries, or undefined for a
 * stage the supervisor completes itself.
 */
export function buildInvocationDelegation(
  input: InvocationDelegationInput,
): InvocationDelegationContract | undefined {
  const {
    root,
    runId,
    state,
    workflow,
    stage,
    externalExecutor,
    personaExecutor,
    invocationId,
    outputPath,
    jsonPath,
    markdownPath,
    delegationArtifactPath,
    supervisorProcedurePath,
  } = input

  // The supervisor delegates from the continuation loop, where it holds no
  // card of its own. Resolving its policies here puts the delivery contract
  // on the artifact it must already read to perform the delegation. For an
  // external executor the harness moves the bytes itself, so delivery is
  // `verbatim` by construction and no compact delivery prompt is generated.
  // Resolved here rather than in the procedure renderer, so the recorded
  // invocation carries the exact command the supervisor ran.
  const outputValidateCommand =
    `${panCommand(root)} output validate --run ${runId} ` +
    `--file ${outputPath} --invocation ${jsonPath}`
  const supervisorCardReference = state.supervisor_card
    ? {
        path: state.supervisor_card.path,
        sha256: state.supervisor_card.sha256,
        attest_command: supervisorAttestCommand(
          root,
          runId,
          state.supervisor_card.sha256,
        ),
        ...(state.supervisor_card.policy_sections
          ? { policy_sections: state.supervisor_card.policy_sections }
          : {}),
      }
    : null
  const delegation =
    stage.persona === 'orchestrator'
      ? undefined
      : externalExecutor
        ? {
            persona: stage.persona,
            executor: externalExecutor,
            delegate_command: `${panCommand(root)} delegate ${runId}`,
            canonical_markdown_path: markdownPath,
            invocation_validation_path: invocationValidationPath(
              runId,
              invocationId,
              root,
            ),
            delegation_artifact_path: delegationArtifactPath,
            supervisor_procedure_path: supervisorProcedurePath,
            submit_command: `${panCommand(root)} submit ${runId} ${outputPath}`,
            output_validate_command: outputValidateCommand,
            mode: 'verbatim' as const,
            ...(supervisorCardReference
              ? { supervisor_card: supervisorCardReference }
              : {}),
            policies: resolvePolicies(root, {
              persona: 'orchestrator',
              workflow: workflow.slug,
              stage: stage.slug,
            }).filter(
              (policy) =>
                policy.id === 'INVOCATION-001' || policy.id === 'EXECUTOR-001',
            ),
          }
        : {
            persona: stage.persona,
            ...(personaExecutor === 'cursor'
              ? {}
              : { executor: personaExecutor }),
            cursor_agent_path: nativeAgentTarget(
              root,
              personaExecutor,
              stage.persona,
              launchesReadOnlyAgent(stage),
              state.cursor_agent_suffix,
            ),
            canonical_markdown_path: markdownPath,
            invocation_validation_path: invocationValidationPath(
              runId,
              invocationId,
              root,
            ),
            delegation_artifact_path: delegationArtifactPath,
            supervisor_procedure_path: supervisorProcedurePath,
            submit_command: `${panCommand(root)} submit ${runId} ${outputPath}`,
            output_validate_command: outputValidateCommand,
            watch_command: `${panCommand(root)} watch ${runId} --invocation ${invocationId}`,
            redline_record_path: redlineRecordPath(root, runId),
            mode: 'referenced' as const,
            ...(supervisorCardReference
              ? { supervisor_card: supervisorCardReference }
              : {}),
            delivery_prompt_path: deliveryPromptPath(runId, invocationId, root),
            // DELEGATE-001 governs the launch and the watch that follows
            // it, so it travels on the document that carries those steps.
            // The card alone put it 300 lines away from the moment the
            // platform says not to wait.
            policies: resolvePolicies(root, {
              persona: 'orchestrator',
              workflow: workflow.slug,
              stage: stage.slug,
            }).filter(
              (policy) =>
                policy.id === 'INVOCATION-001' || policy.id === 'DELEGATE-001',
            ),
          }

  return delegation
}

/** The `prepareInvocation` locals its card artifacts read. */
interface InvocationArtifactsInput {
  root: string
  runId: string
  state: RunState
  stage: StageDefinition
  invocation: Invocation
  invocationId: string
  delegation: InvocationDelegationContract | undefined
  evidenceWorkers: InvocationEvidenceWorker[] | undefined
  artifactsRequested: boolean
  artifactProfile: WorkflowOperatorArtifactProfile
  briefSourcePath: string
  supervisorProcedurePath: string
  markdownPath: string
  jsonPath: string
}

/**
 * Write a prepared invocation's operator-brief scaffold, evidence-worker
 * briefs, supervisor procedure, delivery prompt, validation record, and
 * card.
 */
export function writeInvocationArtifacts(
  input: InvocationArtifactsInput,
): void {
  const {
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
  } = input

  // A join-only retry has no evidence watch to capture this baseline.
  if (
    !invocation.evidence_workers?.length &&
    invocation.evidence_worker_skips?.some(
      (skip) =>
        skip.role === 'test-author' && skip.run_when === 'reused_artifact',
    ) &&
    !invocation.evidence_worker_skips.some(
      (skip) => skip.run_when === 'in_flight_handle',
    )
  ) {
    captureMarshalBaseline(root, invocation)
  }
  prepareVerificationExecution(root, state, invocation)

  if (artifactsRequested) {
    scaffoldOperatorBrief(root, {
      source_path: briefSourcePath,
      profile: artifactProfile,
      title: `${stage.title} brief`,
      source: `${runId}/${invocationId}`,
    })
  }

  for (const worker of evidenceWorkers ?? []) {
    writeTextAtomic(
      resolveInside(root, worker.brief_path),
      renderEvidenceWorkerBrief(invocation, worker),
    )
  }

  if (usesLeanCard(invocation.workflow, stage, artifactsRequested)) {
    invocation.inputs.lean_card = leanCardContext(root, state, stage)
  }

  const renderedMarkdown = renderInvocationMarkdown(
    invocation,
    panCommand(root),
  )
  // The supervisor procedure lives beside the card so the worker-visible
  // contract never carries a lifecycle command. It must exist before
  // invocation validation, which verifies both documents together.
  const supervisorProcedureMarkdown = delegation
    ? renderSupervisorProcedureMarkdown(invocation)
    : null

  if (supervisorProcedureMarkdown !== null) {
    writeTextAtomic(
      resolveInside(root, supervisorProcedurePath),
      supervisorProcedureMarkdown,
    )
  }

  // The manifest describes the rendered bytes, so it can only be attached
  // after rendering. The card therefore never contains its own digest, and the
  // compact delivery prompt is where the digest and section index live.
  // External-executor delegations skip both: the harness pipes the card bytes
  // to the executor itself, so referenced delivery — and the read attestation
  // that polices it — has nothing to defend against.
  if (delegation?.mode === 'referenced' && delegation.delivery_prompt_path) {
    invocation.contract_manifest = buildInvocationContractManifest(
      markdownPath,
      renderedMarkdown,
      invocation.policies,
    )
    writeTextAtomic(
      resolveInside(root, delegation.delivery_prompt_path),
      invocation.workflow.lean
        ? renderLeanLaunchPrompt(invocation, markdownPath)
        : renderInvocationDeliveryPrompt(
            invocation,
            invocation.contract_manifest,
          ),
    )
  }

  // A lean card carries no supervisor section, so only its worker half is
  // checked.
  const invocationValidation = validateInvocationMarkdown(
    invocation.inputs.lean_card
      ? { ...invocation, delegation: undefined }
      : invocation,
    renderedMarkdown,
    supervisorProcedureMarkdown ?? undefined,
    panCommand(root),
  )
  const invocationValidationArtifactPath = invocationValidationPath(
    runId,
    invocationId,
    root,
  )
  const invocationValidationArtifact = buildValidationArtifact({
    run_id: runId,
    invocation_id: invocationId,
    kind: 'invocation',
    status: invocationValidation.passed ? 'pass' : 'fail',
    checks: invocationValidation.checks,
    artifact_path: markdownPath,
  })

  writeJsonAtomic(
    resolveInside(root, invocationValidationArtifactPath),
    invocationValidationArtifact,
  )

  if (!invocationValidation.passed) {
    recordGovernanceArtifactIssues(
      root,
      state,
      stage.slug,
      invocationId,
      'invocation',
      [`Invocation validation failed: ${invocationValidationArtifact.summary}`],
      invocationValidationArtifactPath,
    )
  }

  initializeDelegationCustody(root, invocation)
  writeInvocationSnapshot(resolveInside(root, jsonPath), invocation)
  writeTextAtomic(resolveInside(root, markdownPath), renderedMarkdown)

  if (
    stage.workspace_policy === 'read_only' &&
    !invocation.inputs.lean_card &&
    !fileExists(resolveInside(root, invocation.output.path))
  ) {
    scaffoldStageOutput(root, invocation, invocation.output.path)
  }

  if (
    invocation.workflow.slug === 'planning' &&
    stage.slug === 'plan' &&
    stage.persona === 'planner'
  ) {
    ensureDir(
      resolveInside(
        root,
        `${resolveRunLayout(root, runId).operator.relative}/specs`,
      ),
    )

    if (!fileExists(resolveInside(root, invocation.output.path))) {
      scaffoldStageOutput(root, invocation, invocation.output.path)
    }
  }
}

/**
 * Write the policy reminder a worker reads first, receipt every clause it
 * carries inline, and record on the card how each policy reaches the worker.
 */
export function attachInitialPolicyReminder(
  root: string,
  invocation: Invocation,
  options: {
    source: string
    executor: PersonaExecutorKind
    policies: ReturnType<typeof resolvePolicies>
  },
): void {
  const { reminder, coverage, inlined } = initialPolicyReminder(
    invocation,
    options.source,
    { inlineDeferred: !isNativeExecutor(options.executor) },
  )

  for (const { group } of inlined) {
    recordClauseReceipt(root, invocation.invocation_id, group, 'inline')
  }

  const host = workerCardHost(root)

  for (const receipt of Object.values(coverage)) {
    receipt.host = host
  }
  invocation.initial_policy_reminder = reminder
  writeTextAtomic(resolveInside(root, reminder.source), reminder.content)
  invocation.policy_delivery = policyDeliveryPlan(root, options.policies, {
    invocationId: invocation.invocation_id,
    executor: options.executor,
    host,
    coverage,
    mode: installationModeOf(root),
  })
}
