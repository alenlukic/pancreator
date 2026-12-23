import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const UTILITIES = path.join(process.cwd(), 'utilities')

/**
 * A utility is plain JavaScript that no build step compiles, so its own suite
 * runs in a child process. `NODE_TEST_CONTEXT` is cleared because a nested
 * runner that inherits it reports to this one instead of setting an exit code.
 */
for (const entry of readdirSync(UTILITIES, { withFileTypes: true })) {
  const directory = path.join(UTILITIES, entry.name)

  if (!entry.isDirectory() || !existsSync(path.join(directory, 'test'))) {
    continue
  }

  test(`the ${entry.name} utility passes its own suite`, () => {
    const environment = { ...process.env }
    delete environment.NODE_TEST_CONTEXT

    const result = spawnSync(process.execPath, ['--test'], {
      cwd: directory,
      encoding: 'utf8',
      env: environment,
    })

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  })
}
