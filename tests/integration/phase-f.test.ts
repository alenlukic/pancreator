import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestTempDirectory } from '../temp.js'
import {
  RoutedGoal,
  compilePrescribed,
  changeReviewObligations,
  type RoutedBoundary,
  type StageProof,
} from '../../src/lib/goals/routed.js'
import { selectChanges } from '../../src/lib/goals/change-scope.js'
import { captureGoalSnapshot, goalReceipt } from '../../src/lib/goals/inputs.js'
import { criterionDigest } from '../../src/lib/goals/model.js'
import { goalCheckEvidence } from '../../src/lib/goals/checks.js'
import type { GoalEvidence, GoalObligation } from '../../src/lib/goals/types.js'
import { loadWorkflow } from '../../src/lib/workflow.js'
import { runRepositoryCheck } from '../../src/lib/repository-checks.js'
import { scanScopedMaintenance } from '../../src/lib/scoped-maintenance.js'

const criteria = [
  {
    id: 'C1',
    description: 'Preserve contract',
    source: 'operator',
    inferred: false,
  },
]
const check: GoalObligation = {
  id: 'check',
  criterionId: 'C1',
  kind: 'check',
  source: 'fixture',
  requirement: 'fast',
  after: [],
}
function fixture() {
  const root = realpathSync(createTestTempDirectory('phase-f-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  const write = (relative: string, content: string) => {
    const file = path.join(root, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  const json = (relative: string, value: unknown) =>
    write(relative, JSON.stringify(value))
  git('init', '-q')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  json('config.json', {
    schema_version: 1,
    installation_mode: 'self_development',
    workspace_root: '.',
    workspace_id: 'phase-f-fixture',
    state_root: 'runtime',
  })
  write('.gitignore', 'runtime/\n')
  json('runtime/repository-checks.json', {
    schema_version: 1,
    profiles: Object.fromEntries(
      ['fast', 'static', 'trace', 'configuration'].map((profile) => [
        profile,
        { probes: [], commands: ['printf "ok 1 - fixture\\n"'] },
      ]),
    ),
  })
  write('docs/issues/a.md', 'Do this.\n')
  write('docs/issues/backlog.md', "You can't do this.\n")
  write('src/quote.test.ts', 'export {}\n')
  write('src/contract_cases.ts', 'export {}\n')
  cpSync(
    path.resolve('library/workflows/prototype-trace'),
    path.join(root, 'library/workflows/prototype-trace'),
    { recursive: true },
  )
  // A two-stage prescribed fixture uses the same production loader and gate compiler.
  json('library/workflows/ordered/workflow.json', {
    schema_version: 1,
    slug: 'ordered',
    title: 'Ordered fixture',
    description: 'Ordered fixture',
    start_stage: 'first',
    limits: {
      max_total_transitions: 6,
      max_stage_attempts: 2,
      max_consecutive_failures: 2,
    },
    stages: ['first', 'last'],
  })

  for (const slug of ['first', 'last']) {
    json(`library/workflows/ordered/stages/${slug}.json`, {
      slug,
      title: slug,
      persona: 'coder',
      prompt: 'Check the contract.',
      workspace_policy: slug === 'first' ? 'runtime_only' : 'source_allowed',
      gate: slug === 'first' ? 'operator' : 'next_stage',
      context: { request: 'required', prior_attempts: 0, operator_feedback: 0 },
      criteria: [
        {
          id: 'fixture.proof',
          type: 'judgment',
          hard: true,
          statement: 'Contract checked.',
        },
      ],
      transitions: {
        success: slug === 'first' ? 'last' : 'succeeded',
        failure: 'failed',
        blocked: 'paused',
      },
    })
  }

  git('add', '.')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const boundary: RoutedBoundary = {
    authorize: () => true,
    exclusive: () => true,
    inputFiles: () => ({}),
    inspectChanges: (scope) => ({
      authors: scope.changes.length ? ['author'] : [],
      testPaths: ['src/contract_cases.ts'],
      rules: [{ obligation: check }],
      triggers: [],
    }),
    verifyStage: () => true,
    verifyEvidence: () => true,
  }
  return { root, git, write, json, base, boundary }
}

test('ordered prescribed proof survives later work, requires exact approval and independent review, and retains obligations on route switch', () => {
  const f = fixture()
  const lead = new RoutedGoal(f.root, 'ordered-goal', 'lead', f.boundary)
  lead.create('operator', 'Preserve contract', [], criteria, {
    name: 'ordered',
    criterionId: 'C1',
  })
  const initial = lead.resume()
  let seq = 0
  function stage(
    slug: string,
    before = lead.resume().view.snapshot,
    after = before,
  ) {
    const routedPilot = initial.view.routedPilot
    assert.ok(routedPilot)
    const workflow = routedPilot.workflow
    assert.ok(workflow)
    const proof: StageProof = {
      goalId: 'ordered-goal',
      workflowDigest: workflow.digest,
      stage: slug,
      assignmentId: `assignment-${slug}`,
      attemptId: `attempt-${++seq}`,
      producer: { id: 'author', role: 'worker' },
      before,
      after,
      outcome: 'success',
      validationErrors: [],
      criteria: [
        {
          id: 'fixture.proof',
          result: 'pass',
          receipt: goalReceipt(
            f.write(`runtime/criterion-${seq}`, 'Fixture validator receipt'),
          ),
        },
      ],
    }
    return f.json(`runtime/stage-${seq}.json`, proof)
  }
  assert.throws(
    () => lead.recordStage(initial.record.events.length, stage('last')),
    /predecessor/u,
  )
  lead.recordStage(initial.record.events.length, stage('first'))
  let current = lead.resume()
  assert.throws(
    () => lead.recordStage(current.record.events.length, stage('last')),
    /predecessor/u,
  )
  const firstEvidence = [...current.view.evidence.values()].find(
    ({ fact }) => fact.kind === 'step',
  )
  assert.ok(firstEvidence)
  const first = firstEvidence.fact
  const approval: GoalEvidence = {
    ...first,
    id: 'approval',
    obligationId: 'approval:first',
    kind: 'approval',
    producer: { id: 'operator', role: 'operator' },
    requirement: 'approve:first',
    receipt: goalReceipt(
      f.write('runtime/approval', 'Fixture operator approval'),
    ),
    approvalOf: 'wrong',
    supportingReceipts: [first.receipt],
  }
  assert.throws(
    () => lead.recordEvidence(current.record.events.length, approval),
    /exact current stage proof/u,
  )
  lead.recordEvidence(current.record.events.length, {
    ...approval,
    approvalOf: first.id,
  })
  current = lead.resume()
  const previous = current.view.snapshot
  rmSync(path.join(f.root, 'src/contract_cases.ts'))
  const after = captureGoalSnapshot(f.root, f.root, previous.workspaceId)
  lead.recordStage(current.record.events.length, stage('last', previous, after))
  current = lead.resume()
  const review = current.view.obligations.get('review:checks:C1')
  assert.ok(review)
  assert.equal(current.assessment.accepted, false)
  const evidence: GoalEvidence = {
    ...first,
    id: 'review',
    obligationId: review.id,
    kind: 'review',
    requirement: review.requirement,
    snapshot: current.view.snapshot,
    producer: { id: 'author', role: 'reviewer' },
    receipt: goalReceipt(
      f.write('runtime/review', 'Fixture independent review'),
    ),
    authors: ['author'],
    supportingReceipts: [],
  }
  assert.throws(
    () => lead.recordEvidence(current.record.events.length, evidence),
    /independent/u,
  )
  assert.throws(
    () =>
      lead.recordEvidence(current.record.events.length, {
        ...evidence,
        producer: { id: 'reviewer', role: 'reviewer' },
        authors: ['someone-else'],
      }),
    /actual current author/u,
  )
  lead.recordEvidence(current.record.events.length, {
    ...evidence,
    producer: { id: 'reviewer', role: 'reviewer' },
  })
  current = lead.resume()
  const snapshot = current.view.snapshot
  const result = runRepositoryCheck(f.root, 'fast', { workspace: f.root })
  const proof = goalCheckEvidence(
    {
      id: 'check-proof',
      criterionId: 'C1',
      assignmentId: 'check-assignment',
      attemptId: 'check-attempt',
      producer: { id: 'lead', role: 'lead' },
      criterionDigest: criterionDigest(current.view, 'C1'),
    },
    check,
    f.root,
    snapshot,
    captureGoalSnapshot(f.root, f.root, snapshot.workspaceId),
    f.json('runtime/check-result.json', result),
    [],
  )
  assert.equal(proof.result, 'pass')
  lead.recordEvidence(current.record.events.length, proof)
  current = lead.resume()
  lead.switchRoute(
    current.record.events.length,
    'direct',
    'Continue adaptively',
  )
  current = lead.resume()
  assert.equal(current.assessment.accepted, true)
  lead.accept(current.record.events.length)
  const supportingReceipts = first.supportingReceipts
  assert.ok(supportingReceipts)
  const supportingReceipt = supportingReceipts[0]
  assert.ok(supportingReceipt)
  rmSync(supportingReceipt.path)
  assert.equal(lead.resume().assessment.accepted, false)
})

test('installed prototype trace pins actual prompt and criteria; unsupported worker route stays legacy', () => {
  const root = process.cwd()
  const { spec } = compilePrescribed(
    root,
    loadWorkflow(root, 'prototype-trace'),
    'C1',
  )
  assert.deepEqual(
    spec.obligations.map((o) => o.id),
    ['stage:trace', 'approval:trace'],
  )
  const firstStage = spec.definition.stages[0]
  assert.ok(firstStage)
  const prompt = firstStage.prompt
  assert.ok(prompt)
  assert.ok(prompt.length > 100)
  assert.ok(
    firstStage.criteria.some((c) => c.command === 'pan repository-check trace'),
  )
  assert.throws(
    () => compilePrescribed(root, loadWorkflow(root, 'standard'), 'C1'),
    /unsupported/u,
  )
})

test('committed and dirty colocated or discovered test deletions require identical review', () => {
  const f = fixture()

  for (const file of ['src/quote.test.ts', 'src/contract_cases.ts']) {
    rmSync(path.join(f.root, file))
  }
  const dirty = selectChanges(f.root, { kind: 'dirty', base: f.base })
  f.git('add', '-u')
  f.git('commit', '-qm', 'remove tests')
  const committed = selectChanges(f.root, {
    kind: 'commit',
    base: f.base,
    head: 'HEAD',
  })
  assert.deepEqual(
    dirty.changes.map((c) => c.path),
    committed.changes.map((c) => c.path),
  )

  for (const scope of [dirty, committed]) {
    assert.deepEqual(
      changeReviewObligations(scope, ['src/contract_cases.ts'], criteria).map(
        (o) => o.id,
      ),
      ['review:checks:C1'],
    )
  }
})

test('historical maintenance scans immutable contents, dirty checkpoints exclude untouched backlog', () => {
  const f = fixture()
  f.write('docs/issues/a.md', "You can't do this.\n")
  f.git('add', '.')
  f.git('commit', '-qm', 'historical issue')
  const head = f.git('rev-parse', 'HEAD')
  f.write('docs/issues/a.md', 'Do this now.\n')
  const historical = scanScopedMaintenance(
    f.root,
    f.root,
    'conform',
    { kind: 'commit', base: f.base, head },
    true,
  )
  assert.equal(historical.status, 'blocked')
  assert.equal(historical.files.length, 1)
  const historicalFile = historical.files[0]
  assert.ok(historicalFile)
  assert.equal(historicalFile.editable, false)
  const range = scanScopedMaintenance(f.root, f.root, 'conform', {
    kind: 'range',
    base: f.base,
    head,
  })
  assert.deepEqual(range.files, historical.files)
  assert.notEqual(range.scope_digest, historical.scope_digest)
  const dirty = scanScopedMaintenance(
    f.root,
    f.root,
    'conform',
    { kind: 'dirty', base: f.base },
    true,
  )
  assert.equal(dirty.status, 'passed')
  assert.deepEqual(
    dirty.files.map((file) => file.relative_path),
    ['docs/issues/a.md'],
  )
  assert.ok(existsSync(path.join(f.root, dirty.checkpoint_path)))
  assert.equal(existsSync(path.join(f.root, historical.checkpoint_path)), false)
})

test('dirty repair checkpoint binds original scan and rejects unrelated changes', () => {
  const f = fixture()
  f.write('docs/issues/a.md', "You can't do this.\n")
  const selection = { kind: 'dirty' as const, base: f.base }
  const scan = scanScopedMaintenance(f.root, f.root, 'conform', selection)
  assert.equal(scan.status, 'failed')
  f.write('docs/issues/a.md', 'Do this now.\n')
  f.write('docs/issues/backlog.md', 'Other work.\n')
  assert.throws(
    () =>
      scanScopedMaintenance(
        f.root,
        f.root,
        'conform',
        selection,
        true,
        scan.scope_digest,
      ),
    /unselected path/u,
  )
  f.git('restore', 'docs/issues/backlog.md')
  const checkpoint = scanScopedMaintenance(
    f.root,
    f.root,
    'conform',
    selection,
    true,
    scan.scope_digest,
  )
  assert.equal(checkpoint.status, 'passed')
  assert.equal(checkpoint.repair_of, scan.scope_digest)
})
