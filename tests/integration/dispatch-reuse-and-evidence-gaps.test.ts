import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createTestTempDirectory } from '../temp.js'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import {
  inspectEvidenceReportStatus,
  classifyDispatchDirective,
  evaluateStageDispatchDecision,
  reusableVerifiedChecks,
} from '../../src/lib/engine/dispatch-reuse.js'
import {
  detectMissingWorkerPolicyRelays,
  evaluateEvidenceGapAction,
  supervisorEvidenceActions,
  reportFlagsUndeliveredPy001,
  touchesPythonFiles,
} from '../../src/lib/evidence-gap-resolution.js'
import { recordClauseReceipt } from '../../src/lib/policy-clause.js'
import { workerReceiptScope } from '../../src/lib/policy-worker-scope.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { statePath } from '../../src/lib/state.js'
import type { Invocation } from '../../src/lib/types/invocation.js'
import type { RunState } from '../../src/lib/types/run-state.js'
import { validateVerifyOutput } from '../../src/lib/validators/stage/verify.js'

const REPO_ROOT = process.cwd()
const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = createTestTempDirectory('pan-hr003-hr004-')
  tempDirs.push(dir)
  const schemaRel = 'library/schemas/stage-output-requirements.json'
  const dest = path.join(dir, schemaRel)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(path.join(REPO_ROOT, schemaRel), dest)
  return dir
}

function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function makeVerifyInvocation(
  root: string,
  options: {
    workspaceFingerprint: string
    changedEntries?: string[]
    gateEvidenceRef?: {
      path: string
      profile: string
      fingerprint: string
      current: boolean
    }
    reviewReportPath?: string
  },
): Invocation {
  const reviewReport =
    options.reviewReportPath ??
    'runtime/runs/run-hr004/artifacts/004-verify-1.review.md'

  return {
    $operator: 'test',
    schema_version: '1.0',
    invocation_id: '004-verify-1',
    run_id: 'run-hr004',
    attempt: 1,
    created_at: '2026-12-15T00:00:00.000Z',
    workspace_root: '.',
    installation_mode: 'source',
    harness_root: root,
    workflow: {
      slug: 'standard',
      snapshot_path: 'runtime/runs/run-hr004/workflow.json',
      snapshot_sha256: 'abc',
    },
    stage: {
      slug: 'verify',
      title: 'Verify',
      persona: 'verifier',
      model: 'test-model',
      model_config: 'default',
      workspace_policy: 'read_only',
      gate: 'auto',
    },
    prompt: 'Consolidate verification.',
    inputs: {
      references: options.gateEvidenceRef
        ? [
            {
              label: `Gate evidence (${options.gateEvidenceRef.profile})`,
              path: options.gateEvidenceRef.path,
              gate_evidence: {
                profile: options.gateEvidenceRef.profile,
                fingerprint: options.gateEvidenceRef.fingerprint,
                current: options.gateEvidenceRef.current,
              },
            },
          ]
        : [],
    },
    evidence_workers: [
      {
        persona: 'reviewer',
        role: 'review',
        model: 'test-model',
        agent_target: 'pan-reviewer',
        invocation_path:
          'runtime/runs/run-hr004/invocations/004-verify-1.review.md',
        invocation_json_path:
          'runtime/runs/run-hr004/invocations/004-verify-1.review.json',
        evidence_path: reviewReport,
        delegation_path:
          'runtime/runs/run-hr004/delegations/004-verify-1.review.md',
      },
    ],
    policies: [],
    context_contract_version: 1,
    capabilities: { shell: false, delegation: false },
    requirements: {
      automation_requirements: [],
      validation_requirements: [],
      guidance_references: [],
    },
    rubric: ['AC-1'],
    output: {
      path: 'runtime/runs/run-hr004/outputs/004-verify-1.json',
      template: 'library/templates/stage-output.example.json',
      schema: 'library/schemas/stage-output.schema.json',
      required_data: { verify: 'object' },
    },
    boundaries: [],
    workspace_before: {
      fingerprint: options.workspaceFingerprint,
      entries: options.changedEntries ?? [' M src/app/service.py'],
      captured_at: '2026-12-15T00:00:00.000Z',
    },
  } as unknown as Invocation
}

function makePassingVerifyOutput(options: {
  citationFingerprint: string
  evidencePath: string
}): Record<string, unknown> {
  return {
    schema_version: 1,
    run_id: 'run-hr004',
    invocation_id: '004-verify-1',
    stage: 'verify',
    attempt: 1,
    result: 'success',
    summary: 'All acceptance criteria verified.',
    artifacts: [],
    workspace_changes: {
      paths: [],
      notes: 'Read-only verify stage.',
    },
    acceptance_results: [
      { id: 'AC-1', status: 'met', evidence: 'pytest passed' },
    ],
    risks: [],
    unknowns: [],
    data: {
      verify: {
        verdict: 'pass',
        summary: 'Review and checks pass.',
        findings: [],
        acceptance_results: [
          {
            id: 'AC-1',
            result: 'pass',
            evidence: 'pytest passed',
          },
        ],
        gate_evidence_citations: [
          {
            profile: 'test',
            fingerprint: options.citationFingerprint,
            evidence_path: options.evidencePath,
            outcome: 'pass',
            summary: 'pytest passed at current workspace fingerprint',
          },
        ],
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

describe('HR-003: dispatch-time artifact reuse, live-handle protection, and bounded join repair', () => {
  it('replays 98->97 wire-format mismatch with reconcile-in-place: 0 replacement producers, 1 bounded join repair', () => {
    const directive = classifyDispatchDirective(
      'Reconcile in place: keep existing reports and align wire format mismatch at join.',
    )
    assert.equal(directive, 'reconcile_in_place')

    const decision = evaluateStageDispatchDecision({
      stage: 'implement',
      scheduled_roles: ['implement', 'test-author'],
      plan_digest_changed: false,
      material_contract_change: false,
      directive,
      current_workspace_fingerprint: 'fp-join-97',
      artifacts: [
        {
          role: 'implement',
          report_path: 'runtime/runs/r1/artifacts/003-implement-1.implement.md',
          status: 'pass',
          plan_digest_matches: true,
          in_flight: false,
        },
        {
          role: 'test-author',
          report_path:
            'runtime/runs/r1/artifacts/003-implement-1.test-author.md',
          status: 'pass',
          plan_digest_matches: true,
          in_flight: false,
        },
      ],
      prior_verified_checks: [
        {
          profile: 'test',
          fingerprint: 'fp-join-97',
          evidence_path: 'runtime/runs/r1/gates/test.json',
          status: 'pass',
        },
        {
          profile: 'lint',
          fingerprint: 'fp-older',
          evidence_path: 'runtime/runs/r1/gates/lint.json',
          status: 'pass',
        },
      ],
    })

    assert.equal(decision.action, 'reconcile_in_place_join_only')
    assert.equal(decision.approval_required, false)
    assert.deepEqual(decision.roles_to_dispatch, [])
    assert.deepEqual(
      decision.reused_roles.map((r) => r.role),
      ['implement', 'test-author'],
    )
    assert.deepEqual(
      decision.reused_checks.map((c) => c.profile),
      ['test'],
    )
  })

  it('routes material behavior/schema/plan contract changes back to plan with approval_required', () => {
    const directive = classifyDispatchDirective(
      'This requires a schema change and new API contract; return to plan for approval.',
    )
    assert.equal(directive, 'material_contract_change')

    const decision = evaluateStageDispatchDecision({
      stage: 'implement',
      scheduled_roles: ['implement', 'test-author'],
      plan_digest_changed: false,
      material_contract_change: true,
      directive,
      current_workspace_fingerprint: 'fp-1',
      artifacts: [
        {
          role: 'implement',
          report_path: 'artifacts/implement.md',
          status: 'pass',
          plan_digest_matches: true,
          in_flight: false,
        },
      ],
    })

    assert.equal(decision.action, 'route_to_plan')
    assert.equal(decision.approval_required, true)
    assert.deepEqual(decision.roles_to_dispatch, [])
  })

  it('protects healthy in-flight producers from duplicate launches both in dispatch evaluation and recordDelegatedWorker', () => {
    const decision = evaluateStageDispatchDecision({
      stage: 'implement',
      scheduled_roles: ['implement', 'test-author'],
      plan_digest_changed: false,
      material_contract_change: false,
      current_workspace_fingerprint: 'fp-1',
      artifacts: [
        {
          role: 'implement',
          report_path: 'artifacts/implement.md',
          status: 'incomplete',
          plan_digest_matches: true,
          in_flight: true,
          agent_id: 'agent-live-1',
        },
        {
          role: 'test-author',
          report_path: 'artifacts/test-author.md',
          status: 'pass',
          plan_digest_matches: true,
          in_flight: false,
        },
      ],
    })

    assert.equal(decision.action, 'wait_for_in_flight')
    assert.deepEqual(
      decision.in_flight_roles.map((r) => r.role),
      ['implement'],
    )
    assert.equal(decision.in_flight_roles[0].agent_id, 'agent-live-1')
    assert.deepEqual(decision.roles_to_dispatch, [])

    const root = makeTempRoot()
    const runId = 'run-inflight'
    const layout = resolveRunLayout(root, runId)
    writeJsonFile(path.join(root, 'config.json'), {
      schema_version: 1,
      active_config: 'default',
      model_configs: { default: {} },
    })
    writeJsonFile(layout.invocation('003-implement-1', '.json').absolute, {
      schema_version: 1,
      invocation_id: '003-implement-1',
      run_id: runId,
      $operator: { headline: 'Implement stage' },
      workflow: { slug: 'standard' },
      stage: {
        slug: 'implement',
        title: 'Implement',
        persona: 'coder',
        model: 'test-model',
        workspace_policy: 'source_allowed',
      },
      inputs: { references: [] },
      policies: [],
      boundaries: [],
      rubric: [],
      requirements: {
        automation_requirements: [],
        validation_requirements: [],
        guidance_references: [],
      },
      workspace_root: '.',
      harness_root: root,
      installation_mode: 'source',
      workspace_before: {
        fingerprint: 'fp-1',
        entries: [],
        captured_at: '2026-12-15T00:00:00.000Z',
      },
      output: {
        path: layout.output('003-implement-1').relative,
        required_data: {},
      },
      evidence_workers: [
        {
          role: 'test-author',
          persona: 'test-author',
          model: 'test-model',
          agent_target: 'pan-test-author',
          evidence_path: 'runtime/runs/run-inflight/artifacts/test-author.md',
          policies: [],
        },
      ],
    })
    const state = {
      schema_version: 2,
      run_id: runId,
      workflow_slug: 'standard',
      title: 'In-flight test run',
      status: 'running',
      revision: 0,
      current_stage: 'implement',
      pending_action: { type: 'none' },
      workspace_root: '.',
      created_at: '2026-12-15T00:00:00.000Z',
      updated_at: '2026-12-15T00:00:00.000Z',
      stage_history: [],
      attempts: {},
      delegated_workers: [],
      current_invocation: {
        id: '003-implement-1',
        json_path: layout.invocation('003-implement-1', '.json').relative,
        markdown_path: layout.invocation('003-implement-1', '.md').relative,
        output_path: layout.output('003-implement-1').relative,
      },
    } as unknown as RunState

    writeJsonFile(statePath(root, runId), state)
    writeJsonFile(path.join(root, 'runtime/logs/agents/index.json'), {
      schema_version: 1,
      updated_at: '2026-12-15T00:00:00.000Z',
      agents: [
        {
          agent_id: 'agent-live-1',
          run_id: runId,
          invocation_id: '003-implement-1',
          worker_role: 'test-author',
          status: 'running',
          registered_at: '2026-12-15T00:00:00.000Z',
          last_event_at: '2026-12-15T00:00:00.000Z',
          event_count: 1,
          stop: null,
        },
      ],
      aliases: {},
      pending_launches: [],
    })

    recordDelegatedWorker(root, runId, {
      handle: 'agent-live-1',
      invocationId: '003-implement-1',
      role: 'test-author',
    })

    assert.throws(
      () =>
        recordDelegatedWorker(root, runId, {
          handle: 'agent-duplicate-2',
          invocationId: '003-implement-1',
          role: 'test-author',
        }),
      /in-flight worker/i,
    )
  })

  it('dispatches only invalidated roles on partial invalidation and reuses matching-fingerprint passing checks', () => {
    const decision = evaluateStageDispatchDecision({
      stage: 'implement',
      scheduled_roles: ['implement', 'test-author'],
      plan_digest_changed: false,
      material_contract_change: false,
      current_workspace_fingerprint: 'fp-2',
      artifacts: [
        {
          role: 'implement',
          report_path: 'artifacts/implement.md',
          status: 'pass',
          plan_digest_matches: true,
          in_flight: false,
        },
        {
          role: 'test-author',
          report_path: 'artifacts/test-author.md',
          status: 'fail',
          plan_digest_matches: true,
          in_flight: false,
          defect_cited: true,
        },
      ],
    })

    assert.equal(decision.action, 'dispatch_invalidated_roles')
    assert.deepEqual(decision.roles_to_dispatch, ['test-author'])
    assert.deepEqual(
      decision.reused_roles.map((r) => r.role),
      ['implement'],
    )

    const reusedChecks = reusableVerifiedChecks(
      [
        {
          profile: 'typecheck',
          fingerprint: 'fp-2',
          evidence_path: 'gates/typecheck.json',
          status: 'pass',
        },
        {
          profile: 'test',
          fingerprint: 'fp-2',
          evidence_path: 'gates/test.json',
          status: 'fail',
        },
        {
          profile: 'lint',
          fingerprint: 'fp-1',
          evidence_path: 'gates/lint.json',
          status: 'pass',
        },
      ],
      'fp-2',
    )
    assert.deepEqual(
      reusedChecks.map((c) => c.profile),
      ['typecheck'],
    )
  })
})

describe('HR-004: evidence-gap closure, worker PY-001 policy relay, and stale receipt refusal', () => {
  it('replays 96->94: blocks passing verify verdict until PY-001 is relayed to the read-only review worker', () => {
    const root = makeTempRoot()
    const evidenceRel = 'runtime/runs/run-hr004/gates/test.json'
    const reviewReportRel =
      'runtime/runs/run-hr004/artifacts/004-verify-1.review.md'
    const outputRel = 'runtime/runs/run-hr004/outputs/004-verify-1.json'

    writeJsonFile(path.join(root, evidenceRel), {
      profile: 'test',
      outcome: 'pass',
      fingerprint: 'fp-current-96',
    })
    fs.mkdirSync(path.dirname(path.join(root, reviewReportRel)), {
      recursive: true,
    })
    fs.writeFileSync(
      path.join(root, reviewReportRel),
      'Read-only review worker has no shell access to fetch PY-001 via pan governance clause.\n',
      'utf8',
    )

    assert.equal(touchesPythonFiles(['src/app/service.py']), true)
    assert.equal(
      reportFlagsUndeliveredPy001(
        fs.readFileSync(path.join(root, reviewReportRel), 'utf8'),
      ),
      true,
    )

    const invocation = makeVerifyInvocation(root, {
      workspaceFingerprint: 'fp-current-96',
      changedEntries: [' M src/app/service.py'],
      gateEvidenceRef: {
        path: evidenceRel,
        profile: 'test',
        fingerprint: 'fp-current-96',
        current: true,
      },
      reviewReportPath: reviewReportRel,
    })
    writeJsonFile(
      path.join(root, outputRel),
      makePassingVerifyOutput({
        citationFingerprint: 'fp-current-96',
        evidencePath: evidenceRel,
      }),
    )

    const gaps = detectMissingWorkerPolicyRelays(root, invocation, [
      'src/app/service.py',
    ])
    assert.equal(gaps.length, 1)
    const gap = gaps[0]
    assert.ok(gap)
    assert.ok(
      supervisorEvidenceActions(root, invocation).some((line) =>
        line.includes(gap.relay_command),
      ),
    )
    assert.equal(gap.policy_id, 'PY-001')
    assert.ok(
      gap.relay_command.includes(
        "pan governance clause --policy PY-001 --trigger 'path:**/*.py' --invocation 004-verify-1",
      ),
    )
    assert.ok(gap.relay_command.includes("--capabilities ''"))

    const actionBefore = evaluateEvidenceGapAction({
      policy_relay_gaps: gaps,
      stale_criteria: [],
      passing_criteria: ['AC-1'],
    })
    assert.equal(actionBefore.action, 'relay_policy_clause')

    const refused = validateVerifyOutput({
      root,
      targetPath: outputRel,
      invocation,
      stageSlug: 'verify',
    } as unknown as Parameters<typeof validateVerifyOutput>[0])
    assert.equal(refused.status, 'failed')
    assert.ok(
      refused.issues
        .map((i) => i.code)
        .includes('verify.undelivered_review_policy'),
    )

    const scope = workerReceiptScope('004-verify-1', 'review', 'run-hr004')
    recordClauseReceipt(
      root,
      scope,
      {
        policy_id: 'PY-001',
        trigger: 'path:**/*.py',
        sha256: 'sha256:test-py001',
      },
      'pull',
    )

    assert.deepEqual(
      detectMissingWorkerPolicyRelays(root, invocation, ['src/app/service.py']),
      [],
    )

    const accepted = validateVerifyOutput({
      root,
      targetPath: outputRel,
      invocation,
      stageSlug: 'verify',
    } as unknown as Parameters<typeof validateVerifyOutput>[0])
    assert.equal(accepted.status, 'passed')
    assert.deepEqual(accepted.issues, [])
  })

  it('rejects stale gate receipts and preserves unrelated passing criteria during targeted rerun or narrowing', () => {
    const root = makeTempRoot()
    const evidenceRel = 'runtime/runs/run-hr004/gates/test.json'
    const outputRel = 'runtime/runs/run-hr004/outputs/004-verify-1.json'

    writeJsonFile(path.join(root, evidenceRel), {
      profile: 'test',
      outcome: 'pass',
      fingerprint: 'fp-current',
    })

    const invocation = makeVerifyInvocation(root, {
      workspaceFingerprint: 'fp-current',
      changedEntries: [' M src/app/service.ts'],
      gateEvidenceRef: {
        path: evidenceRel,
        profile: 'test',
        fingerprint: 'fp-current',
        current: true,
      },
    })
    writeJsonFile(
      path.join(root, outputRel),
      makePassingVerifyOutput({
        citationFingerprint: 'fp-stale-prior',
        evidencePath: evidenceRel,
      }),
    )

    const result = validateVerifyOutput({
      root,
      targetPath: outputRel,
      invocation,
      stageSlug: 'verify',
    } as unknown as Parameters<typeof validateVerifyOutput>[0])
    assert.equal(result.status, 'failed')
    assert.ok(
      result.issues.map((i) => i.code).includes('verify.stale_gate_citation'),
    )

    const rerunDecision = evaluateEvidenceGapAction({
      policy_relay_gaps: [],
      passing_criteria: ['AC-1'],
      stale_criteria: [
        {
          criterion_id: 'AC-2',
          receipt_fingerprint: 'fp-stale-prior',
          current_fingerprint: 'fp-current',
          runnable: true,
          targeted_command: 'pytest tests/test_ac2.py',
        },
      ],
    })
    assert.equal(rerunDecision.action, 'targeted_rerun')
    assert.deepEqual(rerunDecision.preserved_passing_criteria, ['AC-1'])
    assert.deepEqual(rerunDecision.targeted_criteria, ['AC-2'])
    assert.deepEqual(rerunDecision.narrowed_unverified_criteria, [])

    const narrowDecision = evaluateEvidenceGapAction({
      policy_relay_gaps: [],
      passing_criteria: ['AC-1'],
      stale_criteria: [
        {
          criterion_id: 'AC-2',
          receipt_fingerprint: 'fp-stale-prior',
          current_fingerprint: 'fp-current',
          runnable: false,
        },
      ],
    })
    assert.equal(narrowDecision.action, 'narrow_unverified')
    assert.deepEqual(narrowDecision.preserved_passing_criteria, ['AC-1'])
    assert.deepEqual(narrowDecision.narrowed_unverified_criteria, ['AC-2'])
  })
})

it('dispatch reads the canonical completion marker and last verdict', () => {
  const root = makeTempRoot()
  fs.writeFileSync(
    path.join(root, 'producer.md'),
    '<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n',
  )
  assert.equal(inspectEvidenceReportStatus(root, 'producer.md'), 'pass')
  fs.appendFileSync(
    path.join(root, 'producer.md'),
    '<!-- evidence-verdict: fail -->\n',
  )
  assert.equal(inspectEvidenceReportStatus(root, 'producer.md'), 'fail')
})

it('requests only an impacted rerun and preserves a current fast receipt', () => {
  const root = makeTempRoot()
  const invocation = makeVerifyInvocation(root, {
    workspaceFingerprint: 'now',
    gateEvidenceRef: {
      profile: 'impacted',
      fingerprint: 'old',
      path: 'old.json',
      current: false,
    },
  })
  invocation.inputs.references.push({
    path: 'fast.json',
    description: 'current',
    gate_evidence: { profile: 'fast', fingerprint: 'now', current: true },
  })
  const actions = supervisorEvidenceActions(root, invocation)
  assert.equal(actions.length, 1)
  const action = actions[0]
  assert.ok(action)
  assert.match(action, /repository-check impacted --run run-hr004/u)
})
