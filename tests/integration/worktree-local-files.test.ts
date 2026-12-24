import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { PanError } from '../../src/lib/errors.js'
import { workspaceCleanliness } from '../../src/lib/workspace-attribution.js'
import {
  createWorktree,
  fillLocalFiles,
  materializeBranchCheckout,
  missingDependencies,
  readWorktreeIndex,
  reconcileWorktrees,
  removeWorktree,
  resolveOrCreateWorktree,
} from '../../src/lib/worktrees.js'
import { createFixture, writeJson } from '../helpers.js'
import { createTestTempDirectory } from '../temp.js'

import { initSession } from './best-of-n-helpers.js'
import { CLI, commitFile, git } from './worktree-helpers.js'

/** Fake value that must never reach output or run records. */
const FAKE_SECRET = 'fake-value-7f3a'

function writeLocal(root: string, relative: string, mode = 0o600): void {
  const absolute = path.join(root, relative)

  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, `VALUE=${FAKE_SECRET}\n`)
  chmodSync(absolute, mode)
}

function configure(root: string, overrides: Record<string, unknown>): void {
  const configPath = path.join(root, 'config_overrides.json')

  writeJson(configPath, {
    ...(existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, 'utf8')) as object)
      : {}),
    ...overrides,
  })
}

/**
 * Harness fixture that opts in to env files. It keeps the self-development
 * mode, so its projected agents stay valid for the cases that start a run.
 */
function optedInFixture(worktrees: Record<string, unknown> = {}): string {
  const root = createFixture()

  configure(root, { worktrees: { copy_env_files: true, ...worktrees } })
  commitFile(root, '.gitignore', targetIgnore(root))

  return root
}

function targetIgnore(root: string): string {
  return `${readFileSync(path.join(root, '.gitignore'), 'utf8')}\n.env\n.env.*\n!.env.shared\nnode_modules/\nprivate/\n`
}

/** Bare target repository with an installed-harness layout. */
function embeddedTarget(): { target: string; root: string } {
  const target = createTestTempDirectory('pan-local-files-')
  const root = path.join(target, '.pancreator')

  git(target, ['init', '-q'])
  git(target, ['config', 'user.email', 'test@example.com'])
  git(target, ['config', 'user.name', 'Test'])
  mkdirSync(path.join(target, 'client'))
  writeFileSync(path.join(target, 'client', 'index.js'), '\n')
  writeFileSync(path.join(target, '.gitignore'), '.env\n.pancreator/\n')
  git(target, ['add', '.'])
  git(target, ['commit', '-qm', 'target'])
  mkdirSync(root)
  writeJson(path.join(root, 'config.json'), {
    schema_version: 1,
    installation_mode: 'embedded',
    workspace_root: '..',
  })

  return { target, root }
}

/** Commit a file that the repository's own rules ignore. */
function commitIgnored(root: string, relative: string, content: string): void {
  writeFileSync(path.join(root, relative), content)
  git(root, ['add', '-f', relative])
  git(root, ['commit', '-qm', `add ${relative}`])
}

function status(checkout: string): string {
  return git(checkout, ['status', '--porcelain=v1', '--untracked-files=all'])
}

function unavailable(file: string, reason: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof PanError)
    assert.equal(error.code, 'WORKTREE_LOCAL_FILE_UNAVAILABLE')
    assert.ok(error.message.includes(`'${file}'`), error.message)
    assert.match(error.message, reason)
    assert.equal(error.message.includes(FAKE_SECRET), false)

    return true
  }
}

test('an embedded target worktree receives its env files with no configuration', () => {
  const { target, root } = embeddedTarget()

  writeLocal(target, '.env')
  writeLocal(target, 'client/.env')
  // The installed harness is never a source, whatever it holds.
  writeLocal(target, '.pancreator/.env')

  const record = createWorktree(root, 'fresh')
  const worktree = path.join(root, record.path)

  assert.deepEqual(record.copied_local_files, ['.env', 'client/.env'])
  assert.equal(existsSync(path.join(worktree, '.pancreator')), false)
  assert.equal(status(worktree), '')

  // Git removes the worktree without force, so a copy never blocks cleanup.
  git(target, ['worktree', 'remove', worktree])
})

test('an embedded worktree links the check configuration and shares nothing else', () => {
  const { target, root } = embeddedTarget()
  const relative = '.pancreator/runtime/repository-checks.json'
  const config = path.join(target, relative)
  const older = path.join(root, createWorktree(root, 'older').path)

  writeJson(config, { schema_version: 1, profiles: {} })
  writeFileSync(path.join(root, 'runtime', 'state.json'), '{}\n')

  const record = createWorktree(root, 'fresh')
  const worktree = path.join(root, record.path)

  assert.deepEqual(record.copied_local_files, [])
  assert.deepEqual(record.linked_local_files, [relative])
  assert.equal(lstatSync(path.join(worktree, relative)).isSymbolicLink(), true)
  assert.deepEqual(readdirSync(path.join(worktree, '.pancreator')), ['runtime'])
  assert.deepEqual(readdirSync(path.join(worktree, '.pancreator/runtime')), [
    'repository-checks.json',
  ])
  assert.equal(status(worktree), '')

  // A later edit of the installation's file reaches the worktree.
  writeJson(config, { schema_version: 1, profiles: { fast: {} } })
  assert.match(readFileSync(path.join(worktree, relative), 'utf8'), /fast/u)

  // Selecting an older worktree adds the link, and only once.
  assert.deepEqual(
    resolveOrCreateWorktree(root, 'older', 'Older').linked_local_files,
    [relative],
  )
  assert.deepEqual(fillLocalFiles(root, older).linked, [])

  removeWorktree(root, 'fresh')
  assert.equal(existsSync(worktree), false)
  assert.equal(existsSync(config), true)
})

test('a worktree reports the dependency directories only the target has', () => {
  const { target, root } = embeddedTarget()

  writeFileSync(
    path.join(target, '.gitignore'),
    '.pancreator/\nnode_modules/\n.venv/\ncache/\n',
  )
  git(target, ['add', '.'])
  git(target, ['commit', '-qm', 'ignore dependencies'])

  const worktree = path.join(root, createWorktree(root, 'bare').path)

  // The worktree has no `untracked` directory, so nothing there needs one.
  for (const directory of [
    '.venv',
    'client/node_modules',
    'cache',
    'untracked/node_modules',
  ]) {
    writeLocal(target, `${directory}/file`)
  }

  assert.deepEqual(missingDependencies(root, worktree), [
    '.venv',
    'client/node_modules',
  ])
  mkdirSync(path.join(worktree, 'client/node_modules'))
  symlinkSync(path.join(target, '.venv'), path.join(worktree, '.venv'))
  assert.deepEqual(missingDependencies(root, worktree), [])
  assert.deepEqual(missingDependencies(root, target), [])
})

test('worktree creation copies local files before setup and keeps values out of output', () => {
  const root = optedInFixture({
    setup: [
      'test -s .env && test -s client/.env.local && echo ok > private-ok',
    ],
  })
  const outside = path.join(createTestTempDirectory('pan-linked-env-'), 'real')

  commitIgnored(root, '.env.tracked', 'VALUE=tracked\n')
  writeLocal(root, '.env')
  writeLocal(root, 'client/.env.local', 0o640)
  writeFileSync(outside, `VALUE=${FAKE_SECRET}\n`, { mode: 0o600 })
  symlinkSync(outside, path.join(root, '.env.linked'))

  for (const skipped of [
    '.env.example',
    '.env.backup',
    'node_modules/dep/.env',
    'private/.env',
  ]) {
    writeLocal(root, skipped)
  }

  const created = spawnSync(
    process.execPath,
    [CLI, 'worktree', 'create', 'copied', '--json'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  )

  assert.equal(created.status, 0, created.stderr)
  assert.equal(
    `${created.stdout}${created.stderr}`.includes(FAKE_SECRET),
    false,
  )

  const { worktree: record } = JSON.parse(created.stdout) as {
    worktree: { path: string; copied_local_files: string[] }
  }
  const worktree = path.join(root, record.path)

  assert.deepEqual(record.copied_local_files, [
    '.env',
    '.env.linked',
    'client/.env.local',
  ])
  assert.equal(existsSync(path.join(worktree, 'private-ok')), true)
  assert.equal(statSync(path.join(worktree, '.env')).mode & 0o777, 0o600)
  assert.equal(
    statSync(path.join(worktree, 'client/.env.local')).mode & 0o777,
    0o640,
  )
  assert.equal(lstatSync(path.join(worktree, '.env.linked')).isFile(), true)
  assert.equal(
    readFileSync(path.join(worktree, '.env.tracked'), 'utf8'),
    'VALUE=tracked\n',
  )
  assert.equal(existsSync(path.join(worktree, 'node_modules')), false)
  assert.equal(existsSync(path.join(worktree, 'private')), false)

  // A copy is independent of its original.
  writeFileSync(path.join(worktree, '.env'), 'VALUE=changed\n')
  writeFileSync(path.join(worktree, '.env.linked'), 'VALUE=changed\n')
  assert.ok(readFileSync(path.join(root, '.env')).includes(FAKE_SECRET))
  assert.ok(readFileSync(outside).includes(FAKE_SECRET))
})

test('a file Git does not ignore is excluded, and a re-included one is not copied', () => {
  const root = createFixture()

  configure(root, {
    installation_mode: 'embedded',
    worktrees: { local_files: ['settings[1].local'] },
  })
  commitFile(root, '.gitignore', 'runtime/\nworktrees/\n!.env.shared\n')
  writeLocal(root, 'app/.env.local')
  writeLocal(root, '.env.shared')
  writeLocal(root, 'settings[1].local')

  const record = createWorktree(root, 'visible')
  const worktree = path.join(root, record.path)

  assert.deepEqual(record.copied_local_files, [
    'app/.env.local',
    'settings[1].local',
  ])
  assert.equal(record.local_file_notices.length, 3)
  assert.match(record.local_file_notices.join('\n'), /info\/exclude/u)
  assert.match(
    record.local_file_notices.join('\n'),
    /Did not copy local file '\.env\.shared'/u,
  )
  assert.equal(existsSync(path.join(worktree, '.env.shared')), false)
  assert.equal(status(worktree), '')
  assert.equal(workspaceCleanliness(root, worktree).clean, true)

  git(worktree, ['add', '-A'])
  assert.equal(git(worktree, ['diff', '--cached', '--name-only']), '')
})

test('a target declares extra local files or opts out', () => {
  const root = optedInFixture({ local_files: ['private/service.json'] })

  writeLocal(root, '.env')
  writeLocal(root, 'private/service.json')
  writeLocal(root, 'private/other.json')

  assert.deepEqual(createWorktree(root, 'extra').copied_local_files, [
    '.env',
    'private/service.json',
  ])

  configure(root, { worktrees: { copy_env_files: false } })
  assert.deepEqual(createWorktree(root, 'opted-out').copied_local_files, [])

  // Self-development reads its `.env` from the main checkout, so it copies
  // one only when the operator asks for it.
  configure(root, { worktrees: {} })
  assert.deepEqual(createWorktree(root, 'self-default').copied_local_files, [])
})

test('an unavailable local file stops creation and names the path', (t) => {
  const root = optedInFixture({ local_files: ['private/service.json'] })
  const refuses = (file: string, reason: RegExp) => {
    assert.throws(
      () => createWorktree(root, 'refused'),
      unavailable(file, reason),
    )
    assert.deepEqual(readWorktreeIndex(root).worktrees, [])
    assert.equal(git(root, ['branch', '--list', 'refused']), '')
  }

  refuses('private/service.json', /does not exist.*worktrees\.local_files/u)

  mkdirSync(path.join(root, 'private/service.json'), { recursive: true })
  refuses('private/service.json', /not a regular file/u)

  const outside = createTestTempDirectory('pan-outside-')

  writeLocal(outside, 'service.json')
  symlinkSync(outside, path.join(root, 'linked'))
  configure(root, { worktrees: { local_files: ['linked/service.json'] } })
  refuses('linked/service.json', /directory is outside this checkout/u)

  configure(root, { worktrees: { copy_env_files: true } })
  symlinkSync('missing-original', path.join(root, '.env'))
  refuses('.env', /broken symbolic link.*worktrees\.copy_env_files/u)
  rmSync(path.join(root, '.env'))

  if (process.getuid?.() === 0) {
    t.diagnostic('root can read every file, so the permission case is skipped')

    return
  }

  writeLocal(root, 'client/.env', 0o000)
  refuses('client/.env', /cannot be read \(EACCES\)/u)
})

test('an existing worktree is filled and its own files are never replaced', () => {
  const root = optedInFixture()

  commitIgnored(root, '.env.tracked', 'VALUE=tracked\n')

  const worktree = path.join(root, createWorktree(root, 'older').path)

  writeLocal(root, '.env')
  writeLocal(root, 'client/.env')
  writeFileSync(path.join(worktree, '.env'), 'VALUE=own\n')
  rmSync(path.join(worktree, '.env.tracked'))
  git(root, ['rm', '-q', '--cached', '.env.tracked'])
  git(root, ['commit', '-qm', 'stop tracking'])

  assert.deepEqual(
    resolveOrCreateWorktree(root, 'older', 'Older').copied_local_files,
    ['client/.env'],
  )
  assert.equal(readFileSync(path.join(worktree, '.env'), 'utf8'), 'VALUE=own\n')
  // The worktree's commit still tracks this path, so its deletion is kept.
  assert.equal(existsSync(path.join(worktree, '.env.tracked')), false)

  // A file the worktree already holds needs no original.
  rmSync(path.join(root, '.env'))
  symlinkSync('missing-original', path.join(root, '.env'))
  const nothing = { copied: [], linked: [], notices: [] }

  assert.deepEqual(fillLocalFiles(root, worktree), nothing)
  // The source checkout never copies into itself.
  assert.deepEqual(fillLocalFiles(root, root), nothing)
})

test('best-of-N candidates and reconcile targets receive local files that never merge', () => {
  const root = optedInFixture()

  writeLocal(root, '.env')

  const first = createWorktree(root, 'source-one')
  const second = createWorktree(root, 'source-two')

  commitFile(path.join(root, first.path), 'one.txt', 'one\n')
  commitFile(path.join(root, second.path), 'two.txt', 'two\n')
  git(root, ['branch', 'integration'])
  git(root, ['branch', 'materialized'])

  const result = reconcileWorktrees(root, { into_branch: 'integration' }, [
    'source-one',
    'source-two',
  ])

  assert.equal(result.status, 'merged')
  assert.equal(existsSync(path.join(root, result.target_path, '.env')), true)
  assert.deepEqual(
    git(root, ['diff', '--name-only', 'HEAD', 'integration'])
      .trim()
      .split('\n'),
    ['one.txt', 'two.txt'],
  )
  assert.equal(
    existsSync(
      path.join(materializeBranchCheckout(root, 'materialized'), '.env'),
    ),
    true,
  )

  const session = initSession(root)

  for (const candidate of session.candidates) {
    assert.equal(
      existsSync(path.join(root, candidate.worktree_path, '.env')),
      true,
    )
  }
})
