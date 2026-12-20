import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  classifyIntake,
  routeFor,
  SELF_DEVELOPMENT_LAYERS,
  SIZE_RUBRIC,
  sizeClassFor,
  type SizeClass,
} from '../../src/lib/intake/classification.js'
import {
  intakeRecordPath,
  locateIntakeRecord,
  readIntakeRecord,
  recordIntakeClassification,
} from '../../src/lib/intake/record.js'
import { createTestTempDirectory } from '../temp.js'
import { standardizeRuntimeFileNames } from '../../src/lib/workflow-artifacts.js'
import { intakeNextCommand } from '../../src/cli/intake.js'

const REQUEST = 'runtime/inbox/queue/1_request.md'

function fixture(installedWorkflows: string[] = []): string {
  const root = createTestTempDirectory('intake-classification-')

  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({
      schema_version: 1,
      installation_mode: 'self_development',
      state_root: 'runtime',
      workspace_root: '.',
    }),
  )
  mkdirSync(path.join(root, 'runtime', 'inbox', 'queue'), { recursive: true })
  writeFileSync(path.join(root, REQUEST), '# Request\n')

  for (const workflow of installedWorkflows) {
    mkdirSync(path.join(root, 'library', 'workflows', workflow), {
      recursive: true,
    })
    writeFileSync(
      path.join(root, 'library', 'workflows', workflow, 'workflow.json'),
      '{}\n',
    )
  }

  return root
}

function estimate(sloc: number, layers = ['cli-engine'], newPoint = false) {
  return { sloc, tssrfs: 4, modules: 3, layers, newIntegrationPoints: newPoint }
}

test('size class takes the smallest target met within its hard max', () => {
  const cases: Array<[number, number, number, SizeClass]> = [
    [25, 9, 9, 'XS'],
    [45, 1, 1, 'XS'],
    [60, 1, 1, 'S'],
    [400, 2, 2, 'M'],
    [1100, 3, 3, 'L'],
    [2100, 1, 1, 'XL'],
    [1300, 17, 3, 'XL'],
  ]

  for (const [sloc, tssrfs, modules, expected] of cases) {
    assert.equal(
      sizeClassFor({ sloc, tssrfs, modules }),
      expected,
      `${sloc} SLOC, ${tssrfs} TSSRFs, ${modules} modules`,
    )
  }
})

test('route follows size and new integration points', () => {
  assert.deepEqual(routeFor('S', true), ['one-shot'])
  assert.deepEqual(routeFor('M', false), ['standard'])
  assert.deepEqual(routeFor('M', true), ['prototype-trace', 'standard'])
  assert.deepEqual(routeFor('XL', false), ['decompose'])
  assert.deepEqual(routeFor('L', true), ['prototype-trace', 'decompose'])
})

test('classification refuses estimates the rubric cannot place', () => {
  assert.throws(
    () =>
      classifyIntake(
        estimate(10, ['cli-engine'], true),
        SELF_DEVELOPMENT_LAYERS,
      ),
    { code: 'INVALID_INTAKE_ESTIMATE' },
  )
  assert.throws(
    () => classifyIntake(estimate(10, ['frontend']), SELF_DEVELOPMENT_LAYERS),
    { code: 'INVALID_INTAKE_LAYER' },
  )
  assert.throws(() => classifyIntake(estimate(-1), SELF_DEVELOPMENT_LAYERS), {
    code: 'INVALID_INTAKE_ESTIMATE',
  })
})

test('reclassification needs a reason and keeps every earlier entry', () => {
  const root = fixture(['one-shot', 'standard'])
  const base = { root, request: REQUEST, rationale: 'One CLI command.' }

  recordIntakeClassification({ ...base, estimate: estimate(120) })

  assert.throws(
    () => recordIntakeClassification({ ...base, estimate: estimate(700) }),
    { code: 'RECLASSIFY_REASON_REQUIRED' },
  )

  const record = recordIntakeClassification({
    ...base,
    estimate: estimate(700),
    reason: 'Implement found a second engine module.',
  })

  assert.deepEqual(
    record.history.map((entry) => entry.size_class),
    ['S', 'M'],
  )
  assert.equal(
    record.current.reclassification_reason,
    'Implement found a second engine module.',
  )
  assert.deepEqual(readIntakeRecord(root, REQUEST), record)
})

test('start resolves the route against installed workflows and the operator', () => {
  const root = fixture(['standard', 'delivery', 'planning'])
  const record = (sloc: number, operatorWorkflow?: string) =>
    recordIntakeClassification({
      root,
      request: REQUEST,
      estimate: estimate(sloc, ['cli-engine', 'library'], false),
      rationale: 'Engine and persona change.',
      operatorWorkflow,
      reason: 'Re-estimate.',
    }).current.start

  assert.deepEqual(record(500), {
    kind: 'workflow',
    workflow: 'standard',
    source: 'route',
    reason: null,
  })
  assert.throws(() => record(100), { code: 'UNKNOWN_WORKFLOW' })
  assert.deepEqual(record(1500), {
    kind: 'decompose',
    command: '/pan-decompose',
  })
  assert.deepEqual(record(1500, 'delivery'), {
    kind: 'workflow',
    workflow: 'delivery',
    source: 'operator',
    reason: null,
  })
  assert.throws(() => record(100, 'missing'), { code: 'UNKNOWN_WORKFLOW' })
})

test('an installed prototype-trace route starts for M with new integration points', () => {
  const root = fixture(['prototype-trace', 'standard'])

  assert.deepEqual(
    recordIntakeClassification({
      root,
      request: REQUEST,
      estimate: estimate(400, ['cli-engine', 'library'], true),
      rationale: 'New adapter boundary.',
    }).current.start,
    {
      kind: 'workflow',
      workflow: 'prototype-trace',
      source: 'route',
      reason: null,
    },
  )
})

test('an installed one-shot route starts, then escalates to standard', () => {
  const root = fixture(['one-shot', 'standard'])
  const base = { root, request: REQUEST, rationale: 'One CLI command.' }

  assert.deepEqual(
    recordIntakeClassification({ ...base, estimate: estimate(25) }).current
      .start,
    { kind: 'workflow', workflow: 'one-shot', source: 'route', reason: null },
  )

  const record = recordIntakeClassification({
    ...base,
    estimate: estimate(400),
    reason: 'Implement exceeded the S SLOC hard max.',
  })

  assert.equal(record.history[0]?.start.kind, 'workflow')
  assert.equal(
    record.history[0]?.start.kind === 'workflow'
      ? record.history[0].start.workflow
      : null,
    'one-shot',
  )
  assert.deepEqual(record.current.start, {
    kind: 'workflow',
    workflow: 'standard',
    source: 'route',
    reason: null,
  })
  assert.equal(
    record.current.reclassification_reason,
    'Implement exceeded the S SLOC hard max.',
  )
  assert.deepEqual(
    record.history.map((entry) => entry.size_class),
    ['XS', 'M'],
  )
})

test('sizing handbook states the thresholds the classifier applies', () => {
  const handbook = readFileSync(
    path.join(process.cwd(), 'governance', 'handbooks', 'eng', 'sizing.md'),
    'utf8',
  )
  const rows = handbook
    .split('\n')
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .filter(
      (cells) => /^(XS|S|M|L)$/u.test(cells[1] ?? '') && cells.length === 7,
    )
    .map(([, sizeClass, sloc, tssrf, modules, hardMax]) => ({
      sizeClass,
      slocTarget: Number(sloc),
      tssrfTarget: Number(tssrf),
      moduleTarget: Number(modules),
      slocHardMax: Number(hardMax),
    }))

  assert.deepEqual(rows, SIZE_RUBRIC)
})

test('classified routes start without a planning fallback', () => {
  const grammar = readFileSync(
    path.join(process.cwd(), 'src', 'lib', 'pan-command-grammar.ts'),
    'utf8',
  )
  assert.match(
    grammar,
    /--workflow one-shot\|standard\|prototype-trace\|planning/,
  )
  assert.match(grammar, /Size-routed work starts from pan intake classify/)

  const route = JSON.parse(
    readFileSync(
      path.join(process.cwd(), 'governance', 'policies', 'ROUTE-001.json'),
      'utf8',
    ),
  ) as { instructions: string[] }
  const missing = route.instructions.find((line) =>
    line.includes('not installed'),
  )
  assert.match(missing ?? '', /UNKNOWN_WORKFLOW/)
  assert.equal(missing?.includes('falls back'), false)

  const start = readFileSync(
    path.join(process.cwd(), 'library', 'cursor', 'commands', 'pan-start.md'),
    'utf8',
  )
  assert.match(start, /including its `--workflow`/)
  assert.equal(start.includes('Do not pass `--workflow`'), false)

  const orchestrator = readFileSync(
    path.join(process.cwd(), 'library', 'personas', 'orchestrator.md'),
    'utf8',
  )
  assert.match(orchestrator, /A missing route workflow is refused/)
  assert.equal(orchestrator.includes('falls back to `planning`'), false)
})

test('named pipeline configs map test-author beside coder', () => {
  const config = JSON.parse(
    readFileSync(path.join(process.cwd(), 'config.json'), 'utf8'),
  ) as {
    active_config: string
    configs: Record<string, Record<string, string>>
  }
  const starter = JSON.parse(
    readFileSync(
      path.join(process.cwd(), 'library/templates/config-overrides.json'),
      'utf8',
    ),
  ) as { defaults: Record<string, string> }
  const modelMapping =
    /^(?:cursor:inherit|(?:anthropic|oai|open|cursor|google):advanced)$/u
  assert.equal(config.active_config, 'default')
  assert.match(starter.defaults.coder ?? '', modelMapping)
  assert.match(starter.defaults['join-coder'] ?? '', modelMapping)
  assert.match(starter.defaults['test-author'] ?? '', modelMapping)

  for (const [name, entries] of Object.entries(config.configs)) {
    const coder = entries.coder || starter.defaults.coder
    const joinCoder = entries['join-coder'] || starter.defaults['join-coder']
    const testAuthor = entries['test-author'] || starter.defaults['test-author']
    assert.match(coder ?? '', modelMapping, `${name}.coder`)
    assert.match(joinCoder ?? '', modelMapping, `${name}.join-coder`)
    assert.match(testAuthor ?? '', modelMapping, `${name}.test-author`)
  }
})

test('a trace route refuses a missing continuation workflow before recording intake', () => {
  const root = fixture(['prototype-trace'])

  for (const sloc of [400, 1500]) {
    assert.throws(
      () =>
        recordIntakeClassification({
          root,
          request: REQUEST,
          estimate: estimate(sloc, ['cli-engine', 'library'], true),
          rationale: 'New interface.',
        }),
      { code: 'UNKNOWN_WORKFLOW' },
    )
    assert.equal(readIntakeRecord(root, REQUEST), null)
  }
})

test('decomposition starts with the original classified request, not augmented.md', () => {
  const root = fixture(['planning'])
  const augmented = 'runtime/intake/1_request/augmented.md'
  mkdirSync(path.dirname(path.join(root, augmented)), { recursive: true })
  writeFileSync(path.join(root, augmented), 'Augmented requirements.')
  const record = recordIntakeClassification({
    root,
    request: REQUEST,
    augmented,
    estimate: estimate(1500),
    rationale: 'Wide change.',
  })
  assert.equal(
    intakeNextCommand(record, './bin/pan'),
    `/pan-decompose ${REQUEST}`,
  )
  assert.equal(readIntakeRecord(root, augmented), null)
})

test('temporal inbox migration moves the classification, retains augmented input and history, and preserves reclassification', () => {
  const root = fixture(['one-shot'])
  const augmented = 'runtime/intake/1_request/augmented.md'
  mkdirSync(path.dirname(path.join(root, augmented)), { recursive: true })
  writeFileSync(path.join(root, augmented), 'Pinned augmented bytes.\n')
  const options = {
    root,
    request: REQUEST,
    estimate: estimate(60),
    rationale: 'Classify.',
    augmented,
  }
  const before = recordIntakeClassification(options)
  // Lifecycle directory changed after classification.
  const active = 'runtime/inbox/active/1_request.md'
  mkdirSync(path.dirname(path.join(root, active)), { recursive: true })
  renameSync(path.join(root, REQUEST), path.join(root, active))
  const summary = standardizeRuntimeFileNames(root)
  const next = summary.renames[active]
  assert.ok(next)
  assert.equal(existsSync(intakeRecordPath(root, REQUEST)), false)
  assert.deepEqual(readIntakeRecord(root, next), { ...before, request: next })
  assert.equal(
    readFileSync(path.join(root, augmented), 'utf8'),
    'Pinned augmented bytes.\n',
  )
  assert.throws(
    () => recordIntakeClassification({ ...options, request: next }),
    { code: 'RECLASSIFY_REASON_REQUIRED' },
  )
  const after = recordIntakeClassification({
    ...options,
    request: next,
    reason: 'New information.',
  })
  assert.equal(after.history.length, 2)
  assert.equal(standardizeRuntimeFileNames(root).renamed_files, 0)
})

test('legacy renamed intake is resolved only by a matching name and digest without copying the record', () => {
  const root = fixture(['one-shot'])
  const options = {
    root,
    request: REQUEST,
    estimate: estimate(60),
    rationale: 'Classify.',
  }
  const before = recordIntakeClassification(options)

  const old = intakeRecordPath(root, REQUEST)
  const original = readFileSync(old)
  const next = 'runtime/inbox/queue/63218_Nov-30-0115_1-request.md'
  renameSync(path.join(root, REQUEST), path.join(root, next))
  assert.deepEqual(locateIntakeRecord(root, next), {
    path: old,
    record: before,
  })
  assert.deepEqual(readIntakeRecord(root, next), { ...before, request: next })
  assert.equal(existsSync(intakeRecordPath(root, next)), false)
  assert.deepEqual(readFileSync(old), original)
  assert.throws(
    () => recordIntakeClassification({ ...options, request: next }),
    { code: 'RECLASSIFY_REASON_REQUIRED' },
  )
  writeFileSync(path.join(root, next), 'Different request.')
  assert.equal(locateIntakeRecord(root, next), null)
  writeFileSync(path.join(root, next), '# Request\n')
  writeFileSync(path.join(root, REQUEST), '# Request\n')
  assert.equal(
    locateIntakeRecord(root, next),
    null,
    'live legacy request cannot be mistaken for a renamed one',
  )
})

test('temporal migration refuses a conflicting classification before moving its request', () => {
  const root = fixture(['one-shot'])
  // Embedded date gives a deterministic target name.
  const request = 'runtime/inbox/queue/2026-08-14-archive-utils.md'
  renameSync(path.join(root, REQUEST), path.join(root, request))
  const before = recordIntakeClassification({
    root,
    request,
    estimate: estimate(60),
    rationale: 'Classify.',
  })
  const next = 'runtime/inbox/queue/63326_Aug-14-0720_archive-utils.md'
  const target = intakeRecordPath(root, next)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(
    target,
    JSON.stringify({ ...before, request: next, request_sha256: 'unrelated' }),
  )
  assert.throws(() => standardizeRuntimeFileNames(root), {
    code: 'MIGRATION_COLLISION',
  })
  assert.ok(existsSync(path.join(root, request)))
  assert.equal(existsSync(path.join(root, next)), false)
  assert.deepEqual(readIntakeRecord(root, request), before)
  assert.equal(readIntakeRecord(root, next)?.request_sha256, 'unrelated')
})
