/**
 * The goal view that replay builds, the shape checks for recorded facts, and
 * the rules that decide which evidence is current and what it supports.
 */
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import type {
  DirectPilotSpec,
  ForegroundGoalSpec,
  GoalActor,
  GoalCriterion,
  GoalEvidence,
  GoalEvent,
  GoalFinding,
  GoalObligation,
  GoalRepair,
  GoalReviewScope,
  RoutedPilotSpec,
  GoalSnapshot,
  GoalTask,
} from './types.js'

export function requireFact(
  condition: unknown,
  message: string,
): asserts condition {
  invariant(condition, message, { code: 'INVALID_GOAL_FACT' })
}

export function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function digest(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
}

export function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(text) &&
    new Set(value).size === value.length
  )
}

export function actorValid(actor: GoalActor): boolean {
  return (
    !!actor &&
    text(actor.id) &&
    ['operator', 'lead', 'worker', 'harness', 'reviewer'].includes(actor.role)
  )
}

export function snapshotValid(snapshot: GoalSnapshot): boolean {
  return (
    !!snapshot &&
    text(snapshot.workspaceId) &&
    text(snapshot.workspaceRoot) &&
    text(snapshot.revision) &&
    digest(snapshot.fingerprint) &&
    !!snapshot.inputs &&
    typeof snapshot.inputs === 'object' &&
    !Array.isArray(snapshot.inputs) &&
    Object.keys(snapshot.inputs).length > 0 &&
    Object.entries(snapshot.inputs).every(
      ([key, value]) => text(key) && digest(value),
    )
  )
}

export function criteriaValid(criteria: GoalCriterion[]): boolean {
  return (
    Array.isArray(criteria) &&
    criteria.length > 0 &&
    criteria.every(
      (c) =>
        !!c &&
        text(c.id) &&
        text(c.description) &&
        text(c.source) &&
        typeof c.inferred === 'boolean' &&
        (!c.inferred || text(c.rationale)),
    ) &&
    new Set(criteria.map((c) => c.id)).size === criteria.length
  )
}

export interface GoalView {
  revision: number
  objectiveRevision: number
  request: string
  constraints: string[]
  criteria: GoalCriterion[]
  snapshot: GoalSnapshot
  route: 'direct' | 'prescribed'
  obligations: Map<string, GoalObligation>
  evidence: Map<string, { fact: GoalEvidence; event: GoalEvent }>
  findings: Map<string, { fact: GoalFinding; event: GoalEvent }>
  repairs: Map<string, { fact: GoalRepair; event: GoalEvent }>
  /** Criteria changed at each objective revision, for authorized amendments. */
  amendments: Map<number, string[]>
  amendmentEvents: Map<number, GoalEvent>
  directPilot?: DirectPilotSpec
  foreground?: ForegroundGoalSpec
  foregroundState?: 'active' | 'paused' | 'canceled' | 'accepted'
  routedPilot?: RoutedPilotSpec
  reviewScope?: GoalReviewScope
  authors: Set<string>
  tasks: Map<string, GoalTask>
  acceptance: GoalEvent | null
}

/** Constraints are global. Changing one conservatively invalidates all proof. */
export function criterionDigest(view: GoalView, id: string): string {
  const criterion = view.criteria.find((c) => c.id === id)
  requireFact(criterion, `Unknown criterion ${id}`)
  // An A -> B -> A revision must not resurrect the original proof.
  const revisions = [...view.amendments]
    .filter(([, ids]) => ids.includes(id))
    .map(([revision]) => revision)
  return sha256({ criterion, constraints: view.constraints, revisions })
}

export function sameWorkspace(a: GoalSnapshot, b: GoalSnapshot): boolean {
  return a.workspaceId === b.workspaceId && a.workspaceRoot === b.workspaceRoot
}

export function isCurrent(
  view: GoalView,
  fact: Pick<GoalEvidence, 'criterionId' | 'snapshot' | 'criterionDigest'>,
): boolean {
  return (
    view.criteria.some((c) => c.id === fact.criterionId) &&
    sha256(fact.snapshot) === sha256(view.snapshot) &&
    fact.criterionDigest === criterionDigest(view, fact.criterionId)
  )
}

export function isPass(fact: GoalEvidence): boolean {
  return (
    fact.result === 'pass' &&
    fact.coverageComplete &&
    (fact.kind !== 'check' ||
      (fact.exitCode === 0 && fact.structuredErrors?.length === 0))
  )
}

export function receiptValid(receipt: {
  path: string
  digest: string
}): boolean {
  return !!receipt && text(receipt.path) && digest(receipt.digest)
}

/** Only an attributed correction can retire conflicting evidence. A correction
 * is not itself proof unless it independently satisfies all pass requirements. */
export function activeEvidence(
  view: GoalView,
): { fact: GoalEvidence; event: GoalEvent }[] {
  const current = [...view.evidence.values()].filter(
    ({ fact }) =>
      isCurrent(view, fact) &&
      (fact.kind !== 'review' || !view.routedPilot || sameAuthors(view, fact)),
  )

  // An open goal has one runner, so its latest result for a requirement is the
  // current one. A check that failed on a missing dependency can then pass
  // after the repair, although no tracked file moved.
  if (view.foreground?.baseline) {
    return [
      ...new Map(
        current.map((entry) => [
          `${entry.fact.criterionId}\0${entry.fact.requirement}`,
          entry,
        ]),
      ).values(),
    ]
  }

  const corrected = new Set(current.flatMap(({ fact }) => fact.corrects ?? []))
  return current.filter(({ fact }) => !corrected.has(fact.id))
}

export function sameAuthors(view: GoalView, fact: GoalEvidence): boolean {
  return (
    !!view.reviewScope &&
    !view.authors.has(fact.producer.id) &&
    sha256([...(fact.authors ?? [])].sort()) ===
      sha256([...view.authors].sort())
  )
}

export function supports(
  view: GoalView,
  obligation: GoalObligation,
  before = Infinity,
): boolean {
  const historical = view.routedPilot?.workflow?.historical.includes(
    obligation.id,
  )
  const source = historical
    ? [...view.evidence.values()].filter(
        ({ fact }) =>
          fact.criterionDigest === criterionDigest(view, fact.criterionId) &&
          sameWorkspace(view.snapshot, fact.snapshot),
      )
    : activeEvidence(view)
  const corrected = new Set(source.flatMap(({ fact }) => fact.corrects ?? []))
  const relevant = source.filter(
    ({ fact, event }) =>
      !corrected.has(fact.id) &&
      fact.obligationId === obligation.id &&
      event.expectedRevision < before,
  )

  if (relevant.some(({ fact }) => !isPass(fact))) {
    return false
  }

  return relevant.some(
    ({ fact, event }) =>
      isPass(fact) &&
      (!fact.approvalOf ||
        (() => {
          const approved = view.evidence.get(fact.approvalOf)
          return (
            !!approved &&
            isPass(approved.fact) &&
            approved.event.expectedRevision < event.expectedRevision &&
            sha256(approved.fact.snapshot) === sha256(fact.snapshot) &&
            ![...view.evidence.values()].some(({ fact: later }) =>
              later.corrects?.includes(approved.fact.id),
            )
          )
        })()) &&
      obligation.after.every((id) => {
        const predecessor = view.obligations.get(id)
        return predecessor
          ? supports(view, predecessor, event.expectedRevision)
          : false
      }),
  )
}
