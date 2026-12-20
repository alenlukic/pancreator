import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createTestTempDirectory } from '../temp.js'

const REPO_ROOT = process.cwd()
const SYNC_MARKER = 'sync-calls.log'

function git(cwd: string, args: string[]): { status: number; stderr: string } {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  })

  assert.equal(result.error, undefined)

  return { status: result.status ?? -1, stderr: result.stderr }
}

function gitOk(cwd: string, args: string[]): string {
  const result = git(cwd, args)

  assert.equal(result.status, 0, result.stderr)

  return result.stderr
}

function createRepo(): string {
  const root = createTestTempDirectory('githooks-projection-')

  gitOk(root, ['init', '-q', '--initial-branch=main'])
  gitOk(root, ['config', 'user.email', 'test@example.com'])
  gitOk(root, ['config', 'user.name', 'Test'])
  gitOk(root, ['config', 'core.hooksPath', '.githooks'])

  mkdirSync(path.join(root, '.githooks'))

  for (const hook of ['post-checkout', 'post-merge']) {
    const source = path.join(REPO_ROOT, '.githooks', hook)

    if (existsSync(source)) {
      copyFileSync(source, path.join(root, '.githooks', hook))
    }
  }

  mkdirSync(path.join(root, 'bin'))
  writeFileSync(
    path.join(root, 'bin', 'pan'),
    `#!/usr/bin/env bash\necho "$*" >> "$(pwd)/${SYNC_MARKER}"\n`,
  )
  chmodSync(path.join(root, 'bin', 'pan'), 0o755)

  mkdirSync(path.join(root, 'governance', 'policies'), { recursive: true })
  writeFileSync(
    path.join(root, 'governance', 'policies', 'COMMS-001.json'),
    '{}\n',
  )
  writeFileSync(path.join(root, 'config.json'), '{}\n')
  writeFileSync(
    path.join(root, '.gitignore'),
    `.cursor/\nconfig_overrides.json\n${SYNC_MARKER}\n`,
  )
  mkdirSync(path.join(root, '.cursor'))

  gitOk(root, ['add', '.'])
  gitOk(root, ['commit', '-q', '-m', 'initial'])

  return root
}

test('checkout and merge preserve local overrides without calling projection sync', () => {
  const root = createRepo()
  const overrides = path.join(root, 'config_overrides.json')
  const local = '{"defaults":{"coder":"cursor:inherit"}}\n'

  const config = path.join(root, 'config.json')
  const release = '{"active_config":"release"}\n'

  writeFileSync(overrides, local)
  gitOk(root, ['checkout', '-q', '-b', 'pan-dev'])
  writeFileSync(config, release)
  gitOk(root, ['commit', '-q', '-am', 'release config'])
  gitOk(root, ['checkout', '-q', 'main'])
  assert.equal(existsSync(path.join(root, SYNC_MARKER)), false, 'checkout')
  assert.equal(readFileSync(overrides, 'utf8'), local)

  gitOk(root, ['merge', '-q', '--ff-only', 'pan-dev'])
  assert.equal(existsSync(path.join(root, SYNC_MARKER)), false, 'merge')
  assert.equal(readFileSync(overrides, 'utf8'), local)
  assert.equal(readFileSync(config, 'utf8'), release)
  gitOk(root, ['diff', '--exit-code', 'pan-dev', '--', 'config.json'])
})
