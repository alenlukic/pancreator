import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  BUILT_IN_VERIFICATION_LEVELS,
  DEFAULT_VERIFICATION_LEVEL,
  disabledEvidenceProducers,
  effectiveRepositoryCheckProfile,
  parseVerification,
  resolveVerification,
} from '../../src/lib/verification.js'
import { sharedFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'

test('a config without a verification block gets the built-in levels and the light default', () => {
  const file = parseVerification({})

  assert.equal(file.active, DEFAULT_VERIFICATION_LEVEL)
  assert.equal(file.active, 'light')
  assert.deepEqual(
    Object.keys(file.levels).sort(),
    Object.keys(BUILT_IN_VERIFICATION_LEVELS).sort(),
  )
})

test('the full profile runs only at the ship release gate under every built-in level', () => {
  assert.deepEqual(BUILT_IN_VERIFICATION_LEVELS.light.gates, {
    'test.full_suite': 'full',
    'verify.full_suite': false,
    'remediate.full_suite': false,
    'ship.full_suite': 'full',
  })
  // minimal also skips the impacted integration interior gate, so its loops
  // gate on static and fast checks alone.
  assert.deepEqual(BUILT_IN_VERIFICATION_LEVELS.minimal.gates, {
    'implement.impacted_integration': false,
    'test.full_suite': false,
    'verify.full_suite': false,
    'remediate.full_suite': false,
    'ship.full_suite': false,
  })
  // thorough keeps the workflow-declared ship release gate and, like light,
  // disables the verify and remediate full gates a stale workflow may declare.
  assert.deepEqual(BUILT_IN_VERIFICATION_LEVELS.thorough.gates, {
    'verify.full_suite': false,
    'remediate.full_suite': false,
  })

  const fullGate = (id: string) => ({
    id,
    command: 'pan repository-check full',
  })

  for (const [name, level] of Object.entries(BUILT_IN_VERIFICATION_LEVELS)) {
    const resolved = { level: name, summary: '', gates: level.gates }

    // No built-in level lets verify or remediate run full.
    for (const criterionId of ['verify.full_suite', 'remediate.full_suite']) {
      assert.deepEqual(
        effectiveRepositoryCheckProfile(resolved, fullGate(criterionId)),
        { profile: null, skipped: true },
        `${name} must skip ${criterionId}`,
      )
    }

    for (const [criterionId, profile] of Object.entries(level.gates)) {
      assert.ok(
        criterionId.endsWith('.full_suite') ||
          criterionId === 'implement.impacted_integration',
      )
      assert.notEqual(profile, 'fast')
    }
  }

  // The ship release gate runs full under light and thorough, never minimal.
  for (const name of ['light', 'thorough']) {
    assert.deepEqual(
      effectiveRepositoryCheckProfile(
        {
          level: name,
          summary: '',
          gates: BUILT_IN_VERIFICATION_LEVELS[name].gates,
        },
        fullGate('ship.full_suite'),
      ),
      { profile: 'full', skipped: false },
    )
  }

  assert.deepEqual(
    effectiveRepositoryCheckProfile(
      {
        level: 'minimal',
        summary: '',
        gates: BUILT_IN_VERIFICATION_LEVELS.minimal.gates,
      },
      fullGate('ship.full_suite'),
    ),
    { profile: null, skipped: true },
  )
})

test('operator levels merge over the built-ins and can change the active level', () => {
  const file = parseVerification({
    verification: {
      active: 'ci-mirror',
      levels: {
        'ci-mirror': {
          summary: 'Mirror the CI gate exactly.',
          gates: { 'test.full_suite': 'secondary' },
        },
        light: {
          summary: 'Retuned light.',
          gates: { 'test.full_suite': false },
        },
      },
    },
  })

  assert.equal(file.active, 'ci-mirror')
  assert.deepEqual(file.levels['ci-mirror'].gates, {
    'test.full_suite': 'secondary',
  })
  assert.deepEqual(file.levels.light.gates, { 'test.full_suite': false })
  assert.ok(file.levels.minimal)
  assert.ok(file.levels.thorough)
})

test('a gate value that is neither a profile name nor false is rejected', () => {
  assert.throws(
    () =>
      parseVerification({
        verification: {
          levels: {
            broken: { summary: 'x', gates: { 'test.full_suite': 7 } },
          },
        },
      }),
    /MUST name a repository-check profile or be false/u,
  )

  assert.throws(
    () => parseVerification({ verification: { active: 'exhaustive' } }),
    /not a defined verification level/u,
  )
})

test('resolveVerification snapshots the named level from config.json', () => {
  const root = createTestTempDirectory('pan-verification-')

  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ schema_version: 1, verification: { active: 'minimal' } }),
  )

  const active = resolveVerification(root)

  assert.equal(active.level, 'minimal')
  assert.deepEqual(active.gates, {
    'implement.impacted_integration': false,
    'test.full_suite': false,
    'verify.full_suite': false,
    'remediate.full_suite': false,
    'ship.full_suite': false,
  })

  const named = resolveVerification(root, 'thorough')

  assert.equal(named.level, 'thorough')
  assert.deepEqual(named.gates, {
    'verify.full_suite': false,
    'remediate.full_suite': false,
  })

  assert.throws(() => resolveVerification(root, 'nope'), /not defined/u)
})

test('the self-development installation gates ship on impacted-release, never full', () => {
  const root = sharedFixture()

  for (const name of ['light', 'thorough']) {
    assert.equal(
      resolveVerification(root, name).gates['ship.full_suite'],
      'impacted-release',
    )
  }

  assert.equal(
    resolveVerification(root, 'light').gates['test.full_suite'],
    'full',
  )
  assert.equal(
    resolveVerification(root, 'minimal').gates['ship.full_suite'],
    false,
  )

  const target = createTestTempDirectory('pan-verification-target-')

  writeFileSync(
    path.join(target, 'config.json'),
    JSON.stringify({ schema_version: 1, installation_mode: 'embedded' }),
  )

  assert.equal(
    resolveVerification(target, 'light').gates['ship.full_suite'],
    'full',
  )
  assert.equal(
    resolveVerification(target, 'thorough').gates['ship.full_suite'],
    undefined,
  )
})

test('effectiveRepositoryCheckProfile applies the level remap only to repository-check gates', () => {
  const light = {
    level: 'light',
    summary: '',
    gates: {
      'test.full_suite': 'fast',
      'implement.lint': false,
    } as Record<string, string | false>,
  }

  // Remapped gate runs the level's profile.
  assert.deepEqual(
    effectiveRepositoryCheckProfile(light, {
      id: 'test.full_suite',
      command: 'pan repository-check full',
    }),
    { profile: 'fast', skipped: false },
  )

  // A gate the level does not name keeps its workflow-declared profile.
  assert.deepEqual(
    effectiveRepositoryCheckProfile(light, {
      id: 'implement.unit_tests',
      command: 'pan repository-check fast',
    }),
    { profile: 'fast', skipped: false },
  )

  // false skips the gate.
  assert.deepEqual(
    effectiveRepositoryCheckProfile(light, {
      id: 'implement.lint',
      command: 'pan repository-check static',
    }),
    { profile: null, skipped: true },
  )

  // A non-repository-check shell criterion is never remapped or skipped.
  assert.deepEqual(
    effectiveRepositoryCheckProfile(light, {
      id: 'test.full_suite',
      command: 'npm test',
    }),
    { profile: null, skipped: false },
  )

  // A run without a snapshot keeps workflow-declared behavior.
  assert.deepEqual(
    effectiveRepositoryCheckProfile(undefined, {
      id: 'test.full_suite',
      command: 'pan repository-check full',
    }),
    { profile: 'full', skipped: false },
  )
})

// AC-013. A level that turns a gate off strands every ratified criterion whose
// verification method that gate produced. Without the report, the loss surfaces
// only at the later gate that asks for the evidence, long past the point where
// the operator could have chosen a different level.
test('a level change reports the ratified criteria whose evidence producer it disables', () => {
  const root = createTestTempDirectory('pan-verification-consequence-')

  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ schema_version: 1 }),
  )

  const light = resolveVerification(root, 'light')
  const minimal = resolveVerification(root, 'minimal')
  const criteria = [
    { id: 'AC-001', verification: 'The full profile passes on the branch.' },
    { id: 'AC-002', verification: 'A reviewer reads the diff.' },
  ]

  assert.deepEqual(disabledEvidenceProducers(criteria, light, minimal), [
    {
      criterion_id: 'AC-001',
      profile: 'full',
      gate: 'test.full_suite',
      verification: 'The full profile passes on the branch.',
    },
  ])

  // Raising the level strands nothing, and a gate the current level already
  // disabled was never producing that evidence to begin with.
  assert.deepEqual(disabledEvidenceProducers(criteria, minimal, light), [])
  assert.deepEqual(disabledEvidenceProducers(criteria, minimal, minimal), [])
})
