import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import test from 'node:test'

import {
  createDebloatProgress,
  formatDebloatProgress,
  recordDebloatAdjudication,
  selectDebloatFacilities,
  sessionPaths,
  type DebloatProgressEvent,
  type DebloatScanRecord,
} from '../../src/lib/debloat.js'
import type { Facility } from '../../src/lib/debloat/inventory.js'
import type { IntentClassifier } from '../../src/lib/debloat/intent.js'
import { scanUsage } from '../../src/lib/debloat/usage.js'
import { createTestTempDirectory } from '../temp.js'

const SESSION = '20260920-000000-abcdef'
const NOW = new Date('2026-09-20T00:00:00.000Z')

const stubClassifier: IntentClassifier = {
  classify: () => ({ functional: false, margin: 0 }),
  exampleCount: 0,
}

function command(name: string): Facility {
  return {
    id: `command:${name}`,
    category: 'command',
    name,
    path: `library/cursor/commands/${name}.md`,
    owned_paths: [`library/cursor/commands/${name}.md`],
    selectable: true,
    node_kind: 'facility',
    protected: false,
  }
}

function writeScan(
  root: string,
  facilities: readonly Facility[],
  verdicts: Record<string, 'unused' | 'unclear' | 'retained'> = {},
): void {
  const paths = sessionPaths(root, SESSION)
  const record: DebloatScanRecord = {
    schema_version: 1,
    session_id: SESSION,
    generated_at: NOW.toISOString(),
    window_days: 30,
    window_start: NOW.toISOString(),
    workspace: { path: '.', worktree: null },
    sources: {
      workflow_runs: 0,
      sessions: 0,
      command_invocations: 0,
      transcript_files: 0,
      operator_request_files: 0,
      transcripts_root: null,
      debloat_sessions_excluded: 0,
      agent_invocations: 0,
      agent_lookups: 0,
      incidental_mentions: 0,
      by_source: {},
      unread: [],
    },
    facilities: [...facilities],
    usage: [],
    candidates: facilities.map((entry) => entry.id),
    candidate_assessments: facilities.map((entry) => ({
      facility_id: entry.id,
      deterministic_verdict: verdicts[entry.id] ?? 'unused',
      deterministic_reason: 'Fixture verdict.',
    })),
    previews: [],
    orphan_findings: [],
    protected_candidates: [],
  }

  mkdirSync(paths.directory, { recursive: true })
  writeFileSync(paths.candidates, `${JSON.stringify(record, null, 2)}\n`)
}

test('formatDebloatProgress writes a numbered stderr line and marks dry-run', () => {
  assert.equal(
    formatDebloatProgress({
      command: 'scan',
      step: 1,
      step_count: 11,
      dry_run: false,
      phase: 'Loading classifier',
    }),
    '[debloat scan] 1/11 Loading classifier\n',
  )
  assert.equal(
    formatDebloatProgress({
      command: 'select',
      step: 3,
      step_count: 3,
      dry_run: true,
      phase: 'Previewing selection',
      detail: 'not written',
    }),
    '[debloat select dry-run] 3/3 Previewing selection not written\n',
  )
})

test('tick reprints the current step without advancing it', () => {
  const events: DebloatProgressEvent[] = []
  const report = createDebloatProgress('scan', 11, true, (event) => {
    events.push(event)
  })

  report('Assessing candidates', '2')
  report.tick('Assessing candidates', '1/2 command:one')
  report.tick('Previewing candidates', '1/2 command:one')
  report.tick('Previewing candidates', '2/2 command:two')
  report('Previewing report', 'not written')

  assert.equal(events.length, 5)
  assert.deepEqual(
    events.map((event) => [event.step, event.phase, event.detail ?? '']),
    [
      [1, 'Assessing candidates', '2'],
      [1, 'Assessing candidates', '1/2 command:one'],
      [1, 'Previewing candidates', '1/2 command:one'],
      [1, 'Previewing candidates', '2/2 command:two'],
      [2, 'Previewing report', 'not written'],
    ],
  )
  assert.equal(
    formatDebloatProgress(events[3] as DebloatProgressEvent),
    '[debloat scan dry-run] 1/11 Previewing candidates 2/2 command:two\n',
  )
})

test('createDebloatProgress counts steps and records dry_run', () => {
  const events: DebloatProgressEvent[] = []
  const report = createDebloatProgress('select', 3, true, (event) => {
    events.push(event)
  })

  report('Loading scan')
  report('Validating selection')
  report('Previewing selection', 'not written')

  assert.equal(events.length, 3)
  assert.deepEqual(events[2], {
    command: 'select',
    step: 3,
    step_count: 3,
    dry_run: true,
    phase: 'Previewing selection',
    detail: 'not written',
  })
})

test('select dry-run emits three preview steps and writes no selection file', () => {
  const root = createTestTempDirectory('debloat-progress-select')
  const facility = command('pan-one')
  writeScan(root, [facility])
  const events: DebloatProgressEvent[] = []

  const summary = selectDebloatFacilities(
    root,
    SESSION,
    [facility.id],
    NOW,
    {
      dryRun: true,
      onProgress: (event) => {
        events.push(event)
      },
    },
  )

  assert.equal(events.length, 3)
  assert.equal(events.every((event) => event.dry_run), true)
  assert.deepEqual(
    events.map((event) => event.phase),
    ['Loading scan', 'Validating selection', 'Previewing selection'],
  )
  assert.equal(events[2]?.detail, 'not written')
  assert.deepEqual(summary.selected, [facility.id])
  assert.equal(existsSync(sessionPaths(root, SESSION).selection), false)
})

test('adjudicate dry-run emits three preview steps and writes no adjudication file', () => {
  const root = createTestTempDirectory('debloat-progress-adjudicate')
  const facility = command('pan-unclear')
  writeScan(root, [facility], { 'command:pan-unclear': 'unclear' })
  const events: DebloatProgressEvent[] = []

  recordDebloatAdjudication(
    root,
    SESSION,
    facility.id,
    'remove',
    'No remaining consumer.',
    ['fixture'],
    NOW,
    true,
    (event) => {
      events.push(event)
    },
  )

  assert.equal(events.length, 3)
  assert.equal(events.every((event) => event.dry_run), true)
  assert.deepEqual(
    events.map((event) => event.phase),
    ['Loading scan', 'Recording verdict', 'Previewing adjudication'],
  )
  assert.equal(events[2]?.detail, 'not written')
  assert.equal(existsSync(sessionPaths(root, SESSION).adjudication), false)
})

test('scanUsage reports the four evidence-read phases', () => {
  const root = createTestTempDirectory('debloat-progress-usage')
  const phases: string[] = []

  scanUsage(root, [], {
    windowStart: NOW,
    graph: { references: [], incoming: new Map(), outgoing: new Map() },
    classifier: stubClassifier,
    transcriptsRoot: `${root}/missing-transcripts`,
    onProgress: (phase) => {
      phases.push(phase)
    },
  })

  assert.deepEqual(phases, [
    'Reading workflow runs',
    'Reading transcripts',
    'Reading operator requests',
    'Scoring usage',
  ])
})
