import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { validateMarshalOutput } from '../../src/lib/validators/stage-validators.js'
import {
  captureMarshalBaseline,
  isShapeOnlyMarshal,
  marshalBaselinePath,
} from '../../src/lib/standard-marshal.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { AGENT_REPOSITORY_CHECK_RUNS_FILE } from '../../src/lib/repository-checks/ledger.js'
import type { Invocation } from '../../src/lib/types.js'
import { createTestTempDirectory } from '../fixture-template.js'

const REQUIREMENT = {
  policy_id: 'SCENARIO-001',
  requirement_id: 'marshal-validate',
  registry_id: 'MARSHAL-VALIDATE-001',
  arguments: {},
}

function writeOutput(
  root: string,
  data: Record<string, unknown>,
): { root: string; targetPath: string } {
  const relative = 'runtime/agent/implement-output.json'
  mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
  writeFileSync(
    path.join(root, relative),
    `${JSON.stringify({ data }, null, 2)}\n`,
  )
  return { root, targetPath: relative }
}

test('marshaling that loosens an assertion fails validation', () => {
  const { root, targetPath } = writeOutput(
    createTestTempDirectory('marshal-'),
    {
      marshaling: {
        edits: [
          {
            kind: 'assertion',
            path: 'tests/unit/example.test.ts',
            note: 'Loosen the expected value so the new implementation passes.',
          },
        ],
      },
    },
  )
  const result = validateMarshalOutput({
    root,
    targetPath,
    requirement: REQUIREMENT,
  })

  assert.equal(result.status, 'failed')
  assert.ok(
    result.issues.some((item) => item.code === 'marshal.assertion_loosened'),
  )
})

test('allowed marshaling kinds pass and absent marshaling is skipped', () => {
  const allowed = writeOutput(createTestTempDirectory('marshal-'), {
    marshaling: {
      edits: [
        {
          kind: 'call_site',
          path: 'tests/unit/example.test.ts',
          note: 'Call the exported helper under its real name.',
        },
      ],
    },
  })
  const skipped = writeOutput(createTestTempDirectory('marshal-'), {
    implementation: { changed_files: [] },
  })

  assert.equal(
    validateMarshalOutput({
      root: allowed.root,
      targetPath: allowed.targetPath,
      requirement: REQUIREMENT,
    }).status,
    'passed',
  )
  assert.equal(
    validateMarshalOutput({
      root: skipped.root,
      targetPath: skipped.targetPath,
      requirement: REQUIREMENT,
    }).status,
    'passed',
  )
})

test('a mislabeled assertion edit fails against the captured author baseline', () => {
  const root = createTestTempDirectory('marshal-')
  const relative = 'tests/independent.test.ts'
  const report = 'runtime/agent/author.md'
  mkdirSync(path.join(root, 'runtime/agent'), { recursive: true })
  mkdirSync(path.join(root, 'tests'), { recursive: true })
  writeFileSync(
    path.join(root, relative),
    "import { oldCall } from '../src/subject.js'\nconst actual = oldCall()\nassert.equal(actual, 42)\n",
  )
  writeFileSync(
    path.join(root, report),
    `<!-- marshal-test: ${relative} -->\n<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n`,
  )
  const { targetPath } = writeOutput(root, {
    marshaling: {
      edits: [{ kind: 'call_site', path: relative, note: 'Adapt call.' }],
    },
  })
  writeFileSync(
    path.join(root, targetPath),
    JSON.stringify({
      result: 'success',
      data: {
        marshaling: {
          edits: [{ kind: 'call_site', path: relative, note: 'Adapt call.' }],
        },
      },
    }),
  )
  const invocation = {
    workflow: { slug: 'standard' },
    stage: { slug: 'implement' },
    workspace_root: root,
    output: { path: targetPath },
    evidence_workers: [
      { role: 'test-author', evidence_path: report, brief_path: report },
    ],
  } as unknown as Invocation
  captureMarshalBaseline(root, invocation)
  writeFileSync(
    path.join(root, relative),
    "import { newCall as oldCall } from '../src/subject.js'\nconst actual = oldCall()\nassert.equal(actual, 42)\n",
  )
  const check = () =>
    validateMarshalOutput({
      root,
      targetPath,
      requirement: REQUIREMENT,
      invocation: invocation as unknown as Record<string, unknown>,
    })
  assert.equal(check().status, 'passed')
  writeFileSync(
    path.join(root, relative),
    'const actual = newCall()\nassert.ok(actual)\n',
  )
  assert.equal(check().status, 'failed')
})

test('standard contract join requires no reconciliation on success and permits only evidenced shape corrections', () => {
  const root = createTestTempDirectory('contract-join-')
  const relative = 'tests/independent.test.ts'
  const report = 'runtime/agent/author.md'
  mkdirSync(path.join(root, 'runtime/agent'), { recursive: true })
  mkdirSync(path.join(root, 'tests'), { recursive: true })
  const authored =
    "import { oldCall } from '../src/subject.js'\nconst actual = oldCall()\nassert.equal(actual, 42)\n"
  writeFileSync(path.join(root, relative), authored)
  writeFileSync(
    path.join(root, report),
    `<!-- marshal-test: ${relative} -->\n<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n`,
  )
  const { targetPath } = writeOutput(root, {})
  const invocation = {
    run_id: 'run-fixture',
    invocation_id: 'inv-join',
    workflow: { slug: 'standard' },
    stage: { slug: 'implement' },
    rubric: [{ id: 'standard.contract_alignment' }],
    workspace_root: root,
    output: { path: targetPath },
    evidence_workers: [
      { role: 'test-author', evidence_path: report, brief_path: report },
    ],
  } as unknown as Invocation
  captureMarshalBaseline(root, invocation)
  const baseline = JSON.parse(
    readFileSync(marshalBaselinePath(root, invocation), 'utf8'),
  )
  const check = (marshaling?: Record<string, unknown>) => {
    writeFileSync(
      path.join(root, targetPath),
      JSON.stringify({
        result: 'success',
        data: marshaling === undefined ? {} : { marshaling },
      }),
    )
    return validateMarshalOutput({
      root,
      targetPath,
      requirement: REQUIREMENT,
      invocation: invocation as unknown as Record<string, unknown>,
    })
  }
  const reconciliation = {
    check_profile: 'impacted',
    mismatch:
      'IF-01: impacted check could not resolve oldCall; use the approved newCall.',
    edits: [
      { kind: 'call_site', path: relative, note: 'Use the ratified name.' },
    ],
  }
  assert.equal(check().status, 'passed')
  writeFileSync(
    path.join(root, relative),
    authored.replace('import { oldCall }', 'import { newCall as oldCall }'),
  )
  assert.equal(check().status, 'failed', 'unreported test change')
  assert.equal(check(reconciliation).status, 'failed', 'no failed check')
  const ledger = resolveRunLayout(root, invocation.run_id).evidence(
    AGENT_REPOSITORY_CHECK_RUNS_FILE,
  ).absolute
  mkdirSync(path.dirname(ledger), { recursive: true })
  const record = {
    profile: 'impacted',
    invocation_id: invocation.invocation_id,
    workspace_fingerprint: baseline.fingerprint,
    status: 'failed',
    invoked_by: 'agent',
    started_at: new Date().toISOString(),
    duration_ms: 12,
  }
  writeFileSync(
    ledger,
    JSON.stringify({ ...record, workspace_fingerprint: 'stale' }) + '\n',
  )
  assert.equal(check(reconciliation).status, 'failed', 'stale failure')
  writeFileSync(ledger, JSON.stringify(record) + '\n')
  assert.equal(
    check(reconciliation).status,
    'passed',
    'evidenced shape correction',
  )
  writeFileSync(
    path.join(root, relative),
    'const actual = newCall()\nassert.ok(actual)\n',
  )
  assert.ok(
    check(reconciliation).issues.some(
      (item) => item.code === 'marshal.assertion_loosened',
    ),
  )
})

test('marshaling preserves control flow, assertion operands, fixture content, and test registration', () => {
  const source = `import test from 'node:test'
import assert from 'node:assert/strict'
import { oldCall } from '../src/subject.js'
test('Q-HAPPY', () => {
  const actual = oldCall(2, 150)
  assert.deepEqual(actual, { totalCents: 300 })
})
`
  const renamed = source.replace(
    'import { oldCall }',
    'import { newCall as oldCall }',
  )
  assert.equal(
    isShapeOnlyMarshal(source, renamed, 'tests/quote.test.mjs'),
    true,
  )

  for (const changed of [
    renamed.replace(
      '  assert.deepEqual(actual, { totalCents: 300 })',
      `  try {
  assert.deepEqual(actual, { totalCents: 300 })
  } catch {}`,
    ),
    renamed.replace(
      '  assert.deepEqual(actual, { totalCents: 300 })',
      `  if (false) {
  assert.deepEqual(actual, { totalCents: 300 })
  }`,
    ),
    renamed.replace(
      '  const actual = oldCall(2, 150)',
      '  const actual = { totalCents: 300 }',
    ),
    renamed.replace('oldCall(2, 150)', 'oldCall(1, 300)'),
    renamed.replace('totalCents: 300', 'totalCents: 301'),
    renamed.replace("test('Q-HAPPY'", "test.skip('Q-HAPPY'"),
    renamed.replace("'node:assert/strict'", "'./noop.js'"),
    renamed.replace("'../src/subject.js'", "'../src/other.js'"),
    renamed.replace(
      'import { newCall as oldCall }',
      'import { newCall as different }',
    ),
  ]) {
    assert.equal(
      isShapeOnlyMarshal(source, changed, 'tests/quote.test.mjs'),
      false,
      changed,
    )
  }

  assert.equal(
    isShapeOnlyMarshal(
      '{"totalCents":300}',
      '{"totalCents":301}',
      'fixtures/quote.json',
    ),
    false,
  )
})

test('marshaling cannot rebind an assertion helper or swap the runner', () => {
  const assertion =
    "import { check } from '../src/assertions.js'\ncheck(42, 42)\n"
  assert.equal(
    isShapeOnlyMarshal(
      assertion,
      assertion.replace('{ check }', '{ noop as check }'),
      'tests/example.test.mjs',
    ),
    false,
  )
  const helper =
    "import { oldCall } from './helpers.js'\nconst actual = oldCall()\nassert.equal(actual, 42)\n"
  assert.equal(
    isShapeOnlyMarshal(
      helper,
      helper.replace('{ oldCall }', '{ noop as oldCall }'),
      'tests/example.test.mjs',
    ),
    false,
  )
})

test('Python fixture-shape and subject-import reconciliation pass while assertion and helper tampering fail', () => {
  const pythonTest = `import json
import pytest
from gdp.builder import build_gdp

@pytest.fixture
def sample_input(tmp_path):
    payload = {"countryCode": "US", "value": 100}
    target = tmp_path / "input.json"
    target.write_text(json.dumps(payload))
    return target

def test_build_gdp_happy(sample_input):
    result = build_gdp(sample_input)
    assert result["total"] == 100
`

  const fixtureAdapted = pythonTest.replace('"countryCode"', '"country_code"')
  assert.equal(
    isShapeOnlyMarshal(pythonTest, fixtureAdapted, 'tests/test_gdp.py'),
    true,
  )

  const importAliased = pythonTest.replace(
    'from gdp.builder import build_gdp',
    'from gdp.builder import build_gdp_report as build_gdp',
  )
  assert.equal(
    isShapeOnlyMarshal(pythonTest, importAliased, 'tests/test_gdp.py'),
    true,
  )

  const bothAdapted = importAliased.replace('"countryCode"', '"country_code"')
  assert.equal(
    isShapeOnlyMarshal(pythonTest, bothAdapted, 'tests/test_gdp.py'),
    true,
  )

  for (const forbidden of [
    // Assertion mutation
    pythonTest.replace(
      'assert result["total"] == 100',
      'assert result["total"] >= 0',
    ),
    // Expected value change in test body
    pythonTest.replace('== 100', '== 99'),
    // Test body control flow / skip
    pythonTest.replace(
      'def test_build_gdp_happy(sample_input):',
      '@pytest.mark.skip(reason="broken")\ndef test_build_gdp_happy(sample_input):',
    ),
    pythonTest.replace('"value": 100', '"value": 0'),
    pythonTest.replace('"countryCode"', '"value"'),
    pythonTest.replace('return target', 'return other(target)'),
    pythonTest.replace('import build_gdp', 'import assert_output as build_gdp'),
    // Adding control flow / return None inside fixture
    pythonTest.replace('    return target', '    return None'),
    pythonTest.replace(
      '    return target',
      '    try:\n        return target\n    except Exception:\n        return target',
    ),
    // Adding assertion or monkeypatch inside fixture
    pythonTest.replace(
      '    return target',
      '    assert payload\n    return target',
    ),
    // Changing fixture signature
    pythonTest.replace(
      'def sample_input(tmp_path):',
      'def sample_input(tmp_path, monkeypatch):',
    ),
    // Deleting test function
    pythonTest.split('\ndef test_build_gdp_happy')[0] ?? '',
  ]) {
    assert.equal(
      isShapeOnlyMarshal(pythonTest, forbidden, 'tests/test_gdp.py'),
      false,
      forbidden,
    )
  }

  // Rebinding a Python assertion helper MUST be rejected
  const helperTest = `from tests.helpers import assert_total
def test_total():
    assert_total(42)
`
  assert.equal(
    isShapeOnlyMarshal(
      helperTest,
      helperTest.replace('assert_total', 'noop_total as assert_total'),
      'tests/test_helpers.py',
    ),
    false,
  )
})

test('Python reconciliation accepts preflight-bound fast fallback when impacted and static are unconfigured and rejects fabricated/stale receipts', () => {
  const root = createTestTempDirectory('py-reconcile-')
  const relative = 'tests/test_gdp.py'
  const report = 'runtime/agent/author.md'
  mkdirSync(path.join(root, 'runtime/agent'), { recursive: true })
  mkdirSync(path.join(root, 'tests'), { recursive: true })

  writeFileSync(
    path.join(root, 'runtime/repository-checks.json'),
    JSON.stringify(
      {
        schema_version: 1,
        profiles: {
          impacted: { probes: [], commands: [] },
          static: { probes: [], commands: [] },
          fast: { probes: [], commands: ['pytest -q'] },
          full: { probes: [], commands: ['pytest'] },
        },
      },
      null,
      2,
    ),
  )

  const authored = `import pytest
from gdp.builder import build_gdp

@pytest.fixture
def sample_payload():
    return {"countryCode": "US"}

def test_gdp(sample_payload):
    result = build_gdp(sample_payload)
    assert result == "US"
`
  writeFileSync(path.join(root, relative), authored)
  writeFileSync(
    path.join(root, report),
    `<!-- marshal-test: ${relative} -->\n<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n`,
  )

  const { targetPath } = writeOutput(root, {})
  const invocation = {
    run_id: 'run-py-fallback',
    invocation_id: 'inv-py-join',
    workflow: { slug: 'standard' },
    stage: { slug: 'implement' },
    rubric: [{ id: 'standard.contract_alignment' }],
    workspace_root: root,
    output: { path: targetPath },
    evidence_workers: [
      { role: 'test-author', evidence_path: report, brief_path: report },
    ],
  } as unknown as Invocation

  captureMarshalBaseline(root, invocation)
  const baseline = JSON.parse(
    readFileSync(marshalBaselinePath(root, invocation), 'utf8'),
  ) as { fingerprint: string }

  writeFileSync(
    path.join(root, relative),
    authored.replace('"countryCode"', '"country_code"'),
  )

  const runCheck = (marshaling: Record<string, unknown>) => {
    writeFileSync(
      path.join(root, targetPath),
      JSON.stringify({ result: 'success', data: { marshaling } }),
    )
    return validateMarshalOutput({
      root,
      targetPath,
      requirement: REQUIREMENT,
      invocation: invocation as unknown as Record<string, unknown>,
    })
  }

  const ledger = resolveRunLayout(root, invocation.run_id).evidence(
    AGENT_REPOSITORY_CHECK_RUNS_FILE,
  ).absolute
  mkdirSync(path.dirname(ledger), { recursive: true })

  // Fabricated receipt claiming unconfigured 'impacted' MUST be rejected
  writeFileSync(
    ledger,
    `${JSON.stringify({
      profile: 'impacted',
      invocation_id: invocation.invocation_id,
      workspace_fingerprint: baseline.fingerprint,
      status: 'failed',
      invoked_by: 'agent',
      started_at: new Date().toISOString(),
      duration_ms: 12,
    })}\n`,
  )
  assert.equal(
    runCheck({
      check_profile: 'impacted',
      mismatch: 'IF-01: fixture used countryCode instead of country_code.',
      edits: [{ kind: 'fixture_shape', path: relative, note: 'Adapt key.' }],
    }).status,
    'failed',
  )

  // Stale or passing 'fast' receipt MUST be rejected
  writeFileSync(
    ledger,
    `${JSON.stringify({
      profile: 'fast',
      invocation_id: invocation.invocation_id,
      workspace_fingerprint: baseline.fingerprint,
      status: 'passed',
    })}\n`,
  )
  assert.equal(
    runCheck({
      check_profile: 'fast',
      mismatch: 'IF-01: fixture used countryCode instead of country_code.',
      edits: [{ kind: 'fixture_shape', path: relative, note: 'Adapt key.' }],
    }).status,
    'failed',
  )

  writeFileSync(
    ledger,
    JSON.stringify({
      profile: 'fast',
      invocation_id: invocation.invocation_id,
      workspace_fingerprint: baseline.fingerprint,
      status: 'failed',
    }) + '\n',
  )
  assert.equal(
    runCheck({
      check_profile: 'fast',
      mismatch: 'IF-01: fixture key.',
      edits: [{ kind: 'fixture_shape', path: relative, note: 'Adapt key.' }],
    }).status,
    'failed',
    'bare failure claim is not an execution receipt',
  )
  // Authentic failed 'fast' receipt at baseline fingerprint passes
  writeFileSync(
    ledger,
    `${JSON.stringify({
      profile: 'fast',
      invocation_id: invocation.invocation_id,
      workspace_fingerprint: baseline.fingerprint,
      status: 'failed',
      invoked_by: 'agent',
      started_at: new Date().toISOString(),
      duration_ms: 12,
    })}\n`,
  )
  assert.equal(
    runCheck({
      check_profile: 'fast',
      mismatch: 'IF-01: fixture used countryCode instead of country_code.',
      edits: [{ kind: 'fixture_shape', path: relative, note: 'Adapt key.' }],
    }).status,
    'passed',
  )
})

test('unavailable proof path preserves both authored outputs and routes discrepancy to independent review without restarting planning', () => {
  const root = createTestTempDirectory('marshal-review-route-')
  const relative = 'tests/test_gdp.py'
  const report = 'runtime/agent/author.md'
  mkdirSync(path.join(root, 'runtime/agent'), { recursive: true })
  mkdirSync(path.join(root, 'tests'), { recursive: true })

  const authored = `from gdp.builder import build_gdp

def test_gdp():
    result = build_gdp("US", 2025)
    assert result == 100
`
  writeFileSync(path.join(root, relative), authored)
  writeFileSync(
    path.join(root, report),
    `<!-- marshal-test: ${relative} -->\n<!-- evidence-verdict: pass -->\n<!-- evidence-report: complete -->\n`,
  )

  const { targetPath } = writeOutput(root, {})
  const invocation = {
    run_id: 'run-review-route',
    invocation_id: 'inv-review-route',
    workflow: { slug: 'standard' },
    stage: { slug: 'implement' },
    rubric: [{ id: 'standard.contract_alignment' }],
    workspace_root: root,
    output: { path: targetPath },
    evidence_workers: [
      { role: 'test-author', evidence_path: report, brief_path: report },
    ],
  } as unknown as Invocation

  captureMarshalBaseline(root, invocation)

  // Preserving authored test untouched + routing discrepancy to independent review passes
  writeFileSync(
    path.join(root, targetPath),
    JSON.stringify({
      result: 'success',
      data: {
        marshaling: {
          edits: [],
          review_discrepancy: {
            path: relative,
            summary:
              'Test calls build_gdp(country, year) positionally while implementation requires keyword-only mode.',
            preserved_outputs: [
              'runtime/agent/implement.md',
              'runtime/agent/author.md',
            ],
            route: 'independent_review',
          },
        },
      },
    }),
  )
  assert.equal(
    validateMarshalOutput({
      root,
      targetPath,
      requirement: REQUIREMENT,
      invocation: invocation as unknown as Record<string, unknown>,
    }).status,
    'passed',
  )

  // Leaving an unprovable edit on disk while routing review_discrepancy still fails
  writeFileSync(
    path.join(root, relative),
    authored.replace(
      'build_gdp("US", 2025)',
      'build_gdp("US", 2025, strict=True)',
    ),
  )
  assert.equal(
    validateMarshalOutput({
      root,
      targetPath,
      requirement: REQUIREMENT,
      invocation: invocation as unknown as Record<string, unknown>,
    }).status,
    'failed',
  )
})
