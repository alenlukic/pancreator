import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sharedFixture } from '../fixture-template.js'
import {
  loadWorkflow,
  stageBySlug,
  validateWorkflow,
} from '../../src/lib/workflow.js'

test('delivery workflow starts at implement and stages are addressable', () => {
  const root = sharedFixture()
  const workflow = loadWorkflow(root, 'delivery')

  assert.equal(workflow.start_stage, 'implement')
  assert.equal(stageBySlug(workflow, 'ship').gate, 'operator')

  assert.deepEqual(
    workflow.stages.map((stage) => stage.slug),
    ['implement', 'verify', 'remediate', 'ship'],
  )
  assert.ok(workflow.stages.every((stage) => typeof stage.persona === 'string'))

  // Planning lives in its own workflow, so no delivery stage reads a plan
  // stage output; the ratified child specification arrives as the request.
  for (const stage of workflow.stages) {
    assert.ok(
      !(stage.context.required_stage_outputs ?? []).some(
        (selector) => selector.stage === 'plan',
      ),
      `${stage.slug} MUST NOT require a plan stage output`,
    )
  }

  // Every delivery stage reads the ratified child specification, so the
  // request stays a required reference rather than a conditional one.
  for (const stage of workflow.stages) {
    assert.equal(
      stage.context.request,
      'required',
      `${stage.slug} MUST receive the run request as a required reference`,
    )
  }
})

test('workflow evidence workers reject reserved CLI roles', () => {
  const root = createFixture()
  const verify = stageBySlug(loadWorkflow(root, 'delivery'), 'verify')

  assert.deepEqual(
    verify.evidence_workers?.map((worker) => worker.role),
    ['review', 'qa'],
  )

  const stagePath = path.join(
    root,
    'library/workflows/delivery/stages/verify.json',
  )
  const stage = JSON.parse(readFileSync(stagePath, 'utf8')) as {
    evidence_workers: Array<{ role: string }>
  }

  for (const role of ['worker', 'supervisor']) {
    stage.evidence_workers[0].role = role
    writeFileSync(stagePath, `${JSON.stringify(stage)}\n`)

    assert.throws(
      () => loadWorkflow(root, 'delivery'),
      new RegExp(`role '${role}' is reserved`, 'u'),
    )
  }
})

test('every delivery implement stage declares actionable blocked data', () => {
  const root = sharedFixture()
  const expected = {
    blocked: 'object',
    'blocked.missing_precondition': 'string',
    'blocked.supplying_command': 'string',
    'blocked.evidence': 'array',
  }

  for (const slug of ['delivery', 'delivery-chunk', 'delivery-candidate']) {
    assert.deepEqual(
      stageBySlug(loadWorkflow(root, slug), 'implement').blocked_required_data,
      expected,
      `${slug}/implement blocked contract changed`,
    )
  }
})

test('the planning plan stage is worker-owned while intake stages stay supervisor-owned', () => {
  const root = sharedFixture()
  const planningPlan = stageBySlug(loadWorkflow(root, 'planning'), 'plan')

  assert.equal(planningPlan.persona, 'planner')
  // Moving planning into its own workflow must not relax the ratification
  // gate or widen the worker's workspace beyond runtime records.
  assert.equal(planningPlan.gate, 'operator')
  assert.equal(planningPlan.workspace_policy, 'runtime_only')

  for (const slug of ['design', 'prototype']) {
    assert.equal(
      stageBySlug(loadWorkflow(root, slug), 'intake').persona,
      'orchestrator',
    )
  }
})

test('a best-of-N candidate never stops for the operator', () => {
  const root = sharedFixture()
  const workflow = loadWorkflow(root, 'delivery-candidate')

  assert.deepEqual(
    workflow.stages.map((stage) => stage.slug),
    ['plan', 'implement', 'verify', 'remediate'],
  )
  assert.ok(workflow.stages.every((stage) => stage.gate !== 'operator'))
  // A candidate ends at verification: shipping is the consolidation run's job.
  assert.equal(stageBySlug(workflow, 'verify').transitions.success, 'succeeded')
})

test('shared delivery prompts locate the plan from the card rather than the request alone', () => {
  const root = sharedFixture()

  // delivery and delivery-chunk deliver the ratified child specification as
  // the request; a best-of-N candidate delivers a plan stage output and only
  // a conditional request. One prompt set serves them all, so the prompts are
  // shared and the plan-output selector differs per workflow.
  const consumers: Array<[string, boolean]> = [
    ['delivery', false],
    ['delivery-chunk', false],
    ['delivery-candidate', true],
  ]

  for (const [slug, readsPlanOutput] of consumers) {
    const stages = loadWorkflow(root, slug).stages.filter(
      (stage) => stage.slug !== 'plan' && stage.slug !== 'ship',
    )

    assert.ok(stages.length > 0)

    for (const stage of stages) {
      assert.ok(
        (stage.prompt_path ?? '').startsWith(
          'library/workflows/delivery/prompts/',
        ),
        `${slug}/${stage.slug} MUST share the delivery prompt`,
      )
      assert.equal(
        (stage.context.required_stage_outputs ?? []).some(
          (selector) => selector.stage === 'plan',
        ),
        readsPlanOutput,
        `${slug}/${stage.slug} plan-output contract changed`,
      )
    }
  }

  // Ship never follows plan directly, and delivery and metacritic share it.
  for (const slug of ['delivery', 'metacritic']) {
    assert.equal(
      stageBySlug(loadWorkflow(root, slug), 'ship').prompt_path,
      'library/workflows/delivery/prompts/ship.md',
    )
  }
})

test('consolidation routes verify failure back to consolidate and keeps the ship gate', () => {
  const root = sharedFixture()
  const workflow = loadWorkflow(root, 'metacritic')

  assert.equal(workflow.start_stage, 'consolidate')

  const consolidate = stageBySlug(workflow, 'consolidate')
  const verify = stageBySlug(workflow, 'verify')
  const ship = stageBySlug(workflow, 'ship')

  assert.equal(consolidate.persona, 'metacritic')
  assert.equal(consolidate.workspace_policy, 'source_allowed')
  assert.equal(consolidate.transitions.success, 'verify')
  assert.equal(verify.transitions.failure, 'consolidate')
  assert.equal(verify.gate, 'stage_verdict')
  assert.equal(ship.gate, 'operator')
  assert.equal(ship.gate_relaxable, false)
  assert.deepEqual(consolidate.context.conditional_stage_outputs, [
    { stage: 'verify', selection: 'latest' },
  ])

  for (const key of [
    'consolidation.candidates',
    'consolidation.strategy',
    'implementation.changed_files',
    'acceptance_criteria',
    'acceptance_results',
  ]) {
    assert.ok(
      consolidate.required_data?.[key],
      `consolidate MUST require ${key}`,
    )
  }
})

test('verification owns the final checks and ship only coordinates release', () => {
  const root = sharedFixture()

  for (const slug of [
    'delivery',
    'delivery-chunk',
    'delivery-candidate',
    'metacritic',
  ]) {
    const workflow = loadWorkflow(root, slug)
    const verify = stageBySlug(workflow, 'verify')

    assert.deepEqual(
      verify.criteria
        .filter((item) => item.type === 'shell')
        .map((item) => [item.id, item.command]),
      [
        ['verify.configuration', 'pan repository-check configuration'],
        ['verify.final_fast', 'pan repository-check fast'],
        ['verify.fast_wall_ceiling', 'pan tests wall'],
      ],
      slug,
    )

    if (slug === 'delivery' || slug === 'metacritic') {
      const ship = stageBySlug(workflow, 'ship')

      assert.equal(ship.persona, 'release-steward')
      assert.equal(ship.entry_gate, undefined)
      assert.deepEqual(ship.criteria, [])
      assert.equal(ship.context.gate_evidence, false)
      assert.equal(ship.context.suite_profile, false)
    }

    for (const stage of workflow.stages) {
      assert.equal(stage.entry_gate, undefined)
      assert.deepEqual(
        stage.criteria.filter(
          (item) => item.command === 'pan repository-check full',
        ),
        [],
        `${slug}/${stage.slug} must not gate on the full profile`,
      )
    }
  }
})

test('an entry gate must name a shell criterion of its stage and another stage', () => {
  const root = createFixture()
  const workflow = loadWorkflow(root, 'delivery')
  const ship = stageBySlug(workflow, 'ship')
  const original = {
    criterion: 'ship.full_suite',
    failure: 'remediate',
    max_loops: 2,
  }

  // Generic entry gates still validate retained and custom workflow snapshots.
  ship.criteria.push({
    id: original.criterion,
    type: 'shell',
    hard: true,
    statement: 'Run the custom workflow release profile.',
    command: 'pan repository-check full',
  })
  ship.entry_gate = { ...original, criterion: 'ship.release_packet' }

  assert.throws(
    () => validateWorkflow(root, workflow, 'fixture'),
    /entry_gate on 'ship' MUST name a shell criterion/u,
  )

  ship.entry_gate = { ...original, failure: 'ship' }

  assert.throws(
    () => validateWorkflow(root, workflow, 'fixture'),
    /entry_gate on 'ship' MUST route failure to another stage/u,
  )

  ship.entry_gate = { ...original, failure: 'nowhere' }

  assert.throws(
    () => validateWorkflow(root, workflow, 'fixture'),
    /entry_gate on 'ship' MUST route failure to another stage/u,
  )

  ship.entry_gate = original

  assert.doesNotThrow(() => validateWorkflow(root, workflow, 'fixture'))

  // The loader rejects a malformed declaration before validation.
  const stagePath = path.join(
    root,
    'library/workflows/delivery/stages/ship.json',
  )
  const stage = JSON.parse(readFileSync(stagePath, 'utf8')) as Record<
    string,
    unknown
  >

  stage.entry_gate = { criterion: 'ship.full_suite', failure: 'remediate' }
  writeFileSync(stagePath, `${JSON.stringify(stage)}\n`)

  assert.throws(
    () => loadWorkflow(root, 'delivery'),
    /entry_gate\.max_loops MUST be a non-negative integer/u,
  )

  stage.entry_gate = { criterion: '', failure: 'remediate', max_loops: 2 }
  writeFileSync(stagePath, `${JSON.stringify(stage)}\n`)

  assert.throws(
    () => loadWorkflow(root, 'delivery'),
    /entry_gate\.criterion MUST be a non-empty string/u,
  )
})

test('loader fails when an indexed stage file is missing', () => {
  const root = createFixture()
  rmSync(
    path.join(root, 'library', 'workflows', 'delivery', 'stages', 'ship.json'),
  )

  assert.throws(
    () => loadWorkflow(root, 'delivery'),
    /missing stage file stages\/ship\.json/,
  )

  const stagePath = path.join(
    root,
    'library',
    'workflows',
    'design',
    'stages',
    'intake.json',
  )
  const stage = JSON.parse(readFileSync(stagePath, 'utf8')) as Record<
    string,
    unknown
  >

  delete stage.context
  writeFileSync(stagePath, `${JSON.stringify(stage)}\n`)

  assert.throws(() => loadWorkflow(root, 'design'), /context MUST be defined/)

  const workflow = loadWorkflow(root, 'prototype')

  workflow.stages[0].transitions.success = 'missing'

  assert.throws(
    () => validateWorkflow(root, workflow, 'fixture'),
    /unknown 'missing'/,
  )
})
