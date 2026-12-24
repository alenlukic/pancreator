import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestTempDirectory } from '../temp.js'
import {
  goalCheckEvidence,
  resolveGoalObligations,
} from '../../src/lib/goals/checks.js'
import { captureGoalSnapshot } from '../../src/lib/goals/inputs.js'
import type { GoalObligation } from '../../src/lib/goals/types.js'
import { sha256 } from '../../src/lib/io.js'
import { runRepositoryCheck } from '../../src/lib/repository-checks/runner.js'

const check: GoalObligation = {
  id: 'check',
  criterionId: 'C1',
  kind: 'check',
  requirement: 'fast',
  source: 'repository policy',
  after: [],
}

test('resolve binding obligations from observed facts independently of route', () => {
  const review: GoalObligation = {
    ...check,
    id: 'review',
    kind: 'review',
    requirement: 'review',
  }
  const step: GoalObligation = {
    ...check,
    id: 'step',
    kind: 'step',
    requirement: 'implement',
  }
  const rules = [
    { obligation: check },
    { obligation: review, trigger: 'required-review' },
  ]
  assert.deepEqual(resolveGoalObligations(rules, []), [check])
  assert.deepEqual(resolveGoalObligations(rules, ['required-review']), [
    check,
    review,
  ])
  assert.deepEqual(resolveGoalObligations(rules, ['required-review'], [step]), [
    check,
    review,
    step,
  ])
  assert.throws(
    () =>
      resolveGoalObligations(rules, [], [{ ...check, requirement: 'weaker' }]),
    /Conflicting obligation/u,
  )
})

test('actual runner coverage and exact dirty inputs bind check evidence; green TAP errors do not pass', (t) => {
  const root = realpathSync(createTestTempDirectory('goal-checks-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({
      schema_version: 1,
      installation_mode: 'self_development',
      workspace_root: '.',
      workspace_id: 'fixture',
    }),
  )
  writeFileSync(path.join(root, 'source.txt'), 'original')
  mkdirSync(path.join(root, 'runtime'))
  const manifest = path.join(root, 'runtime', 'repository-checks.json')
  const setProfile = (commands: string[]) =>
    writeFileSync(
      manifest,
      JSON.stringify({
        schema_version: 1,
        profiles: { fast: { probes: [], commands } },
      }),
    )
  setProfile(['printf "ok 1 - first\\n"', 'printf "ok 2 - second\\n"'])
  git('add', 'config.json', 'source.txt')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'fixture',
  )
  const parent = path.join(root, 'runtime', 'parent.md')
  writeFileSync(parent, 'parent')
  const snap = () => captureGoalSnapshot(root, root, 'fixture', { parent })
  const identity = {
    id: 'proof',
    criterionId: 'C1',
    assignmentId: 'assignment',
    attemptId: 'attempt',
    producer: { id: 'harness', role: 'harness' as const },
    criterionDigest: sha256('criterion'),
  }
  const resultPath = path.join(root, 'runtime', 'result.json')
  const execute = () => runRepositoryCheck(root, 'fast', { workspace: root })

  const before = snap()
  const result = execute()
  assert.equal(result.status, 'passed')
  writeFileSync(resultPath, JSON.stringify(result))
  assert.equal(
    goalCheckEvidence(identity, check, root, before, snap(), resultPath, [])
      .result,
    'pass',
  )
  writeFileSync(
    resultPath,
    JSON.stringify({ ...result, results: result.results.slice(0, 1) }),
  )
  assert.equal(
    goalCheckEvidence(identity, check, root, before, snap(), resultPath, [])
      .result,
    'gap',
  )
  writeFileSync(
    resultPath,
    JSON.stringify({ ...result, workspace_root: '/wrong-root' }),
  )
  assert.equal(
    goalCheckEvidence(identity, check, root, before, snap(), resultPath, [])
      .result,
    'gap',
  )
  writeFileSync(resultPath, JSON.stringify(result))
  writeFileSync(path.join(root, 'source.txt'), 'dirty')
  assert.equal(
    goalCheckEvidence(identity, check, root, before, snap(), resultPath, [])
      .result,
    'gap',
  )
  const dirty = snap()
  writeFileSync(path.join(root, 'source.txt'), 'dirty again')
  assert.notEqual(snap().fingerprint, dirty.fingerprint)
  setProfile(['printf "not ok 1 - real failure\\n"'])
  const greenBefore = snap()
  const green = execute()
  assert.equal(green.status, 'passed')
  writeFileSync(resultPath, JSON.stringify(green))
  const proof = goalCheckEvidence(
    identity,
    check,
    root,
    greenBefore,
    snap(),
    resultPath,
    [],
  )
  assert.equal(proof.result, 'fail')
  assert.equal(proof.exitCode, 0)
  assert.deepEqual(proof.structuredErrors, ['real failure'])
  writeFileSync(
    resultPath,
    JSON.stringify({
      ...green,
      results: green.results.map((entry) => ({
        ...entry,
        stdout: '[output truncated by Pancreator]',
      })),
    }),
  )
  assert.equal(
    goalCheckEvidence(
      identity,
      check,
      root,
      greenBefore,
      snap(),
      resultPath,
      [],
    ).result,
    'gap',
  )
  writeFileSync(resultPath, JSON.stringify(green))
  writeFileSync(manifest, '{invalid')
  assert.equal(
    goalCheckEvidence(
      identity,
      check,
      root,
      greenBefore,
      snap(),
      resultPath,
      [],
    ).result,
    'gap',
  )
  setProfile(['printf "not ok 1 - real failure\\n"'])
  writeFileSync(parent, 'changed parent')
  assert.notEqual(snap().inputs.parent, greenBefore.inputs.parent)

  if (process.platform !== 'win32') {
    // A helper shutting down just after its parent can still emit a failure.
    setProfile(['(sleep 0.04; echo "not ok 1 - late failure") &', 'echo next'])
    const drainingBefore = snap()
    const drained = runRepositoryCheck(root, 'fast', {
      workspace: root,
      require_settled: true,
    })
    assert.equal(drained.status, 'passed')
    assert.equal(drained.results.length, 2)
    writeFileSync(resultPath, JSON.stringify(drained))
    const late = goalCheckEvidence(
      identity,
      check,
      root,
      drainingBefore,
      snap(),
      resultPath,
      [],
    )
    assert.equal(late.result, 'fail')
    assert.deepEqual(late.structuredErrors, ['late failure'])

    setProfile(['node -e "setTimeout(() => {}, 500)" &', 'echo unexpected'])
    const pendingBefore = snap()
    const pending = runRepositoryCheck(root, 'fast', {
      workspace: root,
      require_settled: true,
    })
    assert.equal(pending.status, 'failed')
    assert.equal(pending.results.length, 1)
    assert.equal(pending.results[0]?.process_group_unsettled, true)
    assert.ok(pending.results[0]?.process_group_id)
    writeFileSync(resultPath, JSON.stringify(pending))
    const gap = goalCheckEvidence(
      identity,
      check,
      root,
      pendingBefore,
      snap(),
      resultPath,
      [],
    )
    assert.equal(gap.result, 'gap')
    assert.match(gap.explanation, /process group \d+ did not settle/u)
    assert.doesNotMatch(gap.explanation, /incomplete: current/u)
  }
})
