import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { resolveDeferredClause } from '../../src/lib/policy-clause.js'
import {
  policyDeliveryPlan,
  projectionTargetPath,
  workerCardHost,
} from '../../src/lib/projection.js'
import { deferredClauseCommand } from '../../src/lib/policy-deferred.js'
import { renderInvocationMarkdown } from '../../src/lib/render.js'
import { validateInvocationMarkdown } from '../../src/lib/validation.js'
import { createFixture } from '../fixture-template.js'
import { writeJson } from '../helpers.js'
import { checkpoint } from './delivery-helpers.js'
import { baseInvocation } from '../unit/render-helpers.js'

const COMMS_VSCODE = '.github/instructions/pan-chat-output.instructions.md'

test('unbound and goal cards resolve the same policies on each host', () => {
  const root = createFixture()
  const cli = path.resolve('dist/src/cli.js')

  for (const mode of ['unbound', 'goal']) {
    const cards = ['cursor', 'vscode', 'copilot-cli', 'codex', 'claude'].map(
      (host) => {
        const result = spawnSync(
          process.execPath,
          [cli, 'governance', 'card', '--mode', mode, '--json'],
          {
            cwd: root,
            encoding: 'utf8',
            timeout: 15_000,
            env: { ...process.env, PANCREATOR_ROOT: root, PAN_HOST: host },
          },
        )
        assert.equal(result.status, 0, result.stderr || result.stdout)
        const { sha256, policies } = JSON.parse(result.stdout)
        assert.ok(policies.includes('DELEGATE-001'))
        assert.equal(policies.includes('GOAL-001'), mode === 'goal')
        return { sha256, policies }
      },
    )

    for (const card of cards.slice(1)) {
      assert.deepEqual(card, cards[0])
    }
  }
})

test('a VS Code worker card points only at projected VS Code instructions', () => {
  const root = createFixture()
  const invocation = baseInvocation(root, 'delivery', 'remediate')
  const plan = () =>
    policyDeliveryPlan(root, invocation.policies, {
      executor: 'cursor',
      mode: 'self_development',
      host: 'vscode',
    })

  assert.ok(
    Object.values(plan()).every((entry) => entry.mode === 'inline'),
    'no VS Code file is projected yet, so every policy stays inline',
  )

  const target = projectionTargetPath(root, COMMS_VSCODE)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, 'projected\n')

  const delivery = plan()
  const comms = delivery['COMMS-001']

  assert.equal(comms?.mode, 'pointer')
  assert.equal(comms?.mode === 'pointer' && comms.target, COMMS_VSCODE)
  assert.equal(comms?.mode === 'pointer' && comms.host, 'vscode')
  assert.equal(delivery['DELEGATE-001']?.mode, 'inline')

  const pointed = { ...invocation, policy_delivery: delivery }
  const markdown = renderInvocationMarkdown(pointed)

  assert.ok(markdown.includes(`\`${COMMS_VSCODE}\``))
  assert.equal(validateInvocationMarkdown(pointed, markdown).passed, true)
})

test('a Cursor pointer records its host and an unknown host inlines', () => {
  const root = createFixture()
  const invocation = baseInvocation(root, 'delivery', 'remediate')
  const cursor = policyDeliveryPlan(root, invocation.policies, {
    executor: 'cursor',
    mode: 'self_development',
    host: 'cursor',
  })['COMMS-001']

  assert.equal(cursor?.mode === 'pointer' && cursor.host, 'cursor')
  assert.ok(
    Object.values(
      policyDeliveryPlan(root, invocation.policies, {
        executor: 'cursor',
        mode: 'self_development',
        host: null,
      }),
    ).every((entry) => entry.mode === 'inline'),
  )
})

test('the worker card host follows PAN_HOST, a Cursor id, then one enabled host', () => {
  const root = createFixture()

  assert.equal(workerCardHost(root, { PAN_HOST: 'vscode' }), 'vscode')
  assert.equal(workerCardHost(root, { PAN_HOST: 'copilot-cli' }), null)
  assert.equal(
    workerCardHost(root, { PAN_HOST: '', CURSOR_CONVERSATION_ID: 'c-1' }),
    'cursor',
  )
  assert.equal(
    workerCardHost(root, { PAN_HOST: '', CODEX_THREAD_ID: 'thread-1' }),
    'codex',
  )
  assert.equal(workerCardHost(root, { PAN_HOST: 'codex' }), 'codex')
  assert.equal(workerCardHost(root, { CLAUDECODE: '1' }), 'claude')
  assert.equal(
    workerCardHost(root, { PAN_HOST: 'cursor', CLAUDECODE: '1' }),
    'cursor',
  )
  assert.equal(workerCardHost(root, {}), 'cursor')
})

test('an invocation pull uses the prepared policy bytes and capabilities', () => {
  const { root, invocation, state } = checkpoint('delivery@implement-prepared')
  const active = state.current_invocation
  assert.ok(invocation && active)
  invocation.capabilities = { shell: true, delegation: false }
  invocation.policies = [
    {
      id: 'BROWSER-001',
      title: 'Pinned browser policy',
      severity: 'hard',
      summary: 'Pinned policy.',
      instructions: [
        {
          text: 'Agents MUST read the pinned instruction.',
          audience: ['agent'],
          load: 'tool:browser',
        },
      ],
    },
  ]
  writeJson(path.join(root, active.json_path), invocation)
  const resolved = resolveDeferredClause(root, {
    policyId: 'BROWSER-001',
    trigger: 'tool:browser',
    invocationId: invocation.invocation_id,
  })
  assert.deepEqual(resolved.group.texts, [
    'Agents MUST read the pinned instruction.',
  ])
  assert.notEqual(
    resolved.group.sha256,
    resolveDeferredClause(root, {
      policyId: 'BROWSER-001',
      trigger: 'tool:browser',
    }).group.sha256,
  )
})

test('path pull commands preserve the literal glob in a POSIX shell', () => {
  for (const trigger of [
    'path:**/*.{ts,tsx}',
    'path:**/*.py',
    'path:src/**',
    "path:a'b/*.ts",
  ] as const) {
    const command = deferredClauseCommand('TS-001', trigger, 'printf "%s\\n"')
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.stdout.trimEnd().split('\n'), [
      'governance',
      'clause',
      '--policy',
      'TS-001',
      '--trigger',
      trigger,
    ])
  }
})
