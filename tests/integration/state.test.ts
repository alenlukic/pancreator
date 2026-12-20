import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { getRunStatus, quarantineRunForAgent } from '../../src/lib/engine.js'
import { tickHypervisor } from '../../src/lib/hypervisor.js'
import {
  eventPath,
  liveRunsBoundToWorktree,
  loadState,
  loadStateRevision,
  readStageHistoryDetails,
  persist,
  statePath,
} from '../../src/lib/state.js'
import type {
  RunState,
  RunStatus,
  StageHistoryItem,
  WorktreeClaimTransfer,
} from '../../src/lib/types.js'
import { createFixture, writeJson } from '../helpers.js'
import { createRun } from '../run-helpers.js'
import { createTestTempDirectory } from '../temp.js'

test('loadState surfaces an invalid run state', () => {
  const root = createTestTempDirectory('invalid-run-state-')
  const runId = 'invalid-run'

  writeJson(statePath(root, runId), { schema_version: 1 })

  assert.throws(
    () => loadState(root, runId),
    /state\.json\.run_id MUST be a non-empty string/u,
  )
})

test('state events use recoverable content-addressed references', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const event = JSON.parse(
    readFileSync(eventPath(root, state.run_id), 'utf8')
      .trim()
      .split('\n')
      .at(-1) ?? '{}',
  ) as {
    state_after?: unknown
    state_ref?: { path?: string; sha256?: string }
  }

  assert.equal(event.state_after, undefined)
  assert.match(event.state_ref?.sha256 ?? '', /^[a-f0-9]{64}$/u)
  assert.ok(event.state_ref?.path)
  assert.ok(existsSync(path.join(root, event.state_ref.path)))

  writeFileSync(
    statePath(root, state.run_id),
    `${JSON.stringify({ ...state, revision: 0 }, null, 2)}\n`,
  )

  const recovered = loadState(root, state.run_id)

  assert.equal(recovered.revision, state.revision)

  const firstRevision = state.revision
  const firstTitle = state.title

  state.title = 'Second revision'
  persist(root, state, 'title_changed')

  state.title = 'Third revision'
  persist(root, state, 'title_changed')

  assert.equal(
    loadStateRevision(root, state.run_id, firstRevision).title,
    firstTitle,
  )
  assert.equal(
    loadStateRevision(root, state.run_id, firstRevision + 1).title,
    'Second revision',
  )
  assert.equal(
    loadStateRevision(root, state.run_id, firstRevision + 2).title,
    'Third revision',
  )
})

test('oversized event payloads externalize below the line budget', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })

  persist(root, state, 'large_fixture_event', {
    detail: 'x'.repeat(70 * 1024),
  })

  const line =
    readFileSync(eventPath(root, state.run_id), 'utf8')
      .trim()
      .split('\n')
      .at(-1) ?? ''
  const event = JSON.parse(line) as {
    payload_ref?: { path?: string; sha256?: string }
  }

  assert.ok(Buffer.byteLength(line, 'utf8') < 64 * 1024)
  assert.match(event.payload_ref?.sha256 ?? '', /^[a-f0-9]{64}$/u)
  assert.ok(event.payload_ref?.path)
  assert.ok(existsSync(path.join(root, event.payload_ref.path)))
})

test('full repository deltas externalize before state persistence', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const diagnostic = {
    kind: 'command' as const,
    command: 'npm test',
    diagnostic: 'failure',
    count: 101,
  }
  const history: StageHistoryItem = {
    stage: 'implement',
    attempt: 1,
    invocation_id: 'implement-1',
    output_path: 'output.json',
    outcome: 'failure',
    submitted_at: new Date().toISOString(),
    workspace_fingerprint: 'fixture',
    validation_errors: [],
    deterministic: [
      {
        id: 'implement.tests',
        type: 'shell',
        hard: true,
        passed: false,
        workspace_fingerprint: 'fixture',
        repository_check_delta: {
          new: [diagnostic],
          fixed: [],
          carried: [],
          counts: { new: 101, fixed: 0, carried: 0 },
          full: { new: [diagnostic], fixed: [], carried: [] },
        },
      },
    ],
  }

  state.stage_history.push(history)
  persist(root, state, 'stage_recorded')

  const delta = state.stage_history[0]?.deterministic[0]?.repository_check_delta

  assert.equal(delta?.full, undefined)
  assert.match(delta?.full_delta_ref?.sha256 ?? '', /^[a-f0-9]{64}$/u)
  assert.ok(delta?.full_delta_ref?.path)
  assert.deepEqual(delta?.full_delta_ref?.counts, {
    new: 101,
    fixed: 0,
    carried: 0,
  })
  assert.ok(existsSync(path.join(root, delta.full_delta_ref.path)))
})

test('audited-scale stage history stays within the state budget', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const diagnostics = Array.from({ length: 101 }, (_, index) => ({
    kind: 'command' as const,
    command: 'npm test',
    diagnostic: `failure-${index}`,
    count: 1,
  }))

  for (let attempt = 1; attempt <= 14; attempt += 1) {
    state.stage_history.push({
      stage: 'implement',
      attempt,
      invocation_id: `implement-${attempt}`,
      output_path: `output-${attempt}.json`,
      outcome: 'failure',
      submitted_at: new Date().toISOString(),
      workspace_fingerprint: `fixture-${attempt}`,
      validation_errors: [],
      deterministic: Array.from({ length: 4 }, (_, gate) => ({
        id: `gate-${gate}`,
        type: 'shell' as const,
        hard: true,
        passed: false,
        workspace_fingerprint: `fixture-${attempt}`,
        repository_check_delta: {
          new: diagnostics.slice(0, 100),
          fixed: [],
          carried: [],
          counts: { new: 101, fixed: 0, carried: 0 },
          full: { new: diagnostics, fixed: [], carried: [] },
        },
      })),
    })
  }

  persist(root, state, 'audited_scale_fixture')

  assert.ok(
    Buffer.byteLength(readFileSync(statePath(root, state.run_id)), 'utf8') <
      100_000,
  )
  assert.ok(
    state.stage_history.every((history) =>
      history.deterministic.every(
        (result) =>
          result.repository_check_delta?.new.length === 0 &&
          result.repository_check_delta.full_delta_ref !== undefined,
      ),
    ),
  )
})

test('ordinary historical diagnostics and successful self-criteria are compacted without loss', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const diagnostic = {
    kind: 'command' as const,
    command: 'npm test',
    diagnostic: 'diagnostic '.repeat(500),
    count: 1,
  }
  const history: StageHistoryItem = {
    stage: 'implement',
    attempt: 1,
    invocation_id: 'implement-1',
    output_path: 'output.json',
    outcome: 'failure',
    submitted_at: new Date().toISOString(),
    workspace_fingerprint: 'fixture',
    validation_errors: [],
    deterministic: [
      {
        id: 'implement.tests',
        type: 'shell',
        hard: true,
        passed: false,
        workspace_fingerprint: 'fixture',
        repository_check_delta: { new: [diagnostic], carried: [], fixed: [] },
      },
    ],
    self_criteria: [
      {
        id: 'passed',
        result: 'pass',
        evidence: ['evidence.md'],
        explanation: 'passed '.repeat(500),
      },
      {
        id: 'failed',
        result: 'fail',
        evidence: ['failure.md'],
        explanation: 'preserve retry context',
      },
    ],
  }

  state.stage_history.push(history)
  persist(root, state, 'stage_recorded')
  const compact = loadState(root, state.run_id).stage_history[0]
  assert.ok(compact)

  assert.ok(compact.details_ref)
  assert.deepEqual(compact.deterministic[0]?.repository_check_delta?.counts, {
    new: 1,
    carried: 0,
    fixed: 0,
  })
  assert.equal(
    compact.self_criteria?.[1]?.explanation,
    'preserve retry context',
  )
  assert.deepEqual(readStageHistoryDetails(root, compact), {
    deterministic: history.deterministic,
    self_criteria: history.self_criteria,
  })
  persist(root, state, 'another_transition')
  assert.deepEqual(state.stage_history[0]?.details_ref, compact.details_ref)
  assert.ok(compact.details_ref)
  writeFileSync(path.join(root, compact.details_ref.path), '{}')
  assert.throws(
    () => readStageHistoryDetails(root, compact),
    /checksum mismatch/u,
  )
})

test('project configuration overrides the state-size budget', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const configPath = path.join(root, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >

  writeFileSync(
    configPath,
    `${JSON.stringify({ ...config, state_size_budget_bytes: 1 }, null, 2)}\n`,
  )

  assert.throws(
    () => persist(root, state, 'budget_fixture'),
    /1-byte budget after compaction/u,
  )
})

test('run status reports registry-backed agent health', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  state.current_invocation = {
    id: 'implement-1',
    json_path: 'invocation.json',
    markdown_path: 'invocation.md',
    output_path: 'output.json',
    prepared_at: '2020-01-01T00:00:00.000Z',
    last_activity_at: '2020-01-01T00:00:00.000Z',
  }
  state.pending_action = {
    type: 'invoke_agent',
    persona: 'coder',
    path: 'invocation.md',
  }
  writeFileSync(
    statePath(root, state.run_id),
    `${JSON.stringify(state, null, 2)}\n`,
  )
  tickHypervisor(root, {
    now: '2026-08-21T12:00:00.000Z',
    observations: [
      {
        agent_id: 'agent-1',
        run_id: state.run_id,
        invocation_id: 'implement-1',
        persona: 'coder',
        executor: 'cursor',
        process_alive: true,
        last_transcript_at: '2026-08-21T11:59:59.000Z',
      },
    ],
  })

  const status = getRunStatus(root, state.run_id, { json: true })

  assert.equal(typeof status, 'object')

  if (typeof status !== 'string') {
    assert.equal(status.agent_health?.health, 'running')
    assert.equal(status.agent_health?.agent_id, 'agent-1')
  }
})

test('recovery quarantine pauses the run for an operator decision', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const paused = quarantineRunForAgent(
    root,
    state.run_id,
    'agent-1',
    'The same recovery signature failed twice.',
  )

  assert.equal(paused.status, 'paused')
  assert.equal(paused.pending_action.type, 'operator_decision')
  assert.equal(
    paused.operator_pause?.prior_pending_action.type,
    'prepare_invocation',
  )
  assert.match(
    readFileSync(eventPath(root, state.run_id), 'utf8'),
    /"type":"hypervisor_agent_quarantined"/u,
  )
})

test('persist rejects payloads that shadow reserved event envelope keys', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })

  // The audited run recorded an operator decision whose payload key
  // `revision` overwrote the event's state revision, corrupting the recovery
  // chain. A colliding payload key must fail loudly at the persist boundary.
  assert.throws(
    () => persist(root, state, 'fixture_event', { revision: 1 }),
    /reserved envelope key 'revision'/u,
  )
})

test('a run occupies a worktree while it is not terminal, by binding or workspace', () => {
  const root = createFixture()
  const statuses: RunStatus[] = [
    'running',
    'awaiting_supervisor',
    'awaiting_operator',
    'paused',
    'succeeded',
    'failed',
    'canceled',
  ]
  const worktree = {
    name: 'shared',
    path: 'worktrees/operator/shared',
    branch: 'shared',
  }

  let sequence = 0
  const writeRun = (
    status: RunStatus,
    binding: Partial<Pick<RunState, 'managed_worktree' | 'workspace_root'>>,
  ): string => {
    sequence += 1

    const runId = `run-${sequence}-${status}`

    // The narrowest record `loadState` accepts: the helper judges status and
    // binding, so nothing else about the run matters here.
    writeJson(statePath(root, runId), {
      schema_version: 2,
      run_id: runId,
      workflow_slug: 'delivery',
      title: runId,
      status,
      current_stage: 'implement',
      pending_action: { type: 'prepare_invocation' },
      current_invocation: null,
      stage_history: [],
      attempts: {},
      revision: 1,
      workspace_root: '.',
      ...binding,
    })

    return runId
  }
  const bound = statuses.map((status) =>
    writeRun(status, { managed_worktree: worktree }),
  )
  const byWorkspace = writeRun('running', { workspace_root: worktree.path })
  const elsewhere = writeRun('running', {
    managed_worktree: { ...worktree, name: 'other' },
  })

  // One liveness set serves every caller: a paused run or one waiting on the
  // operator resumes into the same worktree, so it still occupies it.
  assert.deepEqual(
    liveRunsBoundToWorktree(root, worktree.name)
      .map((state) => state.run_id)
      .sort(),
    bound.slice(0, 4).sort(),
  )

  // A run bound by workspace root counts only when the caller can name the
  // worktree record that the root resolves to.
  assert.deepEqual(
    liveRunsBoundToWorktree(root, worktree.name, worktree)
      .map((state) => state.run_id)
      .sort(),
    [...bound.slice(0, 4), byWorkspace].sort(),
  )
  assert.equal(
    liveRunsBoundToWorktree(root, worktree.name, worktree).some(
      (state) => state.run_id === elsewhere,
    ),
    false,
  )
})

test('a transferred-away claim unbinds the subsumed run without touching liveness', () => {
  const root = createFixture()
  const worktree = {
    name: 'transferred',
    path: 'worktrees/operator/transferred',
    branch: 'transferred',
  }
  const writeRun = (
    runId: string,
    transfer?: WorktreeClaimTransfer,
  ): string => {
    writeJson(statePath(root, runId), {
      schema_version: 2,
      run_id: runId,
      workflow_slug: 'delivery',
      title: runId,
      status: 'running',
      current_stage: 'implement',
      pending_action: { type: 'prepare_invocation' },
      current_invocation: null,
      stage_history: [],
      attempts: {},
      revision: 1,
      workspace_root: worktree.path,
      managed_worktree: worktree,
      ...(transfer ? { worktree_claim_transfer: transfer } : {}),
    })

    return runId
  }
  const transfer: WorktreeClaimTransfer = {
    role: 'released',
    worktree: worktree.name,
    from_run_id: 'subsumed-run',
    to_run_id: 'adopting-run',
    waiver_id: 'waiver-1',
    timestamp: '2026-09-13T00:00:00.000Z',
  }

  writeRun('subsumed-run', transfer)
  writeRun('adopting-run', { ...transfer, role: 'adopted' })

  // Both runs stay live. Only the released claim leaves the occupancy set,
  // so the one helper remains the single definition.
  assert.deepEqual(
    liveRunsBoundToWorktree(root, worktree.name).map((state) => state.run_id),
    ['adopting-run'],
  )
  assert.deepEqual(
    liveRunsBoundToWorktree(root, worktree.name, worktree).map(
      (state) => state.run_id,
    ),
    ['adopting-run'],
  )
  assert.equal(loadState(root, 'subsumed-run').status, 'running')

  // A release recorded against another worktree does not unbind this one.
  writeRun('other-worktree-release', {
    ...transfer,
    worktree: 'somewhere-else',
    from_run_id: 'other-worktree-release',
  })

  assert.deepEqual(
    liveRunsBoundToWorktree(root, worktree.name)
      .map((state) => state.run_id)
      .sort(),
    ['adopting-run', 'other-worktree-release'],
  )
})

test('100 completed transitions are paged, checksum verified and recoverable', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })
  const previous = readFileSync(statePath(root, state.run_id), 'utf8')

  for (let i = 0; i < 100; i++) {
    state.stage_history.push({
      stage: 'implement',
      attempt: i + 1,
      invocation_id: `implement-${i}`,
      output_path: `output-${i}.json`,
      outcome: 'failure',
      submitted_at: new Date().toISOString(),
      workspace_fingerprint: `fp-${i}`,
      validation_errors: [],
      deterministic: [
        {
          id: 'gate',
          type: 'shell',
          hard: true,
          passed: false,
          explanation: 'diagnostic '.repeat(400),
          workspace_fingerprint: `fp-${i}`,
        },
      ],
    })
  }
  persist(root, state, 'hundred_transitions')
  const file = statePath(root, state.run_id)
  const raw = readFileSync(file, 'utf8')
  assert.ok(Buffer.byteLength(raw) < 100_000)
  assert.ok(JSON.parse(raw).stage_history_pages.length > 0)
  assert.deepEqual(
    loadState(root, state.run_id).stage_history,
    state.stage_history,
  )
  writeFileSync(file, previous)
  const recovered = loadState(root, state.run_id)
  assert.deepEqual(recovered.stage_history, state.stage_history)
  assert.equal(readFileSync(file, 'utf8'), raw)
  const ref = JSON.parse(raw).stage_history_pages[0]
  const page = path.join(
    path.dirname(file),
    `stage-history-page-${ref.sha256}.json`,
  )
  writeFileSync(page, '[]\n')
  assert.throws(() => loadState(root, state.run_id), /checksum mismatch/u)
})
