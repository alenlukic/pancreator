/**
 * The agent-index hook wrapper writes to the resolved harness root from any
 * working directory, prints exactly one JSON response, and survives
 * concurrent writers (AC-004, AC-009).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createTestTempDirectory } from '../temp.js'

const HOOK = path.join(process.cwd(), 'bin', 'pan-hook-agent-index')

function harnessRoot(): string {
  const root = createTestTempDirectory('agent-index-hook-root-')

  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'pancreator-v2-prototype' }),
  )

  return root
}

function runHook(
  event: string,
  payload: unknown,
  env: Record<string, string>,
): string {
  const result = spawnSync(HOOK, [event], {
    input: JSON.stringify(payload),
    cwd: createTestTempDirectory('agent-index-hook-cwd-'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
  })

  assert.equal(result.status, 0, result.stderr)

  return result.stdout
}

function runHookAsync(
  event: string,
  payload: unknown,
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(HOOK, [event], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let stdout = ''

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout)
      } else {
        reject(new Error(`hook exited ${code}`))
      }
    })

    child.stdin.end(JSON.stringify(payload))
  })
}

function jsonDocuments(stdout: string): unknown[] {
  return stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown)
}

test('AC-01: alias tool events land in the canonical event file', () => {
  const root = harnessRoot()
  const env = { PANCREATOR_ROOT: root }

  runHook(
    'subagentStart',
    {
      subagent_id: 'canonical-child',
      conversation_id: 'parent',
      parent_conversation_id: 'parent',
      tool_call_id: 'tc-child',
      task: 'Read runtime/logs/workflows/63278_Oct-01-0956_chunk-subage/agent/invocations/99_implement-1_65919ef7.md first.',
    },
    env,
  )
  runHook(
    'preToolUse',
    {
      conversation_id: 'alias-conv',
      parent_tool_call_id: 'tc-child',
      tool_name: 'Read',
      tool_use_id: 'tu-alias',
      tool_input: { path: 'README.md' },
    },
    env,
  )

  const canonicalLines = readFileSync(
    path.join(root, 'runtime/logs/agents', 'canonical-child.jsonl'),
    'utf8',
  )

  assert.match(canonicalLines, /"agent_id":"canonical-child"/u)
  assert.equal(
    existsSync(path.join(root, 'runtime/logs/agents', 'alias-conv.jsonl')),
    false,
  )
})

test('AC-02: subagentStart accepts task and keeps a valid parent transcript path', () => {
  const root = harnessRoot()
  const env = { PANCREATOR_ROOT: root }
  const parentTranscript = path.join(root, 'parent-transcript.jsonl')

  writeFileSync(parentTranscript, '{}\n')

  runHook(
    'subagentStart',
    {
      subagent_id: 'task-child',
      conversation_id: 'parent',
      parent_conversation_id: 'parent',
      task: 'Read runtime/logs/workflows/63278_Oct-01-0956_chunk-subage/agent/invocations/99_implement-1_65919ef7.md first.',
      transcript_path: parentTranscript,
    },
    env,
  )

  const index = JSON.parse(
    readFileSync(path.join(root, 'runtime/logs/agents/index.json'), 'utf8'),
  ) as {
    agents: Array<{
      agent_id: string
      run_id: string | null
      invocation_id: string | null
      parent_transcript_path: string | null
    }>
  }
  const entry = index.agents.find((agent) => agent.agent_id === 'task-child')

  assert.ok(entry)
  assert.equal(entry.run_id, '63278_Oct-01-0956_chunk-subage')
  assert.equal(entry.invocation_id, '99_implement-1_65919ef7')
  assert.equal(entry.parent_transcript_path, parentTranscript)

  runHook(
    'subagentStart',
    {
      subagent_id: 'text-child',
      conversation_id: 'parent2',
      parent_conversation_id: 'parent2',
      task_text:
        'Read runtime/logs/workflows/63278_Oct-01-0956_chunk-subage/agent/invocations/99_implement-1_65919ef7.md first.',
    },
    env,
  )
})

test('AC-004: a hook fired outside the harness writes the index at PANCREATOR_ROOT', () => {
  assert.ok(
    existsSync(path.join(process.cwd(), 'dist', 'src', 'agent-index-hook.js')),
    'the entry point is built beside the wrapper',
  )

  const root = harnessRoot()

  const stdout = runHook(
    'subagentStart',
    { subagent_id: 'outside-agent', parent_conversation_id: 'p' },
    { PANCREATOR_ROOT: root },
  )

  assert.deepEqual(jsonDocuments(stdout), [{ permission: 'allow' }])

  const index = JSON.parse(
    readFileSync(path.join(root, 'runtime/logs/agents/index.json'), 'utf8'),
  ) as { agents: Array<{ agent_id: string }> }

  assert.deepEqual(
    index.agents.map((agent) => agent.agent_id),
    ['outside-agent'],
  )
})

test('AC-007: the probe marker captures payload field names and id values only', () => {
  const root = harnessRoot()
  const agents = path.join(root, 'runtime/logs/agents')

  mkdirSync(agents, { recursive: true })
  writeFileSync(path.join(agents, 'probe.enabled'), '')
  runHook(
    'preToolUse',
    {
      conversation_id: 'probe-conv',
      tool_use_id: 'probe-tu',
      tool_name: 'Shell',
      unexpected_field: 'probe-value-not-an-id',
      tool_input: { command: 'echo probe-command-body' },
    },
    { PANCREATOR_ROOT: root },
  )

  const text = readFileSync(path.join(agents, 'probe-payloads.jsonl'), 'utf8')
  const line = JSON.parse(text) as {
    event: string
    fields: string[]
    tool_input_fields: string[]
    ids: Record<string, string>
  }

  assert.equal(line.event, 'preToolUse')
  assert.deepEqual(line.fields, [
    'conversation_id',
    'tool_input',
    'tool_name',
    'tool_use_id',
    'unexpected_field',
  ])
  assert.deepEqual(line.tool_input_fields, ['command'])
  assert.deepEqual(line.ids, {
    conversation_id: 'probe-conv',
    tool_use_id: 'probe-tu',
  })
  assert.ok(!text.includes('probe-command-body'))
  assert.ok(!text.includes('probe-value-not-an-id'))
})

test('AC-009: a hook that cannot resolve its root prints one fallback document', () => {
  const notHarness = createTestTempDirectory('agent-index-hook-bad-')

  for (const [event, expected] of [
    ['preToolUse', { permission: 'allow' }],
    ['subagentStop', {}],
  ] as const) {
    const stdout = runHook(
      event,
      { conversation_id: 'x', subagent_id: 'x' },
      { PANCREATOR_ROOT: notHarness },
    )

    assert.deepEqual(jsonDocuments(stdout), [expected])
  }

  assert.equal(existsSync(path.join(notHarness, 'runtime')), false)
})

test('AC-009: concurrent tool calls and stops keep every event line and a valid index', async () => {
  const root = harnessRoot()
  const env = { PANCREATOR_ROOT: root }
  const agents = Array.from({ length: 6 }, (_, i) => `concurrent-${i}`)

  for (const agent of agents) {
    runHook('subagentStart', { subagent_id: agent }, env)
  }

  const outputs = await Promise.all(
    agents.flatMap((agent) => [
      runHookAsync(
        'preToolUse',
        {
          conversation_id: agent,
          tool_name: 'Read',
          tool_use_id: `tu-${agent}`,
          tool_input: { path: 'README.md' },
        },
        env,
      ),
      runHookAsync(
        'subagentStop',
        { subagent_id: agent, status: 'completed' },
        env,
      ),
    ]),
  )

  for (const stdout of outputs) {
    assert.equal(jsonDocuments(stdout).length, 1, 'one JSON response per hook')
  }

  const index = JSON.parse(
    readFileSync(path.join(root, 'runtime/logs/agents/index.json'), 'utf8'),
  ) as { agents: Array<{ agent_id: string }> }

  assert.deepEqual(
    index.agents.map((agent) => agent.agent_id).sort(),
    [...agents].sort(),
  )

  for (const agent of agents) {
    const lines = readFileSync(
      path.join(root, 'runtime/logs/agents', `${agent}.jsonl`),
      'utf8',
    )

    assert.match(lines, /"kind":"call_started"/u)
    assert.match(lines, /"kind":"stopped"/u)
  }

  assert.equal(
    existsSync(path.join(root, 'runtime/logs/agents/index.lock')),
    false,
  )
})

test('outer hook mirrors parent launch, child registration, handle and stop into worktree index', () => {
  const outer = harnessRoot()
  const inner = harnessRoot()

  writeFileSync(path.join(inner, 'config.json'), '{}\n')

  const env = { PANCREATOR_ROOT: outer }
  const prompt = `**Harness root** \`${inner}\`\nRead runtime/logs/workflows/63278_Oct-01-0956_chunk-subage/agent/invocations/99_implement-1_65919ef7.md first.`

  runHook(
    'preToolUse',
    {
      conversation_id: 'parent',
      tool_name: 'Task',
      tool_use_id: 'task-1',
      tool_input: { prompt },
    },
    env,
  )
  runHook(
    'subagentStart',
    {
      subagent_id: 'child',
      conversation_id: 'parent',
      parent_conversation_id: 'parent',
      tool_call_id: 'task-1',
      task: prompt,
    },
    env,
  )
  runHook(
    'postToolUse',
    {
      conversation_id: 'parent',
      tool_name: 'Task',
      tool_use_id: 'task-1',
      tool_output: { agent_id: 'platform-handle' },
    },
    env,
  )
  runHook(
    'subagentStop',
    { subagent_id: 'child', conversation_id: 'parent', status: 'completed' },
    env,
  )

  const index = JSON.parse(
    readFileSync(path.join(inner, 'runtime/logs/agents/index.json'), 'utf8'),
  )

  assert.equal(index.aliases['platform-handle'], 'child')
  assert.equal(
    index.agents.find(
      (agent: { agent_id: string }) => agent.agent_id === 'child',
    )?.status,
    'completed',
  )

  runHook(
    'preToolUse',
    {
      conversation_id: 'parent',
      tool_name: 'Task',
      tool_use_id: 'task-2',
      tool_input: { prompt: 'Continue the work', resume: 'platform-handle' },
    },
    env,
  )
  runHook(
    'subagentStart',
    {
      subagent_id: 'resumed-child',
      conversation_id: 'parent',
      parent_conversation_id: 'parent',
      tool_call_id: 'task-2',
      task: 'Continue the work',
    },
    env,
  )
  runHook(
    'postToolUse',
    {
      conversation_id: 'parent',
      tool_name: 'Task',
      tool_use_id: 'task-2',
      tool_output: { agent_id: 'new-handle' },
    },
    env,
  )

  const resumed = JSON.parse(
    readFileSync(path.join(inner, 'runtime/logs/agents/index.json'), 'utf8'),
  )

  assert.equal(resumed.aliases['new-handle'], 'child')
  assert.equal(
    resumed.agents.find(
      (agent: { agent_id: string }) => agent.agent_id === 'child',
    )?.status,
    'running',
  )

  runHook(
    'subagentStop',
    {
      subagent_id: 'resumed-child',
      conversation_id: 'parent',
      status: 'completed',
    },
    env,
  )

  const finished = JSON.parse(
    readFileSync(path.join(inner, 'runtime/logs/agents/index.json'), 'utf8'),
  )

  assert.equal(
    finished.agents.find(
      (agent: { agent_id: string }) => agent.agent_id === 'child',
    )?.status,
    'completed',
  )
})

test('absolute brief reference routes a taskless start, return and stop, with bounded health evidence', () => {
  const outer = harnessRoot()
  const inner = harnessRoot()

  writeFileSync(path.join(inner, 'config.json'), '{}\n')

  const brief = path.join(
    inner,
    'runtime/logs/workflows/example/agent/invocations/99_implement-1_deadbeef.test-author-brief.md',
  )

  mkdirSync(path.dirname(brief), { recursive: true })
  writeFileSync(brief, '# Worker brief\n')

  const env = { PANCREATOR_ROOT: outer }

  runHook(
    'preToolUse',
    {
      conversation_id: 'parent',
      tool_use_id: 'launch',
      tool_name: 'Task',
      tool_input: {
        prompt: `Read \`${brief}\``,
        subagent_type: 'pan-test-author',
      },
    },
    env,
  )
  runHook(
    'subagentStart',
    {
      conversation_id: 'parent',
      subagent_id: 'child',
      parent_conversation_id: 'parent',
      tool_call_id: 'launch',
    },
    env,
  )
  runHook('subagentStop', { subagent_id: 'child', status: 'completed' }, env)

  const index = JSON.parse(
    readFileSync(path.join(inner, 'runtime/logs/agents/index.json'), 'utf8'),
  )
  const child = index.agents.find(
    (entry: { agent_id: string }) => entry.agent_id === 'child',
  )

  assert.equal(child.run_id, 'example')
  assert.equal(child.invocation_id, '99_implement-1_deadbeef')
  assert.equal(child.worker_role, 'test-author')
  assert.equal(child.status, 'completed')

  const health = readFileSync(
    path.join(inner, 'runtime/logs/agents/hook-health.jsonl'),
    'utf8',
  )
  assert.match(health, /"outcome":"mirrored"/u)
  assert.match(health, /"entry_sha256":"[a-f0-9]{64}"/u)
  assert.ok(!health.includes(brief))
})
