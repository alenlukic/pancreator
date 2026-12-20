import assert from 'node:assert/strict'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { resolvePreToolDecision } from '../../src/lib/governance/prompt-context/routing.js'
import { loadTurnReminderRegistry } from '../../src/lib/governance/prompt-context/registry.js'
import { loadPolicyCatalog } from '../../src/lib/policies.js'
import { readClauseReceipts } from '../../src/lib/policy-clause.js'
import { createFixture } from '../fixture-template.js'

const id = 'recovery-test'

function decide(root: string, tool = 'Shell', command = 'git status') {
  return resolvePreToolDecision(
    root,
    JSON.stringify({
      hook_event_name: 'preToolUse',
      conversation_id: id,
      tool_name: tool,
      tool_input: { command },
    }),
  )
}

test('missing guidance leaves diagnosis and repair available until delivery resumes', () => {
  const root = createFixture()
  const file = path.join(
    root,
    'governance/handbooks/target/javascript/style-guide.md',
  )
  const original = readFileSync(file)

  unlinkSync(file)

  assert.throws(() => loadPolicyCatalog(root))

  for (const tool of ['Shell', 'Read', 'Write', 'bash', 'run_in_terminal']) {
    const decision = decide(root, tool)

    assert.equal(decision.permission, 'allow')
    assert.match(decision.agent_message ?? '', /could not deliver/u)
  }

  assert.equal(
    decide(root, 'Shell', './bin/pan-run -- repair').permission,
    'allow',
  )
  assert.deepEqual(readClauseReceipts(root, id), [])

  writeFileSync(file, original)

  assert.equal(decide(root).permission, 'deny')
  assert.equal(decide(root).permission, 'allow')
})

test('an undeliverable notice cannot hold a tool or satisfy a clause', () => {
  const root = createFixture()
  const file = path.join(
    root,
    'governance/registries/turn_reminder_profiles.json',
  )
  const registry = loadTurnReminderRegistry(root)

  writeFileSync(file, JSON.stringify({ ...registry, byte_budget: 1 }))

  assert.equal(decide(root).permission, 'allow')
  assert.deepEqual(readClauseReceipts(root, id), [])
  writeFileSync(file, JSON.stringify(registry))

  assert.equal(decide(root).permission, 'deny')
})

test('invalid payloads never produce blanket denials or echo input', () => {
  const decision = resolvePreToolDecision('.', 'invalid-sensitive-input')

  assert.equal(decision.permission, 'allow')
  assert.doesNotMatch(JSON.stringify(decision), /sensitive/u)
})
