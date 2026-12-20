import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { testScratchRoot } from '../../src/lib/test-scratch.js'

import {
  createBuildScriptFixture,
  FAKE_TSC_OUT_DIR,
  discardedRuns,
  ownerToken,
  removalMarkers,
  runTests,
  scratchRuns,
  waitForAbsence,
  waitForPath,
  waitForProcess,
} from './cli-build-helpers.js'

// Two files share the unit lane so the negative case can withhold one file
// while every lane is still represented. A matcher that only checked the lane
// names would record that subset, and a one-file-per-lane fixture could not
// tell the two implementations apart.
test('run-tests records only the complete configured fast lane', () => {
  const fixture = createBuildScriptFixture()
  const durationRecord = path.join(
    fixture.root,
    'runtime',
    'tmp',
    'tests.noindex',
    'file-durations.json',
  )
  const observed = path.join(fixture.root, 'fast-wall-call')

  const testFiles = [
    'dist/tests/unit/unit.test.js',
    'dist/tests/unit/second-unit.test.js',
    'dist/tests/regression/regression.test.js',
  ]
  const integrationFile = 'dist/tests/integration/integration.test.js'
  const allLanesOneFileShort = testFiles.filter(
    (file) => file !== 'dist/tests/unit/second-unit.test.js',
  )

  try {
    for (const file of [...testFiles, integrationFile]) {
      mkdirSync(path.dirname(path.join(fixture.root, file)), {
        recursive: true,
      })
      writeFileSync(path.join(fixture.root, file), '')
    }

    writeFileSync(
      path.join(fixture.root, 'dist', 'src', 'cli.js'),
      `require('node:fs').appendFileSync(${JSON.stringify(observed)}, process.argv.slice(2).join(' ') + '\\n')\n`,
    )
    mkdirSync(path.dirname(durationRecord), { recursive: true })
    writeFileSync(
      durationRecord,
      JSON.stringify({
        schema_version: 1,
        recorded_at: '2026-09-15T00:00:00.000Z',
        lane: 'regression+unit',
        wall_clock_ms: 100,
        test_count: 3,
        files: testFiles.map((file) => ({ file, duration_ms: 1 })),
      }),
    )

    const env = { ...fixture.env, npm_lifecycle_event: 'test' }
    const partial = spawnSync(
      '/bin/bash',
      [
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        '/usr/bin/true',
        ...allLanesOneFileShort,
      ],
      { cwd: fixture.root, encoding: 'utf8', env },
    )

    assert.equal(partial.status, 0, partial.stderr)
    assert.equal(existsSync(observed), false)

    // Integration runs before release only, so a run that carries it is not
    // the governed fast lane even when every fast file is present.
    const withIntegration = spawnSync(
      '/bin/bash',
      [
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        '/usr/bin/true',
        ...testFiles,
        integrationFile,
      ],
      { cwd: fixture.root, encoding: 'utf8', env },
    )

    assert.equal(withIntegration.status, 0, withIntegration.stderr)
    assert.equal(existsSync(observed), false)

    const complete = spawnSync(
      '/bin/bash',
      [
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        '/usr/bin/true',
        'dist/tests/unit/*.test.js',
        'dist/tests/regression/*.test.js',
      ],
      { cwd: fixture.root, encoding: 'utf8', env },
    )

    assert.equal(complete.status, 0, complete.stderr)
    const recordCommand = readFileSync(observed, 'utf8')

    assert.match(recordCommand, /^tests record-fast-wall .*--worker-count /u)
    assert.match(recordCommand, /--load-average [0-9.]+/u)
    assert.match(recordCommand, /--cpu-count [1-9][0-9]*/u)
    assert.match(recordCommand, /--caller-class standalone/u)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A stand-in `node` addressed by path, so the wrapper's own `node -e` calls
// still reach the real interpreter on PATH. It records its arguments and the
// scheduling priority it was started at.
function writeRecordingNode(root: string, observed: string): string {
  const fake = path.join(root, 'fake', 'node')

  mkdirSync(path.dirname(fake), { recursive: true })
  writeFileSync(
    fake,
    [
      '#!/bin/bash',
      `printf '%s\\n' "$@" > "${observed}.args"`,
      `ps -o nice= -p $$ | tr -d ' ' > "${observed}.nice"`,
      '',
    ].join('\n'),
  )
  chmodSync(fake, 0o755)

  return fake
}

test('run-built discovers compiled lane files only after building', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')
  const fake = writeRecordingNode(fixture.root, observed)
  const compiler = path.join(fixture.root, 'tools', 'tsc')

  const unit = 'dist/tests/unit/new file.test.js'
  const regression = 'dist/tests/regression/new.test.js'

  try {
    // Simulate a cold checkout and a build that creates a fresh test set.
    rmSync(path.join(fixture.root, 'dist'), { recursive: true, force: true })
    writeFileSync(path.join(fixture.root, 'tsconfig.json'), '{}')
    writeFileSync(
      compiler,
      [
        '#!/bin/bash',
        'set -euo pipefail',
        FAKE_TSC_OUT_DIR,
        'mkdir -p "$out/tests/unit" "$out/tests/regression"',
        'touch "$out/tests/unit/new file.test.js" "$out/tests/regression/new.test.js"',
        '',
      ].join('\n'),
    )
    const result = spawnSync(
      fixture.runBuilt,
      [
        '--',
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        fake,
        '--test',
        'dist/tests/unit/*.test.js',
        'dist/tests/regression/*.test.js',
      ],
      {
        cwd: fixture.root,
        env: fixture.env,
        encoding: 'utf8',
        timeout: 30_000,
      },
    )
    assert.equal(result.status, 0, result.stderr)
    const arguments_ = readFileSync(`${observed}.args`, 'utf8')
      .trim()
      .split('\n')
    assert.deepEqual(
      arguments_.filter((argument) => argument.endsWith('.test.js')),
      [unit, regression],
    )

    const missing = runTests(fixture, [
      fake,
      '--test',
      'dist/tests/integration/*.test.js',
    ])
    assert.equal(missing.status, 1, missing.stderr)
    assert.match(missing.stderr, /no compiled test files match/u)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('run-tests bounds a node test run to half the cores unless told otherwise', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')
  const fake = writeRecordingNode(fixture.root, observed)
  const concurrency = (env: NodeJS.ProcessEnv, extra: string[] = []) => {
    const result = spawnSync(
      '/bin/bash',
      [
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        fake,
        '--test',
        ...extra,
        'a.test.js',
      ],
      { cwd: fixture.root, encoding: 'utf8', env },
    )

    assert.equal(result.status, 0, result.stderr)

    return readFileSync(`${observed}.args`, 'utf8')
      .trim()
      .split('\n')
      .filter((argument) => argument.startsWith('--test-concurrency'))
  }

  try {
    const { PAN_TEST_WORKERS: _workers, ...unset } = fixture.env

    assert.deepEqual(concurrency(unset), [
      `--test-concurrency=${Math.max(2, Math.ceil(availableParallelism() / 2))}`,
    ])
    assert.deepEqual(concurrency({ ...unset, PAN_TEST_WORKERS: '3' }), [
      '--test-concurrency=3',
    ])
    // An explicit argument wins, and the wrapper adds no second one.
    assert.deepEqual(
      concurrency({ ...unset, PAN_TEST_WORKERS: '3' }, [
        '--test-concurrency=5',
      ]),
      ['--test-concurrency=5'],
    )
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A suite already runs under the wrapper, so the caller here is lowered too.
// The nice value still rises by one more increment, which a QoS clamp that
// is already in force cannot show.
test('run-tests runs the suite below the caller priority unless told otherwise', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')
  const fake = writeRecordingNode(fixture.root, observed)
  const niceness = (env: NodeJS.ProcessEnv): number => {
    const result = spawnSync(
      '/bin/bash',
      [path.join(fixture.root, 'bin', 'run-tests'), '--', fake, 'a.test.js'],
      { cwd: fixture.root, encoding: 'utf8', env },
    )

    assert.equal(result.status, 0, result.stderr)

    return Number.parseInt(readFileSync(`${observed}.nice`, 'utf8'), 10)
  }

  try {
    const lowered = niceness(fixture.env)
    const normal = niceness({ ...fixture.env, PAN_TEST_PRIORITY: 'normal' })

    assert.ok(
      lowered > normal,
      `suite nice ${lowered} is not above caller nice ${normal}`,
    )
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// Bash 3.2 treats an empty array as unset under `set -u`, so the matcher keeps
// a sentinel element and compares counts. Without the explicit `expected_count
// -gt 0` guard a tree with no compiled lane files matches an empty argument
// list and records a run that never happened.
test('run-tests records nothing when the compiled fast lane is empty', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'fast-wall-call')

  try {
    writeFileSync(
      path.join(fixture.root, 'dist', 'src', 'cli.js'),
      `require('node:fs').appendFileSync(${JSON.stringify(observed)}, process.argv.slice(2).join(' ') + '\\n')\n`,
    )

    const result = spawnSync(
      '/bin/bash',
      [path.join(fixture.root, 'bin', 'run-tests'), '--', '/usr/bin/true'],
      {
        cwd: fixture.root,
        encoding: 'utf8',
        env: { ...fixture.env, npm_lifecycle_event: 'test' },
      },
    )

    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(observed), false)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('run-tests reports stale marker cleanup failure and preserves the suite exit status', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')
  const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')

  try {
    mkdirSync(scratch, { recursive: true })
    writeFileSync(path.join(scratch, '.removing-stale'), '0\nstale\n')
    const remover = path.join(fixture.root, 'tools', 'rm')
    writeFileSync(
      remover,
      '#!/bin/bash\nfor arg in "$@"; do case "$arg" in */.removing-stale) exit 13;; esac; done\nexec /bin/rm "$@"\n',
    )
    chmodSync(remover, 0o755)

    const result = runTests(fixture, [
      '/bin/bash',
      '-c',
      `printf ran > "${observed}"; exit 7`,
    ])

    assert.equal(result.status, 7, result.stderr)
    assert.equal(readFileSync(observed, 'utf8'), 'ran')
    assert.match(result.stderr, /cannot remove stale scratch marker/u)
    assert.deepEqual(scratchRuns(fixture.root), [])
    assert.equal(existsSync(path.join(scratch, '.removing-stale')), true)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('run-tests ordering cleanup failure preserves execution with an available or missing helper', () => {
  for (const helperAvailable of [true, false]) {
    const fixture = createBuildScriptFixture()
    const observed = path.join(fixture.root, 'observed')
    const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')

    try {
      mkdirSync(scratch, { recursive: true })
      writeFileSync(
        path.join(scratch, 'file-durations.json'),
        JSON.stringify({
          schema_version: 1,
          recorded_at: '2026-10-18T00:00:00.000Z',
          files: [],
        }),
      )

      if (!helperAvailable) {
        rmSync(
          path.join(fixture.root, 'dist', 'src', 'lib', 'test-file-order.js'),
        )
      }
      const remover = path.join(fixture.root, 'tools', 'rm')
      writeFileSync(
        remover,
        '#!/bin/bash\nfor arg in "$@"; do case "$arg" in */.ordered-*) exit 13;; esac; done\nexec /bin/rm "$@"\n',
      )
      chmodSync(remover, 0o755)
      const result = runTests(fixture, [
        '/bin/bash',
        '-c',
        `printf ran > "${observed}"; exit 7`,
      ])
      assert.equal(result.status, 7, result.stderr)
      assert.equal(readFileSync(observed, 'utf8'), 'ran')
      assert.match(result.stderr, /cannot remove ordering scratch/u)
      assert.equal(
        result.stderr.includes('could not order test files'),
        !helperAvailable,
      )
      assert.deepEqual(scratchRuns(fixture.root), [])
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  }
})

test('run-tests explicitly refuses unavailable isolated scratch without executing the suite', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')

  try {
    const allocator = path.join(fixture.root, 'tools', 'mktemp')
    writeFileSync(allocator, '#!/bin/sh\nexit 13\n')
    chmodSync(allocator, 0o755)
    const result = runTests(fixture, ['/bin/bash', '-c', `touch "${observed}"`])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /cannot allocate isolated test scratch/u)
    assert.equal(existsSync(observed), false)
    assert.deepEqual(scratchRuns(fixture.root), [])
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// Git discovery and package type must also stop at the isolated suite root.
test('run-tests scopes the suite to a scratch directory it discards afterwards', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')

  try {
    const result = runTests(fixture, [
      '/bin/bash',
      '-c',
      `printf '%s\\n%s\\n' "$PANCREATOR_TEST_TMP" "$GIT_CEILING_DIRECTORIES" > "${observed}"; test -d "$PANCREATOR_TEST_TMP"; exit 7`,
    ])

    assert.equal(result.status, 7, result.stderr)

    const [scratch, ceiling] = readFileSync(observed, 'utf8').split('\n')

    assert.ok(scratch)
    assert.equal(
      path.dirname(scratch),
      path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex'),
    )
    assert.match(path.basename(scratch), /^run-/u)
    assert.equal(ceiling?.split(':')[0], scratch)
    assert.equal(existsSync(scratch), false)
    assert.deepEqual(scratchRuns(fixture.root), [])
    // A fixture's .js files must not inherit this checkout's module type.
    assert.equal(
      readFileSync(path.join(path.dirname(scratch), 'package.json'), 'utf8'),
      '{}\n',
    )
    assert.equal(
      existsSync(path.join(path.dirname(scratch), '.metadata_never_index')),
      true,
    )
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// config.json test_scratch.root moves the scratch out of the checkout. The
// wrapper and tests/temp.ts must agree on the resolved directory, and a
// malformed declaration must stop the suite instead of scattering fixtures.
test('run-tests places the run directory under the configured scratch root', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')
  const base = path.join(fixture.root, 'elsewhere')
  const configPath = path.join(fixture.root, 'config.json')

  try {
    writeFileSync(
      configPath,
      JSON.stringify({ schema_version: 1, test_scratch: { root: base } }),
    )

    const result = runTests(fixture, [
      '/bin/bash',
      '-c',
      `printf '%s' "$PANCREATOR_TEST_TMP" > "${observed}"`,
    ])

    assert.equal(result.status, 0, result.stderr)

    const scratch = readFileSync(observed, 'utf8')

    assert.equal(path.dirname(scratch), testScratchRoot(fixture.root))
    assert.equal(path.dirname(path.dirname(scratch)), base)
    assert.match(path.basename(scratch), /^run-/u)
    assert.equal(
      existsSync(path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')),
      false,
    )

    writeFileSync(
      configPath,
      JSON.stringify({ schema_version: 1, test_scratch: { root: '' } }),
    )

    const refused = runTests(fixture, ['/bin/bash', '-c', 'exit 0'])

    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /cannot resolve the test scratch directory/u)
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A release lane runs the suite through `PANCREATOR_EXEC_ROOT=<worktree>
// ./bin/pan tests impacted`, and bin/pan pins PANCREATOR_ROOT on the
// installation for that dispatch. A fixture child CLI that inherited the pin
// would resolve the installation's worktree index instead of its fixture.
test('run-tests does not hand the installation root pin to the suite', () => {
  const fixture = createBuildScriptFixture()
  const observed = path.join(fixture.root, 'observed')

  try {
    const result = spawnSync(
      '/bin/bash',
      [
        path.join(fixture.root, 'bin', 'run-tests'),
        '--',
        '/bin/bash',
        '-c',
        `printf '%s' "\${PANCREATOR_ROOT:-unset}" > "${observed}"`,
      ],
      {
        cwd: fixture.root,
        encoding: 'utf8',
        env: { ...fixture.env, PANCREATOR_ROOT: '/srv/installation' },
      },
    )

    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(observed, 'utf8'), 'unset')
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('run-tests orders recorded files slowest first and preserves a fresh order', () => {
  const fixture = createBuildScriptFixture()
  const testDirectory = path.join(fixture.root, 'dist', 'tests', 'unit')
  const observed = path.join(fixture.root, 'observed')

  const fast = path.join(testDirectory, 'fast.test.js')
  const slow = path.join(testDirectory, 'slow.test.js')
  const command = [
    '/bin/bash',
    '-c',
    `printf '%s\\n' "$@" > "${observed}"`,
    'runner',
    fast,
    slow,
  ]

  try {
    mkdirSync(testDirectory, { recursive: true })
    writeFileSync(fast, '')
    writeFileSync(slow, '')

    const fresh = runTests(fixture, command)

    assert.equal(fresh.status, 0, fresh.stderr)
    assert.deepEqual(readFileSync(observed, 'utf8').trim().split('\n'), [
      fast,
      slow,
    ])

    const durations = path.join(
      fixture.root,
      'runtime',
      'tmp',
      'tests.noindex',
      'file-durations.json',
    )

    writeFileSync(
      durations,
      JSON.stringify({
        schema_version: 1,
        recorded_at: '2026-09-15T00:00:00.000Z',
        lane: 'unit',
        wall_clock_ms: 110,
        test_count: 2,
        files: [
          { file: 'dist/tests/unit/fast.test.js', duration_ms: 10 },
          { file: 'dist/tests/unit/slow.test.js', duration_ms: 100 },
        ],
      }),
    )

    const recorded = runTests(fixture, command)

    assert.equal(recorded.status, 0, recorded.stderr)
    assert.deepEqual(readFileSync(observed, 'utf8').trim().split('\n'), [
      slow,
      fast,
    ])

    // dist/ and runtime/ have independent lifetimes, so a record can outlive
    // the helper that reads it. Ordering decides how the suite is dispatched,
    // never whether it runs.
    rmSync(path.join(fixture.root, 'dist', 'src', 'lib', 'test-file-order.js'))

    const unordered = runTests(fixture, command)

    assert.equal(unordered.status, 0, unordered.stderr)
    assert.match(unordered.stderr, /running them in the order received/u)
    assert.deepEqual(readFileSync(observed, 'utf8').trim().split('\n'), [
      fast,
      slow,
    ])
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A run killed outright skips its own cleanup, so the next run sweeps what it
// left. The sweep uses the same pid-plus-start-time identity as the build
// lock: a directory naming a recycled pid is garbage, a live run's is not.
test('run-tests sweeps scratch left by a dead run and keeps a live one', () => {
  const fixture = createBuildScriptFixture()
  const squatter = spawn('/bin/sleep', ['30'])
  const holder = spawn('/bin/sleep', ['30'])
  const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')

  try {
    assert.ok(squatter.pid)
    assert.ok(holder.pid)

    mkdirSync(path.join(scratch, 'run-dead'), { recursive: true })
    writeFileSync(
      path.join(scratch, 'run-dead', '.owner'),
      `${squatter.pid}\nMonJan109:00:002001\n`,
    )
    writeFileSync(path.join(scratch, 'run-dead', 'fixture'), '')

    mkdirSync(path.join(scratch, 'run-live'), { recursive: true })
    writeFileSync(
      path.join(scratch, 'run-live', '.owner'),
      `${holder.pid}\n${ownerToken(holder.pid)}\n`,
    )

    const result = runTests(fixture, ['/usr/bin/true'])

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(scratchRuns(fixture.root), ['run-live'])
  } finally {
    squatter.kill()
    holder.kill()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// Removing the scratch tree in the foreground charged the suite 115 seconds
// after its last assertion. The wrapper now renames the tree and hands it to
// a detached remover, so the command's exit no longer waits on the unlinks.
test('run-tests exits while the removal of its scratch is still running', async () => {
  const fixture = createBuildScriptFixture()
  const slowRemove = path.join(fixture.root, 'tools', 'rm')

  try {
    // A remover that takes its time makes the handoff observable: a wrapper
    // that still deleted in the foreground could not return before it ended.
    writeFileSync(
      slowRemove,
      ['#!/usr/bin/env bash', '/bin/sleep 3', 'exec /bin/rm "$@"', ''].join(
        '\n',
      ),
    )
    chmodSync(slowRemove, 0o755)

    const result = runTests(fixture, ['/usr/bin/true'])

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(scratchRuns(fixture.root), [])

    const discarded = discardedRuns(fixture.root)
    const markers = removalMarkers(fixture.root)

    assert.equal(discarded.length, 1)
    assert.deepEqual(markers, [
      `.removing-${discarded[0]?.replace('discarded-', '')}`,
    ])

    const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')
    const [remover] = readFileSync(
      path.join(scratch, markers[0] as string),
      'utf8',
    ).split('\n')

    assert.match(remover ?? '', /^[0-9]+$/u)
    // The named remover is the process still holding the tree open, which is
    // what lets the next run's sweep tell "working" from "died".
    assert.doesNotThrow(() => process.kill(Number(remover), 0))

    await waitForAbsence(path.join(scratch, discarded[0] as string))
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A sleeping remover would let this pass by finishing before the group kill
// lands, which proves nothing. The stub instead reports its own session and
// then blocks until this test releases it, so the group kill is answered by
// a remover that is provably still alive in a session of its own.
test('run-tests removal survives the process group that launched it', async () => {
  const fixture = createBuildScriptFixture()
  const blockingRemove = path.join(fixture.root, 'tools', 'rm')
  const started = path.join(fixture.root, 'remover-session')
  const release = path.join(fixture.root, 'release-remover')

  try {
    writeFileSync(
      blockingRemove,
      [
        '#!/usr/bin/env bash',
        'session="$(ps -o sess= -p $$ | tr -d " ")"',
        // The reader below waits on the record's existence, so the record has
        // to appear whole. A redirection creates the file before it writes,
        // and a read once landed in that window under the full profile.
        `printf '%s %s\\n' "$$" "$session" > "${started}.tmp"`,
        `/bin/mv "${started}.tmp" "${started}"`,
        // The count is a hang guard, not the proof: a test that fails before
        // it releases the stub must not leave it blocked forever.
        'waited=0',
        `while [[ ! -e "${release}" && "$waited" -lt 600 ]]; do`,
        '  /bin/sleep 0.05',
        '  waited=$((waited + 1))',
        'done',
        'exec /bin/rm "$@"',
        '',
      ].join('\n'),
    )
    chmodSync(blockingRemove, 0o755)

    const child = spawn(
      '/bin/bash',
      [path.join(fixture.root, 'bin', 'run-tests'), '--', '/usr/bin/true'],
      {
        cwd: fixture.root,
        env: fixture.env,
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    // `detached` made the runner a session leader, so its session is its pid.
    const runner = child.pid as number
    const result = await waitForProcess(child)

    assert.equal(result.status, 0, result.stderr)

    const discarded = discardedRuns(fixture.root)

    assert.equal(discarded.length, 1)

    await waitForPath(started)

    const [removerPid, removerSession] = readFileSync(started, 'utf8')
      .trim()
      .split(' ')

    // A new session is what outlives the launching one; sharing the runner's
    // would make the kill below reach the remover too.
    assert.match(removerSession ?? '', /^[0-9]+$/u)
    assert.notEqual(removerSession, String(runner))

    try {
      process.kill(-runner, 'SIGTERM')
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
    }

    // Still blocked on the release below, so its survival is observed rather
    // than inferred from a removal that may already have finished.
    assert.doesNotThrow(() => process.kill(Number(removerPid), 0))

    writeFileSync(release, '')

    await waitForAbsence(
      path.join(
        fixture.root,
        'runtime',
        'tmp',
        'tests.noindex',
        discarded[0] as string,
      ),
    )
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('run-tests ignores a failed dead-run removal', () => {
  const fixture = createBuildScriptFixture()
  const failingRemove = path.join(fixture.root, 'tools', 'rm')
  const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')

  try {
    writeFileSync(failingRemove, '#!/bin/sh\nexit 1\n')
    chmodSync(failingRemove, 0o755)
    mkdirSync(path.join(scratch, 'run-dead'), { recursive: true })
    writeFileSync(
      path.join(scratch, 'run-dead', '.owner'),
      '999999\nunidentified-999999\n',
    )
    writeFileSync(path.join(scratch, 'run-dead', 'fixture'), '')

    const result = runTests(fixture, ['/usr/bin/true'])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(scratchRuns(fixture.root).includes('run-dead'), false)
    assert.equal(
      existsSync(path.join(scratch, 'discarded-dead', 'fixture')),
      true,
    )
  } finally {
    rmSync(fixture.root, { recursive: true, force: true })
  }
})

// A remover can fail independently of its runner, so a discarded tree needs
// the same retry sweep as a run directory left by a killed wrapper.
test('run-tests sweeps a discarded tree whose remover is gone', () => {
  const fixture = createBuildScriptFixture()
  const squatter = spawn('/bin/sleep', ['30'])
  const holder = spawn('/bin/sleep', ['30'])
  const scratch = path.join(fixture.root, 'runtime', 'tmp', 'tests.noindex')

  try {
    assert.ok(squatter.pid)
    assert.ok(holder.pid)

    mkdirSync(path.join(scratch, 'discarded-dead'), { recursive: true })
    writeFileSync(path.join(scratch, 'discarded-dead', 'fixture'), '')
    writeFileSync(
      path.join(scratch, '.removing-dead'),
      `${squatter.pid}\nMonJan109:00:002001\n`,
    )

    mkdirSync(path.join(scratch, 'discarded-live'), { recursive: true })
    writeFileSync(
      path.join(scratch, '.removing-live'),
      `${holder.pid}\n${ownerToken(holder.pid)}\n`,
    )

    // A removal that finished before anyone swept leaves only its marker.
    writeFileSync(
      path.join(scratch, '.removing-finished'),
      `${holder.pid}\n${ownerToken(holder.pid)}\n`,
    )

    const result = runTests(fixture, ['/usr/bin/true'])

    assert.equal(result.status, 0, result.stderr)

    const discarded = discardedRuns(fixture.root).filter(
      (entry) => entry === 'discarded-dead' || entry === 'discarded-live',
    )

    assert.deepEqual(discarded, ['discarded-live'])
    assert.equal(existsSync(path.join(scratch, '.removing-dead')), false)
    assert.equal(existsSync(path.join(scratch, '.removing-finished')), false)
    assert.equal(existsSync(path.join(scratch, '.removing-live')), true)
  } finally {
    squatter.kill()
    holder.kill()
    rmSync(fixture.root, { recursive: true, force: true })
  }
})
