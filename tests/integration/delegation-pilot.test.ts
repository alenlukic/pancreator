import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  rmSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestTempDirectory } from '../temp.js'
import { sha256 } from '../../src/lib/io.js'
import { goalReceipt } from '../../src/lib/goals/inputs.js'
import { appendGoalEvents } from '../../src/lib/goals/store.js'
import { replayGoal } from '../../src/lib/goals/model.js'
import {
  authorizeDelegatedEffect,
  DelegationController,
  type DelegationBoundary,
} from '../../src/lib/delegation/controller.js'
import { delegationUsage } from '../../src/lib/delegation/accounting.js'
import { recordContributionCorrection } from '../../src/lib/delegation/corrections.js'
import type {
  DelegationGrant,
  DelegationPolicy,
  DelegationRequest,
} from '../../src/lib/delegation/types.js'
import {
  activeAttempt,
  readSupervision,
} from '../../src/lib/supervision/store.js'
import {
  SupervisionController,
  supervisionState,
} from '../../src/lib/supervision/controller.js'
import type { LaunchIdentity } from '../../src/lib/supervision/types.js'

function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(createTestTempDirectory('delegation-pilot-'))
  const state = path.join(root, 'state')
  mkdirSync(state)
  const product = path.join(root, 'guide.md')
  writeFileSync(product, 'original')
  const snapshot = () => ({
    workspaceId: 'fixture',
    workspaceRoot: root,
    revision: 'fixture',
    fingerprint: sha256(readFileSync(product)),
    inputs: { checks: sha256('checks') },
  })
  const goal = replayGoal(
    appendGoalEvents(state, 'goal', [
      {
        id: 'create',
        expectedRevision: 0,
        actor: { id: 'operator', role: 'operator' },
        at: new Date().toISOString(),
        change: {
          type: 'create',
          request: 'Correct guide',
          constraints: ['Only guide'],
          criteria: [
            {
              id: 'C',
              description: 'Correct guide',
              source: 'operator',
              inferred: false,
            },
          ],
          snapshot: snapshot(),
        },
      },
    ]),
  )

  const all: DelegationGrant = {
    actions: ['read', 'write', 'check', 'delegate', 'review'],
    paths: ['guide.md'],
    profiles: ['static'],
  }
  const read: DelegationGrant = {
    actions: ['read'],
    paths: ['guide.md'],
    profiles: [],
  }
  const write: DelegationGrant = { ...read, actions: ['read', 'write'] }
  const review: DelegationGrant = { ...read, actions: ['read', 'review'] }

  const lead: DelegationGrant = {
    ...read,
    actions: ['read', 'review', 'delegate'],
  }
  const temporary: DelegationGrant = {
    ...read,
    actions: ['read', 'check'],
    profiles: ['static'],
  }
  const ceiling = {
    operator: all,
    host: all,
    repository: all,
    workspace: all,
    assignment: all,
  }
  const policy: DelegationPolicy = {
    approvalId: 'fixture-approval',
    admissionsEnabled: true,
    goalId: 'goal',
    leadId: 'lead',
    leadModel: 'strong',
    workspace: root,
    adapterId: 'fixture-v1',
    maxDepth: 2,
    maxConcurrent: 2,
    models: { strong: all, small: lead },
    roles: {
      writer: { instructions: 'Only edit guide', grant: write },
      coordinator: { instructions: 'Read and coordinate only', grant: lead },
      reviewer: { instructions: 'Review independently', grant: review },
    },
    temporaryRoles: true,
    ceilings: Object.fromEntries(
      ['lead', 'worker', 'reviewer', 'temporary', 'extra'].map((id) => [
        id,
        structuredClone(ceiling),
      ]),
    ),
    authors: [],
  }

  const running = new Map<
    string,
    {
      child: ChildProcess
      launch: LaunchIdentity
      exit?: number
      drained: boolean
    }
  >()
  const q = {
    attestedDispatch: true,
    effectEnforcement: true,
    nestedReadOnly: true,
    temporaryPacket: true,
    ancestorRecovery: true,
  }
  let badModel = false
  let launches = 0

  const boundary: DelegationBoundary = {
    policy: () => policy,
    delegationQualification: () => q,
    qualification: () => ({
      adapterId: policy.adapterId,
      independentObservation: true,
      boundedCalls: true,
      exclusiveWrites: true,
      rootRecovery: true,
      limits: { maxGapMs: 10000, probeMs: 500, launchMs: 1000 },
    }),
    authorize: () => true,
    recoverParent: (actor) => actor === 'lead',
    snapshot,
    launch: async (b) => {
      const packet = b.delegation
      assert.ok(packet)
      assert.throws(
        () => authorizeDelegatedEffect(state, b, boundary, 'read', 'guide.md'),
        /attested launch/u,
      )
      const child = spawn(
        process.execPath,
        [
          '-e',
          `process.stdin.resume();process.stdin.on('data',data=>{if(data.toString()==='run'){if(process.argv[2]==='write')require('fs').writeFileSync(process.argv[1],'corrected');else require('fs').readFileSync(process.argv[1]);process.stdout.write('ran')}else process.exit(0)})`,
          product,
          b.writePaths.length ? 'write' : 'read',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      )
      const receiptFile = path.join(state, `dispatch-${b.attemptId}.json`)
      const dispatch = {
        model: badModel ? 'unapproved' : packet.model,
        instructionDigest: b.instructionDigest,
        grantDigest: sha256(packet.grant),
      }
      const launch = {
        handle: `pid:${child.pid}`,
        launchIdentity: `fixture:${b.attemptId}:${child.pid}`,
        dispatch,
      }
      writeFileSync(
        receiptFile,
        JSON.stringify({
          binding: b,
          handle: launch.handle,
          launchIdentity: launch.launchIdentity,
          ...dispatch,
        }),
        { flag: 'wx' },
      )
      const attested = {
        ...launch,
        dispatch: { ...dispatch, receipt: goalReceipt(receiptFile) },
      }
      const item: {
        child: ChildProcess
        launch: LaunchIdentity
        exit?: number
        drained: boolean
      } = { child, launch: attested, drained: false }
      child.once('exit', (code) => {
        item.exit = code ?? 1
      })
      child.once('close', () => {
        item.drained = true
      })
      running.set(b.attemptId, item)
      launches++
      await once(child, 'spawn')
      return attested
    },
    probe: async (b, _launch, challenge) => {
      const item = running.get(b.attemptId)
      assert.ok(item)
      const file = path.join(state, `${challenge}.json`)
      const usageFile = path.join(state, `usage-${challenge}.json`)
      const tokens = {
        inputTokens: item.exit === undefined ? 10 : 15,
        outputTokens: item.exit === undefined ? 5 : 8,
      }
      writeFileSync(
        usageFile,
        JSON.stringify({ attemptId: b.attemptId, ...tokens }),
        { flag: 'wx' },
      )
      const fact = {
        usage: { ...tokens, receipt: goalReceipt(usageFile) },
        binding: b,
        challenge,
        source: 'independent-executor' as const,
        launch: item.launch,
        execution:
          item.exit === undefined ? ('running' as const) : ('exited' as const),
        ...(item.exit === undefined ? {} : { exitCode: item.exit }),
        output: item.drained ? ('drained' as const) : ('pending' as const),
        writers:
          item.exit !== undefined || !b.writePaths.length
            ? ('excluded' as const)
            : ('present' as const),
        descendants: [],
        audit: item.drained ? ('final' as const) : ('pending' as const),
        reportedOutcome: 'pass' as const,
      }
      writeFileSync(file, JSON.stringify(fact), { flag: 'wx' })
      return { ...fact, receipt: goalReceipt(file) }
    },
    reconcile: (_b, o) => ({
      snapshot: snapshot(),
      receipt: o.receipt,
      reason: 'Fixture process exit and actual output inspected',
      writersExcluded: true,
    }),
  }
  t.after(() => {
    for (const item of running.values()) {
      if (item.exit === undefined) {
        item.child.kill()
      }
    }
  })
  const open = (parent = 'lead') =>
    new DelegationController(state, root, parent, boundary)
  const binding = (id: string, parentId = 'lead', workerId = 'worker') => ({
    attemptId: id,
    assignmentId: `assignment-${id}`,
    goalId: 'goal',
    goalRevision: goal.revision,
    objectiveRevision: goal.objectiveRevision,
    snapshotDigest: sha256(goal.snapshot),
    workspace: root,
    parentId,
    workerId,
    adapterId: policy.adapterId,
  })
  const request = (
    role: string,
    grant: DelegationGrant,
    overrides: Partial<DelegationRequest> = {},
  ) => ({
    parentModel: 'strong',
    model: 'strong',
    role,
    instructions: 'Exact bounded task',
    grant,
    ...overrides,
  })
  const effect = async (id: string) => {
    const item = running.get(id)
    assert.ok(item)
    const attempt = readSupervision(state, root).attempts.find(
      (entry) => entry.binding.attemptId === id,
    )
    assert.ok(attempt)
    authorizeDelegatedEffect(
      state,
      attempt.binding,
      boundary,
      attempt.binding.writePaths.length ? 'write' : 'read',
      'guide.md',
    )
    const stdout = item.child.stdout
    assert.ok(stdout)
    const stdin = item.child.stdin
    assert.ok(stdin)
    const done = once(stdout, 'data')
    stdin.write('run')
    await done
  }

  const finish = async (id: string) => {
    const item = running.get(id)
    assert.ok(item)
    const stdin = item.child.stdin
    assert.ok(stdin)
    const closed = once(item.child, 'close')
    stdin.write('finish')
    await closed
  }
  const reconcile = async (id: string, parent = 'lead') => {
    const controller = open(parent)
    const o = await controller.observe(id)
    controller.acknowledge(id, o.id)
    controller.followUp(id, o.id, 'Inspect actual product and exit')
    return controller.reconcile(id, o.id)
  }
  return {
    root,
    state,
    product,
    policy,
    q,
    boundary,
    open,
    binding,
    request,
    read,
    write,
    review,
    lead,
    temporary,
    finish,
    effect,
    reconcile,
    setBadModel: () => {
      badModel = true
    },
    get launches() {
      return launches
    },
  }
}

test('qualified existing worker executes once, restart and admission rollback preserve original report and custody', async (t) => {
  const f = fixture(t)
  const b = f.binding('first')
  const req = f.request('writer', f.write)
  const a = f.open().admit(b, req)
  assert.equal(a.binding.delegation?.origin, 'existing')
  assert.equal(readSupervision(f.state, f.root).version, 2)
  await f.open().dispatch(b.attemptId)
  assert.throws(
    () => f.open().cancelUndispatched(b.attemptId, 'late'),
    /undispatched/u,
  )
  f.q.attestedDispatch = false
  await assert.rejects(() => f.effect(b.attemptId), /not qualified/u)
  f.q.attestedDispatch = true
  const clock = t.mock.method(Date, 'now', () => a.admittedAt + 60000)
  await assert.rejects(() => f.effect(b.attemptId), /Current supervision/u)
  clock.mock.restore()
  await f.effect(b.attemptId)
  assert.throws(
    () =>
      authorizeDelegatedEffect(
        f.state,
        a.binding,
        f.boundary,
        'write',
        'outside.md',
      ),
    /path denied/u,
  )
  f.policy.admissionsEnabled = false
  assert.throws(
    () =>
      authorizeDelegatedEffect(
        f.state,
        a.binding,
        f.boundary,
        'write',
        'guide.md',
      ),
    /approved delegation controls/u,
  )
  assert.throws(
    () => f.open().admit(f.binding('replacement'), req),
    /approved delegation controls/u,
  )
  await f.finish(b.attemptId)
  const recovered = await f.reconcile(b.attemptId)
  assert.equal(supervisionState(recovered), 'reconciled')
  assert.equal(f.launches, 1)
  assert.equal(readFileSync(f.product, 'utf8'), 'corrected')
  const original = path.join(f.state, 'worker.json')
  writeFileSync(original, '{"changed_files":[],"reads":[]}')
  const originalReceipt = goalReceipt(original)
  const reconciliation = recovered.reconciliation
  assert.ok(reconciliation)
  const correction = recordContributionCorrection(
    f.state,
    f.root,
    b.attemptId,
    'lead',
    originalReceipt,
    reconciliation.receipt,
    ['guide.md'],
    ['guide.md'],
  )
  assert.equal(goalReceipt(original).digest, originalReceipt.digest)
  assert.equal(
    JSON.parse(readFileSync(correction.path, 'utf8')).disposition,
    'return_to_author',
  )
  assert.deepEqual(
    recordContributionCorrection(
      f.state,
      f.root,
      b.attemptId,
      'lead',
      originalReceipt,
      reconciliation.receipt,
      ['guide.md'],
      ['guide.md'],
    ),
    correction,
  )
  assert.equal(activeAttempt(readSupervision(f.state, f.root)), undefined)
})

test('nested stronger independent reviewer obeys ancestor ceilings, depth and concurrency; parent cannot release early', async (t) => {
  const f = fixture(t)
  const parent = f.binding('parent')
  const p = f
    .open()
    .admit(parent, f.request('coordinator', f.lead, { model: 'small' }))
  await f.open().dispatch(parent.attemptId)
  await f.open().observe(parent.attemptId)
  const child = f.binding('child', 'worker', 'reviewer')
  const req = f.request('reviewer', f.review, {
    parentAttemptId: parent.attemptId,
    parentModel: 'small',
  })
  f.q.nestedReadOnly = false
  assert.throws(() => f.open('worker').admit(child, req), /not qualified/u)
  f.q.nestedReadOnly = true
  assert.throws(
    () => f.open('worker').admit(child, { ...req, grant: f.write }),
    /ceiling denied/u,
  )
  f.policy.authors = ['reviewer']
  assert.throws(
    () => f.open('worker').admit(child, req),
    /reviewer cannot author|Ancestor grant/u,
  )
  f.policy.authors = []
  f.boundary.authorize = (action, binding) =>
    action !== 'dispatch' || binding.attemptId !== parent.attemptId
  assert.throws(() => f.open('worker').admit(child, req), /ancestor authority/u)
  f.boundary.authorize = () => true
  const c = f.open('worker').admit(child, req)
  assert.equal(c.binding.delegation?.depth, 2)
  await f.open('worker').dispatch(child.attemptId)
  f.boundary.authorize = (action, binding) =>
    action !== 'dispatch' || binding.attemptId !== parent.attemptId
  await assert.rejects(() => f.effect(child.attemptId), /ancestor authority/u)
  f.boundary.authorize = () => true
  await f.effect(child.attemptId)
  await assert.rejects(() => f.open().observe(child.attemptId), /denied/u)
  assert.throws(
    () =>
      authorizeDelegatedEffect(
        f.state,
        c.binding,
        f.boundary,
        'write',
        'guide.md',
      ),
    /write denied/u,
  )
  assert.throws(
    () =>
      f.open('worker').admit(f.binding('extra', 'worker', 'extra'), { ...req }),
    /concurrency/u,
  )
  await f.finish(parent.attemptId)
  const o = await f.open().observe(parent.attemptId)
  f.open().acknowledge(parent.attemptId, o.id)
  f.open().followUp(parent.attemptId, o.id, 'Inspect parent exit')
  assert.throws(
    () => f.open().reconcile(parent.attemptId, o.id),
    /descendants/u,
  )
  await f.finish(child.attemptId)
  const recoveredChild = await f.reconcile(child.attemptId, 'lead')
  assert.equal(recoveredChild.reconciliation?.parentId, 'lead')
  f.open().reconcile(parent.attemptId, o.id)
  assert.equal(activeAttempt(readSupervision(f.state, f.root)), undefined)
  assert.equal(f.launches, 2)
  assert.equal(p.binding.delegation?.model, 'small')
  const usage = delegationUsage(f.state, f.root, 'goal')
  assert.equal(usage.knownInputTokens, 30)
  assert.equal(usage.knownOutputTokens, 16)
  assert.equal(usage.unknownAttempts, 0)
  const probe = f.boundary.probe
  f.boundary.probe = async (...args) => {
    const fact = await probe(...args)
    const usageTokens = fact.usage
    assert.ok(usageTokens)
    usageTokens.inputTokens++
    return fact
  }
  f.open().admit(f.binding('miscount'), f.request('reviewer', f.review))
  await f.open().dispatch('miscount')
  const invalid = await f.open().observe('miscount')
  assert.match(invalid.blocker ?? '', /Invalid or regressed cumulative/u)
  f.boundary.probe = probe
  await f.finish('miscount')
  await f.reconcile('miscount')
})

test('temporary packet requires separate qualification; out-of-pool and unconfirmed model never establish custody release', async (t) => {
  const f = fixture(t)
  const b = f.binding('temp', 'lead', 'temporary')
  const req = f.request('pan-temp-special', f.temporary, {
    temporaryInstructions: 'Only inspect static check',
  })
  assert.throws(
    () => f.open().admit(b, { ...req, model: 'forged' }),
    /Model pool/u,
  )
  assert.throws(
    () => f.open().admit(b, { ...req, grant: f.read }),
    /existing suitable/u,
  )
  f.q.temporaryPacket = false
  assert.throws(() => f.open().admit(b, req), /not qualified/u)
  f.q.temporaryPacket = true
  const a = f.open().admit(b, req)
  assert.equal(
    a.binding.delegation?.roleInstructions,
    req.temporaryInstructions,
  )
  assert.throws(
    () =>
      new SupervisionController(f.state, f.root, 'lead', f.boundary).reserve(
        a.binding,
      ),
    /admission boundary/u,
  )
  f.setBadModel()
  const launched = await f.open().dispatch(b.attemptId)
  assert.match(launched.dispatchError ?? '', /unattested/u)
  await assert.rejects(() => f.effect(b.attemptId), /attested launch/u)
  await f.finish(b.attemptId)
  const o = await f.open().observe(b.attemptId)
  assert.match(o.blocker ?? '', /mismatched/u)
  assert.ok(activeAttempt(readSupervision(f.state, f.root)))
  assert.equal(delegationUsage(f.state, f.root, 'goal').unknownAttempts, 1)
})

test('temporary packet executes only after attestation; restore interrupted journal and reconcile without duplicate launch', async (t) => {
  const f = fixture(t)
  const b = f.binding('restore', 'lead', 'temporary')
  const req = f.request('pan-temp-special', f.temporary, {
    temporaryInstructions: 'Inspect guide with restricted check profile',
  })
  const a = f.open().admit(b, req)
  await f.open().dispatch(b.attemptId)
  await f.effect(b.attemptId)
  await f.open().observe(b.attemptId)
  const backup = path.join(f.root, 'backup-state')
  cpSync(f.state, backup, { recursive: true })
  const journal = path.join(f.state, 'supervision', `${sha256(f.root)}.json`)
  const originalBytes = readFileSync(journal)
  f.policy.admissionsEnabled = false
  await f.finish(b.attemptId)
  await f.reconcile(b.attemptId)
  rmSync(f.state, { recursive: true })
  cpSync(backup, f.state, { recursive: true })
  assert.deepEqual(readFileSync(journal), originalBytes)
  await assert.rejects(
    () => f.open().dispatch(b.attemptId),
    /approved delegation controls/u,
  )
  const restored = await f.reconcile(b.attemptId)
  assert.equal(restored.binding.instructionDigest, a.binding.instructionDigest)
  assert.equal(f.launches, 1)
  assert.equal(delegationUsage(f.state, f.root, 'goal').knownInputTokens, 15)
  // Deliberate test-only future-format fixture. Refusal must not rewrite it.
  const future = { ...readSupervision(f.state, f.root), version: 99 }
  writeFileSync(journal, JSON.stringify(future))
  const futureBytes = readFileSync(journal)
  assert.throws(() => readSupervision(f.state, f.root), /Unknown or invalid/u)
  assert.deepEqual(readFileSync(journal), futureBytes)
})

test('cancel only with authenticated evidence before dispatch, even during rollback', (t) => {
  const f = fixture(t)
  const b = f.binding('pending')
  f.open().admit(b, f.request('writer', f.write))
  f.policy.admissionsEnabled = false
  assert.throws(
    () => f.open().cancelUndispatched(b.attemptId, 'rollback'),
    /receipt required/u,
  )
  f.boundary.authorizeCancellation = (actor, binding, reason) => {
    const file = path.join(f.state, 'cancel.json')
    writeFileSync(file, JSON.stringify({ actor, binding, reason }))
    return goalReceipt(file)
  }
  assert.throws(
    () => f.open('extra').cancelUndispatched(b.attemptId, 'rollback'),
    /denied/u,
  )
  const authorize = f.boundary.authorizeCancellation
  f.boundary.authorizeCancellation = (actor, binding, reason) => {
    const receipt = authorize(actor, binding, reason)
    assert.ok(receipt)
    writeFileSync(receipt.path, '{')
    return goalReceipt(receipt.path)
  }
  assert.throws(
    () => f.open().cancelUndispatched(b.attemptId, 'rollback'),
    /receipt required/u,
  )
  f.boundary.authorizeCancellation = authorize
  const cancelled = f.open().cancelUndispatched(b.attemptId, 'rollback')
  assert.equal(cancelled.reconciliation?.cancelled, true)
  assert.equal(activeAttempt(readSupervision(f.state, f.root)), undefined)
  assert.equal(delegationUsage(f.state, f.root, 'goal').attempts.length, 0)
  assert.equal(f.launches, 0)
})

test('depth limit rejects a grandchild even with spare concurrency', async (t) => {
  const f = fixture(t)
  f.policy.maxConcurrent = 3
  const parent = f.binding('root')
  const coordinate = f.request('coordinator', f.lead, { model: 'small' })
  f.open().admit(parent, coordinate)
  await f.open().dispatch(parent.attemptId)
  await f.open().observe(parent.attemptId)
  const child = f.binding('nested', 'worker', 'extra')
  const nested = f.open('worker')
  nested.admit(child, {
    ...coordinate,
    parentAttemptId: parent.attemptId,
    parentModel: 'small',
  })
  await nested.dispatch(child.attemptId)
  await nested.observe(child.attemptId)
  assert.throws(
    () =>
      f.open('extra').admit(
        f.binding('too-deep', 'extra', 'reviewer'),
        f.request('reviewer', f.review, {
          parentAttemptId: child.attemptId,
          parentModel: 'small',
        }),
      ),
    /depth limit/u,
  )
  assert.equal(f.launches, 2)
  await f.finish(child.attemptId)
  await f.reconcile(child.attemptId, 'worker')
  await f.finish(parent.attemptId)
  await f.reconcile(parent.attemptId)
})

test('a new goal snapshot revokes a previously attested assignment', async (t) => {
  const f = fixture(t)
  const b = f.binding('stale')
  f.open().admit(b, f.request('writer', f.write))
  await f.open().dispatch(b.attemptId)
  appendGoalEvents(f.state, 'goal', [
    {
      id: 'refresh',
      expectedRevision: b.goalRevision,
      actor: { id: 'lead', role: 'lead' },
      at: new Date().toISOString(),
      change: {
        type: 'snapshot',
        reason: 'Checks changed',
        snapshot: {
          ...f.boundary.snapshot(),
          inputs: { checks: sha256('new checks') },
        },
      },
    },
  ])
  await assert.rejects(() => f.effect(b.attemptId), /Goal changed/u)
  await f.finish(b.attemptId)
  await f.reconcile(b.attemptId)
  assert.equal(readFileSync(f.product, 'utf8'), 'original')
})

test('a partial reconciliation cannot release a reservation on restart', (t) => {
  const f = fixture(t)
  f.open().admit(f.binding('pending'), f.request('writer', f.write))
  const record = readSupervision(f.state, f.root)
  const journal = path.join(f.state, 'supervision', sha256(f.root) + '.json')
  const broken = JSON.stringify({
    ...record,
    attempts: [{ ...record.attempts[0], reconciliation: { cancelled: true } }],
  })
  writeFileSync(journal, broken)
  assert.throws(
    () => f.open().admit(f.binding('next'), f.request('writer', f.write)),
    /Invalid supervision history/u,
  )
  assert.equal(readFileSync(journal, 'utf8'), broken)
})
