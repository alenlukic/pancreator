import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const COMMAND = readFileSync(
  path.join(process.cwd(), 'library/cursor/commands/pan-goal.md'),
  'utf8',
)

test('pan-goal resolves the goal card and may launch auxiliary subagents', () => {
  assert.match(COMMAND, /governance card --mode goal/u)
  assert.doesNotMatch(COMMAND, /governance card --mode unbound/u)
  assert.match(COMMAND, /to-do list/u)
  assert.match(COMMAND, /check in as a matter of course/u)
  assert.doesNotMatch(COMMAND, /observe it with `pan watch --agent/u)
  assert.doesNotMatch(COMMAND, /without background workers/u)
  assert.match(COMMAND, /journal edit/u)
})
