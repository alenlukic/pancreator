import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  enabledHosts,
  readProjectConfig,
} from '../../src/lib/project-config.js'
import {
  projectionTargetPath,
  syncCursorProjection,
  validateProjectionDrift,
} from '../../src/lib/projection.js'
import { createFixture } from '../fixture-template.js'

const VSCODE_TARGET = '.github/instructions/pan-fixture.instructions.md'

function editJson(
  file: string,
  edit: (value: Record<string, unknown>) => void,
) {
  const value = JSON.parse(readFileSync(file, 'utf8')) as Record<
    string,
    unknown
  >

  edit(value)
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function manifestPath(root: string): string {
  return path.join(root, 'governance', 'registries', 'projection_manifest.json')
}

function addProjection(root: string, projection: Record<string, unknown>) {
  editJson(manifestPath(root), (manifest) => {
    ;(manifest.projections as unknown[]).push(projection)
  })
}

function setHosts(root: string, hosts: string[] | undefined) {
  editJson(path.join(root, 'config.json'), (config) => {
    if (hosts === undefined) {
      delete config.hosts
    } else {
      config.hosts = hosts
    }
  })
}

function vscodeFixture(): string {
  const root = createFixture()

  addProjection(root, {
    id: 'vscode-fixture-instructions',
    host: 'vscode',
    format_difference: 'fixture',
    source: 'library/cursor/rules/pancreator-self-development.mdc',
    target: VSCODE_TARGET,
    installation_modes: ['self_development'],
    generated_fields: [],
    transforms: [],
  })

  return root
}

test('model enumeration declarations do not change host projections', () => {
  const root = vscodeFixture()

  setHosts(root, ['cursor', 'vscode'])
  editJson(path.join(root, 'config.json'), (config) => {
    delete config.executor
    delete config.provider
    delete config.tier
  })
  syncCursorProjection(root, { write: true })

  editJson(path.join(root, 'config.json'), (config) => {
    config.executor = ['copilot', 'cursor', 'cursor-cli']
    config.provider = ['anthropic', 'oai', 'cursor', 'open', 'google']
    config.tier = ['balanced', 'advanced', 'ultra']
  })

  const changes = syncCursorProjection(root)

  assert.ok(changes.length > 0)
  assert.equal(
    changes.some((change) => change.changed),
    false,
  )
  assert.deepEqual(validateProjectionDrift(root).errors, [])
})

test('an installation without hosts behaves as Cursor only', () => {
  const root = createFixture()

  setHosts(root, undefined)

  assert.deepEqual(enabledHosts(root), ['cursor'])
})

test('config hosts accepts only distinct supported hosts', () => {
  const root = createFixture()

  for (const hosts of [[], ['emacs'], ['cursor', 'cursor']]) {
    setHosts(root, hosts)
    assert.throws(() => readProjectConfig(root), /hosts MUST be a non-empty/u)
  }

  setHosts(root, ['vscode', 'cursor'])
  assert.deepEqual(enabledHosts(root), ['vscode', 'cursor'])
})

test('a host-bound projection renders only while its host is enabled', () => {
  const root = vscodeFixture()
  const target = path.join(root, VSCODE_TARGET)

  setHosts(root, ['cursor'])
  syncCursorProjection(root, { write: true })
  assert.equal(existsSync(target), false)
  assert.deepEqual(validateProjectionDrift(root).errors, [])

  setHosts(root, ['cursor', 'vscode'])
  assert.ok(
    validateProjectionDrift(root).errors.some((error) =>
      error.startsWith(`${VSCODE_TARGET} projection drift`),
    ),
  )

  syncCursorProjection(root, { write: true })
  assert.equal(existsSync(target), true)
  assert.deepEqual(validateProjectionDrift(root).errors, [])

  setHosts(root, ['cursor'])

  const removal = syncCursorProjection(root, { write: true }).find(
    (change) => change.path === VSCODE_TARGET,
  )

  assert.equal(removal?.removed, true)
  assert.equal(existsSync(target), false)
  assert.equal(
    existsSync(path.join(root, '.cursor', 'rules', 'pancreator.mdc')),
    true,
  )
  assert.deepEqual(validateProjectionDrift(root).errors, [])
})

test('enabling VS Code projects its surfaces and leaves the Cursor tree unchanged', () => {
  const root = createFixture()
  const cursorTree = () =>
    syncCursorProjection(root)
      .filter((change) => change.path.startsWith('.cursor/'))
      .map((change) => [change.path, change.sha256])

  setHosts(root, ['cursor'])
  syncCursorProjection(root, { write: true })

  const cursorOnly = cursorTree()

  setHosts(root, ['cursor', 'vscode'])
  syncCursorProjection(root, { write: true })
  assert.deepEqual(cursorTree(), cursorOnly)
  assert.deepEqual(validateProjectionDrift(root).errors, [])

  const read = (relative: string) =>
    readFileSync(path.join(root, relative), 'utf8')

  assert.match(
    read('.github/skills/pan-status/SKILL.md'),
    /^---\nname: pan-status\ndescription: ".+"\ndisable-model-invocation: true\n---\n/u,
  )
  assert.match(
    read('.github/skills/pan-status/SKILL.md'),
    /\.\/bin\/pan status/u,
  )

  // Releases before the .github/skills move projected commands to
  // .agents/skills, which Cursor also lists; a full sync removes them.
  const legacySkill = projectionTargetPath(
    root,
    '.agents/skills/pan-status/SKILL.md',
  )
  mkdirSync(path.dirname(legacySkill), { recursive: true })
  writeFileSync(legacySkill, 'legacy\n')
  syncCursorProjection(root, { write: true })
  assert.equal(existsSync(path.dirname(legacySkill)), false)
  assert.match(
    read('.github/agents/pan-coder.agent.md'),
    /^---\nname: pan-coder\ndescription: ".+"\nuser-invocable: false\n---\n/u,
  )

  const rule = read('.github/instructions/pancreator.instructions.md')

  assert.match(rule, /^---\ndescription: ".+"\napplyTo: '\*\*'\n---\n/u)
  assert.match(rule, /`vscode\/askQuestions`/u)
  assert.doesNotMatch(rule, /`cursor\/ask_question`/u)
  assert.match(
    read('.github/instructions/pan-chat-output.instructions.md'),
    /^# COMMS-001 · /mu,
  )

  const hooks = JSON.parse(read('.github/hooks/pan-hooks.json')) as {
    version: number
    hooks: Record<string, Array<{ bash: string }>>
  }

  assert.equal(hooks.version, 1)
  assert.ok(
    Object.values(hooks.hooks)
      .flat()
      .every((entry) => entry.bash.startsWith('bin/pan-hook-adapter ')),
  )

  setHosts(root, ['cursor'])
  syncCursorProjection(root, { write: true })
  assert.equal(existsSync(path.join(root, '.agents')), false)
  assert.equal(existsSync(path.join(root, '.github')), false)
  assert.deepEqual(cursorTree(), cursorOnly)
})

test('a sync sweeps an ignored host orphan and keeps a tracked pan file', () => {
  const root = createFixture()
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })

    assert.equal(result.status, 0, result.stderr)
  }
  const tracked = '.github/hooks/pan-ci.json'
  const stale = '.github/agents/pan-stale.agent.md'

  if (!existsSync(path.join(root, '.git'))) {
    git('init', '--quiet')
  }

  mkdirSync(path.join(root, '.git', 'info'), { recursive: true })
  appendFileSync(
    path.join(root, '.git', 'info', 'exclude'),
    '\n/.github/agents/pan-*.agent.md\n/.github/hooks/pan-*.json\n',
  )
  mkdirSync(path.join(root, '.github', 'hooks'), { recursive: true })
  mkdirSync(path.join(root, '.github', 'agents'), { recursive: true })
  writeFileSync(path.join(root, tracked), '{}\n')
  writeFileSync(path.join(root, stale), '---\n')
  git('add', '--force', tracked)
  setHosts(root, ['cursor'])

  const removed = syncCursorProjection(root, { write: true })
    .filter((change) => change.removed)
    .map((change) => change.path)

  assert.ok(removed.includes(stale))
  assert.ok(!removed.includes(tracked))
  assert.equal(existsSync(path.join(root, stale)), false)
  assert.equal(existsSync(path.join(root, tracked)), true)
})

test('the manifest rejects a host target outside its projection roots', () => {
  const root = createFixture()

  addProjection(root, {
    id: 'misplaced',
    host: 'vscode',
    format_difference: 'fixture',
    source: 'library/cursor/rules/pancreator-self-development.mdc',
    target: '.cursor/rules/pan-misplaced.mdc',
    installation_modes: ['self_development'],
    generated_fields: [],
    transforms: [],
  })

  assert.match(
    validateProjectionDrift(root).errors.join('\n'),
    /misplaced\.target MUST be under \.github\//u,
  )
})

test('a host-bound projection names its format difference', () => {
  const root = createFixture()

  addProjection(root, {
    id: 'unexplained',
    host: 'vscode',
    source: 'library/cursor/rules/pancreator-self-development.mdc',
    target: '.github/instructions/pan-unexplained.instructions.md',
    installation_modes: ['self_development'],
    generated_fields: [],
    transforms: [],
  })

  assert.match(
    validateProjectionDrift(root).errors.join('\n'),
    /unexplained\.format_difference MUST name/u,
  )
})

test('an embedded host target resolves at the target repository root', () => {
  const root = createFixture()

  editJson(path.join(root, 'config.json'), (config) => {
    config.installation_mode = 'embedded'
    config.workspace_root = '..'
  })

  assert.equal(
    projectionTargetPath(root, VSCODE_TARGET),
    path.join(path.dirname(root), VSCODE_TARGET),
  )
  assert.equal(
    projectionTargetPath(root, '.cursor/rules/pancreator.mdc'),
    path.join(root, '.cursor', 'rules', 'pancreator.mdc'),
  )
})
