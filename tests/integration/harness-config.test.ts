import assert from 'node:assert/strict'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createFixture } from '../fixture-template.js'
import {
  enabledHosts,
  harnessConfigName,
  harnessPathPrefix,
  isDetachedInstallation,
  isEmbeddedInstallation,
  isTargetInstallation,
  loadProjectConfig,
  panCommand,
  readProjectConfig,
  readInstallationIdentity,
  isSelfDevelopmentInstallation,
  resolveHandoffConfig,
} from '../../src/lib/project-config.js'
import { loadPipelineConfig } from '../../src/lib/pipeline-config.js'
import { loadOperatorInvolvementFile } from '../../src/lib/operator-involvement.js'
import { findProjectRoot } from '../../src/lib/io.js'
import { testScratchRoot } from '../../src/lib/test-scratch.js'
import { createTestTempDirectory } from '../temp.js'

function useLegacyConfigName(root: string): void {
  renameSync(path.join(root, 'config.json'), path.join(root, 'project.json'))
}

function scratchRoot(): string {
  return createTestTempDirectory('pancreator-harness-config-')
}

function minimalConfigRoot(overrides: Record<string, unknown>): string {
  const root = scratchRoot()

  writeFileSync(
    path.join(root, 'config.json'),
    `${JSON.stringify({ schema_version: 1, ...overrides }, null, 2)}\n`,
  )

  return root
}

test('harnessConfigName returns null when no configuration exists', () => {
  const root = scratchRoot()

  assert.equal(harnessConfigName(root), null)
  assert.equal(readProjectConfig(root), null)
})

test('config_overrides.json overrides project preferences without touching config.json', () => {
  const root = createFixture()

  const checkedInBefore = JSON.parse(
    readFileSync(path.join(root, 'config.json'), 'utf8'),
  ) as { stage_liveness_ms?: number }

  writeFileSync(
    path.join(root, 'config_overrides.json'),
    JSON.stringify({ stage_liveness_ms: 123_456 }),
  )

  assert.equal(loadProjectConfig(root).stage_liveness_ms, 123_456)
  assert.equal(
    loadOperatorInvolvementFile(root).active,
    'standard',
    'an involvement preference the local file does not name is unchanged',
  )

  // The local file can also select the active involvement profile.
  writeFileSync(
    path.join(root, 'config_overrides.json'),
    JSON.stringify({
      stage_liveness_ms: 123_456,
      operator_involvement: { active: 'hands-off' },
    }),
  )

  const involvement = loadOperatorInvolvementFile(root)

  assert.equal(involvement.active, 'hands-off')
  assert.equal(
    involvement.profiles['hands-off']?.gates?.['planning/plan'],
    'supervisor',
  )

  const checkedInAfter = JSON.parse(
    readFileSync(path.join(root, 'config.json'), 'utf8'),
  ) as { stage_liveness_ms?: number }

  assert.equal(
    checkedInAfter.stage_liveness_ms,
    checkedInBefore.stage_liveness_ms,
  )

  // Machine-specific blocks live in config_overrides.json without mutating config.json.
  const customScratch = path.join(root, 'custom-scratch')
  writeFileSync(
    path.join(root, 'config_overrides.json'),
    JSON.stringify({
      hosts: ['cursor', 'vscode'],
      test_scratch: { root: customScratch },
      handoff: { model: 'Custom Handoff', effort: 'Low' },
    }),
  )

  assert.deepEqual(enabledHosts(root), ['cursor', 'vscode'])
  assert.ok(testScratchRoot(root).startsWith(customScratch))
  assert.deepEqual(resolveHandoffConfig(loadProjectConfig(root), {}), {
    model: 'Custom Handoff',
    effort: 'Low',
  })

  const overridesSchema = JSON.parse(
    readFileSync(
      path.resolve(
        process.cwd(),
        'library/schemas/config-overrides.schema.json',
      ),
      'utf8',
    ),
  ) as { properties?: Record<string, unknown> }

  for (const key of [
    'hosts',
    'test_scratch',
    'handoff',
    'installations',
    'spend',
  ]) {
    assert.ok(
      overridesSchema.properties !== undefined &&
        key in overridesSchema.properties,
      `config-overrides.schema.json should document '${key}'`,
    )
  }
})

test('loadProjectConfig reads an unmigrated installation', () => {
  const root = createFixture()
  const expected = loadProjectConfig(root)

  assert.equal(loadPipelineConfig(root).path, 'config.json')

  useLegacyConfigName(root)

  assert.deepEqual(loadProjectConfig(root), expected)
  assert.equal(harnessConfigName(root), 'project.json')
  assert.equal(loadPipelineConfig(root).path, 'project.json')
})

test('config.json wins when both names are present', () => {
  const root = createFixture()

  // A refresh has landed the new name but a stale legacy file is still on
  // disk; reads MUST NOT regress to the superseded configuration.
  const current = loadProjectConfig(root)

  writeFileSync(
    path.join(root, 'project.json'),
    `${JSON.stringify({ schema_version: 1, state_root: 'stale' }, null, 2)}\n`,
  )

  assert.equal(harnessConfigName(root), 'config.json')
  assert.deepEqual(loadProjectConfig(root), current)
  assert.notEqual(loadProjectConfig(root).state_root, 'stale')
})

test('detached installation addresses the harness by absolute path', () => {
  // Every assertion reads config.json alone, as the embedded sibling below
  // already does, so the case writes a minimal config instead of cloning the
  // fixture template and rewriting its configuration.
  const workspace = createTestTempDirectory('pancreator-target-')

  try {
    const root = minimalConfigRoot({
      installation_mode: 'detached',
      workspace_root: workspace,
    })

    assert.equal(harnessPathPrefix(root), root)
    assert.equal(panCommand(root), path.join(root, 'bin', 'pan'))
    assert.equal(isDetachedInstallation(root), true)
    assert.equal(isTargetInstallation(root), true)
    assert.equal(isEmbeddedInstallation(root), false)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('embedded installation keeps the relative harness prefix', () => {
  const root = minimalConfigRoot({
    installation_mode: 'embedded',
    workspace_root: '..',
  })

  assert.equal(harnessPathPrefix(root), '.pancreator')
  assert.equal(panCommand(root), './.pancreator/bin/pan')
  assert.equal(isTargetInstallation(root), true)
})

test('detached installation rejects a relative workspace root', () => {
  const root = minimalConfigRoot({
    installation_mode: 'detached',
    workspace_root: '..',
  })

  assert.throws(
    () => loadProjectConfig(root),
    /workspace_root MUST be an absolute path for a detached installation/u,
  )

  const unknown = minimalConfigRoot({ installation_mode: 'nonsense' })

  assert.throws(
    () => loadProjectConfig(unknown),
    /installation_mode MUST be self_development, embedded, or detached/u,
  )
})

test('PANCREATOR_ROOT locates a harness outside the working directory', () => {
  const root = createTestTempDirectory('pancreator-root-')
  const elsewhere = createTestTempDirectory('pancreator-cwd-')
  const previous = process.env.PANCREATOR_ROOT

  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'pancreator-v2-prototype' }),
  )

  try {
    // Walking up from an unrelated directory can never reach a detached
    // harness, so the explicit override is the only way to find it. When
    // scratch lives inside this checkout the walk finds the checkout. When
    // config.json test_scratch.root moves scratch outside, the walk finds
    // nothing and throws. Either result is not the fixture.
    let walked: string | null = null

    try {
      walked = findProjectRoot(elsewhere)
    } catch {
      walked = null
    }

    assert.notEqual(walked, root)

    process.env.PANCREATOR_ROOT = root

    assert.equal(findProjectRoot(elsewhere), root)
  } finally {
    if (previous === undefined) {
      delete process.env.PANCREATOR_ROOT
    } else {
      process.env.PANCREATOR_ROOT = previous
    }
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('PANCREATOR_ROOT rejects a directory that is not a harness', () => {
  const elsewhere = createTestTempDirectory('pancreator-cwd-')
  const previous = process.env.PANCREATOR_ROOT

  try {
    process.env.PANCREATOR_ROOT = elsewhere

    assert.throws(
      () => findProjectRoot(elsewhere),
      /is not a Pancreator installation/u,
    )
  } finally {
    if (previous === undefined) {
      delete process.env.PANCREATOR_ROOT
    } else {
      process.env.PANCREATOR_ROOT = previous
    }
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('installation readers agree on missing source mode and reject unresolved target identity', () => {
  const source = minimalConfigRoot({ workspace_root: '.' })
  assert.equal(loadProjectConfig(source).installation_mode, 'self_development')
  assert.equal(
    readInstallationIdentity(source)?.installation_mode,
    'self_development',
  )
  assert.equal(isSelfDevelopmentInstallation(source), true)
  const external = minimalConfigRoot({ workspace_root: source })
  assert.equal(readInstallationIdentity(external)?.installation_mode, null)
  assert.throws(
    () => loadProjectConfig(external),
    /installation identity is unresolved/u,
  )
  const conflict = minimalConfigRoot({
    installation_mode: 'self_development',
    workspace_root: source,
  })
  assert.equal(readInstallationIdentity(conflict)?.installation_mode, null)
  assert.throws(
    () => loadProjectConfig(conflict),
    /installation identity is unresolved/u,
  )
})
