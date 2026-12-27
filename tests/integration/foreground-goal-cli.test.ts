import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createTestTempDirectory } from '../temp.js'
import { createRun } from '../../src/lib/engine/create-run.js'

const cli = path.join(process.cwd(), 'dist/src/cli.js')
function fixture() {
  const root = realpathSync(createTestTempDirectory('foreground-cli-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  mkdirSync(path.join(root, 'runtime'))
  const write = (name: string, contents: string) =>
    writeFileSync(path.join(root, name), contents)
  write('package.json', JSON.stringify({ name: 'pancreator-v2-prototype' }))
  write(
    'config.json',
    JSON.stringify({
      schema_version: 1,
      installation_mode: 'self_development',
      workspace_root: '.',
      workspace_id: 'foreground-fixture',
      state_root: 'runtime',
    }),
  )
  write('.gitignore', 'runtime/\nignored.txt\n')
  write('example.js', 'export const result = 1\n')
  write('existing.test.js', '// Existing tests must not be weakened.\n')
  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        fast: {
          probes: [],
          commands: [
            `node -e 'const s=require("fs").readFileSync("example.js","utf8"); console.log(s.includes("result = 2") ? "ok 1 - correct result" : "not ok 1 - wrong result")'`,
          ],
        },
      },
    }),
  )
  git('add', '.')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'base',
  )
  const spec = {
    request: 'Change the result to 2.',
    constraints: ['Do not weaken tests.'],
    criteria: [
      {
        id: 'result',
        description: 'Result is 2',
        source: 'operator request',
        inferred: false,
      },
    ],
    paths: ['example.js'],
    proof: [
      {
        criterionId: 'result',
        profiles: ['fast'],
        file: { path: 'example.js', contains: 'result = 2' },
      },
    ],
  }
  write('runtime/goal.json', JSON.stringify(spec))
  function run(args: string[], success = true, input?: string) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, PANCREATOR_ROOT: root },
      encoding: 'utf8',
      timeout: 15000,
      ...(input === undefined ? {} : { input }),
    })
    assert.equal(result.error, undefined)

    if (success) {
      assert.equal(result.status, 0, result.stderr + result.stdout)
    } else {
      assert.notEqual(result.status, 0, result.stdout)
    }
    return result.stdout ? JSON.parse(result.stdout) : result.stderr
  }
  return { root, write, run, spec, git }
}

test(
  'finish accepts normal teardown but retains custody for a lingering helper',
  {
    skip: process.platform === 'win32',
  },
  () => {
    const { write, run } = fixture()
    const finish = (id: string, command: string, success: boolean) => {
      write(
        'runtime/repository-checks.json',
        JSON.stringify({
          schema_version: 1,
          profiles: { fast: { probes: [], commands: [command] } },
        }),
      )
      run(['goal', 'start', id, '--request', '-'], true, 'Check teardown.')
      return run(['goal', 'finish', id, '--note', 'Checked.'], success)
    }
    assert.equal(finish('brief', 'sleep 0.04 &', true).state, 'accepted')
    const blocked = finish('lingering', 'sleep 1 &', false)
    assert.equal(blocked.state, 'active')
    const [check] = blocked.check_results
    assert.equal(check.result, 'gap')
    assert.match(check.reason, /process group \d+ did not settle/u)
    assert.equal(check.failed_commands[0].exit_code, 0)
    assert.equal(check.failed_commands[0].process_group_unsettled, true)
    assert.match(
      run(['goal', 'verify', 'lingering'], false),
      /GOAL_WORKSPACE_LOCKED/u,
    )
  },
)

test('foreground CLI starts, resumes, rejects green failing TAP and stale evidence, then accepts actual proof', () => {
  const { root, write, run } = fixture()
  const start = run(['goal', 'start', 'smoke', '--spec', 'runtime/goal.json'])
  assert.equal(start.state, 'active')
  assert.equal(start.assessment.accepted, false)
  // A real legacy engine entrypoint cannot acquire the same workspace.
  assert.throws(
    () => createRun(root, { requestPath: 'request.md' }),
    /occupied by foreground goal smoke/u,
  )
  assert.match(
    run(['goal', 'start', 'second', '--spec', 'runtime/goal.json'], false),
    /occupied by foreground goal/u,
  )
  assert.match(
    run(
      [
        'goal',
        'accept',
        'smoke',
        '--revision',
        String(start.revision),
        '--note',
        'premature',
      ],
      false,
    ),
    /proof is incomplete/u,
  )
  const failed = run(
    ['goal', 'verify', 'smoke', '--revision', String(start.revision)],
    false,
  )
  assert.equal(failed.assessment.accepted, false)
  const journal = JSON.parse(
    readFileSync(path.join(root, 'runtime/goals/smoke.json'), 'utf8'),
  )
  assert.equal(journal.formatVersion, 4)
  assert.ok(
    journal.events.some(
      (e: {
        change: {
          type: string
          evidence?: {
            result: string
            exitCode: number
            structuredErrors: string[]
          }
        }
      }) =>
        e.change.evidence?.result === 'fail' &&
        e.change.evidence?.exitCode === 0 &&
        e.change.evidence?.structuredErrors.includes('wrong result'),
    ),
  )
  assert.match(
    run(
      ['goal', 'verify', 'smoke', '--revision', String(start.revision)],
      false,
    ),
    /Stale goal revision/u,
  )
  const paused = run([
    'goal',
    'pause',
    'smoke',
    '--revision',
    String(failed.revision),
    '--note',
    'interrupt fixture',
  ])
  assert.equal(paused.state, 'paused')
  assert.match(
    run(
      ['goal', 'verify', 'smoke', '--revision', String(paused.revision)],
      false,
    ),
    /not active/u,
  )
  const resumed = run([
    'goal',
    'resume',
    'smoke',
    '--revision',
    String(paused.revision),
    '--note',
    'continue fixture',
  ])
  write('example.js', 'export const result = 2\n')
  const proof = run([
    'goal',
    'verify',
    'smoke',
    '--revision',
    String(resumed.revision),
  ])
  assert.equal(proof.assessment.accepted, true)
  assert.equal(proof.assessment.recordedAcceptance, null)
  write('example.js', 'export const result = 3\n')
  assert.match(
    run(
      [
        'goal',
        'accept',
        'smoke',
        '--revision',
        String(proof.revision),
        '--note',
        'stale',
      ],
      false,
    ),
    /Workspace changed/u,
  )
  write('example.js', 'export const result = 2\n')
  const current = run(['goal', 'status', 'smoke'])
  const fresh = run([
    'goal',
    'verify',
    'smoke',
    '--revision',
    String(current.revision),
  ])
  const done = run([
    'goal',
    'accept',
    'smoke',
    '--revision',
    String(fresh.revision),
    '--note',
    'verified result',
  ])
  assert.equal(done.state, 'accepted')
  assert.ok(done.assessment.recordedAcceptance)
  assert.match(
    run(
      [
        'goal',
        'cancel',
        'smoke',
        '--revision',
        String(done.revision),
        '--note',
        'late cancel',
      ],
      false,
    ),
    /not active/u,
  )
})

test('missing checks leave status and cancellation available without proof', () => {
  const { root, run } = fixture()
  const start = run(['goal', 'start', 'lost', '--spec', 'runtime/goal.json'])
  unlinkSync(path.join(root, 'runtime/repository-checks.json'))
  const status = run(['goal', 'status', 'lost'])
  assert.equal(status.revision, start.revision)
  assert.equal(status.assessment.accepted, false)
  assert.ok(status.assessment.error)
  const canceled = run([
    'goal',
    'cancel',
    'lost',
    '--revision',
    String(status.revision),
    '--note',
    'checks removed',
  ])
  assert.equal(canceled.state, 'canceled')
  assert.equal(canceled.revision, status.revision + 1)
})

test('ignored file proof becomes stale when its contents change', () => {
  const { write, run, spec } = fixture()
  spec.paths.push('ignored.txt')
  const proofEntry = spec.proof[0]
  assert.ok(proofEntry)
  proofEntry.file.path = 'ignored.txt'
  write('runtime/goal.json', JSON.stringify(spec))
  const start = run(['goal', 'start', 'ignored', '--spec', 'runtime/goal.json'])
  write('example.js', 'export const result = 2\n')
  write('ignored.txt', 'result = 2')
  const proof = run([
    'goal',
    'verify',
    'ignored',
    '--revision',
    String(start.revision),
  ])
  assert.equal(proof.assessment.accepted, true)
  write('ignored.txt', 'result = 3')
  assert.equal(
    run(['goal', 'status', 'ignored']).assessment.staleSnapshot,
    true,
  )
  assert.match(
    run(
      [
        'goal',
        'accept',
        'ignored',
        '--revision',
        String(proof.revision),
        '--note',
        'stale',
      ],
      false,
    ),
    /Workspace changed/u,
  )
})

test('scope, check definitions, and existing tests cannot be changed to obtain a passing foreground goal', () => {
  const { write, run, spec } = fixture()
  const start = run(['goal', 'start', 'scope', '--spec', 'runtime/goal.json'])
  write('outside.txt', 'unrelated')
  assert.match(
    run(
      ['goal', 'verify', 'scope', '--revision', String(start.revision)],
      false,
    ),
    /outside foreground goal scope/u,
  )
  const canceled = run([
    'goal',
    'cancel',
    'scope',
    '--revision',
    String(start.revision),
    '--note',
    'reconcile fixture',
  ])
  assert.equal(canceled.state, 'canceled')
  const other = fixture()
  other.write(
    'runtime/goal.json',
    JSON.stringify({ ...spec, paths: ['example.js', 'existing.test.js'] }),
  )
  const review = other.run([
    'goal',
    'start',
    'review',
    '--spec',
    'runtime/goal.json',
  ])
  other.write('existing.test.js', '// weakened\n')
  assert.match(
    other.run(
      ['goal', 'verify', 'review', '--revision', String(review.revision)],
      false,
    ),
    /independent review/u,
  )
  other.write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: { fast: { probes: [], commands: ['true'] } },
    }),
  )
  assert.match(
    other.run(
      ['goal', 'verify', 'review', '--revision', String(review.revision)],
      false,
    ),
    /check definitions changed/u,
  )
})

test('a request alone starts a goal in a changed workspace, and finish reports what it changed', () => {
  const { write, run } = fixture()

  write('operator.txt', 'an unrelated edit in progress')

  assert.match(
    run(['goal', 'start', 'open', '--request', 'absent.md'], false),
    /REQUEST_NOT_FOUND[\s\S]*heredoc/u,
  )

  const start = run(
    ['goal', 'start', 'open', '--request', '-'],
    true,
    'Change the result to $2.\n',
  )

  assert.equal(start.state, 'active')
  assert.equal(start.request, 'Change the result to $2.')
  assert.deepEqual(start.checks, ['fast'])
  assert.deepEqual(start.review_notes, [
    'Nothing changed since this goal started. Changed before it started: operator.txt',
  ])

  const failed = run(['goal', 'finish', 'open', '--note', 'early'], false)

  assert.equal(failed.state, 'active')
  assert.equal(failed.check_results[0].result, 'fail')
  assert.deepEqual(failed.check_results[0].errors, ['wrong result'])

  write('example.js', 'export const result = 2\n')
  write('existing.test.js', '// An existing test that had to change.\n')

  const done = run(
    ['goal', 'finish', 'open', '--note', '-'],
    true,
    'Result costs `$2`; checks pass.\n',
  )

  assert.equal(done.state, 'accepted')
  assert.deepEqual(done.changed_paths, ['example.js', 'existing.test.js'])
  assert.deepEqual(done.review_notes, ['Changed test files: existing.test.js'])
  assert.equal(done.check_results[0].earlier_failures, 1)
  assert.match(
    run(['goal', 'start', 'open', '--request', '-'], false, 'Again'),
    /already exists/u,
  )
})

test('an open goal passes a check that an environment repair fixed without a tracked change', () => {
  const { write, run } = fixture()

  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        fast: { probes: [], commands: ['test -f ignored.txt'] },
      },
    }),
  )
  run(['goal', 'start', 'env', '--request', '-'], true, 'Install it')
  run(['goal', 'finish', 'env', '--note', 'missing'], false)
  write('ignored.txt', 'installed')
  assert.equal(
    run(['goal', 'finish', 'env', '--note', 'installed']).state,
    'accepted',
  )
})

test('an open goal without configured checks records the session report as its proof', () => {
  const { root, write, run } = fixture()

  write(
    'runtime/repository-checks.json',
    JSON.stringify({ schema_version: 1, profiles: {} }),
  )
  const start = run(
    ['goal', 'start', 'plain', '--request', '-'],
    true,
    'Write the notes',
  )

  assert.deepEqual(start.checks, [])
  assert.equal(
    run(['goal', 'finish', 'plain', '--note', 'read the file back']).state,
    'accepted',
  )

  const journal = readFileSync(
    path.join(root, 'runtime/goals/plain.json'),
    'utf8',
  )

  assert.match(journal, /"requirement": "session-report"/u)
  assert.doesNotMatch(journal, /"kind": "check"/u)
})

test('an open goal excludes only test failures verified on the opening tree', () => {
  const { write, run } = fixture()
  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        fast: {
          probes: [],
          commands: [
            `node -e 'console.log("not ok 1 - inherited"); if(require("fs").existsSync("regression"))console.log("not ok 2 - new defect"); process.exitCode=1'`,
          ],
        },
      },
    }),
  )
  run(['goal', 'start', 'known', '--request', '-'], true, 'Add documentation.')
  const first = run(['goal', 'verify', 'known'], false)
  assert.equal(first.check_results[0].result, 'fail')
  write('regression', 'temporary')
  const fail = () =>
    run(['goal', 'finish', 'known', '--note', 'Documented.'], false)
  assert.equal(fail().check_results[0].result, 'fail')
  assert.equal(fail().check_results[0].result, 'fail')
  unlinkSync(path.join(first.workspace, 'regression'))
  write('example.md', 'Documentation')
  const done = run(['goal', 'finish', 'known', '--note', 'Documented.'])
  assert.equal(done.state, 'accepted')
  assert.equal(done.check_results[0].result, 'warning')
  assert.deepEqual(done.check_results[0].errors, ['inherited'])
  assert.equal(done.check_results[0].failed_commands[0].exit_code, 1)
  assert.match(done.check_results[0].reason, /before implementation/u)
})

test('cosmetic diagnostics retain the receipt and cannot hide a type failure', () => {
  const { write, run } = fixture()
  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        static: {
          probes: [],
          commands: [
            `node -e 'console.log("check-shell: 28 Bash script(s) parse under bash 3.2.57(1)-release (shellcheck -S error clean)");console.error("[warn] example.js");console.error("[warn] Code style issues found in the above file. Run Prettier with --write to fix.");if(!require("fs").existsSync("fixed"))console.error("error TS2322: wrong type");process.exitCode=1'`,
          ],
        },
      },
    }),
  )
  run(['goal', 'start', 'format', '--request', '-'], true, 'Repair typing.')
  const finish = (pass: boolean) =>
    run(['goal', 'finish', 'format', '--note', 'Checked.'], pass)
  assert.equal(finish(false).check_results[0].result, 'fail')
  write('fixed', 'ok')
  const done = finish(true)
  assert.equal(done.state, 'accepted')
  assert.equal(done.check_results[0].result, 'warning')
  assert.ok(done.check_results[0].receipt)
})

test('ordinary goals distinguish a presentation policy from a failed behavior check', () => {
  const { write, run } = fixture()
  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        fast: {
          probes: [],
          commands: [
            `printf '%s\\n' 'not ok - no source or test file exceeds the line limit (dist/tests/regression/file-size-limit.test.js:32)' '# fail 1' '# cancelled 0'; exit 1`,
          ],
        },
      },
    }),
  )
  run(
    ['goal', 'start', 'presentation', '--request', '-'],
    true,
    'Document the interface.',
  )
  const result = run([
    'goal',
    'finish',
    'presentation',
    '--note',
    'Documented.',
  ])
  assert.equal(result.check_results[0].result, 'warning')
})

test('fixed-scope goals still require clean static proof', () => {
  const { write, run, spec } = fixture()
  write(
    'runtime/repository-checks.json',
    JSON.stringify({
      schema_version: 1,
      profiles: {
        static: {
          probes: [],
          commands: [
            `printf '%s\\n' 'example.js' '1:3 error Missing semicolon semi' '✖ 1 problem (1 error, 0 warnings)'; exit 1`,
          ],
        },
      },
    }),
  )
  spec.proof[0]!.profiles = ['static']
  write('runtime/goal.json', JSON.stringify(spec))
  run(['goal', 'start', 'strict', '--spec', 'runtime/goal.json'])
  write('example.js', 'export const result = 2\n')
  assert.equal(
    run(['goal', 'finish', 'strict', '--note', 'Checked.'], false)
      .check_results[0].result,
    'fail',
  )
  run(['goal', 'cancel', 'strict', '--note', 'End fixture.'])
  run(
    ['goal', 'start', 'ordinary', '--request', '-'],
    true,
    'Document the result.',
  )
  assert.equal(
    run(['goal', 'finish', 'ordinary', '--note', 'Checked.']).check_results[0]
      .result,
    'warning',
  )
})
