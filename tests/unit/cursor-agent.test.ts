import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CURSOR_SESSION_REQUIRED_FLAGS,
  cursorAgentSessionArguments,
  withWorkspaceContext,
} from '../../src/lib/executors/cursor-agent.js'

test('cursor stage arguments preserve the model spec and granted roots', () => {
  const model = 'claude-opus-5[context=1m,effort=high,fast=false]'

  assert.deepEqual(
    cursorAgentSessionArguments({
      model,
      workspaceRoot: '/target/worktree',
      addDirs: ['/harness/runtime'],
    }),
    [
      '-p',
      '--output-format',
      'stream-json',
      '--trust',
      '--force',
      '--model',
      model,
      '--workspace',
      '/target/worktree',
      '--add-dir',
      '/harness/runtime',
    ],
  )
})

test('preflight requires exactly the flags the stage vector always emits', () => {
  const request = {
    model: 'claude-opus-5[effort=high]',
    workspaceRoot: '/target/worktree',
    addDirs: ['/harness/runtime'],
  }
  const flagsOf = (argv: string[]): string[] =>
    argv.filter((item) => item.startsWith('--'))

  assert.deepEqual(
    flagsOf(cursorAgentSessionArguments(request)),
    CURSOR_SESSION_REQUIRED_FLAGS,
  )

  // `--resume` is the one conditional flag, so preflight must not require it:
  // a CLI that dropped it would otherwise pause every fresh delegation, and a
  // resume it cannot accept already falls back to a fresh delivery.
  assert.deepEqual(
    flagsOf(
      cursorAgentSessionArguments({ ...request, sessionId: 'session-123' }),
    ).filter((flag) => !CURSOR_SESSION_REQUIRED_FLAGS.includes(flag)),
    ['--resume'],
  )
})

test('an inherit mapping omits --model so the CLI picks its default', () => {
  assert.deepEqual(
    cursorAgentSessionArguments({
      model: 'inherit',
      workspaceRoot: '/target/worktree',
    }),
    [
      '-p',
      '--output-format',
      'stream-json',
      '--trust',
      '--force',
      '--workspace',
      '/target/worktree',
    ],
  )
})

test('cursor stage arguments append the recorded session on resume', () => {
  assert.deepEqual(
    cursorAgentSessionArguments({
      model: 'gpt-5.6-sol[reasoning=high]',
      sessionId: 'session-123',
      workspaceRoot: '/target/worktree',
      addDirs: ['/harness/runtime'],
    }),
    [
      '-p',
      '--output-format',
      'stream-json',
      '--trust',
      '--force',
      '--model',
      'gpt-5.6-sol[reasoning=high]',
      '--resume',
      'session-123',
      '--workspace',
      '/target/worktree',
      '--add-dir',
      '/harness/runtime',
    ],
  )
})

test('a worktree-bound headless prompt is prefixed with the harness path rule', () => {
  const prompt =
    'Persona: `coder`.\n\nRead `runtime/logs/workflows/r/agent/invocations/i.md`.'
  const prefixed = withWorkspaceContext(prompt, {
    workspaceDir: '/harness/worktrees/operator/chain',
    installationRoot: '/harness',
  })

  assert.ok(prefixed.startsWith('## Execution context\n'))
  assert.ok(prefixed.includes('`/harness/worktrees/operator/chain`'))
  assert.ok(prefixed.includes('read and write it as `/harness/runtime/...`'))
  // The prompt body itself is delivered unchanged after the rule.
  assert.ok(prefixed.endsWith(`\n${prompt}`))
  // A worker whose workspace is the installation root needs no rule.
  assert.equal(
    withWorkspaceContext(prompt, {
      workspaceDir: '/harness',
      installationRoot: '/harness/',
    }),
    prompt,
  )
})
