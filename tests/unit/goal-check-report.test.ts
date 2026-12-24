import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import type { GoalView } from '../../src/lib/goals/model.js'
import { goalChecks } from '../../src/lib/goals/open.js'
import { createTestTempDirectory } from '../temp.js'

function view(...facts: object[]): GoalView {
  return {
    evidence: new Map(
      facts.map((fact, index) => [
        `e${index}`,
        { fact: { kind: 'check', requirement: 'fast', ...fact } },
      ]),
    ),
  } as unknown as GoalView
}

test('a check report names each failed command of the latest run', () => {
  const receipt = path.join(createTestTempDirectory('pan-receipt-'), 'r.json')
  const entry = { kind: 'command', exit_code: 0, stdout: '', stderr: '' }

  writeFileSync(
    receipt,
    JSON.stringify({
      results: [
        { ...entry, command: 'lint', passed: true },
        {
          ...entry,
          command: 'test',
          exit_code: null,
          signal: 'SIGTERM',
          timed_out: true,
          passed: false,
          stdout: `${'x'.repeat(400)}\nlast line\n`,
        },
      ],
    }),
  )

  const [check] = goalChecks(
    view(
      { result: 'fail', receipt: { path: '/nonexistent/receipt.json' } },
      { result: 'fail', receipt: { path: receipt } },
    ),
  )

  assert.deepEqual(check, {
    requirement: 'fast',
    result: 'fail',
    receipt,
    earlier_failures: 1,
    failed_commands: [
      {
        command: 'test',
        exit_code: null,
        timed_out: true,
        signal: 'SIGTERM',
        output_tail: [`${'x'.repeat(300)}…`, 'last line'],
      },
    ],
  })
})

test('a successful shell with an unsettled group reports the blocked command', () => {
  const receipt = path.join(createTestTempDirectory('pan-receipt-'), 'r.json')
  writeFileSync(
    receipt,
    JSON.stringify({
      results: [
        {
          command: 'test',
          passed: true,
          exit_code: 0,
          stdout: 'all passed',
          stderr: '',
          process_group_unsettled: true,
          process_group_id: 123,
        },
      ],
    }),
  )
  const [check] = goalChecks(
    view({ result: 'gap', receipt: { path: receipt } }),
  )
  assert.deepEqual(check.failed_commands, [
    {
      command: 'test',
      exit_code: 0,
      output_tail: ['all passed'],
      process_group_unsettled: true,
      process_group_id: 123,
    },
  ])
})

test('a gap states its reason, and a lost receipt still reports the result', () => {
  const [check] = goalChecks(
    view({
      result: 'gap',
      explanation: 'Check proof incomplete: workspace_moved',
      receipt: { path: '/nonexistent/receipt.json' },
    }),
  )

  assert.deepEqual(check, {
    requirement: 'fast',
    result: 'gap',
    reason: 'Check proof incomplete: workspace_moved',
    receipt: '/nonexistent/receipt.json',
  })
})
