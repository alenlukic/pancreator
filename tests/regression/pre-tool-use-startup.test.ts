import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { readIndex, writeIndex } from '../../src/lib/agent-index/store.js'
import { renderTurnReminder } from '../../src/lib/governance/prompt-context.js'
import { createFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'

const BIN = path.join(process.cwd(), 'bin')
const AUTHORITY_ROOT = createTestTempDirectory('startup-guard-authority-')
mkdirSync(path.join(AUTHORITY_ROOT, 'runtime/logs/agents'), { recursive: true })
writeIndex(AUTHORITY_ROOT, readIndex(AUTHORITY_ROOT), new Date().toISOString())

function runGuard(
  tool: string,
  args: unknown,
  host: 'copilot-cli' | 'vscode' = 'copilot-cli',
  bin = BIN,
  hook = tool === 'bash' || tool === 'run_in_terminal'
    ? 'pan-hook-shell-monitor'
    : 'pan-hook-deny-await-shell',
  policy = 'allow',
  env: NodeJS.ProcessEnv = {},
) {
  const payload =
    host === 'copilot-cli'
      ? { sessionId: 'startup-test', toolName: tool, toolArgs: args }
      : { session_id: 'startup-test', tool_name: tool, tool_input: args }

  return spawnSync(
    path.join(bin, 'pan-hook-adapter'),
    [
      '--fail-closed',
      hook === 'pan-hook-shell-monitor' ? 'beforeShellExecution' : 'preToolUse',
      hook,
    ],
    {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...process.env,
        PANCREATOR_ROOT: AUTHORITY_ROOT,
        PANCREATOR_CURSOR_SHELL_POLICY: policy,
        ...env,
      },
    },
  )
}

function assertDenied(result: ReturnType<typeof runGuard>, reason: RegExp) {
  assert.equal(result.status, 0, result.stderr)

  const output = JSON.parse(result.stdout) as {
    permissionDecision: string
    permissionDecisionReason: string
    hookSpecificOutput: Record<string, unknown>
  }

  assert.equal(output.permissionDecision, 'deny')
  assert.match(output.permissionDecisionReason, reason)
  assert.deepEqual(output.hookSpecificOutput, {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: output.permissionDecisionReason,
  })
}

test('startup commands reach the wrapper that already bounds lifecycle output', () => {
  for (const command of [
    'bin/pan-run -- ./bin/pan governance card --mode unbound',
    'bin/pan-run -- ./bin/pan governance card --mode pair --worktree selected',
    'bin/pan-run -- ./bin/pan init --request input.md',
    'bin/pan-run -- ./bin/pan status run --summary',
    'bin/pan-run -- ./bin/pan worktree --help',
  ]) {
    const result = runGuard('bash', { command })

    assert.equal(result.status, 0, command)
    assert.equal(result.stdout, '', command)
  }
})

test('read-only Git commands accept pager suppression and working directory options', () => {
  for (const command of [
    'git --no-pager status --short',
    'git --no-pager diff --stat',
    'git -C /workspace status --short --branch',
    'git --no-pager -C /workspace log --oneline -5',
    'git -C/workspace --no-pager rev-parse HEAD',
  ]) {
    const result = runGuard('bash', { command })

    assert.equal(result.status, 0, command)
    assert.equal(result.stdout, '', command)
  }
})

test('the shared shell guard allows bounded Git object metadata reads on every host', () => {
  const objectId = 'a'.repeat(40)
  const cursor = (command: string) =>
    spawnSync(path.join(BIN, 'pan-hook-shell-monitor'), [], {
      input: JSON.stringify({ command }),
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        PANCREATOR_ROOT: AUTHORITY_ROOT,
        PANCREATOR_CURSOR_SHELL_POLICY: 'allow',
      },
    })
  const adapters = [
    (command: string) => runGuard('run_in_terminal', { command }, 'vscode'),
    (command: string) => runGuard('bash', { command }, 'copilot-cli'),
    (command: string) =>
      runGuard(
        'Bash',
        { command },
        'vscode',
        BIN,
        'pan-hook-shell-monitor',
        'allow',
        {
          PAN_HOOK_HOST: 'codex',
        },
      ),
  ]

  for (const command of [
    `git cat-file -t ${objectId}`,
    `git -C /workspace cat-file -s ${'a'.repeat(64)}`,
  ]) {
    const native = cursor(command)
    assert.equal(native.status, 0, native.stderr)
    assert.equal(JSON.parse(native.stdout).permission, 'allow', command)

    for (const guard of adapters) {
      const result = guard(command)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, '', command)
    }
  }

  for (const command of [
    'git cat-file -t HEAD',
    `git cat-file -p ${objectId}`,
    'git cat-file --batch',
    `git cat-file -t ${objectId} && npm test`,
  ]) {
    const native = cursor(command)
    assert.equal(native.status, 0, native.stderr)
    assert.equal(JSON.parse(native.stdout).permission, 'deny', command)

    for (const guard of adapters) {
      assertDenied(guard(command), /bin\/pan-run/u)
    }
  }
})

test('intentional denials expose the same reason to both hosts without a hook failure', () => {
  for (const host of ['copilot-cli', 'vscode'] as const) {
    const tool = host === 'copilot-cli' ? 'bash' : 'run_in_terminal'

    for (const command of [
      'npm test',
      'git --no-pager -C /workspace push',
      'git --no-pager -c alias.status=push status',
      'git --no-pager diff --output=result',
      'git --no-pager diff --ext-diff',
      'git --no-pager log --textconv',
    ]) {
      assertDenied(runGuard(tool, { command }, host), /bin\/pan-run/u)
    }
  }

  assertDenied(
    runGuard('read_bash', { shellId: 'worker', delay: 30 }),
    /pan watch/u,
  )
  assertDenied(runGuard('task', { mode: 'sync' }), /background/u)
})

test('large tool payloads preserve file-edit access and subagent restrictions', () => {
  for (const host of ['copilot-cli', 'vscode'] as const) {
    const result = runGuard(
      'edit',
      { new_str: 'x'.repeat(2 * 1024 * 1024) },
      host,
    )

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')

    const tool = host === 'copilot-cli' ? 'task' : 'runSubagent'

    assertDenied(
      runGuard(
        tool,
        { prompt: 'x'.repeat(2 * 1024 * 1024), mode: 'sync' },
        host,
      ),
      /background|foreground/u,
    )
  }
})

test('broken guards cannot veto unrelated repairs on either host', () => {
  const bin = path.join(createTestTempDirectory('guard-recovery-'), 'bin')
  mkdirSync(bin)
  copyFileSync(
    path.join(BIN, 'pan-hook-adapter'),
    path.join(bin, 'pan-hook-adapter'),
  )

  for (const guard of ['pan-hook-deny-await-shell', 'pan-hook-shell-monitor']) {
    for (const broken of ['missing', 'crashed']) {
      if (broken === 'crashed') {
        writeFileSync(path.join(bin, guard), '#!/usr/bin/env bash\nexit 1\n', {
          mode: 0o755,
        })
      }

      for (const host of ['copilot-cli', 'vscode'] as const) {
        const shell = host === 'copilot-cli' ? 'bash' : 'run_in_terminal'
        const launch = host === 'copilot-cli' ? 'task' : 'runSubagent'
        const run = (tool: string, policy = 'allow') =>
          runGuard(tool, { command: 'git status' }, host, bin, guard, policy)
        assert.equal(run('edit').stdout, '')

        if (guard === 'pan-hook-deny-await-shell') {
          assert.equal(run(shell).stdout, '')
          assertDenied(run(launch), /start|exit/u)
        } else {
          assert.equal(run(shell).stdout, '')
          assertDenied(run(shell, 'deny'), /start|read-only/u)
        }
      }
    }
  }
})

test('guard startup failures use the actual top-level tool, not nested arguments', () => {
  const bin = path.join(createTestTempDirectory('guard-jurisdiction-'), 'bin')
  mkdirSync(bin)
  copyFileSync(
    path.join(BIN, 'pan-hook-adapter'),
    path.join(bin, 'pan-hook-adapter'),
  )

  for (const host of ['copilot-cli', 'vscode'] as const) {
    const shell = host === 'copilot-cli' ? 'bash' : 'run_in_terminal'
    const launch = host === 'copilot-cli' ? 'task' : 'runSubagent'
    const name = host === 'copilot-cli' ? 'toolName' : 'tool_name'

    for (const guard of [
      'pan-hook-deny-await-shell',
      'pan-hook-shell-monitor',
    ]) {
      const guarded = guard === 'pan-hook-shell-monitor' ? shell : launch
      // Missing child, followed by a Python executable that cannot start.
      const run = (tool: string, env: NodeJS.ProcessEnv = {}) =>
        runGuard(
          tool,
          { [name]: guarded, command: 'git status' },
          host,
          bin,
          guard,
          'deny',
          env,
        )
      assert.equal(run('edit').stdout, '')
      assertDenied(run(guarded), /start|read-only/u)
      const python = path.join(bin, 'python3')
      writeFileSync(python, '#!/bin/sh\nprintf "partial output\\n"\nexit 2\n', {
        mode: 0o755,
      })
      const env = {
        PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(
          path.delimiter,
        ),
      }
      const repair = run('edit', env)
      assert.equal(repair.status, 0, repair.stderr)
      assert.equal(repair.stdout, '')
      assertDenied(run(guarded, env), /start/u)
      const ordinary = runGuard(
        shell,
        { command: 'git status' },
        host,
        bin,
        'pan-hook-shell-monitor',
        'allow',
        env,
      )
      assert.equal(ordinary.status, 0, ordinary.stderr)
      assert.equal(ordinary.stdout, '')
    }
  }
})

test('fail-closed guards reject a child crash even when it printed an allow response', () => {
  const bin = path.join(createTestTempDirectory('startup-guard-crash-'), 'bin')

  mkdirSync(bin, { recursive: true })
  copyFileSync(
    path.join(BIN, 'pan-hook-adapter'),
    path.join(bin, 'pan-hook-adapter'),
  )
  writeFileSync(
    path.join(bin, 'pan-hook-stub'),
    '#!/usr/bin/env bash\ncat >/dev/null\nprintf \'%s\\n\' \'{"permission":"allow"}\'\nexit 1\n',
    { mode: 0o755 },
  )

  assertDenied(
    runGuard('edit', {}, 'copilot-cli', bin, 'pan-hook-stub'),
    /failed|exit/u,
  )
})

test('read-only shell restrictions survive loss of both JSON runtimes', () => {
  const bin = createTestTempDirectory('guard-no-runtimes-')

  for (const runtime of ['python3', 'node']) {
    writeFileSync(
      path.join(bin, runtime),
      '#!/bin/sh\necho partial\nexit 2\n',
      {
        mode: 0o755,
      },
    )
  }
  const env = { PATH: bin + path.delimiter + process.env.PATH }

  for (const host of ['copilot-cli', 'vscode'] as const) {
    const shell = host === 'copilot-cli' ? 'bash' : 'run_in_terminal'
    const run = (tool: string, policy = 'deny') =>
      runGuard(
        tool,
        { toolName: shell, tool_name: shell },
        host,
        BIN,
        'pan-hook-shell-monitor',
        policy,
        env,
      )
    assertDenied(run(shell), /start/u)
    assert.equal(run('edit').stdout, '')
    assert.equal(run(shell, 'allow').stdout, '')
  }
})

test('a guard timeout returns a denial before the host timeout can allow the call', () => {
  const bin = path.join(
    createTestTempDirectory('startup-guard-timeout-'),
    'bin',
  )

  mkdirSync(bin, { recursive: true })
  copyFileSync(
    path.join(BIN, 'pan-hook-adapter'),
    path.join(bin, 'pan-hook-adapter'),
  )
  writeFileSync(
    path.join(bin, 'pan-hook-stub'),
    '#!/usr/bin/env bash\nexec python3 -c "import time; time.sleep(30)"\n',
    { mode: 0o755 },
  )

  assertDenied(
    runGuard('edit', {}, 'copilot-cli', bin, 'pan-hook-stub'),
    /timed out/u,
  )
})

test('reminders cite common governance instead of another session worktree card', () => {
  const root = createFixture()
  const session = path.join(root, 'runtime/logs/sessions/unrelated-session')

  mkdirSync(session, { recursive: true })
  writeFileSync(
    path.join(session, 'pair-card.md'),
    '# Pair\nWorktree: unrelated-worktree\n',
  )

  for (const role of ['pair', 'regular-supervisor'] as const) {
    const reminder = renderTurnReminder(root, role, {
      mode: 'pair',
      liveRuns: [],
    })

    assert.equal(reminder.card.path, 'AGENTS.md')
    assert.doesNotMatch(
      reminder.content,
      /unrelated-session|unrelated-worktree|worktrees\//u,
    )
  }
})
