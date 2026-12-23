import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  custodyProtectionAvailable,
  resolveWriteSandbox,
  WRITE_SANDBOX_ENV,
} from '../../src/lib/executors/write-sandbox.js'
import { createTestTempDirectory } from '../temp.js'

test('the real sandbox enforces its reported boundary or explicitly reports unavailable enforcement', () => {
  const root = createTestTempDirectory('pancreator-copilot-state-')
  const allowed = path.join(root, 'runtime')
  mkdirSync(allowed, { recursive: true })

  const home = path.join(root, 'home')
  const session = path.join(home, '.copilot', 'session-state', 'session')
  const protectedRoot = path.join(home, '.copilot', 'custody')
  const protectedRecord = path.join(protectedRoot, 'authority.json')
  mkdirSync(protectedRoot, { recursive: true })
  writeFileSync(protectedRecord, 'protected\n')

  const previousHome = process.env.HOME
  const previousSandbox = process.env.PANCREATOR_WRITE_SANDBOX
  process.env.HOME = home
  delete process.env.PANCREATOR_WRITE_SANDBOX

  try {
    const sandbox = resolveWriteSandbox([allowed], [protectedRoot])

    if (sandbox.mode === 'none') {
      assert.ok(sandbox.reason)
      return
    }
    const launch = sandbox.wrap(process.execPath, [
      '-e',
      `
const assert = require('node:assert/strict')
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(path.join(allowed, 'allowed.txt'))}, 'ok')
fs.mkdirSync(${JSON.stringify(session)}, { recursive: true })
fs.writeFileSync(${JSON.stringify(path.join(session, 'events.jsonl'))}, 'session\\n')
for (const target of ${JSON.stringify([path.join(root, 'forbidden.txt'), path.join(home, 'forbidden.txt'), protectedRecord])}) {
  assert.throws(() => fs.writeFileSync(target, 'bad'), error => ['EPERM', 'EACCES'].includes(error.code))
}
assert.throws(() => fs.unlinkSync(${JSON.stringify(protectedRecord)}), error => ['EPERM', 'EACCES'].includes(error.code))
`,
    ])

    try {
      const result = spawnSync(launch.binary, launch.argv, {
        encoding: 'utf8',
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
      })
      assert.equal(result.error, undefined)
      assert.equal(result.signal, null, result.stderr)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(
        readFileSync(path.join(allowed, 'allowed.txt'), 'utf8'),
        'ok',
      )
      assert.equal(
        readFileSync(path.join(session, 'events.jsonl'), 'utf8'),
        'session\n',
      )
      assert.equal(readFileSync(protectedRecord, 'utf8'), 'protected\n')
    } finally {
      launch.cleanup()
    }
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = previousHome
    }

    if (previousSandbox === undefined) {
      delete process.env.PANCREATOR_WRITE_SANDBOX
    } else {
      process.env.PANCREATOR_WRITE_SANDBOX = previousSandbox
    }
  }
})

test(
  'sandbox containment blocks ungranted workspace writes under the temp exception',
  {
    skip: custodyProtectionAvailable() ? false : 'Requires macOS sandbox-exec.',
  },
  () => {
    const root = createTestTempDirectory('pan-sandbox-containment-')
    const workspace = path.join(root, 'workspace')
    const granted = path.join(workspace, 'granted')
    const protectedRoot = path.join(granted, 'custody')
    mkdirSync(protectedRoot, { recursive: true })
    const previousTmpdir = process.env.TMPDIR
    const previousSandbox = process.env[WRITE_SANDBOX_ENV]
    process.env.TMPDIR = root
    delete process.env[WRITE_SANDBOX_ENV]

    try {
      const sandbox = resolveWriteSandbox([granted], {
        containmentRoots: [workspace],
        protectedRoots: [protectedRoot],
      })
      assert.equal(sandbox.mode, 'sandbox-exec')
      const allowed = path.join(granted, 'allowed')
      const outside = path.join(workspace, 'outside')
      const protectedFile = path.join(protectedRoot, 'denied')
      const launch = sandbox.wrap('/bin/sh', [
        '-c',
        'touch "$1" && ! touch "$2" && ! touch "$3"',
        'sh',
        allowed,
        outside,
        protectedFile,
      ])

      try {
        const result = spawnSync(launch.binary, launch.argv, {
          encoding: 'utf8',
          timeout: 5000,
        })
        assert.equal(result.status, 0, result.stderr)
        assert.equal(existsSync(allowed), true)
        assert.equal(existsSync(outside), false)
        assert.equal(existsSync(protectedFile), false)
      } finally {
        launch.cleanup()
      }
    } finally {
      if (previousTmpdir === undefined) {
        delete process.env.TMPDIR
      } else {
        process.env.TMPDIR = previousTmpdir
      }

      if (previousSandbox === undefined) {
        delete process.env[WRITE_SANDBOX_ENV]
      } else {
        process.env[WRITE_SANDBOX_ENV] = previousSandbox
      }
    }
  },
)
