import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { prepareInvocation } from '../../src/lib/engine.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { loadWorkflow, stageBySlug } from '../../src/lib/workflow.js'
import {
  createFixture,
  makeOutput,
  writeCanonicalDelegation,
  writeInspectionWorkflow,
  writeJson,
} from '../helpers.js'
import { createRun, submitAsSupervisor } from '../run-helpers.js'

test('read-only stage fails when a source workspace change is unattributed', () => {
  const root = createFixture()
  const workflowSlug = writeInspectionWorkflow(root)
  const workflow = loadWorkflow(root, workflowSlug)
  const stage = stageBySlug(workflow, 'inspect')

  const unattributed = createRun(root, {
    workflowSlug,
    requestPath: 'request.md',
  })
  const first = prepareInvocation(root, unattributed.run_id).invocation

  assert.ok(first)

  writeFileSync(
    path.join(root, 'src', 'base.ts'),
    'export const base = false\n',
  )

  const artifact = resolveRunLayout(root, unattributed.run_id).operatorMarkdown(
    'inspect.md',
  ).absolute

  mkdirSync(path.dirname(artifact), { recursive: true })
  writeFileSync(artifact, '# inspect\n')
  writeJson(path.join(root, first.output.path), {
    ...makeOutput(root, first, stage),
    data: { inspection: { findings: [], verdict: 'pass' } },
  })
  writeCanonicalDelegation(root, first)

  const failed = submitAsSupervisor(
    root,
    unattributed.run_id,
    first.output.path,
  )

  assert.equal(failed.record.outcome, 'failure')
  assert.ok(
    failed.record.evaluation.deterministic.some(
      (item) => item.id === 'scope.no_unattributed_changes' && !item.passed,
    ),
  )
  assert.equal(failed.state.status, 'failed')

  const attributed = createRun(root, {
    workflowSlug,
    requestPath: 'request.md',
  })
  const second = prepareInvocation(root, attributed.run_id).invocation

  assert.ok(second)

  writeFileSync(path.join(root, 'src', 'base.ts'), 'export const base = null\n')
  writeJson(path.join(root, second.output.path), {
    ...makeOutput(root, second, stage),
    workspace_changes: {
      attribution: 'internal',
      paths: ['src/base.ts'],
      explanation:
        'The active inspector changed this file while producing the stage output.',
    },
    data: { inspection: { findings: [], verdict: 'pass' } },
  })
  writeCanonicalDelegation(root, second)

  const passed = submitAsSupervisor(root, attributed.run_id, second.output.path)
  const cleanliness = passed.record.evaluation.deterministic.find(
    (item) => item.id === 'scope.no_unattributed_changes',
  )

  assert.equal(cleanliness?.passed, true)
})

test('prepared read-only scope reports missing launches without changing the clean workspace verdict', () => {
  const root = createFixture()
  const workflowSlug = writeInspectionWorkflow(root)
  const workflow = loadWorkflow(root, workflowSlug)
  const stage = stageBySlug(workflow, 'inspect')

  const run = createRun(root, { workflowSlug, requestPath: 'request.md' })
  const invocation = prepareInvocation(root, run.run_id).invocation
  assert.ok(invocation)
  const artifact = resolveRunLayout(root, run.run_id).operatorMarkdown(
    'inspect.md',
  ).absolute
  mkdirSync(path.dirname(artifact), { recursive: true })
  writeFileSync(artifact, '# inspect\n')
  writeJson(path.join(root, invocation.output.path), {
    ...makeOutput(root, invocation, stage),
    data: { inspection: { findings: [], verdict: 'pass' } },
  })
  writeCanonicalDelegation(root, invocation)
  const submitted = submitAsSupervisor(root, run.run_id, invocation.output.path)
  const scope = submitted.record.evaluation.deterministic.find(
    (item) => item.id === 'scope.no_unattributed_changes',
  )
  assert.equal(scope?.passed, true)
  assert.match(scope?.explanation ?? '', /Custody fallback/u)
  assert.match(scope?.explanation ?? '', /No launch custody records/u)
})
