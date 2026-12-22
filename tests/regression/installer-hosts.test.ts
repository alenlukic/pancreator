import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  projectCursorContent,
  shellQuoteCommandPath,
  renderPolicyCursorRule,
} from '../../src/lib/cursor-content.js'
import {
  hostToolTranslations,
  loadHostToolRegistry,
} from '../../src/lib/host-tools.js'
import { loadPolicyCatalog } from '../../src/lib/policies.js'
import {
  renderClaudeAgent,
  renderCodexAgent,
  renderCommandSkill,
  renderVscodeAgent,
  renderVscodeInstructions,
  translateHostToolNames,
} from '../../src/lib/projection/host-content.js'
import { createFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'

const INSTALL_SUPPORT = path.join(process.cwd(), 'bin', 'install-support')
const VSCODE_TARGET = '.github/instructions/pan-fixture.instructions.md'

function installSupport(args: string[]): void {
  const result = spawnSync(process.execPath, [INSTALL_SUPPORT, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  })

  assert.equal(result.status, 0, result.stderr)
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

test('the installer projects a host-bound target only for enabled hosts and removes it on disable', () => {
  const source = createFixture()
  const work = createTestTempDirectory('pancreator-installer-hosts-')

  const target = path.join(work, 'target')
  const config = path.join(work, 'config.json')
  const marker = path.join(work, 'cursor-manifest.json')
  const manifestPath = path.join(
    source,
    'governance',
    'registries',
    'projection_manifest.json',
  )

  const manifest = readJson(manifestPath)

  ;(manifest.projections as unknown[]).push({
    id: 'vscode-fixture-instructions',
    host: 'vscode',
    format_difference: 'fixture',
    source: 'library/cursor/rules/pancreator-embedded.mdc',
    target: VSCODE_TARGET,
    installation_modes: ['embedded'],
    generated_fields: [],
    transforms: ['installation-paths'],
  })
  writeFileSync(manifestPath, JSON.stringify(manifest))
  mkdirSync(target, { recursive: true })

  const project = (hosts: string[] | undefined, previous: boolean) => {
    const value = readJson(path.join(source, 'config.json'))

    if (hosts === undefined) {
      delete value.hosts
    } else {
      value.hosts = hosts
    }

    writeFileSync(config, JSON.stringify(value))
    installSupport([
      'project-cursor',
      '--source-root',
      source,
      '--target-root',
      target,
      '--manifest-out',
      marker,
      '--persona-config',
      config,
      ...(previous ? ['--previous-marker', marker] : []),
    ])
  }

  project(undefined, false)
  assert.equal(existsSync(path.join(target, VSCODE_TARGET)), false)
  assert.equal(
    existsSync(path.join(target, '.cursor', 'rules', 'pancreator.mdc')),
    true,
  )

  project(['cursor', 'vscode'], true)
  assert.equal(existsSync(path.join(target, VSCODE_TARGET)), true)

  project(['cursor'], true)
  assert.equal(existsSync(path.join(target, '.github')), false)
  assert.equal(
    existsSync(path.join(target, '.cursor', 'rules', 'pancreator.mdc')),
    true,
  )

  writeFileSync(
    path.join(work, 'config_overrides.json'),
    JSON.stringify({ hosts: ['cursor', 'vscode'] }),
  )
  project(undefined, true)
  assert.equal(existsSync(path.join(target, VSCODE_TARGET)), true)
})

test('installer and compiled VS Code renderers stay byte-identical', () => {
  const source = createFixture()
  const work = createTestTempDirectory('pancreator-installer-vscode-')
  const target = path.join(work, 'target')
  const config = path.join(work, 'config.json')

  mkdirSync(target, { recursive: true })
  writeFileSync(
    config,
    JSON.stringify({
      ...readJson(path.join(source, 'config.json')),
      hosts: ['cursor', 'vscode'],
    }),
  )
  installSupport([
    'project-cursor',
    '--source-root',
    source,
    '--target-root',
    target,
    '--manifest-out',
    path.join(work, 'cursor-manifest.json'),
    '--persona-config',
    config,
  ])

  const read = (root: string, relative: string) =>
    readFileSync(path.join(root, relative), 'utf8')
  const translations = hostToolTranslations(
    loadHostToolRegistry(source),
    'vscode',
  )
  const policy = loadPolicyCatalog(source).get('COMMS-001')

  assert.ok(policy)
  assert.equal(
    read(target, '.github/skills/pan-status/SKILL.md'),
    translateHostToolNames(
      renderCommandSkill(
        'pan-status',
        projectCursorContent(
          read(source, 'library/cursor/commands/pan-status.md'),
          '.github/skills/pan-status/SKILL.md',
          'embedded',
        ),
      ),
      translations,
    ),
  )
  assert.equal(
    read(target, '.github/agents/pan-coder.agent.md'),
    translateHostToolNames(
      renderVscodeAgent(
        'coder',
        projectCursorContent(
          read(source, 'library/cursor/agents/coder.md'),
          '.github/agents/pan-coder.agent.md',
          'embedded',
        ),
      ),
      translations,
    ),
  )
  assert.equal(
    read(target, '.github/instructions/pancreator.instructions.md'),
    translateHostToolNames(
      renderVscodeInstructions(
        projectCursorContent(
          read(source, 'library/cursor/rules/pancreator-embedded.mdc'),
          '.github/instructions/pancreator.instructions.md',
          'embedded',
        ),
      ),
      translations,
    ),
  )
  assert.equal(
    read(target, '.github/instructions/pan-chat-output.instructions.md'),
    translateHostToolNames(
      renderVscodeInstructions(renderPolicyCursorRule(policy)),
      translations,
    ),
  )
  const delegate = loadPolicyCatalog(source).get('DELEGATE-001')
  assert.ok(delegate)
  const delegatePath =
    '.github/instructions/pan-subagent-supervision.instructions.md'
  assert.equal(
    read(target, delegatePath),
    translateHostToolNames(
      renderVscodeInstructions(
        projectCursorContent(
          renderPolicyCursorRule(delegate),
          delegatePath,
          'embedded',
        ),
      ),
      translations,
    ),
  )
  assert.doesNotMatch(read(target, delegatePath), /\{\{PANCREATOR_/u)
  assert.match(
    read(target, '.github/hooks/pan-hooks.json'),
    /"bash": "\.pancreator\/bin\/pan-hook-adapter --fail-closed preToolUse/u,
  )
})

test('installer and compiled Codex renderers stay byte-identical', () => {
  const source = createFixture()
  const work = createTestTempDirectory('pancreator-installer-codex-')
  const target = path.join(work, 'target')
  const config = path.join(work, 'config.json')

  mkdirSync(target, { recursive: true })
  writeFileSync(
    config,
    JSON.stringify({
      ...readJson(path.join(source, 'config.json')),
      hosts: ['codex'],
      configs: { default: { coder: 'codex:gpt-6-luna' } },
      active_config: 'default',
    }),
  )
  installSupport([
    'project-cursor',
    '--source-root',
    source,
    '--target-root',
    target,
    '--manifest-out',
    path.join(work, 'cursor-manifest.json'),
    '--persona-config',
    config,
  ])

  const read = (root: string, relative: string) =>
    readFileSync(path.join(root, relative), 'utf8')

  assert.equal(
    read(target, '.agents/skills/pan-status/SKILL.md'),
    renderCommandSkill(
      'pan-status',
      projectCursorContent(
        read(source, 'library/cursor/commands/pan-status.md'),
        '.agents/skills/pan-status/SKILL.md',
        'embedded',
      ),
    ),
  )
  assert.equal(
    read(target, '.codex/agents/pan-coder.toml'),
    renderCodexAgent(
      'coder',
      projectCursorContent(
        read(source, 'library/cursor/agents/coder.md'),
        '.codex/agents/pan-coder.toml',
        'embedded',
      ),
      false,
      'gpt-6-luna',
    ),
  )
  const codexHooks = '.codex/hooks.json'
  const hookRoot = path.join(target, '.pancreator')
  assert.deepEqual(
    JSON.parse(read(target, codexHooks)),
    JSON.parse(
      projectCursorContent(
        read(source, 'library/codex/hooks.json'),
        codexHooks,
        'embedded',
        '.pancreator',
        hookRoot,
      ),
    ),
  )
  assert.ok(
    read(target, codexHooks).includes(
      path.join(hookRoot, 'bin/pan-hook-adapter'),
    ),
  )
})

test('installer and compiled Claude Code renderers stay byte-identical', () => {
  const source = createFixture()
  const work = createTestTempDirectory('pancreator-installer-claude-')
  const target = path.join(work, 'target')
  const config = path.join(work, 'config.json')
  const manifest = path.join(work, 'cursor-manifest.json')
  const settings = path.join(target, '.claude/settings.local.json')
  const user = { permissions: { allow: ['Bash(ls:*)'] } }

  mkdirSync(path.dirname(settings), { recursive: true })
  writeFileSync(settings, JSON.stringify(user))

  const project = (hosts: string[], extra: string[] = []) => {
    writeFileSync(
      config,
      JSON.stringify({
        ...readJson(path.join(source, 'config.json')),
        hosts,
        configs: {
          default: {
            coder: 'claude:opus[effort=high]',
            planner: 'claude:inherit',
          },
        },
        active_config: 'default',
      }),
    )
    installSupport([
      'project-cursor',
      '--source-root',
      source,
      '--target-root',
      target,
      '--manifest-out',
      manifest,
      '--persona-config',
      config,
      ...extra,
    ])
  }

  const read = (root: string, relative: string) =>
    readFileSync(path.join(root, relative), 'utf8')
  const projected = (from: string, to: string) =>
    projectCursorContent(
      read(source, from),
      to,
      'embedded',
      '.pancreator',
      path.join(target, '.pancreator'),
    )

  project(['claude'])

  const start = '.claude/skills/pan-start/SKILL.md'
  assert.equal(
    read(target, start),
    renderCommandSkill(
      'pan-start',
      projected('library/cursor/commands/pan-start.md', start),
      true,
    ),
  )

  for (const [name, persona, readOnly, model, effort] of [
    ['coder', 'coder', false, 'opus', 'high'],
    ['coder-readonly', 'coder', true, 'opus', 'high'],
    ['planner', 'planner', false, undefined, undefined],
  ] as const) {
    const agent = `.claude/agents/pan-${name}.md`

    assert.equal(
      read(target, agent),
      renderClaudeAgent(
        name,
        projected(`library/cursor/agents/${persona}.md`, agent),
        readOnly,
        model,
        effort,
      ),
    )
  }

  for (const [from, to] of [
    [
      'library/cursor/rules/pancreator-embedded.mdc',
      '.claude/rules/pancreator.md',
    ],
    ['library/claude/rules/host.md', '.claude/rules/pan-claude-host.md'],
  ] as const) {
    assert.equal(read(target, to), projected(from, to))
  }

  assert.deepEqual(readJson(settings), {
    ...user,
    ...JSON.parse(
      projected('library/claude/hooks.json', '.claude/settings.local.json'),
    ),
  })

  const marker = path.join(work, 'previous.json')
  writeFileSync(marker, read(work, 'cursor-manifest.json'))
  project(['cursor'], ['--previous-marker', marker])
  assert.deepEqual(readJson(settings).permissions, user.permissions)
  assert.doesNotMatch(read(target, '.claude/settings.local.json'), /PAN_HOOK/u)
  assert.equal(existsSync(path.join(target, start)), false)
})

test('an update keeps the operator host selection', () => {
  const work = createTestTempDirectory('pancreator-installer-hosts-')
  const source = path.join(work, 'source.json')
  const destination = path.join(work, 'config.json')
  const shipped = {
    schema_version: 1,
    installation_mode: 'self_development',
    hosts: ['cursor'],
    active_config: 'balanced',
    defaults: { coder: 'claude-sonnet-5' },
    configs: { balanced: {} },
  }

  const write = () =>
    installSupport([
      'write-project',
      '--source',
      source,
      '--destination',
      destination,
      '--workspace-id',
      'target-one',
    ])

  writeFileSync(source, JSON.stringify(shipped))
  write()
  assert.deepEqual(readJson(destination).hosts, ['cursor'])

  writeFileSync(
    destination,
    JSON.stringify({ ...readJson(destination), hosts: ['cursor', 'vscode'] }),
  )
  write()
  assert.deepEqual(readJson(destination).hosts, ['cursor', 'vscode'])

  const overrides = path.join(work, 'config_overrides.json')
  writeFileSync(
    destination,
    JSON.stringify({
      ...readJson(destination),
      hosts: ['vscode'],
      model_config: { execution_host: 'vscode' },
    }),
  )
  write()
  assert.equal(
    (readJson(overrides).model_config as Record<string, unknown>)
      .execution_host,
    'vscode',
  )

  writeFileSync(
    overrides,
    JSON.stringify({
      hosts: ['codex'],
      model_config: {
        execution_host: 'codex',
        cursor: { balanced: 'cursor:inherit' },
      },
    }),
  )
  write()
  assert.deepEqual(readJson(overrides).hosts, ['codex'])
  assert.equal(
    (readJson(overrides).model_config as Record<string, unknown>)
      .execution_host,
    'codex',
  )
})

test('write-project seeds embedded active_config and respects target selections', () => {
  const work = createTestTempDirectory('pancreator-installer-active-config-')
  const sourceDir = path.join(work, 'source')
  const destDir = path.join(work, 'dest')

  const source = path.join(sourceDir, 'config.json')
  const destination = path.join(destDir, 'config.json')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(destDir, { recursive: true })

  const shipped = {
    schema_version: 1,
    installation_mode: 'self_development',
    active_config: 'default',
    defaults: { coder: 'claude-sonnet-5' },
    configs: {
      default: {},
      balanced: { coder: 'claude-sonnet-5' },
      auto: {},
    },
  }
  const write = () =>
    installSupport([
      'write-project',
      '--source',
      source,
      '--destination',
      destination,
      '--workspace-id',
      'target-one',
    ])

  writeFileSync(source, JSON.stringify(shipped))
  writeFileSync(
    path.join(sourceDir, 'config_overrides.json'),
    JSON.stringify({ active_config: 'auto' }),
  )

  write()
  assert.equal(readJson(destination).active_config, 'default')
  assert.equal(
    readJson(path.join(destDir, 'config_overrides.json')).active_config,
    'auto',
  )

  // A legacy target selected its configuration in the main file.
  writeFileSync(path.join(destDir, 'config_overrides.json'), '{}')
  writeFileSync(
    destination,
    JSON.stringify({ ...readJson(destination), active_config: 'balanced' }),
  )
  write()
  assert.equal(readJson(destination).active_config, 'balanced')
  assert.equal(
    readJson(path.join(destDir, 'config_overrides.json')).active_config,
    undefined,
  )

  writeFileSync(
    path.join(destDir, 'config_overrides.json'),
    JSON.stringify({ active_config: 'balanced' }),
  )
  write()
  assert.equal(
    readJson(path.join(destDir, 'config_overrides.json')).active_config,
    'balanced',
  )

  // A legacy destination without a usable selection must not inherit the
  // source operator's active config on refresh.
  writeFileSync(path.join(destDir, 'config_overrides.json'), '{}')
  const legacy = readJson(destination)
  delete legacy.active_config
  writeFileSync(destination, JSON.stringify(legacy))
  write()
  assert.equal(readJson(destination).active_config, 'default')

  // A previously selected name can disappear from the incoming release.
  writeFileSync(
    destination,
    JSON.stringify({
      ...readJson(destination),
      active_config: 'retired',
      configs: { ...shipped.configs, retired: {} },
    }),
  )
  write()
  assert.equal(readJson(destination).active_config, 'default')
})

test('write-project seeds embedded executor mappings and preserves target overrides', () => {
  const work = createTestTempDirectory('pancreator-installer-executor-local-')
  const sourceDir = path.join(work, 'source')
  const destDir = path.join(work, 'dest')

  const source = path.join(sourceDir, 'config.json')
  const destination = path.join(destDir, 'config.json')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(destDir, { recursive: true })

  const shipped = {
    schema_version: 1,
    installation_mode: 'self_development',
    active_config: 'default',
    defaults: { coder: 'anthropic:advanced', reviewer: 'anthropic:advanced' },
    configs: { default: {} },
  }
  const write = () =>
    installSupport([
      'write-project',
      '--source',
      source,
      '--destination',
      destination,
      '--workspace-id',
      'target-one',
    ])

  writeFileSync(source, JSON.stringify(shipped))
  writeFileSync(
    path.join(sourceDir, 'config_overrides.json'),
    JSON.stringify({
      defaults: { reviewer: 'openai:gpt-6.1-sol[effort=high]' },
      configs: { default: { coder: 'deepseek-v41-flash-1017' } },
    }),
  )

  write()
  const destOverrides = readJson(path.join(destDir, 'config_overrides.json'))
  assert.equal(
    (destOverrides.defaults as Record<string, string>).reviewer,
    'openai:gpt-6.1-sol[effort=high]',
  )
  assert.deepEqual(destOverrides.configs, {
    default: { coder: 'deepseek-v41-flash-1017' },
  })
  assert.equal(readJson(destination).defaults, undefined)

  writeFileSync(
    path.join(destDir, 'config_overrides.json'),
    JSON.stringify({
      defaults: { reviewer: 'target-reviewer' },
    }),
  )
  write()
  const retainedDefaults = readJson(
    path.join(destDir, 'config_overrides.json'),
  ).defaults
  assert.equal(
    typeof retainedDefaults === 'object' && retainedDefaults !== null
      ? (retainedDefaults as Record<string, string>).reviewer
      : undefined,
    'target-reviewer',
  )
})

test('write-project migrates local settings and gives existing overrides priority', () => {
  const work = createTestTempDirectory('pancreator-installer-settings-')
  const source = path.join(work, 'source.json')
  const destination = path.join(work, 'config.json')
  const overrides = path.join(work, 'config_overrides.json')
  writeFileSync(
    source,
    JSON.stringify({
      schema_version: 1,
      active_config: 'default',
      configs: { default: {} },
    }),
  )
  writeFileSync(
    destination,
    JSON.stringify({
      active_config: 'default',
      configs: { default: { reviewer: 'cursor:inherit' } },
      defaults: { coder: 'cursor:legacy', reviewer: 'cursor:legacy-review' },
      away_mode: { enabled: true },
      schedule: { enabled: false, jobs: [] },
      test_scratch: { root: '/legacy' },
      handoff: { mode: 'legacy' },
      installation_mode: 'embedded',
    }),
  )
  writeFileSync(
    overrides,
    JSON.stringify({
      defaults: { coder: 'cursor:local' },
      away_mode: { enabled: false },
    }),
  )
  installSupport([
    'write-project',
    '--source',
    source,
    '--destination',
    destination,
    '--workspace-id',
    'target-one',
  ])
  const config = readJson(destination)
  const local = readJson(overrides)

  for (const key of [
    'defaults',
    'away_mode',
    'schedule',
    'test_scratch',
    'handoff',
    'installation_mode',
  ]) {
    assert.equal(config[key], undefined, key)
  }
  assert.equal((local.defaults as Record<string, string>).coder, 'cursor:local')
  assert.equal(
    (local.defaults as Record<string, string>).reviewer,
    'cursor:legacy-review',
  )
  assert.deepEqual(local.configs, { default: { reviewer: 'cursor:inherit' } })
  assert.deepEqual(local.away_mode, { enabled: false })
  assert.deepEqual(local.schedule, { enabled: false, jobs: [] })
  assert.deepEqual(local.test_scratch, { root: '/legacy' })
  assert.deepEqual(local.handoff, { mode: 'legacy' })
  assert.equal(local.installation_mode, 'embedded')
})

test('detached installer and compiled command/hook projections agree with a spaced WSL path', () => {
  const source = createFixture()
  const work = createTestTempDirectory('pancreator-installer-wsl-')

  const target = path.join(work, 'target')
  const config = path.join(work, 'config.json')
  const harness = path.join(work, "User's WSL workspace")
  mkdirSync(target, { recursive: true })
  writeFileSync(
    config,
    JSON.stringify({
      ...readJson(path.join(source, 'config.json')),
      hosts: ['cursor', 'vscode'],
    }),
  )
  installSupport([
    'project-cursor',
    '--source-root',
    source,
    '--target-root',
    target,
    '--manifest-out',
    path.join(work, 'manifest.json'),
    '--persona-config',
    config,
    '--harness-prefix',
    harness,
  ])

  for (const [sourcePath, targetPath] of [
    [
      'library/cursor/rules/pancreator-embedded.mdc',
      '.cursor/rules/pancreator.mdc',
    ],
    ['library/cursor/hooks.json', '.cursor/hooks.json'],
    ['library/vscode/hooks.json', '.github/hooks/pan-hooks.json'],
    ['library/cursor/commands/pan-status.md', '.cursor/commands/pan-status.md'],
  ]) {
    assert.equal(
      readFileSync(path.join(target, targetPath), 'utf8'),
      projectCursorContent(
        readFileSync(path.join(source, sourcePath), 'utf8'),
        targetPath,
        'detached',
        harness,
      ),
      targetPath,
    )
  }
  const expectedRule = projectCursorContent(
    readFileSync(
      path.join(source, 'library/cursor/rules/pancreator-embedded.mdc'),
      'utf8',
    ),
    '.github/instructions/pancreator.instructions.md',
    'detached',
    harness,
  )
  assert.equal(
    readFileSync(
      path.join(target, '.github/instructions/pancreator.instructions.md'),
      'utf8',
    ),
    translateHostToolNames(
      renderVscodeInstructions(expectedRule),
      hostToolTranslations(loadHostToolRegistry(source), 'vscode'),
    ),
  )
  assert.match(expectedRule, /governance card --mode unbound/u)
  assert.ok(
    expectedRule.includes(shellQuoteCommandPath(`${harness}/bin/pan-run`)),
  )
  assert.doesNotMatch(expectedRule, /\.pancreator\/bin\/pan/u)
})
