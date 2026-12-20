import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestTempDirectory } from '../temp.js'
import { sha256 } from '../../src/lib/io.js'
import {
  assessGoal,
  classifyCheckReceipt,
  goalReceipt,
} from '../../src/lib/goals/inputs.js'
import {
  criterionDigest,
  evaluateGoal,
  recoveryFor,
  replayGoal,
} from '../../src/lib/goals/model.js'
import { decodeGoalAcceptance } from '../../src/lib/goals/report.js'
import { appendGoalEvents, readGoal } from '../../src/lib/goals/store.js'
import type {
  GoalActor,
  GoalChange,
  GoalCriterion,
  GoalEvent,
  GoalEvidence,
  GoalFinding,
  GoalObligation,
  GoalSnapshot,
} from '../../src/lib/goals/types.js'

const operator: GoalActor = { id: 'operator', role: 'operator' }
const lead: GoalActor = { id: 'lead', role: 'lead' }
const harness: GoalActor = { id: 'harness', role: 'harness' }
const criterion: GoalCriterion = {
  id: 'C1',
  description: 'Preserve output',
  source: 'operator request',
  inferred: false,
}
const criterion2: GoalCriterion = {
  id: 'C2',
  description: 'Improve throughput',
  source: 'operator request',
  inferred: false,
}
const check: GoalObligation = {
  id: 'check',
  criterionId: 'C1',
  kind: 'check',
  requirement: 'fast',
  source: 'repository check profile',
  after: [],
}
const step: GoalObligation = {
  id: 'step',
  criterionId: 'C1',
  kind: 'step',
  requirement: 'implement',
  source: 'prescribed workflow',
  after: [],
}

function fixture(
  t: { after: (f: () => void) => void },
  criteria = [criterion],
) {
  const root = createTestTempDirectory('goal-record-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const snapshot: GoalSnapshot = {
    workspaceId: 'workspace-1',
    workspaceRoot: root,
    revision: 'git-head',
    fingerprint: sha256('dirty inputs'),
    inputs: { repositoryChecks: sha256('checks'), parent: sha256('parent') },
  }
  let serial = 0
  const event = (
    expectedRevision: number,
    change: GoalChange,
    actor = lead,
  ): GoalEvent => ({
    id: `event-${++serial}`,
    expectedRevision,
    actor,
    at: '2026-12-16T00:00:00Z',
    change,
  })
  const initial = event(
    0,
    {
      type: 'create',
      request: 'Improve import',
      constraints: ['No interface drift'],
      criteria,
      snapshot,
    },
    operator,
  )

  let record = appendGoalEvents(root, 'goal', [initial])
  const view = () => replayGoal(record)
  const add = (change: GoalChange, actor = lead) => {
    const next = event(record.events.length, change, actor)
    record = appendGoalEvents(root, 'goal', [next])
    return next
  }
  const receipt = (id: string) => {
    const file = path.join(root, `receipt-${id}`)
    writeFileSync(file, `actual evidence ${id}`)
    return goalReceipt(file)
  }
  const evidence = (
    id: string,
    fields: Partial<GoalEvidence> = {},
  ): GoalEvidence => ({
    id,
    criterionId: 'C1',
    assignmentId: 'assignment',
    attemptId: 'attempt',
    producer: harness,
    snapshot: view().snapshot,
    criterionDigest: criterionDigest(view(), fields.criterionId ?? 'C1'),
    receipt: receipt(id),
    kind: 'check',
    obligationId: 'check',
    result: 'pass',
    requirement: 'fast',
    coverageComplete: true,
    exitCode: 0,
    structuredErrors: [],
    explanation: 'Inspected actual result and coverage',
    ...fields,
  })
  const finding = (
    id: string,
    fields: Partial<GoalFinding> = {},
  ): GoalFinding => ({
    id,
    criterionId: 'C1',
    severity: 'major',
    kind: 'product',
    causeKey: id,
    statement: `Defect ${id}`,
    receipt: receipt(id),
    assignmentId: 'assignment',
    attemptId: 'attempt',
    producer: lead,
    snapshot: view().snapshot,
    criterionDigest: criterionDigest(view(), 'C1'),
    ...fields,
  })
  return {
    root,
    snapshot,
    initial,
    event,
    add,
    view,
    evidence,
    finding,
    receipt,
    record: () => record,
  }
}

test('goal record persists, deduplicates exact replay, rejects stale/conflicting writes and unknown format', (t) => {
  const f = fixture(t)
  const e = f.add({ type: 'obligate', obligations: [check] })
  assert.deepEqual(appendGoalEvents(f.root, 'goal', [f.initial, e]), f.record())
  assert.throws(
    () => appendGoalEvents(f.root, 'goal', [{ ...e, actor: operator }]),
    /Conflicting replay/u,
  )
  assert.throws(
    () =>
      appendGoalEvents(f.root, 'goal', [
        f.event(1, { type: 'obligate', obligations: [] }),
      ]),
    /Stale goal revision/u,
  )
  const file = path.join(f.root, 'goals', 'goal.json')
  const lock = `${file}.lock`
  mkdirSync(lock)
  assert.throws(() => appendGoalEvents(f.root, 'goal', [e]), /reservation/u)
  rmSync(lock, { recursive: true })
  assert.deepEqual(readGoal(f.root, 'goal'), f.record())
  writeFileSync(file, JSON.stringify({ ...f.record(), formatVersion: 2 }))
  const bytes = readFileSync(file)
  assert.throws(() => readGoal(f.root, 'goal'), /format/u)
  assert.throws(() => appendGoalEvents(f.root, 'goal', [e]), /format/u)
  assert.deepEqual(readFileSync(file), bytes)
  assert.throws(() => readGoal(f.root, '../goal'), /Invalid goal ID/u)
})

test('obligations survive route changes; identical facts yield identical acceptance, and prescribed order binds', (t) => {
  const f = fixture(t)
  f.add({ type: 'obligate', obligations: [check, step] })
  const after = { ...check, id: 'after', after: ['step'] }
  f.add({
    type: 'route',
    route: 'prescribed',
    name: 'standard',
    reason: 'explicit route',
    obligations: [step, after],
  })
  assert.throws(
    () =>
      f.add({
        type: 'evidence',
        evidence: f.evidence('early', { obligationId: 'after' }),
      }),
    /predecessor/u,
  )
  f.add({
    type: 'evidence',
    evidence: f.evidence('step-proof', {
      kind: 'step',
      obligationId: 'step',
      requirement: 'implement',
    }),
  })
  f.add({ type: 'evidence', evidence: f.evidence('pass') })
  f.add({
    type: 'evidence',
    evidence: f.evidence('after-pass', { obligationId: 'after' }),
  })
  const prescribed = evaluateGoal(f.view())
  assert.equal(prescribed.accepted, true)
  f.add({
    type: 'route',
    route: 'direct',
    name: 'adaptive',
    reason: 'switch route',
    obligations: [],
  })
  assert.deepEqual(evaluateGoal(f.view()), prescribed)
  assert.throws(
    () =>
      f.add({
        type: 'obligate',
        obligations: [{ ...check, requirement: 'weaker' }],
      }),
    /Cannot weaken/u,
  )
})

test('green exit with structured error or missing coverage never passes; independent correction retains original', (t) => {
  const f = fixture(t)
  f.add({ type: 'obligate', obligations: [check] })
  f.add({
    type: 'evidence',
    evidence: f.evidence('green', { structuredErrors: ['test failed'] }),
  })
  assert.equal(evaluateGoal(f.view()).criteria[0].status, 'open')
  assert.equal(recoveryFor(f.view(), 'C1').action, 'refresh')
  f.add({
    type: 'evidence',
    evidence: f.evidence('omitted', { coverageComplete: false }),
  })
  assert.throws(
    () =>
      f.add({
        type: 'evidence',
        evidence: f.evidence('self-correction', { corrects: ['green'] }),
      }),
    /independent/u,
  )
  f.add({
    type: 'evidence',
    evidence: f.evidence('independent', {
      producer: lead,
      corrects: ['green', 'omitted'],
    }),
  })
  assert.equal(f.view().evidence.size, 3)
  assert.equal(assessGoal(readGoal(f.root, 'goal'), f.snapshot).accepted, true)
  const independent = f.view().evidence.get('independent')
  assert.ok(independent)
  writeFileSync(independent.fact.receipt.path, 'different bytes')
  assert.equal(assessGoal(f.record(), f.snapshot).accepted, false)
})

test('parent/check config or dirty snapshot drift holds proof without inventing a repair; wrong workspace fails', (t) => {
  const f = fixture(t)
  f.add({ type: 'obligate', obligations: [check] })
  f.add({ type: 'evidence', evidence: f.evidence('pass') })
  const moved = {
    ...f.snapshot,
    inputs: { ...f.snapshot.inputs, parent: sha256('changed parent') },
  }
  assert.equal(assessGoal(f.record(), moved).accepted, false)
  assert.throws(
    () => assessGoal(f.record(), { ...moved, workspaceRoot: '/decoy' }),
    /different workspace/u,
  )
  f.add({ type: 'snapshot', snapshot: moved, reason: 'Parent changed' })
  assert.equal(recoveryFor(f.view(), 'C1').action, 'refresh')
  f.add({
    type: 'evidence',
    evidence: f.evidence('late', { snapshot: f.snapshot }),
  })
  assert.equal(evaluateGoal(f.view()).accepted, false)
  f.add({ type: 'evidence', evidence: f.evidence('fresh') })
  assert.equal(evaluateGoal(f.view()).accepted, true)
  assert.equal(classifyCheckReceipt(f.snapshot, moved, null), 'workspace_moved')
  assert.equal(classifyCheckReceipt(null, moved, null), 'uncacheable')
  assert.equal(classifyCheckReceipt(moved, moved, null), 'receipt_missing')
})

test('objective changes require operator; unaffected criterion proof survives, reverted criterion cannot resurrect proof', (t) => {
  const f = fixture(t, [criterion, criterion2])
  f.add({ type: 'obligate', obligations: [check] })
  f.add({ type: 'evidence', evidence: f.evidence('pass') })
  f.add({
    type: 'evidence',
    evidence: f.evidence('second', {
      kind: 'observation',
      criterionId: 'C2',
      obligationId: undefined,
      requirement: 'measure throughput',
    }),
  })
  const changed = { ...criterion, description: 'Preserve output and ordering' }
  const revision: GoalChange = {
    type: 'revise',
    reason: 'Changed objective',
    constraints: ['No interface drift'],
    criteria: [changed, criterion2],
  }
  assert.throws(() => f.add(revision), /operator authority/u)
  f.add(revision, operator)
  assert.deepEqual(
    evaluateGoal(f.view()).criteria.map((c) => c.status),
    ['open', 'met'],
  )
  f.add({ ...revision, criteria: [criterion, criterion2] }, operator)
  assert.equal(evaluateGoal(f.view()).criteria[0].status, 'open')
  assert.equal(f.view().request, 'Improve import')
})

test('three defects remain three regardless of reporter grouping; plan error retains authority requirement', (t) => {
  const a = fixture(t)
  const b = fixture(t)
  const ids = ['one', 'two', 'three']

  for (const [index, id] of ids.entries()) {
    a.add({
      type: 'finding',
      finding: a.finding(id, {
        kind: index === 2 ? 'plan' : 'product',
        severity: index === 2 ? 'blocker' : 'major',
        receipt: a.receipt('shared'),
      }),
    })
    b.add({
      type: 'finding',
      finding: b.finding(id, {
        kind: index === 2 ? 'plan' : 'product',
        severity: index === 2 ? 'blocker' : 'major',
      }),
    })
  }
  assert.deepEqual(evaluateGoal(a.view()), evaluateGoal(b.view()))
  assert.deepEqual(evaluateGoal(a.view()).criteria[0].findings, ids.sort())
  assert.equal(recoveryFor(a.view(), 'C1').action, 'stop')
})

test('first repair requires cause, action and fresh proof; recurrence demands causal change, not count-based pause', (t) => {
  const f = fixture(t)
  f.add({ type: 'obligate', obligations: [check] })
  f.add({
    type: 'finding',
    finding: f.finding('initial', { causeKey: 'same-cause' }),
  })
  const repair = {
    id: 'repair',
    findingId: 'initial',
    cause: 'bad boundary',
    action: 'fix boundary',
    strategy: 'same_process' as const,
    proofIds: ['proof'],
  }
  assert.throws(
    () => f.add({ type: 'repair', repair: { ...repair, cause: '' } }),
    /cause/u,
  )
  assert.throws(() => f.add({ type: 'repair', repair }), /fresh/u)
  f.add({
    type: 'evidence',
    evidence: f.evidence('proof', { verifiesFindings: ['initial'] }),
  })
  f.add({ type: 'repair', repair })
  assert.equal(evaluateGoal(f.view()).accepted, true)
  f.add({ type: 'finding', finding: f.finding('other') })
  assert.equal(recoveryFor(f.view(), 'C1').action, 'repair')
  f.add({
    type: 'finding',
    finding: f.finding('again', { causeKey: 'same-cause' }),
  })
  assert.equal(recoveryFor(f.view(), 'C1').action, 'rediagnose')
  f.add({
    type: 'evidence',
    evidence: f.evidence('proof2', { verifiesFindings: ['again'] }),
  })
  assert.throws(
    () =>
      f.add({
        type: 'repair',
        repair: {
          ...repair,
          id: 'repair2',
          findingId: 'again',
          proofIds: ['proof2'],
        },
      }),
    /Recurring cause/u,
  )
  f.add({
    type: 'repair',
    repair: {
      ...repair,
      id: 'repair2',
      findingId: 'again',
      proofIds: ['proof2'],
      strategy: 'changed_process',
      causalChange: 'use representative input',
    },
  })
  assert.deepEqual(evaluateGoal(f.view()).criteria[0].findings, ['other'])
})

test('nested and flat reports retain gaps and reject conflicting layouts', () => {
  const rows = [
    { id: 'C1', result: 'evidence_unavailable', gap_reason: 'no receipt' },
  ]
  const flat = decodeGoalAcceptance({ data: { acceptance_results: rows } })
  const nested = decodeGoalAcceptance({
    data: { verify: { acceptance_results: rows } },
  })
  assert.deepEqual(flat, nested)
  assert.equal(flat[0].result, 'gap')
  assert.throws(
    () =>
      decodeGoalAcceptance({
        data: {
          acceptance_results: rows,
          verify: { acceptance_results: [{ id: 'C1', result: 'pass' }] },
        },
      }),
    /Conflicting/u,
  )
})

test('plan repair requires a later operator amendment, and cannot substitute for an independent review', (t) => {
  const f = fixture(t)
  const review: GoalObligation = {
    ...check,
    id: 'review',
    kind: 'review',
    requirement: 'independent review',
  }
  f.add({ type: 'obligate', obligations: [check, review] })
  f.add({
    type: 'finding',
    finding: f.finding('plan', { kind: 'plan', severity: 'blocker' }),
  })
  f.add({ type: 'evidence', evidence: f.evidence('old') })
  const repair = {
    id: 'plan-repair',
    findingId: 'plan',
    cause: 'wrong objective',
    action: 'amend plan',
    strategy: 'same_process' as const,
    proofIds: ['old'],
    amendmentRevision: 1,
  }
  assert.throws(
    () => f.add({ type: 'repair', repair }),
    /authorized amendment/u,
  )
  f.add(
    {
      type: 'revise',
      reason: 'operator clarified ordering',
      constraints: ['No interface drift'],
      criteria: [{ ...criterion, description: 'Preserve output and ordering' }],
    },
    operator,
  )
  f.add({
    type: 'evidence',
    evidence: f.evidence('new', { verifiesFindings: ['plan'] }),
  })
  f.add({
    type: 'repair',
    repair: { ...repair, amendmentRevision: 2, proofIds: ['new'] },
  })
  const reviewer: GoalActor = { id: 'author', role: 'reviewer' }
  const reviewed = {
    kind: 'review' as const,
    obligationId: 'review',
    requirement: 'independent review',
    authors: ['author'],
    producer: reviewer,
  }
  assert.throws(
    () => f.add({ type: 'evidence', evidence: f.evidence('self', reviewed) }),
    /independent/u,
  )
  assert.equal(evaluateGoal(f.view()).accepted, false)
  f.add({
    type: 'evidence',
    evidence: f.evidence('reviewed', {
      ...reviewed,
      producer: { id: 'independent', role: 'reviewer' },
    }),
  })
  assert.equal(evaluateGoal(f.view()).accepted, true)
})

test('acceptance is a durable attributed decision and neither a step nor approval alone is product proof', (t) => {
  const f = fixture(t)
  f.add({ type: 'obligate', obligations: [step] })
  f.add({
    type: 'evidence',
    evidence: f.evidence('step-done', {
      kind: 'step',
      obligationId: 'step',
      requirement: 'implement',
    }),
  })
  const accept: GoalChange = {
    type: 'accept',
    snapshot: f.snapshot,
    reason: 'Verified goal',
  }
  assert.throws(() => f.add(accept), /current receipt bytes/u)
  f.add({
    type: 'evidence',
    evidence: f.evidence('product', {
      kind: 'observation',
      obligationId: undefined,
      requirement: 'result inspected',
    }),
  })
  assert.equal(assessGoal(f.record(), f.snapshot).recordedAcceptance, null)
  const decision = f.add(accept)
  assert.equal(
    assessGoal(readGoal(f.root, 'goal'), f.snapshot).recordedAcceptance,
    decision.id,
  )
  f.add({ type: 'obligate', obligations: [check] })
  assert.equal(assessGoal(f.record(), f.snapshot).recordedAcceptance, null)
})
