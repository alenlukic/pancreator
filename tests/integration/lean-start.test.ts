import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { loadRunWorkflow } from '../../src/lib/engine/core.js'
import { resolvePolicies } from '../../src/lib/policies.js'
import { createRun } from '../../src/lib/engine/create-run.js'
import { getRunState } from '../../src/lib/engine/run-status.js'
import { readJson, writeJsonAtomic } from '../../src/lib/io.js'
import { resolveWatchedInvocation } from '../../src/lib/watch/paths.js'
import { observeInvocation } from '../../src/lib/watch/observe.js'
import { createFixture } from '../helpers.js'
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

test('pan start refuses a workflow that needs the full supervisor route', () => {
  const root = createFixture()
  const refused = pan(
    root,
    ['start', '--workflow', 'delivery', '--request', '-'],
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
