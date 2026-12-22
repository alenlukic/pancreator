import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  runRequirement,
  isPassingResult,
} from '../../src/lib/requirements/run.js'
import { resolveRequirements } from '../../src/lib/requirements/resolve.js'
import { workflowStageFieldContractErrors } from '../../src/lib/validation/stage-field-contract.js'
import { validateRepository } from '../../src/lib/validation.js'
import { requirementShapeKey } from '../../src/cli.js'
import { resolveSubmitValidators } from '../../src/lib/engine.js'
import { createFixture } from '../fixture-template.js'
import type { Invocation } from '../../src/lib/types.js'

test('artifact validators resolve only when workflow artifacts are requested', () => {
  const root = createFixture()
  const base = {
    persona: 'coder',
    workflow: 'delivery',
    stage: 'implement',
    invocation: {
      output_path: 'runtime/logs/workflows/x/outputs/y.json',
      artifact_paths: ['runtime/logs/workflows/x/operator/y.html'],
    },
  }

  const requested = resolveRequirements(root, {
    ...base,
    operator_artifacts: 'requested',
  })
  const suppressed = resolveRequirements(root, {
    ...base,
    operator_artifacts: 'suppressed',
  })
  const artifactValidators = new Set(['OPERATOR-ARTIFACT-VALIDATE-001'])

  assert.equal(
    requested.validation_requirements.filter((requirement) =>
      artifactValidators.has(requirement.registry_id),
    ).length,
    1,
  )
  assert.equal(
    requested.validation_requirements.some(
      (requirement) =>
        requirement.registry_id === 'SIMPLIFIED-ENGLISH-VALIDATE-001',
    ),
    false,
    'implement no longer carries STE-001',
  )
  assert.equal(
    suppressed.validation_requirements.some((requirement) =>
      artifactValidators.has(requirement.registry_id),
    ),
    false,
  )
  assert.ok(
    suppressed.validation_requirements.some(
      (requirement) => requirement.registry_id === 'STAGE-OUTPUT-VALIDATE-002',
    ),
  )
})

test('marshaling validation is confined to standard implementation', () => {
  const root = createFixture()

  for (const [workflow, persona, expected] of [
    ['standard', 'coder', true],
    ['delivery', 'coder', false],
    ['delivery-chunk', 'coder', false],
    ['one-shot', 'spotfixer', false],
  ] as const) {
    const requirements = resolveRequirements(root, {
      workflow,
      persona,
      stage: 'implement',
    })
    assert.equal(
      requirements.validation_requirements.some(
        (requirement) => requirement.registry_id === 'MARSHAL-VALIDATE-001',
      ),
      expected,
      workflow,
    )
  }
})

test('repository validation detects a stage validator missing only when artifacts are suppressed', () => {
  const root = createFixture()
  const file = path.join(root, 'governance/policies/DEV-001.json')
  const policy = JSON.parse(readFileSync(file, 'utf8')) as {
    requirements: Array<{
      registry_id: string
      applicability?: Record<string, string>
    }>
  }
  const claims = policy.requirements.find(
    (requirement) =>
      requirement.registry_id === 'IMPLEMENTATION-CLAIMS-VALIDATE-001',
  )

  assert.ok(claims)
  claims.applicability = {
    ...claims.applicability,
    operator_artifacts: 'requested',
  }
  writeFileSync(file, `${JSON.stringify(policy, null, 2)}\n`)

  const diagnostic =
    'delivery/implement/coder (suppressed artifacts): ' +
    'Stage implement does not resolve IMPLEMENTATION-CLAIMS-VALIDATE-001.'
  const errors = workflowStageFieldContractErrors(root)

  assert.ok(errors.includes(diagnostic))
  assert.ok(errors.every((error) => error.includes('(suppressed artifacts')))
  assert.ok(validateRepository(root).errors.includes(diagnostic))
})

test('field contracts reject validators that submission cannot execute on the stage output', () => {
  const id = 'IMPLEMENTATION-CLAIMS-VALIDATE-001'
  const mutations = [
    { phase: 'before_operation' },
    { executor: 'agent' },
    { target: 'repository' },
  ]

  for (const mutation of mutations) {
    const root = createFixture()
    const file = path.join(root, 'governance/policies/DEV-001.json')
    const policy = JSON.parse(readFileSync(file, 'utf8')) as {
      requirements: Array<{ registry_id: string }>
    }
    const claims = policy.requirements.find(
      (requirement) => requirement.registry_id === id,
    )

    assert.ok(claims)
    Object.assign(claims, mutation)
    writeFileSync(file, JSON.stringify(policy))

    const errors = workflowStageFieldContractErrors(root)
    assert.ok(
      errors.some((error) =>
        error.includes(
          `Stage implement does not resolve ${id} as a harness submission validator for its stage output.`,
        ),
      ),
      JSON.stringify(mutation),
    )
  }
})

test('repository validation checks field contracts under run-wide contracts', () => {
  const root = createFixture()
  const file = path.join(root, 'governance/registries/policy_lookup_table.json')
  const lookup = JSON.parse(readFileSync(file, 'utf8')) as {
    rows: Array<{
      workflow: string
      policies: string[]
      long_horizon?: boolean
    }>
  }
  const row = lookup.rows.find(
    (item) => item.workflow === 'delivery' && item.policies.includes('DEV-001'),
  )

  assert.ok(row)
  row.long_horizon = false
  writeFileSync(file, JSON.stringify(lookup))

  const diagnostic =
    'delivery/implement/coder (requested artifacts; contracts: long_horizon): ' +
    'Stage implement does not resolve IMPLEMENTATION-CLAIMS-VALIDATE-001.'
  assert.ok(validateRepository(root).errors.includes(diagnostic))
})

test('every prototype stage resolves the blocking output validator', () => {
  const root = createFixture()
  const stages: Array<[string, string]> = [
    ['planner', 'approach'],
    ['coder', 'build'],
    ['reviewer', 'evaluate'],
  ]

  // AC-011: the resolved manifest, not only the schema file, must carry
  // PROTOTYPE-OUTPUT-VALIDATE-001.
  for (const [persona, stage] of stages) {
    const manifest = resolveRequirements(root, {
      persona,
      workflow: 'prototype',
      stage,
      invocation: {
        output_path: `runtime/logs/workflows/x/outputs/${stage}.json`,
      },
    })
    const requirement = manifest.validation_requirements.find(
      (item) => item.registry_id === 'PROTOTYPE-OUTPUT-VALIDATE-001',
    )

    assert.ok(requirement, `${stage} resolves PROTOTYPE-OUTPUT-VALIDATE-001`)
    assert.notEqual(requirement.enforcement, 'advisory')
  }
})

test('PR validators bind the standalone writer output', () => {
  const root = createFixture()
  const standalone = resolveRequirements(root, {
    persona: 'release-steward',
    workflow: 'standalone',
    stage: 'write-pr',
    invocation_kind: 'standalone',
    invocation: {
      output_path: 'runtime/pr-descriptions/branch.md',
      artifact_paths: ['runtime/pr-descriptions/branch.md'],
    },
  })
  const standaloneRequirement = standalone.validation_requirements.find(
    (item) => item.registry_id === 'PR-DESCRIPTION-VALIDATE-001',
  )

  assert.equal(
    standaloneRequirement?.resolved_target,
    'runtime/pr-descriptions/branch.md',
  )
})

test('the style mode carries one code style check per language policy', () => {
  const root = createFixture()
  const style = resolveRequirements(root, {
    persona: 'librarian',
    workflow: 'standalone',
    stage: 'style',
    invocation_kind: 'standalone',
    contracts: [],
    operator_artifacts: 'suppressed',
  }).validation_requirements.filter(
    (item) => item.registry_id === 'CODE-STYLE-VALIDATE-001',
  )

  // Each language policy declares the check on one shared handler. The two
  // declarations differ only in the policy that governs the scanned file, so
  // they MUST NOT collapse: a collapse names one handbook for both languages.
  assert.deepEqual(style.map((item) => item.policy_id).sort(), [
    'PYSTYLE-001',
    'TSTYLE-001',
  ])
  assert.equal(new Set(style.map(requirementShapeKey)).size, 2)
  assert.deepEqual(
    new Set(
      style.map((item) =>
        requirementShapeKey({ ...item, policy_id: 'TSTYLE-001' }),
      ),
    ).size,
    1,
    'the two declarations differ in nothing but the governing policy',
  )

  const implement = resolveRequirements(root, {
    persona: 'coder',
    workflow: 'delivery',
    stage: 'implement',
    invocation_kind: 'workflow',
  })

  assert.equal(
    [
      ...implement.validation_requirements,
      ...implement.automation_requirements,
    ].some((item) => item.registry_id === 'CODE-STYLE-VALIDATE-001'),
    false,
    'the code style check MUST NOT reach a workflow stage',
  )
})

test('runRequirement fails closed on missing target', () => {
  const root = createFixture()
  const manifest = resolveRequirements(root, {
    persona: 'coder',
    workflow: 'delivery',
    stage: 'implement',
    invocation: { output_path: 'missing/output.json' },
  })
  const requirement = manifest.validation_requirements.find(
    (item) => item.registry_id === 'STAGE-OUTPUT-VALIDATE-002',
  )

  assert.ok(requirement)

  const result = runRequirement({
    root,
    requirement,
    targetPath: 'missing/output.json',
    executor: 'agent',
    persist: false,
  })

  assert.equal(result.status, 'failed')
  assert.equal(isPassingResult(result), false)

  mkdirSync(path.dirname(path.join(root, 'missing/output.json')), {
    recursive: true,
  })
  writeFileSync(
    path.join(root, 'missing/output.json'),
    JSON.stringify({ schema_version: 1, result: 'success', criteria: [] }),
  )

  const present = runRequirement({
    root,
    requirement,
    targetPath: 'missing/output.json',
    executor: 'agent',
    persist: false,
  })

  assert.ok(present.target_checksum)
  assert.equal(present.executor, 'agent')
})

test('runRequirement validates a repository target without reading it as a file', () => {
  const root = createFixture()
  const manifest = resolveRequirements(root, {
    persona: 'coder',
    workflow: 'delivery',
    stage: 'implement',
    invocation_kind: 'workflow',
  })
  const requirement = manifest.validation_requirements.find(
    (item) => item.registry_id === 'QUESTION-TOOL-VALIDATE-001',
  )

  assert.ok(requirement)

  const result = runRequirement({
    root,
    requirement,
    targetPath: '.',
    executor: 'agent',
    persist: false,
  })

  assert.equal(result.status, 'passed')
  assert.equal(result.target_checksum, undefined)
})

// int-con HR-005: an unresolvable `artifact:<name>` selector fell back to the
// stage output JSON, so a validator written for the pull-request copy passed
// by judging a file it was never pointed at.
test('an unresolvable named artifact target is reported, not replaced', () => {
  const root = createFixture()
  const requirement = resolveRequirements(root, {
    persona: 'release-steward',
    workflow: 'standalone',
    stage: 'write-pr',
    invocation_kind: 'standalone',
    invocation: {
      output_path: 'runtime/pr-descriptions/branch.md',
    },
  }).validation_requirements.find(
    (item) => item.registry_id === 'PR-DESCRIPTION-VALIDATE-001',
  )

  assert.ok(requirement)

  const invocationFor = (
    artifactTargets?: Record<string, string>,
  ): Invocation =>
    ({
      stage: { slug: 'ship' },
      output: {
        path: 'runtime/logs/workflows/x/outputs/ship.json',
        ...(artifactTargets ? { artifact_targets: artifactTargets } : {}),
      },
      requirements: {
        validation_requirements: [
          {
            ...requirement,
            target: 'artifact:example',
            executor: 'harness',
            resolved_target: undefined,
          },
        ],
      },
    }) as unknown as Invocation

  // An unresolved selector must not fall back to the stage output.
  const unowed = resolveSubmitValidators(root, invocationFor(), {})

  assert.equal(unowed.length, 1)
  assert.equal(unowed[0]?.unresolved_target, 'artifact:example')
  assert.equal(unowed[0]?.named_artifacts_declared, false)
  assert.notEqual(
    unowed[0]?.target_path,
    'runtime/logs/workflows/x/outputs/ship.json',
  )

  // A ship that declares named artifacts and omits this one is a defect.
  const owed = resolveSubmitValidators(
    root,
    invocationFor({ ship_brief: 'runtime/logs/workflows/x/operator/s.html' }),
    {},
  )

  assert.equal(owed[0]?.unresolved_target, 'artifact:example')
  assert.equal(owed[0]?.named_artifacts_declared, true)
})
