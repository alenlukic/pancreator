import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { loadRunWorkflow } from '../../src/lib/engine/core.js'
import { resolvePolicies } from '../../src/lib/policies.js'
import { createRun } from '../../src/lib/engine/create-run.js'
import { getRunState } from '../../src/lib/engine/run-status.js'
import { readJson, writeJsonAtomic } from '../../src/lib/io.js'
import { wrapPanCommand } from '../../src/lib/project-config.js'
import { resolveWatchedInvocation } from '../../src/lib/watch/paths.js'
import { observeInvocation } from '../../src/lib/watch/observe.js'
import { maybeStartDelivery } from '../../src/lib/cohorts.js'
import { loadState } from '../../src/lib/state.js'
import { createFixture } from '../helpers.js'
import { ratifiedPlanRun } from './cohort-helpers.js'
import { checkpoint, submitCurrentStage } from './delivery-helpers.js'

const CLI = path.join(process.cwd(), 'dist/src/cli.js')

function pan(root: string, args: string[], input?: string) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    env: { ...process.env, PANCREATOR_ROOT: root },
    encoding: 'utf8',
    timeout: 60_000,
    ...(input === undefined ? {} : { input }),
  })

  assert.equal(result.error, undefined)
  return result
}

function start(root: string, args: string[], input?: string) {
  const result = pan(root, ['start', ...args, '--json'], input)

  assert.equal(result.status, 0, result.stderr + result.stdout)
  return JSON.parse(result.stdout) as {
    run_id: string
    stage: string
    attempt: number
    agent: string
    prompt: string
    finish: string
  }
}

function outputPath(root: string, runId: string): string {
  const relative = getRunState(root, runId).current_invocation?.output_path

  assert.ok(relative)
  return path.join(root, relative)
}

test('pan start creates, prepares, and prints one launch, and repeats it for the same attempt', () => {
  const root = createFixture()
  const packet = start(root, ['--request', '-'], 'Add a `--json` flag for $5.')

  assert.equal(packet.stage, 'implement')
  assert.equal(packet.agent, 'pan-spotfixer')
  assert.ok(packet.prompt.length < 1_000, packet.prompt)
  assert.match(packet.finish, new RegExp(`submit ${packet.run_id}$`, 'u'))

  const card = /^Read (\S+) /u.exec(packet.prompt)?.[1]

  assert.ok(card)
  assert.match(readFileSync(card, 'utf8'), /Add a `--json` flag for \$5\./u)
  // The worker writes the output itself, so no scaffold waits for it.
  assert.equal(existsSync(outputPath(root, packet.run_id)), false)

  const again = start(root, ['--run', packet.run_id])

  assert.equal(again.attempt, 1)
  assert.equal(again.prompt, packet.prompt)
})

test('pan submit refuses a missing or broken lean output without spending the attempt', () => {
  const root = createFixture()
  const { run_id: runId } = start(root, ['--request', '-'], 'Change it.')
  const missing = pan(root, ['submit', runId])

  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr + missing.stdout, /STAGE_OUTPUT_UNWRITTEN/u)

  writeFileSync(outputPath(root, runId), '{ "summary": ')

  const broken = pan(root, ['submit', runId])

  assert.match(broken.stderr + broken.stdout, /is not valid JSON/u)
  assert.equal(getRunState(root, runId).pending_action.type, 'invoke_agent')
})

test('pan submit completes the short lean output and pauses a blocked one', () => {
  const root = createFixture()
  const { run_id: runId } = start(root, ['--request', '-'], 'Change it.')
  const file = outputPath(root, runId)

  writeJsonAtomic(file, {
    summary: 'A decision is missing.',
    data: { blocked: { missing_precondition: 'Which currency?' } },
    result: 'blocked',
  })

  const result = pan(root, ['submit', runId])

  assert.equal(result.status, 0, result.stderr)

  const report = JSON.parse(result.stdout) as Record<string, unknown>

  assert.equal(report.outcome, 'blocked')
  assert.equal(report.status, 'paused')
  assert.equal(report.summary, 'A decision is missing.')

  const completed = readJson(file) as Record<string, unknown>

  assert.equal(completed.schema_version, 1)
  assert.ok(Array.isArray(completed.criteria) && completed.criteria.length > 0)

  // The paused run says how to continue, and the answer reaches the retry.
  assert.match(
    String(report.after_operator_answers),
    /^\.\/bin\/pan-run -- \.\/bin\/pan resume .* --note-file /u,
  )
  assert.match(pan(root, ['start', '--run', runId]).stderr, /RUN_PAUSED/u)

  const resumed = pan(root, ['resume', runId, '--note', 'Use euros.'])

  assert.match(
    String(
      (JSON.parse(resumed.stdout) as Record<string, unknown>).next_command,
    ),
    / start --run /u,
  )

  const next = start(root, ['--run', runId])
  const card = readFileSync(
    /^Read (\S+) /u.exec(next.prompt)?.[1] ?? '',
    'utf8',
  )
  const feedback = /`(\S*operator-feedback-1\.md)`/u.exec(card)?.[1]

  assert.equal(next.attempt, 2)
  assert.ok(feedback)
  assert.match(readFileSync(feedback, 'utf8'), /Use euros\./u)
})

test('a failed check comes back as one named failure and a retry that carries only it', () => {
  const root = createFixture()

  writeJsonAtomic(path.join(root, 'runtime/repository-checks.json'), {
    schema_version: 1,
    profiles: Object.fromEntries(
      ['static', 'fast', 'full', 'configuration'].map((name) => [
        name,
        {
          description: name,
          probes: [],
          commands: [
            name === 'fast' ? 'test ! -f broken.txt' : 'node --version',
          ],
        },
      ]),
    ),
  })

  const { run_id: runId } = start(root, ['--request', '-'], 'Change it.')

  // Checks compare with the start of the run, so the worker must break this one.
  writeFileSync(path.join(root, 'broken.txt'), 'broken\n')
  writeJsonAtomic(outputPath(root, runId), {
    summary: 'Changed the total.',
    data: {
      implementation: { changed_files: ['broken.txt'], tests_added: [] },
      acceptance_results: [{ id: 'total', result: 'pass', evidence: ['ran'] }],
    },
    result: 'success',
  })

  const submitted = pan(root, ['submit', runId])
  const report = JSON.parse(submitted.stdout) as {
    outcome: string
    failures: unknown[]
    next_command: string
  }

  assert.equal(report.outcome, 'failure', submitted.stdout)
  assert.equal(report.failures.length, 1, submitted.stdout)
  assert.match(report.next_command, / start --run /u)

  const retry = start(root, ['--run', runId])
  const card = readFileSync(
    /^Read (\S+) /u.exec(retry.prompt)?.[1] ?? '',
    'utf8',
  )

  assert.equal(retry.attempt, 2)
  assert.match(card, /repository-check fast/u)
  assert.ok(Buffer.byteLength(card) < 24_000)
})

const CHANGE = {
  implementation: { changed_files: ['total.txt'], tests_added: [] },
  acceptance_results: [{ id: 'AC-1', result: 'pass', evidence: ['ran'] }],
}

function submit(root: string, runId: string, output: Record<string, unknown>) {
  writeJsonAtomic(outputPath(root, runId), output)

  const result = pan(root, ['submit', runId])

  assert.equal(result.status, 0, result.stderr + result.stdout)
  return JSON.parse(result.stdout) as Record<string, unknown>
}

function review(verdict: string, severity = 'blocker') {
  return {
    summary: `The review says ${verdict}.`,
    data: {
      verify: {
        verdict,
        findings: [
          { id: 'F-1', severity, statement: 'No fee is added.', evidence: [] },
        ],
        acceptance_results: [],
      },
    },
  }
}

function embeddedFixture(): string {
  const root = createFixture()
  const file = path.join(root, 'config.json')
  const config = readJson(file) as Record<string, unknown>

  writeJsonAtomic(file, { ...config, installation_mode: 'embedded' })
  assert.equal(pan(root, ['models', '--sync']).status, 0)
  return root
}

function cardOf(packet: { prompt: string }): string {
  return readFileSync(/^Read (\S+) /u.exec(packet.prompt)?.[1] ?? '', 'utf8')
}

/** A delivery run whose change is submitted and whose review is prepared. */
function reviewReady(root: string): string {
  const { run_id: runId } = start(
    root,
    ['--workflow', 'delivery', '--request', '-'],
    'Add a fee.',
  )

  submit(root, runId, { summary: 'Added.', data: CHANGE, result: 'success' })
  start(root, ['--run', runId])
  return runId
}

test('a lean standard run plans, waits for approval, repairs a failed review, and closes', () => {
  const root = embeddedFixture()
  const first = start(
    root,
    ['--workflow', 'standard', '--request', '-'],
    'Add a fee.',
  )
  const runId = first.run_id

  assert.equal(first.stage, 'plan')
  assert.ok(Buffer.byteLength(cardOf(first)) < 20_000)

  const planned = submit(root, runId, {
    summary: 'Carts carry a fee.',
    data: {
      approach: 'One flag on the cart.',
      files: [{ path: 'total.txt', change: 'fee' }],
      acceptance_criteria: [{ id: 'AC-1', statement: 'The total has it.' }],
    },
    result: 'success',
  })

  assert.equal(planned.status, 'awaiting_operator')
  assert.match(JSON.stringify(planned.for_operator), /One flag on the cart/u)
  assert.match(String(planned.after_operator_approves), / decide .* approve$/u)

  // A new session that resumes the run gets the same plan and commands.
  const waiting = pan(root, ['start', '--run', runId])

  assert.match(waiting.stderr, /RUN_AWAITS_APPROVAL/u)
  assert.match(waiting.stderr, /One flag on the cart/u)
  assert.match(waiting.stderr, / decide \S+ approve"/u)

  const approved = pan(root, ['decide', runId, 'approve'])

  assert.match(approved.stdout, / start --run /u)

  const implement = start(root, ['--run', runId])

  assert.equal(implement.agent, 'pan-coder')
  assert.match(cardOf(implement), /One flag on the cart/u)
  // A session may add the output path, which the prompt prints as absolute.
  const output = outputPath(root, runId)

  writeJsonAtomic(output, { summary: 'Added.', data: CHANGE })

  const built = pan(root, ['submit', runId, output])

  assert.match(built.stdout, /"outcome": "success"/u, built.stdout)
  assert.match(start(root, ['--run', runId]).agent, /^pan-reviewer/u)

  const failed = submit(root, runId, review('fail_remedial'))

  assert.equal(failed.next_stage, 'remediate')
  assert.deepEqual(failed.failures, ['F-1 (blocker): No fee is added.'])

  const repair = start(root, ['--run', runId])

  assert.equal(repair.agent, 'pan-remediator')
  assert.match(cardOf(repair), /No fee is added/u)
  submit(root, runId, {
    summary: 'Fixed.',
    data: {
      ...CHANGE,
      remediation: [{ finding: 'F-1', action: 'fixed', note: 'Adds it.' }],
    },
    result: 'success',
  })

  const second = cardOf(start(root, ['--run', runId]))

  assert.match(second, /## Remediation to check/u)
  assert.match(second, /No fee is added/u)
  assert.doesNotMatch(second, /previous attempt failed/u)

  const closed = submit(root, runId, review('pass_with_warnings', 'low'))

  assert.equal(closed.status, 'succeeded')
  assert.deepEqual(closed.review_warnings, ['F-1 (low): No fee is added.'])
})

test('a repair that does not satisfy the review pauses the run with both answers', () => {
  const root = embeddedFixture()
  const runId = reviewReady(root)

  submit(root, runId, review('fail_severe'))
  assert.equal(start(root, ['--run', runId]).agent, 'pan-remediator-severe')
  submit(root, runId, {
    summary: 'Fixed.',
    data: { ...CHANGE, remediation: [] },
    result: 'success',
  })
  start(root, ['--run', runId])

  const paused = submit(root, runId, review('fail_remedial'))

  assert.equal(paused.status, 'paused')
  assert.match(String(paused.after_operator_answers), /--stage remediate/u)
  assert.match(String(paused.after_operator_accepts_as_is), / waive-gate /u)

  const waiting = pan(root, ['start', '--run', runId]).stderr

  assert.match(waiting, /RUN_PAUSED/u)
  assert.match(waiting, /No fee is added/u)
  assert.match(waiting, /--stage remediate/u)
})

test('the verdict decides a review, and an unknown one spends no attempt', () => {
  const root = embeddedFixture()
  const runId = reviewReady(root)

  writeJsonAtomic(outputPath(root, runId), review('looks good'))
  assert.match(
    pan(root, ['submit', runId]).stderr,
    /STAGE_OUTPUT_UNWRITTEN|states no verdict/u,
  )
  assert.equal(getRunState(root, runId).pending_action.type, 'invoke_agent')

  // Neither a passing verdict nor a stated success outranks a blocker.
  const contradicted = submit(root, runId, {
    ...review('pass'),
    result: 'success',
  })

  assert.equal(contradicted.outcome, 'failure')
})

test('a file that appears during a lean review is reported and does not fail it', () => {
  const root = embeddedFixture()
  const runId = reviewReady(root)

  writeFileSync(path.join(root, 'stray.txt'), 'stray\n')

  const report = submit(root, runId, review('pass', 'low'))

  assert.equal(report.status, 'succeeded')
  assert.match(JSON.stringify(report.advisories), /stray\.txt/u)
})

test('an approved single-chunk plan runs through the lean delivery graph', () => {
  const root = createFixture()
  const planRunId = ratifiedPlanRun(root, [{ id: 'alpha', cohort_index: 1 }])
  const approve = () =>
    maybeStartDelivery(root, loadState(root, planRunId), {
      actor: 'operator',
      action: 'approve',
    })
  const started = approve()

  assert.ok(started?.status === 'started' && started.kind === 'delivery')

  const runId = started.run_id
  const worktree = getRunState(root, runId).managed_worktree?.name

  assert.equal(
    started.next_command,
    `./bin/pan-run -- ./bin/pan start --run ${runId} --worktree ${worktree}`,
  )
  // The hooks treat the run as lean before its first launch.
  assert.equal(
    getRunState(root, runId).supervisor_card?.attested_via,
    'launch_packet',
  )

  const build = start(root, ['--run', runId])
  const card = cardOf(build)

  assert.equal(build.stage, 'implement')
  assert.match(card, /One unit of work\./u)
  assert.match(card, /parent-specification\.md/u)
  submit(root, runId, { summary: 'Added.', data: CHANGE, result: 'success' })
  assert.equal(start(root, ['--run', runId]).stage, 'verify')
  assert.equal(submit(root, runId, review('pass', 'low')).outcome, 'success')

  const again = approve()

  assert.ok(again?.status === 'already_started' && again.kind === 'delivery')
  assert.equal(again.run_id, runId)
})

test('a plan that needs the full delivery graph routes into it', () => {
  for (const reason of ['design', 'away', 'proof'] as const) {
    const root = createFixture()
    const planRunId = ratifiedPlanRun(
      root,
      [{ id: 'alpha', cohort_index: 1 }],
      undefined,
      reason === 'design',
    )
    const plan = loadState(root, planRunId)

    if (reason === 'away') {
      assert.ok(plan.away_mode)
      plan.away_mode.enabled = true
    }

    if (reason === 'proof') {
      const planPath = path.join(root, plan.stage_history[0].output_path)

      const output = readJson(planPath) as { data: Record<string, unknown> }

      output.data.test_plan = [{ execution: { operations: [{ id: 'live' }] } }]
      writeJsonAtomic(planPath, output)
    }

    const started = maybeStartDelivery(root, plan, {
      actor: 'operator',
      action: 'approve',
    })

    assert.ok(started?.status === 'started' && started.kind === 'delivery')
    assert.equal(started.next_command, undefined, reason)
    assert.notEqual(
      loadRunWorkflow(root, getRunState(root, started.run_id)).lean,
      true,
      reason,
    )
  }
})

test('printed commands use the wrapper only where the host needs it', () => {
  const pan = './.pancreator/bin/pan'
  const wrapped = `./.pancreator/bin/pan-run -- ${pan}`

  for (const env of [
    {},
    { CURSOR_CONVERSATION_ID: 'c-1' },
    { CURSOR_CONVERSATION_ID: 'c-1', CLAUDECODE: '1' },
    { PAN_HOST: 'vscode' },
    { PAN_HOST: 'copilot-cli', CLAUDECODE: '1' },
    { PAN_HOOK_HOST: 'vscode' },
  ]) {
    assert.equal(wrapPanCommand(pan, env), wrapped, JSON.stringify(env))
  }

  for (const env of [
    { CLAUDECODE: '1' },
    { CODEX_THREAD_ID: 't-1' },
    { PAN_HOOK_HOST: 'codex' },
    { PAN_HOST: 'claude' },
  ]) {
    assert.equal(wrapPanCommand(pan, env), pan, JSON.stringify(env))
  }
})

test('pan-run prints a lean report whole', () => {
  const root = embeddedFixture()
  const runId = reviewReady(root)

  writeJsonAtomic(outputPath(root, runId), review('fail_remedial'))

  mkdirSync(path.join(root, 'bin'), { recursive: true })
  copyFileSync(
    path.join(process.cwd(), 'bin/pan-run'),
    path.join(root, 'bin/pan-run'),
  )

  const result = spawnSync(
    path.join(root, 'bin/pan-run'),
    ['--summary', '--', process.execPath, CLI, 'submit', runId],
    {
      cwd: root,
      env: { ...process.env, PANCREATOR_ROOT: root },
      encoding: 'utf8',
      timeout: 60_000,
    },
  )

  assert.match(result.stdout, /F-1 \(blocker\): No fee is added\./u)
})

test('pan start refuses a workflow that needs the full supervisor route', () => {
  const root = createFixture()
  const refused = pan(
    root,
    ['start', '--workflow', 'planning', '--request', '-'],
    'Change it.',
  )

  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr + refused.stdout, /WORKFLOW_NOT_LEAN/u)
})

test('a lean run in a target installation ends after its implementation', () => {
  const stages = (mode: 'self_development' | 'embedded') => {
    const root = createFixture()
    const file = path.join(root, 'config.json')
    const config = readJson(file) as Record<string, unknown>

    writeJsonAtomic(file, { ...config, installation_mode: mode })

    // The projected agents name the harness path, which the mode decides.
    const synced = pan(root, ['models', '--sync'])

    assert.equal(synced.status, 0, synced.stderr)

    const run = createRun(root, {
      workflowSlug: 'one-shot',
      requestPath: 'request.md',
    })
    return loadRunWorkflow(root, run).stages.map((stage) => stage.slug)
  }

  assert.deepEqual(stages('self_development'), ['implement', 'ship'])
  assert.deepEqual(stages('embedded'), ['implement'])
})

test('a self-development run continues into ship through the same command', () => {
  const { root, runId } = checkpoint('one-shot@implement-prepared')

  assert.equal(submitCurrentStage(root, runId).record.outcome, 'success')

  const packet = start(root, ['--run', runId])

  assert.equal(packet.stage, 'ship')
  assert.equal(packet.agent, 'pan-release-steward')
})

test('watch resolves an invocation after the target run closes and resequences it', () => {
  const { root, runId, invocation } = checkpoint(
    'one-shot@implement-prepared',
    {
      key: 'embedded-watch-citation',
      fixture: (workspace) => {
        const configPath = path.join(workspace, 'config.json')
        const config = readJson(configPath) as Record<string, unknown>
        writeJsonAtomic(configPath, {
          ...config,
          installation_mode: 'embedded',
        })
        assert.equal(pan(workspace, ['models', '--sync']).status, 0)
      },
    },
  )
  assert.ok(invocation)
  const previous = invocation.invocation_id
  assert.equal(submitCurrentStage(root, runId).state.status, 'succeeded')
  const watched = resolveWatchedInvocation(root, runId, previous)
  assert.notEqual(watched.invocation_id, previous)
  assert.equal(watched.stage.slug, invocation.stage.slug)
  const observation = observeInvocation(root, invocation)
  assert.equal(observation.output_path, watched.output.path)
  assert.equal(observation.output_matches_invocation, true)
})

test('the policy lookup refuses to omit a safety policy', () => {
  const root = createFixture()
  const file = path.join(root, 'governance/registries/policy_lookup_table.json')
  const lookup = JSON.parse(readFileSync(file, 'utf8')) as {
    omissions: Array<{ policies: string[] }>
  }

  lookup.omissions[0]?.policies.push('SECRET-001')
  writeFileSync(file, JSON.stringify(lookup))
  assert.throws(
    () =>
      resolvePolicies(root, {
        persona: 'spotfixer',
        workflow: 'one-shot',
        stage: 'implement',
      }),
    /SECRET-001/u,
  )
})
