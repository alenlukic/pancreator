import { assertNoForegroundGoal } from './foreground-custody.js'
/** Phase F: trusted, foreground prescribed/adaptive goal proof adapter.
 * No agent-facing dispatch, host qualification or publication authority. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import {
  loadProjectConfig,
  readInstallationIdentity,
} from '../project-config/resolve.js'
import { resolveExistingWorktree } from '../worktrees.js'
import { resolveRoots } from '../workspace/roots.js'
import { loadStagePrompt, loadWorkflow } from '../workflow.js'
import { activeAttempt, readSupervision } from '../supervision/store.js'
import { potentialTestPath, selectChanges } from './change-scope.js'
import {
  captureGoalSnapshot,
  assessGoal,
  goalReceipt,
  receiptCurrent,
} from './inputs.js'
import { criterionDigest, replayGoal, supports } from './model.js'
import { appendGoalEvents, readGoal } from './store.js'
import { resolveGoalObligations } from './checks.js'
import type {
  GoalActor,
  GoalChange,
  GoalCriterion,
  GoalEvidence,
  GoalObligation,
  GoalReceipt,
  GoalRecord,
  GoalSnapshot,
  RoutedPilotSpec,
} from './types.js'
import type { WorkflowDefinition, StageDefinition } from '../types.js'

export interface RoutedBinding {
  goalId: string
  workspace: string
  leadId: string
}
export type RoutedAction = 'admit' | 'observe' | 'record' | 'accept'
/** Only a qualified harness-side provider may supply these facts. The provider
 * must bind real identities, target rules, test discovery, validator results,
 * custody and authority. This interface is not a capability grant. */
export interface RoutedBoundary {
  authorize(
    action: RoutedAction,
    actor: GoalActor,
    binding: RoutedBinding,
  ): boolean
  exclusive(): boolean
  inputFiles(): Record<string, string>
  /** Actual authors across personas, and target-discovered tests at base/current.
   * Return null when attribution or policy classification is unavailable. */
  inspectChanges(selection: ReturnType<typeof selectChanges>): {
    authors: string[]
    testPaths: string[]
    rules: { obligation: GoalObligation; trigger?: string }[]
    triggers: string[]
  } | null
  /** Verify actual current evidence, not a worker's assertion or process exit. */
  verifyEvidence(evidence: GoalEvidence, binding: RoutedBinding): boolean
  /** Verify the original stage receipt against actual validated stage output,
   * required data, policy-bound validators and permitted workspace effects. */
  verifyStage(receipt: StageProof, binding: RoutedBinding): boolean
}

export interface StageProof {
  goalId: string
  workflowDigest: string
  stage: string
  assignmentId: string
  attemptId: string
  producer: GoalActor
  before: GoalSnapshot
  after: GoalSnapshot
  outcome: 'success' | 'failure' | 'blocked'
  validationErrors: string[]
  criteria: {
    id: string
    result: 'pass' | 'fail' | 'gap'
    command?: string
    receipt: GoalReceipt
  }[]
}

/** Compile only the linear success path; unsupported graphs stay on v10 from
 * inception. Self-retries are not automatically executed. Checkpoints, workers,
 * entry gates, composition and release effects need their own qualified adapters. */
export function compilePrescribed(
  root: string,
  workflow: WorkflowDefinition,
  criterionId: string,
) {
  const stages: StageDefinition[] = []
  const seen = new Set<string>()
  let next = workflow.start_stage

  while (next !== 'succeeded') {
    const stage = workflow.stages.find((s) => s.slug === next)
    invariant(
      stage &&
        !seen.has(next) &&
        ['operator', 'next_stage'].includes(stage.gate) &&
        !stage.entry_gate &&
        !stage.evidence_workers?.length &&
        !stage.persona_by_verdict &&
        !stage.checkpoint &&
        !stage.scoped_return &&
        stage.workspace_policy !== 'release_metadata_only' &&
        ['paused', 'failed', stage.slug].includes(stage.transitions.failure) &&
        ['paused', 'failed'].includes(stage.transitions.blocked),
      `Prescribed adapter unsupported for ${workflow.slug}/${next}; use compatible workflow`,
    )
    seen.add(next)
    stages.push(stage)
    next = stage.transitions.success
  }

  invariant(
    stages.length > 0 && stages.length === workflow.stages.length,
    'Unsupported prescribed branch',
  )
  const pinned = {
    ...workflow,
    stages: stages.map((stage) => ({
      ...stage,
      prompt: loadStagePrompt(root, stage),
    })),
  }
  const digest = sha256(pinned)
  const obligations: GoalObligation[] = []
  const historical: string[] = []

  for (const [index, stage] of stages.entries()) {
    const predecessor = obligations.at(-1)
    const step: GoalObligation = {
      id: `stage:${stage.slug}`,
      criterionId,
      kind: 'step',
      source: `${workflow.slug}@${digest}`,
      requirement: stage.slug,
      after: predecessor === undefined ? [] : [predecessor.id],
    }
    obligations.push(step)

    if (stage.gate === 'operator') {
      obligations.push({
        ...step,
        id: `approval:${stage.slug}`,
        kind: 'approval',
        requirement: `approve:${stage.slug}`,
        after: [step.id],
      })
    }

    // Only earlier stage/approval proofs are historical. The final stage and
    // final gate still require proof on the actual current snapshot.
    if (index < stages.length - 1) {
      historical.push(
        ...obligations
          .slice(stage.gate === 'operator' ? -2 : -1)
          .map((o) => o.id),
      )
    }
  }
  return {
    spec: {
      name: workflow.slug,
      digest,
      obligations,
      historical,
      definition: pinned,
    },
    stages: pinned.stages,
  }
}

/** Existing test/check mutations conservatively require review in this pilot.
 * No general security/migration category is ratified here; the trusted provider
 * must reject unclassified scope and preserve all explicit review rules. */
export function changeReviewObligations(
  selection: ReturnType<typeof selectChanges>,
  testPaths: readonly string[],
  criteria: GoalCriterion[],
  checkConfigChanged = false,
): GoalObligation[] {
  const tests = new Set(testPaths)
  const sensitive =
    checkConfigChanged ||
    selection.changes.some(
      (change) =>
        change.before !== null &&
        (tests.has(change.path) ||
          potentialTestPath(change.path) ||
          /(?:^|\/)(?:repository-checks(?:\.[^/]+)?\.json|package\.json|pyproject\.toml|\.github\/workflows\/[^/]+|bin\/(?:check|lint|run-tests))$/u.test(
            change.path,
          )),
    )
  return sensitive
    ? criteria.map((c) => ({
        id: `review:checks:${c.id}`,
        criterionId: c.id,
        kind: 'review',
        source: 'Phase F conservative pilot: existing test or check change',
        requirement: 'test-and-check-integrity',
        after: [],
      }))
    : []
}

export class RoutedGoal {
  private readonly roots
  private readonly binding: RoutedBinding
  private readonly lead: GoalActor
  private readonly harness: GoalActor = {
    id: 'phase-f-harness',
    role: 'harness',
  }
  constructor(
    private readonly installation: string,
    private readonly id: string,
    leadId: string,
    private readonly boundary: RoutedBoundary,
    worktree?: string,
  ) {
    const identity = readInstallationIdentity(installation)
    invariant(
      identity?.installation_mode && identity.workspace_root,
      'Unresolved routed installation identity',
    )
    this.roots = resolveRoots({
      installation_root: installation,
      workspace_root:
        worktree === undefined
          ? identity.workspace_root
          : resolveExistingWorktree(installation, worktree).path,
      state_root:
        loadProjectConfig(installation).state_root ?? '.pancreator/runtime',
    })
    this.binding = { goalId: id, workspace: this.roots.workspace_root, leadId }
    this.lead = { id: leadId, role: 'lead' }
  }
  private authorize(action: RoutedAction, actor = this.lead) {
    invariant(
      this.boundary.authorize(action, actor, this.binding) === true,
      `Routed ${action} denied`,
    )
  }
  private exclusive<T>(work: () => T): T {
    invariant(this.boundary.exclusive(), 'Routed custody unknown')
    const lock = path.join(
      this.roots.state_root,
      `direct-${sha256(this.roots.workspace_root)}.lock`,
    )
    mkdirSync(lock)

    try {
      assertNoForegroundGoal(this.roots.state_root, this.roots.workspace_root)
      invariant(
        this.boundary.exclusive() &&
          !activeAttempt(
            readSupervision(this.roots.state_root, this.roots.workspace_root),
          ),
        'Workspace has unresolved owner',
      )
      return work()
    } finally {
      if (this.boundary.exclusive()) {
        rmdirSync(lock)
      }
    }
  }
  private snapshot() {
    return captureGoalSnapshot(
      this.installation,
      this.roots.workspace_root,
      this.roots.workspace_id,
      this.boundary.inputFiles(),
    )
  }
  private append(
    record: GoalRecord,
    changes: { actor: GoalActor; change: GoalChange }[],
  ) {
    return appendGoalEvents(
      this.roots.state_root,
      this.id,
      changes.map(({ actor, change }, i) => ({
        id: randomUUID(),
        expectedRevision: record.events.length + i,
        actor,
        at: new Date().toISOString(),
        change,
      })),
    )
  }
  private read() {
    const record = readGoal(this.roots.state_root, this.id)
    const view = replayGoal(record)
    invariant(
      view.routedPilot?.leadId === this.lead.id &&
        view.snapshot.workspaceRoot === this.roots.workspace_root &&
        view.snapshot.workspaceId === this.roots.workspace_id,
      'Routed goal identity mismatch',
    )
    return record
  }
  create(
    operatorId: string,
    request: string,
    constraints: string[],
    criteria: GoalCriterion[],
    workflow?: { name: string; criterionId: string },
  ) {
    return this.exclusive(() => {
      const operator: GoalActor = { id: operatorId, role: 'operator' }
      this.authorize('admit', operator)
      const snapshot = this.snapshot()
      const selected = selectChanges(this.roots.workspace_root, {
        kind: 'dirty',
        base: snapshot.revision,
      })
      invariant(
        selected.changes.length === 0 &&
          selected.fingerprint === snapshot.fingerprint,
        'Routed pilot requires a clean admission baseline',
      )
      const spec: RoutedPilotSpec = {
        leadId: this.lead.id,
        comparisonBase: snapshot.revision,
        ...(workflow
          ? {
              workflow: compilePrescribed(
                this.installation,
                loadWorkflow(this.installation, workflow.name),
                workflow.criterionId,
              ).spec,
            }
          : {}),
      }
      const record = this.append(
        {
          format: 'pancreator-goal',
          formatVersion: 3,
          id: this.id,
          events: [],
        },
        [
          {
            actor: operator,
            change: {
              type: 'create',
              request,
              constraints,
              criteria,
              snapshot,
              routedPilot: spec,
            },
          },
        ],
      )
      return this.reconcile(record)
    })
  }
  private reconcile(record: GoalRecord) {
    this.authorize('observe')
    const view = replayGoal(record)
    const snapshot = this.snapshot()
    const routedPilot = view.routedPilot
    invariant(routedPilot !== undefined, 'Missing routed pilot')
    const selected = selectChanges(this.roots.workspace_root, {
      kind: 'dirty',
      base: routedPilot.comparisonBase,
    })
    invariant(
      selected.head === snapshot.revision &&
        selected.fingerprint === snapshot.fingerprint,
      'Change scope moved',
    )
    const first = record.events[0]
    invariant(
      first !== undefined && first.change.type === 'create',
      'Missing routed admission',
    )
    const initial = first.change
    const checkConfigChanged =
      snapshot.inputs.repositoryChecks !==
      initial.snapshot.inputs.repositoryChecks
    const inspection = this.boundary.inspectChanges(selected)
    invariant(
      inspection &&
        Array.isArray(inspection.authors) &&
        Array.isArray(inspection.testPaths) &&
        ((selected.changes.length === 0 && !checkConfigChanged) ||
          inspection.authors.length > 0),
      'Actual author or review scope unavailable',
    )
    const authors = [
      ...new Set([...view.authors, ...inspection.authors]),
    ].sort()
    const obligations = resolveGoalObligations(
      inspection.rules,
      inspection.triggers,
      changeReviewObligations(
        selected,
        inspection.testPaths,
        view.criteria,
        checkConfigChanged,
      ),
    )
    const scope = {
      snapshot,
      digest: sha256(selected),
      paths: selected.changes.map((c) => c.path),
      authors,
      obligations,
    }
    const changes: { actor: GoalActor; change: GoalChange }[] = []

    if (sha256(snapshot) !== sha256(view.snapshot)) {
      changes.push({
        actor: this.harness,
        change: {
          type: 'snapshot',
          snapshot,
          reason: 'Reconcile actual selected tree and bound inputs',
        },
      })
    }

    if (sha256(scope) !== sha256(view.reviewScope ?? null)) {
      changes.push({
        actor: this.harness,
        change: { type: 'review_scope', scope },
      })
    }
    invariant(
      this.boundary.exclusive() && sha256(this.snapshot()) === sha256(snapshot),
      'Routed scope changed during inspection',
    )
    return changes.length ? this.append(record, changes) : record
  }
  resume() {
    return this.exclusive(() => {
      const record = this.reconcile(this.read())
      const view = replayGoal(record)
      return { record, view, assessment: assessGoal(record, this.snapshot()) }
    })
  }
  private current(expected: number) {
    const record = this.reconcile(this.read())
    invariant(
      record.events.length === expected,
      'Stale routed view; reconcile before continuing',
    )
    return record
  }
  /** Bind the verdict to an authenticated stage provider and immutable proof.
   * No stage is launched here; an unqualified provider cannot admit work. */
  recordStage(expected: number, receiptPath: string) {
    return this.exclusive(() => {
      this.authorize('record', this.harness)
      const prior = this.read()
      invariant(prior.events.length === expected, 'Stale routed view')
      const old = replayGoal(prior)
      const receipt = goalReceipt(receiptPath)
      const bytes = readFileSync(receipt.path)
      invariant(sha256(bytes) === receipt.digest, 'Stage receipt moved')
      const proof = JSON.parse(bytes.toString('utf8')) as StageProof
      const workflow = old.routedPilot?.workflow
      invariant(
        workflow &&
          proof.goalId === this.id &&
          proof.workflowDigest === workflow.digest &&
          sha256(proof.before) === sha256(old.snapshot) &&
          this.boundary.verifyStage(proof, this.binding) === true,
        'Unverified or mismatched stage receipt',
      )
      const stage = workflow.definition.stages.find(
        (s) => s.slug === proof.stage,
      )
      const obligation = old.obligations.get(`stage:${proof.stage}`)
      invariant(
        stage &&
          obligation &&
          proof.outcome === 'success' &&
          proof.validationErrors.length === 0 &&
          new Set(proof.criteria.map((c) => c.id)).size ===
            proof.criteria.length,
        'Stage did not produce a validated success',
      )
      invariant(
        stage.workspace_policy === 'source_allowed' ||
          sha256(proof.before) === sha256(proof.after),
        'Read-only or runtime-only stage changed bound inputs',
      )
      invariant(
        ![...old.evidence.values()].some(
          ({ fact }) =>
            fact.kind === 'step' &&
            fact.attemptId === proof.attemptId &&
            fact.assignmentId === proof.assignmentId,
        ),
        'Stage attempt already recorded',
      )
      const hard = stage.criteria.filter((c) => c.hard !== false)
      invariant(
        hard.every((c) =>
          proof.criteria.some(
            (p) =>
              p.id === c.id &&
              p.result === 'pass' &&
              p.command === c.command &&
              goalReceipt(p.receipt.path).digest === p.receipt.digest,
          ),
        ),
        'Required stage criteria lack actual matching proof',
      )
      invariant(
        sha256(proof.after) === sha256(this.snapshot()),
        'Stage proof is stale',
      )
      const record = this.reconcile(prior)
      const view = replayGoal(record)
      invariant(
        assessGoal(record, view.snapshot).missingReceipts.length === 0,
        'Historical receipt missing; reconcile before continuing',
      )
      invariant(
        !supports(view, obligation) &&
          obligation.after.every((id) => {
            const predecessor = view.obligations.get(id)
            return predecessor !== undefined && supports(view, predecessor)
          }),
        'Prescribed predecessor proof missing or stage already complete',
      )
      const fact: GoalEvidence = {
        id: randomUUID(),
        criterionId: obligation.criterionId,
        obligationId: obligation.id,
        assignmentId: proof.assignmentId,
        attemptId: proof.attemptId,
        producer: proof.producer,
        snapshot: view.snapshot,
        criterionDigest: criterionDigest(view, obligation.criterionId),
        receipt,
        supportingReceipts: proof.criteria
          .filter((c) => c.result === 'pass')
          .map((c) => c.receipt),
        kind: 'step',
        result: 'pass',
        requirement: obligation.requirement,
        coverageComplete: true,
        explanation:
          'Validated stage result with matching required criterion receipts',
      }
      return this.append(record, [
        { actor: this.harness, change: { type: 'evidence', evidence: fact } },
      ])
    })
  }
  recordEvidence(expected: number, evidence: GoalEvidence) {
    return this.exclusive(() => {
      invariant(
        evidence.kind !== 'step',
        'Use validated stage receipt for prescribed step',
      )
      const actor =
        evidence.kind === 'approval' ? evidence.producer : this.harness
      this.authorize('record', actor)
      const record = this.current(expected)
      const view = replayGoal(record)
      invariant(
        (evidence.supportingReceipts ?? []).every(receiptCurrent),
        'Supporting receipt missing',
      )
      invariant(
        sha256(evidence.snapshot) === sha256(view.snapshot) &&
          goalReceipt(evidence.receipt.path).digest ===
            evidence.receipt.digest &&
          this.boundary.verifyEvidence(evidence, this.binding) === true,
        'Unverified or stale evidence',
      )

      if (evidence.kind === 'approval') {
        invariant(
          assessGoal(record, view.snapshot).missingReceipts.length === 0,
          'Historical receipt missing; approval cannot continue',
        )
      }

      // Require live identity of the independent reviewer as well as provenance.
      if (evidence.kind === 'review') {
        this.authorize('record', evidence.producer)
      }
      return this.append(record, [
        { actor, change: { type: 'evidence', evidence } },
      ])
    })
  }
  switchRoute(
    expected: number,
    route: 'direct' | 'prescribed',
    reason: string,
  ) {
    return this.exclusive(() => {
      this.authorize('observe')
      const record = this.current(expected)
      const workflow = replayGoal(record).routedPilot?.workflow
      invariant(
        route === 'direct' || workflow,
        'Prescribed route needs a pinned operator admission',
      )
      return this.append(record, [
        {
          actor: this.lead,
          change: {
            type: 'route',
            route,
            name: workflow?.name ?? 'adaptive',
            reason,
            obligations:
              route === 'prescribed' && workflow ? workflow.obligations : [],
          },
        },
      ])
    })
  }
  accept(expected: number) {
    return this.exclusive(() => {
      this.authorize('accept')
      const record = this.current(expected)
      const snapshot = this.snapshot()
      invariant(
        assessGoal(record, snapshot).accepted,
        'Current goal proof incomplete',
      )
      return this.append(record, [
        {
          actor: this.lead,
          change: {
            type: 'accept',
            snapshot,
            reason:
              'Current scoped proof and all retained obligations satisfied',
          },
        },
      ])
    })
  }
}
