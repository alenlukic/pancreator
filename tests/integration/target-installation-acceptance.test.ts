/**
 * Integration tests for target-installation acceptance fixes:
 * 1. `bin/install --skip-dependencies` refreshes `dist/.build-stamp` and preserves `node_modules`.
 * 2. `validateRepository` skips self-development `CHANGELOG.md` release checks in target installs.
 * 3. `pan-hook-agent-index`, `resolvePreToolDecision`, and `resolvePromptContext` route worker
 *    registrations, holds, and receipts to an external `harness_root`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  handlePreToolUse,
  handleSubagentStart,
} from '../../src/lib/agent-index/hooks.js'
import {
  findAgentHarnessRoot,
  readIndex,
} from '../../src/lib/agent-index/store.js'
import { buildInvocationInputs } from '../../src/lib/context/inputs.js'
import { setRunStage } from '../../src/lib/engine.js'
import {
  resolvePreToolDecision,
  resolvePromptContext,
  resolveTargetHarnessRoot,
} from '../../src/lib/governance/prompt-context/routing.js'
import { lastEvidenceLine } from '../../src/lib/io.js'
import { syncCursorProjection } from '../../src/lib/projection.js'
import { validateRepository } from '../../src/lib/validation/repository.js'
import { validateTargetInstructionCoverage } from '../../src/lib/validators/stage-validators.js'
import { stageBySlug } from '../../src/lib/workflow.js'
import { cloneTree, fixtureGit, sharedFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'
import {
  checkpoint,
  prepareCheckpointRun,
  type CheckpointVariant,
} from './delivery-helpers.js'

test('validateRepository skips release metadata errors outside self-development', () => {
  const targetDir = createTestTempDirectory('target-doctor-release-meta-')
  const embeddedRoot = path.join(targetDir, '.pancreator')

  mkdirSync(targetDir, { recursive: true })
  spawnSync('git', ['init', '-b', 'main'], { cwd: targetDir })
  spawnSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: targetDir,
  })
  spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: targetDir })
  writeFileSync(
    path.join(targetDir, 'package.json'),
    JSON.stringify({ name: 'sample-target', version: '0.1.0' }) + '\n',
  )
  spawnSync('git', ['add', 'package.json'], { cwd: targetDir })
  spawnSync('git', ['commit', '-m', 'init'], { cwd: targetDir })

  const installRes = spawnSync(
    path.join(process.cwd(), 'bin/install'),
    [
      '--target',
      targetDir,
      '--skip-dependencies',
      '--skip-shell-alias',
      '--source-commit',
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      '--source-indexed',
      'false',
    ],
    { encoding: 'utf8', timeout: 30_000 },
  )

  assert.equal(installRes.status, 0, installRes.stderr)
  assert.ok(existsSync(path.join(embeddedRoot, 'dist/.build-stamp')))
  symlinkSync(
    path.join(process.cwd(), 'node_modules'),
    path.join(embeddedRoot, 'node_modules'),
    'dir',
  )

  const refreshRes = spawnSync(
    path.join(process.cwd(), 'bin/install'),
    [
      '--target',
      targetDir,
      '--skip-dependencies',
      '--skip-shell-alias',
      '--source-commit',
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      '--source-indexed',
      'false',
    ],
    { encoding: 'utf8', timeout: 30_000 },
  )

  assert.equal(refreshRes.status, 0, refreshRes.stderr)
  assert.ok(existsSync(path.join(embeddedRoot, 'node_modules')))

  const helpRes = spawnSync(path.join(embeddedRoot, 'bin/pan'), ['--help'], {
    cwd: targetDir,
    encoding: 'utf8',
    timeout: 15_000,
  })

  assert.equal(helpRes.status, 0, helpRes.stderr)

  writeFileSync(
    path.join(embeddedRoot, 'package-lock.json'),
    JSON.stringify({
      name: 'pancreator-v2-prototype',
      version: readFileSync(path.join(embeddedRoot, 'VERSION'), 'utf8').trim(),
      lockfileVersion: 3,
    }) + '\n',
  )
  writeFileSync(
    path.join(embeddedRoot, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      `## [${readFileSync(path.join(embeddedRoot, 'VERSION'), 'utf8').trim()}] - 2026-11-23`,
      '',
      '### Changed',
      '',
      '- First item.',
      '',
      '### Fixed',
      '',
      '- Fix item.',
      '',
      '### Changed',
      '',
      '- Duplicate group that only self-development release checks own.',
      '',
    ].join('\n'),
  )

  const report = validateRepository(embeddedRoot)

  assert.equal(
    report.ok,
    true,
    `Target validateRepository should ignore self-dev CHANGELOG errors: ${report.errors.join('; ')}`,
  )
})

test('agent index and prompt-context hooks route external Harness root workers to the target installation', () => {
  const { PANCREATOR_ROOT: _inheritedRoot, ...cleanEnv } = process.env
  const outerRoot = createTestTempDirectory('outer-harness-root-')
  const targetDir = createTestTempDirectory('external-target-repo-')
  const innerRoot = path.join(targetDir, '.pancreator')

  writeFileSync(
    path.join(outerRoot, 'package.json'),
    JSON.stringify({ name: 'pancreator-v2-prototype' }) + '\n',
  )
  writeFileSync(path.join(outerRoot, 'config.json'), '{}\n')

  mkdirSync(targetDir, { recursive: true })
  spawnSync('git', ['init', '-b', 'main'], { cwd: targetDir })
  spawnSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: targetDir,
  })
  spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: targetDir })
  writeFileSync(
    path.join(targetDir, 'package.json'),
    JSON.stringify({
      name: 'quote-target',
      version: '0.1.0',
      type: 'module',
      scripts: {
        validate: 'node -e "process.exit(0)"',
        lint: 'node -e "process.exit(0)"',
        test: 'node -e "process.exit(0)"',
      },
    }) + '\n',
  )
  spawnSync('git', ['add', 'package.json'], { cwd: targetDir })
  spawnSync('git', ['commit', '-m', 'init'], { cwd: targetDir })
  spawnSync('git', ['branch', '-f', 'pan-dev', 'HEAD'], { cwd: targetDir })

  const installRes = spawnSync(
    path.join(process.cwd(), 'bin/install'),
    [
      '--target',
      targetDir,
      '--skip-dependencies',
      '--skip-shell-alias',
      '--source-commit',
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      '--source-indexed',
      'false',
    ],
    { env: cleanEnv, encoding: 'utf8', timeout: 30_000 },
  )

  assert.equal(installRes.status, 0, installRes.stderr)
  symlinkSync(
    path.join(process.cwd(), 'node_modules'),
    path.join(innerRoot, 'node_modules'),
    'dir',
  )

  const panBin = path.join(innerRoot, 'bin/pan')

  assert.equal(
    spawnSync(panBin, ['briefs', 'build', '--json'], {
      cwd: targetDir,
      env: cleanEnv,
      encoding: 'utf8',
    }).status,
    0,
  )
  writeFileSync(
    path.join(innerRoot, 'runtime/repository-checks.json'),
    JSON.stringify({
      schema_version: 1,
      source_head: spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: targetDir,
        env: cleanEnv,
        encoding: 'utf8',
      }).stdout.trim(),
      profiles: {
        configuration: {
          description: 'cfg',
          probes: ['node --version'],
          commands: ['npm run validate'],
        },
        static: {
          description: 'lint',
          probes: ['node --version'],
          commands: ['npm run lint'],
        },
        fast: {
          description: 'test',
          probes: ['node --version'],
          commands: ['npm test'],
        },
        full: {
          description: 'full',
          probes: ['node --version'],
          commands: ['npm run validate', 'npm run lint', 'npm test'],
        },
      },
    }) + '\n',
  )
  mkdirSync(path.join(innerRoot, 'runtime/inbox/queue'), { recursive: true })
  writeFileSync(
    path.join(innerRoot, 'runtime/inbox/queue/req.md'),
    '# Greeting\nAdd greet(name).\n',
  )

  const initRes = spawnSync(
    panBin,
    [
      'init',
      '--request',
      'runtime/inbox/queue/req.md',
      '--workflow',
      'one-shot',
      '--json',
    ],
    { cwd: targetDir, env: cleanEnv, encoding: 'utf8' },
  )

  assert.equal(initRes.status, 0, initRes.stderr)

  const initJson = JSON.parse(initRes.stdout) as {
    run_id: string
    state_path: string
  }
  const runId = initJson.run_id
  const stateBefore = JSON.parse(
    readFileSync(path.join(innerRoot, initJson.state_path), 'utf8'),
  ) as { supervisor_card: { sha256: string } }

  assert.equal(
    spawnSync(
      panBin,
      [
        'governance',
        'attest-supervisor',
        runId,
        '--sha256',
        stateBefore.supervisor_card.sha256,
        '--json',
      ],
      { cwd: targetDir, env: cleanEnv, encoding: 'utf8' },
    ).status,
    0,
  )
  const prepRes = spawnSync(panBin, ['prepare', runId, '--json'], {
    cwd: targetDir,
    env: cleanEnv,
    encoding: 'utf8',
  })

  assert.equal(prepRes.status, 0, prepRes.stderr)

  const stateAfter = JSON.parse(
    readFileSync(path.join(innerRoot, initJson.state_path), 'utf8'),
  ) as { current_invocation: { id: string; json_path: string } }
  const invJson = JSON.parse(
    readFileSync(
      path.join(innerRoot, stateAfter.current_invocation.json_path),
      'utf8',
    ),
  ) as { delegation: { delivery_prompt_path: string } }
  const deliveryPrompt = readFileSync(
    path.join(innerRoot, invJson.delegation.delivery_prompt_path),
    'utf8',
  )

  const hookBin = path.join(process.cwd(), 'bin/pan-hook-agent-index')
  const startOut = spawnSync(hookBin, ['subagentStart'], {
    input: JSON.stringify({
      subagent_id: 'worker-sub-1',
      conversation_id: 'supervisor-conv-1',
      tool_call_id: 'tool-call-1',
      subagent_type: 'pan-spotfixer',
      task: deliveryPrompt,
    }),
    env: { ...process.env, PANCREATOR_ROOT: outerRoot },
    encoding: 'utf8',
  })

  assert.equal(startOut.status, 0, startOut.stderr)

  assert.equal(
    findAgentHarnessRoot(outerRoot, 'worker-sub-1'),
    path.resolve(innerRoot),
  )

  const innerIndex = readIndex(innerRoot)
  const innerWorker = innerIndex.agents.find(
    (entry) => entry.agent_id === 'worker-sub-1',
  )

  assert.ok(innerWorker)
  assert.equal(innerWorker.run_id, runId)
  assert.equal(innerWorker.invocation_id, stateAfter.current_invocation.id)

  const decision1 = resolvePreToolDecision(
    outerRoot,
    JSON.stringify({
      hook_event_name: 'preToolUse',
      conversation_id: 'worker-sub-1',
      tool_name: 'Shell',
      tool_input: { command: 'git status' },
      workspace_roots: [targetDir],
    }),
  )

  assert.equal(decision1.permission, 'deny')
  assert.ok(existsSync(path.join(innerRoot, 'runtime/policy-clauses')))
  assert.ok(!existsSync(path.join(outerRoot, 'runtime/policy-clauses')))

  const decision2 = resolvePreToolDecision(
    outerRoot,
    JSON.stringify({
      hook_event_name: 'preToolUse',
      conversation_id: 'worker-sub-1',
      tool_name: 'Shell',
      tool_input: { command: 'git status' },
      workspace_roots: [targetDir],
    }),
  )

  assert.equal(decision2.permission, 'allow')

  const promptCtx = resolvePromptContext(
    outerRoot,
    JSON.stringify({
      hook_event_name: 'postToolUse',
      conversation_id: 'worker-sub-1',
      tool_name: 'Shell',
      tool_input: { command: 'git status' },
      workspace_roots: [targetDir],
    }),
  )

  assert.equal(promptCtx.continue, true)

  const clauseFiles = readdirSync(
    path.join(innerRoot, 'runtime/policy-clauses'),
  )
  const receiptFiles = clauseFiles.filter(
    (name) => name.endsWith('.jsonl') && !name.endsWith('.fired.jsonl'),
  )

  assert.ok(
    receiptFiles.length > 0,
    `Expected receipt ledger under innerRoot/runtime/policy-clauses, got: ${clauseFiles.join(', ')}`,
  )

  const receiptEntries = receiptFiles.flatMap((name) =>
    readFileSync(path.join(innerRoot, 'runtime/policy-clauses', name), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) => JSON.parse(line) as { policy_id?: string; scope?: string },
      ),
  )

  assert.ok(receiptEntries.length > 0)
})

function initTargetGitWorkspace(workspace: string): void {
  mkdirSync(workspace, { recursive: true })
  writeFileSync(path.join(workspace, 'README.md'), '# target\n')
  fixtureGit(['init', '-q', '-b', 'main'], { cwd: workspace, encoding: 'utf8' })
  fixtureGit(['config', 'user.email', 'test@example.com'], {
    cwd: workspace,
    encoding: 'utf8',
  })
  fixtureGit(['config', 'user.name', 'Test User'], {
    cwd: workspace,
    encoding: 'utf8',
  })
  fixtureGit(['add', '.'], { cwd: workspace, encoding: 'utf8' })
  fixtureGit(['commit', '-qm', 'init'], { cwd: workspace, encoding: 'utf8' })
}

function configureTargetHarness(
  harnessRoot: string,
  mode: 'embedded' | 'detached',
  workspaceRoot: string,
): void {
  const configPath = path.join(harnessRoot, 'config.json')
  const raw = readFileSync(configPath, 'utf8')
  const config = JSON.parse(raw) as Record<string, unknown>

  config.installation_mode = mode
  config.workspace_root = workspaceRoot
  config.state_root = 'runtime'

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
}

function runAgentIndexHook(
  outerRoot: string,
  event: 'subagentStart' | 'subagentStop',
  payload: Record<string, unknown>,
): void {
  const hookBin = path.join(process.cwd(), 'bin/pan-hook-agent-index')
  const result = spawnSync(hookBin, [event], {
    input: JSON.stringify(payload),
    env: { ...process.env, PANCREATOR_ROOT: outerRoot },
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 1_024 * 1_024,
  })

  assert.equal(result.status, 0, result.stderr)
}

function agentStatus(root: string, id: string): string | undefined {
  const { agents } = readIndex(root)
  const entry = agents.find((agent) => agent.agent_id === id)

  return entry?.status
}

test('TS-07: target root routes hooks without recursion', () => {
  const outerRoot = createTestTempDirectory('outer-routing-root-')
  const embeddedWorkspace = createTestTempDirectory('embedded-routing-ws-')
  const embeddedHarness = path.join(embeddedWorkspace, '.pancreator')
  const embeddedClone = checkpoint('one-shot@implement-prepared')

  assert.ok(embeddedClone.invocation)
  initTargetGitWorkspace(embeddedWorkspace)
  cloneTree(embeddedClone.root, embeddedHarness)
  configureTargetHarness(embeddedHarness, 'embedded', '..')

  const detachedWorkspace = createTestTempDirectory('detached-routing-ws-')
  const detachedClone = checkpoint('one-shot@implement-prepared')
  const detachedHarness = detachedClone.root

  assert.ok(detachedClone.invocation)
  initTargetGitWorkspace(detachedWorkspace)
  configureTargetHarness(detachedHarness, 'detached', detachedWorkspace)

  const outerConfig = {
    schema_version: 1,
    installation_mode: 'self_development',
    installations: [{ id: 'detached-app', path: detachedHarness }],
  }

  writeFileSync(
    path.join(outerRoot, 'package.json'),
    `${JSON.stringify({ name: 'pancreator-v2-prototype' }, null, 2)}\n`,
  )
  writeFileSync(
    path.join(outerRoot, 'config.json'),
    `${JSON.stringify(outerConfig, null, 2)}\n`,
  )

  const embRoots = { workspace_roots: [embeddedWorkspace] }
  // The registered detached install must win over an embedded decoy.
  const decoy = path.join(detachedWorkspace, '.pancreator')

  mkdirSync(decoy)
  writeFileSync(
    path.join(decoy, 'config.json'),
    JSON.stringify({
      schema_version: 1,
      installation_mode: 'embedded',
      workspace_root: '..',
    }),
  )

  const detRoots = { workspace_roots: [detachedWorkspace] }
  const outRoots = { workspace_roots: [outerRoot] }

  assert.equal(
    resolveTargetHarnessRoot(outerRoot, embRoots),
    path.resolve(embeddedHarness),
  )
  assert.equal(resolveTargetHarnessRoot(embeddedHarness, embRoots), null)
  assert.equal(
    resolveTargetHarnessRoot(outerRoot, detRoots),
    path.resolve(detachedHarness),
  )
  assert.equal(resolveTargetHarnessRoot(detachedHarness, detRoots), null)
  assert.equal(resolveTargetHarnessRoot(outerRoot, outRoots), null)

  const detInvId = detachedClone.invocation.invocation_id
  const detCard = `runtime/logs/workflows/${detachedClone.runId}/agent/invocations/${detInvId}.md`

  handleSubagentStart(detachedHarness, {
    event: 'subagentStart',
    subagent_id: 'detached-worker-1',
    conversation_id: 'detached-sup-1',
    task: `Read ${detCard}`,
    subagent_type: 'pan-spotfixer',
    tool_call_id: 'call-det-1',
  })

  const detPrePayload = JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'detached-worker-1',
    tool_name: 'Shell',
    tool_input: { command: 'git status' },
    workspace_roots: [detachedWorkspace],
  })
  const detachedPre1 = resolvePreToolDecision(outerRoot, detPrePayload)
  const detClauseDir = path.join(detachedHarness, 'runtime/policy-clauses')
  const outClauseDir = path.join(outerRoot, 'runtime/policy-clauses')

  assert.equal(detachedPre1.permission, 'deny')
  assert.equal(existsSync(detClauseDir), true)
  assert.equal(existsSync(outClauseDir), false)

  const detachedPre2 = resolvePreToolDecision(outerRoot, detPrePayload)

  assert.equal(detachedPre2.permission, 'allow')

  const detPostPayload = JSON.stringify({
    hook_event_name: 'postToolUse',
    conversation_id: 'detached-worker-1',
    tool_name: 'Shell',
    tool_input: { command: 'git status' },
    workspace_roots: [detachedWorkspace],
  })
  const detachedPost = resolvePromptContext(outerRoot, detPostPayload)

  assert.equal(detachedPost.continue, true)

  const detClauseFiles = readdirSync(detClauseDir)
  const detachedReceipts = detClauseFiles.filter(
    (name) => name.endsWith('.jsonl') && !name.endsWith('.fired.jsonl'),
  )

  assert.ok(detachedReceipts.length > 0)

  const embInvId = embeddedClone.invocation.invocation_id
  const embCard = `runtime/logs/workflows/${embeddedClone.runId}/agent/invocations/${embInvId}.md`

  handleSubagentStart(embeddedHarness, {
    event: 'subagentStart',
    subagent_id: 'embedded-worker-1',
    conversation_id: 'embedded-sup-1',
    task: `Read ${embCard}`,
    subagent_type: 'pan-spotfixer',
    tool_call_id: 'call-emb-1',
  })

  const embPrePayload = JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'embedded-worker-1',
    tool_name: 'Shell',
    tool_input: { command: 'git status' },
    workspace_roots: [embeddedWorkspace],
  })
  const embeddedPre = resolvePreToolDecision(outerRoot, embPrePayload)
  const embClauseDir = path.join(embeddedHarness, 'runtime/policy-clauses')

  assert.equal(embeddedPre.permission, 'deny')
  assert.equal(existsSync(embClauseDir), true)
  assert.equal(existsSync(outClauseDir), false)

  const embPostPayload = JSON.stringify({
    hook_event_name: 'postToolUse',
    conversation_id: 'embedded-worker-1',
    tool_name: 'Shell',
    tool_input: { command: 'git status' },
    workspace_roots: [embeddedWorkspace],
  })
  const embeddedPost = resolvePromptContext(outerRoot, embPostPayload)

  assert.equal(embeddedPost.continue, true)
})

test('TS-08: agent index preserves harness_root across resume', () => {
  const outerRoot = createTestTempDirectory('outer-resume-root-')
  const targetWorkspace = createTestTempDirectory('resume-target-ws-')
  const innerRoot = path.join(targetWorkspace, '.pancreator')
  const innerClone = checkpoint('one-shot@implement-prepared')

  assert.ok(innerClone.invocation)
  writeFileSync(
    path.join(outerRoot, 'package.json'),
    `${JSON.stringify({ name: 'pancreator-v2-prototype' }, null, 2)}\n`,
  )
  writeFileSync(path.join(outerRoot, 'config.json'), '{}\n')

  initTargetGitWorkspace(targetWorkspace)
  cloneTree(innerClone.root, innerRoot)
  configureTargetHarness(innerRoot, 'embedded', '..')

  const invId = innerClone.invocation.invocation_id
  const cardRef = `runtime/logs/workflows/${innerClone.runId}/agent/invocations/${invId}.md`
  const initialPrompt = `**Harness root** \`${innerRoot}\`\nRead ${cardRef}`

  handleSubagentStart(outerRoot, {
    event: 'subagentStart',
    subagent_id: 'direct-resume-1',
    conversation_id: 'sup-resume-1',
    task: initialPrompt,
    subagent_type: 'pan-spotfixer',
  })
  handleSubagentStart(outerRoot, {
    event: 'subagentStart',
    subagent_id: 'direct-resume-1',
    conversation_id: 'sup-resume-1',
    task: 'Follow-up turn omitting the Harness root header.',
    subagent_type: 'pan-spotfixer',
  })

  assert.equal(
    findAgentHarnessRoot(outerRoot, 'direct-resume-1'),
    path.resolve(innerRoot),
  )

  runAgentIndexHook(outerRoot, 'subagentStart', {
    subagent_id: 'hook-resume-1',
    conversation_id: 'sup-resume-1',
    tool_call_id: 'call-resume-1',
    subagent_type: 'pan-spotfixer',
    task: initialPrompt,
  })
  runAgentIndexHook(outerRoot, 'subagentStop', {
    subagent_id: 'hook-resume-1',
    conversation_id: 'sup-resume-1',
    status: 'completed',
  })

  assert.equal(agentStatus(innerRoot, 'hook-resume-1'), 'completed')

  runAgentIndexHook(outerRoot, 'subagentStart', {
    subagent_id: 'hook-resume-1',
    conversation_id: 'sup-resume-1',
    tool_call_id: 'call-resume-2',
    subagent_type: 'pan-spotfixer',
    task: 'Continue addressing the edge case without repeating Harness root.',
  })

  assert.equal(
    findAgentHarnessRoot(outerRoot, 'hook-resume-1'),
    path.resolve(innerRoot),
  )
  assert.equal(agentStatus(innerRoot, 'hook-resume-1'), 'running')

  const resumedPayload = JSON.stringify({
    hook_event_name: 'preToolUse',
    conversation_id: 'hook-resume-1',
    tool_name: 'Shell',
    tool_input: { command: 'git status' },
  })
  const resumedDecision = resolvePreToolDecision(outerRoot, resumedPayload)
  const innerClauseDir = path.join(innerRoot, 'runtime/policy-clauses')
  const outerClauseDir = path.join(outerRoot, 'runtime/policy-clauses')

  assert.equal(resumedDecision.permission, 'deny')
  assert.equal(existsSync(innerClauseDir), true)
  assert.equal(existsSync(outerClauseDir), false)

  runAgentIndexHook(outerRoot, 'subagentStop', {
    subagent_id: 'hook-resume-1',
    conversation_id: 'sup-resume-1',
    status: 'completed',
  })

  assert.equal(agentStatus(innerRoot, 'hook-resume-1'), 'completed')
})

test('TS-09: parallel subagentStop mirrors independently to target', () => {
  const outerRoot = createTestTempDirectory('outer-parallel-stop-')
  const targetWorkspace = createTestTempDirectory('parallel-stop-ws-')
  const innerRoot = path.join(targetWorkspace, '.pancreator')

  writeFileSync(
    path.join(outerRoot, 'package.json'),
    `${JSON.stringify({ name: 'pancreator-v2-prototype' }, null, 2)}\n`,
  )
  writeFileSync(path.join(outerRoot, 'config.json'), '{}\n')

  initTargetGitWorkspace(targetWorkspace)
  cloneTree(sharedFixture(), innerRoot)
  configureTargetHarness(innerRoot, 'embedded', '..')

  handlePreToolUse(outerRoot, {
    event: 'preToolUse',
    conversation_id: 'supervisor-p4-conv',
    tool_name: 'Task',
    tool_use_id: 'call-parallel-a',
    tool_input: {
      subagent_type: 'pan-coder',
      description: 'Parallel coder',
    },
  })

  const briefDir = 'runtime/logs/workflows/run-p4/agent/invocations'

  runAgentIndexHook(outerRoot, 'subagentStart', {
    subagent_id: 'parallel-impl-a',
    conversation_id: 'supervisor-p4-conv',
    tool_call_id: 'call-parallel-a',
    agent_transcript_path: '/tmp/transcripts/parallel-impl-a.jsonl',
    subagent_type: 'pan-coder',
    task: `**Harness root** \`${innerRoot}\`\nRead ${briefDir}/98_implement-1_p4.implement-brief.md`,
  })
  runAgentIndexHook(outerRoot, 'subagentStart', {
    subagent_id: 'parallel-test-b',
    conversation_id: 'supervisor-p4-conv',
    tool_call_id: 'call-parallel-b',
    agent_transcript_path: '/tmp/transcripts/parallel-test-b.jsonl',
    subagent_type: 'pan-test-author',
    task: `**Harness root** \`${innerRoot}\`\nRead ${briefDir}/98_implement-1_p4.test-author-brief.md`,
  })

  assert.equal(agentStatus(innerRoot, 'parallel-impl-a'), 'running')
  assert.equal(agentStatus(innerRoot, 'parallel-test-b'), 'running')

  runAgentIndexHook(outerRoot, 'subagentStop', {
    subagent_id: 'parallel-impl-a',
    conversation_id: 'supervisor-p4-conv',
    status: 'completed',
  })

  assert.equal(agentStatus(innerRoot, 'parallel-impl-a'), 'completed')
  assert.equal(agentStatus(innerRoot, 'parallel-test-b'), 'running')

  runAgentIndexHook(outerRoot, 'subagentStop', {
    conversation_id: 'supervisor-p4-conv',
    agent_transcript_path: '/tmp/transcripts/parallel-test-b.jsonl',
    status: 'completed',
  })

  assert.equal(agentStatus(innerRoot, 'parallel-impl-a'), 'completed')
  assert.equal(agentStatus(innerRoot, 'parallel-test-b'), 'completed')
})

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
