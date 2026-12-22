import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createTestTempDirectory } from '../temp.js'
import test from 'node:test'

const HOOK = path.join(process.cwd(), 'bin', 'pan-hook-shell-monitor')
const TIMEOUT_MS = 10_000

function runHook(command: string) {
  const payload = JSON.stringify({ command, cwd: '/tmp' })

  const result = spawnSync(HOOK, {
    input: payload,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  })

  const raw = result.stdout.trim()

  let parsed: unknown = null

  try {
    parsed = JSON.parse(raw)
  } catch {
    // Will fail assertions
  }

  return { raw, parsed, stderr: result.stderr, status: result.status }
}

function permission(command: string): string {
  const { parsed } = runHook(command)

  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    'permission' in parsed &&
    typeof (parsed as Record<string, unknown>).permission === 'string'
  ) {
    return (parsed as Record<string, string>).permission
  }

  return 'error'
}

test('Cursor enforces worker authority even without a monitor or Python', () => {
  const root = createTestTempDirectory('shell-recovery-')
  const hooks = JSON.parse(readFileSync('library/cursor/hooks.json', 'utf8'))
  const entry = hooks.hooks.beforeShellExecution[0]
  assert.equal(entry.failClosed, false)
  const command = entry.command.replace('{{PANCREATOR_HARNESS_PATH}}', '')
  const bin = path.join(root, 'bin')
  mkdirSync(bin)
  const monitor = path.join(bin, 'pan-hook-shell-monitor')
  const run = (policy: string) =>
    spawnSync('/bin/sh', ['-c', command], {
      cwd: root,
      input: JSON.stringify({ command: 'git status' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        PANCREATOR_CURSOR_SHELL_POLICY: policy,
        PATH: bin + ':/usr/bin:/bin',
      },
    })

  for (const fault of ['missing', 'crash', 'python']) {
    if (fault === 'crash') {
      writeFileSync(monitor, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    }

    if (fault === 'python') {
      copyFileSync(HOOK, monitor)
      writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 1\n', {
        mode: 0o755,
      })
    }

    for (const policy of ['deny', 'invalid']) {
      const result = run(policy)
      assert.equal(result.status, 0)
      assert.equal(JSON.parse(result.stdout).permission, 'deny')
    }

    const result = run('allow')

    if (fault === 'python') {
      assert.equal(JSON.parse(result.stdout).permission, 'allow')
    } else {
      assert.notEqual(result.status, 0)
      assert.equal(result.stdout, '')
    }
  }
})

test('AC-18: shell-monitor hook allow and deny cases', async (t) => {
  // ---- wrapped form ----

  await t.test('allows wrapped form with ./bin/pan-run --', () => {
    assert.equal(permission('./bin/pan-run -- npm test'), 'allow')
  })

  await t.test('allows wrapped form with bin/pan-run -c', () => {
    assert.equal(permission("bin/pan-run -c 'npm test'"), 'allow')
  })

  await t.test('allows wrapped form with absolute bin/pan-run path', () => {
    assert.equal(
      permission('/absolute/path/to/bin/pan-run -- echo hi'),
      'allow',
    )
  })

  await t.test('allows wrapped form with .pancreator/bin/pan-run', () => {
    assert.equal(permission('.pancreator/bin/pan-run -- ls'), 'allow')
  })

  await t.test('allows wrapped form with leading env assignment', () => {
    assert.equal(permission('FOO=bar ./bin/pan-run -- echo ok'), 'allow')
  })

  // ---- allowlisted commands ----

  await t.test('allows git status', () => {
    assert.equal(permission('git status'), 'allow')
  })

  await t.test('allows git log', () => {
    assert.equal(permission('git log'), 'allow')
  })

  await t.test('allows git diff', () => {
    assert.equal(permission('git diff HEAD'), 'allow')
  })

  await t.test('allows git show', () => {
    assert.equal(permission('git show HEAD'), 'allow')
  })

  await t.test('allows git rev-parse', () => {
    assert.equal(permission('git rev-parse HEAD'), 'allow')
  })

  await t.test('allows ls', () => {
    assert.equal(permission('ls'), 'allow')
  })

  await t.test('allows ls with args', () => {
    assert.equal(permission('ls -la /tmp'), 'allow')
  })

  await t.test('allows rg', () => {
    assert.equal(permission('rg "TODO" src/'), 'allow')
  })

  await t.test('allows cat', () => {
    assert.equal(permission('cat README.md'), 'allow')
  })

  await t.test('allows pwd', () => {
    assert.equal(permission('pwd'), 'allow')
  })

  await t.test('allows ps piped to rg', () => {
    assert.equal(permission('ps -axo pid,ppid,etime,command | rg cat'), 'allow')
    assert.equal(permission('rg -n foo README.md | cat'), 'allow')
  })

  await t.test('allows ps option values that contain the letter e', () => {
    assert.equal(permission('ps -o etime -p 1'), 'allow')
    assert.equal(permission('ps -U someone -o pid='), 'allow')
    assert.equal(permission('ps axo etime'), 'allow')
  })

  await t.test('denies ps environment-display forms', () => {
    assert.equal(permission('ps -E'), 'deny')
    assert.equal(permission('ps -axe'), 'deny')
    assert.equal(permission('ps eww'), 'deny')
    assert.equal(permission('ps axe'), 'deny')
    assert.equal(permission('ps auxe'), 'deny')
    assert.equal(permission('ps wwe'), 'deny')
    assert.equal(permission('ps -o pid axe'), 'deny')
    assert.equal(permission('ps -ott axe'), 'deny')
    assert.equal(permission('ps eU501'), 'deny')
    assert.equal(permission('ps axep1'), 'deny')
    assert.equal(permission('ps ep1'), 'deny')
    assert.equal(permission('ps e1'), 'deny')
    assert.equal(permission('ps axu e'), 'deny')
    assert.equal(permission('ps -M e'), 'deny')
    assert.equal(permission('ps -N e'), 'deny')
    assert.equal(permission('ps -ax | xargs kill'), 'deny')
  })

  await t.test('allows chains of allowlisted commands', () => {
    assert.equal(permission('git status && ls'), 'allow')
  })

  await t.test('allows allowlisted with 2>/dev/null', () => {
    assert.equal(permission('git status 2>/dev/null'), 'allow')
  })

  await t.test('allows host cd prefix before git status', () => {
    assert.equal(
      permission('cd /Users/alen/Dev/pancreator && git status'),
      'allow',
    )
  })

  await t.test('allows host cd prefix before ls', () => {
    assert.equal(permission('cd /tmp && ls'), 'allow')
  })

  await t.test('allows host cd prefix with semicolon', () => {
    assert.equal(permission('cd /tmp; git status'), 'allow')
  })

  await t.test('denies host cd prefix before a non-allowlisted command', () => {
    assert.equal(permission('cd /tmp && npm test'), 'deny')
  })

  await t.test('denies cd with an option before an allowlisted command', () => {
    assert.equal(permission('cd -P /tmp && git status'), 'deny')
  })

  await t.test('allows rtk prefix before git status', () => {
    assert.equal(permission('rtk git status'), 'allow')
  })

  await t.test('allows rtk prefix before ls', () => {
    assert.equal(permission('rtk ls'), 'allow')
  })

  await t.test('allows rtk prefix after a host cd prefix', () => {
    assert.equal(permission('cd /tmp && rtk git status'), 'allow')
  })

  await t.test('does not treat rtk cd as a host cwd prefix', () => {
    assert.equal(permission('rtk cd /tmp && git status'), 'deny')
  })

  await t.test(
    'denies an RTK-prefixed wrapper: pan-run must execute directly',
    () => {
      assert.equal(permission('rtk ./bin/pan-run -- npm test'), 'deny')
      assert.equal(permission('cd /tmp && rtk bin/pan-run -- npm test'), 'deny')
      assert.equal(permission('rtk bypass ./bin/pan-run -- npm test'), 'deny')
    },
  )

  await t.test('allows an environment assignment before the wrapper', () => {
    assert.equal(permission('PAN_SMOKE=1 ./bin/pan-run -- npm test'), 'allow')
  })

  await t.test('allows RTK bypass for a read-only command', () => {
    assert.equal(permission('rtk bypass git status'), 'allow')
    assert.equal(permission('cd /tmp && rtk bypass rg foo'), 'allow')
  })

  await t.test('allows an RTK rewrite in each safe pipeline segment', () => {
    assert.equal(permission('rtk git status | rtk rg foo'), 'allow')
    assert.equal(permission('git status && rtk ls'), 'allow')
  })

  await t.test('denies RTK control and arbitrary execution commands', () => {
    assert.equal(permission('rtk run git status'), 'deny')
    assert.equal(permission('rtk bypass npm test'), 'deny')
    assert.equal(permission('rtk bypass git push'), 'deny')
    assert.equal(permission('rtk rtk git status'), 'deny')
    assert.equal(permission('rtk git status && rtk bypass npm test'), 'deny')
  })

  await t.test('denies rtk prefix before a non-allowlisted command', () => {
    assert.equal(permission('rtk npm test'), 'deny')
  })

  await t.test(
    'denies rtk with an option before an allowlisted command',
    () => {
      assert.equal(permission('rtk --foo git status'), 'deny')
    },
  )

  // ---- denied: unwrapped commands ----

  await t.test('denies unwrapped npm test', () => {
    assert.equal(permission('npm test'), 'deny')
  })

  await t.test('denies unwrapped node', () => {
    assert.equal(permission('node -e "console.log(1)"'), 'deny')
  })

  await t.test('denies allowlisted command piped into non-allowlisted', () => {
    assert.equal(permission('git log | grep foo'), 'deny')
  })

  await t.test('denies allowlisted chained with non-allowlisted', () => {
    assert.equal(permission('git status && npm install'), 'deny')
  })

  // ---- denied: command substitutions ----

  await t.test('denies $(...) outside single quotes', () => {
    assert.equal(permission('echo $(date)'), 'deny')
  })

  await t.test('denies backtick substitution', () => {
    assert.equal(permission('echo `date`'), 'deny')
  })

  await t.test('denies <(...) process substitution', () => {
    assert.equal(permission('cat <(echo hi)'), 'deny')
  })

  // ---- denied: refused flags ----

  await t.test('denies git with -c flag', () => {
    assert.equal(permission('git -c core.pager=cat log'), 'deny')
  })

  await t.test('denies git log --output', () => {
    assert.equal(permission('git log --output=/tmp/out'), 'deny')
  })

  await t.test('denies rg --pre', () => {
    assert.equal(permission('rg --pre script.sh .'), 'deny')
  })

  await t.test('denies rg --search-zip', () => {
    assert.equal(permission('rg --search-zip .'), 'deny')
  })

  await t.test('allows the -c form whose quoted string pipes or chains', () => {
    assert.equal(permission("bin/pan-run -c 'git status | head'"), 'allow')
    assert.equal(permission("bin/pan-run -c 'npm test && echo ok'"), 'allow')
  })

  const bypasses: [string, string][] = [
    ['a newline-separated second command', 'bin/pan-run -- true\nnpm test'],
    ['an unquoted operator after the wrapper', 'bin/pan-run -- true; npm test'],
    ['a quoted assignment that is really the command', "'FOO=x' bin/pan-run"],
    [
      'a backtick after a double-quoted single quote',
      'cat "\'" `touch /tmp/pan-hook-test` "\'"',
    ],
    ['$(...) inside double quotes', 'cat "$(touch /tmp/pan-hook-test)"'],
    ['the <> redirection', 'ls <>/tmp/pan-hook-test'],
    ['a redirect to a file', 'git status > /tmp/pan-hook-test'],
    ['an allowlisted basename at another path', '/tmp/evil/cat x'],
    ['an unterminated quote', "cat 'README.md"],
    [
      'an ANSI-C string that hides an operator',
      "cat $'\\' ';touch /tmp/pan-hook-test;: '\\'",
    ],
    [
      'an ANSI-C string after the wrapper',
      "bin/pan-run -- echo hi $'\\' ';touch /tmp/pan-hook-test;: '\\'",
    ],
    [
      'a zsh parameter flag inside double quotes',
      'cat "${(e):-\\$(touch /tmp/pan-hook-test)}"',
    ],
    ['a braced parameter expansion', 'cat ${HOME}'],
    ['a locale string', 'cat $"README.md"'],
    ['an arithmetic expansion', 'ls $[1+1]'],
    ['a zsh glob-substitution flag', 'cat $~HOME'],
  ]

  for (const [name, command] of bypasses) {
    await t.test(`denies ${name}`, () => {
      assert.equal(permission(command), 'deny')
    })
  }

  const refusedFlags = [
    'git --config-env=core.pager=X status',
    'git log --exec-path=/tmp',
    'git diff --ext-diff',
    'git diff --ext',
    'git show --textconv HEAD',
    'git log --output /tmp/pan-hook-test',
    'rg --pre=/tmp/evil foo',
    'rg --pre-glob=*.x foo',
    'rg -z foo',
    'rg -iz foo',
  ]

  for (const command of refusedFlags) {
    await t.test(`denies refused flag: ${command}`, () => {
      assert.equal(permission(command), 'deny')
    })
  }

  await t.test('allows options that only resemble a refused flag', () => {
    assert.equal(permission('git diff --text --no-ext-diff'), 'allow')
    assert.equal(permission("cat '$(not a substitution)'"), 'allow')
  })

  await t.test('allows plain parameters and a literal dollar sign', () => {
    assert.equal(permission('ls -la $HOME'), 'allow')
    assert.equal(permission('cat "$HOME/README.md"'), 'allow')
    assert.equal(permission('rg "foo$" src'), 'allow')
    assert.equal(permission("bin/pan-run -c 'echo ${HOME}'"), 'allow')
  })

  await t.test('allows recovery when the payload is not JSON', () => {
    const result = spawnSync(HOOK, {
      input: 'not json',
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
    })

    assert.equal(result.status, 0)
    assert.equal(
      (JSON.parse(result.stdout) as Record<string, unknown>).permission,
      'allow',
    )
  })

  // ---- output format ----

  await t.test('allow response is {"permission":"allow"}', () => {
    const result = runHook('git status')
    const parsed = result.parsed as Record<string, unknown>

    assert.equal(parsed?.permission, 'allow')
    assert.deepEqual(Object.keys(parsed ?? {}), ['permission'])
  })

  await t.test(
    'deny response has permission, user_message, agent_message',
    () => {
      const result = runHook('npm test')
      const parsed = result.parsed as Record<string, unknown>

      assert.equal(parsed?.permission, 'deny')
      assert.ok(
        typeof parsed?.user_message === 'string',
        'must have user_message',
      )
      assert.ok(
        typeof parsed?.agent_message === 'string',
        'must have agent_message',
      )
    },
  )

  await t.test('agent_message names the wrapper path on deny', () => {
    const result = runHook('npm test')
    const parsed = result.parsed as Record<string, unknown>

    assert.ok(
      typeof parsed?.agent_message === 'string' &&
        (parsed.agent_message as string).includes('bin/pan-run'),
      'agent_message must name bin/pan-run',
    )
  })

  await t.test('hook exits 0 on every input including deny', () => {
    const allow = runHook('git status')
    const deny = runHook('npm test')

    assert.equal(allow.status, 0, 'allow exits 0')
    assert.equal(deny.status, 0, 'deny exits 0')
  })
})

test('TS-01: hook allows embedded .pancreator/bin/pan-run wrappers', () => {
  const allowedCommands = [
    './.pancreator/bin/pan-run --summary -- node --version',
    './.pancreator/bin/pan-run --request runtime/commands/check.json',
    '.pancreator/bin/pan-run --summary -- npm test',
    'targets/app/.pancreator/bin/pan-run --summary -- npm run lint',
    'targets/app/.pancreator/bin/pan-run --request .pancreator/runtime/commands/req.json',
    '/workspace/app/.pancreator/bin/pan-run --summary -- git status',
    '/workspace/app/.pancreator/bin/pan-run --request /workspace/app/.pancreator/runtime/commands/req.json',
  ]

  for (const command of allowedCommands) {
    assert.equal(
      permission(command),
      'allow',
      `expected allow for wrapped command: ${command}`,
    )
  }
})

test('TS-02: hook denies chained, traversal, and oversized commands', () => {
  const deniedCommands = [
    './.pancreator/bin/pan-run --summary -- npm test && echo extra',
    './.pancreator/bin/pan-run --summary -- npm test; whoami',
    './.pancreator/bin/pan-run --summary -- npm test | cat',
    './.pancreator/bin/pan-run --request req.json > out.log',
    './.pancreator/bin/pan-run --summary -- echo $(whoami)',
    '../.pancreator/bin/pan-run --summary -- node --version',
    'targets/../.pancreator/bin/pan-run --request runtime/commands/req.json',
    '/workspace/../.pancreator/bin/pan-run --summary -- node --version',
    './.pancreator/bin/pan-run --summary -- echo first\necho second',
    'npm test',
    './.pancreator/bin/pan status',
  ]

  for (const command of deniedCommands) {
    assert.equal(
      permission(command),
      'deny',
      `expected deny for command: ${command}`,
    )
  }

  const padding = 'x'.repeat(400)
  const oversized = `./.pancreator/bin/pan-run --summary -- echo ${padding}`
  const oversizedDecision = runHook(oversized)

  assert.equal(permission(oversized), 'deny')
  assert.match(oversizedDecision.raw, /COMMAND_DISPLAY_TOO_LARGE|400/u)
})

test('TS-03: hook allows cd and env prefixes before embedded pan-run', () => {
  const prefixedCommands = [
    'cd /workspace/target-app && ./.pancreator/bin/pan-run --summary -- npm test',
    'cd "/workspace/target app" && ./.pancreator/bin/pan-run --request .pancreator/runtime/commands/req.json',
    'PAN_SMOKE=1 ./.pancreator/bin/pan-run --summary -- node --version',
    'cd /workspace/target-app && PAN_SMOKE=1 ./.pancreator/bin/pan-run --request runtime/commands/req.json',
  ]

  for (const command of prefixedCommands) {
    assert.equal(
      permission(command),
      'allow',
      `expected allow for prefixed command: ${command}`,
    )
  }
})

test('RTK wrapper rewrite gives explicit recovery without weakening the guard', () => {
  const result = runHook('rtk bypass ./bin/pan-run -- npm test')

  assert.match(result.raw, /RTK_REWROTE_WRAPPER/u)
  assert.match(result.raw, /invoke bin\/pan-run directly/u)
  assert.equal(permission('rtk bypass ./bin/pan-run -- npm test'), 'deny')
  assert.equal(permission('./bin/pan-run -- npm test'), 'allow')
})

test('RTK hook health records effective command identity without exposing contents', () => {
  const root = createTestTempDirectory('rtk-hook-health-')
  mkdirSync(path.join(root, 'bin'))
  const hook = path.join(root, 'bin', 'pan-hook-shell-monitor')
  copyFileSync(HOOK, hook)

  for (const command of [
    'rtk ./bin/pan-run -- echo synthetic-sensitive-value',
    'rtk git status -- synthetic-sensitive-value',
  ]) {
    const result = spawnSync('bash', [hook], {
      input: JSON.stringify({ command, conversation_id: 'test-session' }),
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
    })
    assert.equal(result.status, 0, result.stderr)
  }
  const raw = readFileSync(
    path.join(root, 'runtime/logs/agents/shell-rewrite-health.jsonl'),
    'utf8',
  )
  assert.doesNotMatch(raw, /synthetic-sensitive-value/u)
  const [denied, allowed] = raw
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(denied.permission, 'deny')
  assert.equal(denied.wrapper_rewrite_rejected, true)
  assert.equal(allowed.permission, 'allow')
  assert.equal(allowed.rtk_prefix_seen, true)
  assert.equal(allowed.conversation_id, 'test-session')
  assert.match(allowed.effective_command_sha256, /^[a-f0-9]{64}$/u)
})

test('Claude Code and Codex need no wrapper, and a launch restriction still denies there', () => {
  const decide = (environment: Record<string, string>) => {
    const result = spawnSync(HOOK, {
      input: JSON.stringify({ command: 'npm test', cwd: '/tmp' }),
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      env: { ...process.env, ...environment },
    })

    return (JSON.parse(result.stdout) as { permission: string }).permission
  }

  assert.equal(decide({}), 'deny')
  assert.equal(decide({ PAN_HOOK_HOST: 'vscode' }), 'deny')

  for (const host of ['claude', 'codex']) {
    assert.equal(decide({ PAN_HOOK_HOST: host }), 'allow', host)
    assert.equal(
      decide({ PAN_HOOK_HOST: host, PANCREATOR_CURSOR_SHELL_POLICY: 'deny' }),
      'deny',
      host,
    )
  }
})
