import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { createFixture } from '../helpers.js'
import { createRun } from '../run-helpers.js'
import { getRunState } from '../../src/lib/engine.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'

test('materialized state recovers from a newer write-ahead event', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })

  const recovered = structuredClone(state)

  recovered.revision += 1
  recovered.status = 'paused'
  recovered.pause_reason = 'simulated interrupted state write'
  appendFileSync(
    resolveRunLayout(root, state.run_id).events.absolute,
    `${JSON.stringify({
      schema_version: 1,
      event_id: 'simulated',
      type: 'simulated_write_ahead',
      timestamp: new Date().toISOString(),
      run_id: state.run_id,
      revision: recovered.revision,
      state_after: recovered,
    })}\n`,
  )

  const loaded = getRunState(root, state.run_id)

  assert.equal(loaded.status, 'paused')
  assert.equal(loaded.revision, recovered.revision)
})
