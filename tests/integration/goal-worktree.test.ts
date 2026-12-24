import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { writeJson } from '../helpers.js'
import { createTestTempDirectory } from '../temp.js'

import { CLI, git } from './worktree-helpers.js'

/** Reads the check configuration at its own checkout, as target tests do. */
const CHECK = `
const { existsSync, readFileSync } = require('node:fs')
JSON.parse(readFileSync('.pancreator/runtime/repository-checks.json', 'utf8'))
for (let line = 1; line <= 40; line += 1) console.log('line ' + line)
if (!existsSync('client/node_modules')) {
  console.log('FAILED tests/test_client.py::test_build')
  process.exit(3)
}
`

function embeddedTarget() {
  const target = realpathSync(createTestTempDirectory('pan-goal-worktree-'))
  const root = path.join(target, '.pancreator')

  git(target, ['init', '-q'])
  git(target, ['config', 'user.email', 'test@example.com'])
  git(target, ['config', 'user.name', 'Test'])
  mkdirSync(path.join(target, 'client'))
  writeFileSync(path.join(target, 'client', 'index.js'), '\n')
  writeFileSync(path.join(target, 'check.cjs'), CHECK)
  writeFileSync(
    path.join(target, '.gitignore'),
    '.pancreator/\nnode_modules/\n',
  )
  git(target, ['add', '.'])
  git(target, ['commit', '-qm', 'target'])
  mkdirSync(path.join(target, 'client', 'node_modules'))
  writeFileSync(path.join(target, 'client', 'node_modules', 'dep.js'), '\n')
  mkdirSync(path.join(root, 'runtime'), { recursive: true })
  writeJson(path.join(root, 'package.json'), {
    name: 'pancreator-v2-prototype',
  })
  writeJson(path.join(root, 'config.json'), {
    schema_version: 1,
    installation_mode: 'embedded',
    workspace_root: '..',
    workspace_id: 'goal-worktree-fixture',
    state_root: 'runtime',
  })
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    schema_version: 1,
    setup: ['npm --prefix client ci'],
    profiles: { fast: { probes: [], commands: ['node check.cjs'] } },
  })
  writeFileSync(path.join(root, 'runtime', 'request.md'), 'Do the work.\n')

  const pan = (args: string[], exitCode = 0) => {
    const result = spawnSync(process.execPath, [CLI, ...args], {
      cwd: root,
      env: { ...process.env, PANCREATOR_ROOT: root },
      encoding: 'utf8',
      timeout: 60_000,
    })

    assert.equal(result.status, exitCode, result.stderr + result.stdout)

    return JSON.parse(result.stdout)
  }

  return { root, pan }
}

test('declared readiness takes precedence over optional dependencies in the main checkout', () => {
  const { root, pan } = embeddedTarget()
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    schema_version: 1,
    profiles: { fast: { probes: [], commands: ['test -d ready'] } },
  })
  writeJson(path.join(root, 'config_overrides.json'), {
    worktrees: {
      readiness_paths: ['ready'],
      setup: ["node -e \"require('fs').mkdirSync('ready')\""],
    },
  })
  pan(['worktree', 'resolve', 'prepared', '--json'])
  const start = pan([
    'goal',
    'start',
    'ready',
    '--request',
    'runtime/request.md',
    '--worktree',
    'prepared',
  ])
  assert.equal('workspace_setup' in start, false)
  assert.equal(
    pan([
      'goal',
      'finish',
      'ready',
      '--worktree',
      'prepared',
      '--note',
      'Ready.',
    ]).state,
    'accepted',
  )
})

test('a goal in a new worktree names its missing setup and each failed command', () => {
  const { root, pan } = embeddedTarget()
  const { worktree } = pan(['worktree', 'resolve', 'fresh', '--json'])
  const workspace = path.join(root, worktree.path)
  const start = (id: string) =>
    pan([
      'goal',
      'start',
      id,
      '--request',
      'runtime/request.md',
      '--worktree',
      'fresh',
    ])
  const finish = (id: string, exitCode: number) =>
    pan(
      ['goal', 'finish', id, '--worktree', 'fresh', '--note', 'Done.'],
      exitCode,
    )

  assert.deepEqual(start('first').workspace_setup, {
    missing: ['client/node_modules'],
    commands: ['npm --prefix client ci'],
  })

  const [failed] = finish('first', 1).check_results

  assert.equal(failed.result, 'fail')
  assert.equal(failed.failed_commands.length, 1)

  const [command] = failed.failed_commands

  assert.equal(command.command, 'node check.cjs')
  assert.equal(command.exit_code, 3)
  assert.equal(command.output_tail.length, 20)
  assert.equal(
    command.output_tail.at(-1),
    'FAILED tests/test_client.py::test_build',
  )

  mkdirSync(path.join(workspace, 'client', 'node_modules'))

  const done = finish('first', 0)

  assert.equal(done.state, 'accepted')
  assert.equal('failed_commands' in done.check_results[0], false)
  assert.equal('workspace_setup' in start('second'), false)
})
