import assert from 'node:assert/strict'
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { parsePersonaMapping } from '../../src/lib/executors/mapping.js'
import { loadPipelineConfig } from '../../src/lib/pipeline-config.js'
import {
  cloneInstalledProject,
  createReleaseFixture,
  namedConfigPersona,
  readJson,
  run,
  runInstaller,
} from './install-helpers.js'

test('embedded installer migrates a legacy project.json to config.json', () => {
  const project = cloneInstalledProject()
  const source = createReleaseFixture()
  const customCoderModel = 'operator-legacy-coder-model[fast=false]'

  const pancreatorDir = path.join(project, '.pancreator')
  const configPath = path.join(pancreatorDir, 'config.json')
  const legacyPath = path.join(pancreatorDir, 'project.json')

  try {
    const config = readJson<{
      active_config: string
      configs: Record<string, Record<string, unknown>>
    }>(configPath)

    // A legacy install predates local model overrides.
    writeFileSync(
      path.join(pancreatorDir, 'config_overrides.json'),
      JSON.stringify({ installation_mode: 'embedded' }),
    )
    config.active_config = 'auto'
    const auto = config.configs.auto as Record<string, unknown>
    auto.coder = customCoderModel
    writeFileSync(legacyPath, `${JSON.stringify(config, null, 2)}\n`)
    rmSync(configPath)

    writeFileSync(
      path.join(source, 'config_overrides.json'),
      JSON.stringify({
        configs: { auto: { personas: { coder: 'source-coder' } } },
      }),
    )
    const result = runInstaller(project, ['--pancreator-root', source, '--yes'])

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Migrated harness configuration/)

    assert.equal(existsSync(configPath), true)
    assert.equal(existsSync(legacyPath), false)

    const migrated = readJson<{
      active_config: string
      installation_mode: string
      configs: Record<string, Record<string, unknown>>
    }>(configPath)

    assert.equal(migrated.active_config, 'auto')
    assert.equal(migrated.installation_mode, undefined)
    assert.notEqual(
      namedConfigPersona(
        migrated.configs.auto as Record<string, unknown>,
        'coder',
      ),
      customCoderModel,
    )

    const destOverrides = readJson<{
      installation_mode: string
      configs?: Record<string, Record<string, unknown>>
    }>(path.join(pancreatorDir, 'config_overrides.json'))

    assert.equal(destOverrides.installation_mode, 'embedded')
    assert.equal(
      namedConfigPersona(destOverrides.configs?.auto, 'coder'),
      customCoderModel,
    )

    // The projected agent carries the migrated mapping, which proves the
    // migration runs before persona projection.
    const coderAgent = readFileSync(
      path.join(project, '.cursor', 'agents', 'pan-coder.md'),
      'utf8',
    )

    assert.ok(coderAgent.includes(`model: ${customCoderModel}`))
  } finally {
    rmSync(source, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  }
})

test('embedded installer refresh clears superseded legacy state in one pass', () => {
  const project = cloneInstalledProject()
  const source = createReleaseFixture()

  const pancreatorDir = path.join(project, '.pancreator')
  const configJsonPath = path.join(pancreatorDir, 'config.json')
  const legacyProjectJsonPath = path.join(pancreatorDir, 'project.json')

  const currentPrimer = path.join(
    pancreatorDir,
    'docs',
    'target-repo-primer.md',
  )
  const legacyPrimer = path.join(
    pancreatorDir,
    'runtime',
    'target-repo-primer.md',
  )
  const checksPath = path.join(
    pancreatorDir,
    'runtime',
    'repository-checks.json',
  )

  const activeConfigName = 'auto'
  const restoredPersona = 'planner'
  const inheritedPersona = 'meta-orchestrator'

  try {
    // Give the shipped planner a distinct alias, so compaction against the
    // default cannot make the restoration assertion vacuous.
    const sourceConfigPath = path.join(source, 'config.json')
    const sourceConfig = readJson<{
      configs: Record<string, Record<string, unknown>>
    }>(sourceConfigPath)
    sourceConfig.configs[activeConfigName][restoredPersona] = 'cursor:advanced'
    writeFileSync(sourceConfigPath, JSON.stringify(sourceConfig))
    const starter = readJson<{ defaults: Record<string, string> }>(
      path.join(source, 'library/templates/config-overrides.json'),
    )
    // Isolate the shipped aliases from the developer's private model choices.
    writeFileSync(
      path.join(source, 'config_overrides.json'),
      JSON.stringify({
        model_config: { cursor: { advanced: 'cursor:fixture-advanced' } },
      }),
    )
    writeFileSync(
      path.join(pancreatorDir, 'config_overrides.json'),
      JSON.stringify({ installation_mode: 'embedded' }),
    )

    writeFileSync(
      legacyProjectJsonPath,
      '{"schema_version":1,"active_config":"stale"}\n',
    )

    rmSync(currentPrimer)
    writeFileSync(legacyPrimer, 'legacy generated primer\n')

    // The generated fast profile duplicates full apart from whitespace, so
    // the refresh MUST disable it.
    writeFileSync(
      checksPath,
      `${JSON.stringify(
        {
          schema_version: 1,
          profiles: {
            fast: {
              description: 'incorrect generated fast profile',
              probes: ['node --version'],
              commands: ['node -e "process.exit(0)"'],
            },
            full: {
              description: 'complete suite',
              probes: ['node --version'],
              commands: ['node   -e   "process.exit(0)"'],
            },
          },
        },
        null,
        2,
      )}\n`,
    )

    // The active configuration restates one inherited default to compact,
    // deletes one shipped alias to restore, and carries one operator model
    // to preserve.
    const config = readJson<{
      active_config: string
      configs: Record<string, Record<string, unknown>>
    }>(configJsonPath)
    const activeConfig = config.configs[activeConfigName] as Record<
      string,
      unknown
    >

    const inheritedMapping = starter.defaults[inheritedPersona]

    assert.ok(inheritedMapping)

    const customReviewerModel = 'operator-custom-reviewer[fast=false]'

    config.active_config = activeConfigName
    activeConfig.reviewer = customReviewerModel
    activeConfig[inheritedPersona] = inheritedMapping
    // The release ships the tracked alias for this persona, so deleting it
    // here is what the installation has to restore.
    delete activeConfig[restoredPersona]
    config.configs[activeConfigName] = {
      ...(typeof activeConfig.summary === 'string'
        ? { summary: activeConfig.summary }
        : {}),
      personas: Object.fromEntries(
        Object.entries(activeConfig).filter(
          ([key]) => key !== 'summary' && key !== 'personas',
        ),
      ),
    }
    writeFileSync(configJsonPath, `${JSON.stringify(config, null, 2)}\n`)

    const result = run(path.join(source, 'bin', 'install'), [
      '--target',
      project,
      '--skip-dependencies',
      '--skip-shell-alias',
      '--yes',
    ])

    assert.equal(result.status, 0, result.stderr)

    assert.equal(existsSync(legacyProjectJsonPath), false)

    const configBackupRoot = path.join(pancreatorDir, 'backups', 'config')
    const stamps = readdirSync(configBackupRoot)

    assert.equal(stamps.length, 1)
    assert.equal(
      existsSync(path.join(configBackupRoot, stamps[0], 'project.json')),
      true,
    )

    assert.equal(
      readFileSync(currentPrimer, 'utf8'),
      'legacy generated primer\n',
    )
    assert.equal(existsSync(legacyPrimer), false)

    const migrated = readJson<{
      profiles: Record<string, { commands: string[]; probes: string[] }>
      $operator?: { migration_notes?: string[] }
    }>(checksPath)

    assert.deepEqual(migrated.profiles.fast?.commands, [])
    assert.deepEqual(migrated.profiles.fast?.probes, [])
    assert.deepEqual(migrated.profiles.full?.commands, [
      'node   -e   "process.exit(0)"',
    ])
    assert.deepEqual(migrated.profiles.secondary?.commands, [])
    assert.match(
      migrated.$operator?.migration_notes?.join('\n') ?? '',
      /distinct default\/primary suite/u,
    )

    const checksBackupRoot = path.join(
      pancreatorDir,
      'backups',
      'repository-checks',
    )

    assert.equal(readdirSync(checksBackupRoot).length, 1)
    assert.match(
      readFileSync(
        path.join(checksBackupRoot, readdirSync(checksBackupRoot)[0]),
        'utf8',
      ),
      /incorrect generated fast profile/u,
    )

    const refreshed = readJson<{
      active_config: string
      configs: Record<string, Record<string, unknown>>
    }>(configJsonPath)
    const active = refreshed.configs[activeConfigName]

    const destOverrides = readJson<{
      defaults?: Record<string, string>
      configs?: Record<string, Record<string, unknown>>
    }>(path.join(pancreatorDir, 'config_overrides.json'))

    assert.equal(refreshed.active_config, activeConfigName)
    assert.equal(active.personas, undefined)
    assert.notEqual(active.reviewer, customReviewerModel)
    assert.equal(
      namedConfigPersona(destOverrides.configs?.[activeConfigName], 'reviewer'),
      customReviewerModel,
    )
    assert.equal(active[inheritedPersona], undefined)
    assert.equal(
      namedConfigPersona(
        destOverrides.configs?.[activeConfigName],
        restoredPersona,
      ),
      undefined,
    )
    assert.equal(destOverrides.defaults?.[inheritedPersona], inheritedMapping)
    assert.equal(
      namedConfigPersona(
        destOverrides.configs?.[activeConfigName],
        inheritedPersona,
      ),
      undefined,
    )
    assert.ok(
      readFileSync(
        path.join(project, '.cursor', 'agents', 'pan-reviewer.md'),
        'utf8',
      ).includes(`model: ${customReviewerModel}`),
    )

    const resolved = loadPipelineConfig(pancreatorDir).config.personas
    const shippedConfig = readJson<{
      configs: Record<string, Record<string, unknown>>
    }>(path.join(source, 'config.json'))
    const shippedPlanner = namedConfigPersona(
      shippedConfig.configs[activeConfigName],
      restoredPersona,
    )
    assert.ok(shippedPlanner, 'fixture must ship an explicit planner mapping')
    assert.equal(namedConfigPersona(active, restoredPersona), shippedPlanner)
    assert.equal(
      resolved[restoredPersona],
      loadPipelineConfig(pancreatorDir, activeConfigName).file.model_config
        .cursor?.advanced,
    )

    const inheritedModel = parsePersonaMapping(
      resolved[inheritedPersona],
      inheritedPersona,
    ).model_spec

    assert.ok(
      readFileSync(
        path.join(project, '.cursor', 'agents', `pan-${inheritedPersona}.md`),
        'utf8',
      ).includes(`model: ${inheritedModel}`),
    )
  } finally {
    rmSync(project, { recursive: true, force: true })
    rmSync(source, { recursive: true, force: true })
  }
})
