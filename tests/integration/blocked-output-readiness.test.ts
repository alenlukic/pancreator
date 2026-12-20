import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createTestTempDirectory } from '../temp.js'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { statePath } from '../../src/lib/state.js'
import type { Invocation } from '../../src/lib/types/invocation.js'
import type { StageDefinition } from '../../src/lib/types/workflow.js'
import {
  resolveRequiredDataForResult,
  validateStageOutput,
} from '../../src/lib/validation/stage-output.js'
import { validateImplementationClaims } from '../../src/lib/validators/stage/claims.js'
import {
  blockedPartialWorkCustody,
  snapshotBlockedOutput,
} from '../../src/lib/watch/blocked-snapshot.js'
import {
  isTerminalObservation,
  missingRequiredOutputFields,
  observeInvocation,
} from '../../src/lib/watch/observe.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = createTestTempDirectory('pan-hr005-')
  tempDirs.push(dir)
  return dir
}

function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function makeImplementStage(): StageDefinition {
  return {
    slug: 'implement',
    title: 'Implement',
    persona: 'coder',
    workspace_policy: 'source_allowed',
    gate: 'auto',
    required_data: {
      implementation: 'object',
      'implementation.summary': 'string',
      'implementation.changed_files': 'array',
      'implementation.tests_run': 'array',
      acceptance_results: 'array',
    },
    blocked_required_data: {
      blocked: 'object',
      'blocked.missing_precondition': 'string',
      'blocked.supplying_command': 'string',
      'blocked.evidence': 'array',
    },
    criteria: [{ id: 'AC-1', text: 'Implement feature', required: true }],
  } as unknown as StageDefinition
}

function makeInvocation(
  stage: StageDefinition,
  outputRelPath: string,
): Invocation {
  return {
    $operator: 'test',
    schema_version: '1.0',
    invocation_id: '003-implement-1',
    run_id: 'run-hr005',
    attempt: 1,
    created_at: '2026-12-15T00:00:00.000Z',
    workspace_root: '.',
    installation_mode: 'source',
    harness_root: '.',
    workflow: {
      slug: 'standard',
      snapshot_path: 'runtime/runs/run-hr005/workflow.json',
      snapshot_sha256: 'abc',
    },
    stage: {
      slug: stage.slug,
      title: stage.title,
      persona: stage.persona,
      model: 'test-model',
      model_config: 'default',
      workspace_policy: stage.workspace_policy,
      gate: stage.gate,
    },
    prompt: 'Implement the plan.',
    inputs: {
      references: [],
    },
    policies: [],
    context_contract_version: 1,
    capabilities: { shell: true, delegation: false },
    requirements: {
      automation_requirements: [],
      validation_requirements: [],
      guidance_references: [],
    },
    rubric: [{ id: 'AC-1', text: 'Implement feature', required: true }],
    output: {
      path: outputRelPath,
      template: 'library/templates/stage-output.example.json',
      schema: 'library/schemas/stage-output.schema.json',
      required_data: stage.required_data ?? {},
      blocked_required_data: stage.blocked_required_data,
    },
    boundaries: [],
    workspace_before: {
      fingerprint: 'fp-before',
      entries: [],
      captured_at: '2026-12-15T00:00:00.000Z',
    },
  } as unknown as Invocation
}

function makeValidBlockedOutput(
  partialPaths: string[] = [],
): Record<string, unknown> {
  return {
    schema_version: 1,
    run_id: 'run-hr005',
    invocation_id: '003-implement-1',
    stage: 'implement',
    attempt: 1,
    result: 'blocked',
    summary: 'Blocked on missing native wheel in offline environment.',
    artifacts: [],
    workspace_changes: {
      paths: partialPaths,
      notes: partialPaths.length
        ? 'Partial edits written before encountering missing build precondition.'
        : 'No workspace edits written.',
    },
    criteria: [
      {
        id: 'AC-1',
        result: 'skipped',
        evidence: ['Blocked on missing native wheel in offline environment.'],
        explanation: 'Blocked on missing native wheel in offline environment.',
      },
    ],
    acceptance_results: [],
    risks: ['Blocked until dependency wheel is provisioned.'],
    unknowns: [],
    data: {
      acceptance_results: [],
      blocked: {
        missing_precondition:
          'Offline environment lacks compiled wheel for native dep.',
        supplying_command:
          'pip install --no-index --find-links wheels/ native-dep',
        evidence: [
          'pip exited 1: No matching distribution found for native-dep',
        ],
      },
    },
  }
}

function makeValidSuccessOutput(): Record<string, unknown> {
  return {
    schema_version: 1,
    run_id: 'run-hr005',
    invocation_id: '003-implement-1',
    stage: 'implement',
    attempt: 1,
    result: 'success',
    summary: 'Implemented feature cleanly.',
    artifacts: [],
    workspace_changes: {
      paths: ['src/feature.ts'],
      notes: 'Added feature module.',
    },
    acceptance_results: [
      { id: 'AC-1', status: 'met', evidence: 'unit test passes' },
    ],
    risks: [],
    unknowns: [],
    data: {
      acceptance_results: [
        { id: 'AC-1', status: 'met', evidence: 'unit test passes' },
      ],
      implementation: {
        summary: 'Implemented feature module.',
        changed_files: ['src/feature.ts'],
        tests_run: ['node --test tests/feature.test.js'],
      },
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()

    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('HR-005: outcome-aware blocked output readiness and custody', () => {
  it('resolves blocked_required_data for blocked outputs and required_data for success/failure', () => {
    const stage = makeImplementStage()

    const blocked = resolveRequiredDataForResult(
      'blocked',
      stage.required_data,
      stage.blocked_required_data,
    )
    assert.equal(blocked.blockedContract, true)
    const blockedKeys = Object.keys(blocked.required)

    for (const key of [
      'blocked',
      'blocked.missing_precondition',
      'blocked.supplying_command',
      'blocked.evidence',
    ]) {
      assert.ok(blockedKeys.includes(key), `expected blocked key ${key}`)
    }
    assert.equal(blocked.required.implementation, undefined)

    const success = resolveRequiredDataForResult(
      'success',
      stage.required_data,
      stage.blocked_required_data,
    )
    assert.equal(success.blockedContract, false)
    assert.equal(success.required.implementation, 'object')

    const failure = resolveRequiredDataForResult(
      'failure',
      stage.required_data,
      stage.blocked_required_data,
    )
    assert.equal(failure.blockedContract, false)
    assert.equal(failure.required.implementation, 'object')
  })

  it('accepts valid blocked implement output with and without partial work across watch, stage-output, and claims', () => {
    const root = makeTempRoot()
    const stage = makeImplementStage()
    const outputRel = 'runtime/runs/run-hr005/outputs/003-implement-1.json'
    const invocation = makeInvocation(stage, outputRel)

    for (const partialPaths of [
      [],
      ['src/partial.py', 'tests/test_partial.py'],
    ]) {
      const output = makeValidBlockedOutput(partialPaths)
      const outputAbs = path.join(root, outputRel)
      writeJsonFile(outputAbs, output)

      const missing = missingRequiredOutputFields(
        output,
        invocation.output.required_data,
        invocation.output.blocked_required_data,
      )
      assert.deepEqual(missing, [])

      const observation = observeInvocation(root, invocation)
      assert.equal(observation.output_present, true)
      assert.equal(observation.output_parses, true)
      assert.deepEqual(observation.output_missing_required_fields, [])
      assert.equal(isTerminalObservation(observation), true)

      const validation = validateStageOutput(root, stage, invocation, output)
      assert.deepEqual(validation.errors, [])
      assert.deepEqual(validation.issues, [])

      const claims = validateImplementationClaims({
        root,
        targetPath: outputRel,
        invocation,
        stageSlug: 'implement',
      } as unknown as Parameters<typeof validateImplementationClaims>[0])
      assert.equal(claims.status, 'passed')
      assert.deepEqual(claims.issues, [])
    }
  })

  it('supports legacy invocations without explicit blocked_required_data on invocation.output', () => {
    const stage = makeImplementStage()
    const output = makeValidBlockedOutput(['src/partial.ts'])

    const missing = missingRequiredOutputFields(
      output,
      stage.required_data ?? {},
      undefined,
    )
    assert.deepEqual(missing, [])
  })

  it('preserves partial-work custody on blocked snapshots without requiring data.implementation', () => {
    const root = makeTempRoot()
    const layout = resolveRunLayout(root, 'run-hr005')
    const outputRel = layout.output('003-implement-1').relative
    const output = makeValidBlockedOutput(['src/partial.py'])

    writeJsonFile(path.join(root, 'config.json'), {
      schema_version: 1,
      active_config: 'default',
      model_configs: { default: {} },
    })
    writeJsonFile(statePath(root, 'run-hr005'), {
      schema_version: 2,
      run_id: 'run-hr005',
      workflow_slug: 'standard',
      title: 'HR-005 snapshot test',
      status: 'running',
      revision: 0,
      current_stage: 'implement',
      pending_action: { type: 'none' },
      stage_history: [],
      attempts: {},
    })
    writeJsonFile(path.join(root, outputRel), output)

    const custody = blockedPartialWorkCustody(output, [
      'tests/extra_partial.py',
    ])
    assert.equal(custody.source, 'workspace_changes')
    assert.deepEqual(custody.paths, ['src/partial.py'])

    const fallbackCustody = blockedPartialWorkCustody(
      makeValidBlockedOutput([]),
      ['tests/extra_partial.py'],
    )
    assert.equal(fallbackCustody.source, 'workspace_diff')
    assert.deepEqual(fallbackCustody.paths, ['tests/extra_partial.py'])

    const snapshot = snapshotBlockedOutput(root, 'run-hr005', '003-implement-1')
    assert.ok(snapshot !== null)
    assert.ok(snapshot.includes('blocked'))
    const eventsRaw = fs.readFileSync(layout.events.absolute, 'utf8')
    const event = JSON.parse(eventsRaw.trim()) as {
      type: string
      partial_work_paths?: string[]
    }
    assert.equal(event.type, 'blocked_output_snapshotted')
    assert.deepEqual(event.partial_work_paths, ['src/partial.py'])
  })

  it('refuses malformed blocked outputs and incomplete success outputs while keeping valid success outputs green', () => {
    const stage = makeImplementStage()

    const blockedWithImpl = {
      ...makeValidBlockedOutput(),
      data: {
        ...(makeValidBlockedOutput().data as Record<string, unknown>),
        implementation: { summary: 'oops', changed_files: [], tests_run: [] },
      },
    }
    assert.ok(
      missingRequiredOutputFields(
        blockedWithImpl,
        stage.required_data ?? {},
        stage.blocked_required_data,
      ).includes('data.implementation (forbidden when blocked)'),
    )

    const malformedBlocked = {
      ...makeValidBlockedOutput(),
      data: {
        acceptance_results: [{ id: 'AC-1', status: 'met', evidence: 'nope' }],
        blocked: {
          missing_precondition: 'Missing wheel',
          supplying_command: '',
          evidence: [],
        },
      },
    }
    const malformedMissing = missingRequiredOutputFields(
      malformedBlocked,
      stage.required_data ?? {},
      stage.blocked_required_data,
    )
    assert.ok(malformedMissing.includes('data.blocked.supplying_command'))
    assert.ok(malformedMissing.includes('data.blocked.evidence'))
    assert.ok(
      malformedMissing.some((entry) => entry.includes('acceptance_results')),
    )

    const incompleteSuccess = {
      ...makeValidSuccessOutput(),
      data: {},
    }
    const incompleteMissing = missingRequiredOutputFields(
      incompleteSuccess,
      stage.required_data ?? {},
      stage.blocked_required_data,
    )

    for (const key of [
      'data.implementation',
      'data.implementation.summary',
      'data.implementation.changed_files',
      'data.implementation.tests_run',
    ]) {
      assert.ok(incompleteMissing.includes(key), `expected missing key ${key}`)
    }

    assert.deepEqual(
      missingRequiredOutputFields(
        makeValidSuccessOutput(),
        stage.required_data ?? {},
        stage.blocked_required_data,
      ),
      [],
    )
  })
})
