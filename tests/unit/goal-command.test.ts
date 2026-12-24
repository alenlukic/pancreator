import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { validatePanInvocation } from '../../src/lib/pan-command-grammar.js'

const COMMAND = readFileSync(
  path.join(process.cwd(), 'library/cursor/commands/pan-goal.md'),
  'utf8',
)

test('goal finish accepts a report file and preserves the worktree selection', () => {
  assert.equal(
    validatePanInvocation([
      'goal',
      'finish',
      'example',
      '--note-file',
      'runtime/inbox/queue/report.md',
      '--worktree',
      'example-worktree',
    ]).valid,
    true,
  )
})

test('pan-goal creates a missing worktree before the goal starts in it', () => {
  const resolve = COMMAND.indexOf('worktree resolve <name> --json')

  assert.ok(resolve > 0)
  assert.ok(resolve < COMMAND.indexOf('--worktree <name>` to start'))
  assert.equal(
    validatePanInvocation(['worktree', 'resolve', 'example', '--json']).valid,
    true,
  )
  assert.match(COMMAND, /`workspace_setup`/u)
  assert.match(COMMAND, /`failed_commands`/u)
})

test('pan-goal resolves the goal card and may launch auxiliary subagents', () => {
  assert.match(COMMAND, /governance card --mode goal/u)
  assert.doesNotMatch(COMMAND, /governance card --mode unbound/u)
  assert.match(COMMAND, /to-do list/u)
  assert.match(COMMAND, /check in as a matter of course/u)
  assert.doesNotMatch(COMMAND, /observe it with `pan watch --agent/u)
  assert.doesNotMatch(COMMAND, /without background workers/u)
  assert.match(COMMAND, /journal edit/u)
})

test('pan-goal starts from the request before it mentions a card or a specification', () => {
  const start = COMMAND.indexOf(
    'goal start <id> --request runtime/inbox/queue/',
  )

  assert.ok(start > 0)
  assert.ok(start < COMMAND.indexOf('governance card --mode goal'))
  assert.ok(start < COMMAND.indexOf('--spec'))
})
