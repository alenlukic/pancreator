import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { applyDebloat, sessionPaths } from '../../src/lib/debloat.js'
import { PanError } from '../../src/lib/errors.js'
import { validatePanInvocation } from '../../src/lib/pan-command-grammar.js'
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
  when?: string[]
  required?: boolean
  requires?: Record<string, string>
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
  steps: string[]
}

const { commands } = (await import(path.join(ADMIN_ROOT, 'catalog.js'))) as {
  commands: CatalogCommand[]
}
const { build } = (await import(path.join(ADMIN_ROOT, 'public/args.js'))) as {
  build: (
    command: CatalogCommand,
    values: Record<string, string>,
    options?: { dryRun: boolean },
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

test('admin utility defaults and confirmation follow the selected action', () => {
  assert.deepEqual(build(command('style'), {}).argv, [
    './bin/pan',
    'style',
    'repair',
  ])
  assert.match(build(command('style'), {}).confirmation ?? '', /cursor-agent/)
  assert.deepEqual(build(command('conform'), {}).argv, [
    './bin/pan',
    'conform',
    'repair',
  ])
  assert.deepEqual(
    build(command('debloat'), { action: 'Apply selection', session: 'demo' })
      .argv,
    ['./bin/pan', 'debloat', 'apply', '--session', 'demo'],
  )
  assert.equal(
    build(command('debloat'), { action: 'Apply selection', session: 'demo' })
      .confirmation,
    'Remove the selected facilities and repair their references?',
  )
  assert.deepEqual(build(command('cleanup'), {}).argv, ['./bin/pan', 'cleanup'])
  assert.equal(
    build(command('cleanup'), { action: 'Apply the plan' }).confirmation,
    'Apply this cleanup plan?',
  )
  assert.ok(!commands.some(({ id }) => id === 'spend'))
  assert.equal(actionOptions('style')[0]?.label, 'Repair')
  assert.equal(actionOptions('debloat')[0]?.label, 'Scan')
  assert.equal(actionOptions('cleanup')[0]?.label, 'Report plan')
})

test('debloat admin steps match CLI progress, including dry-run', () => {
  const expected: Record<
    string,
    { count: number; shared: number; last: [string, string] }
  > = {
    Scan: {
      count: 11,
      shared: 10,
      last: ['Writing report', 'Previewing report not written'],
    },
    'Apply selection': {
      count: 4,
      shared: 2,
      last: ['Verifying result', 'Previewing verification not run'],
    },
    Impact: {
      count: 4,
      shared: 3,
      last: ['Writing closure', 'Previewing closure not written'],
    },
    Verify: {
      count: 5,
      shared: 4,
      last: ['Writing verification', 'Previewing verification not written'],
    },
    Select: {
      count: 3,
      shared: 2,
      last: ['Writing selection', 'Previewing selection not written'],
    },
    Adjudicate: {
      count: 3,
      shared: 2,
      last: ['Writing adjudication', 'Previewing adjudication not written'],
    },
  }

  for (const { label } of actionOptions('debloat')) {
    const spec = expected[label]
    assert.ok(spec, label)
    const values: Record<string, string> = { action: label }
    if (label !== 'Scan') {
      values.session = 'demo'
    }
    if (label === 'Select' || label === 'Adjudicate') {
      values.facility = 'command:demo'
    }
    if (label === 'Adjudicate') {
      values.verdict = 'Remove'
      values.reason = 'unused'
      values.evidence = 'scan'
    }
    const live = build(command('debloat'), values)
    const dry = build(command('debloat'), values, { dryRun: true })
    assert.equal(live.steps.length, spec.count, `${label} live`)
    assert.equal(dry.steps.length, spec.count, `${label} dry-run`)
    assert.deepEqual(
      live.steps.slice(0, spec.shared),
      dry.steps.slice(0, spec.shared),
      label,
    )
    assert.equal(live.steps.at(-1), spec.last[0], `${label} live last`)
    assert.equal(dry.steps.at(-1), spec.last[1], `${label} dry-run last`)
    if (label === 'Apply selection') {
      assert.equal(live.steps[2], 'Launching agent')
      assert.equal(dry.steps[2], 'Previewing agent not launched')
    }
  }
})

test('all admin actions and previews conform to the documented grammar', () => {
  for (const entry of commands) {
    const actions = entry.fields?.find(({ key }) => key === 'action')
      ?.options ?? [{ label: '' }]
    for (const { label } of actions) {
      const args: Record<string, string> = label ? { action: label } : {}
      for (const field of entry.fields ?? []) {
        if (
          field.required &&
          !field.requires &&
          (!field.when || field.when.includes(label))
        ) {
          args[field.key] = field.example ?? 'demo'
        }
      }
      for (const dryRun of [false, true]) {
        const result = build(entry, args, { dryRun })
        const verdict = validatePanInvocation(result.argv.slice(1))
        assert.ok(verdict.valid, verdict.error ?? 'Invalid admin invocation')
        assert.ok(result.steps.length > 0, `${entry.id} ${label}`)
        if (dryRun) {
          assert.equal(result.confirmation, undefined)
        }
      }
    }
  }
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
