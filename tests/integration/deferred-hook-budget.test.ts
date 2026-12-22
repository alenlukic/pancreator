import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createRun } from '../../src/lib/engine/create-run.js'
import { abortRun } from '../../src/lib/engine/run-status.js'
import { attestSupervisorCard } from '../../src/lib/governance/supervisor-card.js'
import { recordDelegatedWorker } from '../../src/lib/engine/delegated-workers.js'
import { missingDeferredDelivery } from '../../src/lib/engine/deferred-delivery-evidence.js'
import { deliveryScope } from '../../src/lib/governance/prompt-context/deferred.js'
import { loadTurnReminderRegistry } from '../../src/lib/governance/prompt-context/registry.js'
import {
  readClauseFired,
  readClauseReceipts,
} from '../../src/lib/policy-clause.js'
import { deferredClauseGroups } from '../../src/lib/policy-deferred.js'
import { loadPolicyCatalog } from '../../src/lib/policies.js'
import { readJson, writeJsonAtomic } from '../../src/lib/io.js'
import type { Policy } from '../../src/lib/types.js'
import { createFixture, createTestTempDirectory } from '../fixture-template.js'
import { checkpoint } from './delivery-helpers.js'

const CLI_ROOT = process.cwd()
const LONG = `Agents MUST preserve the complete fixture. ${'界🙂 normative text. '.repeat(700)}END-OF-CLAUSE.`

function installEntryPoints(root: string) {
  for (const name of [
    'pan',
    'run-built',
    'pan-run',
    'pan-hook-governance-reminder',
    'pan-hook-deferred-clause',
    'pan-hook-adapter',
    'pan-hook-agent-index',
    'pan-hook-shell-monitor',
  ]) {
    copyFileSync(path.join(CLI_ROOT, 'bin', name), path.join(root, 'bin', name))
  }

  if (!existsSync(path.join(root, 'dist'))) {
    symlinkSync(path.join(CLI_ROOT, 'dist'), path.join(root, 'dist'), 'dir')
  }
}

function invoke(
  root: string,
  executable: string,
  args: string[],
  payload?: unknown,
  env: NodeJS.ProcessEnv = {},
  cwd = root,
) {
  const result = spawnSync(executable, args, {
    cwd,
    input: payload === undefined ? undefined : JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      PANCREATOR_ROOT: root,
      PANCREATOR_BUILD_READY: '1',
      CURSOR_CONVERSATION_ID: '',
      PAN_HOST_SESSION_ID: '',
      ...env,
    },
  })
  assert.equal(
    result.status,
    0,
    result.stderr || result.error?.message || 'command failed',
  )
  return result.stdout
}

function hook(
  root: string,
  host: 'cursor' | 'vscode' | 'copilot-cli' | 'codex' | 'claude',
  event: string,
  id: string,
  tool: string,
  input: unknown = {},
) {
  const script =
    event === 'preToolUse'
      ? 'pan-hook-deferred-clause'
      : 'pan-hook-governance-reminder'
  const payload =
    host === 'copilot-cli'
      ? { sessionId: id, toolName: tool, toolArgs: input, cwd: root }
      : {
          conversation_id: id,
          session_id: id,
          hook_event_name: event,
          tool_name: tool,
          tool_input: input,
          cwd: root,
        }
  const raw =
    host === 'cursor'
      ? invoke(root, path.join(root, 'bin', script), [], payload)
      : invoke(
          root,
          path.join(root, 'bin/pan-hook-adapter'),
          [event, script],
          payload,
          host === 'codex' || host === 'claude' ? { PAN_HOOK_HOST: host } : {},
        )
  return raw.trim()
    ? (JSON.parse(raw) as {
        permission?: string
        permissionDecision?: string
        agent_message?: string
        permissionDecisionReason?: string
        additional_context?: string
        additionalContext?: string
      })
    : null
}

test('host shell hooks deliver the same deferred policy in a fresh session', () => {
  const root = createFixture()
  installEntryPoints(root)
  let policyDigest: string | undefined

  for (const [host, tool] of [
    ['cursor', 'Shell'],
    ['vscode', 'run_in_terminal'],
    ['copilot-cli', 'bash'],
    ['codex', 'Bash'],
  ] as const) {
    const pre = () =>
      hook(root, host, 'preToolUse', host, tool, {
        command: './bin/pan-run -- node --version',
      })
    const first = pre()
    assert.equal(first?.permission ?? first?.permissionDecision, 'deny', host)
    const receipt = readClauseReceipts(root, host).find(
      (entry) =>
        entry.policy_id === 'DELEGATE-001' && entry.trigger === 'tool:shell',
    )
    assert.ok(receipt, host)
    policyDigest ??= receipt.sha256
    assert.equal(receipt.sha256, policyDigest, host)
    const retry = pre()
    assert.equal(
      retry?.permission ?? retry?.permissionDecision ?? 'allow',
      'allow',
      host,
    )
  }
})

test('Claude Code receives a deferred clause beside the call and still holds a remote push', () => {
  const root = createFixture()
  installEntryPoints(root)

  const file = path.join(root, 'governance/policies/DELEGATE-001.json')
  const policy = readJson(file) as Policy

  policy.instructions.push({
    text: 'Fixture clause for a remote push.',
    audience: ['agent'],
    load: 'tool:git-remote',
  })
  writeJsonAtomic(file, policy)

  const call = (command: string) =>
    hook(root, 'claude', 'preToolUse', 'claude', 'Bash', { command })
  const first = call('node --version')

  assert.equal(first?.permissionDecision, undefined)
  assert.match(first?.additionalContext ?? '', /DELEGATE-001/u)
  assert.equal(call('node --version'), null)
  assert.equal(call('git push origin main')?.permissionDecision, 'deny')
})

test('a one-shot launch and a goal receive no policy text from hooks', () => {
  for (const prompt of [
    '/pan-start one-shot: add a flag',
    '/pan-goal add a flag',
  ]) {
    const root = createFixture()
    installEntryPoints(root)

    const environment = { PAN_HOOK_HOST: 'claude' }
    const adapter = path.join(root, 'bin/pan-hook-adapter')
    const reminder = (text: string) =>
      invoke(
        root,
        adapter,
        ['beforeSubmitPrompt', 'pan-hook-governance-reminder'],
        {
          session_id: 'lean',
          hook_event_name: 'UserPromptSubmit',
          prompt: text,
          cwd: root,
        },
        environment,
      )

    assert.equal(reminder(prompt).trim(), '', prompt)

    const call = (command: string) =>
      hook(root, 'claude', 'preToolUse', 'lean', 'Bash', { command })

    assert.equal(call('node --version'), null, prompt)
    assert.equal(
      call('git push origin main')?.permissionDecision,
      'deny',
      prompt,
    )
    // An ordinary later prompt returns the conversation to normal reminders.
    assert.match(reminder('What changed?'), /Role: unbound/u, prompt)
  }
})

test('the approval of a lean plan keeps the session lean, and the closed run ends it', () => {
  const root = createFixture()
  installEntryPoints(root)

  const reminder = (prompt: string) =>
    invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['beforeSubmitPrompt', 'pan-hook-governance-reminder'],
      {
        session_id: 'approval',
        hook_event_name: 'UserPromptSubmit',
        prompt,
        cwd: root,
      },
      { PAN_HOOK_HOST: 'claude' },
    ).trim()

  // The session picks the workflow, so the prompt need not name one.
  assert.equal(reminder('/pan-start Add a fee to each cart'), '')

  const run = createRun(root, {
    workflowSlug: 'standard',
    lean: true,
    requestPath: 'request.md',
  })

  attestSupervisorCard(
    root,
    run.run_id,
    run.supervisor_card?.sha256 ?? '',
    'launch_packet',
  )

  // A Claude subagent call names the subagent beside the session it runs in.
  const workerCall = (session: string) =>
    invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['preToolUse', 'pan-hook-deferred-clause'],
      {
        session_id: session,
        agent_id: `${session}-worker`,
        agent_type: 'pan-planner',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'node --version' },
        cwd: root,
      },
      { PAN_HOOK_HOST: 'claude' },
    ).trim()

  assert.equal(workerCall('approval'), '')
  assert.match(workerCall('unrelated'), /DELEGATE-001/u)

  assert.equal(reminder('Approved, go ahead.'), '')
  assert.equal(reminder(`/pan-resume ${run.run_id}`), '')

  abortRun(root, run.run_id, 'Done.')
  assert.match(reminder('What changed?'), /Role: unbound/u)
})

test('a start that chooses a systematic workflow gains the supervisor reminders', () => {
  const root = createFixture()
  installEntryPoints(root)

  const reminder = (prompt: string) =>
    invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['beforeSubmitPrompt', 'pan-hook-governance-reminder'],
      {
        session_id: 'systematic',
        hook_event_name: 'UserPromptSubmit',
        prompt,
        cwd: root,
      },
      { PAN_HOOK_HOST: 'claude' },
    ).trim()
  const call = () =>
    hook(root, 'claude', 'preToolUse', 'systematic', 'Bash', {
      command: 'node --version',
    })

  assert.equal(reminder('/pan-start Plan a new billing service'), '')
  assert.equal(call(), null)

  const planning = createRun(root, {
    workflowSlug: 'planning',
    requestPath: 'request.md',
  })

  assert.match(call()?.additionalContext ?? '', /DELEGATE-001/u)
  assert.match(reminder('Go on.'), /Role: regular-supervisor/u)

  const launch = () =>
    invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['preToolUse', 'pan-hook-deferred-clause'],
      {
        session_id: 'systematic',
        hook_event_name: 'PreToolUse',
        tool_name: 'Agent',
        tool_input: { subagent_type: 'pan-coder', prompt: 'Read the card.' },
        cwd: root,
      },
      { PAN_HOOK_HOST: 'claude' },
    ).trim()

  // Its approved plan routes into a lean run, and the supervision ends.
  abortRun(root, planning.run_id, 'Approved.')

  const routed = createRun(root, {
    workflowSlug: 'delivery',
    lean: true,
    requestPath: 'request.md',
  })

  attestSupervisorCard(
    root,
    routed.run_id,
    routed.supervisor_card?.sha256 ?? '',
    'launch_packet',
  )
  // The session launches the routed run in the turn that approved the plan.
  assert.equal(launch(), '')
  assert.equal(reminder('Go on.'), '')
})

test('Codex prompt hooks recognize a Pan Start skill mention', () => {
  const root = createFixture()
  installEntryPoints(root)

  for (const { prompt, role } of [
    {
      prompt:
        '[$pan-start](/workspace/.agents/skills/pan-start/SKILL.md) Check the project',
      role: null,
    },
    { prompt: '$pan-start Check the project', role: null },
    { prompt: 'Describe $pan-start', role: 'unbound' },
    { prompt: '$pan-starting Check the project', role: 'unbound' },
  ]) {
    const output = invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['beforeSubmitPrompt', 'pan-hook-governance-reminder'],
      {
        session_id: prompt,
        hook_event_name: 'UserPromptSubmit',
        prompt,
        cwd: root,
      },
      { PAN_HOOK_HOST: 'codex' },
    )
    if (role === null) {
      assert.equal(output.trim(), '', prompt)
      continue
    }

    const response = JSON.parse(output).hookSpecificOutput
    assert.equal(response.hookEventName, 'UserPromptSubmit')
    assert.equal(
      /^Role: (.+)$/mu.exec(response.additionalContext)?.[1],
      role,
      prompt,
    )
  }
})

test('Codex defers start reminders until the CLI selects the workflow', () => {
  const root = createFixture()
  installEntryPoints(root)
  const policyPath = path.join(root, 'governance/policies/DELEGATE-001.json')
  const policy = readJson(policyPath) as Policy
  policy.instructions.push({
    text: 'Fixture clause for a remote push.',
    audience: ['agent'],
    load: 'tool:git-remote',
  })
  writeJsonAtomic(policyPath, policy)
  const adapter = path.join(root, 'bin/pan-hook-adapter')
  const cli = path.join(root, 'dist/src/cli.js')
  const prompt = (id: string, text: string) =>
    invoke(
      root,
      adapter,
      ['beforeSubmitPrompt', 'pan-hook-governance-reminder'],
      {
        session_id: id,
        hook_event_name: 'UserPromptSubmit',
        prompt: text,
        cwd: root,
      },
      { PAN_HOOK_HOST: 'codex' },
    ).trim()
  const select = (id: string, args: string[]) =>
    JSON.parse(
      invoke(root, process.execPath, [cli, ...args], undefined, {
        CODEX_THREAD_ID: id,
      }),
    )
  const pre = (
    id: string,
    command = './bin/pan-run -- node --version',
    child?: string,
  ) => {
    const output = invoke(
      root,
      adapter,
      ['preToolUse', 'pan-hook-deferred-clause'],
      {
        session_id: id,
        hook_event_name: 'PreToolUse',
        ...(child ? { agent_id: child } : {}),
        tool_name: 'exec_command',
        tool_input: { cmd: command },
        cwd: root,
      },
      { PAN_HOOK_HOST: 'codex' },
    ).trim()
    return output ? JSON.parse(output).permissionDecision : undefined
  }

  for (const [id, text, route] of [
    ['implicit', '$pan-start Fix a typo in README.md', []],
    [
      'explicit',
      '[$pan-start](/workspace/.agents/skills/pan-start/SKILL.md) one-shot: Fix a typo',
      ['--workflow', 'one-shot'],
    ],
  ] as const) {
    assert.equal(prompt(id, text), '')
    assert.equal(
      pre(id),
      undefined,
      'the pending route defers ordinary shell policy',
    )
    const stdout = invoke(
      root,
      path.join(root, 'bin/pan-run'),
      [
        '--',
        './bin/pan',
        'start',
        '--request',
        'request.md',
        ...route,
        '--json',
      ],
      undefined,
      { CODEX_THREAD_ID: id },
    )
    const packet = JSON.parse(stdout)
    const { run_id: runId } = packet
    const repeated = select(id, ['start', '--run', runId, '--json'])
    assert.equal(packet.prompt, repeated.prompt)
    assert.equal(packet.finish, repeated.finish)
    assert.doesNotMatch(stdout, /\[truncated; original=/u)
    assert.equal(hook(root, 'codex', 'postToolUse', id, 'exec_command'), null)
    assert.equal(pre(id), undefined)
    assert.equal(pre(id, undefined, `${id}-child`), undefined)
    invoke(
      root,
      adapter,
      ['subagentStart', 'pan-hook-agent-index', 'subagentStart'],
      {
        session_id: id,
        agent_id: `${id}-indexed-child`,
        hook_event_name: 'SubagentStart',
        cwd: root,
      },
      { PAN_HOOK_HOST: 'codex' },
    )
    assert.equal(pre(`${id}-indexed-child`), undefined)
    assert.ok(pre(id, 'git push origin main', `${id}-child`) === 'deny')
    assert.equal(pre(`${id}-other`), 'deny')
    // The session stays lean for as long as the run it launched is live.
    assert.equal(prompt(id, 'Go ahead.'), '')
    select(id, ['abort', runId])
    assert.match(prompt(id, 'What changed?'), /Role: unbound/u)
    assert.equal(pre(`${id}-indexed-child`), 'deny')
    assert.equal(pre(id, undefined, `${id}-next-child`), 'deny')
  }

  const planning = 'planning'
  assert.equal(
    prompt(planning, '$pan-start planning: compare one-shot and standard'),
    '',
  )
  assert.equal(pre(planning), undefined)
  const { run_id: runId } = select(planning, [
    'init',
    '--workflow',
    'planning',
    '--request',
    'request.md',
  ])
  assert.equal(pre(planning), 'deny')
  const context = hook(
    root,
    'codex',
    'postToolUse',
    planning,
    'exec_command',
  )?.additionalContext
  assert.match(context ?? '', /Role: regular-supervisor/u)
  assert.equal(pre(planning, undefined, 'planner-child'), 'deny')
  const blocked = spawnSync(process.execPath, [cli, 'prepare', runId], {
    cwd: root,
    env: { ...process.env, PANCREATOR_ROOT: root, CODEX_THREAD_ID: planning },
    encoding: 'utf8',
  })
  assert.match(blocked.stderr + blocked.stdout, /SUPERVISOR_CARD_UNATTESTED/u)

  const goal = 'goal'
  assert.equal(
    prompt(
      goal,
      '[$pan-goal](/workspace/.agents/skills/pan-goal/SKILL.md) Fix a typo',
    ),
    '',
  )
  assert.equal(pre(goal), undefined)
  assert.equal(pre(goal, undefined, 'goal-child'), undefined)
  assert.match(prompt(goal, 'What changed?'), /Role: unbound/u)
  assert.equal(pre(goal), 'deny')
})

for (const [tool, input, trigger] of [
  ['Bash', { command: 'node --version' }, 'tool:shell'],
  ['exec_command', { cmd: 'node --version' }, 'tool:shell'],
  ['spawn_agent', { agent_type: 'pan-planner' }, 'tool:delegation'],
] as const) {
  test(`Codex ${tool} loads deferred ${trigger} clauses before the tool call`, () => {
    const root = createFixture()
    installEntryPoints(root)
    const id = 'codex-policy-smoke'
    const pre = () => hook(root, 'codex', 'preToolUse', id, tool, input)
    const denied = pre()

    assert.equal(denied?.permissionDecision, 'deny')
    assert.match(denied.permissionDecisionReason ?? '', /DELEGATE-001/u)
    assert.ok(
      readClauseReceipts(root, id).some(
        (entry) =>
          entry.policy_id === 'DELEGATE-001' && entry.trigger === trigger,
      ),
    )
    assert.equal(pre(), null)
  })
}

test('a broken policy cannot veto repair through the installed hooks', () => {
  const root = createFixture()
  installEntryPoints(root)
  writeFileSync(path.join(root, 'governance/policies/ASK-001.json'), '{')
  const input = { command: 'git status' }
  const cursor = hook(root, 'cursor', 'preToolUse', 'repair', 'Shell', input)
  assert.equal(cursor?.permission, 'allow')
  assert.match(cursor.agent_message ?? '', /could not deliver/u)

  for (const payload of [
    { session_id: 'repair', tool_name: 'run_in_terminal', tool_input: input },
    { sessionId: 'repair', toolName: 'bash', toolArgs: input },
  ]) {
    const output = invoke(
      root,
      path.join(root, 'bin/pan-hook-adapter'),
      ['preToolUse', 'pan-hook-deferred-clause'],
      payload,
    )
    const response = JSON.parse(output)
    assert.equal(response.permissionDecision, undefined)
    assert.equal(response.hookSpecificOutput.permissionDecision, undefined)
    assert.equal(response.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.match(response.additionalContext, /could not deliver/u)
  }
})

function commandFrom(text: string, policyId: string): string {
  const lines = text.split('\n')
  const index = lines.findIndex((part) =>
    part.startsWith(`Retrieve ${policyId} (`),
  )
  assert.ok(index >= 0, text)
  const line = lines[index + 1]
  assert.ok(line.startsWith('`') && line.endsWith('`'))
  const command = line.slice(1, -1)
  assert.ok(Buffer.byteLength(command) <= 400, command)
  return command
}

function pullRequestPath(root: string, command: string): string | null {
  const relative =
    / --request @harness\/(runtime\/policy-clauses\/pulls\/[0-9a-f]{64}\.json)$/u.exec(
      command,
    )?.[1]
  return relative ? path.join(root, relative) : null
}

// Exercise the same long absolute path that occurs on real linked worktrees,
// irrespective of how short the test runner's scratch root happens to be.
function longPathCheckpoint() {
  const parent = createTestTempDirectory('long-pull-')
  const padding = Math.max(1, 165 - Buffer.byteLength(parent))
  const deep = path.join(parent, 'x'.repeat(padding))
  mkdirSync(deep, { recursive: true })
  const previous = process.env.PANCREATOR_TEST_TMP
  process.env.PANCREATOR_TEST_TMP = deep

  try {
    return checkpoint('delivery@implement-prepared')
  } finally {
    if (previous === undefined) {
      delete process.env.PANCREATOR_TEST_TMP
    } else {
      process.env.PANCREATOR_TEST_TMP = previous
    }
  }
}

function executePull(
  root: string,
  command: string,
  worker?: string,
  cwd = root,
) {
  // Real pan-run and pan entrypoints; the fixture points at the already-built CLI.
  return invoke(
    root,
    'bash',
    ['-c', command],
    undefined,
    worker ? { CURSOR_CONVERSATION_ID: worker } : {},
    cwd,
  )
}

for (const host of ['cursor', 'vscode'] as const) {
  test(`${host}: oversized deferred bodies use bounded pull fallback and no hook receipt`, () => {
    const root = createFixture()
    installEntryPoints(root)
    const file = path.join(root, 'governance/policies/BROWSER-001.json')
    const policy = readJson(file) as Policy
    policy.instructions.push({
      text: LONG,
      audience: ['agent'],
      load: 'tool:browser',
    })
    writeJsonAtomic(file, policy)
    const catalogPolicy = loadPolicyCatalog(root).get('BROWSER-001')
    assert.ok(catalogPolicy)
    const group = deferredClauseGroups(catalogPolicy, 'supervisor', {
      shell: true,
      delegation: true,
    }).find((entry) => entry.trigger === 'tool:browser')
    assert.ok(group)
    const budget = loadTurnReminderRegistry(root).byte_budget
    assert.ok(Buffer.byteLength(LONG) > budget)
    const id = 'budget-' + host
    const pre = () => hook(root, host, 'preToolUse', id, 'new_page')
    const denied = pre()
    assert.equal(denied?.permission ?? denied?.permissionDecision, 'deny')
    const message =
      denied?.agent_message ?? denied?.permissionDecisionReason ?? ''
    assert.ok(Buffer.byteLength(message) <= budget)
    assert.doesNotMatch(message, /END-OF-CLAUSE/u)
    assert.deepEqual(readClauseReceipts(root, id), [])
    assert.ok(
      readClauseFired(root, id).some((entry) => entry.sha256 === group.sha256),
    )
    const stillDenied = pre()
    assert.equal(
      stillDenied?.permission ?? stillDenied?.permissionDecision,
      'deny',
    )

    const post = hook(root, host, 'postToolUse', id, 'new_page')
    const context = post?.additional_context ?? post?.additionalContext ?? ''
    assert.ok(Buffer.byteLength(context) <= budget)
    assert.match(context, /Remember the operating principles/u)
    assert.doesNotMatch(context, /END-OF-CLAUSE/u)
    const command = commandFrom(context, 'BROWSER-001')
    assert.equal(command, commandFrom(message, 'BROWSER-001'))
    assert.deepEqual(readClauseReceipts(root, id), [])

    const output = executePull(root, command)
    assert.ok(
      output.includes(LONG),
      'pan-run must expose the complete clause rather than a truncated line',
    )
    assert.doesNotMatch(output, /\[truncated; original=/u)
    assert.ok(
      readClauseReceipts(root, 'session').some(
        (receipt) =>
          receipt.route === 'pull' && receipt.sha256 === group.sha256,
      ),
    )
    const retry = pre()
    assert.equal(
      retry?.permission ?? retry?.permissionDecision ?? 'allow',
      'allow',
    )
    const repeated = hook(root, host, 'postToolUse', id, 'new_page')
    assert.doesNotMatch(
      repeated?.additional_context ?? repeated?.additionalContext ?? '',
      /# Deferred policy clauses/u,
    )
  })
}

test('registered worker can retrieve an oversized shell clause without weakening the guard or sharing receipts', () => {
  const { root, state, invocation } = longPathCheckpoint()
  assert.ok(invocation)
  installEntryPoints(root)
  const file = path.join(
    root,
    'governance/registries/turn_reminder_profiles.json',
  )
  const registry = loadTurnReminderRegistry(root)
  registry.byte_budget = 1450
  writeJsonAtomic(file, registry)
  const id = 'budget-shell-worker'
  recordDelegatedWorker(root, state.run_id, {
    invocationId: invocation.invocation_id,
    handle: id,
    launchMode: 'background',
  })
  const delivery = deliveryScope(root, id)
  const shell = (command: string) =>
    hook(root, 'cursor', 'preToolUse', id, 'Shell', { command })
  const denied = shell('node --version')
  assert.equal(denied?.permission, 'deny')
  const message = denied?.agent_message ?? ''
  assert.ok(Buffer.byteLength(message) <= registry.byte_budget)
  const command = commandFrom(message, 'DELEGATE-001')
  assert.match(command, /^'.*bin\/pan-run' --request /u)
  const requestPath = pullRequestPath(root, command)
  assert.ok(requestPath, 'long paths must use a prepared pull request')
  const original = readFileSync(requestPath, 'utf8')
  const request = JSON.parse(original) as {
    argv: string[]
    cwd: string
    output: string
  }
  assert.equal(request.cwd, root)
  assert.equal(request.output, 'stream')
  assert.equal(
    request.argv[request.argv.indexOf('--invocation') + 1],
    invocation.invocation_id,
  )
  assert.equal(request.argv[request.argv.indexOf('--worker') + 1], id)
  assert.equal(
    request.argv[request.argv.indexOf('--trigger') + 1],
    'tool:shell',
  )
  const missing = missingDeferredDelivery(root, invocation)
  const expected = missing.find(
    (entry) =>
      entry.policy_id === 'DELEGATE-001' && entry.trigger === 'tool:shell',
  )
  assert.ok(expected, JSON.stringify(missing))
  assert.equal(
    readClauseReceipts(root, delivery.scope).some(
      (entry) => entry.sha256 === expected.sha256,
    ),
    false,
  )
  assert.equal(shell('node --version')?.permission, 'deny')
  const chained = shell(`${command}; node --version`)
  assert.equal(chained?.permission, 'deny')
  const sibling = 'another-worker'
  recordDelegatedWorker(root, state.run_id, {
    invocationId: invocation.invocation_id,
    handle: sibling,
    launchMode: 'background',
  })
  const siblingDenial = hook(root, 'cursor', 'preToolUse', sibling, 'Shell', {
    command,
  })
  assert.equal(
    siblingDenial?.permission,
    'deny',
    'a sibling cannot use this pull exemption',
  )
  // A modified file must not become a generic shell bypass. The execution
  // wrapper independently checks the digest even after the hook has allowed it.
  assert.equal(shell(command)?.permission, 'allow')
  const changed = { ...request, argv: ['node', '--version'] }
  writeFileSync(requestPath, JSON.stringify(changed))
  const tampered = spawnSync('bash', ['-c', command], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PANCREATOR_ROOT: root,
      PANCREATOR_BUILD_READY: '1',
      CURSOR_CONVERSATION_ID: id,
    },
  })
  assert.notEqual(tampered.status, 0)
  assert.match(tampered.stderr, /REQUEST_DIGEST_MISMATCH/u)
  assert.equal(
    shell(command)?.permission,
    'deny',
    'tampered request must not be exempted',
  )
  assert.equal(
    readFileSync(requestPath, 'utf8'),
    original,
    'denial reoffers the canonical request',
  )
  assert.equal(
    shell(command)?.permission,
    'allow',
    'pull must not deadlock on its own shell clause',
  )
  // The separate shell-monitor guard must also accept the advertised command.
  const monitor = invoke(
    root,
    path.join(root, 'bin/pan-hook-shell-monitor'),
    [],
    { command },
  )
  assert.equal(JSON.parse(monitor).permission, 'allow', monitor)
  // The request is resolved from the wrapper checkout, not the host cwd.
  const output = executePull(root, command, id, CLI_ROOT)
  const policy = delivery.policies.find(
    (entry) => entry.id === expected.policy_id,
  )
  assert.ok(policy)
  const group = deferredClauseGroups(
    policy,
    'agent',
    delivery.capabilities,
  ).find((entry) => entry.trigger === expected.trigger)
  assert.ok(group)

  for (const text of group.texts) {
    assert.ok(output.includes(text), text)
  }
  assert.ok(
    readClauseReceipts(root, delivery.scope).some(
      (receipt) => receipt.route === 'pull' && receipt.sha256 === group.sha256,
    ),
  )
  assert.deepEqual(readClauseReceipts(root, invocation.invocation_id), [])
  // The first response can also defer the smaller BROWSER shell group when
  // the two complete commands consume the budget. A retry may deliver it;
  // if a separate obligation still exists, it must not silently allow.
  const afterPull = shell('node --version')

  if (afterPull?.permission === 'deny') {
    assert.match(afterPull.agent_message ?? '', /BROWSER-001/u)
    assert.equal(shell('node --version')?.permission, 'allow')
  } else {
    assert.equal(afterPull?.permission, 'allow')
  }
  const remaining = missingDeferredDelivery(root, invocation)
  assert.ok(remaining.length > 0)
  assert.ok(remaining.every((entry) => entry.worker_id === sibling))
  assert.ok(
    !readClauseReceipts(root, deliveryScope(root, sibling).scope).some(
      (entry) => entry.sha256 === expected.sha256,
    ),
  )
})
