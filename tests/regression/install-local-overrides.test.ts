import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createTestTempDirectory } from '../temp.js'

const root = process.cwd()

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function writeProject(source: string, destination: string): void {
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'bin/install-support'),
      'write-project',
      '--source',
      source,
      '--destination',
      destination,
      '--workspace-id',
      'target',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  )

  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
}

test('a local embedded install seeds overrides and a refresh keeps target edits', () => {
  const source = createTestTempDirectory('local-override-source-')
  const target = createTestTempDirectory('local-override-target-')

  const sourceConfig = path.join(source, 'config.json')
  const sourceOverrides = path.join(source, 'config_overrides.json')
  const targetConfig = path.join(target, 'config.json')
  const targetOverrides = path.join(target, 'config_overrides.json')

  const local = {
    installation_mode: 'self_development',
    workspace_root: '/source-only',
    active_config: 'local',
    defaults: { coder: 'cursor:local-model' },
    configs: { local: { planner: 'cursor:local-planner' } },
  }
  const starter = JSON.parse(
    readFileSync(
      path.join(root, 'library/templates/config-overrides.json'),
      'utf8',
    ),
  ) as { defaults: Record<string, string> }

  writeJson(sourceConfig, {
    active_config: 'default',
    configs: { default: {} },
  })
  writeJson(sourceOverrides, local)
  const localBytes = readFileSync(sourceOverrides, 'utf8')
  writeProject(sourceConfig, targetConfig)
  const fresh = JSON.parse(readFileSync(targetOverrides, 'utf8')) as unknown
  assert.deepEqual(fresh, {
    ...starter,
    installation_mode: 'embedded',
    active_config: 'local',
    defaults: { ...starter.defaults, ...local.defaults },
    configs: local.configs,
  })

  writeJson(targetOverrides, {
    installation_mode: 'embedded',
    defaults: starter.defaults,
    configs: { local: { planner: 'cursor:target-planner' } },
  })
  writeProject(sourceConfig, targetConfig)
  const refreshed = JSON.parse(
    readFileSync(targetOverrides, 'utf8'),
  ) as typeof fresh
  assert.deepEqual(refreshed, {
    ...starter,
    installation_mode: 'embedded',
    defaults: { ...starter.defaults, ...local.defaults },
    configs: { local: { planner: 'cursor:target-planner' } },
  })
  assert.equal(readFileSync(sourceOverrides, 'utf8'), localBytes)
})
