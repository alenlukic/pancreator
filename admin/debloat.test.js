import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  checkReview,
  sessionView,
  latestSessionId,
  projectSession,
} from './debloat.js'
import { hasOutput } from './public/debloat.js'
import { build } from './public/args.js'
import { commands } from './catalog.js'

function sessionRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pan-admin-debloat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sessionId = '20261226-180000-abcdef'
  const directory = path.join(root, 'runtime/debloat', sessionId)
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    path.join(directory, 'candidates.json'),
    `${JSON.stringify(
      {
        schema_version: 1,
        session_id: sessionId,
        generated_at: '2026-12-26T18:00:00.000Z',
        window_days: 180,
        workspace: { path: root, worktree: null },
        sources: {
          workflow_runs: 4,
          transcript_files: 12,
          operator_request_files: 2,
          incidental_mentions: 3,
          debloat_sessions_excluded: 1,
        },
        facilities: [
          {
            id: 'workflow:standard',
            category: 'workflow',
            name: 'standard',
            path: 'library/workflows/standard.md',
          },
          {
            id: 'validator:refusals',
            category: 'validator',
            name: 'refusals',
            path: 'src/lib/validators/refusals.ts',
          },
        ],
        candidates: ['workflow:standard', 'validator:refusals'],
        candidate_assessments: [
          {
            facility_id: 'workflow:standard',
            deterministic_verdict: 'unused',
            deterministic_reason: 'No execution in the window.',
          },
          {
            facility_id: 'validator:refusals',
            deterministic_verdict: 'unclear',
            deterministic_reason: 'This category has no complete record.',
          },
        ],
        previews: [
          {
            facility_id: 'workflow:standard',
            cascaded: ['command:start'],
            remove_count: 2,
            edit_count: 1,
          },
        ],
        orphan_findings: [],
      },
      null,
      2,
    )}\n`,
  )
  return { root, sessionId }
}

test('projectSession groups unused and unclear candidates for the picker', (t) => {
  const { root, sessionId } = sessionRoot(t)
  const view = projectSession(root, sessionId)
  assert.equal(view.session_id, sessionId)
  assert.equal(view.unused, 1)
  assert.equal(view.unclear, 1)
  assert.equal(view.candidates[0].id, 'workflow:standard')
  assert.equal(view.candidates[0].verdict, 'unused')
  assert.deepEqual(view.candidates[0].cascade, ['command:start'])
  assert.equal(view.candidates[1].verdict, 'unclear')
  assert.equal(latestSessionId(root), sessionId)
})

test('review is bound to current session, selection and impact', (t) => {
  const { root, sessionId } = sessionRoot(t)
  const save = (file, data) =>
    writeFileSync(
      path.join(root, 'runtime/debloat', sessionId, file + '.json'),
      JSON.stringify({ session_id: sessionId, ...data }),
    )
  const read = () => projectSession(root, sessionId)
  const selected = ['workflow:standard']
  save('selection', { recorded_at: '2026-01-02', selected })
  save('closure', { computed_at: '2026-01-03', selected, remove: [] })
  save('verification', { verified_at: '2026-01-01', status: 'clean' })
  const view = read()
  assert.equal(view.verification, null)
  checkReview(view, view.review)
  save('closure', {
    computed_at: '2026-01-04',
    selected,
    remove: [{ path: 'changed' }],
  })
  assert.throws(() => checkReview(read(), view.review), /Review/)
  save('selection', { recorded_at: '2026-01-05', selected })
  assert.equal(read().impact, null)
  save('selection', {
    recorded_at: '2026-01-02',
    selected: ['validator:refusals'],
  })
  assert.equal(read().valid, false)
  assert.equal(read().impact, null)
  save('verification', { session_id: 'wrong' })
  assert.throws(read, /Mismatched/)
})
test('session reads refuse other installations and malformed ids', () => {
  assert.throws(
    () =>
      sessionView({ resolve: () => ({ kind: 'embedded', id: 'local' }) }, {}),
    /self-development/,
  )
  assert.throws(() => projectSession('.', '../other'), /valid debloat/)
})
test('multi-select previews the exact replacement with no writes', () => {
  const command = commands.find((c) => c.id === 'debloat')
  const facility = ['workflow:one', 'validator:two']
  const input = { action: 'Select', session: 'session', facility }
  const live = build(command, input)
  const preview = build(command, input, { dryRun: true })
  assert.deepEqual(live.argv.slice(-5), [
    '--facility',
    facility[0],
    '--facility',
    facility[1],
    '--replace',
  ])
  assert.deepEqual(preview.argv, [...live.argv, '--dry-run'])
  assert.ok(live.confirmation)
  assert.equal(preview.confirmation, undefined)
  for (const ids of [[], ['--flag'], ['command:x\n']])
    assert.throws(() => build(command, { ...input, facility: ids }))
})

test('old output and a different selection cannot report a successful stage', () => {
  const previous = {
    valid: true,
    recorded_at: 'first',
    selected: ['skill:a'],
    verification: { status: 'clean', verified_at: 'first' },
  }
  const selection = { action: 'Select', facility: ['skill:a'] }
  assert.equal(hasOutput(previous, previous, selection), false)
  const next = { ...previous, recorded_at: 'second' }
  assert.equal(hasOutput(previous, next, selection), true)
  assert.equal(
    hasOutput(previous, next, { ...selection, facility: ['skill:b'] }),
    false,
  )
  for (const action of ['Verify', 'Apply selection']) {
    assert.equal(hasOutput(previous, next, { action }), false)
    assert.equal(
      hasOutput(
        previous,
        { verification: { status: 'clean', verified_at: 'second' } },
        { action },
      ),
      true,
    )
  }
})
