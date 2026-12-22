import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createTestTempDirectory } from '../temp.js'

import { governanceCommand } from '../../src/cli/governance.js'
import {
  getAgentEntry,
  handlePostToolUse,
  handlePreToolUse,
  handleSubagentStart,
  handleSubagentStop,
} from '../../src/lib/agent-index.js'
import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import {
  assertDeferredClausesDelivered,
  DEFERRED_CLAUSE_UNDELIVERED,
} from '../../src/lib/engine/submit-checks.js'
import { PanError } from '../../src/lib/errors.js'
import {
  preToolDecision,
  deliverDeferredClauses,
  type DeliveryScope,
  type FiredContext,
} from '../../src/lib/governance/prompt-context/deferred.js'
import {
  recordClauseFired,
  recordClauseReceipt,
  resolveDeferredClause,
  undeliveredClauses,
} from '../../src/lib/policy-clause.js'
import { resolveInvocationWorker } from '../../src/lib/policy-worker-scope.js'
import type { Invocation, Policy, RunState } from '../../src/lib/types.js'

const INVOCATION = 'inv-1'
const POLICIES: Policy[] = [
  {
    id: 'BROWSER-001',
    title: 'Shared browser inspection',
    severity: 'hard',
    summary: 'Browser inspection stays isolated.',
    instructions: [
      {
        text: 'Agents MUST open each browser page in an isolated context.',
        audience: ['agent'],
        load: 'tool:browser',
      },
      {
        text: 'Agents MUST stay headless.',
        audience: ['agent'],
        load: 'tool:shell',
      },
    ],
  },
]
const DELIVERY: DeliveryScope = {
  scope: INVOCATION,
  policies: POLICIES,
  capabilities: { shell: true, delegation: true },
  audiences: ['agent'],
}
const invocation = {
  invocation_id: INVOCATION,
  workflow: { slug: 'delivery' },
} as unknown as Invocation
const fired = (overrides: Partial<FiredContext>): FiredContext => ({
  classes: [],
  events: [],
  paths: [],
  ...overrides,
})

function withTempRoot(run: (root: string) => void): void {
  const root = createTestTempDirectory('pan-submit-')

  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function refusal(run: () => void): { code?: string; message: string } {
  try {
    run()
  } catch (error) {
    return error as { code?: string; message: string }
  }

  assert.fail('Expected the check to refuse.')
}

test('submit passes when nothing fired', () => {
  withTempRoot((root) => {
    assert.doesNotThrow(() => assertDeferredClausesDelivered(root, invocation))
  })
})

test('submit refuses a fired trigger without a receipt and names the pull command', () => {
  withTempRoot((root) => {
    recordClauseFired(root, INVOCATION, {
      policy_id: 'BROWSER-001',
      trigger: 'tool:browser',
    })

    const error = refusal(() =>
      assertDeferredClausesDelivered(root, invocation),
    )

    assert.equal(error.code, DEFERRED_CLAUSE_UNDELIVERED)
    assert.match(error.message, /BROWSER-001 \(tool:browser\)/u)
    assert.match(
      error.message,
      /governance clause --policy BROWSER-001 --trigger 'tool:browser' --invocation inv-1/u,
    )
  })
})

test('a pull receipt clears the refusal', () => {
  withTempRoot((root) => {
    const group = { policy_id: 'BROWSER-001', trigger: 'tool:browser' as const }

    recordClauseFired(root, INVOCATION, group)
    recordClauseReceipt(
      root,
      INVOCATION,
      { ...group, sha256: 'sha256:x' },
      'pull',
    )

    assert.doesNotThrow(() => assertDeferredClausesDelivered(root, invocation))
  })
})

test('a fired trigger without delivery fails until the hook delivers it', () => {
  withTempRoot((root) => {
    // Simulate a fired shell trigger whose delivery was interrupted.
    recordClauseFired(root, INVOCATION, {
      policy_id: 'BROWSER-001',
      trigger: 'tool:shell',
    })
    assert.deepEqual(
      undeliveredClauses(root, INVOCATION).map((entry) => entry.trigger),
      ['tool:shell'],
    )
    assert.equal(
      refusal(() => assertDeferredClausesDelivered(root, invocation)).code,
      DEFERRED_CLAUSE_UNDELIVERED,
    )

    // The post-tool hook delivers; the receipt closes the gap.
    assert.ok(
      deliverDeferredClauses(
        root,
        INVOCATION,
        fired({ classes: ['shell'] }),
        new Date(),
        DELIVERY,
      ),
    )
    assert.deepEqual(undeliveredClauses(root, INVOCATION), [])
    assert.doesNotThrow(() => assertDeferredClausesDelivered(root, invocation))
  })
})

test('a held class is delivered with the denial, so submit passes', () => {
  withTempRoot((root) => {
    const decision = preToolDecision(
      root,
      INVOCATION,
      fired({ classes: ['browser'] }),
      new Date(),
      DELIVERY,
    )

    assert.equal(decision.permission, 'deny')
    assert.doesNotThrow(() => assertDeferredClausesDelivered(root, invocation))
  })
})

test('firing the same trigger twice records one entry', () => {
  withTempRoot((root) => {
    const group = { policy_id: 'BROWSER-001', trigger: 'tool:browser' as const }

    assert.ok(recordClauseFired(root, INVOCATION, group))
    assert.equal(recordClauseFired(root, INVOCATION, group), null)
  })
})

test('a receipt for different clause bytes cannot clear a fired trigger', () => {
  withTempRoot((root) => {
    const group = {
      policy_id: 'BROWSER-001',
      trigger: 'tool:shell' as const,
      sha256: 'a'.repeat(64),
    }
    recordClauseFired(root, INVOCATION, group)
    recordClauseReceipt(
      root,
      INVOCATION,
      { ...group, sha256: 'b'.repeat(64) },
      'pull',
    )
    assert.equal(
      refusal(() => assertDeferredClausesDelivered(root, invocation)).code,
      DEFERRED_CLAUSE_UNDELIVERED,
    )
    recordClauseReceipt(root, INVOCATION, group, 'pull')
    assert.doesNotThrow(() => assertDeferredClausesDelivered(root, invocation))
  })
})

function setupParallelSiblingInvocation(root: string): {
  fullInvocation: Invocation
  invocationId: string
  mdPath: string
  runId: string
} {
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

  const runId = 'run-p4'
  const invocationId = '98_implement-1_p4'
  const now = '2026-11-24T00:00:00.000Z'

  const jsonPath = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.json`
  const mdPath = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.md`
  const outputPath = `runtime/logs/workflows/${runId}/agent/outputs/${invocationId}.json`

  const implementBrief = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.implement-brief.md`
  const testAuthorBrief = `runtime/logs/workflows/${runId}/agent/invocations/${invocationId}.test-author-brief.md`

  const fullInvocation = {
    schema_version: 1,
    workflow: { slug: 'standard' },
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
    policies: [tsPolicy],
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
  } as unknown as Invocation

  mkdirSync(path.dirname(path.join(root, jsonPath)), { recursive: true })
  writeFileSync(
    path.join(root, jsonPath),
    `${JSON.stringify(fullInvocation, null, 2)}\n`,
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
    title: 'P4 sibling isolation run',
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
    conversation_id: 'supervisor-p4',
    task: `Read ${implementBrief}`,
    subagent_type: 'pan-coder',
    tool_call_id: 'call-impl-1',
  })
  handleSubagentStart(root, {
    event: 'subagentStart',
    subagent_id: 'agent-test-1',
    conversation_id: 'supervisor-p4',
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

  for (const [workerId, filePath] of [
    ['agent-impl-1', path.join(root, 'src/feature.ts')],
    ['agent-test-1', path.join(root, 'tests/feature.test.ts')],
  ] as const) {
    handlePreToolUse(root, {
      event: 'preToolUse',
      conversation_id: workerId,
      tool_name: 'Read',
      tool_use_id: `read-${workerId}`,
      tool_input: { file_path: filePath },
    })
    handlePostToolUse(root, {
      event: 'postToolUse',
      conversation_id: workerId,
      tool_name: 'Read',
      tool_use_id: `read-${workerId}`,
      tool_input: { file_path: filePath },
    })
    handleSubagentStop(root, {
      event: 'subagentStop',
      subagent_id: workerId,
      status: 'completed',
    })
  }

  return { runId, invocationId, mdPath, fullInvocation }
}

async function withTempRootAsync(
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = createTestTempDirectory('pan-deferred-submit-')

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
): Promise<void> {
  const previousConversation = process.env.CURSOR_CONVERSATION_ID
  const previousHostSession = process.env.PAN_HOST_SESSION_ID
  const originalWrite = process.stdout.write.bind(process.stdout)

  process.env.CURSOR_CONVERSATION_ID = conversationId
  process.env.PAN_HOST_SESSION_ID = ''
  process.stdout.write = ((): boolean => true) as typeof process.stdout.write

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
}

test('TS-05: sibling isolation blocks cross-worker clause use', async () => {
  await withTempRootAsync(async (root) => {
    const { runId, invocationId, mdPath, fullInvocation } =
      setupParallelSiblingInvocation(root)

    resolveDeferredClause(root, {
      policyId: 'TS-001',
      trigger: 'path:**/*.{ts,tsx}',
      invocationId,
      workerId: 'implement',
    })

    const stillMissingTestAuthor = refusal(() =>
      assertDeferredClausesDelivered(root, fullInvocation),
    )

    assert.equal(stillMissingTestAuthor.code, DEFERRED_CLAUSE_UNDELIVERED)
    assert.match(stillMissingTestAuthor.message, /agent-test-1/u)

    const implSession = getAgentEntry(root, 'agent-impl-1') ?? undefined

    assert.ok(implSession)
    assert.throws(
      () => {
        resolveInvocationWorker(root, 'test-author', {
          invocationId,
          sessionWorker: implSession,
        })
      },
      (error: unknown) =>
        error instanceof PanError && error.code === 'INVALID_ARGUMENT',
    )
    assert.throws(
      () => {
        resolveInvocationWorker(root, 'agent-test-1', {
          invocationId,
          sessionWorker: implSession,
        })
      },
      (error: unknown) =>
        error instanceof PanError && error.code === 'INVALID_ARGUMENT',
    )

    await assert.rejects(
      () =>
        runGovernanceClause(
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
            'test-author',
          ],
          'agent-impl-1',
        ),
      (error: unknown) =>
        error instanceof PanError && error.code === 'INVALID_ARGUMENT',
    )

    resolveDeferredClause(root, {
      policyId: 'TS-001',
      trigger: 'path:**/*.{ts,tsx}',
      invocationId,
      workerId: 'test-author',
    })
    assert.doesNotThrow(() =>
      assertDeferredClausesDelivered(root, fullInvocation),
    )

    handleSubagentStart(root, {
      event: 'subagentStart',
      subagent_id: 'agent-join-1',
      conversation_id: 'supervisor-p4',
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

    assert.throws(
      () => {
        resolveInvocationWorker(root, 'coder', { invocationId })
      },
      (error: unknown) =>
        error instanceof PanError &&
        error.code === 'INVALID_ARGUMENT' &&
        error.message.includes('coder') &&
        error.message.includes('agent-impl-1') &&
        error.message.includes('agent-join-1'),
    )
    assert.throws(
      () => {
        resolveDeferredClause(root, {
          policyId: 'TS-001',
          trigger: 'path:**/*.{ts,tsx}',
          invocationId,
          workerId: 'coder',
        })
      },
      (error: unknown) =>
        error instanceof PanError &&
        error.code === 'INVALID_ARGUMENT' &&
        error.message.includes('agent-impl-1') &&
        error.message.includes('agent-join-1'),
    )
  })

  withTempRoot((reverseRoot) => {
    const { invocationId, fullInvocation } =
      setupParallelSiblingInvocation(reverseRoot)

    resolveDeferredClause(reverseRoot, {
      policyId: 'TS-001',
      trigger: 'path:**/*.{ts,tsx}',
      invocationId,
      workerId: 'test-author',
    })

    const stillMissingImplement = refusal(() =>
      assertDeferredClausesDelivered(reverseRoot, fullInvocation),
    )

    assert.equal(stillMissingImplement.code, DEFERRED_CLAUSE_UNDELIVERED)
    assert.match(stillMissingImplement.message, /agent-impl-1/u)
  })
})
