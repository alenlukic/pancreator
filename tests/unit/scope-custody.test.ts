import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  observeToolWrite,
  withinWriteRoots,
} from '../../src/lib/executors/scope-custody.js'
import {
  initializeDelegationCustody,
  updateDelegationLiveRecord,
  writeDelegationLiveLaunch,
  type DelegationLiveRecord,
  type DelegationWriteObservation,
} from '../../src/lib/executors/delegation-live.js'
import { isDelegationWriteBoundary } from '../../src/lib/executors/scope-custody.js'
import { writeJsonAtomic } from '../../src/lib/io.js'
import type {
  Invocation,
  RunState,
  StageDefinition,
} from '../../src/lib/types.js'
import { classifyControllerChanges } from '../../src/lib/validation/scope-custody.js'
import { createTestTempDirectory } from '../temp.js'

function deniedShellObservations(command: string) {
  const pending = new Map<string, string[]>()
  const observations: Omit<DelegationWriteObservation, 'evidence'>[] = []
  const events = [
    {
      type: 'tool.execution_start',
      data: { toolCallId: 'shell', toolName: 'bash', arguments: { command } },
    },
    {
      type: 'tool.execution_complete',
      data: {
        toolCallId: 'shell',
        success: false,
        error: {
          code: 'denied',
          message:
            'Permission denied because no interactive user response was available.',
        },
      },
    },
  ]

  for (const event of events) {
    observeToolWrite(JSON.stringify(event), pending, '/workspace', (item) =>
      observations.push(item),
    )
  }
  assert.equal(pending.size, 0)
  return observations
}

test('probable_edge_case: denied plain shell reads do not become write attempts', () => {
  for (const command of [
    'ls -d /private/logs/*native-smoke* /private/logs/*Scaffoldnative*',
    '/bin/ls -la /private/logs',
    'cat "/private/file with spaces"',
    "cat '/private/file with spaces'",
    'pwd',
    'ps -p 123 -o pid,comm',
  ]) {
    assert.deepEqual(deniedShellObservations(command), [], command)
  }
})

test('critical_unhappy_path: denied compound or unknown shells retain write custody', () => {
  for (const command of [
    'ls > /private/new.txt',
    'ls && touch /private/new.txt',
    'ls; touch /private/new.txt',
    'ls | tee /private/new.txt',
    'ls $(printf denied)',
    'ls `printf denied`',
    'ls "$(printf denied)"',
    'cat <(printf data)',
    'ls\ntouch /private/new.txt',
    'unknown-command /private/file',
  ]) {
    assert.deepEqual(
      deniedShellObservations(command),
      [{ path: '<unresolved denied write>', outcome: 'denied' }],
      command,
    )
  }
})

test('write authorization resolves missing leaves and rejects lexical and symlink escapes', () => {
  const root = createTestTempDirectory('scope-roots-')
  const allowed = path.join(root, 'allowed')
  const foreign = path.join(root, 'foreign')
  mkdirSync(allowed)
  mkdirSync(foreign)
  symlinkSync(foreign, path.join(allowed, 'escape'))
  assert.equal(withinWriteRoots(path.join(allowed, 'new.txt'), [allowed]), true)
  assert.equal(
    withinWriteRoots(path.join(allowed, '../foreign/new.txt'), [allowed]),
    false,
  )
  assert.equal(
    withinWriteRoots(path.join(allowed, 'escape/new.txt'), [allowed]),
    false,
  )
  assert.equal(withinWriteRoots('relative.txt', [allowed]), false)
})

test('tool writes retain denied and completed write evidence without interpreting read failures as writes', () => {
  const pending = new Map<string, string[]>()
  const observations: Omit<DelegationWriteObservation, 'evidence'>[] = []
  const emit = (type: string, data: object) =>
    observeToolWrite(
      JSON.stringify({ type, data }),
      pending,
      '/workspace',
      (item) => observations.push(item),
    )
  emit('tool.execution_start', {
    toolCallId: '1',
    toolName: 'create',
    arguments: { path: '../foreign/file.txt' },
  })

  emit('tool.execution_complete', {
    toolCallId: '1',
    success: false,
    result: { content: 'EPERM: operation not permitted' },
  })
  emit('tool.execution_start', {
    toolCallId: '2',
    toolName: 'edit',
    arguments: { path: 'source.ts' },
  })
  emit('tool.execution_complete', { toolCallId: '2', success: true })
  emit('tool.execution_start', {
    toolCallId: '3',
    toolName: 'view',
    arguments: { path: '/private/read.txt' },
  })
  emit('tool.execution_complete', {
    toolCallId: '3',
    success: false,
    result: 'permission denied',
  })
  emit('tool.execution_start', {
    toolCallId: '4',
    toolName: 'bash',
    arguments: { command: 'write outside' },
  })
  emit('tool.execution_complete', {
    toolCallId: '4',
    success: false,
    result: 'EACCES',
  })
  assert.deepEqual(observations, [
    { path: '/foreign/file.txt', outcome: 'denied' },
    { path: '/workspace/source.ts', outcome: 'written' },
    { path: '<unresolved denied write>', outcome: 'denied' },
  ])
  assert.equal(pending.size, 0)
})

test('launch custody fixes process identity and boundary and permits only appended observations', () => {
  const root = createTestTempDirectory('scope-custody-')
  const timestamp = new Date().toISOString()
  const record: DelegationLiveRecord = {
    schema_version: 1,
    executor: 'copilot',
    run_id: 'run-1',
    invocation_id: 'inv-1',
    role: 'stage',
    attempt: 1,
    launch_id: 'launch-1',
    launched_at: timestamp,
    heartbeat_at: timestamp,
    relay_pid: 101,
    relay_start_identity: 'relay-start',
    child_pid: 102,
    child_start_identity: 'child-start',
    sequence: 0,
    stream_sequences: { stdout: 0, stderr: 0 },
    truncated: false,
    write_boundary: {
      mode: 'sandbox-exec',
      reason: '',
      write_roots: [root],
      effective_write_roots: [root],
    },
    write_observations: [
      { path: '/foreign/file.txt', outcome: 'denied', evidence: 'event 1' },
    ],
  }
  writeDelegationLiveLaunch(root, record)
  assert.throws(
    () => updateDelegationLiveRecord(root, { ...record, child_pid: 103 }),
    /regress/u,
  )
  assert.throws(
    () =>
      updateDelegationLiveRecord(root, {
        ...record,
        relay_start_identity: 'other',
      }),
    /regress/u,
  )
  assert.ok(record.write_boundary)
  assert.throws(
    () =>
      updateDelegationLiveRecord(root, {
        ...record,
        write_boundary: {
          write_roots: [root],
          effective_write_roots: [root],
          mode: 'none',
          reason: 'disabled',
        },
      }),
    /regress/u,
  )
  assert.throws(
    () =>
      updateDelegationLiveRecord(root, { ...record, write_observations: [] }),
    /regress/u,
  )
  record.write_observations?.push({
    path: '/foreign/second.txt',
    outcome: 'denied',
    evidence: 'event 2',
  })
  updateDelegationLiveRecord(root, record)
  record.ended_at = timestamp
  record.exit_code = 0
  updateDelegationLiveRecord(root, record)
  assert.throws(() => updateDelegationLiveRecord(root, record), /regress/u)
})

test('write boundary decoding rejects relative roots and inconsistent enforcement claims', () => {
  assert.equal(
    isDelegationWriteBoundary({
      mode: ['sandbox-exec'],
      reason: '',
      write_roots: ['/runtime'],
      effective_write_roots: ['/runtime'],
    }),
    false,
  )
  assert.equal(
    isDelegationWriteBoundary({
      mode: 'sandbox-exec',
      reason: '',
      write_roots: ['relative'],
      effective_write_roots: ['/runtime'],
    }),
    false,
  )
  assert.equal(
    isDelegationWriteBoundary({
      mode: 'none',
      reason: '',
      write_roots: ['/runtime'],
      effective_write_roots: ['/runtime'],
    }),
    false,
  )
  assert.equal(
    isDelegationWriteBoundary({
      mode: 'sandbox-exec',
      reason: 'unavailable',
      write_roots: ['/runtime'],
      effective_write_roots: ['/runtime'],
    }),
    false,
  )
})

test('TS-11: classifyControllerChanges records non-blocking host custody fallback when sandbox-exec is unavailable', () => {
  const root = createTestTempDirectory('scope-custody-host-')
  const workspace = createTestTempDirectory('scope-custody-ws-')
  const previousSandbox = process.env.PANCREATOR_WRITE_SANDBOX

  process.env.PANCREATOR_WRITE_SANDBOX = '0'

  try {
    const runId = 'run-custody-1'
    const invocationId = '01_verify-1_custody'
    const timestamp = '2026-11-24T00:00:00.000Z'
    const jsonPath = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.json`

    const stage: StageDefinition = {
      slug: 'verify',
      title: 'Verify',
      persona: 'reviewer',
      workspace_policy: 'read_only',
      gate: 'next_stage',
      context: { request: 'omit' },
      criteria: [],
      transitions: {
        success: 'succeeded',
        failure: 'failed',
        blocked: 'paused',
      },
    }

    const invocation = {
      schema_version: 1,
      invocation_id: invocationId,
      run_id: runId,
      attempt: 1,
      created_at: timestamp,
      workspace_root: workspace,
      stage: {
        slug: 'verify',
        title: 'Verify',
        persona: 'reviewer',
        model: 'copilot:test-model',
        model_config: 'default',
        workspace_policy: 'read_only',
        gate: 'next_stage',
        persona_executor: 'copilot',
      },
      policies: [],
      evidence_workers: [],
    } as unknown as Invocation

    writeJsonAtomic(path.join(root, jsonPath), invocation)
    initializeDelegationCustody(root, invocation)

    const record: DelegationLiveRecord = {
      schema_version: 1,
      executor: 'copilot',
      run_id: runId,
      invocation_id: invocationId,
      role: 'stage',
      attempt: 1,
      launch_id: 'launch-host-fallback',
      launched_at: timestamp,
      heartbeat_at: timestamp,
      ended_at: timestamp,
      exit_code: 0,
      relay_pid: 101,
      relay_start_identity: 'relay-start',
      child_pid: 102,
      child_start_identity: 'child-start',
      sequence: 0,
      stream_sequences: { stdout: 0, stderr: 0 },
      truncated: false,
      write_boundary: {
        mode: 'none',
        reason: 'sandbox-exec is unavailable on this host.',
        write_roots: [workspace],
        effective_write_roots: [workspace],
      },
      write_observations: [],
    }

    writeDelegationLiveLaunch(root, record)

    const state: RunState = {
      schema_version: 2,
      run_id: runId,
      workflow_slug: 'delivery',
      workflow_snapshot: { path: 'workflow.json', sha256: 'a'.repeat(64) },
      workspace_root: workspace,
      title: 'Custody fallback run',
      status: 'running',
      current_stage: 'verify',
      pending_action: {
        type: 'invoke_agent',
        persona: 'reviewer',
        path: '',
      },
      current_invocation: {
        id: invocationId,
        json_path: jsonPath,
        markdown_path: '',
        output_path: '',
        prepared_at: timestamp,
        last_activity_at: timestamp,
      },
      request: {
        source_path: 'request.md',
        stored_path: 'request.md',
        sha256: '',
      },
      limits: {
        max_total_transitions: 20,
        max_stage_attempts: 3,
        max_consecutive_failures: 3,
      },
      attempts: { verify: 1 },
      transition_count: 1,
      consecutive_failures: 0,
      stage_history: [],
      revision: 1,
      created_at: timestamp,
      updated_at: timestamp,
    }

    const custody = classifyControllerChanges(root, workspace, state, stage, [])

    assert.equal(custody.invalid, false)
    assert.deepEqual(custody.own, [])
    assert.deepEqual(custody.unverified, [])
    assert.ok(
      custody.missing.some((message) =>
        message.startsWith(
          'Write enforcement unavailable: sandbox-exec is unavailable on this host.',
        ),
      ),
      `expected host custody fallback message in missing; got: ${JSON.stringify(custody)}`,
    )
  } finally {
    if (previousSandbox === undefined) {
      delete process.env.PANCREATOR_WRITE_SANDBOX
    } else {
      process.env.PANCREATOR_WRITE_SANDBOX = previousSandbox
    }
  }
})
