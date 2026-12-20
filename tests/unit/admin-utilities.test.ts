import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyDebloat, sessionPaths } from '../../src/lib/debloat.js'
import { PanError } from '../../src/lib/errors.js'
import { spawnSyncWithStdinFile } from '../../src/lib/executors/spawn-prompt-stdin.js'
import { createTestTempDirectory } from '../temp.js'

const ADMIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../admin',
)

interface CatalogOption {
  label: string
  args: string[]
  confirm?: string
}

interface CatalogField {
  key: string
  example?: string
  options?: CatalogOption[]
}

interface CatalogCommand {
  id: string
  argv: string[]
  fields?: CatalogField[]
}

interface BuildResult {
  argv: string[]
  line: string
  confirmation?: string
}

const { commands } = (await import(path.join(ADMIN_ROOT, 'catalog.js'))) as {
  commands: CatalogCommand[]
}
const { build } = (await import(path.join(ADMIN_ROOT, 'public/args.js'))) as {
  build: (
    command: CatalogCommand,
    values: Record<string, string>,
  ) => BuildResult
}

function command(id: string): CatalogCommand {
  const found = commands.find((entry) => entry.id === id)

  assert.ok(found, id)

  return found
}

function actionOptions(id: string): CatalogOption[] {
  const options = command(id).fields?.find(
    (field) => field.key === 'action',
  )?.options
  assert.ok(options && options.length > 0, id)

  return options
}

test('admin utility defaults mutate rather than only report', () => {
  assert.deepEqual(build(command('style'), {}).argv, [
    './bin/pan',
    'style',
    'repair',
  ])
  assert.equal(
    build(command('style'), {}).confirmation,
    'Launch cursor-agent to edit the listed files?',
  )
  assert.deepEqual(build(command('conform'), {}).argv, [
    './bin/pan',
    'conform',
    'repair',
  ])
  assert.deepEqual(build(command('debloat'), {}).argv, [
    './bin/pan',
    'debloat',
    'apply',
  ])
  assert.equal(
    build(command('debloat'), {}).confirmation,
    'Remove the selected facilities and repair their references?',
  )
  assert.deepEqual(build(command('cleanup'), {}).argv, [
    './bin/pan',
    'cleanup',
    '--apply',
  ])
  assert.equal(
    build(command('cleanup'), {}).confirmation,
    'Apply this cleanup plan?',
  )
  assert.deepEqual(build(command('spend'), {}).argv, [
    './bin/pan',
    'spend',
    '--canvas',
    'runtime/spend/cursor-spend.canvas.tsx',
  ])
  assert.equal(actionOptions('style')[0]?.label, 'Repair')
  assert.equal(actionOptions('debloat')[0]?.label, 'Apply selection')
  assert.equal(actionOptions('cleanup')[0]?.label, 'Apply the plan')
  assert.equal(actionOptions('spend')[0]?.label, 'Write canvas')
})

test('inherited spawn output is not piped back to the parent', () => {
  const script = 'process.stdout.write("live")'
  const inherited = spawnSyncWithStdinFile(process.execPath, ['-e', script], {
    encoding: 'utf8',
    input: 'prompt',
    inheritOutput: true,
  })
  const piped = spawnSyncWithStdinFile(process.execPath, ['-e', script], {
    encoding: 'utf8',
    input: 'prompt',
  })

  assert.equal(inherited.status, 0)
  assert.equal(inherited.stdout, null)
  assert.equal(piped.status, 0)
  assert.equal(piped.stdout, 'live')
})

test('debloat apply refuses an empty recorded selection', async () => {
  const root = createTestTempDirectory('debloat-apply-empty')

  const sessionId = '20260920-000000-abcdef'
  const paths = sessionPaths(root, sessionId)

  mkdirSync(paths.directory, { recursive: true })
  writeFileSync(
    paths.selection,
    `${JSON.stringify(
      {
        schema_version: 1,
        session_id: sessionId,
        recorded_at: '2026-09-20T00:00:00.000Z',
        selected: [],
      },
      null,
      2,
    )}\n`,
  )

  await assert.rejects(
    () => applyDebloat(root, sessionId),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'DEBLOAT_SESSION_INCOMPLETE' &&
      /recorded selection/u.test(error.message),
  )
})
