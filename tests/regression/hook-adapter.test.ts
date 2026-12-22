import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { readIndex, writeIndex } from '../../src/lib/agent-index/store.js'
import { projectCursorContent } from '../../src/lib/cursor-content.js'
import { renderCommandSkill } from '../../src/lib/projection/host-content.js'
import { createTestTempDirectory } from '../temp.js'

const BIN = path.join(process.cwd(), 'bin')
const AUTHORITY_ROOT = createTestTempDirectory('hook-adapter-authority-')

mkdirSync(path.join(AUTHORITY_ROOT, 'runtime/logs/agents'), { recursive: true })
writeIndex(AUTHORITY_ROOT, readIndex(AUTHORITY_ROOT), new Date().toISOString())

interface HookResult {
  status: number | null
  stdout: string
  stderr: string
}

function runAdapter(
  args: string[],
  payload: unknown,
  bin: string = BIN,
  host?: string,
): HookResult {
  const result = spawnSync(path.join(bin, 'pan-hook-adapter'), args, {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      PANCREATOR_ROOT: AUTHORITY_ROOT,
      ...(host ? { PAN_HOOK_HOST: host } : {}),
    },
  })

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

test('projected startup commands pass the shell monitor, and Codex gets them unwrapped', () => {
  for (const skill of ['pan-start', 'pan-goal']) {
    const source = `library/cursor/commands/${skill}.md`
    const startup = (target: string) => {
      const rendered = renderCommandSkill(
        skill,
        projectCursorContent(readFileSync(source, 'utf8'), target, 'embedded'),
      )
      const command = /^   (.+ --request runtime\/inbox\/queue\/.+)$/mu.exec(
        rendered,
      )?.[1]
      assert.ok(command, rendered)
      return (
        command
          .replace('<id>', 'smoke')
          .replace('<workflow>', 'standard')
          .replace('<request>', 'smoke') + ' --worktree smoke'
      )
    }
    const monitor = (line: string, tool: string, host?: string) =>
      runAdapter(
        ['beforeShellExecution', 'pan-hook-shell-monitor'],
        { tool_name: tool, tool_input: { command: line } },
        BIN,
        host,
      )

    const wrapped = startup(`.github/skills/${skill}/SKILL.md`)
    const direct = startup(`.agents/skills/${skill}/SKILL.md`)
    assert.equal(wrapped, `./.pancreator/bin/pan-run -- ${direct}`)

    const allowed = monitor(wrapped, 'run_in_terminal')
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.equal(allowed.stdout, '')
    assertDenied(monitor(direct, 'run_in_terminal'))

    // An older Codex projection still calls the monitor.
    assert.equal(monitor(direct, 'Bash', 'codex').stdout, '')
  }
})

function assertDenied(result: HookResult): void {
  assert.equal(result.status, 0, result.stderr)

  const output = JSON.parse(result.stdout) as {
    permissionDecision: string
    permissionDecisionReason: string
    hookSpecificOutput: Record<string, unknown>
  }

  assert.equal(output.permissionDecision, 'deny')
  assert.ok(output.permissionDecisionReason.length > 0)
  assert.deepEqual(output.hookSpecificOutput, {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: output.permissionDecisionReason,
  })
}

function copilotShell(command: string) {
  return {
    sessionId: 'session-1',
    toolName: 'bash',
    toolArgs: { command, description: 'probe' },
  }
}

function vscodeTool(toolName: string, toolInput: unknown = {}) {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 'session-2',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'call-1',
  }
}

/** A bin directory holding the adapter and one stub hook that prints `response`. */
function stubBin(response: string): string {
  const bin = path.join(createTestTempDirectory('hook-adapter-'), 'bin')

  mkdirSync(bin, { recursive: true })
  copyFileSync(
    path.join(BIN, 'pan-hook-adapter'),
    path.join(bin, 'pan-hook-adapter'),
  )
  chmodSync(path.join(bin, 'pan-hook-adapter'), 0o755)
  writeFileSync(
    path.join(bin, 'pan-hook-stub'),
    `#!/usr/bin/env bash\ncat >/dev/null\nprintf '%s\\n' '${response}'\n`,
    { mode: 0o755 },
  )

  return bin
}

test('the shell guard returns a structured denial for both hosts and prints nothing on allow', async (t) => {
  const guard = [
    '--fail-closed',
    'beforeShellExecution',
    'pan-hook-shell-monitor',
  ]

  await t.test('Copilot CLI bash, unwrapped', () => {
    const result = runAdapter(guard, copilotShell('npm test'))

    assertDenied(result)
    assert.match(result.stderr, /bin\/pan-run/u)
  })

  await t.test('VS Code run_in_terminal, unwrapped', () => {
    const result = runAdapter(
      guard,
      vscodeTool('run_in_terminal', { command: 'npm test' }),
    )

    assertDenied(result)
    assert.match(result.stderr, /bin\/pan-run/u)
  })

  for (const [label, payload] of [
    ['Copilot CLI bash, allowlisted', copilotShell('ls')],
    [
      'VS Code run_in_terminal, wrapped',
      vscodeTool('run_in_terminal', { command: './bin/pan-run -- npm test' }),
    ],
    [
      'VS Code non-shell tool, whose matcher the host discards',
      vscodeTool('read_file', { filePath: '/x' }),
    ],
  ] as const) {
    await t.test(`${label} allows with no output`, () => {
      const result = runAdapter(guard, payload)

      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, '')
    })
  }
})

test('the deny hook refuses foreground subagents, waits, and agent session tools', async (t) => {
  const guard = ['--fail-closed', 'preToolUse', 'pan-hook-deny-await-shell']
  const copilotTool = (toolName: string, toolArgs: unknown) => ({
    sessionId: 's',
    toolName,
    toolArgs,
  })

  await t.test('VS Code runSubagent', () => {
    const result = runAdapter(guard, vscodeTool('runSubagent', { prompt: 'x' }))

    assertDenied(result)
    assert.match(result.stderr, /pan delegate <run-id> --headless/u)
  })

  await t.test('Copilot task in sync mode', () => {
    const result = runAdapter(guard, copilotTool('task', { mode: 'sync' }))

    assertDenied(result)
    assert.match(result.stderr, /mode: "background"/u)
  })

  await t.test('Copilot task in background mode allows', () => {
    const result = runAdapter(
      guard,
      copilotTool('task', { prompt: 'x', mode: 'background' }),
    )

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
  })

  await t.test('Copilot read_bash with a delay', () => {
    const result = runAdapter(
      guard,
      copilotTool('read_bash', { shellId: '2', delay: 30 }),
    )

    assertDenied(result)
    assert.match(result.stderr, /platform await/u)
  })

  await t.test('Copilot read_bash without a delay allows', () => {
    const result = runAdapter(guard, copilotTool('read_bash', { shellId: '2' }))

    assert.equal(result.status, 0, result.stderr)
  })

  await t.test('Copilot read_agent with wait', () => {
    const result = runAdapter(
      guard,
      copilotTool('read_agent', { agent_id: 'a', wait: true, timeout: 120 }),
    )

    assertDenied(result)
    assert.match(result.stderr, /platform await/u)
  })

  await t.test('Copilot read_agent without wait allows', () => {
    const result = runAdapter(
      guard,
      copilotTool('read_agent', { agent_id: 'a', wait: false }),
    )

    assert.equal(result.status, 0, result.stderr)
  })

  for (const toolName of ['create_session', 'send_message']) {
    await t.test(`Agent Host ${toolName}`, () => {
      const result = runAdapter(guard, copilotTool(toolName, {}))

      assertDenied(result)
      assert.match(result.stderr, /cannot observe/u)
    })
  }

  await t.test('another tool allows with no output', () => {
    const result = runAdapter(guard, vscodeTool('read_file'))

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
  })
})

test('a guard needs a recognizable tool before denying a call', () => {
  const args = ['preToolUse', 'pan-hook-deny-await-shell']

  assert.equal(runAdapter(['--fail-closed', ...args], 'not json').stdout, '')
  assert.equal(runAdapter(args, 'not json').status, 0)
  assertDenied(
    runAdapter(['--fail-closed', 'preToolUse', 'rm'], vscodeTool('x')),
  )
})

test('a crashing guard denies only when registered fail-closed', () => {
  const bin = stubBin('not json')

  assertDenied(
    runAdapter(
      ['--fail-closed', 'preToolUse', 'pan-hook-stub'],
      vscodeTool('x'),
      bin,
    ),
  )

  assert.equal(
    runAdapter(['preToolUse', 'pan-hook-stub'], vscodeTool('x'), bin).status,
    0,
  )
})

test('Cursor context and stop responses print both host shapes in one object', async (t) => {
  const contextOutput = (hookEventName: string, text: string) => ({
    additionalContext: text,
    hookSpecificOutput: { hookEventName, additionalContext: text },
  })

  await t.test('postToolUse additional_context on both hosts', () => {
    const bin = stubBin('{"additional_context":"say something"}')

    for (const payload of [vscodeTool('x'), copilotShell('ls')]) {
      const result = runAdapter(['postToolUse', 'pan-hook-stub'], payload, bin)

      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(
        JSON.parse(result.stdout),
        contextOutput('PostToolUse', 'say something'),
      )
    }
  })

  await t.test('postToolUseFailure additional_context on both hosts', () => {
    const bin = stubBin('{"additional_context":"governance reminder"}')

    for (const payload of [vscodeTool('x'), copilotShell('ls')]) {
      const result = runAdapter(
        ['postToolUseFailure', 'pan-hook-stub'],
        payload,
        bin,
      )

      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(
        JSON.parse(result.stdout),
        contextOutput('PostToolUseFailure', 'governance reminder'),
      )
    }
  })

  await t.test('beforeSubmitPrompt additional_context', () => {
    const bin = stubBin('{"continue":true,"additional_context":"card"}')

    for (const payload of [
      { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'hi' },
      { sessionId: 's', prompt: 'hi', timestamp: 1 },
    ]) {
      const result = runAdapter(
        ['beforeSubmitPrompt', 'pan-hook-stub'],
        payload,
        bin,
      )

      assert.deepEqual(
        JSON.parse(result.stdout),
        contextOutput('UserPromptSubmit', 'card'),
      )
    }
  })

  await t.test('sessionStart additional_context', () => {
    const bin = stubBin('{"continue":true,"additional_context":"card"}')

    for (const payload of [
      { hook_event_name: 'SessionStart', session_id: 's', source: 'new' },
      { sessionId: 's', source: 'new', initialPrompt: '/pan-start x' },
    ]) {
      const result = runAdapter(['sessionStart', 'pan-hook-stub'], payload, bin)

      assert.deepEqual(
        JSON.parse(result.stdout),
        contextOutput('SessionStart', 'card'),
      )
    }
  })

  await t.test('a hook response printed across several lines', () => {
    const bin = stubBin(
      JSON.stringify({ continue: true, additional_context: 'card' }, null, 2),
    )

    for (const payload of [
      { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'hi' },
      { sessionId: 's', prompt: 'hi', timestamp: 1 },
    ]) {
      const result = runAdapter(
        ['beforeSubmitPrompt', 'pan-hook-stub'],
        payload,
        bin,
      )

      assert.deepEqual(
        JSON.parse(result.stdout),
        contextOutput('UserPromptSubmit', 'card'),
      )
    }
  })

  await t.test('stop followup_message on both hosts', () => {
    const bin = stubBin('{"followup_message":"report now"}')

    for (const payload of [
      { hook_event_name: 'Stop', session_id: 's', stop_hook_active: false },
      {
        sessionId: 's',
        transcriptPath: '/u/.copilot/session-state/s/events.jsonl',
        stopReason: 'end_turn',
        stop_hook_active: false,
      },
    ]) {
      const result = runAdapter(['stop', 'pan-hook-stub'], payload, bin)

      assert.deepEqual(JSON.parse(result.stdout), {
        decision: 'block',
        reason: 'report now',
        hookSpecificOutput: {
          hookEventName: 'Stop',
          decision: 'block',
          reason: 'report now',
        },
      })
    }
  })

  await t.test('allow and continue print nothing', () => {
    for (const response of [
      '{"permission":"allow"}',
      '{"continue":true}',
      '{}',
    ]) {
      const result = runAdapter(
        ['preToolUse', 'pan-hook-stub'],
        vscodeTool('x'),
        stubBin(response),
      )

      assert.equal(result.status, 0)
      assert.equal(result.stdout, '')
    }
  })
})

test('a payload larger than the environment limit still reaches a fail-closed hook', () => {
  const bin = stubBin('{}')

  writeFileSync(
    path.join(bin, 'pan-hook-stub'),
    '#!/usr/bin/env bash\nbytes="$(wc -c | tr -d " ")"\nprintf \'{"permission":"allow","additional_context":"%s"}\\n\' "$bytes"\n',
    { mode: 0o755 },
  )

  const content = 'x'.repeat(1_500_000)
  const result = runAdapter(
    ['--fail-closed', 'postToolUse', 'pan-hook-stub'],
    vscodeTool('create_file', { filePath: 'big.txt', content }),
    bin,
  )

  const context = (
    JSON.parse(result.stdout) as {
      hookSpecificOutput: { additionalContext: string }
    }
  ).hookSpecificOutput.additionalContext

  assert.equal(result.status, 0, result.stderr)
  assert.ok(Number(context) > content.length)
})

test('the adapter hands the script a Cursor payload with the host dialect', () => {
  const bin = stubBin('{}')

  writeFileSync(
    path.join(bin, 'pan-hook-stub'),
    '#!/usr/bin/env bash\npayload="$(cat)"\nprintf \'{"additional_context":%s}\\n\' "$(printf \'%s\' "$PAN_HOOK_HOST|$payload" | python3 -c \'import json,sys; print(json.dumps(sys.stdin.read()))\')"\n',
    { mode: 0o755 },
  )

  const result = runAdapter(
    ['postToolUse', 'pan-hook-stub'],
    {
      hook_event_name: 'PostToolUse',
      session_id: 'session-9',
      transcript_path: '/tmp/t.jsonl',
      tool_name: 'run_in_terminal',
      tool_input: { command: 'ls' },
      tool_use_id: 'call-9',
      tool_response: 'out',
    },
    bin,
  )

  const context = (
    JSON.parse(result.stdout) as {
      hookSpecificOutput: { additionalContext: string }
    }
  ).hookSpecificOutput.additionalContext

  const [host, payloadText] = context.split(/\|(.*)/su)

  assert.equal(host, 'vscode')
  assert.deepEqual(JSON.parse(payloadText ?? ''), {
    hook_event_name: 'postToolUse',
    host: 'vscode',
    conversation_id: 'session-9',
    transcript_path: '/tmp/t.jsonl',
    tool_name: 'run_in_terminal',
    tool_input: { command: 'ls' },
    tool_use_id: 'call-9',
    tool_output: 'out',
    workspace_roots: [],
  })
})

test('both hosts feed the agent index a launch, a linked child, and its stop', async (t) => {
  const indexRoot = (): string => {
    const root = createTestTempDirectory('hook-adapter-index-')

    mkdirSync(path.join(root, 'governance/registries'), { recursive: true })
    copyFileSync(
      path.join(process.cwd(), 'governance/registries/host_tools.json'),
      path.join(root, 'governance/registries/host_tools.json'),
    )
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'pancreator-v2-prototype' }),
    )

    return root
  }
  const feed = (
    root: string,
    event: string,
    payload: unknown,
    host?: string,
  ): void => {
    const result = spawnSync(
      path.join(BIN, 'pan-hook-adapter'),
      [event, 'pan-hook-agent-index', event],
      {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, PANCREATOR_ROOT: root, PAN_HOOK_HOST: host },
      },
    )

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
  }

  await t.test('VS Code runSubagent', () => {
    const root = indexRoot()
    feed(root, 'preToolUse', vscodeTool('runSubagent', { prompt: 'Explore' }))
    feed(root, 'subagentStart', {
      hook_event_name: 'SubagentStart',
      session_id: 'session-2',
      agent_id: 'child-v',
      agent_type: 'Explore',
    })
    feed(root, 'subagentStop', {
      hook_event_name: 'SubagentStop',
      session_id: 'session-2',
      agent_id: 'child-v',
    })

    const index = readIndex(root)
    const child = index.agents.find((agent) => agent.agent_id === 'child-v')

    assert.equal(index.pending_launches.length, 1)
    assert.equal(child?.parent_agent_id, 'session-2')
    assert.equal(child?.subagent_type, 'Explore')
    assert.equal(child?.stop?.status, 'completed')
  })

  await t.test('Copilot task, keyed on the stop agentId', () => {
    // Payload shapes captured from Copilot CLI 1.0.88 and the VS Code Agent
    // Host on 2026-10-07: both events carry the parent's transcript, and only
    // the stop names the child.
    const root = indexRoot()

    const parentTranscript =
      '/home/u/.copilot/session-state/parent-c/events.jsonl'

    feed(root, 'preToolUse', {
      sessionId: 'parent-c',
      toolName: 'task',
      toolArgs: {
        prompt: 'Map the repo',
        agent_type: 'explore',
        mode: 'background',
      },
    })
    feed(root, 'subagentStart', {
      sessionId: 'parent-c',
      transcriptPath: parentTranscript,
      agentName: 'explore',
    })
    feed(root, 'subagentStop', {
      sessionId: 'parent-c',
      transcriptPath: parentTranscript,
      agentId: 'child-c',
      agentType: 'explore',
      agentName: 'explore',
      response: 'pong',
      stopReason: 'end_turn',
    })

    const index = readIndex(root)
    const child = index.agents.find((agent) => agent.agent_id === 'child-c')

    assert.equal(child?.parent_agent_id, 'parent-c')
    assert.equal(child?.stop?.status, 'completed')
    assert.equal(child?.transcript_path ?? null, null)
    assert.deepEqual(
      index.agents
        .filter((agent) => agent.parent_agent_id !== null)
        .map((agent) => agent.agent_id),
      ['child-c'],
    )
  })

  await t.test('a Copilot start registers nothing', () => {
    const root = indexRoot()

    feed(root, 'subagentStart', {
      sessionId: 'parent-c',
      transcriptPath: '/home/u/.copilot/session-state/parent-c/events.jsonl',
      agentName: 'x',
    })

    assert.deepEqual(readIndex(root).agents, [])
  })

  await t.test('a Claude Code child owns the calls it makes', () => {
    const root = indexRoot()
    const child = {
      session_id: 'parent-claude',
      transcript_path: '/transcripts/parent-claude.jsonl',
      agent_id: 'claude-child',
      agent_type: 'pan-coder',
    }
    const call = {
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_use_id: 'toolu_1',
    }

    feed(root, 'subagentStart', child, 'claude')
    feed(root, 'preToolUse', { ...child, ...call }, 'claude')
    feed(
      root,
      'preToolUse',
      { session_id: child.session_id, ...call, tool_use_id: 'toolu_2' },
      'claude',
    )

    const caller = (toolUseId: string) =>
      readdirSync(path.join(root, 'runtime/logs/agents'))
        .filter((name) => /^(?:claude-child|parent-claude)\.jsonl$/u.test(name))
        .flatMap((name) =>
          readFileSync(path.join(root, 'runtime/logs/agents', name), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line)),
        )
        .find((event) => event.tool_use_id === toolUseId)?.agent_id

    assert.equal(caller('toolu_1'), 'claude-child')
    assert.equal(caller('toolu_2'), 'parent-claude')
  })

  await t.test(
    'a Codex stop records the child transcript under its launch id',
    () => {
      const root = indexRoot()

      const payload = {
        session_id: 'parent-codex',
        transcript_path: '/transcripts/parent.jsonl',
        agent_id: 'codex-child',
        agent_type: 'pan-coder',
      }

      feed(root, 'subagentStart', payload, 'codex')

      const transcript = '/transcripts/child.jsonl'

      feed(
        root,
        'subagentStop',
        { ...payload, agent_transcript_path: transcript },
        'codex',
      )

      const child = readIndex(root).agents.find(
        (agent) => agent.agent_id === payload.agent_id,
      )

      assert.equal(child?.parent_agent_id, payload.session_id)
      assert.equal(child?.stop?.status, 'completed')
      assert.equal(child?.transcript_path, transcript)
    },
  )
})
