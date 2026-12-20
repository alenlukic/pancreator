import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DirectGoal, type DirectBoundary } from '../../src/lib/goals/direct.js'
import { SupervisionController } from '../../src/lib/supervision/controller.js'
import {
  type DirectAction,
  type DirectAuthority,
} from '../../src/lib/goals/direct-authority.js'
import { replayGoal } from '../../src/lib/goals/model.js'
import { readGoal } from '../../src/lib/goals/store.js'
import { sha256 } from '../../src/lib/io.js'
import { runRepositoryCheck } from '../../src/lib/repository-checks.js'
import { createTestTempDirectory } from '../temp.js'

const actions: DirectAction[] = [
  'plan',
  'read',
  'write',
  'check',
  'verify',
  'accept',
]
function fixture(substantive: boolean) {
  const root = realpathSync(createTestTempDirectory('direct-pilot-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  mkdirSync(path.join(root, 'docs'))
  mkdirSync(path.join(root, 'runtime'))
  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({
      schema_version: 1,
      installation_mode: 'self_development',
      workspace_root: '.',
      workspace_id: 'pilot-fixture',
      state_root: 'runtime',
    }),
  )
  writeFileSync(path.join(root, '.gitignore'), 'runtime/\n')
  const files = substantive ? ['docs/a.md', 'docs/b.md'] : ['docs/a.md']

  for (const file of files) {
    writeFileSync(path.join(root, file), 'A mistkae.\n')
  }
  writeFileSync(
    path.join(root, 'runtime/repository-checks.json'),
    JSON.stringify({
      schema_version: 1,
      profiles: {
        fast: { probes: [], commands: ['printf "ok 1 - guide fixture\\n"'] },
      },
    }),
  )
  git('add', '.')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'fixture',
  )
  const criteria = files.map((file, index) => ({
    id: `C${index}`,
    description: `Correct typo in ${file}`,
    source: 'operator request',
    inferred: false,
  }))
  const guides = files.map((file, index) => {
    const criterion = criteria[index]
    assert.ok(criterion)
    return {
      path: file,
      criterionId: criterion.id,
      beforeDigest: sha256('A mistkae.\n'),
      afterDigest: sha256('A mistake.\n'),
    }
  })
  const authority: DirectAuthority = {
    actorId: 'lead',
    goalId: 'pilot',
    workspaceRoot: root,
    operator: actions,
    host: actions,
    repository: actions,
    workspace: actions,
    model: actions,
    persona: actions,
    assignment: actions,
    paths: files,
    profiles: ['fast'],
    tier: 'adaptive',
    risk: 'low',
    complexity: substantive ? 'substantive' : 'trivial',
    uncertain: false,
    reversible: true,
    requiresReview: false,
    reservedDecision: false,
  }

  let exclusive = true
  let wrongRoot: string | undefined
  let custody: 'reconciled' | 'unknown' = 'reconciled'
  const boundary: DirectBoundary = {
    authority: () => authority,
    exclusive: () => exclusive,
    obligations: () => [
      {
        obligation: {
          id: 'check',
          criterionId: 'C0',
          kind: 'check',
          source: 'fixture mandate',
          requirement: 'fast',
          after: [],
        },
      },
    ],
    triggers: () => [],
    inputFiles: () => ({}),
    // Fixture-only custody guarantee: trusted local tests choose the fixed
    // printf command, which cannot leave a writer. Never a live host grant.
    runCheck: (profile) => ({
      result: runRepositoryCheck(root, profile, {
        workspace: wrongRoot ?? root,
      }),
      custody,
      inspectedErrors: [],
    }),
  }

  const open = () => new DirectGoal(root, 'pilot', 'lead', boundary)
  const lead = open()
  lead.create(
    'operator',
    'Correct guide typos',
    ['No changed commitments'],
    criteria,
    guides,
  )
  return {
    root,
    open,
    lead,
    authority,
    boundary,
    files,
    git,
    setExclusive: (v: boolean) => {
      exclusive = v
    },
    setWrongRoot: (v?: string) => {
      wrongRoot = v
    },
    setCustody: (v: typeof custody) => {
      custody = v
    },
  }
}

const before = 'A mistkae.\n'
const after = 'A mistake.\n'

test('direct trivial goal: no tasks, authorized exact edit, current proof and actual check required', () => {
  const f = fixture(false)
  const lead = f.lead
  const initial = lead.resume()
  const file = f.files[0]
  assert.ok(file)
  assert.deepEqual(initial.tasks, [])
  assert.equal(initial.discretion, 'adaptive')
  assert.throws(
    () => lead.accept(initial.revision, 'premature'),
    /proof or tasks remain open/u,
  )
  assert.throws(
    () => lead.edit(initial.revision, file, before, 'different scope'),
    /authorized guide intent/u,
  )
  f.authority.host = ['read', 'plan']
  assert.throws(
    () => lead.edit(initial.revision, file, before, after),
    /host does not permit/u,
  )
  assert.equal(readFileSync(path.join(f.root, file), 'utf8'), before)
  f.authority.host = actions
  lead.edit(initial.revision, file, before, after)
  let revision = lead.resume().revision
  assert.throws(
    () => lead.verifyGuide(revision, 'C0', file, before),
    /authorized criterion/u,
  )
  lead.verifyGuide(revision, 'C0', file, after)
  revision = lead.resume().revision
  assert.throws(
    () => lead.accept(revision, 'missing check'),
    /proof or tasks remain open/u,
  )
  lead.check(revision, 'check')
  const ready = lead.resume()
  assert.equal(ready.assessment.accepted, true)
  lead.accept(ready.revision, 'Verified exact guide and mandate')
  assert.ok(f.open().resume().assessment.recordedAcceptance)
  assert.equal(readGoal(path.join(f.root, 'runtime'), 'pilot').formatVersion, 2)
})

test('substantive goal survives a new adapter, wrong-root green check, stale views and revoked permissions', () => {
  const f = fixture(true)
  let lead = f.lead
  const task = {
    id: 'a',
    description: 'Correct first guide',
    criterionIds: ['C0'],
    dependsOn: [],
    state: 'pending' as const,
    reason: 'Required outcome',
  }
  const add = (value: Parameters<DirectGoal['task']>[1]) =>
    lead.task(lead.resume().revision, value)
  add(task)
  add({
    ...task,
    id: 'b',
    description: 'Correct second guide',
    criterionIds: ['C1'],
    dependsOn: ['a'],
  })
  assert.throws(
    () => add({ ...task, id: 'b', state: 'active', dependsOn: ['a'] }),
    /dependencies/u,
  )
  add({ ...task, state: 'active' })
  lead.edit(lead.resume().revision, 'docs/a.md', before, after)
  add({ ...task, state: 'done' })
  const stale = lead.resume().revision
  lead = f.open()
  const resumed = lead.resume()
  assert.equal(resumed.tasks.find((t) => t.id === 'a')?.state, 'done')
  add({
    ...task,
    id: 'b',
    description: 'Correct second guide',
    criterionIds: ['C1'],
    state: 'active',
    dependsOn: ['a'],
  })
  assert.throws(
    () => lead.edit(stale, 'docs/b.md', before, after),
    /Stale direct view/u,
  )
  f.authority.model = ['read', 'plan']
  assert.throws(
    () => lead.edit(lead.resume().revision, 'docs/b.md', before, after),
    /model does not permit/u,
  )
  f.authority.model = actions
  lead.edit(lead.resume().revision, 'docs/b.md', before, after)
  add({
    ...task,
    id: 'b',
    description: 'Correct second guide',
    criterionIds: ['C1'],
    state: 'done',
    dependsOn: ['a'],
  })
  assert.equal(
    lead.resume().assessment.accepted,
    false,
    'checked tasks cannot establish criterion proof',
  )
  lead.verifyGuide(lead.resume().revision, 'C0', 'docs/a.md', after)
  lead.verifyGuide(lead.resume().revision, 'C1', 'docs/b.md', after)
  const wrong = path.join(f.root, 'runtime', 'decoy')
  f.git('worktree', 'add', '-q', '--detach', wrong)
  f.setWrongRoot(wrong)
  const bad = lead.check(lead.resume().revision, 'check')
  assert.equal(
    [...replayGoal(bad).evidence.values()].at(-1)?.fact.result,
    'gap',
  )
  assert.equal(lead.resume().assessment.accepted, false)
  f.setWrongRoot()
  const recovered = lead.check(lead.resume().revision, 'check')
  const facts = [...replayGoal(recovered).evidence.values()].map((x) => x.fact)
  assert.equal(facts.at(-1)?.result, 'pass')
  const previous = facts.at(-2)
  assert.ok(previous)
  assert.ok(facts.at(-1)?.corrects?.includes(previous.id))
  const ready = lead.resume()
  assert.equal(ready.assessment.accepted, true)
  lead.accept(
    ready.revision,
    'Both exact changes and correct-root checks verified',
  )
  assert.ok(f.open().resume().assessment.recordedAcceptance)
  writeFileSync(path.join(f.root, 'docs/b.md'), 'external change')
  assert.equal(f.open().resume().assessment.accepted, false)
})

test('unknown custody retains reservation even if a command reports green', () => {
  const f = fixture(false)
  const lead = f.lead
  lead.edit(lead.resume().revision, 'docs/a.md', before, after)
  lead.verifyGuide(lead.resume().revision, 'C0', 'docs/a.md', after)
  f.setCustody('unknown')
  const record = lead.check(lead.resume().revision, 'check')
  assert.equal(
    [...replayGoal(record).evidence.values()].at(-1)?.fact.result,
    'gap',
  )
  assert.throws(() => f.open().resume(), /EEXIST/u)
})

test('a v11 supervision reservation excludes the direct pilot until reconciliation', () => {
  const f = fixture(false)
  const record = readGoal(path.join(f.root, 'runtime'), 'pilot')
  const view = replayGoal(record)

  const state = path.join(f.root, 'runtime')
  const supervision = new SupervisionController(state, f.root, 'lead', {
    qualification: () => ({
      adapterId: 'fixture-v1',
      independentObservation: true,
      boundedCalls: true,
      exclusiveWrites: true,
      rootRecovery: true,
      limits: { maxGapMs: 1000, probeMs: 100, launchMs: 100 },
    }),
    authorize: () => true,
    snapshot: () => view.snapshot,
    launch: async () => {
      throw new Error('not invoked')
    },
    probe: async () => {
      throw new Error('not invoked')
    },
    reconcile: () => {
      throw new Error('not invoked')
    },
  })
  supervision.reserve({
    attemptId: 'attempt',
    assignmentId: 'assignment',
    goalId: 'pilot',
    goalRevision: view.revision,
    objectiveRevision: view.objectiveRevision,
    snapshotDigest: sha256(view.snapshot),
    workspace: f.root,
    parentId: 'lead',
    workerId: 'worker',
    adapterId: 'fixture-v1',
    instructionDigest: sha256('fixture'),
    writePaths: f.files,
  })
  assert.throws(() => f.lead.resume(), /reserved by supervised attempt/u)
})
