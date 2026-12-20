import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { readAgentRegistry } from '../../src/lib/hypervisor.js'
import { withOperationMutex } from '../../src/lib/io.js'
import { operationMutexPath } from '../../src/lib/state.js'
import { stageBySlug } from '../../src/lib/workflow.js'
import {
  checkpoint,
  submitStageOutput,
} from '../integration/delivery-helpers.js'

const REPO_ROOT = process.cwd()
const PREPARE_SOURCE = path.join('src', 'lib', 'engine', 'prepare.ts')
const SUBMIT_SOURCE = path.join('src', 'lib', 'engine', 'submit.ts')

/**
 * The source of one exported top-level function, from its declaration to the
 * closing brace at column zero.
 */
function functionSource(file: string, name: string): string {
  const source = readFileSync(path.join(REPO_ROOT, file), 'utf8')
  const start = source.indexOf(`export function ${name}(`)

  assert.ok(start >= 0, `${file} declares no ${name}`)

  const end = source.indexOf('\n}\n', start)

  assert.ok(
    end > start,
    `${name} has no closing brace at column zero in ${file}`,
  )

  return source.slice(start, end)
}

/** Every index at which `body` calls `name`. */
function callSites(body: string, name: string): number[] {
  const sites: number[] = []

  for (
    let index = body.indexOf(`${name}(`);
    index >= 0;
    index = body.indexOf(`${name}(`, index + 1)
  ) {
    sites.push(index)
  }

  return sites
}

/**
 * Assert that `name` calls `call` exactly once, after the run mutex callback
 * has closed.
 *
 * This contract has no runtime observable. Both orderings leave the same
 * durable state, release the mutex through the same `finally`, and surface a
 * failing registry write the same way, so only the source itself records
 * whether the write waits on the lock. The `\n  })` anchor is the callback
 * closing at the function's own indentation, which Prettier fixes.
 */
function assertBookkeepingLeavesTheMutex(
  file: string,
  name: string,
  call: string,
): void {
  const body = functionSource(file, name)
  const mutexStart = body.indexOf(
    'withOperationMutex(operationMutexPath(root, runId)',
  )

  assert.ok(mutexStart >= 0, `${name} no longer takes the run mutex`)

  const mutexEnd = body.indexOf('\n  })', mutexStart)

  assert.ok(
    mutexEnd > mutexStart,
    `${name}: the run mutex callback does not close at the function's own ` +
      `indentation, so this proof can no longer locate it`,
  )

  const sites = callSites(body, call)

  assert.equal(
    sites.length,
    1,
    `${name} calls ${call} ${sites.length} times; the bookkeeping must ` +
      `happen exactly once`,
  )
  assert.ok(
    (sites[0] ?? -1) > mutexEnd,
    `${name} calls ${call} inside the run mutex callback. The registry ` +
      `write must happen after the lock is released, so the command returns ` +
      `as soon as the run state is durable. Move the call below the ` +
      `withOperationMutex(...) result, as the deferred holder does.`,
  )
}

test('prepare and submit write the agent registry after the run mutex closes', () => {
  assertBookkeepingLeavesTheMutex(
    PREPARE_SOURCE,
    'prepareInvocation',
    'registerPreparedInvocation',
  )
  assertBookkeepingLeavesTheMutex(
    SUBMIT_SOURCE,
    'submitOutput',
    'completeInvocationAgent',
  )
})

test('deferring the registry write still records every prepared and completed invocation', () => {
  // Deferral must not become omission: the hypervisor reconciles agent health
  // from these records, so a bookkeeping write that moved out of the mutex
  // and then got dropped would leave every agent invisible to recovery.
  const { root, runId, state, workflow } = checkpoint(
    'delivery@implement-prepared',
  )

  const invocationId = state.current_invocation?.id

  assert.ok(invocationId)

  // The real improvement is the record-count pins below. Reading the
  // registry from inside the run mutex does not prove the write left the
  // critical section: the mutex release runs in a `finally`, so a nested
  // acquire succeeds whether or not the bookkeeping write ever moved out.
  const recordsFor = (id: string) =>
    withOperationMutex(operationMutexPath(root, runId), () =>
      readAgentRegistry(root).agents.filter(
        (agent) => agent.invocation_id === id,
      ),
    )
  const preparedRecords = recordsFor(invocationId)
  const prepared = preparedRecords[0]

  assert.equal(
    preparedRecords.length,
    1,
    'prepare registered no agent for the invocation it made, or registered it twice',
  )
  assert.ok(prepared)
  assert.equal(prepared.run_id, runId)
  assert.notEqual(prepared.health, 'completed')

  const submitted = submitStageOutput(
    root,
    runId,
    stageBySlug(workflow, 'implement'),
    'success',
  )

  assert.equal(
    submitted.record.outcome,
    'success',
    JSON.stringify(submitted.record.evaluation),
  )

  const completedRecords = recordsFor(invocationId)
  const completed = completedRecords[0]

  assert.equal(
    completedRecords.length,
    1,
    'submit dropped the agent record prepare had written, or appended a second',
  )
  assert.ok(completed)
  assert.equal(completed.health, 'completed')
})
