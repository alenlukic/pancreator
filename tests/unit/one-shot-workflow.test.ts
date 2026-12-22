import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { resolvePolicies } from '../../src/lib/policies.js'
import { loadWorkflow, stageBySlug } from '../../src/lib/workflow.js'
import { sharedFixture } from '../fixture-template.js'

test('the one-shot workflow has one implementer, no plan stage, and a bounded retry loop', () => {
  const workflow = loadWorkflow(sharedFixture(), 'one-shot')

  assert.equal(workflow.start_stage, 'implement')
  assert.deepEqual(
    workflow.stages.map((stage) => stage.slug),
    ['implement', 'ship'],
  )
  assert.equal(workflow.limits.max_stage_attempts, 3)

  const implement = stageBySlug(workflow, 'implement')

  assert.equal(implement.persona, 'spotfixer')
  assert.equal(implement.gate, 'next_stage')
  assert.equal(implement.workspace_policy, 'source_allowed')
  assert.equal(implement.transitions.success, 'ship')
  assert.equal(implement.transitions.blocked, 'paused')
  assert.equal(workflow.lean, true)
  // The worker reports the change and its evidence, and no plan or scenarios.
  assert.deepEqual(Object.keys(implement.required_data ?? {}).sort(), [
    'acceptance_results',
    'implementation',
    'implementation.changed_files',
    'implementation.tests_added',
  ])

  const ship = stageBySlug(workflow, 'ship')

  assert.equal(ship.persona, 'release-steward')
  assert.equal(ship.gate, 'operator')
  // A ship failure that returned to implement would clear implement's
  // attempt count and restart the three-cycle bound.
  assert.equal(ship.transitions.failure, 'paused')
  assert.deepEqual(ship.context.required_stage_outputs, [
    { stage: 'implement', selection: 'latest_success' },
  ])
})

test('one-shot implement resolves only the policies a small change needs', () => {
  const root = sharedFixture()
  const resolve = (workflow: string, stage: string) =>
    resolvePolicies(root, { persona: 'spotfixer', workflow, stage }).map(
      (policy) => policy.id,
    )
  const resolved = resolve('one-shot', 'implement')

  for (const kept of [
    'PRINCIPLES-001',
    'OPERATOR-001',
    'ACTION-001',
    'SECRET-001',
    'SCOPE-001',
  ]) {
    assert.ok(resolved.includes(kept), kept)
  }

  for (const omitted of ['SPOT-001', 'SCENARIO-001', 'DELEGATE-001']) {
    assert.equal(resolved.includes(omitted), false, omitted)
  }

  // The omission is scoped, so the standalone spotfix keeps its procedure.
  assert.ok(resolve('standalone', 'spotfix').includes('SPOT-001'))
})

test('the one-shot prompt restates no policy identifier', () => {
  const prompt = readFileSync(
    path.join(
      sharedFixture(),
      'library/workflows/one-shot/prompts/implement.md',
    ),
    'utf8',
  )

  assert.doesNotMatch(prompt, /\b[A-Z][A-Z0-9]*-\d{3}\b/u)
})
