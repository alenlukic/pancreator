import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createFixture } from '../fixture-template.js'

const CLI = path.join(process.cwd(), 'dist', 'src', 'cli.js')

interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
}

function pan(root: string, args: string[]): CommandResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
  })

  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/** A leftover catalog file that config load must ignore. */
function writeEmptyCatalog(root: string): void {
  const catalogPath = path.join(
    root,
    'governance',
    'registries',
    'cursor_model_catalog.json',
  )
  mkdirSync(path.dirname(catalogPath), { recursive: true })
  writeFileSync(
    catalogPath,
    `${JSON.stringify({ models: [] }, null, 2)}\n`,
  )
}

// `pan models` and `pan doctor` are the two commands an operator reaches for
// once the catalog has gone stale, so neither may fail at config load.
test('a legacy catalog does not block model projection', () => {
  const root = createFixture()

  writeEmptyCatalog(root)

  const diagnostic = pan(root, ['models', '--json'])

  assert.equal(
    diagnostic.status,
    0,
    `models exited ${diagnostic.status}: ${diagnostic.stderr}`,
  )

  const report = JSON.parse(diagnostic.stdout) as Record<string, unknown>
  assert.equal(report.cursor_model_catalog, undefined)

  const sync = pan(root, ['models', '--sync', '--json'])
  assert.equal(sync.status, 0, `models --sync failed: ${sync.stderr}`)
  const syncReport = JSON.parse(sync.stdout) as {
    live_model_check?: { status: string }
  }
  assert.ok(
    ['verified', 'unverified'].includes(
      syncReport.live_model_check?.status ?? '',
    ),
  )
})

test('doctor no longer reports the legacy catalog', () => {
  const root = createFixture()

  writeEmptyCatalog(root)

  const doctor = pan(root, ['doctor', '--json'])
  const report = JSON.parse(doctor.stdout) as Record<string, unknown>

  assert.equal(report.cursor_model_catalog, undefined)
})
