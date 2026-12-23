import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { buildInvocationInputs } from '../../src/lib/context/inputs.js'
import { setRunStage } from '../../src/lib/engine.js'
import { lastEvidenceLine } from '../../src/lib/io.js'
import { syncCursorProjection } from '../../src/lib/projection.js'
import { validateTargetInstructionCoverage } from '../../src/lib/validators/stage-validators.js'
import { stageBySlug } from '../../src/lib/workflow.js'
import { fixtureGit } from '../fixture-template.js'
import {
  checkpoint,
  prepareCheckpointRun,
  type CheckpointVariant,
} from './delivery-helpers.js'

const CLOSING_LINE =
  '- Target rule: validate every invoice line item before saving.'
const IGNORED_AGENTS = `# Ignored Target Instructions\n\n${CLOSING_LINE}\n`
const COVERAGE_REQUIREMENT = {
  policy_id: 'DEV-001',
  requirement_id: 'target-instruction-coverage',
  registry_id: 'TARGET-INSTRUCTION-COVERAGE-VALIDATE-001',
  arguments: {},
}

const GITIGNORED_TARGET_VARIANT: CheckpointVariant = {
  key: 'gitignored-target-instructions',
  fixture: (root) => {
    const targetDir = path.join(root, 'runtime/acceptance/targets/ignored-app')

    mkdirSync(path.join(targetDir, 'src'), { recursive: true })
    writeFileSync(path.join(targetDir, 'AGENTS.md'), IGNORED_AGENTS)

    const configPath = path.join(root, 'config.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >

    writeFileSync(
      configPath,
      JSON.stringify({
        ...config,
        installation_mode: 'embedded',
        workspace_root: path.relative(root, targetDir),
      }) + '\n',
    )
    writeFileSync(
      path.join(targetDir, 'src/invoice.ts'),
      'export const rate = 1\n',
    )
    fixtureGit(['init', '-q', '-b', 'main'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    fixtureGit(['config', 'user.email', 'test@example.com'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    fixtureGit(['config', 'user.name', 'Test User'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    fixtureGit(['add', '.'], { cwd: targetDir, encoding: 'utf8' })
    fixtureGit(['commit', '-qm', 'init target'], {
      cwd: targetDir,
      encoding: 'utf8',
    })
    writeFileSync(
      path.join(targetDir, 'src/invoice.ts'),
      'export const rate = 2\n',
    )
    syncCursorProjection(root, { write: true, only: ['cursor-agents'] })
  },
  run: {
    title: 'Snapshot gitignored target instructions',
    workspace: 'runtime/acceptance/targets/ignored-app',
  },
  afterCreate: (root, runId) => {
    setRunStage(root, runId, 'verify', 'Prepare read-only verify.')
    prepareCheckpointRun(root, runId)
  },
}

test('TS-12: target instruction snapshots enable shell-free validation', () => {
  const clone = checkpoint('standard@created', GITIGNORED_TARGET_VARIANT)
  const harnessRoot = clone.root
  const { state, workflow } = clone
  const invocation = clone.invocation

  assert.ok(invocation)

  const targetInstructions = invocation.inputs.target_instructions

  assert.ok(targetInstructions)
  assert.ok(targetInstructions.read_paths.includes('AGENTS.md'))

  const snapshots = targetInstructions.snapshots ?? []
  const snapshot = snapshots.find((entry) => entry.path === 'AGENTS.md')

  assert.ok(snapshot)

  const expectedPrefix = `runtime/logs/workflows/${state.run_id}/agent/target-instructions/`

  assert.ok(snapshot.snapshot_path.startsWith(expectedPrefix))
  assert.ok(snapshot.snapshot_path.endsWith('.snapshot.txt'))
  assert.notEqual(path.basename(snapshot.snapshot_path), 'AGENTS.md')

  const snapDiskPath = path.join(harnessRoot, snapshot.snapshot_path)
  const snapshotContent = readFileSync(snapDiskPath, 'utf8')
  const quotedFromSnapshot = lastEvidenceLine(snapshotContent)

  assert.equal(snapshotContent, IGNORED_AGENTS)
  assert.match(snapshot.sha256, /^(?:sha256:)?[0-9a-f]{64}$/u)
  assert.equal('final_line' in snapshot, false)
  assert.equal(quotedFromSnapshot, CLOSING_LINE)

  const references = invocation.inputs.references
  const agentsRef = references.find((entry) => entry.path === 'AGENTS.md')

  assert.ok(agentsRef)
  assert.ok(agentsRef.description.includes(snapshot.snapshot_path))

  const planOutRel = `runtime/logs/workflows/${state.run_id}/agent/outputs/plan-1.json`
  const planOutAbs = path.join(harnessRoot, planOutRel)
  const planPayload = {
    data: {
      engineering_plan: {
        files: [{ path: 'src/invoice.ts' }],
      },
    },
  }

  mkdirSync(path.dirname(planOutAbs), { recursive: true })
  writeFileSync(planOutAbs, `${JSON.stringify(planPayload)}\n`)

  const implementInputs = buildInvocationInputs({
    root: harnessRoot,
    state: {
      ...state,
      current_stage: 'implement',
      stage_history: [
        {
          stage: 'plan',
          attempt: 1,
          invocation_id: 'plan-1',
          output_path: planOutRel,
          outcome: 'success',
          submitted_at: '2026-11-24T00:00:00.000Z',
          workspace_fingerprint: 'fp-plan',
          validation_errors: [],
          deterministic: [],
        },
      ],
    },
    stage: stageBySlug(workflow, 'implement'),
    attempt: 1,
    invocationId: '98_implement-1_snap',
    workspaceFingerprint: 'fp-snap',
  })
  const implSnaps = implementInputs.target_instructions?.snapshots ?? []
  const implAgentsSnap = implSnaps.find((entry) => entry.path === 'AGENTS.md')

  assert.ok(implAgentsSnap)
  assert.ok(implAgentsSnap.snapshot_path.endsWith('.snapshot.txt'))

  const outputPath = invocation.output.path
  const outputAbs = path.join(harnessRoot, outputPath)
  const validEvidence = {
    target_instruction_evidence: {
      read_paths: ['AGENTS.md'],
      reads: [{ path: 'AGENTS.md', final_line: quotedFromSnapshot }],
    },
  }

  mkdirSync(path.dirname(outputAbs), { recursive: true })
  writeFileSync(outputAbs, `${JSON.stringify(validEvidence)}\n`)

  const passed = validateTargetInstructionCoverage({
    root: harnessRoot,
    targetPath: outputPath,
    requirement: COVERAGE_REQUIREMENT,
    invocation,
    runState: { workspace_root: state.workspace_root },
  })

  assert.equal(passed.status, 'passed', JSON.stringify(passed.issues))

  const passedWithoutRunState = validateTargetInstructionCoverage({
    root: harnessRoot,
    targetPath: outputPath,
    requirement: COVERAGE_REQUIREMENT,
    invocation,
  })

  assert.equal(
    passedWithoutRunState.status,
    'passed',
    JSON.stringify(passedWithoutRunState.issues),
  )
})

test('TS-13: target coverage rejects omitted paths and bad final lines', () => {
  const clone = checkpoint('standard@created', GITIGNORED_TARGET_VARIANT)
  const harnessRoot = clone.root
  const invocation = clone.invocation

  assert.ok(invocation)

  const outputPath = invocation.output.path
  const outputAbs = path.join(harnessRoot, outputPath)
  const emptyEvidence = {
    target_instruction_evidence: {
      read_paths: [],
      reads: [],
    },
  }

  mkdirSync(path.dirname(outputAbs), { recursive: true })
  writeFileSync(outputAbs, `${JSON.stringify(emptyEvidence)}\n`)

  const omitted = validateTargetInstructionCoverage({
    root: harnessRoot,
    targetPath: outputPath,
    requirement: COVERAGE_REQUIREMENT,
    invocation,
    runState: { workspace_root: clone.state.workspace_root },
  })
  const missingIssue = omitted.issues.find(
    (issue) => issue.code === 'TARGET_INSTRUCTION_COVERAGE_MISSING',
  )

  assert.equal(omitted.status, 'failed')
  assert.ok(missingIssue)
  assert.ok(missingIssue.message.includes('AGENTS.md'))

  const mismatchedEvidence = {
    target_instruction_evidence: {
      read_paths: ['AGENTS.md'],
      reads: [{ path: 'AGENTS.md', final_line: '- Mismatched final line.' }],
    },
  }

  writeFileSync(outputAbs, `${JSON.stringify(mismatchedEvidence)}\n`)

  const mismatched = validateTargetInstructionCoverage({
    root: harnessRoot,
    targetPath: outputPath,
    requirement: COVERAGE_REQUIREMENT,
    invocation,
    runState: { workspace_root: clone.state.workspace_root },
  })
  const mismatchCodes = mismatched.issues.map((issue) => issue.code)
  const badQuoteCode = 'TARGET_INSTRUCTION_READ_EVIDENCE_MISMATCH'

  assert.equal(mismatched.status, 'failed')
  assert.ok(mismatchCodes.includes(badQuoteCode))
})
