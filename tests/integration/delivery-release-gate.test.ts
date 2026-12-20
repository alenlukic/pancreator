import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  getRunState,
  prepareInvocation,
  resumeRun,
} from '../../src/lib/engine.js'
import { gitSourceContentFingerprint } from '../../src/lib/git.js'
import { RELEASE_LANDING_METADATA_PATHS } from '../../src/lib/versioning.js'
import { loadWorkflow, stageBySlug } from '../../src/lib/workflow.js'
import {
  assertNoShellGate,
  legacyEntryCheckpoint as checkpoint,
  checksVariant,
  failingVerify,
  fullFailsUntil,
  fullRuns,
  PASS,
  submitStageOutput,
} from './delivery-helpers.js'

// Release-profile prefetch runs asynchronously unless disabled by bin/run-tests;
// keep deterministic profile-execution counts under direct node --test runs too.
process.env.PAN_PREFETCH_FULL ??= '0'

// The full command writes a fixture profile at the reporter's target. Every
// other profile records a leak marker when it sees the variable at all.
const PROFILE_FULL_COMMAND =
  `node -e "const fs=require('node:fs');const t=process.env.PAN_TEST_PROFILE;` +
  `if(!t){process.exit(9)};fs.writeFileSync(t,JSON.stringify({schema_version:1,` +
  `lane:'unit',recorded_at:'x',test_count:3,pass_count:3,fail_count:0,` +
  `wall_clock_ms:1200,files:[{file:'tests/unit/a.test.ts',duration_ms:800,` +
  `test_count:3,pass_count:3,fail_count:0}],slowest_tests:[{file:'tests/unit/a.test.ts',` +
  `name:'alpha',duration_ms:500}]}));fs.appendFileSync('runtime/full-ran.txt','x')"`
const PROFILE_LEAK_COMMAND =
  `node -e "if(process.env.PAN_TEST_PROFILE){require('node:fs')` +
  `.appendFileSync('runtime/profile-leak.txt','x')}"`
const PROFILE_FAST_COMMAND = `node -e "require('node:fs').appendFileSync('runtime/fast-refresh.txt','x')"`

test('a remediate to verify return never runs full; the ship release gate runs it exactly once', () => {
  const { root, runId, workflow, state } = checkpoint(
    'delivery@verify-prepared',
    checksVariant('checks=full-marker', {
      static: { probes: [], commands: [PROFILE_LEAK_COMMAND] },
      fast: {
        probes: [],
        commands: [PROFILE_LEAK_COMMAND, PROFILE_FAST_COMMAND],
      },
      full: { probes: [], commands: [PROFILE_FULL_COMMAND] },
      configuration: { probes: [], commands: [PROFILE_LEAK_COMMAND] },
    }),
  )
  const verifyStage = stageBySlug(workflow, 'verify')
  const remediateStage = stageBySlug(workflow, 'remediate')

  assert.equal(state.verification?.level, 'light')

  // The implement loop baselines the interior profiles only. Configuration is
  // one of them, so a governance break fails the loop rather than ship.
  assert.ok(state.repository_check_baselines?.fast)
  assert.ok(state.repository_check_baselines?.static)
  assert.ok(state.repository_check_baselines?.configuration)
  assert.equal(state.repository_check_baselines?.full, undefined)
  assert.equal(fullRuns(root), 0)
  assert.equal(existsSync(path.join(root, 'runtime/profile-leak.txt')), false)
  const fastBeforeRemediation = readFileSync(
    path.join(root, 'runtime/fast-refresh.txt'),
    'utf8',
  ).length

  // A failing verdict forwards to remediate without running full.
  const failed = submitStageOutput(
    root,
    runId,
    verifyStage,
    'failure',
    ['verify.acceptance_met'],
    (output) => {
      output.data.verify = failingVerify('VF-ONCE-1')
    },
  )

  assert.equal(failed.state.current_stage, 'remediate')
  assert.equal(fullRuns(root), 0)

  // A remediation that a verify verdict routed returns to verify. Its
  // submission gates run the interior profiles, never full.
  const remediated = submitStageOutput(root, runId, remediateStage, 'success')

  assert.equal(remediated.record.outcome, 'success')
  assert.equal(remediated.state.current_stage, 'verify')
  assert.deepEqual(
    remediated.record.evaluation.deterministic
      .filter((item) => item.type === 'shell')
      .map((item) => item.command),
    [
      'pan repository-check static',
      'pan repository-check fast',
      'pan repository-check configuration',
      'pan repository-check impacted-integration',
    ],
  )
  assert.equal(fullRuns(root), 0)
  assert.equal(
    getRunState(root, runId).repository_check_baselines?.full,
    undefined,
  )

  // The remediate exit gate already holds fast evidence at this fingerprint,
  // here a cached pass of the unchanged workspace, so preparing the return
  // visit refreshes nothing before the evidence workers are delegated.
  const verified = submitStageOutput(root, runId, verifyStage, 'success')

  assert.equal(
    readFileSync(path.join(root, 'runtime/fast-refresh.txt'), 'utf8').length,
    fastBeforeRemediation,
  )
  assert.equal(verified.record.outcome, 'success')
  assert.equal(verified.state.current_stage, 'ship')
  assertNoShellGate(verified.record.evaluation.deterministic)
  assert.equal(fullRuns(root), 0)

  // Bind the proof to the source entering this gate, after fixture setup.
  const sourceAtEntry = gitSourceContentFingerprint(
    root,
    RELEASE_LANDING_METADATA_PATHS,
  )

  assert.ok(sourceAtEntry)
  // Ship entry runs full once and hands its suite profile to the card.
  const progress: string[] = []
  const ship = prepareInvocation(root, runId, {
    onProgress: (message) => progress.push(message),
  }).invocation

  assert.ok(ship)
  assert.ok(
    progress.some((message) =>
      /running entry gate ship\.full_suite .*timeout 1200000ms/u.test(message),
    ),
  )
  assert.equal(fullRuns(root), 1)
  assert.equal(existsSync(path.join(root, 'runtime/profile-leak.txt')), false)

  const gate = getRunState(root, runId).entry_gates?.ship
  const profilePath = gate?.last_result.suite_profile_path

  assert.ok(gate)
  assert.equal(gate.last_result.passed, true)
  // The executed full pass records the source it verified, so a land that
  // integrates nothing can reuse the proof.
  assert.deepEqual(gate.verified_source, {
    fingerprint: sourceAtEntry,
    profile: 'full',
  })
  assert.ok(profilePath)
  assert.ok(existsSync(path.join(root, profilePath)))
  assert.equal(ship.suite_profile?.profile_path, profilePath)
  assert.equal(ship.suite_profile?.cached, false)
  assert.equal(
    getRunState(root, runId).repository_check_baselines?.full,
    undefined,
  )

  // The ship submission carries the entry-gate result instead of rerunning.
  // The verify failure this run replayed recorded a governance issue, so the
  // release output has to disposition it before the gate can decide anything.
  const recorded = getRunState(root, runId).governance_artifact_issues ?? []
  const shipped = submitStageOutput(
    root,
    runId,
    stageBySlug(workflow, 'ship'),
    'success',
    [],
    (output) => {
      const release = output.data.release as {
        governance_artifact_review: { issues_reviewed: string[] }
      }

      release.governance_artifact_review.issues_reviewed = recorded.map(
        (item) => item.issue_id,
      )
    },
  )
  const fullSuite = shipped.record.evaluation.deterministic.find(
    (item) => item.id === 'ship.full_suite',
  )

  assert.ok(fullSuite)
  assert.equal(
    fullSuite.entry_gate,
    true,
    JSON.stringify(shipped.record.evaluation),
  )
  assert.equal(fullSuite.passed, true)
  assert.equal(fullSuite.evidence_path, gate.last_result.evidence_path)
  assert.equal(shipped.record.outcome, 'success')
  assert.equal(fullRuns(root), 1)
})

// The card's return marker and the harness refresh answered "is this a
// return visit" with different predicates. A verify that blocked after the
// remediation pauses the run; on resume the brief still marked the return
// and forbade profile execution, while prepare refreshed nothing, so the
// verifier was told to cite evidence the harness had not retaken.
test('a verify that blocked after remediation still refreshes stale evidence on resume', () => {
  const { root, runId, workflow } = checkpoint(
    'delivery@verify-prepared',
    checksVariant('checks=full-marker', {
      static: { probes: [], commands: [PROFILE_LEAK_COMMAND] },
      fast: {
        probes: [],
        commands: [PROFILE_LEAK_COMMAND, PROFILE_FAST_COMMAND],
      },
      full: { probes: [], commands: [PROFILE_FULL_COMMAND] },
      configuration: { probes: [], commands: [PROFILE_LEAK_COMMAND] },
    }),
  )
  const verifyStage = stageBySlug(workflow, 'verify')
  const remediateStage = stageBySlug(workflow, 'remediate')
  const fastRuns = () =>
    readFileSync(path.join(root, 'runtime/fast-refresh.txt'), 'utf8').length

  submitStageOutput(
    root,
    runId,
    verifyStage,
    'failure',
    ['verify.acceptance_met'],
    (output) => {
      output.data.verify = failingVerify('VF-BLOCKED-1')
    },
  )
  submitStageOutput(root, runId, remediateStage, 'success')

  // A `blocked` verify owes its blocking reason instead of a verdict, and
  // skips the criteria it never reached.
  submitStageOutput(root, runId, verifyStage, 'blocked', [], (output) => {
    output.criteria = output.criteria.map((criterion) => ({
      ...criterion,
      result: 'skipped',
      explanation: 'Verification lacks the required evidence.',
    }))
    output.data.verify = {
      blocking_reason: 'An evidence worker returned no report.',
      missing_evidence_paths: ['qa-evidence.md'],
    }
  })

  const blocked = getRunState(root, runId)

  // That submission's own prepare was the first return, and it refreshed.
  const afterBlockedVerify = fastRuns()

  assert.equal(blocked.stage_history.at(-1)?.outcome, 'blocked')
  assert.equal(blocked.status, 'paused')

  // The operator resumes the same stage. The last history entry is now the
  // blocked verify rather than the remediation, which is the shape that
  // skipped the refresh, and the workspace has moved since that refresh.
  resumeRun(root, runId, 'verify')
  writeFileSync(path.join(root, 'src', 'retry.ts'), 'export const r = 1\n')

  const prepared = prepareInvocation(root, runId)

  assert.ok(prepared.invocation)
  assert.ok(
    prepared.invocation.inputs.remediation_return,
    'the card still marks the return after a blocked retry',
  )
  assert.equal(
    fastRuns(),
    afterBlockedVerify + 1,
    'the harness refreshes the interior profile the moved workspace staled',
  )
  assert.equal(fullRuns(root), 0)
})

test('thorough verification runs full at the ship release gate on its own result and routes a failure to remediate, which returns through verify', () => {
  const { root, runId, state, workflow } = checkpoint(
    'delivery@verify-prepared',
    checksVariant(
      'verification=thorough,checks=full-fails-once',
      {
        static: { probes: [], commands: [PASS] },
        fast: { probes: [], commands: [PASS] },
        full: { probes: [], commands: [fullFailsUntil(1)] },
        configuration: { probes: [], commands: [PASS] },
      },
      { verification: 'thorough' },
    ),
  )

  // Thorough opts into absolute judgment, so the run never baselines full.
  assert.equal(state.repository_check_baselines?.full, undefined)

  const verified = submitStageOutput(
    root,
    runId,
    stageBySlug(workflow, 'verify'),
    'success',
  )

  assert.equal(verified.record.outcome, 'success')
  assert.equal(verified.state.current_stage, 'ship')
  assert.equal(fullRuns(root), 0)

  // The release gate fails on its own result and routes to remediate.
  const routed = prepareInvocation(root, runId)

  assert.equal(routed.invocation, null)
  assert.equal(fullRuns(root), 1)
  assert.equal(routed.state.status, 'running')
  assert.equal(routed.state.current_stage, 'remediate')

  const gate = routed.state.entry_gates?.ship

  assert.ok(gate)
  assert.equal(gate.failures, 1)
  // The gate stage reads verify evidence, so the repair returns through its
  // own success path rather than directly to the gate.
  assert.equal(gate.routed_to, undefined)
  assert.equal(gate.repair_stage, 'remediate')
  assert.equal(gate.last_result.passed, false)
  assert.equal(gate.last_result.preexisting_failure, undefined)
  assert.equal(gate.last_result.command, 'pan repository-check full')
  assert.equal(routed.state.verification?.level, 'thorough')
  assert.ok(gate.last_result.evidence_path)

  // The remediate card carries the failed gate evidence as a required input.
  const remediate = prepareInvocation(root, runId).invocation

  assert.ok(remediate)
  assert.equal(remediate.stage.slug, 'remediate')
  assert.ok(
    remediate.inputs.references.some(
      (reference) =>
        reference.path === gate.last_result.evidence_path &&
        reference.retrieval === 'required',
    ),
    JSON.stringify(remediate.inputs.references),
  )

  // A remediation that the release gate routed returns through verify, which
  // retakes its evidence at the repaired workspace before ship runs full
  // again.
  const remediated = submitStageOutput(
    root,
    runId,
    stageBySlug(workflow, 'remediate'),
    'success',
  )

  assert.equal(remediated.record.outcome, 'success')
  assert.equal(remediated.state.current_stage, 'verify')
  assert.equal(fullRuns(root), 1)

  // The passing verify routed nothing. The failed gate did, so the return
  // visit names the gate evidence rather than the passing verdict.
  const returning = prepareInvocation(root, runId).invocation

  assert.ok(returning)

  const returnVisit = returning.inputs.remediation_return

  assert.equal(returnVisit?.routing_output_path, undefined)
  assert.deepEqual(returnVisit?.routing_gate, {
    stage: 'ship',
    criterion_id: gate.criterion_id,
    evidence_path: gate.last_result.evidence_path,
  })

  const review = returning.evidence_workers?.find(
    (worker) => worker.role === 'review',
  )

  assert.ok(review)
  assert.ok(
    readFileSync(path.join(root, review.brief_path), 'utf8').includes(
      `The failed release gate \`${gate.criterion_id}\` of stage 'ship' ` +
        `routed it. Its evidence is \`${gate.last_result.evidence_path}\`.`,
    ),
  )

  const reverified = submitStageOutput(
    root,
    runId,
    stageBySlug(workflow, 'verify'),
    'success',
  )

  assert.equal(reverified.state.current_stage, 'ship')
  assert.equal(fullRuns(root), 1)

  const ship = prepareInvocation(root, runId)

  assert.ok(ship.invocation)
  assert.equal(fullRuns(root), 2)
  assert.equal(ship.state.entry_gates?.ship?.failures, 0)
  assert.equal(ship.state.entry_gates?.ship?.routed_to, undefined)
  assert.equal(ship.state.entry_gates?.ship?.last_result.passed, true)
})

// The ship entry gate failed five times in one week on lanes verify never
// ran. Every source stage of both delivery workflows now gates the
// configuration lane and the integration tests its change reaches, so a
// passed verify rests on every lane the ship gate can fail on.
test('delivery and delivery-chunk source stages gate configuration and impacted integration tests', () => {
  const expected: Record<string, string[]> = {
    implement: [
      'pan repository-check static',
      'pan repository-check fast',
      'pan repository-check configuration',
      'pan repository-check impacted-integration',
    ],
    // The remediator leaves fast to the gates (REMED-001), so its own exit
    // gate runs it and a failure returns with its log.
    remediate: [
      'pan repository-check static',
      'pan repository-check fast',
      'pan repository-check configuration',
      'pan repository-check impacted-integration',
    ],
  }

  for (const workflowName of ['delivery', 'delivery-chunk']) {
    const workflow = loadWorkflow(process.cwd(), workflowName)

    for (const [slug, commands] of Object.entries(expected)) {
      assert.deepEqual(
        stageBySlug(workflow, slug)
          .criteria.filter((criterion) => criterion.type === 'shell')
          .map((criterion) => criterion.command),
        commands,
        `${workflowName} ${slug}`,
      )
    }
  }

  const template = JSON.parse(
    readFileSync(
      path.join(
        process.cwd(),
        'library/templates/repository-checks.self-development.json',
      ),
      'utf8',
    ),
  ) as { profiles: Record<string, { commands: string[] }> }

  assert.deepEqual(template.profiles['impacted-integration']?.commands, [
    './bin/pan tests impacted --lane integration --changed pan-dev',
  ])
})

test('a verify visit reads configuration and impacted integration evidence from its source stage', () => {
  const { root, runId } = checkpoint(
    'delivery@verify-prepared',
    checksVariant('checks=verify-lanes', {
      static: { probes: [], commands: [PASS] },
      fast: { probes: [], commands: [PASS] },
      configuration: { probes: [], commands: [PASS] },
      'impacted-integration': { probes: [], commands: [PASS] },
      full: { probes: [], commands: [`node -e "process.exitCode=0"`] },
    }),
  )
  const pointer = getRunState(root, runId).current_invocation

  assert.ok(pointer)

  const invocation = JSON.parse(
    readFileSync(path.join(root, pointer.json_path), 'utf8'),
  ) as {
    inputs: { references: Array<{ gate_evidence?: { profile?: string } }> }
    policy_delivery?: Record<
      string,
      {
        mode: string
        diagnostic?: string
        coverage?: {
          invocation_id: string
          status: string
          instruction_sha256: string[]
        }
      }
    >
    invocation_id: string
  }

  // Projected files alone do not prove that the worker received their bytes.
  for (const policyId of ['PRINCIPLES-001', 'DELEGATE-001', 'COMMS-001']) {
    const delivery = invocation.policy_delivery?.[policyId]
    assert.ok(delivery)

    if (delivery.mode === 'pointer') {
      assert.equal(delivery.coverage?.status, 'verified')
      assert.equal(delivery.coverage?.invocation_id, invocation.invocation_id)
      assert.ok(delivery.coverage.instruction_sha256.length > 0)
    } else {
      assert.equal(delivery.mode, 'inline')
      assert.equal(delivery.diagnostic, 'missing_delivery_evidence')
    }
  }

  assert.equal(invocation.policy_delivery?.['GLOBAL-001']?.mode, 'inline')
  const profiles = new Set(
    invocation.inputs.references
      .map((reference) => reference.gate_evidence?.profile)
      .filter((profile): profile is string => typeof profile === 'string'),
  )

  assert.ok(profiles.has('configuration'), [...profiles].join(', '))
  assert.ok(profiles.has('impacted-integration'), [...profiles].join(', '))
})
