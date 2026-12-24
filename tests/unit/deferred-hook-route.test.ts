import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import path from 'node:path'

import { createTestTempDirectory } from '../temp.js'

import {
  deliverDeferredClauses,
  firedContext,
  globMatcher,
  preToolDecision,
  toolClasses,
  triggerFires,
  type DeliveryScope,
  type FiredContext,
} from '../../src/lib/governance/prompt-context/deferred.js'
import {
  readClauseReceipts,
  readClauseFired,
  recordClauseReceipt,
} from '../../src/lib/policy-clause.js'
import { deferredClauseGroups } from '../../src/lib/policy-deferred.js'
import { loadPolicyCatalog } from '../../src/lib/policies.js'
import type { Policy } from '../../src/lib/types.js'

const BROWSER = 'Agents MUST open each browser page in an isolated context.'
const TS = 'Agents MUST keep TypeScript strict.'
const FAILURE = 'After a tool failure, agents MUST read the error.'

const POLICIES: Policy[] = [
  {
    id: 'BROWSER-001',
    title: 'Shared browser inspection',
    severity: 'hard',
    summary: 'Browser inspection stays isolated.',
    instructions: [
      { text: BROWSER, audience: ['agent'], load: 'tool:browser' },
    ],
  },
  {
    id: 'TS-001',
    title: 'TypeScript',
    severity: 'hard',
    summary: 'TypeScript conventions.',
    instructions: [
      { text: TS, audience: ['agent'], load: 'path:**/*.{ts,tsx}' },
    ],
  },
  {
    id: 'RECOVER-001',
    title: 'Recovery',
    severity: 'hard',
    summary: 'Recover from failure.',
    instructions: [
      { text: FAILURE, audience: ['agent'], load: 'event:tool_failure' },
    ],
  },
]

const DELIVERY: DeliveryScope = {
  scope: 'conv-1',
  policies: POLICIES,
  capabilities: { shell: true, delegation: true },
  audiences: ['agent'],
}

const fired = (overrides: Partial<FiredContext>): FiredContext => ({
  classes: [],
  events: [],
  paths: [],
  ...overrides,
})

function withTempRoot(run: (root: string) => void): void {
  const root = createTestTempDirectory('pan-hook-')

  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('globs cover recursive, single segment, and brace forms', () => {
  const matcher = globMatcher('**/*.{ts,tsx}')

  assert.equal(matcher.test('src/lib/a.ts'), true)
  assert.equal(matcher.test('a.tsx'), true)
  assert.equal(matcher.test('src/lib/a.py'), false)
  assert.equal(globMatcher('src/**').test('src/lib/a.ts'), true)
  assert.equal(globMatcher('src/*.ts').test('src/lib/a.ts'), false)
  assert.equal(globMatcher('{a,b}/x,y').test('a/x,y'), true)
  assert.equal(globMatcher('{a,b}/x,y').test('b/y'), false)
})

test('tool names map to classes and Shell commands detect remote git', () => {
  assert.deepEqual(toolClasses('Shell', { command: 'ls' }), ['shell'])
  assert.deepEqual(toolClasses('Shell', { command: 'git push origin x' }), [
    'shell',
    'git-remote',
  ])
  assert.deepEqual(toolClasses('Task', {}), ['delegation'])
  assert.deepEqual(toolClasses('StrReplace', {}), ['edit'])
  assert.deepEqual(toolClasses('new_page', {}), ['browser'])
  assert.deepEqual(toolClasses('AskQuestion', {}), ['question'])
  assert.deepEqual(toolClasses('cursor/ask_question', {}), ['question'])
  assert.deepEqual(toolClasses('vscode/askQuestions', {}), ['question'])
  assert.deepEqual(toolClasses('ask_user', {}), ['question'])
  assert.deepEqual(toolClasses('Read', {}), [])
  assert.deepEqual(toolClasses(null, {}), [])
})

test('triggers fire only on their own class, event, or path', () => {
  assert.equal(
    triggerFires('tool:browser', fired({ classes: ['browser'] })),
    true,
  )
  assert.equal(
    triggerFires('tool:browser', fired({ classes: ['shell'] })),
    false,
  )
  assert.equal(
    triggerFires('event:tool_failure', fired({ events: ['tool_failure'] })),
    true,
  )
  assert.equal(
    triggerFires('path:**/*.ts', fired({ paths: ['src/a.ts'] })),
    true,
  )
  assert.equal(triggerFires('path:**/*.ts', fired({ paths: ['a.py'] })), false)
})

test('a clause is delivered once, with a receipt, then stays silent', () => {
  withTempRoot((root) => {
    const first = deliverDeferredClauses(
      root,
      'conv-1',
      fired({ classes: ['browser'] }),
      new Date('2026-11-01T00:00:00.000Z'),
      DELIVERY,
    )

    assert.ok(first?.includes(BROWSER))
    assert.equal(first?.includes(TS), false)
    assert.equal(
      deliverDeferredClauses(
        root,
        'conv-1',
        fired({ classes: ['browser'] }),
        new Date(),
        DELIVERY,
      ),
      null,
    )

    const receipts = readClauseReceipts(root, 'conv-1')

    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].route, 'hook')
    assert.equal(receipts[0].policy_id, 'BROWSER-001')
  })
})

test('a host without the shell wrapper skips the clauses about it', () => {
  const policy = loadPolicyCatalog(process.cwd()).get('DELEGATE-001')

  assert.ok(policy)

  const wrapperOnly: Policy = {
    ...policy,
    id: 'WRAPPER-001',
    instructions: [
      {
        text: 'Wrapped commands MUST print a header.',
        audience: ['agent'],
        load: 'tool:shell',
        shell_wrapper: true,
      },
    ],
  }
  const previous = process.env.PAN_HOOK_HOST
  const deliver = (host: string, policies: Policy[]) => {
    let result: { text: string | null; digests: string[] } | undefined

    process.env.PAN_HOOK_HOST = host
    withTempRoot((root) => {
      const text = deliverDeferredClauses(
        root,
        'conv-1',
        fired({ classes: ['shell'] }),
        new Date(),
        { ...DELIVERY, policies },
      )

      result = {
        text,
        digests: readClauseReceipts(root, 'conv-1').map(({ sha256 }) => sha256),
      }
    })
    assert.ok(result)

    return result
  }

  try {
    const cursor = deliver('cursor', [policy])

    assert.match(cursor.text ?? '', /MUST run inside `bin\/pan-run`/u)

    for (const host of ['claude', 'codex']) {
      const direct = deliver(host, [policy])

      assert.match(direct.text ?? '', /MUST NOT issue parallel shell calls/u)
      assert.doesNotMatch(direct.text ?? '', /pan-run|Cursor|Visual Studio/u)
      // The receipt names the whole group, so every host records one digest.
      assert.deepEqual(direct.digests, cursor.digests)

      const empty = deliver(host, [wrapperOnly])

      assert.equal(empty.text, null)
      assert.equal(empty.digests.length, 1)
    }
  } finally {
    if (previous === undefined) {
      delete process.env.PAN_HOOK_HOST
    } else {
      process.env.PAN_HOOK_HOST = previous
    }
  }
})

test('an unrelated call delivers nothing and writes no receipt', () => {
  withTempRoot((root) => {
    assert.equal(
      deliverDeferredClauses(
        root,
        'conv-1',
        fired({ classes: ['shell'] }),
        new Date(),
        DELIVERY,
      ),
      null,
    )
    assert.deepEqual(readClauseReceipts(root, 'conv-1'), [])
  })
})

test('a failure event delivers the failure clause', () => {
  withTempRoot((root) => {
    const text = deliverDeferredClauses(
      root,
      'conv-1',
      fired({ events: ['tool_failure'] }),
      new Date(),
      DELIVERY,
    )

    assert.ok(text?.includes(FAILURE))
  })
})

test('the pre-tool hook denies a held class once, then allows the retry', () => {
  withTempRoot((root) => {
    const call = fired({ classes: ['browser'] })
    const denied = preToolDecision(root, 'conv-1', call, new Date(), DELIVERY)

    assert.equal(denied.permission, 'deny')
    assert.ok(denied.agent_message?.includes(BROWSER))
    assert.deepEqual(
      preToolDecision(root, 'conv-1', call, new Date(), DELIVERY),
      { permission: 'allow' },
    )
  })
})

test('the pre-tool hook holds an edit by path and allows classes it does not hold', () => {
  withTempRoot((root) => {
    const edit = preToolDecision(
      root,
      'conv-1',
      fired({ classes: ['edit'], paths: ['src/a.ts'] }),
      new Date(),
      DELIVERY,
    )

    assert.equal(edit.permission, 'deny')
    assert.ok(edit.agent_message?.includes(TS))
    assert.deepEqual(
      preToolDecision(
        root,
        'conv-1',
        fired({ classes: ['shell'] }),
        new Date(),
        DELIVERY,
      ),
      { permission: 'allow' },
    )
    assert.deepEqual(
      preToolDecision(
        root,
        'conv-1',
        fired({ events: ['tool_failure'] }),
        new Date(),
        DELIVERY,
      ),
      { permission: 'allow' },
    )
  })
})

test('a resume or pause prompt fires that event from the first token', () => {
  const events = (prompt: string) =>
    firedContext('/tmp', {
      hookEvent: 'beforeSubmitPrompt',
      toolName: null,
      toolInput: {},
      prompt,
    }).events

  assert.deepEqual(events('/pan-resume run-1'), ['resume'])
  assert.deepEqual(events('./bin/pan resume run-1'), ['resume'])
  assert.deepEqual(events('/pan-pause run-1'), ['pause'])
  assert.deepEqual(events('pan pause run-1'), ['pause'])
  assert.deepEqual(events('please pause the run'), [])
  assert.deepEqual(events('/pan-paused'), [])
})

test('two scopes keep separate receipts', () => {
  withTempRoot((root) => {
    const call = fired({ classes: ['browser'] })
    const other: DeliveryScope = { ...DELIVERY, scope: 'conv-2' }

    assert.ok(
      deliverDeferredClauses(root, 'conv-1', call, new Date(), DELIVERY),
    )
    assert.ok(deliverDeferredClauses(root, 'conv-2', call, new Date(), other))
  })
})

test('DELEGATE-001 delivers supervisor-only recovery clauses and rejects an agent-only receipt', () => {
  withTempRoot((root) => {
    const policy = loadPolicyCatalog(process.cwd()).get('DELEGATE-001')
    assert.ok(policy)
    const delivery = {
      ...DELIVERY,
      policies: [policy],
      audiences: ['agent', 'supervisor'] as const,
    }
    const scope: DeliveryScope = {
      ...delivery,
      audiences: [...delivery.audiences],
    }
    const agent = deferredClauseGroups(
      policy,
      'agent',
      scope.capabilities,
    ).find((group) => group.trigger === 'event:stall')
    assert.ok(agent)

    const supervisor = deferredClauseGroups(
      policy,
      'supervisor',
      scope.capabilities,
    ).find((group) => group.trigger === 'event:stall')
    assert.ok(supervisor)
    recordClauseReceipt(root, scope.scope, agent, 'pull')
    const text = deliverDeferredClauses(
      root,
      scope.scope,
      fired({ events: ['stall'] }),
      new Date(),
      scope,
    )
    assert.ok(
      text?.includes(
        'A supervisor MUST NOT interrupt a worker or a wrapped command except',
      ),
    )
    assert.equal(
      readClauseReceipts(root, scope.scope).at(-1)?.sha256,
      supervisor.sha256,
    )
    assert.equal(
      deliverDeferredClauses(
        root,
        scope.scope,
        fired({ events: ['stall'] }),
        new Date(),
        scope,
      ),
      null,
    )
  })
})

test('native shell and delegation tools deliver before first use, including headless delegation', () => {
  assert.deepEqual(toolClasses('run_in_terminal', { command: 'ls' }), ['shell'])
  assert.deepEqual(toolClasses('task', {}), ['delegation'])
  assert.deepEqual(toolClasses('runSubagent', {}), ['delegation'])
  assert.deepEqual(
    toolClasses('Shell', {
      command: 'bin/pan-run -- ./bin/pan delegate run-1 --headless',
    }),
    ['shell', 'delegation'],
  )
  withTempRoot((root) => {
    const policy = loadPolicyCatalog(process.cwd()).get('DELEGATE-001')
    assert.ok(policy)
    const scope: DeliveryScope = {
      ...DELIVERY,
      policies: [policy],
      capabilities: { shell: true, delegation: false },
    }
    const call = fired({ classes: ['shell'] })
    const first = preToolDecision(root, scope.scope, call, new Date(), scope)
    assert.equal(first.permission, 'deny')
    assert.match(
      first.agent_message ?? '',
      /shell-capable workers MUST run shell commands inside/,
    )
    assert.doesNotMatch(
      first.agent_message ?? '',
      /Every agent shell command MUST/,
    )
    assert.equal(
      preToolDecision(root, scope.scope, call, new Date(), scope).permission,
      'allow',
    )
  })
})

test('watch recovery verdicts fire the recovery event without treating unrelated failures as stalls', () => {
  withTempRoot((root) => {
    const payload = {
      hookEvent: 'postToolUse',
      toolName: 'Shell',
      toolInput: { command: './bin/pan watch run-1' },
      prompt: '',
    }

    for (const output of [
      'watch stalled: invocation inv-1',
      'watch unverified: invocation inv-1',
      'watch changed: 1 of 2 targets moved; needs inspection: run-2:inv-2',
      { state: 'changed', stalled: [{ run_id: 'run-2' }] },
      'agent watch unregistered: the index never registered',
      '── Result ──\n  attach_wake · 300.0s',
      { stdout: JSON.stringify({ state: 'timed_out' }) },
    ]) {
      assert.ok(
        firedContext(root, { ...payload, toolOutput: output }).events.includes(
          'stall',
        ),
      )
    }
    assert.ok(
      !firedContext(root, {
        ...payload,
        toolOutput: 'watch completed: invocation inv-1',
      }).events.includes('stall'),
    )
    assert.ok(
      !firedContext(root, {
        ...payload,
        toolInput: { command: 'npm test' },
        toolOutput: 'watch stalled: invocation inv-1',
      }).events.includes('stall'),
    )
  })
})

test('path triggers hold structured reads and edits once in the active workspace', () => {
  withTempRoot((root) => {
    const workspace = path.join(root, 'target')
    const harness = path.join(workspace, '.pancreator')
    mkdirSync(harness, { recursive: true })
    writeFileSync(
      path.join(harness, 'config.json'),
      JSON.stringify({ workspace_root: '..', installation_mode: 'embedded' }),
    )
    const index: Policy = {
      id: 'INDEX-001',
      title: 'Index',
      severity: 'hard',
      summary: 'Use the index.',
      instructions: [
        {
          text: 'Read the index first.',
          audience: ['agent'],
          load: 'path:src/**',
        },
      ],
    }
    const delivery = { ...DELIVERY, policies: [...POLICIES, index] }
    const fire = (
      toolName: string,
      toolInput: unknown,
      workspaceRoots?: string[],
    ) =>
      firedContext(harness, {
        hookEvent: 'preToolUse',
        toolName,
        toolInput,
        workspaceRoots,
        prompt: '',
      })
    const read = fire('Read', { path: path.join(workspace, 'src', 'a.ts') })
    assert.deepEqual(read.paths, ['src/a.ts'])
    const denied = preToolDecision(
      harness,
      'conv-1',
      read,
      new Date(),
      delivery,
    )
    assert.equal(denied.permission, 'deny')
    assert.ok(denied.agent_message?.includes(TS))
    assert.ok(denied.agent_message?.includes('Read the index first.'))
    assert.deepEqual(
      readClauseFired(harness, 'conv-1')
        .map((entry) => entry.policy_id)
        .sort(),
      ['INDEX-001', 'TS-001'],
    )
    assert.equal(
      preToolDecision(harness, 'conv-1', read, new Date(), delivery).permission,
      'allow',
    )
    assert.deepEqual(fire('Grep', { path: 'src' }).paths, ['src'])
    assert.equal(
      triggerFires('path:src/**', fire('Grep', { path: 'src' })),
      true,
    )
    assert.deepEqual(
      fire('read_file', { filePath: '/worktree/src/b.tsx' }, ['/worktree'])
        .paths,
      ['src/b.tsx'],
    )
    assert.deepEqual(
      fire('edit_file', { filePath: '/worktree/src/b.tsx' }, ['/worktree'])
        .paths,
      ['src/b.tsx'],
    )
    assert.deepEqual(fire('Read', { path: '/elsewhere/a.ts' }).paths, [])
    assert.deepEqual(fire('Read', { path: 'README.md' }).paths, ['README.md'])
    assert.deepEqual(fire('Shell', { command: 'cat src/a.ts' }).paths, [])
  })
})

test('all six migrated policies deliver for matching paths and stay quiet otherwise', () => {
  const catalog = loadPolicyCatalog(process.cwd())
  const ids = [
    'TS-001',
    'TSTYLE-001',
    'PY-001',
    'PYSTYLE-001',
    'LANGSTYLE-001',
    'INDEX-001',
  ]
  const delivery = {
    ...DELIVERY,
    policies: ids.map((id) => {
      const policy = catalog.get(id)
      assert.ok(policy, id)
      return policy
    }),
  }
  withTempRoot((root) => {
    const call = (file: string) =>
      firedContext(root, {
        hookEvent: 'preToolUse',
        toolName: 'Read',
        toolInput: { path: file },
        workspaceRoots: [root],
        prompt: '',
      })

    for (const [file, expected] of [
      ['README.md', []],
      ['example.tsx', ['LANGSTYLE-001', 'TS-001', 'TSTYLE-001']],
      ['src/example.py', ['INDEX-001', 'PY-001', 'PYSTYLE-001']],
      ['src/other.ts', []],
      ['test/other.py', []],
    ] as const) {
      const before = readClauseReceipts(root, 'conv-1').length
      const result = preToolDecision(
        root,
        'conv-1',
        call(file),
        new Date(),
        delivery,
      )
      assert.equal(
        result.permission,
        expected.length > 0 ? 'deny' : 'allow',
        file,
      )
      assert.deepEqual(
        readClauseReceipts(root, 'conv-1')
          .slice(before)
          .map((receipt) => receipt.policy_id)
          .sort(),
        [...expected].sort(),
        file,
      )
      assert.equal(
        preToolDecision(root, 'conv-1', call(file), new Date(), delivery)
          .permission,
        'allow',
      )
    }
    assert.equal(readClauseFired(root, 'conv-1').length, ids.length)
    assert.deepEqual(
      firedContext(root, {
        hookEvent: 'preToolUse',
        toolName: 'Read',
        toolInput: { path: '/operator/worktree/src/foo.ts' },
        workspaceRoots: ['/operator'],
        workspaceRoot: '/operator/worktree',
        prompt: '',
      }).paths,
      ['src/foo.ts'],
    )
  })
})

function assertPullCommand(
  text: string,
  policy: string,
  trigger: string,
): void {
  const lines = text.split('\n')
  const index = lines.indexOf(`Retrieve ${policy} (\`${trigger}\`):`)
  assert.ok(index >= 0, text)
  const line = lines[index + 1]
  assert.match(line, /^`'.*bin\/pan-run'/u)
  assert.ok(Buffer.byteLength(line.slice(1, -1)) <= 400)
  assert.ok(
    line.includes(
      `governance clause --policy ${policy} --trigger ${trigger}`,
    ) ||
      / --request @harness\/runtime\/policy-clauses\/pulls\/[0-9a-f]{64}\.json`$/u.test(
        line,
      ),
    line,
  )
}

test('budget fitting delivers only whole groups, reserves the base and re-offers an unresolved one-off event', () => {
  withTempRoot((root) => {
    const huge = '界🙂'.repeat(2000)
    const delivery: DeliveryScope = {
      ...DELIVERY,
      policies: [
        POLICIES[0],
        {
          ...POLICIES[2],
          instructions: [
            { text: huge, audience: ['agent'], load: 'event:tool_failure' },
          ],
        },
      ],
    }

    const base = 'Complete eager reminder.'
    // Leave room for a complete pull command plus the small inlined group.
    const budget = 2000
    const response = deliverDeferredClauses(
      root,
      'conv-1',
      fired({ classes: ['browser'], events: ['tool_failure'] }),
      new Date(),
      delivery,
      { base, budget },
    )
    assert.ok(response)
    assert.ok(response.startsWith(base))
    assert.ok(Buffer.byteLength(response) <= budget)
    assert.ok(response.includes(BROWSER))
    assertPullCommand(response, 'RECOVER-001', 'event:tool_failure')
    assert.ok(!response.includes(huge))
    assert.deepEqual(
      readClauseReceipts(root, delivery.scope).map((entry) => entry.policy_id),
      ['BROWSER-001'],
    )
    assert.equal(readClauseFired(root, delivery.scope).length, 2)
    const repeat = deliverDeferredClauses(
      root,
      'conv-1',
      fired({}),
      new Date(),
      delivery,
      { base, budget, includeOutstanding: true },
    )
    assert.ok(repeat)
    assertPullCommand(repeat, 'RECOVER-001', 'event:tool_failure')
    assert.ok(!repeat.includes(BROWSER))
    assert.equal(readClauseReceipts(root, delivery.scope).length, 1)
  })
})

test('a full reminder that leaves no room for the pull is replaced by an explicit retrieval notice, never sliced', () => {
  withTempRoot((root) => {
    const base = '界'.repeat(315)
    const delivery: DeliveryScope = { ...DELIVERY, policies: [POLICIES[0]] }
    const budget = 960
    const response = deliverDeferredClauses(
      root,
      'conv-1',
      fired({ classes: ['browser'] }),
      new Date(),
      delivery,
      { base, budget },
    )
    assert.ok(response)
    assert.ok(Buffer.byteLength(response) <= budget)
    assert.match(response, /Read the complete active governance card/u)
    assertPullCommand(response, 'BROWSER-001', 'tool:browser')
    assert.ok(!response.includes('界'))
    assert.deepEqual(readClauseReceipts(root, delivery.scope), [])
  })
})
