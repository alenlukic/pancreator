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
  GoalRecord,
  GoalRepair,
  GoalReviewScope,
  RoutedPilotSpec,
  GoalSnapshot,
  GoalTask,
} from './types.js'

function requireFact(condition: unknown, message: string): asserts condition {
  invariant(condition, message, { code: 'INVALID_GOAL_FACT' })
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function digest(value: unknown): boolean {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
}

function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(text) &&
    new Set(value).size === value.length
  )
}

function actorValid(actor: GoalActor): boolean {
  return (
    !!actor &&
    text(actor.id) &&
    ['operator', 'lead', 'worker', 'harness', 'reviewer'].includes(actor.role)
  )
}

function snapshotValid(snapshot: GoalSnapshot): boolean {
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

function criteriaValid(criteria: GoalCriterion[]): boolean {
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

function sameWorkspace(a: GoalSnapshot, b: GoalSnapshot): boolean {
  return a.workspaceId === b.workspaceId && a.workspaceRoot === b.workspaceRoot
}

function isCurrent(
  view: GoalView,
  fact: Pick<GoalEvidence, 'criterionId' | 'snapshot' | 'criterionDigest'>,
): boolean {
  return (
    view.criteria.some((c) => c.id === fact.criterionId) &&
    sha256(fact.snapshot) === sha256(view.snapshot) &&
    fact.criterionDigest === criterionDigest(view, fact.criterionId)
  )
}

function isPass(fact: GoalEvidence): boolean {
  return (
    fact.result === 'pass' &&
    fact.coverageComplete &&
    (fact.kind !== 'check' ||
      (fact.exitCode === 0 && fact.structuredErrors?.length === 0))
  )
}

function receiptValid(receipt: { path: string; digest: string }): boolean {
  return !!receipt && text(receipt.path) && digest(receipt.digest)
}

function lead(event: GoalEvent): void {
  requireFact(
    event.actor.role === 'lead' ||
      event.actor.role === 'operator' ||
      event.actor.role === 'harness',
    'Goal decision requires responsible lead, operator, or harness',
  )
}

function addObligations(view: GoalView, obligations: GoalObligation[]): void {
  requireFact(Array.isArray(obligations), 'Obligations must be an array')

  for (const obligation of obligations) {
    requireFact(
      !!obligation &&
        text(obligation.id) &&
        text(obligation.source) &&
        text(obligation.requirement) &&
        ['check', 'review', 'approval', 'step'].includes(obligation.kind) &&
        strings(obligation.after) &&
        view.criteria.some((c) => c.id === obligation.criterionId),
      'Invalid obligation',
    )
    const old = view.obligations.get(obligation.id)
    requireFact(
      !old || sha256(old) === sha256(obligation),
      `Cannot weaken or replace obligation ${obligation.id}`,
    )
    view.obligations.set(obligation.id, obligation)
  }

  const visit = (id: string, ancestors: Set<string>): void => {
    requireFact(!ancestors.has(id), `Obligation cycle at ${id}`)
    const obligation = view.obligations.get(id)
    requireFact(obligation, `Unknown predecessor ${id}`)

    for (const predecessor of obligation.after) {
      visit(predecessor, new Set([...ancestors, id]))
    }
  }

  for (const id of view.obligations.keys()) {
    visit(id, new Set())
  }
}

/** Only an attributed correction can retire conflicting evidence. A correction
 * is not itself proof unless it independently satisfies all pass requirements. */
function activeEvidence(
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

function sameAuthors(view: GoalView, fact: GoalEvidence): boolean {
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

function addEvidence(
  view: GoalView,
  event: GoalEvent,
  fact: GoalEvidence,
): void {
  requireFact(
    !!fact &&
      text(fact.id) &&
      !view.evidence.has(fact.id) &&
      view.criteria.some((c) => c.id === fact.criterionId) &&
      text(fact.assignmentId) &&
      text(fact.attemptId) &&
      actorValid(fact.producer) &&
      snapshotValid(fact.snapshot) &&
      sameWorkspace(view.snapshot, fact.snapshot) &&
      digest(fact.criterionDigest) &&
      receiptValid(fact.receipt) &&
      ['check', 'review', 'approval', 'step', 'observation'].includes(
        fact.kind,
      ) &&
      ['pass', 'fail', 'gap', 'warning', 'skip', 'silence'].includes(
        fact.result,
      ) &&
      text(fact.requirement) &&
      typeof fact.coverageComplete === 'boolean' &&
      text(fact.explanation),
    'Invalid or duplicate evidence',
  )
  // Store late/stale reports, but they can never close current proof.
  lead(event)

  if (fact.supportingReceipts !== undefined) {
    requireFact(
      Array.isArray(fact.supportingReceipts) &&
        fact.supportingReceipts.every(receiptValid),
      'Invalid supporting receipts',
    )
  }

  if (view.routedPilot && (fact.kind === 'step' || fact.kind === 'approval')) {
    requireFact(
      isCurrent(view, fact),
      'Prescribed step and approval must be current when recorded',
    )
  }

  if (fact.kind === 'check') {
    requireFact(
      (Number.isInteger(fact.exitCode) ||
        (fact.exitCode === undefined &&
          ['gap', 'silence', 'skip', 'fail'].includes(fact.result))) &&
        Array.isArray(fact.structuredErrors) &&
        fact.structuredErrors.every(text),
      'Check evidence must include exit status and structured diagnostics',
    )
  }

  if (fact.kind === 'review') {
    requireFact(
      fact.producer.role === 'reviewer' &&
        strings(fact.authors) &&
        fact.authors.length > 0 &&
        !fact.authors.includes(fact.producer.id),
      'Review must be independent of all authors',
    )
  }

  if (fact.kind === 'review' && view.routedPilot) {
    const reviewScope = view.reviewScope
    requireFact(
      isCurrent(view, fact) &&
        sameAuthors(view, fact) &&
        !!reviewScope &&
        sha256(reviewScope.snapshot) === sha256(view.snapshot),
      'Review requires the actual current author scope',
    )
  }

  if (fact.kind === 'approval') {
    requireFact(
      fact.producer.role === 'operator' &&
        event.actor.role === 'operator' &&
        event.actor.id === fact.producer.id,
      'Approval requires the operator',
    )
  }

  if (fact.obligationId !== undefined) {
    const obligation = view.obligations.get(fact.obligationId)
    requireFact(
      obligation &&
        obligation.criterionId === fact.criterionId &&
        obligation.kind === fact.kind &&
        obligation.requirement === fact.requirement,
      'Evidence does not match obligation',
    )

    if (
      view.routedPilot &&
      fact.kind === 'approval' &&
      view.routedPilot.workflow?.obligations.some((o) => o.id === obligation.id)
    ) {
      const approved =
        fact.approvalOf && view.evidence.get(fact.approvalOf)?.fact
      requireFact(
        approved &&
          approved.kind === 'step' &&
          isPass(approved) &&
          isCurrent(view, approved) &&
          obligation.after.includes(approved.obligationId ?? '') &&
          fact.supportingReceipts?.some(
            (receipt) => sha256(receipt) === sha256(approved.receipt),
          ),
        'Approval must bind the exact current stage proof',
      )
    }

    if (isPass(fact) && isCurrent(view, fact)) {
      requireFact(
        obligation.after.every((id) => {
          const predecessor = view.obligations.get(id)
          return predecessor ? supports(view, predecessor) : false
        }),
        'Prescribed predecessor proof is missing',
      )
    }
  } else {
    requireFact(
      fact.kind === 'observation',
      'Mandatory proof must identify an obligation',
    )
  }

  if (fact.corrects !== undefined) {
    requireFact(
      strings(fact.corrects) &&
        fact.corrects.length > 0 &&
        isCurrent(view, fact),
      'Corrections require current attributed evidence',
    )

    for (const id of fact.corrects) {
      const prior = view.evidence.get(id)?.fact
      requireFact(
        prior &&
          prior.criterionId === fact.criterionId &&
          prior.obligationId === fact.obligationId &&
          prior.requirement === fact.requirement &&
          prior.receipt.digest !== fact.receipt.digest &&
          (prior.producer.id !== fact.producer.id ||
            (['gap', 'skip', 'silence'].includes(prior.result) &&
              isPass(fact))),
        'Correction requires independent corroboration of the same claim',
      )
    }
  }

  if (fact.verifiesFindings !== undefined) {
    requireFact(
      strings(fact.verifiesFindings) &&
        fact.verifiesFindings.every(
          (id) => view.findings.get(id)?.fact.criterionId === fact.criterionId,
        ),
      'Repair proof must identify known findings for this criterion',
    )
  }

  view.evidence.set(fact.id, { fact, event })
}

function revise(
  view: GoalView,
  event: GoalEvent,
  constraints: string[],
  criteria: GoalCriterion[],
  reason: string,
): void {
  lead(event)
  requireFact(
    text(reason) && strings(constraints) && criteriaValid(criteria),
    'Invalid objective revision',
  )

  const changedConstraints = sha256(constraints) !== sha256(view.constraints)
  const affected = new Set<string>()

  for (const old of view.criteria) {
    const replacement = criteria.find((c) => c.id === old.id)

    if (
      changedConstraints ||
      !replacement ||
      sha256(old) !== sha256(replacement)
    ) {
      affected.add(old.id)
    }
    requireFact(
      replacement ||
        (![...view.obligations.values()].some(
          (o) => o.criterionId === old.id,
        ) &&
          ![...view.findings.values()].some(
            (f) => f.fact.criterionId === old.id,
          )),
      `Cannot remove criterion with triggered obligations or findings: ${old.id}`,
    )
  }

  const additions = criteria.filter(
    (c) => !view.criteria.some((old) => old.id === c.id),
  )

  if (event.actor.role !== 'operator') {
    requireFact(
      !changedConstraints &&
        affected.size === 0 &&
        additions.every((c) => c.inferred),
      'Material objective changes require operator authority',
    )
  }

  additions.forEach((c) => affected.add(c.id))
  requireFact(affected.size > 0, 'Objective revision changes nothing')
  view.objectiveRevision++
  view.amendments.set(view.objectiveRevision, [...affected])
  view.amendmentEvents.set(view.objectiveRevision, event)
  view.criteria = criteria
  view.constraints = constraints
}

function addFinding(view: GoalView, event: GoalEvent, fact: GoalFinding): void {
  lead(event)
  requireFact(
    !!fact &&
      text(fact.id) &&
      !view.findings.has(fact.id) &&
      view.criteria.some((c) => c.id === fact.criterionId) &&
      ['minor', 'major', 'blocker'].includes(fact.severity) &&
      ['product', 'plan'].includes(fact.kind) &&
      text(fact.assignmentId) &&
      text(fact.attemptId) &&
      actorValid(fact.producer) &&
      snapshotValid(fact.snapshot) &&
      sameWorkspace(view.snapshot, fact.snapshot) &&
      digest(fact.criterionDigest) &&
      text(fact.statement) &&
      receiptValid(fact.receipt) &&
      text(fact.causeKey),
    'Invalid or duplicate finding',
  )
  view.findings.set(fact.id, { fact, event })
}

function addRepair(view: GoalView, event: GoalEvent, repair: GoalRepair): void {
  lead(event)
  const finding = view.findings.get(repair?.findingId)
  requireFact(
    !!repair &&
      text(repair.id) &&
      !view.repairs.has(repair.id) &&
      finding &&
      text(repair.cause) &&
      text(repair.action) &&
      ['same_process', 'changed_process'].includes(repair.strategy) &&
      strings(repair.proofIds) &&
      repair.proofIds.length > 0,
    'Every repair requires finding, cause, action and proof',
  )

  const previous = [...view.repairs.values()].filter(
    (r) =>
      view.findings.get(r.fact.findingId)?.fact.causeKey ===
        finding.fact.causeKey &&
      r.event.expectedRevision < finding.event.expectedRevision,
  )

  if (previous.length > 0) {
    requireFact(
      repair.strategy === 'changed_process' && text(repair.causalChange),
      'Recurring cause requires changed causal inputs or process',
    )
  }

  if (finding.fact.kind === 'plan') {
    const amendmentEvent =
      repair.amendmentRevision === undefined
        ? undefined
        : view.amendmentEvents.get(repair.amendmentRevision)
    requireFact(
      repair.amendmentRevision !== undefined &&
        view.amendments
          .get(repair.amendmentRevision)
          ?.includes(finding.fact.criterionId) &&
        repair.amendmentRevision <= view.objectiveRevision &&
        amendmentEvent?.actor.role === 'operator' &&
        amendmentEvent.expectedRevision > finding.event.expectedRevision,
      'Plan repair requires an authorized amendment of the affected criterion',
    )
  }

  for (const id of repair.proofIds) {
    const evidence = view.evidence.get(id)
    requireFact(
      evidence &&
        evidence.event.expectedRevision > finding.event.expectedRevision &&
        evidence.fact.criterionId === finding.fact.criterionId &&
        evidence.fact.verifiesFindings?.includes(finding.fact.id) &&
        ['check', 'review', 'observation'].includes(evidence.fact.kind) &&
        isCurrent(view, evidence.fact) &&
        isPass(evidence.fact) &&
        activeEvidence(view).some((e) => e.fact.id === id),
      'Repair requires fresh current passing proof for its finding',
    )
  }

  view.repairs.set(repair.id, { fact: repair, event })
}

function updateTask(view: GoalView, event: GoalEvent, task: GoalTask): void {
  requireFact(
    !!task &&
      event.actor.role === 'lead' &&
      task.owner === event.actor.id &&
      text(task.id) &&
      text(task.description) &&
      text(task.reason) &&
      task.objectiveRevision === view.objectiveRevision &&
      strings(task.criterionIds) &&
      task.criterionIds.length > 0 &&
      task.criterionIds.every((id) => view.criteria.some((c) => c.id === id)) &&
      strings(task.dependsOn) &&
      task.dependsOn.every((id) => view.tasks.has(id)) &&
      ['pending', 'active', 'done', 'blocked', 'retired'].includes(task.state),
    'Invalid direct task or owner',
  )

  const prior = view.tasks.get(task.id)
  requireFact(
    !prior || prior.owner === task.owner,
    'Task owner cannot be replaced',
  )
  requireFact(prior || task.state === 'pending', 'New tasks must start pending')

  const visit = (id: string, seen: Set<string>): void => {
    requireFact(!seen.has(id), 'Task dependency cycle')

    const node = id === task.id ? task : view.tasks.get(id)

    for (const dependency of node?.dependsOn ?? []) {
      visit(dependency, new Set([...seen, id]))
    }
  }

  visit(task.id, new Set())

  if (task.state === 'active' || task.state === 'done') {
    requireFact(
      task.dependsOn.every((id) => {
        const dependency = view.tasks.get(id)
        return (
          dependency?.state === 'done' &&
          dependency.objectiveRevision === view.objectiveRevision
        )
      }),
      'Task dependencies are not current and done',
    )
  }

  if (task.state === 'done') {
    requireFact(
      prior?.state === 'active' &&
        prior.objectiveRevision === view.objectiveRevision,
      'Task must be current and active before completion',
    )
  }

  view.tasks.set(task.id, task)
}

/** Replay is the sole reader; no cached verdict or mutable projection is authoritative. */
export function replayGoal(record: GoalRecord): GoalView {
  requireFact(
    record?.format === 'pancreator-goal' &&
      [1, 2, 3, 4].includes(record.formatVersion) &&
      text(record.id) &&
      Array.isArray(record.events) &&
      record.events.length > 0,
    'Unknown or invalid goal record format',
  )

  const first = record.events[0]
  requireFact(first?.change?.type === 'create', 'Missing goal creation')

  const { request, constraints, criteria, snapshot } = first.change
  requireFact(
    first.actor?.role === 'operator' &&
      text(request) &&
      strings(constraints) &&
      criteriaValid(criteria) &&
      snapshotValid(snapshot),
    'Invalid goal creation',
  )

  const pilot = first.change.directPilot
  const routed = first.change.routedPilot
  const workflow = routed?.workflow
  requireFact(
    record.formatVersion !== 2
      ? pilot === undefined
      : !!pilot &&
          text(pilot.leadId) &&
          Array.isArray(pilot.guides) &&
          pilot.guides.length === criteria.length &&
          pilot.guides.every(
            (guide) =>
              !!guide &&
              text(guide.path) &&
              text(guide.criterionId) &&
              digest(guide.beforeDigest) &&
              digest(guide.afterDigest) &&
              guide.beforeDigest !== guide.afterDigest &&
              criteria.some((criterion) => criterion.id === guide.criterionId),
          ) &&
          new Set(pilot.guides.map((guide) => guide.path)).size ===
            pilot.guides.length &&
          new Set(pilot.guides.map((guide) => guide.criterionId)).size ===
            pilot.guides.length,
    'Invalid direct pilot format or bound guide specification',
  )
  requireFact(
    record.formatVersion !== 3
      ? routed === undefined
      : !!routed &&
          text(routed.leadId) &&
          text(routed.comparisonBase) &&
          routed.comparisonBase === snapshot.revision &&
          (!workflow ||
            (text(workflow.name) &&
              digest(workflow.digest) &&
              Array.isArray(workflow.obligations) &&
              workflow.obligations.some((o) => o.kind === 'step') &&
              sha256(workflow.definition) === workflow.digest &&
              workflow.definition.slug === workflow.name &&
              strings(workflow.historical) &&
              workflow.historical.every((id) =>
                workflow.obligations.some(
                  (o) => o.id === id && ['step', 'approval'].includes(o.kind),
                ),
              ))),
    'Invalid routed pilot format or workflow binding',
  )

  const foreground = first.change.foreground
  requireFact(
    record.formatVersion !== 4
      ? foreground === undefined
      : !!foreground &&
          strings(foreground.paths) &&
          (foreground.paths.length > 0 || !!foreground.baseline) &&
          Array.isArray(foreground.proof) &&
          foreground.proof.length === criteria.length &&
          new Set(foreground.proof.map((p) => p.criterionId)).size ===
            criteria.length &&
          foreground.proof.every(
            (p) =>
              criteria.some((c) => c.id === p.criterionId) &&
              strings(p.profiles) &&
              (p.profiles.length > 0 || !!p.file || !!foreground.baseline) &&
              (!p.file ||
                (foreground.paths.includes(p.file.path) &&
                  text(p.file.contains))),
          ),
    'Invalid foreground goal proof specification',
  )

  const view: GoalView = {
    revision: 0,
    objectiveRevision: 1,
    request,
    constraints,
    criteria,
    snapshot,
    route: routed?.workflow ? 'prescribed' : 'direct',
    obligations: new Map(),
    evidence: new Map(),
    findings: new Map(),
    repairs: new Map(),
    amendments: new Map(),
    amendmentEvents: new Map(),
    ...(pilot ? { directPilot: pilot } : {}),
    ...(foreground ? { foreground, foregroundState: 'active' as const } : {}),
    ...(routed ? { routedPilot: routed } : {}),
    authors: new Set(),
    tasks: new Map(),
    acceptance: null,
  }

  if (routed?.workflow) {
    addObligations(view, routed.workflow.obligations)
  }

  const eventIds = new Set<string>()

  for (const event of record.events) {
    requireFact(
      !!event &&
        text(event.id) &&
        !eventIds.has(event.id) &&
        event.expectedRevision === view.revision &&
        actorValid(event.actor) &&
        text(event.at) &&
        Number.isFinite(Date.parse(event.at)) &&
        !!event.change,
      'Invalid event identity or revision',
    )

    if (view.routedPilot && event.actor.role === 'lead') {
      requireFact(
        event.actor.id === view.routedPilot.leadId,
        'Unbound routed goal lead',
      )
    }

    eventIds.add(event.id)
    const change = event.change

    if (view.foreground && view.foregroundState !== 'active') {
      requireFact(
        change.type === 'foreground_state' && view.foregroundState === 'paused',
        'Foreground goal is not active',
      )
    }

    switch (change.type) {
      case 'create':
        requireFact(view.revision === 0, 'Duplicate goal creation')
        break
      case 'revise':
        requireFact(
          !view.directPilot && !view.routedPilot && !view.foreground,
          'Pilot scope changes require new operator admission',
        )
        revise(view, event, change.constraints, change.criteria, change.reason)
        break
      case 'snapshot':
        lead(event)
        requireFact(
          snapshotValid(change.snapshot) &&
            sameWorkspace(view.snapshot, change.snapshot) &&
            text(change.reason),
          'Snapshot must retain workspace identity',
        )
        view.snapshot = change.snapshot
        break
      case 'route':
        requireFact(
          (!view.directPilot && !view.foreground) || change.route === 'direct',
          'Direct pilot cannot switch to prescribed route',
        )
        lead(event)
        requireFact(
          ['direct', 'prescribed'].includes(change.route) &&
            text(change.name) &&
            text(change.reason) &&
            Array.isArray(change.obligations) &&
            (change.route !== 'prescribed' ||
              change.obligations.some((o) => o.kind === 'step')),
          'Invalid route or missing prescribed steps',
        )
        addObligations(view, change.obligations)
        view.route = change.route
        break
      case 'obligate':
        lead(event)
        addObligations(view, change.obligations)
        break
      case 'review_scope': {
        const scope = change.scope
        requireFact(
          view.routedPilot &&
            event.actor.role === 'harness' &&
            !!scope &&
            snapshotValid(scope.snapshot) &&
            sha256(scope.snapshot) === sha256(view.snapshot) &&
            digest(scope.digest) &&
            strings(scope.paths) &&
            strings(scope.authors) &&
            (scope.paths.length === 0 || scope.authors.length > 0) &&
            [...view.authors].every((author) => scope.authors.includes(author)),
          'Review scope requires current trusted change and cumulative author evidence',
        )
        addObligations(view, scope.obligations)
        view.reviewScope = scope
        view.authors = new Set(scope.authors)
        break
      }
      case 'task':
        requireFact(
          (view.directPilot && view.directPilot.leadId === event.actor.id) ||
            (view.foreground && event.actor.id === `foreground:${record.id}`),
          'Task requires bound direct pilot lead',
        )
        updateTask(view, event, change.task)
        break
      case 'evidence':
        addEvidence(view, event, change.evidence)
        break
      case 'finding':
        addFinding(view, event, change.finding)
        break
      case 'repair':
        addRepair(view, event, change.repair)
        break
      case 'accept':
        requireFact(
          event.actor.role === 'lead' || event.actor.role === 'operator',
          'Acceptance requires the responsible lead or operator',
        )
        requireFact(
          text(change.reason) &&
            sha256(change.snapshot) === sha256(view.snapshot) &&
            evaluateGoal(view).accepted,
          'Acceptance requires complete current criterion proof',
        )
        view.acceptance = event

        if (view.foreground) {
          view.foregroundState = 'accepted'
        }

        break
      case 'foreground_state':
        requireFact(
          view.foreground &&
            event.actor.role === 'operator' &&
            text(change.reason) &&
            ((view.foregroundState === 'active' &&
              ['paused', 'canceled'].includes(change.state)) ||
              (view.foregroundState === 'paused' &&
                ['active', 'canceled'].includes(change.state))),
          'Invalid foreground lifecycle transition',
        )
        view.foregroundState = change.state
        break
      default:
        requireFact(false, 'Unknown goal event type')
    }

    view.revision++
  }

  return view
}

export interface CriterionDecision {
  criterionId: string
  status: 'met' | 'open' | 'defect'
  missingObligations: string[]
  findings: string[]
  staleFindings: string[]
  evidence: string[]
}

/** Route-independent acceptance. No success inferred from task or process exit. */
export function evaluateGoal(view: GoalView): {
  accepted: boolean
  criteria: CriterionDecision[]
} {
  const active = activeEvidence(view)
  const criteria = view.criteria.map((criterion): CriterionDecision => {
    const relevant = active.filter(
      ({ fact }) => fact.criterionId === criterion.id,
    )
    const missingObligations = [...view.obligations.values()]
      .filter((o) => o.criterionId === criterion.id && !supports(view, o))
      .map((o) => o.id)
      .sort()
    const unresolvedFindings = [...view.findings.values()].filter(
      ({ fact }) =>
        fact.criterionId === criterion.id &&
        ![...view.repairs.values()].some(
          (r) =>
            r.fact.findingId === fact.id &&
            r.fact.proofIds.every((id) =>
              relevant.some((e) => e.fact.id === id && isPass(e.fact)),
            ),
        ),
    )
    const findings = unresolvedFindings
      .filter(
        ({ fact }) =>
          isCurrent(view, fact) &&
          ![...view.repairs.values()].some((r) => r.fact.findingId === fact.id),
      )
      .map((f) => f.fact.id)
      .sort()

    const staleFindings = unresolvedFindings
      .filter((f) => !findings.includes(f.fact.id))
      .map((f) => f.fact.id)
      .sort()
    const pilotGuide = view.directPilot?.guides.find(
      (guide) => guide.criterionId === criterion.id,
    )
    const declaredProof = view.foreground?.proof.find(
      (p) => p.criterionId === criterion.id,
    )
    const fileProof = declaredProof?.file

    for (const profile of declaredProof?.profiles ?? []) {
      if (
        ![...view.obligations.values()].some(
          (o) =>
            o.criterionId === criterion.id &&
            o.kind === 'check' &&
            o.requirement === profile &&
            supports(view, o),
        )
      ) {
        const id = `check:${criterion.id}:${profile}`

        if (!missingObligations.includes(id)) {
          missingObligations.push(id)
        }
      }
    }

    const missingFileProof =
      !!fileProof &&
      !relevant.some(
        ({ fact }) =>
          fact.kind === 'observation' &&
          fact.requirement === `file:${fileProof.path}` &&
          isPass(fact),
      )
    const missingGuideProof =
      !!pilotGuide &&
      !relevant.some(
        ({ fact }) =>
          fact.kind === 'observation' &&
          fact.requirement === `guide:${pilotGuide.path}` &&
          isPass(fact),
      )
    const unresolved = relevant.some(({ fact }) => !isPass(fact))
    const status = findings.length
      ? 'defect'
      : missingFileProof ||
          missingGuideProof ||
          missingObligations.length ||
          staleFindings.length ||
          unresolved ||
          !relevant.some(
            ({ fact }) =>
              isPass(fact) &&
              ['check', 'review', 'observation'].includes(fact.kind),
          )
        ? 'open'
        : 'met'
    return {
      criterionId: criterion.id,
      status,
      missingObligations,
      findings,
      staleFindings,
      evidence: relevant.map((e) => e.fact.id),
    }
  })
  return {
    accepted:
      (!view.routedPilot ||
        (!!view.reviewScope &&
          sha256(view.reviewScope.snapshot) === sha256(view.snapshot))) &&
      criteria.every((c) => c.status === 'met') &&
      [...view.tasks.values()].every(
        (task) =>
          task.state === 'retired' ||
          (task.state === 'done' &&
            task.objectiveRevision === view.objectiveRevision),
      ),
    criteria,
  }
}

/** Counts do not imply an operator stop; evidence gaps do not imply defects. */
export function recoveryFor(
  view: GoalView,
  criterionId: string,
  hardStop?: string,
): {
  action: 'stop' | 'repair' | 'rediagnose' | 'refresh' | 'continue'
  reason: string
} {
  if (hardStop?.trim()) {
    return { action: 'stop', reason: hardStop }
  }

  const decision = evaluateGoal(view).criteria.find(
    (c) => c.criterionId === criterionId,
  )
  requireFact(decision, `Unknown criterion ${criterionId}`)

  if (decision.findings.length) {
    const findings = decision.findings.flatMap((id) => {
      const finding = view.findings.get(id)
      return finding ? [finding.fact] : []
    })
    const recurrence = findings.some((f) =>
      [...view.repairs.values()].some((r) => {
        const recorded = view.findings.get(f.id)
        return (
          view.findings.get(r.fact.findingId)?.fact.causeKey === f.causeKey &&
          recorded !== undefined &&
          r.event.expectedRevision < recorded.event.expectedRevision
        )
      }),
    )

    if (findings.some((f) => f.kind === 'plan')) {
      return {
        action: 'stop',
        reason:
          'Plan defect requires authorized amendment of the affected objective before repair',
      }
    }

    return {
      action: recurrence ? 'rediagnose' : 'repair',
      reason: findings.map((f) => f.statement).join('; '),
    }
  }

  if (decision.status !== 'met') {
    return {
      action: 'refresh',
      reason:
        'Current verified proof or a specific diagnosed defect is missing',
    }
  }

  return { action: 'continue', reason: 'Current criterion proof is complete' }
}
