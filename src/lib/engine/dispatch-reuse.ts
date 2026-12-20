import { applyTransition } from './transition.js'
import { recordOperatorFeedback } from './recovery.js'
/**
 * Dispatch-time artifact reuse, live-handle protection, and bounded join
 * repair decisions (HR-003).
 *
 * Keeps stage retries and operator-directed in-place reconciliations from
 * discarding complete passing producer artifacts, launching duplicate writers
 * while a healthy handle is still running, or silently bypassing plan approval
 * when the underlying contract materially changed.
 */

import {
  findAgent,
  readIndex,
  resolveCanonicalId,
} from '../agent-index/store.js'
import { fileExists, readText, resolveInside, sha256 } from '../io.js'
import { resolveRunLayout } from '../run-layout.js'
import type {
  EvidenceWorkerSkip,
  Invocation,
  InvocationReference,
  RunState,
  StageDefinition,
  StageEvidenceWorkerDefinition,
} from '../types.js'
import {
  evidenceWorkerAttempts,
  readEvidenceReportState,
} from '../render/delivery-prompt.js'
import { persistRun, readInvocationRecord } from './core.js'

export type DispatchDirectiveKind =
  | 'reconcile_in_place'
  | 'material_contract_change'
  | 'rerun_invalidated'
  | 'default'

export interface EvidenceArtifactState {
  role: string
  persona?: string
  report_path: string | null
  status: 'pass' | 'fail' | 'blocked' | 'missing' | 'incomplete'
  plan_digest_matches: boolean
  in_flight: boolean
  agent_id?: string
  defect_cited?: boolean
}

export interface PriorVerifiedCheckReceipt {
  profile: string
  fingerprint: string
  evidence_path: string
  status: 'pass' | 'fail'
}

export interface StageDispatchDecisionInput {
  stage: string
  scheduled_roles: readonly string[]
  artifacts: readonly EvidenceArtifactState[]
  plan_digest_changed: boolean
  material_contract_change: boolean
  plan_already_amended?: boolean
  directive?: DispatchDirectiveKind
  current_workspace_fingerprint?: string
  prior_verified_checks?: readonly PriorVerifiedCheckReceipt[]
}

export interface ReusedRoleRecord {
  role: string
  report_path: string
  reason: string
}

export interface InFlightRoleRecord {
  role: string
  agent_id: string
  reason: string
}

export interface StageDispatchDecision {
  action:
    | 'route_to_plan'
    | 'reconcile_in_place_join_only'
    | 'dispatch_invalidated_roles'
    | 'wait_for_in_flight'
    | 'full_stage_dispatch'
  roles_to_dispatch: string[]
  reused_roles: ReusedRoleRecord[]
  in_flight_roles: InFlightRoleRecord[]
  reused_checks: PriorVerifiedCheckReceipt[]
  approval_required: boolean
  rationale: string
}

const MATERIAL_CONTRACT_CHANGE_PATTERN =
  /\b(amend\s+(?:the\s+)?plan|change\s+(?:the\s+)?(?:plan|contract|schema|scope)|new\s+requirement|material(?:ly)?\s+change|re-?plan|return\s+to\s+plan)\b/iu

const RECONCILE_IN_PLACE_PATTERN =
  /\b(reconcile\s+in\s+place|fix\s+in\s+place|repair\s+in\s+place|align\s+(?:the\s+)?(?:wire\s+format|fixture|import|shape)|join\s+only|keep\s+(?:existing|prior)\s+(?:tests?|implementation|reports?))\b/iu

/** Classify an operator note or failure directive for dispatch reuse. */
export function classifyDispatchDirective(
  text: string | undefined,
): DispatchDirectiveKind {
  if (!text || text.trim().length === 0) {
    return 'default'
  }

  const affirmative = text.replace(
    /\b(?:do not|don't|never|no need to)\s+(?:amend (?:the )?plan|change (?:the )?(?:plan|contract|schema|scope)|re-?plan|return to plan)\b/giu,
    '',
  )

  if (MATERIAL_CONTRACT_CHANGE_PATTERN.test(affirmative)) {
    return 'material_contract_change'
  }

  if (RECONCILE_IN_PLACE_PATTERN.test(text)) {
    return 'reconcile_in_place'
  }

  return 'default'
}

/**
 * Determine which verified check receipts remain valid at the current
 * workspace fingerprint and can be reused without re-execution.
 */
export function reusableVerifiedChecks(
  priorChecks: readonly PriorVerifiedCheckReceipt[] | undefined,
  currentFingerprint: string | undefined,
): PriorVerifiedCheckReceipt[] {
  if (!priorChecks || !currentFingerprint || currentFingerprint.trim() === '') {
    return []
  }

  return priorChecks.filter(
    (receipt) =>
      receipt.status === 'pass' && receipt.fingerprint === currentFingerprint,
  )
}

/**
 * Evaluate the smallest lawful dispatch action for a stage retry or re-entry.
 *
 * Pure function so both `prepareStage` and transcript-driven regression tests
 * execute the exact same reuse, live-handle protection, and approval logic.
 */
export function evaluateStageDispatchDecision(
  input: StageDispatchDecisionInput,
): StageDispatchDecision {
  const reusedChecks = reusableVerifiedChecks(
    input.prior_verified_checks,
    input.current_workspace_fingerprint,
  )
  const artifactByRole = new Map(
    input.artifacts.map((artifact) => [artifact.role, artifact]),
  )

  const inFlightRoles: InFlightRoleRecord[] = []
  const reusedRoles: ReusedRoleRecord[] = []
  const rolesToDispatch: string[] = []

  // A material contract/schema/scope change that has not been re-ratified in
  // plan MUST route back to plan for operator approval rather than silently
  // reconciling in place.
  if (
    (input.material_contract_change ||
      input.directive === 'material_contract_change') &&
    !input.plan_already_amended
  ) {
    return {
      action: 'route_to_plan',
      roles_to_dispatch: [],
      reused_roles: [],
      in_flight_roles: [],
      reused_checks: reusedChecks,
      approval_required: true,
      rationale:
        'Material contract, schema, or scope change requires plan amendment ' +
        'and operator approval before dispatching replacement workers.',
    }
  }

  for (const role of input.scheduled_roles) {
    const artifact = artifactByRole.get(role)

    if (artifact?.in_flight) {
      inFlightRoles.push({
        role,
        agent_id: artifact.agent_id ?? 'active-worker',
        reason:
          `Healthy in-flight ${role} worker (${artifact.agent_id ?? 'active'}) ` +
          'is already running; do not launch a duplicate writer.',
      })
      continue
    }

    const reportPath = artifact?.report_path
    const canReuse =
      !input.plan_digest_changed &&
      artifact !== undefined &&
      artifact.status === 'pass' &&
      artifact.plan_digest_matches &&
      !artifact.defect_cited &&
      typeof reportPath === 'string' &&
      reportPath.trim().length > 0

    if (canReuse && reportPath) {
      reusedRoles.push({
        role,
        report_path: reportPath,
        reason:
          `Reusing complete passing ${role} report \`${artifact.report_path}\` ` +
          'against the unchanged ratified plan.',
      })
      continue
    }

    rolesToDispatch.push(role)
  }

  // Never launch duplicate writers or join prematurely while a healthy
  // producer handle for a required role is still actively running.
  if (inFlightRoles.length > 0 && rolesToDispatch.length === 0) {
    return {
      action: 'wait_for_in_flight',
      roles_to_dispatch: [],
      reused_roles: reusedRoles,
      in_flight_roles: inFlightRoles,
      reused_checks: reusedChecks,
      approval_required: false,
      rationale:
        `Waiting for healthy in-flight role(s) (${inFlightRoles.map((r) => r.role).join(', ')}) ` +
        'instead of launching duplicate writers.',
    }
  }

  if (
    rolesToDispatch.length === 0 &&
    reusedRoles.length === input.scheduled_roles.length &&
    input.scheduled_roles.length > 0
  ) {
    return {
      action: 'reconcile_in_place_join_only',
      roles_to_dispatch: [],
      reused_roles: reusedRoles,
      in_flight_roles: inFlightRoles,
      reused_checks: reusedChecks,
      approval_required: false,
      rationale:
        input.directive === 'reconcile_in_place'
          ? 'Operator directed in-place reconciliation and all producer reports ' +
            'already passed against the unchanged plan; routing 1 bounded join repair.'
          : 'All producer reports already passed against the unchanged plan with ' +
            'no producer-role defect; routing directly to join consolidation.',
    }
  }

  if (reusedRoles.length > 0 || inFlightRoles.length > 0) {
    return {
      action: 'dispatch_invalidated_roles',
      roles_to_dispatch: rolesToDispatch,
      reused_roles: reusedRoles,
      in_flight_roles: inFlightRoles,
      reused_checks: reusedChecks,
      approval_required: false,
      rationale:
        `Dispatching only invalidated/missing role(s) (${rolesToDispatch.join(', ')}) ` +
        `while preserving ${reusedRoles.length} passing report(s)` +
        (inFlightRoles.length > 0
          ? ` and keeping ${inFlightRoles.length} in-flight handle(s) as sole writer.`
          : '.'),
    }
  }

  return {
    action: 'full_stage_dispatch',
    roles_to_dispatch: rolesToDispatch,
    reused_roles: [],
    in_flight_roles: [],
    reused_checks: reusedChecks,
    approval_required: false,
    rationale: input.plan_digest_changed
      ? 'Ratified plan digest changed; dispatching all stage roles against the new contract.'
      : 'No reusable prior passing role reports exist; dispatching all scheduled roles.',
  }
}

/** Inspect a prior Markdown evidence report to classify completion & verdict. */
export function inspectEvidenceReportStatus(
  root: string,
  reportPath: string | undefined,
): 'pass' | 'fail' | 'blocked' | 'missing' | 'incomplete' {
  if (!reportPath) {
    return 'missing'
  }

  const absolute = resolveInside(root, reportPath)

  if (!fileExists(absolute)) {
    return 'missing'
  }

  const report = readEvidenceReportState(readText(absolute))

  if (!report.complete || !report.verdict) {
    return 'incomplete'
  }

  if (report.defects.length > 0) {
    return 'fail'
  }
  return report.verdict
}

function planReferenceFrom(
  references: readonly InvocationReference[],
): InvocationReference | undefined {
  return references.find(
    (ref) =>
      ref.path.includes('/plan/') ||
      ref.path.includes('plan-') ||
      ref.description.toLowerCase().includes('plan'),
  )
}

function fileDigest(
  root: string,
  relativePath: string | undefined,
): string | null {
  if (!relativePath) {
    return null
  }

  try {
    const absolute = resolveInside(root, relativePath)

    if (!fileExists(absolute)) {
      return null
    }

    return sha256(readText(absolute))
  } catch {
    return null
  }
}

function loadPriorStageInvocation(
  root: string,
  state: RunState,
  stageSlug: string,
): Invocation | undefined {
  const layout = resolveRunLayout(root, state.run_id)
  const candidates = [...state.stage_history]
    .reverse()
    .filter((entry) => entry.stage === stageSlug)

  for (const entry of candidates) {
    const jsonPath = layout.invocation(entry.invocation_id, '.json').relative

    if (!fileExists(resolveInside(root, jsonPath))) {
      continue
    }

    try {
      const { invocation: record } = readInvocationRecord(
        root,
        state,
        entry.invocation_id,
      )

      if (
        record.evidence_workers?.length ||
        record.evidence_worker_skips?.some(
          (skip) => skip.run_when === 'reused_artifact',
        )
      ) {
        return record
      }
    } catch {
      continue
    }
  }

  return undefined
}

/**
 * Find any healthy running delegated worker handles for `stageSlug` so
 * preparation and recording never launch a duplicate writer while one runs.
 */
export function activeInFlightRoleHandles(
  root: string,
  state: RunState,
  stageSlug: string,
  targetInvocationId?: string,
): Map<string, string> {
  const active = new Map<string, string>()
  const records = state.delegated_workers ?? []

  if (records.length === 0) {
    return active
  }

  const stageInvocationIds = new Set(
    state.stage_history
      .filter((entry) => entry.stage === stageSlug)
      .map((entry) => entry.invocation_id),
  )

  if (state.current_invocation && state.current_stage === stageSlug) {
    stageInvocationIds.add(state.current_invocation.id)
  }

  if (targetInvocationId) {
    stageInvocationIds.add(targetInvocationId)
  }

  const index = readIndex(root)

  for (const record of records) {
    if (
      !stageInvocationIds.has(record.invocation_id) ||
      !record.role ||
      record.role === 'worker'
    ) {
      continue
    }

    const canonical = resolveCanonicalId(index, record.handle) ?? record.handle
    const agent = findAgent(index, canonical)

    if (agent && agent.status === 'running' && !agent.stop) {
      active.set(record.role, canonical)
    }
  }

  return active
}

export interface EvidenceWorkerReuseResult {
  workers: StageEvidenceWorkerDefinition[]
  skips: EvidenceWorkerSkip[]
  reusedReferences: InvocationReference[]
  decision: StageDispatchDecision
}

/**
 * Resolve reusable prior evidence reports and healthy in-flight handles when
 * preparing a retry/re-entry of a source stage with parallel evidence workers
 * (such as `implement` joining `implement` + `test-author`).
 */
export function resolveReusablePriorEvidenceWorkers(
  root: string,
  state: RunState,
  stage: StageDefinition,
  scheduledWorkers: StageEvidenceWorkerDefinition[],
  currentReferences: readonly InvocationReference[],
): EvidenceWorkerReuseResult {
  if (scheduledWorkers.length === 0) {
    return {
      workers: [],
      skips: [],
      reusedReferences: [],
      decision: {
        action: 'full_stage_dispatch',
        roles_to_dispatch: [],
        reused_roles: [],
        in_flight_roles: [],
        reused_checks: [],
        approval_required: false,
        rationale: 'No evidence workers scheduled.',
      },
    }
  }

  // Verify stages always inspect the current workspace diff/fingerprint; their
  // carry-forward is governed by scopedReturnForStage + VERIFY-001 rather than
  // producer-report reuse. Only reuse producer workers on source stages (e.g.
  // `implement` retrying after a join-only mismatch or operator feedback).
  if (stage.workspace_policy !== 'source_allowed') {
    return {
      workers: scheduledWorkers,
      skips: [],
      reusedReferences: [],
      decision: {
        action: 'full_stage_dispatch',
        roles_to_dispatch: scheduledWorkers.map((w) => w.role),
        reused_roles: [],
        in_flight_roles: [],
        reused_checks: [],
        approval_required: false,
        rationale: 'Read-only evidence workers follow stage-specific scoping.',
      },
    }
  }

  const latestPrior = loadPriorStageInvocation(root, state, stage.slug)
  const inFlightHandles = activeInFlightRoleHandles(root, state, stage.slug)

  if (!latestPrior && inFlightHandles.size === 0) {
    return {
      workers: scheduledWorkers,
      skips: [],
      reusedReferences: [],
      decision: {
        action: 'full_stage_dispatch',
        roles_to_dispatch: scheduledWorkers.map((w) => w.role),
        reused_roles: [],
        in_flight_roles: [],
        reused_checks: [],
        approval_required: false,
        rationale: 'First attempt of stage; dispatching all scheduled workers.',
      },
    }
  }

  const feedbackList = state.operator_feedback ?? []
  const latestFeedback = feedbackList[feedbackList.length - 1]
  const directive = classifyDispatchDirective(
    latestFeedback?.to_stage === stage.slug ? latestFeedback.note : undefined,
  )

  const currentPlanRef = planReferenceFrom(currentReferences)
  const priorPlanRef = latestPrior
    ? planReferenceFrom(latestPrior.inputs.references)
    : undefined

  const currentPlanDigest =
    state.approved_plan?.sha256 ?? fileDigest(root, currentPlanRef?.path)
  const priorPlanDigest = fileDigest(root, priorPlanRef?.path)
  const planDigestMatches =
    Boolean(currentPlanDigest) &&
    Boolean(priorPlanDigest) &&
    currentPlanDigest === priorPlanDigest

  const artifacts: EvidenceArtifactState[] = scheduledWorkers.map((worker) => {
    const priorWorker = latestPrior?.evidence_workers?.find(
      (entry) => entry.role === worker.role,
    )
    const inFlightAgentId = inFlightHandles.get(worker.role)
    const previousSkip = latestPrior?.evidence_worker_skips?.find(
      (skip) =>
        skip.role === worker.role && skip.run_when === 'reused_artifact',
    )

    const reportPath = priorWorker
      ? (evidenceWorkerAttempts(priorWorker).at(-1)?.evidence_path ?? null)
      : (previousSkip?.evidence_path ?? null)
    const status = reportPath
      ? inspectEvidenceReportStatus(root, reportPath)
      : 'missing'

    return {
      role: worker.role,
      persona: worker.persona,
      report_path: reportPath,
      status,
      plan_digest_matches: planDigestMatches,
      in_flight: inFlightAgentId !== undefined,
      ...(inFlightAgentId ? { agent_id: inFlightAgentId } : {}),
    }
  })

  const decision = evaluateStageDispatchDecision({
    stage: stage.slug,
    scheduled_roles: scheduledWorkers.map((w) => w.role),
    artifacts,
    plan_digest_changed: Boolean(latestPrior) && !planDigestMatches,
    material_contract_change: directive === 'material_contract_change',
    directive,
  })

  if (decision.action === 'route_to_plan') {
    return {
      workers: [],
      skips: [],
      reusedReferences: [],
      decision,
    }
  }

  const dispatchSet = new Set(decision.roles_to_dispatch)
  const remainingWorkers = scheduledWorkers.filter((worker) =>
    dispatchSet.has(worker.role),
  )
  const skips: EvidenceWorkerSkip[] = []
  const reusedReferences: InvocationReference[] = []

  for (const reused of decision.reused_roles) {
    const matching = scheduledWorkers.find((w) => w.role === reused.role)

    skips.push({
      role: reused.role,
      persona: matching?.persona ?? reused.role,
      run_when: 'reused_artifact',
      evidence_path: reused.report_path,
      reason: reused.reason,
    })
    reusedReferences.push({
      path: reused.report_path,
      description:
        `Reused complete passing ${reused.role} report from prior ${stage.slug} ` +
        'attempt against the unchanged ratified plan',
      retrieval: 'required',
    })
  }

  for (const inFlight of decision.in_flight_roles) {
    const matching = scheduledWorkers.find((w) => w.role === inFlight.role)

    skips.push({
      role: inFlight.role,
      persona: matching?.persona ?? inFlight.role,
      run_when: 'in_flight_handle',
      reason: inFlight.reason,
    })
  }

  return {
    workers: remainingWorkers,
    skips,
    reusedReferences,
    decision,
  }
}

// Check before provisioning or issuing a card, including the first visit.
// Forwarding the directive to plan consumes it even on a bare reapproval.
export function routeMaterialChange(
  root: string,
  state: RunState,
  stage: StageDefinition,
): boolean {
  const note = state.operator_feedback?.at(-1)

  if (
    state.workflow_slug !== 'standard' ||
    !['preflight', 'implement'].includes(stage.slug) ||
    note?.to_stage !== 'implement' ||
    classifyDispatchDirective(note.note) !== 'material_contract_change'
  ) {
    return false
  }
  recordOperatorFeedback(
    root,
    state,
    stage,
    'plan',
    'revise',
    note.note,
    note.source,
  )
  applyTransition(root, state, stage, 'failure', {
    overrideTarget: 'plan',
    operatorDirected: true,
  })
  persistRun(root, state, 'plan_amendment_requested', { reason: note.note })
  return true
}
