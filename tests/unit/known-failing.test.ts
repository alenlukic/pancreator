import assert from 'node:assert/strict'
import test from 'node:test'

import {
  creditKnownFailures,
  executedTestNames,
  failedRepositoryCheckLanes,
  isolationExecutedTest,
  parseKnownFailingTests,
  parseTestFailureIdentity,
} from '../../src/lib/known-failing.js'
import type {
  RepositoryCheckCommandResult,
  RepositoryCheckResult,
} from '../../src/lib/repository-checks.js'

test('failure headlines expose identities for isolated reruns', () => {
  assert.deepEqual(
    parseTestFailureIdentity(
      'FAILED tests/unit/test_box.py::test_poll - AssertionError: mismatch',
    ),
    {
      file: 'tests/unit/test_box.py',
      case: 'test_poll',
      diagnostic:
        'FAILED tests/unit/test_box.py::test_poll - AssertionError: mismatch',
    },
  )
  assert.deepEqual(
    parseTestFailureIdentity(
      'not ok - parses a box (<workspace>/dist/tests/unit/box.test.js:12)',
    ),
    {
      file: '<workspace>/dist/tests/unit/box.test.js',
      case: 'parses a box',
      diagnostic:
        'not ok - parses a box (<workspace>/dist/tests/unit/box.test.js:12)',
    },
  )
})

test('multiline identities retain evidence and use only the headline', () => {
  for (const [headline, file, name] of [
    [
      'FAIL tests/unit/a.test.ts > real case',
      'tests/unit/a.test.ts',
      'real case',
    ],
    [
      'FAILED tests/test_a.py::real_case - mismatch',
      'tests/test_a.py',
      'real_case',
    ],
    [
      'not ok - real case (tests/unit/a.test.ts:12)',
      'tests/unit/a.test.ts',
      'real case',
    ],
    [
      'not ok <index> - real case (<workspace>/tests/unit/a.test.ts:<line>:<column>)',
      '<workspace>/tests/unit/a.test.ts',
      'real case',
    ],
  ]) {
    const diagnostic = `${headline}\nAssertionError: unrelated identity`
    assert.deepEqual(parseTestFailureIdentity(diagnostic), {
      file,
      case: name,
      diagnostic,
    })
  }
  assert.deepEqual(
    failedRepositoryCheckLanes(
      result(
        failingCommand(
          'custom runner',
          'not ok - unknown case\n    AssertionError: tests/integration/unrelated.test.ts\n',
        ),
      ),
    ),
    ['custom runner'],
  )
})

function failingCommand(
  command: string,
  stdout: string,
): RepositoryCheckCommandResult {
  return {
    kind: 'command',
    command,
    exit_code: 1,
    signal: null,
    stdout,
    stderr: '',
    passed: false,
    timed_out: false,
    duration_ms: 10,
  }
}

function result(
  ...results: RepositoryCheckCommandResult[]
): RepositoryCheckResult {
  return {
    profile: 'fast',
    status: 'failed',
    config_path: 'runtime/repository-checks.json',
    workspace_root: '/workspace',
    timeout_ms: 120_000,
    results,
    total_duration_ms: 10,
    advisories: [],
  }
}

test('a declaration names one case and a reason', () => {
  const declarations = parseKnownFailingTests(
    [
      '# Request',
      '',
      '## Known-failing tests',
      '',
      '- `tests/unit/inbox.test.ts > listInbox ignores nested directories` — upstream fixture drift.',
      '',
      '## Next',
      '',
      '- `tests/unit/other.test.ts > not in the section` — outside the section.',
    ].join('\n'),
  )

  assert.deepEqual(declarations, [
    {
      file: 'tests/unit/inbox.test.ts',
      case: 'listInbox ignores nested directories',
      reason: 'upstream fixture drift.',
    },
  ])
})

// AC-021: a file-wide declaration would credit the very regression the gate
// exists to catch, so it parses to nothing rather than to a loose match.
test('a declaration that names only a file path credits nothing', () => {
  const declarations = parseKnownFailingTests(
    [
      '## Known-failing tests',
      '',
      '- `tests/unit/inbox.test.ts` — the whole file is flaky.',
      '- `tests/unit/inbox.test.ts > names a case but no reason`',
    ].join('\n'),
  )

  assert.deepEqual(declarations, [])
})

test('a declared failure is credited and an undeclared one is not', () => {
  const declarations = parseKnownFailingTests(
    [
      '## Known-failing tests',
      '',
      '- `tests/unit/a.test.ts > declared case` — tracked upstream.',
    ].join('\n'),
  )
  const declaredOnly = creditKnownFailures(
    result(
      failingCommand(
        'npm test',
        [
          'FAIL tests/unit/a.test.ts > declared case',
          'AssertionError: expected 1 to equal 2',
          '    at Object.<anonymous> (/workspace/tests/unit/a.test.ts:12:3)',
        ].join('\n'),
      ),
    ),
    declarations,
  )

  assert.equal(declaredOnly.credited.length, 1)
  // AC-021: the assertion text and stack frame describe the same failure the
  // headline already named, so neither counts as its own diagnostic.
  assert.deepEqual(declaredOnly.undeclared, [])

  const withUndeclared = creditKnownFailures(
    result(
      failingCommand(
        'npm test',
        [
          'FAIL tests/unit/a.test.ts > declared case',
          'FAIL tests/unit/b.test.ts > undeclared case',
        ].join('\n'),
      ),
    ),
    declarations,
  )

  assert.equal(withUndeclared.credited.length, 1)
  assert.equal(withUndeclared.undeclared.length, 1)
  assert.match(withUndeclared.undeclared[0], /undeclared case/u)
})

test('assertion bodies cannot supply known-failure case or file identity', () => {
  const declaration = {
    file: 'tests/unit/example.test.ts',
    case: 'previously known case',
    reason: 'pre-existing failure',
  }

  for (const transcript of [
    'not ok - newly failing case (/workspace/tests/unit/example.test.ts:10)\n' +
      '    AssertionError: expected previously known case to exist\n',
    'not ok - previously known case (/workspace/tests/unit/other.test.ts:10)\n' +
      '    AssertionError: expected tests/unit/example.test.ts to exist\n',
  ]) {
    const credit = creditKnownFailures(
      result(failingCommand('npm test', transcript)),
      [declaration],
    )

    assert.deepEqual(credit.credited, [])
    assert.equal(credit.undeclared.length, 1)
    const undeclared = credit.undeclared[0]
    assert.ok(undeclared)
    assert.match(undeclared, /AssertionError:/u)
  }

  const credit = creditKnownFailures(
    result(
      failingCommand(
        'npm test',
        'not ok - previously known case (/workspace/tests/unit/example.test.ts:10)\n' +
          '    AssertionError: real diagnostic\n',
      ),
    ),
    [declaration],
  )

  assert.equal(credit.credited.length, 1)
  const credited = credit.credited[0]
  assert.ok(credited)
  assert.match(credited, /AssertionError: real diagnostic/u)
  assert.deepEqual(credit.undeclared, [])
})

// AC-021. The gate accepts a profile when nothing is undeclared, so a failing
// command that contributed no diagnostic at all was laundered into a baseline
// pass by one credited case elsewhere in the same profile. A killed build step
// or a tool that exits non-zero in silence is exactly that shape.
test('a failing command that prints nothing is undeclared beside a credited case', () => {
  const declarations = parseKnownFailingTests(
    [
      '## Known-failing tests',
      '',
      '- `tests/unit/a.test.ts > declared case` — tracked upstream.',
    ].join('\n'),
  )
  const credit = creditKnownFailures(
    result(
      failingCommand('npm test', 'FAIL tests/unit/a.test.ts > declared case'),
      failingCommand('npm run build', ''),
    ),
    declarations,
  )

  assert.equal(credit.credited.length, 1)
  assert.equal(credit.undeclared.length, 1)
  assert.match(credit.undeclared[0], /npm run build/u)
})

// AC-021. A runner that never finished reporting named no case a declaration
// could cover, and `GATE_CACHE_ACCEPTANCE_RULE` already refuses to credit a
// timeout. The transcript it managed to print before the kill does not change
// that, so a declared headline inside it earns nothing.
test('a timed-out command is never credited, whatever its transcript holds', () => {
  const timedOut = failingCommand(
    'npm test',
    'FAIL tests/unit/a.test.ts > declared case',
  )

  timedOut.timed_out = true

  const credit = creditKnownFailures(
    result(timedOut),
    parseKnownFailingTests(
      [
        '## Known-failing tests',
        '',
        '- `tests/unit/a.test.ts > declared case` — tracked upstream.',
      ].join('\n'),
    ),
  )

  assert.deepEqual(credit.credited, [])
  assert.equal(credit.undeclared.length, 1)
  assert.match(credit.undeclared[0], /timed out/u)
})

// AC-021. A failed probe means the environment was not ready, which is the one
// condition a gate must never report as a known-failing baseline.
test('a failed probe is never credited, whatever its transcript holds', () => {
  const probe = failingCommand(
    'node --version',
    'FAIL tests/unit/a.test.ts > declared case',
  )

  probe.kind = 'probe'
  probe.exit_code = 127

  const credit = creditKnownFailures(
    result(probe),
    parseKnownFailingTests(
      [
        '## Known-failing tests',
        '',
        '- `tests/unit/a.test.ts > declared case` — tracked upstream.',
      ].join('\n'),
    ),
  )

  assert.deepEqual(credit.credited, [])
  assert.equal(credit.undeclared.length, 1)
  assert.match(credit.undeclared[0], /probe `node --version`/u)
})

// A linter reports no test case, so there is nothing a declaration could have
// named and every diagnostic it prints is judged.
test('a failing command that reports no test case is never credited', () => {
  const credit = creditKnownFailures(
    result(
      failingCommand(
        'npm run lint',
        'src/lib/inbox.ts:12:3 error Unexpected any',
      ),
    ),
    parseKnownFailingTests(
      [
        '## Known-failing tests',
        '',
        '- `src/lib/inbox.ts > anything` — tracked upstream.',
      ].join('\n'),
    ),
  )

  assert.deepEqual(credit.credited, [])
  assert.equal(credit.undeclared.length, 1)
})

/**
 * Verbatim stdout of this repository's own `failures-only` reporter, captured
 * by running two deliberately failing cases through
 * `node --test --test-reporter=./dist/tests/reporters/failures-only.js`. A
 * hand-written TAP shape would have hidden two real properties of it: the
 * headline carries the compiled `dist/**.js` path rather than the `.ts` path
 * an operator declares, and the assertion text and stack frames arrive as
 * their own lines beneath it.
 */
const REPORTER_TRANSCRIPT = `
not ok - legacy parser accepts an empty body (/workspace/dist/tests/unit/legacy.test.js:3)
    AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

    undefined !== 1

        at TestContext.<anonymous> (file:///workspace/dist/tests/unit/legacy.test.js:4:12)
        at Test.runInAsyncScope (node:async_hooks:214:14)
        at Test.run (node:internal/test_runner/test:1047:25)
        at Test.start (node:internal/test_runner/test:944:17)
        at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)

not ok - fresh parser rejects a trailing comma (/workspace/dist/tests/unit/fresh.test.js:6)
    AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value:

      assert.ok(false)

        at TestContext.<anonymous> (file:///workspace/dist/tests/unit/fresh.test.js:7:12)
        at Test.runInAsyncScope (node:async_hooks:214:14)
# tests 2
# pass 0
# fail 2
`

test('the matcher credits the shape this repository’s own reporter prints', () => {
  const declarations = parseKnownFailingTests(
    [
      '## Known-failing tests',
      '',
      '- `tests/unit/legacy.test.ts > legacy parser accepts an empty body` — ' +
        'the legacy parser is scheduled for removal.',
    ].join('\n'),
  )

  assert.equal(declarations.length, 1)

  const credit = creditKnownFailures(
    result(failingCommand('npm test', REPORTER_TRANSCRIPT)),
    declarations,
  )

  // The declaration names the source path; the reporter names the compiled
  // one. Crediting is the whole point of the declaration, so the two spellings
  // must meet.
  assert.equal(credit.credited.length, 1)
  assert.match(credit.credited[0], /legacy parser accepts an empty body/u)

  // The undeclared case is the second headline and nothing else: not the
  // assertion text, not one of the six stack frames.
  assert.equal(credit.undeclared.length, 1)
  assert.match(credit.undeclared[0], /fresh parser rejects a trailing comma/u)
})

test('an isolation transcript names the tests the runner executed', () => {
  assert.deepEqual(
    executedTestNames(
      [
        'TAP version 13',
        '# Subtest: names it',
        'ok 1 - names it',
        '    not ok 2 - a nested case',
        'ok 3 - a filtered case # SKIP',
        'ok 4 - a deferred case # TODO',
        'tests/unit/test_box.py::test_poll PASSED',
        'FAILED tests/unit/test_box.py::test_flush - AssertionError',
        '\u2714 a spec reporter case (2.5ms)',
      ].join('\n'),
    ),
    [
      'names it',
      'names it',
      'a nested case',
      'test_poll',
      'test_flush',
      'a spec reporter case',
    ],
  )
})

test('an isolation pass counts only when the transcript names the test', () => {
  // The whole reclassification rests on this question. A runner reports a
  // filter that selected nothing as a clean exit, and the top-level `ok` line
  // it still prints names the file rather than the case.
  const noMatch = [
    'TAP version 13',
    '1..0',
    '# Subtest: dist/tests/unit/outside.test.js',
    'ok 1 - dist/tests/unit/outside.test.js',
    '# pass 1',
    '# fail 0',
  ].join('\n')

  assert.equal(isolationExecutedTest(noMatch, 'outside case'), false)
  assert.equal(
    isolationExecutedTest('ok 1 - outside case', 'outside case'),
    true,
  )
  // A suite path reported around the case still identifies it.
  assert.equal(
    isolationExecutedTest('\u2714 a suite > outside case', 'outside case'),
    true,
  )
  // A longer name that merely ends with the case is a different test.
  assert.equal(
    isolationExecutedTest('ok 1 - the other outside case', 'outside case'),
    false,
  )
  assert.equal(isolationExecutedTest('ok 1 - outside case', ''), false)
})

test('a failed profile names the test lanes its failures sit in and the commands that name none', () => {
  const lanes = failedRepositoryCheckLanes(
    result(
      failingCommand(
        'npm run   test:coverage',
        [
          'not ok 1 - installs cleanly (/workspace/dist/tests/secondary/embedded-installation.test.js:12)',
          'not ok 2 - lands a release (/workspace/dist/tests/integration/release-landing.test.js:40)',
        ].join('\n'),
      ),
      failingCommand('./bin/install --smoke', 'smoke failed\n'),
      {
        ...failingCommand(
          'npm run validate',
          'not ok - x (tests/unit/a.test.ts:1)',
        ),
        kind: 'probe',
      },
    ),
  )

  assert.deepEqual(lanes, ['./bin/install --smoke', 'integration', 'secondary'])
})

test('a timed-out command names itself as the lane, whatever its transcript holds', () => {
  assert.deepEqual(
    failedRepositoryCheckLanes(
      result({
        ...failingCommand(
          'npm test',
          'not ok 1 - x (/workspace/dist/tests/unit/a.test.js:1)',
        ),
        timed_out: true,
      }),
    ),
    ['npm test'],
  )
})
