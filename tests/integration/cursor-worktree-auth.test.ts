import assert from 'node:assert/strict'
import { realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  cursorAuthenticationReadiness,
  probeEnvironment,
} from '../../src/lib/executors/cursor-auth.js'
import { fixtureGit } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'

test('Cursor reads a linked worktree credential first and falls back to the main checkout', (t) => {
  const previousKey = process.env.CURSOR_API_KEY
  delete process.env.CURSOR_API_KEY
  t.after(() => {
    if (previousKey !== undefined) {
      process.env.CURSOR_API_KEY = previousKey
    }
  })

  const main = createTestTempDirectory('cursor-auth-main')
  const worktree = createTestTempDirectory('cursor-auth-worktree')
  const git = (args: string[]) =>
    fixtureGit(args, { cwd: main, encoding: 'utf8' })

  git(['init', '-q'])
  git([
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-qm',
    'fixture',
    '--allow-empty',
  ])
  git(['worktree', 'add', '-q', '--detach', worktree])

  const dotenv = path.join(main, '.env')
  writeFileSync(dotenv, 'CURSOR_API_KEY=key-from-main\n')
  assert.equal(probeEnvironment(worktree)?.CURSOR_API_KEY, 'key-from-main')

  const readiness = cursorAuthenticationReadiness(worktree)
  assert.equal(readiness.key_available, true)
  assert.equal(readiness.source, 'dotenv')
  assert.equal(realpathSync(readiness.source_path ?? ''), realpathSync(dotenv))

  writeFileSync(
    path.join(worktree, '.env'),
    'CURSOR_API_KEY=key-from-worktree\n',
  )
  assert.equal(probeEnvironment(worktree)?.CURSOR_API_KEY, 'key-from-worktree')
})
