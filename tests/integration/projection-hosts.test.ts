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
import { prepareInvocation, setRunStage } from '../../src/lib/engine.js'
import { recordSupervisorModelEvidence } from '../../src/lib/engine/model-evidence.js'
import { createRun } from '../run-helpers.js'
import { createFixture, pinFixturePersonaModel } from '../fixture-template.js'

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

test('Codex projects canonical personas and commands, retaining operator hooks across switches', () => {
  const root = createFixture()
  const hooks = path.join(root, '.codex/hooks.json')
  const user = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'custom-hook' }] }],
    },
  }
  mkdirSync(path.dirname(hooks), { recursive: true })
  writeFileSync(hooks, JSON.stringify(user))
  const goalSkill = path.join(root, '.agents/skills/pan-goal/SKILL.md')
  mkdirSync(path.dirname(goalSkill), { recursive: true })
  writeFileSync(goalSkill, 'pan governance card --mode unbound\n')
  setHosts(root, ['codex'])
  syncCursorProjection(root, { write: true })
  const agent = path.join(root, '.codex/agents/pan-coder.toml')
  assert.match(readFileSync(agent, 'utf8'), /^name = "pan-coder"/u)
  assert.match(
    readFileSync(agent, 'utf8'),
    /developer_instructions = ".*library\/personas\/coder.md/u,
  )
  assert.match(
    readFileSync(path.join(root, '.agents/skills/pan-start/SKILL.md'), 'utf8'),
    /Use the launch arguments in the procedure for the active host/u,
  )
  assert.match(readFileSync(goalSkill, 'utf8'), /governance card --mode goal/u)
  assert.match(readFileSync(hooks, 'utf8'), /pan-hook-deferred-clause/u)
  assert.doesNotMatch(readFileSync(hooks, 'utf8'), /pan-hook-shell-monitor/u)
  assert.equal(
    syncCursorProjection(root).filter((entry) => entry.changed).length,
    0,
  )
  setHosts(root, ['vscode'])
  syncCursorProjection(root, { write: true })
  assert.deepEqual(JSON.parse(readFileSync(hooks, 'utf8')), user)
  assert.equal(existsSync(agent), false)
})

test('Claude Code projections keep operator settings and leave with the host', () => {
  const root = createFixture()
  const settings = path.join(root, '.claude/settings.local.json')
  const read = (relative: string) =>
    readFileSync(path.join(root, relative), 'utf8')
  const user = {
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'custom-hook' }] }],
    },
  }
  const ownSkill = path.join(root, '.claude/skills/deploy/SKILL.md')

  mkdirSync(path.dirname(ownSkill), { recursive: true })
  writeFileSync(ownSkill, 'mine\n')
  writeFileSync(settings, JSON.stringify(user))
  pinFixturePersonaModel(root, 'coder', 'claude:opus[effort=high]')
  setHosts(root, ['claude'])
  syncCursorProjection(root, { write: true })

  const merged = JSON.parse(readFileSync(settings, 'utf8'))
  assert.deepEqual(merged.permissions, user.permissions)
  assert.deepEqual(merged.hooks.PreToolUse[0], user.hooks.PreToolUse[0])
  assert.ok(
    merged.hooks.PreToolUse[1].hooks[0].command.startsWith(
      `PAN_HOOK_HOST=claude ${path.join(root, 'bin/pan-hook-adapter')} `,
    ),
  )
  assert.match(
    read('.claude/agents/pan-coder.md'),
    /^---\nname: pan-coder\ndescription: .+\nmodel: "opus"\neffort: high\n---\n/u,
  )
  assert.match(
    read('.claude/agents/pan-coder-readonly.md'),
    /^tools: Read, Grep, Glob, Write, Edit$/mu,
  )

  // Claude Code substitutes $ARGUMENTS everywhere, so a note about the
  // placeholder would be rewritten into nonsense.
  const start = read('.claude/skills/pan-start/SKILL.md')
  assert.match(start, /^name: pan-start$/mu)
  // Claude Code runs commands directly, so neither its hooks nor its commands
  // carry the wrapper Cursor and VS Code need.
  assert.match(start, /^ +\.\/bin\/pan start --workflow/mu)
  assert.doesNotMatch(readFileSync(settings, 'utf8'), /pan-hook-shell-monitor/u)
  assert.doesNotMatch(start, /in these instructions stands for/u)
  assert.match(read('.claude/rules/pancreator.md'), /self-development/u)
  assert.match(read('.claude/rules/pan-claude-host.md'), /AskUserQuestion/u)
  assert.deepEqual(
    syncCursorProjection(root).filter((entry) => entry.changed),
    [],
  )

  setHosts(root, ['cursor'])
  syncCursorProjection(root, { write: true })
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), user)
  assert.equal(readFileSync(ownSkill, 'utf8'), 'mine\n')

  for (const gone of ['agents', 'rules', 'skills/pan-start']) {
    assert.equal(existsSync(path.join(root, '.claude', gone)), false, gone)
  }
})

test('Codex Pan Goal and Pan Start load their governance through the CLI', () => {
  const root = createFixture()
  const cli = path.resolve('dist/src/cli.js')
  const command = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args, '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PANCREATOR_ROOT: root,
        CODEX_THREAD_ID: 'host-smoke',
      },
    })
  const output = (...args: string[]) => {
    const result = command(...args)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout)
  }

  output('host', 'codex')
  const goal = output('governance', 'card', '--mode', 'goal')
  assert.ok(goal.policies.includes('GOAL-001'))
  assert.match(readFileSync(goal.card_absolute_path, 'utf8'), /\*\*GOAL-001 ·/u)

  const unbound = output('governance', 'card', '--mode', 'unbound')
  assert.ok(unbound.policies.includes('OPERATOR-001'))
  const { run_id: runId } = output(
    'init',
    '--workflow',
    'planning',
    '--request',
    'request.md',
  )
  const card = output(
    'governance',
    'card',
    '--mode',
    'supervisor',
    '--run',
    runId,
  )
  assert.match(readFileSync(card.card_absolute_path, 'utf8'), /\*\*ORCH-001 ·/u)

  const refused = command('prepare', runId)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr + refused.stdout, /SUPERVISOR_CARD_UNATTESTED/u)
  assert.equal(
    output('governance', 'attest-supervisor', runId, '--sha256', card.sha256)
      .status,
    'attested',
  )
  const prepared = output('prepare', runId)
  assert.equal(prepared.status, 'ready')
  const invocation = JSON.parse(
    readFileSync(path.join(root, prepared.invocation_json), 'utf8'),
  )
  assert.equal(invocation.stage.persona_executor, 'codex')
  const workerCard = readFileSync(
    path.join(root, prepared.invocation_markdown),
    'utf8',
  )
  assert.match(workerCard, /\*\*DELEGATE-001 ·/u)
  const procedure = readFileSync(
    path.join(root, invocation.delegation.supervisor_procedure_path),
    'utf8',
  )
  assert.match(procedure, /spawn_agent.*agent_type: pan-planner/u)
})

for (const host of ['codex', 'vscode', 'claude'] as const) {
  test('host command routes stage and evidence workers into ' + host, () => {
    const root = createFixture()
    pinFixturePersonaModel(root, 'verifier', `${host}:gpt-6-luna`)
    const cli = path.resolve('dist/src/cli.js')
    const change = spawnSync(process.execPath, [cli, 'host', host, '--json'], {
      cwd: root,
      encoding: 'utf8',
    })
    assert.equal(change.status, 0, change.stderr)
    const run = createRun(root, {
      workflowSlug: 'delivery',
      requestPath: 'request.md',
    })
    recordSupervisorModelEvidence(
      root,
      run.run_id,
      'gpt-6-luna',
      'test fixture',
    )
    setRunStage(root, run.run_id, 'verify', 'Check the workspace')
    const { invocation, state } = prepareInvocation(root, run.run_id, {
      prepareDelegation: true,
    })
    assert.ok(invocation)
    assert.equal(invocation.stage.persona_executor, host)
    assert.equal(invocation.stage.model, 'gpt-6-luna')
    const delegation = invocation.delegation
    assert.ok(
      delegation?.cursor_agent_path && delegation.supervisor_procedure_path,
    )
    assert.equal(delegation.delegate_command, undefined)
    assert.match(
      readFileSync(path.join(root, delegation.cursor_agent_path), 'utf8'),
      /^model(?: =|:) "gpt-6-luna"$/mu,
    )
    const procedure = readFileSync(
      path.join(root, delegation.supervisor_procedure_path),
      'utf8',
    )
    assert.ok(
      procedure.includes(
        {
          codex: 'spawn_agent',
          vscode: 'mode: background',
          claude: 'Call `Agent` with `subagent_type: pan-verifier-readonly`',
        }[host],
      ),
    )
    const validation = readFileSync(
      path.join(root, delegation.invocation_validation_path),
      'utf8',
    )
    assert.doesNotMatch(validation, /MUST resolve the delivery/u)
    assert.ok(
      state.model_evidence?.some(
        (item) =>
          item.invocation_id === invocation.invocation_id &&
          item.role === 'worker' &&
          item.result === 'default',
      ),
    )
    assert.ok(invocation.evidence_workers?.length)

    for (const worker of invocation.evidence_workers) {
      assert.match(worker.agent, /-readonly$/u)
      const agentPath = {
        codex: `.codex/agents/${worker.agent}.toml`,
        vscode: `.github/agents/${worker.agent}.agent.md`,
        claude: `.claude/agents/${worker.agent}.md`,
      }[host]
      assert.match(
        readFileSync(path.join(root, agentPath), 'utf8'),
        /features.shell_tool = false|tools: \[read, search, edit\]|tools: Read, Grep, Glob, Write, Edit$/mu,
      )
    }
    assert.match(
      procedure,
      /--mark-background --launched-at <iso-8601> --handle <platform-handle>/u,
    )
    assert.match(procedure, /--foreground-returned --launched-at <iso-8601>/u)

    const switchBack = spawnSync(process.execPath, [cli, 'host', 'cursor'], {
      cwd: root,
      encoding: 'utf8',
    })
    assert.equal(switchBack.status, 0, switchBack.stderr)
    assert.throws(
      () => prepareInvocation(root, run.run_id),
      new RegExp(`This run uses ${host}`, 'u'),
    )
  })
}

test('host switching rejects a directory at a projection path before writing any changes', () => {
  const root = createFixture()
  const blocked = path.join(root, '.codex/agents/pan-coder.toml')
  mkdirSync(blocked, { recursive: true })
  const result = spawnSync(
    process.execPath,
    [path.resolve('dist/src/cli.js'), 'host', 'codex'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /pan-coder\.toml/u)
  assert.deepEqual(enabledHosts(root), ['cursor'])
  assert.equal(existsSync(path.join(root, '.codex/hooks.json')), false)
  assert.equal(existsSync(path.join(root, '.cursor/agents/pan-coder.md')), true)
})
