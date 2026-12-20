import { integrationPlanData } from '../../src/lib/acceptance-proof.js'
import { sha256 } from '../../src/lib/io.js'
import { operation } from './verification-execution-helpers.js'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { decideRun, getRunStatus } from '../../src/lib/engine.js'
import {
  assessBoundaries,
  boundaryError,
  currentIntegrationEvidence,
} from '../../src/lib/integration-evidence.js'
import { verificationEvidencePacketPath } from '../../src/lib/verification-evidence.js'
import { checkpoint, submitCurrentStage } from './delivery-helpers.js'

const live = {
  mode: 'live',
  behavior: 'Password authentication',
  requires: 'password',
  prerequisites: 'Disposable instance',
  procedure: 'Run the approved isolated client',
}
const launch = {
  ...live,
  behavior: 'API and UI respond on primary settings',
  requires: 'primary_configuration',
}
const handoff = {
  ...live,
  behavior: 'Stub receives launcher arguments',
  mode: 'emulated',
  requires: undefined,
  limit: 'Real startup remains unverified.',
}
const deferred = {
  ...live,
  mode: 'deferred',
  approval: 'Operator decision A',
  limit: 'Password use is unverified.',
}
function plan(...boundaries: Record<string, unknown>[]) {
  return {
    acceptance_criteria: boundaries.map((boundary, i) => ({
      id: 'AC-0' + (i + 1),
      proof: boundary.mode === 'emulated' ? 'test' : 'live',
      verification: { boundary },
    })),
  }
}
const pass = { id: 'AC-01', result: 'pass', evidence: ['fixture receipt'] }
test('integration criteria separate emulation, live prerequisites and authorized deferral', () => {
  assert.equal(boundaryError(undefined, 'test'), null)
  assert.ok(boundaryError(live, 'test'))
  assert.ok(boundaryError({ ...live, procedure: '' }, 'live'))
  assert.ok(boundaryError({ ...deferred, approval: '' }, 'live'))
  assert.ok(boundaryError({ ...handoff, limit: '' }, 'test'))
  assert.equal(boundaryError(deferred, 'live'), null)
  assert.equal(
    assessBoundaries(plan(handoff), [
      { ...pass, evidence: [], observed: { mode: 'emulated' } },
    ]).errors.length,
    1,
  )
  const mixed = assessBoundaries(plan(handoff, launch, live), [
    { ...pass, observed: { mode: 'emulated' } },
    {
      ...pass,
      id: 'AC-02',
      observed: { mode: 'live', configuration: 'override' },
    },
    {
      ...pass,
      id: 'AC-03',
      observed: { mode: 'live', connected: true, used_password: false },
      evidence: ['SELECT 1'],
    },
  ])
  assert.deepEqual(
    mixed.evidence.map((row) => row.verified),
    [true, false, false],
  )
  assert.equal(mixed.errors.length, 2)
  const second = mixed.evidence[1]
  const third = mixed.evidence[2]
  assert.ok(second)
  assert.ok(third)
  assert.match(second.detail, /overridden/u)
  assert.match(third.detail, /Connection succeeded.*Password use/u)
  const clean = assessBoundaries(plan(live, launch), [
    {
      ...pass,
      observed: { mode: 'live', connected: true, used_password: true },
    },
    {
      ...pass,
      id: 'AC-02',
      observed: { mode: 'live', configuration: 'primary' },
    },
  ])
  assert.deepEqual(clean.errors, [])
  assert.ok(clean.evidence.every((row) => row.verified))

  for (const observed of [
    { mode: 'emulated' },
    { mode: 'live', connected: true },
    undefined,
  ]) {
    assert.equal(
      assessBoundaries(plan(live), [{ ...pass, observed }]).errors.length,
      1,
    )
  }
  assert.equal(
    assessBoundaries(plan(deferred), [
      {
        ...pass,
        observed: { mode: 'live', connected: true, used_password: true },
      },
    ]).errors.length,
    1,
  )
  assert.equal(
    assessBoundaries(plan(deferred), [
      { ...pass, result: 'evidence_unavailable' },
    ]).errors.length,
    0,
  )
})

for (const { boundary, result, observed, expected, refuses } of [
  {
    boundary: handoff,
    result: 'pass',
    observed: { mode: 'emulated' },
    expected: /Real startup remains unverified/u,
  },
  {
    boundary: live,
    result: 'evidence_unavailable',
    observed: { mode: 'live', connected: true, used_password: false },
    expected: /Connection succeeded. Password use was not proved/u,
  },
  {
    boundary: launch,
    result: 'evidence_unavailable',
    observed: { mode: 'live', configuration: 'override' },
    expected: /overridden configuration/u,
  },
  {
    boundary: deferred,
    result: 'evidence_unavailable',
    observed: undefined,
    expected: /Password use is unverified/u,
  },
  {
    boundary: live,
    result: 'pass',
    observed: { mode: 'live', connected: true, used_password: true },
    expected: /verified live/u,
  },
  {
    boundary: live,
    result: 'pass',
    observed: { mode: 'live', connected: true, used_password: false },
    refuses: true,
    expected: /Password use was not proved/u,
  },
]) {
  test(`standard run: ${boundary.behavior} / ${boundary.mode} / ${result} / ${refuses ? 'refused' : 'accepted'}`, () => {
    const { root, runId } = checkpoint('standard@created')
    const planned = submitCurrentStage(root, runId, 'success', [], (output) => {
      const criteria = output.data.acceptance_criteria as {
        proof: string
        verification: Record<string, unknown>
      }[]
      const criterion = criteria[0]
      assert.ok(criterion)
      criterion.verification.boundary = boundary

      if (boundary.mode === 'live') {
        const operations = [
          operation('probe', 'console.log(' + JSON.stringify(observed) + ')'),
        ]
        criterion.proof = 'live'
        const cases = output.data.test_plan as Record<string, unknown>[]
        const firstCase = cases[0]
        assert.ok(firstCase)
        firstCase.criterion = 'AC-01'
        firstCase.execution = { operations }
      }
    })
    assert.equal(
      planned.record.outcome,
      'success',
      JSON.stringify(planned.record.evaluation),
    )
    decideRun(root, runId, 'approve', 'Approved synthetic plan')
    const implemented = submitCurrentStage(root, runId)
    assert.equal(
      implemented.record.outcome,
      'success',
      JSON.stringify(implemented.record.evaluation),
    )
    const verified = submitCurrentStage(
      root,
      runId,
      'success',
      [],
      (output) => {
        const verify = output.data.verify as Record<string, unknown>
        verify.acceptance_results = [
          {
            ...pass,
            result,
            observed,
            ...(result === 'evidence_unavailable'
              ? { gap_reason: 'Fixture limit', gap_owner: 'operator' }
              : {}),
          },
        ]
      },
    )

    if (refuses) {
      assert.equal(verified.record.outcome, 'failure')
      assert.match(JSON.stringify(verified.record.evaluation), expected)
      assert.notEqual(verified.state.current_stage, 'ship')
      return
    }
    assert.equal(
      verified.record.outcome,
      'success',
      JSON.stringify(verified.record.evaluation),
    )
    const packet = JSON.parse(
      readFileSync(
        verificationEvidencePacketPath(root, runId).absolute,
        'utf8',
      ),
    )
    const evidence = packet.verifications.at(-1).integration_evidence
    assert.equal(evidence[0].mode, boundary.mode)
    assert.ok(
      packet.checks.some(
        (item: { id: string; passed: boolean }) =>
          item.id === 'verify.final_fast' && item.passed,
      ),
    )
    const shipped = submitCurrentStage(root, runId, 'success', [], (output) => {
      const release = output.data.release as Record<string, unknown>
      release.integration_evidence = [{ verified: true, mode: 'live' }]
    })
    assert.equal(
      shipped.record.outcome,
      'success',
      JSON.stringify(shipped.record.evaluation),
    )
    assert.match(shipped.invocation.prompt, expected)
    const release = JSON.parse(
      readFileSync(path.join(root, shipped.invocation.output.path), 'utf8'),
    ).data.release
    assert.deepEqual(release.integration_evidence, evidence)

    if (boundary.mode !== 'live' || result !== 'pass') {
      assert.match(release.summary, expected)
      assert.match(shipped.record.summary, expected)
    }
    assert.match(String(getRunStatus(root, runId)), expected)
    const lastImplemented = implemented.state.stage_history.at(-1)
    assert.ok(lastImplemented)
    assert.deepEqual(
      currentIntegrationEvidence([
        ...shipped.state.stage_history,
        lastImplemented,
      ]),
      [],
    )
  })
}

test('routed verification uses only in-scope criteria from the approved parent snapshot', () => {
  const { root } = checkpoint('standard@created')
  const data = plan(live, launch)
  const content = JSON.stringify({ data })
  const state = {
    approved_plan: {
      output_path: 'runtime/parent.json',
      sha256: sha256(content),
    },
    request: { stored_path: 'runtime/child.md' },
  }
  writeFileSync(
    path.join(root, state.request.stored_path),
    '## Acceptance criteria\n1. AC-02 [proof: live] Launch',
  )
  const parent = path.join(root, state.approved_plan.output_path)
  writeFileSync(parent, content)
  assert.deepEqual(integrationPlanData(root, state), {
    acceptance_criteria: data.acceptance_criteria.slice(1),
  })
  writeFileSync(parent, content + ' ')
  assert.equal(integrationPlanData(root, state), null)
})
