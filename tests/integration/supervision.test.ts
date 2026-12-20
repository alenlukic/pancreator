import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { goalReceipt } from '../../src/lib/goals/inputs.js'
import { replayGoal } from '../../src/lib/goals/model.js'
import { appendGoalEvents, readGoal } from '../../src/lib/goals/store.js'
import type { GoalSnapshot } from '../../src/lib/goals/types.js'
import { sha256 } from '../../src/lib/io.js'
import {
  SupervisionController,
  supervisionState,
} from '../../src/lib/supervision/controller.js'
import {
  activeAttempt,
  readSupervision,
} from '../../src/lib/supervision/store.js'
import type {
  AttemptBinding,
  DirectObservation,
  LaunchIdentity,
  SupervisionBoundary,
} from '../../src/lib/supervision/types.js'
import { createTestTempDirectory } from '../temp.js'

/** Fixture-owned nondelegating worker. Its exact program cannot spawn a child
 * or write outside its single path. Exit and close are captured independently.
 * This broker deliberately has no dependency on a watch or agent activity index. */
function fixture(t: { after: (fn: () => void) => void }) {
  const root = realpathSync(createTestTempDirectory('supervision-'))
  const state = path.join(root, 'state')
  const output = path.join(root, 'product.txt')
  mkdirSync(state)
  writeFileSync(output, 'original')
  const snapshot = (): GoalSnapshot => ({
    workspaceId: 'fixture',
    workspaceRoot: root,
    revision: 'fixture-revision',
    fingerprint: sha256(readFileSync(output)),
    inputs: { repositoryChecks: sha256('fixture-checks') },
  })
  const goal = appendGoalEvents(state, 'goal', [
    {
      id: 'create',
      expectedRevision: 0,
      actor: { id: 'operator', role: 'operator' },
      at: new Date().toISOString(),
      change: {
        type: 'create',
        request: 'Update fixture output',
        constraints: ['Do not touch other files'],
        criteria: [
          {
            id: 'C1',
            description: 'Update product',
            source: 'operator',
            inferred: false,
          },
        ],
        snapshot: snapshot(),
      },
    },
  ])
  const view = replayGoal(goal)
  const binding: AttemptBinding = {
    attemptId: 'full-attempt-0001',
    assignmentId: 'assignment',
    goalId: 'goal',
    goalRevision: view.revision,
    objectiveRevision: view.objectiveRevision,
    snapshotDigest: sha256(view.snapshot),
    workspace: root,
    parentId: 'lead',
    workerId: 'worker',
    adapterId: 'fixture-broker-v1',
    instructionDigest: sha256('Exact fixture program'),
    writePaths: ['product.txt'],
  }

  const qualifications = {
    adapterId: binding.adapterId,
    independentObservation: true,
    boundedCalls: true,
    exclusiveWrites: true,
    rootRecovery: true,
    limits: { maxGapMs: 2000, probeMs: 100, launchMs: 500 },
  }

  let child: ChildProcess | undefined
  let launch: LaunchIdentity | undefined
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
  let drained = false

  let audit = true
  let failRegistration = false
  let probeMode: 'ok' | 'hang' | 'stale' | 'unknown' = 'ok'
  let dispatchAllowed = true

  let launches = 0
  let reconciliationAllowed = true
  let probeDelay = 0
  let observations = 0
  t.after(() => {
    if (child && !exit) {
      child.kill('SIGKILL')
    }
  })
  const boundary: SupervisionBoundary = {
    qualification: () => qualifications,
    authorize: (action, supplied) =>
      supplied.parentId === 'lead' &&
      (action !== 'dispatch' || dispatchAllowed),
    snapshot,
    launch: async (supplied) => {
      launches++
      assert.equal(
        activeAttempt(readSupervision(state, root))?.dispatchStartedAt !==
          undefined,
        true,
      )
      assert.deepEqual(supplied, binding)
      child = spawn(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs'); fs.writeFileSync(process.argv[1], 'updated'); process.stdout.write('reported pass\\n'); process.stdin.resume(); process.stdin.once('data', () => process.exit(17))`,
          output,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      )
      const processHandle = child
      child.once('exit', (code, signal) => {
        exit = { code, signal }
      })
      child.once('close', () => {
        drained = true
      })
      await once(child, 'spawn')
      launch = {
        handle: `worker:${processHandle.pid}`,
        launchIdentity: `broker:${supplied.attemptId}:${processHandle.pid}`,
      }

      // Parent loses the registration response after the worker already ran.
      if (failRegistration) {
        throw new Error('registration response lost')
      }

      return launch
    },
    probe: async (supplied, registered, challenge) => {
      observations++

      if (probeMode === 'hang') {
        return await new Promise<DirectObservation>(() => {})
      }

      if (probeDelay) {
        await delay(probeDelay)
      }

      assert.ok(launch)

      if (registered) {
        assert.deepEqual(registered, launch)
      }
      const fact: Omit<DirectObservation, 'receipt'> = {
        binding:
          probeMode === 'stale'
            ? { ...supplied, attemptId: 'full-attempt-0000' }
            : supplied,
        challenge,
        source: 'independent-executor',
        launch,
        execution:
          probeMode === 'unknown' ? 'unknown' : exit ? 'exited' : 'running',
        ...(exit?.code !== null && exit?.code !== undefined
          ? { exitCode: exit.code }
          : {}),
        ...(exit?.signal ? { signal: exit.signal } : {}),
        output: drained ? 'drained' : 'pending',
        writers:
          probeMode === 'unknown' ? 'unknown' : exit ? 'excluded' : 'present',
        descendants: [],
        audit: exit && audit ? 'final' : 'pending',
        reportedOutcome: 'pass',
      }
      const receipt = path.join(state, `probe-${challenge}.json`)
      writeFileSync(receipt, JSON.stringify(fact), { flag: 'wx' })
      return { ...fact, receipt: goalReceipt(receipt) }
    },
    reconcile: (supplied, observation) => {
      assert.deepEqual(supplied, binding)
      assert.ok(exit && drained)
      const current = snapshot()
      const file = path.join(
        state,
        `reconciliation-${observation.challenge}.json`,
      )
      writeFileSync(
        file,
        JSON.stringify({
          snapshot: current,
          exit,
          actualOutput: readFileSync(output, 'utf8'),
        }),
      )
      return {
        snapshot: current,
        receipt: goalReceipt(file),
        reason:
          'Reconciled actual fixture bytes and process exit, no descendants',
        writersExcluded: reconciliationAllowed,
      }
    },
  }
  const open = () => new SupervisionController(state, root, 'lead', boundary)
  return {
    root,
    state,
    binding,
    qualifications,
    boundary,
    open,
    output,
    get launches() {
      return launches
    },
    get observations() {
      return observations
    },
    setProbeMode(mode: typeof probeMode) {
      probeMode = mode
    },
    setProbeDelay(ms: number) {
      probeDelay = ms
    },
    setAudit(value: boolean) {
      audit = value
    },
    setFailRegistration(value: boolean) {
      failRegistration = value
    },
    setDispatchAllowed(value: boolean) {
      dispatchAllowed = value
    },
    setReconciliationAllowed(value: boolean) {
      reconciliationAllowed = value
    },
    async finish() {
      assert.ok(child)
      const closed = once(child, 'close')
      const stdin = child.stdin
      assert.ok(stdin)
      stdin.write('finish')
      await closed
    },
  }
}

test('lost registration, frozen watcher and early output: recover actual attempt, not an optimistic verdict', async (t) => {
  const f = fixture(t)
  let parent = f.open()
  parent.reserve(f.binding)
  f.setFailRegistration(true)
  const dispatched = await parent.dispatch(f.binding.attemptId)
  assert.match(dispatched.dispatchError ?? '', /registration response lost/u)
  assert.equal(dispatched.launch, undefined)
  parent = f.open()
  await assert.rejects(
    () => parent.dispatch(f.binding.attemptId),
    /already intended/u,
  )
  assert.throws(
    () => parent.reserve({ ...f.binding, attemptId: 'replacement' }),
    /still reserved/u,
  )
  // No watch notification. The normal watcher/ledger is frozen throughout.
  writeFileSync(
    path.join(f.state, 'watch-frozen.jsonl'),
    '{"state":"completed"}\n',
  )
  const running = await parent.observe(f.binding.attemptId)
  assert.equal(running.fact?.execution, 'running')
  assert.equal(running.fact?.reportedOutcome, 'pass')
  assert.equal(supervisionState(parent.read(f.binding.attemptId)), 'running')
  assert.equal(f.launches, 1)
  assert.throws(
    () => parent.reconcile(f.binding.attemptId, running.id),
    /terminal custody/u,
  )
  await f.finish()
  f.setAudit(false)
  const delayed = await parent.observe(f.binding.attemptId)
  assert.equal(delayed.fact?.exitCode, 17)
  assert.equal(
    supervisionState(parent.read(f.binding.attemptId)),
    'awaiting_audit',
  )
  f.setAudit(true)
  const final = await parent.observe(f.binding.attemptId)
  assert.equal(final.fact?.exitCode, 17)
  assert.equal(final.fact?.reportedOutcome, 'pass')
  assert.equal(
    supervisionState(parent.read(f.binding.attemptId)),
    'ready_to_reconcile',
  )
  parent = f.open()
  assert.throws(
    () => parent.reconcile(f.binding.attemptId, final.id),
    /parent follow-up/u,
  )
  parent.acknowledge(f.binding.attemptId, final.id)
  parent.acknowledge(f.binding.attemptId, final.id)
  parent.followUp(
    f.binding.attemptId,
    final.id,
    'Inspect failed process and actual product bytes',
  )
  parent.followUp(
    f.binding.attemptId,
    final.id,
    'Inspect failed process and actual product bytes',
  )
  f.setReconciliationAllowed(false)
  assert.throws(
    () => parent.reconcile(f.binding.attemptId, final.id),
    /not reconciled/u,
  )
  f.setReconciliationAllowed(true)
  const reconciled = parent.reconcile(f.binding.attemptId, final.id)
  assert.equal(reconciled.acknowledgments.length, 1)
  assert.equal(reconciled.followUps.length, 1)
  assert.equal(supervisionState(reconciled), 'reconciled')
  assert.equal(readFileSync(f.output, 'utf8'), 'updated')
  assert.equal(replayGoal(readGoal(f.state, 'goal')).acceptance, null)
  assert.equal(activeAttempt(readSupervision(f.state, f.root)), undefined)
  assert.equal(f.launches, 1)
})

test('independent deadline returns explicit uncertainty, rejects stale identity and retains exclusive reservation', async (t) => {
  const f = fixture(t)
  const parent = f.open()
  parent.reserve(f.binding)
  await parent.dispatch(f.binding.attemptId)
  const before = await parent.observe(f.binding.attemptId)
  f.setProbeMode('hang')
  const started = performance.now()
  const blocked = await parent.wait(f.binding.attemptId, 50, 150)
  assert.ok(performance.now() - started < 1000)
  const missing = blocked.observations.at(-1)
  assert.ok(missing)
  assert.match(missing.blocker ?? '', /deadline/u)
  assert.equal(missing.owner, 'lead')
  assert.equal(supervisionState(blocked), 'uncertain')
  assert.throws(
    () => f.open().reserve({ ...f.binding, attemptId: 'another' }),
    /still reserved/u,
  )
  f.setProbeMode('stale')
  const stale = await f.open().observe(f.binding.attemptId)
  assert.match(stale.blocker ?? '', /mismatched/u)
  assert.ok(stale.gapMs >= missing.gapMs)
  assert.ok(stale.startedAt >= before.startedAt)
  f.setProbeMode('unknown')
  const unknown = await parent.observe(f.binding.attemptId)
  assert.match(unknown.blocker ?? '', /unresolved/u)
  assert.equal(supervisionState(parent.read(f.binding.attemptId)), 'uncertain')
  f.setProbeMode('ok')
  await f.finish()
  const recovered = await parent.observe(f.binding.attemptId)
  assert.equal(recovered.fact?.exitCode, 17)
  assert.equal(f.launches, 1)
})

test('admission is explicit, rechecks dispatch authority and current input, rejects ambiguous scope and attempts', async (t) => {
  const f = fixture(t)
  const parent = f.open()
  f.qualifications.independentObservation = false
  assert.throws(() => parent.reserve(f.binding), /not qualified/u)
  f.qualifications.independentObservation = true
  assert.throws(
    () => parent.reserve({ ...f.binding, writePaths: ['../outside'] }),
    /scope/u,
  )
  parent.reserve(f.binding)
  assert.deepEqual(parent.reserve(f.binding).binding, f.binding)
  assert.throws(
    () => parent.reserve({ ...f.binding, workerId: 'other' }),
    /Conflicting attempt replay/u,
  )
  f.setDispatchAllowed(false)
  await assert.rejects(() => parent.dispatch(f.binding.attemptId), /denied/u)
  f.setDispatchAllowed(true)
  writeFileSync(f.output, 'unexpected change')
  await assert.rejects(
    () => parent.dispatch(f.binding.attemptId),
    /input changed/u,
  )
  assert.equal(f.launches, 0)
})

test('slow probe time is charged to a finite observation window and overdue gaps survive restart', async (t) => {
  const f = fixture(t)
  f.qualifications.limits.maxGapMs = 150
  f.qualifications.limits.probeMs = 80
  const parent = f.open()
  parent.reserve(f.binding)
  await parent.dispatch(f.binding.attemptId)
  await parent.observe(f.binding.attemptId)
  await delay(170)
  const recovered = await f.open().observe(f.binding.attemptId)
  assert.ok(recovered.overdueMs > 0)
  f.setProbeDelay(60)
  const start = performance.now()
  await parent.wait(f.binding.attemptId, 50, 120)
  assert.ok(performance.now() - start < 500)
  await f.finish()
})
