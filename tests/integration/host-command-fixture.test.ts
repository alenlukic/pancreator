import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { createTestTempDirectory } from '../temp.js'

const template = path.resolve('library/templates/host-command-fixture.mjs')
const { runHostFixture } = await import(pathToFileURL(template).href)

test('mocked recovery never reaches a parent executable, even with a missing double', () => {
  const scratch = createTestTempDirectory('recovery-')
  const host = path.join(scratch, 'synthetic-host')
  const escaped = path.join(host, 'escaped')
  mkdirSync(host)
  writeFileSync(
    path.join(host, 'fixture-service'),
    '#!/bin/sh\n: > "${0%/*}/escaped"\n',
    { mode: 0o700 },
  )
  const original = process.env.PATH

  try {
    // No real service binary exists on either search path, even on regression.
    process.env.PATH = host
    const fixture = {
      scratch,
      commands: ['fixture-service'],
      script: 'fixture-service restart',
      doubles: {},
      outputs: {},
    }
    assert.throws(
      () => runHostFixture(fixture),
      /Missing double for fixture-service/u,
    )
    // An unlisted fallback must fail lookup even if the parent provides it.
    assert.throws(
      () => runHostFixture({ ...fixture, commands: [] }),
      /fixture-service/u,
    )
    runHostFixture({
      ...fixture,
      doubles: { 'fixture-service': 'printf "%s" "$1" > action' },
      outputs: { action: 'restart' },
    })
    assert.equal(existsSync(escaped), false)
  } finally {
    if (original === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = original
    }
  }
})

test('a success-only build double cannot borrow a previous fixture’s artifacts', () => {
  const scratch = createTestTempDirectory('rebuild-')
  const build = (body: string) =>
    runHostFixture({
      scratch,
      commands: ['fixture-build'],
      doubles: { 'fixture-build': body },
      script:
        'fixture-build\nread -r asset < manifest\ntest -s "$asset" || { echo "missing asset" >&2; exit 1; }',
      outputs: { 'app.js': 'ready' },
    })
  const manifest = 'echo app.js > manifest'
  build(manifest + '\nprintf ready > app.js')
  assert.throws(() => build('exit 0'), /manifest/u)
  assert.throws(() => build(manifest), /missing asset/u)
  assert.throws(() => build(manifest + '\nprintf wrong > app.js'), /app\.js/u)
})
