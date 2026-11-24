import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createTestTempDirectory } from '../temp.js'

import { governanceCommand } from '../../src/cli/governance.js'
import {
  getAgentEntry,
  handleSubagentStart,
  handleSubagentStop,
} from '../../src/lib/agent-index.js'
import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import { PanError } from '../../src/lib/errors.js'
import { deliveryScope } from '../../src/lib/governance/prompt-context/deferred.js'
import {
  hasClauseReceipt,
  parseClauseCapabilities,
  readClauseReceipts,
  recordClauseReceipt,
  resolveDeferredClause,
  clauseReceiptPath,
} from '../../src/lib/policy-clause.js'
import { resolveInvocationWorker } from '../../src/lib/policy-worker-scope.js'
import type { Policy, RunState } from '../../src/lib/types.js'

const GROUP = {
  policy_id: 'BROWSER-001',
  trigger: 'tool:browser' as const,
  sha256: 'a'.repeat(64),
}

function withTempRoot(run: (root: string) => void): void {
  const root = createTestTempDirectory('pan-clause-')

  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('a receipt lands in the invocation ledger and reads back', () => {
  withTempRoot((root) => {
    const receipt = recordClauseReceipt(
      root,
      'inv-1',
      GROUP,
      'pull',
      new Date('2026-11-01T00:00:00.000Z'),
    )

    assert.equal(receipt.scope, 'inv-1')
    assert.equal(receipt.route, 'pull')
    assert.equal(receipt.delivered_at, '2026-11-01T00:00:00.000Z')
    assert.ok(clauseReceiptPath(root, 'inv-1').endsWith('inv-1.jsonl'))

    const receipts = readClauseReceipts(root, 'inv-1')

    assert.deepEqual(receipts, [receipt])
    assert.equal(
      hasClauseReceipt(receipts, 'BROWSER-001', 'tool:browser'),
      true,
    )
    assert.equal(hasClauseReceipt(receipts, 'BROWSER-001', 'tool:shell'), false)
  })
})

test('receipts without a scope use the session ledger and stay apart from invocations', () => {
  withTempRoot((root) => {
    recordClauseReceipt(root, undefined, GROUP, 'hook')

    assert.equal(readClauseReceipts(root, undefined).length, 1)
    assert.equal(readClauseReceipts(root, 'inv-1').length, 0)
  })
})

test('a scope that could escape the ledger directory is refused', () => {
  withTempRoot((root) => {
    assert.throws(
      () => recordClauseReceipt(root, '../escape', GROUP, 'pull'),
      /plain name/u,
    )
  })
})

test('capability lists parse and unknown names are refused', () => {
  assert.deepEqual(parseClauseCapabilities(undefined), {
    shell: true,
    delegation: true,
  })
  assert.deepEqual(parseClauseCapabilities('shell'), {
    shell: true,
    delegation: false,
  })
  assert.throws(
    () => parseClauseCapabilities('shell,browser'),
    /Unknown capability/u,
  )
})

test('an unknown policy or a non-deferred trigger is refused', () => {
  withTempRoot((root) => {
    assert.throws(
      () =>
        resolveDeferredClause(root, {
          policyId: 'NOPE-001',
          trigger: 'tool:browser',
        }),
      /Unknown policy|ENOENT|no such file/iu,
    )
  })
  assert.throws(
    () =>
      resolveDeferredClause(process.cwd(), {
        policyId: 'BROWSER-001',
        trigger: 'invocation',
      }),
    /MUST be tool/u,
  )
})

interface WorkerClauseFixture {
  invocationId: string
  mdPath: string
  runId: string
}

function setupWorkerClauseFixture(root: string): WorkerClauseFixture {
  cpSync(
    path.join(process.cwd(), 'governance', 'policies'),
    path.join(root, 'governance', 'policies'),
    { recursive: true },
  )
  writeFileSync(
    path.join(root, 'package.json'),
    `${JSON.stringify({ name: 'pancreator-v2-prototype' }, null, 2)}\n`,
  )
  writeFileSync(
    path.join(root, 'config.json'),
    `${JSON.stringify({ schema_version: 1 }, null, 2)}\n`,
  )

  const tsPolicy = JSON.parse(
    readFileSync(path.join(root, 'governance/policies/TS-001.json'), 'utf8'),
  ) as Policy
  const delegatePolicy = JSON.parse(
    readFileSync(
      path.join(root, 'governance/policies/DELEGATE-001.json'),
      'utf8',
    ),
  ) as Policy

  const runId = 'run-w2'
  const invocationId = '98_implement-1_ee97fff9'
  const now = '2026-11-24T00:00:00.000Z'

  const jsonPath = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.json`
  const mdPath = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.md`
  const outputPath = `runtime/logs/workflows/${runId}/agent/outputs/${invocationId}.json`

  const implementBrief = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.implement-brief.md`
  const testAuthorBrief = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.test-author-brief.md`

  mkdirSync(path.dirname(path.join(root, jsonPath)), { recursive: true })
  writeFileSync(
    path.join(root, jsonPath),
    `${JSON.stringify(
      {
        schema_version: 1,
        invocation_id: invocationId,
        run_id: runId,
        attempt: 1,
        created_at: now,
        workspace_root: '.',
        stage: {
          slug: 'implement',
          title: 'Parallel implement and check',
          persona: 'coder',
          model: 'grok-4.6',
          model_config: 'default',
          workspace_policy: 'source_allowed',
          gate: 'next_stage',
        },
        policies: [tsPolicy, delegatePolicy],
        output: {
          path: outputPath,
          schema_path: 'library/schemas/stage-output.schema.json',
          template_path: 'library/templates/stage-output.example.json',
          required_data: [],
        },
        evidence_workers: [
          {
            persona: 'coder',
            role: 'implement',
            scope: 'implement',
            agent: 'pan-coder',
            model: 'grok-4.6',
            brief_path: implementBrief,
            evidence_path: `runtime/logs/workflows/${runId}/agent/evidence/${invocationId}.implement-evidence.md`,
            attempts: [
              {
                attempt: 1,
                brief_path: implementBrief,
                evidence_path: `runtime/logs/workflows/${runId}/agent/evidence/${invocationId}.implement-evidence.md`,
                recorded_at: now,
              },
            ],
            policies: [tsPolicy],
          },
          {
            persona: 'test-author',
            role: 'test-author',
            scope: 'test-author',
            agent: 'pan-test-author',
            model: 'gemini-4-carbon',
            brief_path: testAuthorBrief,
            evidence_path: `runtime/logs/workflows/${runId}/agent/evidence/${invocationId}.test-author-evidence.md`,
            attempts: [
              {
                attempt: 1,
                brief_path: testAuthorBrief,
                evidence_path: `runtime/logs/workflows/${runId}/agent/evidence/${invocationId}.test-author-evidence.md`,
                recorded_at: now,
              },
            ],
            policies: [tsPolicy],
          },
        ],
      },
      null,
      2,
    )}\n`,
  )

  const state: RunState = {
    schema_version: 2,
    run_id: runId,
    workflow_slug: 'standard',
    workflow_snapshot: {
      path: `runtime/logs/workflows/${runId}/agent/workflow.snapshot.json`,
      sha256: 'a'.repeat(64),
    },
    workspace_root: '.',
    title: 'Worker clause resolution run',
    status: 'running',
    current_stage: 'implement',
    pending_action: {
      type: 'invoke_agent',
      persona: 'coder',
      path: mdPath,
    },
    current_invocation: {
      id: invocationId,
      json_path: jsonPath,
      markdown_path: mdPath,
      output_path: outputPath,
      prepared_at: now,
      last_activity_at: now,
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
    attempts: { implement: 1 },
    transition_count: 1,
    consecutive_failures: 0,
    stage_history: [],
    revision: 1,
    created_at: now,
    updated_at: now,
  }

  const statePath = path.join(
    root,
    `runtime/logs/workflows/${runId}/agent/state.json`,
  )
  mkdirSync(path.dirname(statePath), { recursive: true })
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)

  handleSubagentStart(root, {
    event: 'subagentStart',
    subagent_id: 'agent-impl-1',
    conversation_id: 'supervisor-1',
    task: `Read ${implementBrief}`,
    subagent_type: 'pan-coder',
    tool_call_id: 'call-impl-1',
  })
  handleSubagentStart(root, {
    event: 'subagentStart',
    subagent_id: 'agent-test-1',
    conversation_id: 'supervisor-1',
    task: `Read ${testAuthorBrief}`,
    subagent_type: 'pan-test-author',
    tool_call_id: 'call-test-1',
  })
  recordDelegatedWorker(root, runId, {
    invocationId,
    handle: 'agent-impl-1',
    role: 'implement',
    agent: 'pan-coder',
    launchMode: 'background',
  })
  recordDelegatedWorker(root, runId, {
    invocationId,
    handle: 'agent-test-1',
    role: 'test-author',
    agent: 'pan-test-author',
    launchMode: 'background',
  })

  return { runId, invocationId, mdPath }
}

async function withTempRootAsync(
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = createTestTempDirectory('pan-policy-clause-')

  try {
    await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function runGovernanceClause(
  root: string,
  args: string[],
  conversationId: string,
): Promise<string> {
  const previousConversation = process.env.CURSOR_CONVERSATION_ID
  const previousHostSession = process.env.PAN_HOST_SESSION_ID

  const chunks: string[] = []
  const originalWrite = process.stdout.write.bind(process.stdout)

  process.env.CURSOR_CONVERSATION_ID = conversationId
  process.env.PAN_HOST_SESSION_ID = ''
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
    )
    return true
  }) as typeof process.stdout.write

  try {
    await governanceCommand({
      root,
      help: '',
      pan: './bin/pan',
      rawArgs: ['governance', ...args],
      command: 'governance',
      args,
      json: args.includes('--json'),
    })
  } finally {
    process.stdout.write = originalWrite

    if (previousConversation === undefined) {
      delete process.env.CURSOR_CONVERSATION_ID
    } else {
      process.env.CURSOR_CONVERSATION_ID = previousConversation
    }

    if (previousHostSession === undefined) {
      delete process.env.PAN_HOST_SESSION_ID
    } else {
      process.env.PAN_HOST_SESSION_ID = previousHostSession
    }
  }

  return chunks.join('')
}

test('TS-04: worker aliases map to canonical clause scopes', async () => {
  await withTempRootAsync(async (root) => {
    const { invocationId } = setupWorkerClauseFixture(root)

    assert.equal(
      resolveInvocationWorker(root, 'test-author', { invocationId }).agent_id,
      'agent-test-1',
    )
    assert.equal(
      resolveInvocationWorker(root, 'pan-test-author', { invocationId })
        .agent_id,
      'agent-test-1',
    )
    assert.equal(
      resolveInvocationWorker(root, 'implement', { invocationId }).agent_id,
      'agent-impl-1',
    )
    assert.equal(
      resolveInvocationWorker(root, 'coder', { invocationId }).agent_id,
      'agent-impl-1',
    )
    assert.equal(
      resolveInvocationWorker(root, 'call-test-1', { invocationId }).agent_id,
      'agent-test-1',
    )

    const expectedTestScope = deliveryScope(root, 'agent-test-1').scope
    const expectedImplScope = deliveryScope(root, 'agent-impl-1').scope
    const resolved = resolveDeferredClause(root, {
      policyId: 'TS-001',
      trigger: 'path:**/*.{ts,tsx}',
      invocationId,
      workerId: 'test-author',
    })

    assert.equal(resolved.receipt.scope, expectedTestScope)
    assert.equal(readClauseReceipts(root, expectedTestScope).length, 1)
    assert.equal(readClauseReceipts(root, expectedImplScope).length, 0)

    const cliStdout = await runGovernanceClause(
      root,
      [
        'clause',
        '--policy',
        'TS-001',
        '--trigger',
        'path:**/*.{ts,tsx}',
        '--invocation',
        invocationId,
        '--worker',
        'implement',
        '--json',
      ],
      '',
    )
    const cliJson = JSON.parse(cliStdout) as {
      scope: string
      text: string
    }

    assert.equal(cliJson.scope, expectedImplScope)
    assert.ok(cliJson.text.includes('TS-001'))
  })
})

test('TS-06: session disambiguates coder and unknown workers', async () => {
  await withTempRootAsync(async (root) => {
    const { runId, invocationId, mdPath } = setupWorkerClauseFixture(root)

    handleSubagentStop(root, {
      event: 'subagentStop',
      subagent_id: 'agent-impl-1',
      status: 'completed',
    })
    handleSubagentStop(root, {
      event: 'subagentStop',
      subagent_id: 'agent-test-1',
      status: 'completed',
    })
    handleSubagentStart(root, {
      event: 'subagentStart',
      subagent_id: 'agent-join-1',
      conversation_id: 'supervisor-1',
      task: `Read ${mdPath}`,
      subagent_type: 'pan-coder',
      tool_call_id: 'call-join-1',
    })
    recordDelegatedWorker(root, runId, {
      invocationId,
      handle: 'agent-join-1',
      agent: 'pan-coder',
      launchMode: 'background',
    })

    const joinSession = getAgentEntry(root, 'agent-join-1') ?? undefined

    assert.ok(joinSession)
    assert.equal(
      resolveInvocationWorker(root, 'coder', {
        invocationId,
        sessionWorker: joinSession,
      }).agent_id,
      'agent-join-1',
    )

    const cliStdout = await runGovernanceClause(
      root,
      [
        'clause',
        '--policy',
        'DELEGATE-001',
        '--trigger',
        'tool:shell',
        '--invocation',
        invocationId,
        '--worker',
        'coder',
        '--json',
      ],
      'agent-join-1',
    )
    const cliJson = JSON.parse(cliStdout) as { scope: string }

    assert.equal(cliJson.scope, deliveryScope(root, 'agent-join-1').scope)

    assert.throws(
      () => {
        resolveInvocationWorker(root, 'unknown-worker', { invocationId })
      },
      (error: unknown) =>
        error instanceof PanError &&
        error.code === 'INVALID_ARGUMENT' &&
        error.message.includes('unknown-worker') &&
        error.message.includes('agent-impl-1') &&
        error.message.includes('agent-test-1') &&
        error.message.includes('agent-join-1') &&
        error.message.includes('implement') &&
        error.message.includes('test-author'),
    )
    assert.throws(
      () => {
        resolveDeferredClause(root, {
          policyId: 'TS-001',
          trigger: 'path:**/*.{ts,tsx}',
          invocationId,
          workerId: 'unknown-worker',
        })
      },
      (error: unknown) =>
        error instanceof PanError &&
        error.code === 'INVALID_ARGUMENT' &&
        error.message.includes('unknown-worker') &&
        error.message.includes('agent-impl-1'),
    )
  })
})
