import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  handlePreToolUse,
  handlePostToolUse,
  handleSubagentStart,
  handleSubagentStop,
} from '../../src/lib/agent-index/hooks.js'
import { readAgentActivity } from '../../src/lib/agent-index/activity.js'
import { recordHookHealth } from '../../src/lib/agent-index/health.js'
import { readWorkerHookHealth } from '../../src/lib/agent-index/health-worker.js'
import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import { assertWorkerNotStillActive } from '../../src/lib/engine/submit-checks.js'
import { submitOutput } from '../../src/lib/engine.js'
import { attachTargetInstructionEvidence } from '../helpers.js'
import type { StageDefinition, StageOutput } from '../../src/lib/types.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import {
  readLaunchRecord,
  recordInvocationLaunch,
  watchInvocation,
} from '../../src/lib/watch.js'
import { readText } from '../../src/lib/io.js'
import { createTestTempDirectory } from '../temp.js'
import {
  CADENCE_SECONDS,
  currentInvocation,
  fakeClock,
  fillPreparedOutput,
  preparedRun,
} from './watch-helpers.js'

function register(
  root: string,
  runId: string,
  invocationId: string,
  handle: string,
) {
  handleSubagentStart(root, {
    event: 'subagentStart',
    subagent_id: handle,
    conversation_id: 'parent',
    parent_conversation_id: 'parent',
    task: `Read runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.md first.`,
  })
}
function record(
  root: string,
  runId: string,
  invocationId: string,
  handle: string,
  retry = false,
) {
  return recordDelegatedWorker(root, runId, {
    invocationId,
    handle,
    role: 'worker',
    launchMode: 'background',
    newAttempt: retry,
  }).record
}
function readCall(
  root: string,
  handle: string,
  id: string,
  transcript?: string,
) {
  handlePreToolUse(root, {
    event: 'preToolUse',
    conversation_id: handle,
    tool_name: 'Read',
    tool_use_id: id,
    tool_input: { path: 'notes.txt' },
    ...(transcript ? { transcript_path: transcript } : {}),
  })
}
function stop(root: string, handle: string, status: string) {
  handleSubagentStop(root, {
    event: 'subagentStop',
    subagent_id: handle,
    status,
  })
}

// Missing postToolUseFailure and subagentStop, as in the supplied trace run.
// A real completed watch must allow the same stable output to be submitted,
// but elapsed time, an old completion, or a changed file alone cannot.
test('stale Read needs a matching completed watch; renewed activity or changed output invalidates it', async (t) => {
  const { root, state, invocationId, outputPath } = preparedRun()
  const invocation = currentInvocation(root, state)
  const clock = fakeClock()
  t.mock.timers.enable({ apis: ['Date'], now: clock.now() })
  register(root, state.run_id, invocationId, 'worker-stale')
  const early = new Date().toISOString()
  readCall(root, 'worker-stale', 'lost-read')
  t.mock.timers.tick(1000)
  await clock.sleep(1000)
  const launch = record(root, state.run_id, invocationId, 'worker-stale')
  assert.equal(launch.launched_at, early)
  assert.ok(launch.recorded_at)
  assert.ok(Date.parse(launch.recorded_at) > Date.parse(launch.launched_at))
  fillPreparedOutput(root, state)
  const authored = JSON.parse(
    readFileSync(path.join(root, outputPath), 'utf8'),
  ) as StageOutput
  attachTargetInstructionEvidence(root, authored, ['AGENTS.md'])
  writeFileSync(
    path.join(root, outputPath),
    JSON.stringify(authored, null, 2) + '\n',
  )
  const assertActive = () =>
    assertWorkerNotStillActive(root, invocation, 'cursor', {
      persona: 'coder',
    } as StageDefinition)
  await clock.sleep(301_000)
  t.mock.timers.tick(301_000)
  assert.throws(assertActive, { code: 'WORKER_STILL_ACTIVE' })
  const watch = () =>
    watchInvocation(root, state.run_id, {
      workerHandle: 'worker-stale',
      cadenceSeconds: CADENCE_SECONDS,
      ...clock,
      sleep: async (ms) => {
        await clock.sleep(ms)
        t.mock.timers.tick(ms)
      },
    })
  const watched = await watch()
  assert.equal(watched.state, 'completed')
  assert.doesNotThrow(assertActive)
  // The stale record is not converted into an invented stop event.
  assert.equal(
    readAgentActivity(root, 'worker-stale', Date.now(), 1)?.stop,
    null,
  )
  const output = readFileSync(path.join(root, outputPath), 'utf8')
  writeFileSync(path.join(root, outputPath), output + '\n')
  assert.throws(assertActive, { code: 'WORKER_STILL_ACTIVE' })
  writeFileSync(path.join(root, outputPath), output)
  assert.equal((await watch()).state, 'completed')
  readCall(root, 'worker-stale', 'new-read')
  assert.throws(assertActive, { code: 'WORKER_STILL_ACTIVE' })
  handlePostToolUse(root, {
    event: 'postToolUse',
    conversation_id: 'worker-stale',
    tool_name: 'Read',
    tool_use_id: 'new-read',
  })
  // Even a newly closed call invalidates the prior completed observation.
  assert.throws(assertActive, { code: 'WORKER_STILL_ACTIVE' })
  await clock.sleep(1000)
  t.mock.timers.tick(1000)
  assert.equal((await watch()).state, 'completed')
  assert.equal(
    submitOutput(root, state.run_id, outputPath).record.outcome,
    'success',
  )
})

test('aborted transcript authorizes retry rollover, preserves prior ledger, and prevents late prior activity from releasing submit', async () => {
  const { root, state, invocationId, outputPath } = preparedRun()
  const invocation = currentInvocation(root, state)
  const layout = resolveRunLayout(root, state.run_id)
  register(root, state.run_id, invocationId, 'old-task')
  record(root, state.run_id, invocationId, 'old-task')
  const transcript = path.join(root, 'subagents', 'old-task.jsonl')
  mkdirSync(path.dirname(transcript), { recursive: true })
  writeFileSync(transcript, '{"type":"assistant"}\n')
  readCall(root, 'old-task', 'aborted-read', transcript)
  const call = readAgentActivity(root, 'old-task', Date.now(), 1)?.open_call
  assert.ok(call)
  // The transcript is the only termination evidence, not a synthetic stop.
  // Force the WSL/filesystem clock lag rather than hoping the write races it.
  appendFileSync(transcript, '{"type":"turn_ended","status":"aborted"}\n')
  const laggingMtime = (Date.parse(call.started_at) - 500) / 1000
  utimesSync(transcript, laggingMtime, laggingMtime)
  assert.equal(
    readAgentActivity(root, 'old-task', Date.now(), 1)?.stop?.status,
    'aborted',
  )
  const oldWatch = await watchInvocation(root, state.run_id, {
    workerHandle: 'old-task',
    cadenceSeconds: CADENCE_SECONDS,
    ...fakeClock(),
  })
  assert.equal(oldWatch.state, 'unverified')
  const ledger = layout.evidence(`${invocationId}-watch.jsonl`).absolute
  const previous = readText(ledger)
  register(root, state.run_id, invocationId, 'replacement-task')
  record(root, state.run_id, invocationId, 'replacement-task', true)
  const launch = recordInvocationLaunch(root, state.run_id, invocationId, {
    workerHandle: 'replacement-task',
    defaultLaunchedAtMs: Date.now(),
    defaultSource: 'watch_arm',
  })
  assert.equal(launch.worker_handle, 'replacement-task')
  const archived = layout.evidence(`${invocationId}-worker-attempt-1`).absolute
  assert.equal(readText(path.join(archived, path.basename(ledger))), previous)
  readCall(root, 'replacement-task', 'new-task-read')
  handlePostToolUse(root, {
    event: 'postToolUse',
    conversation_id: 'replacement-task',
    tool_name: 'Read',
    tool_use_id: 'new-task-read',
  })
  fillPreparedOutput(root, state)
  const authored = JSON.parse(
    readFileSync(path.join(root, outputPath), 'utf8'),
  ) as StageOutput
  attachTargetInstructionEvidence(root, authored, ['AGENTS.md'])
  writeFileSync(
    path.join(root, outputPath),
    JSON.stringify(authored, null, 2) + '\n',
  )
  stop(root, 'replacement-task', 'completed')
  assert.equal(
    (
      await watchInvocation(root, state.run_id, {
        workerHandle: 'replacement-task',
        cadenceSeconds: CADENCE_SECONDS,
        ...fakeClock(),
      })
    ).state,
    'completed',
  )
  // The old worker unexpectedly starts doing work again. This cannot be
  // interpreted as the replacement worker, nor silently ignored at submit.
  readCall(root, 'old-task', 'late-read')
  // A newer mtime or trailing blank line alone is not a newly ended turn.
  appendFileSync(transcript, '\n')
  const touched = Date.now() / 1000
  utimesSync(transcript, touched, touched)
  assert.equal(readAgentActivity(root, 'old-task', Date.now(), 1)?.stop, null)
  assert.throws(
    () =>
      assertWorkerNotStillActive(root, invocation, 'cursor', {
        persona: 'coder',
      } as StageDefinition),
    { code: 'WORKER_STILL_ACTIVE' },
  )
  assert.equal(
    readLaunchRecord(root, state.run_id, invocationId)?.worker_handle,
    'replacement-task',
  )
  stop(root, 'old-task', 'aborted')
  assert.equal(
    submitOutput(root, state.run_id, outputPath).record.outcome,
    'success',
  )
})

test('retry cannot silently replace an unverified prior worker', () => {
  const { root, state, invocationId } = preparedRun()
  register(root, state.run_id, invocationId, 'old-live')
  record(root, state.run_id, invocationId, 'old-live')
  recordInvocationLaunch(root, state.run_id, invocationId, {
    workerHandle: 'old-live',
    defaultLaunchedAtMs: Date.now(),
    defaultSource: 'watch_arm',
  })
  readCall(root, 'old-live', 'unclosed')
  register(root, state.run_id, invocationId, 'unsafe-replacement')
  record(root, state.run_id, invocationId, 'unsafe-replacement', true)
  assert.throws(
    () =>
      recordInvocationLaunch(root, state.run_id, invocationId, {
        workerHandle: 'unsafe-replacement',
        defaultLaunchedAtMs: Date.now(),
        defaultSource: 'watch_arm',
      }),
    { code: 'WATCH_LAUNCH_IDENTITY_MISMATCH' },
  )
  assert.equal(
    readLaunchRecord(root, state.run_id, invocationId)?.worker_handle,
    'old-live',
  )
  assert.throws(
    () =>
      assertWorkerNotStillActive(
        root,
        currentInvocation(root, state),
        'cursor',
        { persona: 'coder' } as StageDefinition,
      ),
    { code: 'WORKER_STILL_ACTIVE' },
  )
})

test('three workers retain build witnesses after multiple global health rotations', () => {
  const root = createTestTempDirectory('worker-hook-health-')

  for (let n = 1; n <= 3; n++) {
    const handle = `worker-${n}`
    register(root, `run-${n}`, '99_implement-1_test', handle)
    recordHookHealth(root, 'subagentStart', 'dispatched', {
      subagent_id: handle,
    })
    recordHookHealth(root, 'preToolUse', 'dispatched', {
      conversation_id: handle,
    })
    stop(root, handle, 'completed')
    recordHookHealth(root, 'subagentStop', 'dispatched', {
      subagent_id: handle,
    })
  }
  const dir = path.join(root, 'runtime/logs/agents')

  for (let n = 0; n < 400; n++) {
    recordHookHealth(root, 'preToolUse', 'arrived', {
      fixture: 'x'.repeat(3000),
    })
  }

  const global =
    readFileSync(path.join(dir, 'hook-health.jsonl'), 'utf8') +
    readFileSync(path.join(dir, 'hook-health.jsonl.previous'), 'utf8')
  assert.ok(!global.includes('worker-1'))

  for (let n = 1; n <= 3; n++) {
    const witnesses = readWorkerHookHealth(root, `worker-${n}`)
    assert.equal(witnesses.length, 3)
    assert.ok(
      witnesses.every(
        (w) =>
          w.run_id === `run-${n}` && /^[a-f0-9]{64}$/u.test(w.entry_sha256),
      ),
    )
  }
})
