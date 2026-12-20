import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  prepareInvocation,
  validateOutputForSubmission,
} from '../../src/lib/engine.js'
import { resolveRequirements } from '../../src/lib/requirements/resolve.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { loadWorkflow, stageBySlug } from '../../src/lib/workflow.js'
import {
  attachTargetInstructionEvidence,
  createFixture,
  makeOutput,
  writeCanonicalDelegation,
  writeJson,
} from '../helpers.js'
import { createRun, submitAsSupervisor } from '../run-helpers.js'
import { checkpoint } from './delivery-helpers.js'

const CLI = path.join(process.cwd(), 'dist', 'src', 'cli.js')

const SPOTFIX_OUTCOME = `# Spotfix outcome

Validation cycle 1 completed with npm run lint.
`

test('requirements run selects required SPOT-001 binding for SPOTFIX-VALIDATE-001', () => {
  const root = createFixture()
  const targetPath = 'runtime/inbox/spotfix-outcome.md'

  writeFileSync(path.join(root, targetPath), SPOTFIX_OUTCOME)

  const stdout = execFileSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--persona',
      'spotfixer',
      '--workflow',
      'standalone',
      '--stage',
      'spotfix',
      '--kind',
      'spotfix',
      '--registry',
      'SPOTFIX-VALIDATE-001',
      '--target',
      targetPath,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(stdout) as {
    status: string
    exit_code: number
    policy_id: string
    requirement_id: string
  }

  assert.equal(result.status, 'passed')
  assert.equal(result.exit_code, 0)
  assert.equal(result.policy_id, 'SPOT-001')
  assert.equal(result.requirement_id, 'spotfix-validate')
})

test('requirements run reads an absolute --target inside or outside the root', () => {
  const root = createFixture()
  const elsewhere = createFixture()
  const relativePath = 'runtime/inbox/spotfix-outcome.md'
  const runWithTarget = (target: string): { status: string } => {
    const stdout = execFileSync(
      process.execPath,
      [
        CLI,
        'requirements',
        'run',
        '--persona',
        'spotfixer',
        '--workflow',
        'standalone',
        '--stage',
        'spotfix',
        '--kind',
        'spotfix',
        '--registry',
        'SPOTFIX-VALIDATE-001',
        '--target',
        target,
        '--json',
      ],
      { cwd: root, encoding: 'utf8' },
    )

    return JSON.parse(stdout) as { status: string }
  }

  writeFileSync(path.join(root, relativePath), SPOTFIX_OUTCOME)
  writeFileSync(path.join(elsewhere, relativePath), SPOTFIX_OUTCOME)

  assert.equal(runWithTarget(relativePath).status, 'passed')
  assert.equal(runWithTarget(path.join(root, relativePath)).status, 'passed')
  // A run from a worktree reads the intake in the checkout that holds it.
  assert.equal(
    runWithTarget(path.join(elsewhere, relativePath)).status,
    'passed',
  )
})

test('requirements run preserves ambiguity when duplicate required bindings remain', () => {
  const root = createFixture()
  const targetPath = 'runtime/inbox/spotfix-outcome.md'
  const engPolicyPath = path.join(root, 'governance/policies/ENG-001.json')

  writeFileSync(path.join(root, targetPath), SPOTFIX_OUTCOME)

  const engPolicy = JSON.parse(readFileSync(engPolicyPath, 'utf8')) as {
    requirements: Array<{ enforcement: string }>
  }

  engPolicy.requirements[0].enforcement = 'required'
  writeFileSync(engPolicyPath, `${JSON.stringify(engPolicy, null, 2)}\n`)

  assert.equal(
    resolveRequirements(root, {
      persona: 'spotfixer',
      workflow: 'standalone',
      stage: 'spotfix',
      invocation_kind: 'spotfix',
      invocation: { output_path: targetPath, artifact_paths: [targetPath] },
    }).validation_requirements.filter(
      (item) =>
        item.registry_id === 'SPOTFIX-VALIDATE-001' &&
        item.enforcement === 'required',
    ).length,
    2,
  )

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'requirements',
          'run',
          '--persona',
          'spotfixer',
          '--workflow',
          'standalone',
          '--stage',
          'spotfix',
          '--kind',
          'spotfix',
          '--registry',
          'SPOTFIX-VALIDATE-001',
          '--target',
          targetPath,
          '--json',
        ],
        { cwd: root, encoding: 'utf8', stdio: 'pipe' },
      ),
    /resolved more than once/u,
  )
})

test('output validate mirrors the deterministic submission checks', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'planning',
    requestPath: 'request.md',
    title: 'Output validation submission mirror fixture',
  })
  const workflow = loadWorkflow(root, 'planning')
  const invocation = prepareInvocation(root, state.run_id).invocation

  assert.ok(invocation)

  const output = makeOutput(root, invocation, stageBySlug(workflow, 'plan'))
  const invocationRelative = resolveRunLayout(root, state.run_id).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  writeJson(path.join(root, invocation.output.path), output)

  // AC-015: selection is by determinism and side-effect freedom, not by
  // executor, so the deterministic harness validators of the phase run here
  // too. Each one reports a result the operator can read before submitting.
  const stdout = execFileSync(
    process.execPath,
    [
      CLI,
      'output',
      'validate',
      state.run_id,
      '--file',
      invocation.output.path,
      '--invocation',
      invocationRelative,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(stdout) as {
    passed: boolean
    submission_checks: Array<{ id: string; passed: boolean }>
    results: unknown[]
  }

  assert.equal(result.passed, true)
  assert.ok(result.submission_checks.length > 0)
  assert.ok(result.results.length > 0)

  for (const item of result.results as Array<{
    result: { status: string }
  }>) {
    assert.equal(item.result.status, 'passed', JSON.stringify(item))
  }

  const corrupted = structuredClone(output) as unknown as Record<
    string,
    unknown
  >
  const attestation = corrupted.invocation_attestation as Record<
    string,
    unknown
  >

  attestation.model = 'wrong-model'
  writeJson(path.join(root, invocation.output.path), corrupted)

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          CLI,
          'output',
          'validate',
          state.run_id,
          '--file',
          invocation.output.path,
          '--invocation',
          invocationRelative,
        ],
        { cwd: root, encoding: 'utf8' },
      ),
    (error: unknown) => {
      const failure = error as { status?: number; stdout?: string }

      assert.equal(failure.status, 1)
      assert.match(String(failure.stdout), /attestation\.model: FAIL/u)

      return true
    },
  )
})

test('output validate runs implementation claims for a remediate invocation', () => {
  const clone = checkpoint('delivery@verify-failed-once')
  const { root, runId, state, workflow } = clone
  const invocation = prepareInvocation(root, runId).invocation

  assert.ok(invocation)
  assert.equal(invocation.stage.slug, 'remediate')

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'remediate'),
    'success',
    state,
  )
  const invocationPath = resolveRunLayout(root, runId).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  attachTargetInstructionEvidence(root, output, ['AGENTS.md'])
  writeJson(path.join(root, invocation.output.path), output)

  const stdout = execFileSync(
    process.execPath,
    [
      CLI,
      'output',
      'validate',
      runId,
      '--file',
      invocation.output.path,
      '--invocation',
      invocationPath,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(stdout) as {
    passed: boolean
    submission_checks: Array<{ id: string; passed: boolean }>
  }
  const claims = result.submission_checks.find(
    (check) => check.id === 'validator.IMPLEMENTATION-CLAIMS-VALIDATE-001',
  )

  assert.equal(result.passed, true, stdout)
  assert.equal(claims?.passed, true, stdout)
})

test('output validate names a declared validator it cannot resolve and enforces it', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'planning',
    requestPath: 'request.md',
    title: 'Unresolved validator fixture',
  })
  const invocation = prepareInvocation(root, state.run_id).invocation

  assert.ok(invocation)
  assert.ok(invocation.output.field_contract)

  invocation.output.field_contract.validators.push({
    registry_id: 'FIXTURE-UNRESOLVED-VALIDATE-001',
    enforcement: 'blocks',
  })

  const invocationPath = resolveRunLayout(root, state.run_id).invocation(
    invocation.invocation_id,
    '.json',
  ).relative
  const output = makeOutput(
    root,
    invocation,
    stageBySlug(loadWorkflow(root, 'planning'), 'plan'),
  )

  writeJson(path.join(root, invocationPath), invocation)
  writeJson(path.join(root, invocation.output.path), output)

  const execution = spawnSync(
    process.execPath,
    [
      CLI,
      'output',
      'validate',
      state.run_id,
      '--file',
      invocation.output.path,
      '--invocation',
      invocationPath,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(execution.stdout) as {
    passed: boolean
    submission_checks: Array<{ id: string; passed: boolean; message: string }>
  }
  const unresolved = result.submission_checks.find(
    (check) => check.id === 'validator.FIXTURE-UNRESOLVED-VALIDATE-001',
  )

  assert.equal(execution.status, 1)
  assert.equal(result.passed, false)
  assert.equal(unresolved?.passed, false)
  assert.match(unresolved?.message ?? '', /could not be resolved/u)
})

test('requirements run resolves an invocation id and mirrors submission claims', () => {
  const { root, runId, invocation, workflow } = checkpoint(
    'delivery@implement-prepared',
  )

  assert.ok(invocation)

  const changedSource = path.join(root, 'AGENTS.md')

  writeFileSync(
    changedSource,
    `${readFileSync(changedSource, 'utf8')}\n// Fixture-only attempt delta.\n`,
  )

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'implement'),
  )
  const implementation = output.data.implementation as Record<string, unknown>

  implementation.changed_files = ['config.json']

  const invocationPath = resolveRunLayout(root, runId).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  attachTargetInstructionEvidence(root, output, ['AGENTS.md'])
  writeJson(path.join(root, invocation.output.path), output)

  const mirror = validateOutputForSubmission(root, runId, invocation, output)
  const mirroredClaims = mirror.checks.find(
    (check) => check.id === 'validator.IMPLEMENTATION-CLAIMS-VALIDATE-001',
  )

  assert.equal(mirroredClaims?.passed, false)

  const execution = spawnSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--invocation',
      invocation.invocation_id,
      '--run',
      runId,
      '--registry',
      'IMPLEMENTATION-CLAIMS-VALIDATE-001',
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(execution.stdout) as {
    status: string
    issues: Array<{ message: string }>
    comparison_base: {
      source: string
      fingerprint: string
      invocation_path: string
    }
  }

  assert.equal(execution.status, 1)
  assert.equal(result.status, 'failed')
  assert.equal(result.comparison_base.source, 'invocation.workspace_before')
  assert.equal(result.comparison_base.invocation_path, invocationPath)
  assert.equal(
    result.comparison_base.fingerprint,
    invocation.workspace_before.fingerprint,
  )
  assert.ok(
    result.issues.some((issue) =>
      mirroredClaims?.message.includes(issue.message),
    ),
    `${mirroredClaims?.message} != ${JSON.stringify(result.issues)}`,
  )
})

test('requirements run accepts a harness-relative invocation path', () => {
  const { root, invocation, workflow } = checkpoint(
    'delivery@implement-prepared',
  )

  assert.ok(invocation)

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'implement'),
  )
  const invocationPath = resolveRunLayout(root, invocation.run_id).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  writeJson(path.join(root, invocation.output.path), output)

  for (const suppliedPath of [
    invocationPath,
    path.join(root, invocationPath),
  ]) {
    const stdout = execFileSync(
      process.execPath,
      [
        CLI,
        'requirements',
        'run',
        '--invocation',
        suppliedPath,
        '--registry',
        'IMPLEMENTATION-CLAIMS-VALIDATE-001',
        '--json',
      ],
      { cwd: root, encoding: 'utf8' },
    )
    const result = JSON.parse(stdout) as {
      status: string
      comparison_base: { invocation_path: string }
    }

    assert.equal(result.status, 'passed')
    assert.equal(result.comparison_base.invocation_path, invocationPath)
  }
})

test('requirements run rejects an absolute invocation path outside the harness root', () => {
  const { root } = checkpoint('delivery@implement-prepared')
  const outsidePath = path.join(path.dirname(root), 'outside-invocation.json')
  const execution = spawnSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--invocation',
      outsidePath,
      '--registry',
      'IMPLEMENTATION-CLAIMS-VALIDATE-001',
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )

  assert.equal(execution.status, 1)
  assert.match(execution.stderr, /INVALID_ARGUMENT/u)
  assert.match(execution.stderr, /inside the harness root/u)
})

test('requirements run rejects a relative invocation path escape before reading', () => {
  const { root } = checkpoint('delivery@implement-prepared')
  const execution = spawnSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--invocation',
      '../outside.json',
      '--registry',
      'IMPLEMENTATION-CLAIMS-VALIDATE-001',
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )

  assert.equal(execution.status, 1)
  assert.match(execution.stderr, /INVALID_ARGUMENT/u)
  assert.match(execution.stderr, /Invocation path must remain inside/u)
  assert.doesNotMatch(execution.stderr, /ENOENT|UNEXPECTED_ERROR/u)
})

test('requirements run rejects an inside-root symlink that resolves outside', () => {
  const { root } = checkpoint('delivery@implement-prepared')
  const linkPath = 'runtime/outside-invocation-link.json'
  const outsidePath = path.join(
    path.dirname(root),
    `${path.basename(root)}-outside-invocation.json`,
  )

  writeFileSync(outsidePath, '{not valid invocation json', 'utf8')
  symlinkSync(outsidePath, path.join(root, linkPath))

  try {
    const execution = spawnSync(
      process.execPath,
      [
        CLI,
        'requirements',
        'run',
        '--invocation',
        linkPath,
        '--registry',
        'IMPLEMENTATION-CLAIMS-VALIDATE-001',
        '--json',
      ],
      { cwd: root, encoding: 'utf8' },
    )

    assert.equal(execution.status, 1)
    assert.match(execution.stderr, /INVALID_ARGUMENT/u)
    assert.match(execution.stderr, /Invocation path must remain inside/u)
    assert.doesNotMatch(execution.stderr, /JSON|UNEXPECTED_ERROR/u)
  } finally {
    rmSync(outsidePath, { force: true })
  }
})

test('requirements run rejects an invocation id without --run', () => {
  const { root, invocation } = checkpoint('delivery@implement-prepared')

  assert.ok(invocation)

  const execution = spawnSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--invocation',
      invocation.invocation_id,
      '--registry',
      'IMPLEMENTATION-CLAIMS-VALIDATE-001',
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )

  assert.equal(execution.status, 1)
  assert.match(execution.stderr, /INVALID_ARGUMENT/u)
  assert.match(execution.stderr, /requires --run <run-id>/u)
})

test('requirements run with --run names its cumulative comparison base', () => {
  const { root, runId, invocation, workflow } = checkpoint(
    'delivery@implement-prepared',
  )

  assert.ok(invocation)

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'implement'),
  )

  writeJson(path.join(root, invocation.output.path), output)

  const stdout = execFileSync(
    process.execPath,
    [
      CLI,
      'requirements',
      'run',
      '--persona',
      'coder',
      '--workflow',
      'delivery',
      '--stage',
      'implement',
      '--kind',
      'workflow',
      '--registry',
      'IMPLEMENTATION-CLAIMS-VALIDATE-001',
      '--target',
      invocation.output.path,
      '--run',
      runId,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )
  const result = JSON.parse(stdout) as {
    comparison_base: { source: string; run_id: string }
  }

  assert.deepEqual(result.comparison_base, {
    source: 'workspace.cumulative_diff',
    workspace_root: root,
    run_id: runId,
  })
})

test('blocked implement output is structurally submittable with empty acceptance results', () => {
  const { root, runId, invocation, workflow } = checkpoint(
    'delivery@implement-prepared',
  )

  assert.ok(invocation)

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'implement'),
    'blocked',
  )

  output.data = {
    blocked: {
      missing_precondition: 'The fixture dependency is unavailable.',
      supplying_command: 'fixture dependency start',
      evidence: ['fixture dependency status: stopped'],
    },
    acceptance_results: [],
  }
  attachTargetInstructionEvidence(root, output, ['AGENTS.md'])

  const mirror = validateOutputForSubmission(root, runId, invocation, output)
  const claims = mirror.checks.find(
    (check) => check.id === 'validator.IMPLEMENTATION-CLAIMS-VALIDATE-001',
  )

  assert.equal(mirror.passed, true, JSON.stringify(mirror.checks))
  assert.equal(claims?.passed, true, JSON.stringify(mirror.checks))

  output.data.implementation = {
    changed_files: [],
    tests_added: [],
    notes: [],
  }
  output.data.acceptance_results = [
    { id: 'AC-01', result: 'pass', evidence: ['unsupported claim'] },
  ]

  const rejected = validateOutputForSubmission(root, runId, invocation, output)
  const rejectedClaims = rejected.checks.find(
    (check) => check.id === 'validator.IMPLEMENTATION-CLAIMS-VALIDATE-001',
  )

  assert.equal(rejected.passed, false)
  assert.equal(rejectedClaims?.passed, false)
  assert.match(rejectedClaims?.message ?? '', /MUST be an empty array/u)
  assert.match(rejectedClaims?.message ?? '', /MUST NOT be present/u)
})

// The harness renders the operator brief during submission, so the mirror must
// not report its absence as a defect.
test('output validate exempts the unrendered operator brief but not other missing artifacts', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    title: 'Output validation operator brief fixture',
    involvement: 'standard',
    operatorArtifacts: true,
  })
  const workflow = loadWorkflow(root, 'delivery')
  const invocation = prepareInvocation(root, state.run_id).invocation

  assert.ok(invocation)

  const brief = invocation.output.operator_brief

  assert.ok(brief)

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, invocation.stage.slug),
  )

  assert.ok(
    output.artifacts.some((artifact) => artifact.path === brief.rendered_path),
  )
  rmSync(path.join(root, brief.rendered_path))

  const beforeRender = validateOutputForSubmission(
    root,
    state.run_id,
    invocation,
    output,
  )

  assert.equal(
    beforeRender.passed,
    true,
    JSON.stringify(beforeRender.checks, null, 2),
  )

  const withMissingArtifact = {
    ...output,
    artifacts: [
      ...output.artifacts,
      {
        path: 'runtime/inbox/never-written.md',
        description: 'Fixture artifact that was never written',
      },
    ],
  }
  const missing = validateOutputForSubmission(
    root,
    state.run_id,
    invocation,
    withMissingArtifact,
  )

  assert.equal(missing.passed, false)
  assert.ok(
    missing.checks.some(
      (check) =>
        !check.passed &&
        check.message ===
          'artifact does not exist: runtime/inbox/never-written.md',
    ),
  )
  assert.ok(
    missing.checks.every(
      (check) => check.passed || !check.message.includes(brief.rendered_path),
    ),
  )
})

test('full and revision outputs validate the same effective document', () => {
  const {
    root,
    runId,
    state: failedState,
    workflow,
  } = checkpoint('delivery@implement-failed-once')
  const prior = failedState.stage_history[0]
  const prepared = prepareInvocation(root, runId)
  const invocation = prepared.invocation

  assert.ok(invocation)
  assert.ok(invocation.requirements)

  const output = makeOutput(
    root,
    invocation,
    stageBySlug(workflow, 'implement'),
  )
  const implementation = output.data.implementation as Record<string, unknown>

  implementation.remediation = [
    {
      cause: 'The first output reported failure.',
      action: 'The retry supplies complete evidence.',
      evidence: ['request.md'],
    },
  ]
  output.artifacts = [
    {
      path: 'request.md',
      description: 'Artifact target fixture.',
    },
  ]
  attachTargetInstructionEvidence(root, output, ['AGENTS.md'])

  invocation.requirements.validation_requirements.push({
    policy_id: 'STE-001',
    requirement_id: 'revision-artifact-parity',
    registry_id: 'SIMPLIFIED-ENGLISH-VALIDATE-001',
    registry_version: '1',
    kind: 'validator',
    phase: 'pre_submit',
    executor: 'agent',
    target: 'artifact:0',
    arguments: {},
    enforcement: 'required',
    failure_route: 'retry',
    evidence_class: 'validation-result',
    success_condition: 'The artifact passes simplified English validation.',
  })

  const invocationPath = resolveRunLayout(root, runId).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  writeJson(path.join(root, invocationPath), invocation)

  const fullPath = 'runtime/inbox/full-output.json'

  writeJson(path.join(root, fullPath), output)

  const revision = {
    revises: prior.invocation_id,
    patch: output,
  }
  const revisionPath = 'runtime/inbox/revision-output.json'

  writeJson(path.join(root, revisionPath), revision)

  const validate = (submittedPath: string) => {
    const stdout = execFileSync(
      process.execPath,
      [
        CLI,
        'output',
        'validate',
        runId,
        '--file',
        submittedPath,
        '--invocation',
        invocationPath,
        '--json',
      ],
      { cwd: root, encoding: 'utf8' },
    )

    return JSON.parse(stdout) as {
      passed: boolean
      submission_checks: Array<{
        id: string
        passed: boolean
        message: string
      }>
      results: Array<{
        requirement: { registry_id: string }
        result: { status: string; target_path: string }
      }>
    }
  }

  const full = validate(fullPath)
  const revised = validate(revisionPath)

  assert.equal(full.passed, true)
  assert.equal(revised.passed, true)
  assert.deepEqual(revised.submission_checks, full.submission_checks)
  assert.equal(full.results.length, 1)
  assert.equal(revised.results.length, 1)
  assert.equal(full.results[0]?.result.target_path, 'request.md')
  assert.equal(revised.results[0]?.result.target_path, 'request.md')

  writeJson(path.join(root, invocation.output.path), revision)
  writeCanonicalDelegation(root, invocation)

  const submitted = submitAsSupervisor(root, runId, invocation.output.path)

  assert.equal(submitted.record.outcome, 'success')
})

/** stderr of a `pan output validate` invocation expected to refuse. */
function refusal(root: string, args: string[]): string {
  const result = spawnSync(
    process.execPath,
    [CLI, 'output', 'validate', ...args],
    { cwd: root, encoding: 'utf8' },
  )

  assert.notEqual(result.status, 0, result.stdout)

  return `${result.stderr}${result.stdout}`
}

// AC-003. Reporting one missing argument at a time cost a round trip per
// argument; the operator supplies the first, reruns, and learns about the
// second only then.
test('output validate names every missing required argument at once', () => {
  const root = createFixture()
  const message = refusal(root, [])

  for (const name of ['run-id', '--file', '--invocation']) {
    assert.ok(message.includes(name), `${name}: ${message}`)
  }

  // One refusal, not three: the names arrive together.
  assert.match(message, /are required/u)
})

// AC-004. `--run <id>` in place of the positional slot is the natural spelling
// beside `--file` and `--invocation`, and a flag landing in the positional
// slot used to be read as a run id and reported as an unknown run.
test('output validate accepts --run and names the argument a flag displaced', () => {
  const root = createFixture()
  const state = createRun(root, {
    workflowSlug: 'planning',
    requestPath: 'request.md',
    title: 'Output validate argument fixture',
  })
  const invocation = prepareInvocation(root, state.run_id).invocation

  assert.ok(invocation)

  const workflow = loadWorkflow(root, 'planning')
  const output = makeOutput(root, invocation, stageBySlug(workflow, 'plan'))
  const invocationRelative = resolveRunLayout(root, state.run_id).invocation(
    invocation.invocation_id,
    '.json',
  ).relative

  writeJson(path.join(root, invocation.output.path), output)

  const stdout = execFileSync(
    process.execPath,
    [
      CLI,
      'output',
      'validate',
      '--run',
      state.run_id,
      '--file',
      invocation.output.path,
      '--invocation',
      invocationRelative,
      '--json',
    ],
    { cwd: root, encoding: 'utf8' },
  )

  assert.equal((JSON.parse(stdout) as { passed: boolean }).passed, true)

  // A flag in the positional slot is a missing run id, not an unknown run.
  const message = refusal(root, [
    '--file',
    invocation.output.path,
    '--invocation',
    invocationRelative,
  ])

  assert.match(message, /run-id/u)
  assert.doesNotMatch(message, /Unknown run/u)
})
