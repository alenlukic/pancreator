import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import {
  readIndex,
  writeIndex,
  newAgentEntry,
  ensureAgentsDir,
} from '../../src/lib/agent-index/store.js'
import { marshalBaselinePath } from '../../src/lib/standard-marshal.js'
import { persist } from '../../src/lib/state.js'
import { gitWorkspaceSnapshot } from '../../src/lib/git.js'
import { snapshotBlockedOutput } from '../../src/lib/watch/blocked-snapshot.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  decideRun,
  getRunState,
  prepareInvocation,
} from '../../src/lib/engine.js'
import { runPreflightProbes } from '../../src/lib/engine/preflight.js'
import { loadWorkflow } from '../../src/lib/workflow.js'
import {
  attachTargetInstructionEvidence,
  createFixture,
  writeJson,
} from '../helpers.js'
import { checkpoint, submitCurrentStage } from './delivery-helpers.js'

function findRealPython3(): string | null {
  const candidates = [
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
    ...(process.platform === 'darwin' ? [] : ['/usr/bin/python3']),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const check = spawnSync(candidate, ['-c', 'print("ok")'], {
        encoding: 'utf8',
      })

      if (check.status === 0 && check.stdout.trim() === 'ok') {
        return realpathSync(candidate)
      }
    }
  }
  return null
}

function setupStandardRunPastPlan(options: {
  note?: string
  checks: Record<string, unknown>
  planDataMutate?: (data: Record<string, unknown>) => void
  involvementProfile?: string
}) {
  const { root, runId } = checkpoint('standard@created', {
    key: JSON.stringify(options),
    fixture(root) {
      writeJson(`${root}/runtime/repository-checks.json`, {
        schema_version: 1,
        profiles: options.checks,
      })
      writeJson(`${root}/gates.json`, {
        'verify.fast_wall_ceiling': 'node -e "process.exit(0)"',
      })
    },
    run: {
      title: 'Preflight test run',
      gatesPath: 'gates.json',
      ...(options.involvementProfile
        ? { involvementProfile: options.involvementProfile }
        : {}),
    },
  })

  const submitted = submitCurrentStage(root, runId, 'success', [], (output) => {
    attachTargetInstructionEvidence(root, output, ['AGENTS.md'])
    options.planDataMutate?.(output.data)
  })
  assert.equal(
    submitted.record.outcome,
    'success',
    JSON.stringify(submitted.record, null, 2),
  )
  assert.equal(submitted.state.status, 'awaiting_operator')

  const approved = decideRun(
    root,
    runId,
    'approve',
    options.note ?? 'Plan approved',
  )
  assert.equal(approved.current_stage, 'preflight')
  assert.equal(approved.status, 'running')
  return { root, runId }
}

test('standard preflight advances automatically to implement on green with zero worker launches and binds fallback when impacted/static are unconfigured', () => {
  const { root, runId } = setupStandardRunPastPlan({
    involvementProfile: 'high-touch',
    checks: {
      impacted: { probes: [], commands: [] },
      static: { probes: [], commands: [] },
      fast: { probes: [], commands: ['node -e "process.exit(0) /* fast */"'] },
      full: { probes: [], commands: ['node -e "process.exit(0) /* full */"'] },
    },
  })

  const prepared = prepareInvocation(root, runId)

  assert.equal(prepared.state.current_stage, 'implement')
  assert.equal(prepared.state.status, 'running')
  assert.equal(prepared.invocation?.stage.slug, 'implement')
  assert.equal(prepared.state.preflight?.status, 'ready')
  assert.equal(
    prepared.state.preflight?.reconciliation_fallback_profile,
    'fast',
  )
  assert.ok(
    prepared.state.preflight?.optional_unconfigured_profiles?.includes(
      'impacted',
    ),
  )
  assert.ok(
    prepared.state.preflight?.optional_unconfigured_profiles?.includes(
      'static',
    ),
  )
  assert.ok(
    prepared.state.advisories?.some(
      (entry) =>
        entry.kind === 'preflight' &&
        entry.message.includes("reconciliation fallback bound to 'fast'"),
    ),
  )
  // Operator note from plan approval is forwarded onto implement
  assert.ok(
    prepared.state.operator_feedback?.some(
      (item) => item.to_stage === 'implement',
    ),
  )
})

test('standard preflight blocks when mandatory fast profile is empty instead of treating it as passing', () => {
  const { root, runId } = setupStandardRunPastPlan({
    checks: {
      impacted: { probes: [], commands: [] },
      static: { probes: [], commands: [] },
      fast: { probes: [], commands: [] },
      full: { probes: [], commands: [] },
    },
  })

  const prepared = prepareInvocation(root, runId)

  assert.equal(prepared.invocation, null)
  assert.equal(prepared.state.status, 'paused')
  assert.equal(prepared.state.current_stage, 'preflight')
  assert.equal(prepared.state.preflight?.status, 'blocked')
  assert.equal(prepared.state.preflight?.probes.testing.status, 'blocked')
  assert.match(prepared.state.pause_reason ?? '', /\[testing\]/u)
  assert.match(
    prepared.state.preflight?.probes.testing.blocker?.reason ?? '',
    /never a passing suite/iu,
  )
})

test('standard preflight reuses unchanged probe lanes and selectively refreshes only changed lanes (AC-006)', () => {
  const realPython = findRealPython3()

  if (!realPython) {
    return
  }

  const shimRoot = createFixture()
  const shimDir = path.join(shimRoot, '.pyenv', 'shims')
  mkdirSync(shimDir, { recursive: true })
  const shimPath = path.join(shimDir, 'python3')
  writeFileSync(
    shimPath,
    '#!/usr/bin/env bash\nexec /usr/bin/false "$@"\n',
    'utf8',
  )
  chmodSync(shimPath, 0o755)

  const { root, runId } = setupStandardRunPastPlan({
    checks: {
      static: { probes: [], commands: ['node -e "process.exit(0)"'] },
      fast: { probes: [], commands: ['node -e "process.exit(0) /* fast */"'] },
      full: { probes: [], commands: ['node -e "process.exit(0) /* full */"'] },
    },
    planDataMutate: (data) => {
      const acId =
        Array.isArray(data.acceptance_criteria) &&
        typeof (data.acceptance_criteria[0] as Record<string, unknown>)?.id ===
          'string'
          ? ((data.acceptance_criteria[0] as Record<string, unknown>)
              .id as string)
          : 'AC-01'
      const testPlan = Array.isArray(data.test_plan)
        ? (data.test_plan as Array<Record<string, unknown>>)
        : []
      const firstCase = testPlan[0] ?? {
        id: 'TP-01',
        criterion: acId,
        method: 'live',
      }
      firstCase.criterion = acId
      firstCase.execution = {
        operations: [
          {
            schema_version: 1,
            id: 'py-smoke',
            criterion: acId,
            argv: ['python3', '-c', 'print("ok")'],
            cwd: '.',
            timeout_ms: 3000,
            write_roots: ['runtime/verification-execution/py-smoke'],
            evidence_paths: [],
          },
        ],
      }

      if (testPlan.length === 0) {
        data.test_plan = [firstCase]
      }
    },
  })

  // Provide workspace .venv direct python so QA smoke probe succeeds behind shim
  const venvBin = path.join(root, '.venv', 'bin')
  mkdirSync(venvBin, { recursive: true })
  symlinkSync(realPython, path.join(venvBin, 'python3'))

  const state = getRunState(root, runId)
  const workflow = loadWorkflow(root, 'standard')
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${shimDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
  }

  const sentinel = path.join(
    root,
    'runtime',
    'verification-execution',
    '_preflight-smoke',
    'keep',
  )
  mkdirSync(path.dirname(sentinel), { recursive: true })
  writeFileSync(sentinel, 'owned by another probe')
  // First probe run executes all 3 lanes and records verified QA launcher
  const first = runPreflightProbes(root, state, workflow, { env: baseEnv })
  state.preflight = first

  assert.ok(existsSync(sentinel))

  if (
    process.platform !== 'darwin' ||
    process.env.PANCREATOR_WRITE_SANDBOX === '0'
  ) {
    assert.equal(first.probes.qa.status, 'blocked')
    return
  }
  assert.equal(first.status, 'ready')
  assert.equal(first.probes.implementation.reused, false)
  assert.equal(first.probes.testing.reused, false)
  assert.equal(first.probes.qa.reused, false)
  assert.equal(first.qa_launchers?.python3, path.join(venvBin, 'python3'))

  // Second run with identical inputs reuses all 3 probes
  const second = runPreflightProbes(root, state, workflow, { env: baseEnv })
  state.preflight = second

  assert.equal(second.status, 'ready')
  assert.equal(second.probes.implementation.reused, true)
  assert.equal(second.probes.implementation.reuse_count, 1)
  assert.equal(second.probes.testing.reused, true)
  assert.equal(second.probes.testing.reuse_count, 1)
  assert.equal(second.probes.qa.reused, true)
  assert.equal(second.probes.qa.reuse_count, 1)

  // Changing only repository-checks.json refreshes ONLY testing
  writeJson(`${root}/runtime/repository-checks.json`, {
    schema_version: 1,
    profiles: {
      static: {
        probes: [],
        commands: ['node -e "process.exit(0)" /* updated */'],
      },
      fast: { probes: [], commands: ['node -e "process.exit(0) /* fast */"'] },
      full: { probes: [], commands: ['node -e "process.exit(0) /* full */"'] },
    },
  })
  const third = runPreflightProbes(root, state, workflow, { env: baseEnv })
  state.preflight = third

  assert.equal(third.status, 'ready')
  assert.equal(third.probes.implementation.reused, true)
  assert.equal(third.probes.testing.reused, false)
  assert.equal(third.probes.testing.run_count, 2)
  assert.equal(third.probes.qa.reused, true)

  // Changing only QA Python environment pin refreshes ONLY qa
  writeFileSync(path.join(root, '.python-version'), '3.12.0\n', 'utf8')
  const fourth = runPreflightProbes(root, state, workflow, { env: baseEnv })

  assert.equal(fourth.status, 'ready')
  assert.equal(fourth.probes.implementation.reused, true)
  assert.equal(fourth.probes.testing.reused, true)
  assert.equal(fourth.probes.qa.reused, false)
  assert.equal(fourth.probes.qa.run_count, 2)
})

test('preflight notices a missing mandatory executable even when PATH and profile text are unchanged', () => {
  const { root, runId: id } = setupStandardRunPastPlan({
    checks: {
      fast: { probes: [], commands: ['./check-fast'] },
      static: { probes: [], commands: ['./missing-optional'] },
    },
  })
  const runner = path.join(root, 'check-fast')
  writeFileSync(runner, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const state = getRunState(root, id)
  const workflow = loadWorkflow(root, 'standard')
  state.preflight = runPreflightProbes(root, state, workflow)
  assert.equal(state.preflight.probes.testing.status, 'ready')
  assert.equal(state.preflight.reconciliation_fallback_profile, 'fast')
  chmodSync(runner, 0o644)
  const retry = runPreflightProbes(root, state, workflow)
  assert.equal(retry.probes.testing.status, 'blocked')
  assert.equal(retry.probes.qa.reused, true)
})

test('material change on approval issues a planning card before any producer', () => {
  const { root, runId } = setupStandardRunPastPlan({
    checks: { fast: { commands: ['true'], probes: [] } },
    note: 'Change the schema and return to plan',
  })
  const result = prepareInvocation(root, runId)
  assert.equal(result.invocation?.stage.slug, 'plan')
  assert.equal(result.state.operator_feedback?.at(-1)?.to_stage, 'plan')
})

test('prepare reuses both completed producers on a join retry', () => {
  const { root, runId, invocation, state } = checkpoint(
    'standard@implement-prepared',
  )
  assert.ok(invocation)
  assert.equal(invocation.evidence_workers?.length, 2)
  const workers = invocation.evidence_workers
  assert.ok(workers)

  for (const worker of workers) {
    const file = path.join(root, worker.evidence_path)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(
      file,
      '<!-- marshal-tests: none -->\n<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n',
    )
  }

  const firstHistory = state.stage_history[0]
  assert.ok(firstHistory)
  state.stage_history.push({
    ...firstHistory,
    stage: 'implement',
    attempt: 1,
    invocation_id: invocation.invocation_id,
    output_path: invocation.output.path,
    outcome: 'failure',
  })
  state.current_invocation = null
  state.pending_action = { type: 'prepare_invocation' }
  persist(root, state, 'test_retry', {})
  const retry = prepareInvocation(root, runId).invocation
  assert.ok(retry)
  assert.equal(retry.evidence_workers?.length ?? 0, 0)
  assert.deepEqual(
    JSON.parse(readFileSync(marshalBaselinePath(root, retry), 'utf8')).files,
    [],
  )
  assert.ok(workers)

  for (const worker of workers) {
    assert.ok(
      retry.inputs.references.some((ref) => ref.path === worker.evidence_path),
    )
  }
})

test('blocked snapshot derives partial work from the bound workspace when no inventory is supplied', () => {
  const { root, runId, invocation } = checkpoint('standard@implement-prepared')
  assert.ok(invocation)
  const workspace = path.resolve(root, invocation.workspace_root)
  const layout = resolveRunLayout(root, runId)

  if (gitWorkspaceSnapshot(workspace).kind !== 'git') {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: workspace }).status, 0)
  }
  const before = gitWorkspaceSnapshot(workspace)
  writeJson(layout.invocation(invocation.invocation_id, '.json').absolute, {
    ...invocation,
    workspace_before: before,
  })
  writeFileSync(path.join(workspace, 'partial.py'), '# partial work')
  writeJson(layout.output(invocation.invocation_id).absolute, {
    result: 'blocked',
  })
  assert.ok(snapshotBlockedOutput(root, runId, invocation.invocation_id))
  const lastLine = readFileSync(layout.events.absolute, 'utf8')
    .trim()
    .split('\n')
    .at(-1)
  assert.ok(lastLine)
  const event = JSON.parse(lastLine)
  assert.ok(
    event.partial_work_paths?.includes('partial.py'),
    JSON.stringify(event),
  )
})

test('prepare waits for a live producer and does not issue a join card', () => {
  const { root, runId, invocation } = checkpoint('standard@implement-prepared')
  assert.ok(invocation)
  const now = new Date().toISOString()
  ensureAgentsDir(root)
  const index = readIndex(root)
  index.agents.push({
    ...newAgentEntry('live-producer', now),
    status: 'running',
    run_id: runId,
    invocation_id: invocation.invocation_id,
    worker_role: 'test-author',
  })
  writeIndex(root, index, now)
  recordDelegatedWorker(root, runId, {
    handle: 'live-producer',
    invocationId: invocation.invocation_id,
    role: 'test-author',
  })
  const state = getRunState(root, runId)
  const firstHistory = state.stage_history[0]
  assert.ok(firstHistory)
  state.stage_history.push({
    ...firstHistory,
    stage: 'implement',
    attempt: 1,
    invocation_id: invocation.invocation_id,
    output_path: invocation.output.path,
    outcome: 'failure',
  })
  state.current_invocation = null
  state.pending_action = { type: 'prepare_invocation' }
  persist(root, state, 'test_retry', {})
  const pending = prepareInvocation(root, runId)
  assert.equal(pending.invocation, null)
  assert.ok(pending.advisories.join(' ').includes('live-producer'))
})
