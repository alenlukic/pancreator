import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { abortRun, pauseRun, prepareInvocation } from '../../src/lib/engine.js'
import {
  AGENT_REPOSITORY_CHECK_RUNS_FILE,
  loadRepositoryChecks,
} from '../../src/lib/repository-checks.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import { loadState, statePath } from '../../src/lib/state.js'
import type { RunState } from '../../src/lib/types.js'
import {
  createWorktree as createWorktreeRecord,
  removeWorktree,
} from '../../src/lib/worktrees.js'
import { createFixture, writeJson } from '../helpers.js'
import { createRun } from '../run-helpers.js'

import { CLI, runCli } from './worktree-helpers.js'

test('init --worktree creates a missing worktree and setup commands prepare it', () => {
  const root = createFixture()

  writeJson(path.join(root, 'config_overrides.json'), {
    ...(JSON.parse(
      readFileSync(path.join(root, 'config_overrides.json'), 'utf8'),
    ) as Record<string, unknown>),
    worktrees: {
      setup: [`node -e "require('fs').writeFileSync('setup-ran.txt', 'ok')"`],
    },
  })

  const initialized = runCli<{
    run_id: string
    workspace_root: string
  }>(root, ['init', '--request', 'request.md', '--worktree', 'fresh'])

  assert.equal(initialized.workspace_root, 'worktrees/operator/fresh')
  assert.equal(
    existsSync(path.join(root, initialized.workspace_root, 'setup-ran.txt')),
    true,
  )

  const listed = runCli<{
    worktrees: Array<{ name: string; branch: string }>
  }>(root, ['worktree', 'list'])

  assert.deepEqual(
    listed.worktrees.map((entry) => entry.name),
    ['fresh'],
  )

  const conflicting = spawnSync(
    process.execPath,
    [
      CLI,
      'init',
      '--request',
      'request.md',
      '--worktree',
      'fresh',
      '--workspace',
      '.',
      '--json',
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  )

  assert.notEqual(conflicting.status, 0)
  assert.match(conflicting.stderr, /cannot be used together/u)
})

test('a setup pause points to the failed command output without overwriting earlier evidence', () => {
  const root = createFixture()
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    ...loadRepositoryChecks(root),
    setup: ['node -e "console.error(6 * 7); process.exit(9)"'],
  })
  const worktree = createWorktreeRecord(root, 'setup-failure')
  const run = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: worktree.path,
    worktree,
  })
  const layout = resolveRunLayout(root, run.run_id)
  const prior = layout.evidence('workspace-setup.json')
  writeJson(prior.absolute, { previous: true })
  const prepared = prepareInvocation(root, run.run_id)
  const evidence = layout.evidence('workspace-setup.attempt-2.json')

  assert.equal(prepared.state.status, 'paused')
  assert.match(prepared.state.pause_reason ?? '', /exit 9/u)
  assert.ok(prepared.state.pause_reason?.includes(evidence.relative))
  assert.equal(
    JSON.parse(readFileSync(evidence.absolute, 'utf8')).stderr.trim(),
    '42',
  )
  assert.deepEqual(JSON.parse(readFileSync(prior.absolute, 'utf8')), {
    previous: true,
  })
})

test('workspace setup runs only for a worktree run whose workflow works in the tree', () => {
  const root = createFixture()
  const markerName = 'workspace-setup-marker.txt'

  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    ...loadRepositoryChecks(root),
    setup: [
      `node -e "require('node:fs').writeFileSync('${markerName}', 'provisioned')"`,
    ],
  })

  const marker = (record: { path: string }) =>
    path.join(root, record.path, markerName)
  const reprepare = (runId: string, patch: Partial<RunState>) => {
    writeJson(statePath(root, runId), {
      ...loadState(root, runId),
      pending_action: { type: 'prepare_invocation' },
      current_invocation: null,
      ...patch,
    })

    return prepareInvocation(root, runId)
  }

  // A planning run edits nothing, runs no shell gate, and launches no
  // evidence worker, so its worktree needs no dependencies or build output.
  // The run records that nothing was configured to run and does not read the
  // declared setup again.
  const planningWorktree = createWorktreeRecord(root, 'plan-tree')

  const planning = createRun(root, {
    workflowSlug: 'planning',
    requestPath: 'request.md',
    workspace: planningWorktree.path,
    worktree: planningWorktree,
  })

  const plannedPrepare = prepareInvocation(root, planning.run_id)

  assert.equal(plannedPrepare.invocation?.stage.slug, 'plan')
  assert.equal(existsSync(marker(planningWorktree)), false)
  assert.equal(
    loadState(root, planning.run_id).workspace_setup?.status,
    'not_configured',
  )

  // A delivery run that starts at verify never edits source, but its shell
  // gate and evidence workers test the tree, so setup runs before the stage.
  const releaseWorktree = createWorktreeRecord(root, 'release-tree')

  const release = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: releaseWorktree.path,
    worktree: releaseWorktree,
    startStage: 'verify',
  })

  const verifyPrepare = prepareInvocation(root, release.run_id)

  assert.equal(verifyPrepare.invocation?.stage.slug, 'verify')
  assert.equal(readFileSync(marker(releaseWorktree), 'utf8'), 'provisioned')
  assert.equal(
    loadState(root, release.run_id).workspace_setup?.status,
    'passed',
  )
  assert.equal(existsSync(path.join(root, markerName)), false)

  // A run that captured its repository-check baselines before the record
  // existed proved its tree was provisioned: the upgrade infers the pass
  // instead of running setup again on that tree.
  rmSync(marker(releaseWorktree))

  const upgraded = loadState(root, release.run_id)

  delete upgraded.workspace_setup
  writeJson(statePath(root, release.run_id), upgraded)

  const inferredPrepare = reprepare(release.run_id, {
    repository_check_baselines: {},
  })

  assert.equal(inferredPrepare.invocation?.stage.slug, 'verify')
  assert.equal(existsSync(marker(releaseWorktree)), false)
  assert.deepEqual(
    {
      status: loadState(root, release.run_id).workspace_setup?.status,
      inferred_from: loadState(root, release.run_id).workspace_setup
        ?.inferred_from,
    },
    { status: 'passed', inferred_from: 'repository_check_baselines' },
  )

  // With no setup command declared, a run that needs the tree records that
  // nothing was configured, so later prepares do not read the declaration.
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    ...loadRepositoryChecks(root),
    setup: [],
  })

  const unconfiguredWorktree = createWorktreeRecord(root, 'bare-tree')

  const unconfigured = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: unconfiguredWorktree.path,
    worktree: unconfiguredWorktree,
    startStage: 'verify',
  })

  assert.equal(
    prepareInvocation(root, unconfigured.run_id).invocation?.stage.slug,
    'verify',
  )
  assert.equal(
    loadState(root, unconfigured.run_id).workspace_setup?.status,
    'not_configured',
  )
})

// The fixture template deletes the `worktrees` block so no fixture installs
// real dependencies, so a case that wants the readiness branch has to
// declare its own cheap setup and readiness paths.
test('a worktree creation already provisioned is not provisioned twice', () => {
  const root = createFixture()
  const readinessPath = 'creation-provisioned'
  const repositorySetupMarker = 'repository-setup-marker.txt'

  writeJson(path.join(root, 'config_overrides.json'), {
    ...(JSON.parse(
      readFileSync(path.join(root, 'config_overrides.json'), 'utf8'),
    ) as Record<string, unknown>),
    marker: 'readiness',
    worktrees: {
      setup: [`node -e "require('node:fs').mkdirSync('${readinessPath}')"`],
      readiness_paths: [readinessPath],
    },
  })
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    ...loadRepositoryChecks(root),
    setup: [
      `node -e "require('node:fs').writeFileSync('${repositorySetupMarker}', 'again')"`,
    ],
  })

  const ready = createWorktreeRecord(root, 'ready-tree')

  assert.equal(existsSync(path.join(root, ready.path, readinessPath)), true)

  const readyRun = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: ready.path,
    worktree: ready,
    startStage: 'verify',
  })

  assert.equal(
    prepareInvocation(root, readyRun.run_id).invocation?.stage.slug,
    'verify',
  )
  assert.deepEqual(
    {
      status: loadState(root, readyRun.run_id).workspace_setup?.status,
      inferred_from: loadState(root, readyRun.run_id).workspace_setup
        ?.inferred_from,
    },
    { status: 'passed', inferred_from: 'worktree_readiness' },
  )
  // Creation already installed the tree, so the first prepare must not run
  // the repository-check setup array over it again.
  assert.equal(
    existsSync(path.join(root, ready.path, repositorySetupMarker)),
    false,
  )

  // Readiness is asserted, not assumed. A tree missing a declared path falls
  // through and the first prepare provisions it.
  const stripped = createWorktreeRecord(root, 'stripped-tree')

  rmSync(path.join(root, stripped.path, readinessPath), {
    recursive: true,
    force: true,
  })

  const strippedRun = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: stripped.path,
    worktree: stripped,
    startStage: 'verify',
  })

  assert.equal(
    prepareInvocation(root, strippedRun.run_id).invocation?.stage.slug,
    'verify',
  )
  assert.deepEqual(
    {
      status: loadState(root, strippedRun.run_id).workspace_setup?.status,
      inferred_from: loadState(root, strippedRun.run_id).workspace_setup
        ?.inferred_from,
    },
    { status: 'passed', inferred_from: undefined },
  )
  assert.equal(
    existsSync(path.join(root, stripped.path, repositorySetupMarker)),
    true,
  )
})

// A worktree that predates the local-file copy, or lost a file, must not fail
// its checks for a reason that has nothing to do with the change under test.
test('a run resumed in a worktree without its local files receives them before setup', () => {
  const root = createFixture()
  const secret = 'fake-value-7f3a'

  writeJson(path.join(root, 'config_overrides.json'), {
    ...(JSON.parse(
      readFileSync(path.join(root, 'config_overrides.json'), 'utf8'),
    ) as Record<string, unknown>),
    worktrees: { copy_env_files: true },
  })
  writeJson(path.join(root, 'runtime', 'repository-checks.json'), {
    ...loadRepositoryChecks(root),
    setup: ['test -s .env'],
  })

  const record = createWorktreeRecord(root, 'resumed')
  const copy = path.join(root, record.path, '.env')
  const run = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    workspace: record.path,
    worktree: record,
    startStage: 'verify',
  })

  assert.equal(existsSync(copy), false)
  writeFileSync(path.join(root, '.env'), `VALUE=${secret}\n`)

  const progress: string[] = []
  const prepared = prepareInvocation(root, run.run_id, {
    onProgress: (message) => progress.push(message),
  })

  assert.equal(prepared.state.workspace_setup?.status, 'passed')
  assert.ok(
    progress.includes('copied local files into the worktree: .env'),
    progress.join('\n'),
  )
  assert.equal(existsSync(copy), true)

  // The stage is prepared but not submitted, so this call resumes it.
  rmSync(copy)
  assert.equal(
    prepareInvocation(root, run.run_id).invocation?.invocation_id,
    prepared.invocation?.invocation_id,
  )
  assert.equal(existsSync(copy), true)

  // Run records name the path at most, never the value.
  for (const entry of readdirSync(path.join(root, 'runtime'), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name)

      assert.equal(readFileSync(file).includes(secret), false, file)
    }
  }
})

test('repository-check --worktree refuses missing names and runs in an existing worktree', () => {
  const root = createFixture()

  writeJson(path.join(root, 'runtime/repository-checks.json'), {
    schema_version: 1,
    profiles: {
      fast: {
        probes: [],
        commands: ['node -e "process.stdout.write(process.cwd())"'],
      },
    },
  })

  const missing = spawnSync(
    process.execPath,
    [CLI, 'repository-check', 'fast', '--worktree', 'checks', '--json'],
    { cwd: root, encoding: 'utf8' },
  )

  assert.notEqual(missing.status, 0)
  assert.equal(existsSync(path.join(root, 'worktrees/operator/checks')), false)
  createWorktreeRecord(root, 'checks')

  const result = runCli<{
    status: string
    workspace_root: string
    results: Array<{ kind: string; stdout: string }>
  }>(root, ['repository-check', 'fast', '--worktree', 'checks'])

  assert.equal(result.status, 'passed')
  assert.equal(path.basename(result.workspace_root), 'checks')
  assert.equal(
    result.results.find((entry) => entry.kind === 'command')?.stdout,
    path.resolve(result.workspace_root),
  )

  const listed = runCli<{
    worktrees: Array<{ name: string }>
  }>(root, ['worktree', 'list'])

  assert.deepEqual(
    listed.worktrees.map((entry) => entry.name),
    ['checks'],
  )

  const baseline = runCli<{ languages: Array<{ id: string }> }>(root, [
    'technologies',
    'detect',
  ])

  assert.equal(
    baseline.languages.some((language) => language.id === 'python'),
    false,
  )

  writeFileSync(
    path.join(root, 'worktrees/operator/checks', 'requirements.txt'),
    'requests\n',
  )

  const targeted = runCli<{
    languages: Array<{ id: string; evidence: string[] }>
  }>(root, ['technologies', 'detect', '--worktree', 'checks'])

  assert.deepEqual(
    targeted.languages.find((language) => language.id === 'python'),
    { id: 'python', evidence: ['requirements.txt'] },
  )

  const conflicting = spawnSync(
    process.execPath,
    [
      CLI,
      'repository-check',
      'fast',
      '--worktree',
      'checks',
      '--workspace',
      '.',
      '--json',
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  )

  assert.notEqual(conflicting.status, 0)
  assert.match(conflicting.stderr, /cannot be used together/u)
})

test('repository-check records run evidence only when a run is named', () => {
  const root = createFixture()

  writeJson(path.join(root, 'runtime/repository-checks.json'), {
    schema_version: 1,
    profiles: {
      fast: {
        probes: [],
        commands: ['node -e "process.exit(0)"'],
      },
    },
  })

  const run = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })

  const evidence = resolveRunLayout(root, run.run_id).evidence(
    AGENT_REPOSITORY_CHECK_RUNS_FILE,
  )

  // A bare invocation is an operator's own check from the base checkout. It
  // is evidence of no run, although this run happens to share the workspace.
  const bare = runCli<{
    status: string
    run_evidence_paths?: string[]
  }>(root, ['repository-check', 'fast'])

  assert.equal(bare.status, 'passed')
  assert.equal('run_evidence_paths' in bare, false)
  assert.equal(existsSync(evidence.absolute), false)

  // `--run` names the run the execution is evidence for, so the record lands
  // in that run's evidence and the response names the file.
  const recorded = runCli<{
    status: string
    run_evidence_paths?: string[]
  }>(root, ['repository-check', 'fast', '--run', run.run_id])

  assert.equal(recorded.status, 'passed')
  assert.deepEqual(recorded.run_evidence_paths, [evidence.relative])

  const lines = readFileSync(evidence.absolute, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  assert.equal(lines.length, 1)
  assert.equal(lines[0].profile, 'fast')
  assert.equal(lines[0].status, 'passed')
  assert.equal(lines[0].invoked_by, 'agent')
})

// The short-circuit is what makes a second agent request free, and no case
// drove it, so deleting it from the CLI left the suite green.
test('repository-check reuses a recorded pass until --force-repeat asks again', () => {
  const root = createFixture()
  // The marker lives under the ignored runtime tree, so counting executions
  // never moves the workspace fingerprint the reuse lookup compares.
  const marker = path.join(root, 'runtime', 'fast-ran.txt')
  const executions = () =>
    existsSync(marker) ? readFileSync(marker, 'utf8').length : 0

  writeJson(path.join(root, 'runtime/repository-checks.json'), {
    schema_version: 1,
    profiles: {
      fast: {
        probes: [],
        commands: [
          `node -e "require('node:fs').appendFileSync('runtime/fast-ran.txt','x')"`,
        ],
      },
    },
  })

  const run = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
  })

  const check = (extra: string[] = []) =>
    runCli<{
      status: string
      reused_execution?: { profile: string; workspace_fingerprint: string }
    }>(root, ['repository-check', 'fast', '--run', run.run_id, ...extra])

  const executed = check()

  assert.equal(executed.status, 'passed')
  assert.equal('reused_execution' in executed, false)
  assert.equal(executions(), 1)

  const reused = check()

  assert.equal(reused.status, 'passed')
  assert.equal(reused.reused_execution?.profile, 'fast')
  assert.equal(executions(), 1)

  const forced = check(['--force-repeat'])

  assert.equal(forced.status, 'passed')
  assert.equal('reused_execution' in forced, false)
  assert.equal(executions(), 2)

  // A reuse records nothing, and the forced repeat says why it ran.
  const ledger = readFileSync(
    resolveRunLayout(root, run.run_id).evidence(
      AGENT_REPOSITORY_CHECK_RUNS_FILE,
    ).absolute,
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  assert.equal(ledger.length, 2)
  assert.equal(ledger[0].forced_repeat, undefined)
  assert.equal(ledger[1].forced_repeat, true)
})

test('repository-check refuses full for a verify-stage worker before execution', () => {
  const root = createFixture()
  const marker = path.join(root, 'runtime', 'forbidden-full-ran.txt')

  writeJson(path.join(root, 'runtime/repository-checks.json'), {
    schema_version: 1,
    profiles: {
      full: {
        probes: [],
        commands: [
          `node -e "require('node:fs').writeFileSync('runtime/forbidden-full-ran.txt','x')"`,
        ],
      },
    },
  })

  const run = createRun(root, {
    workflowSlug: 'delivery',
    requestPath: 'request.md',
    startStage: 'verify',
  })

  const refused = spawnSync(
    process.execPath,
    [CLI, 'repository-check', 'full', '--run', run.run_id, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  )

  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /VERIFY-001/u)
  assert.match(refused.stderr, /ship release gate/u)
  assert.equal(existsSync(marker), false)

  // R-02 of run 63290: the refusal read an argv flag as the permission, so
  // the subject of the check could grant itself the exemption. Authority is
  // now the launch token the harness hands the child it spawns, and a caller
  // that declares harness authority without one is refused before the
  // profile runs.
  const claimed = spawnSync(
    process.execPath,
    [
      CLI,
      'repository-check',
      'full',
      '--run',
      run.run_id,
      '--harness-initiated',
      '--json',
    ],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  )

  assert.notEqual(claimed.status, 0)
  assert.match(claimed.stderr, /HARNESS_INITIATION_UNVERIFIED/u)
  assert.equal(existsSync(marker), false)
})

function pan(root: string, args: string[], input?: string) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    env: { ...process.env, PANCREATOR_ROOT: root },
    encoding: 'utf8',
    timeout: 60_000,
    ...(input === undefined ? {} : { input }),
  })

  return {
    status: result.status,
    output: result.stdout + result.stderr,
    json: () => JSON.parse(result.stdout) as Record<string, unknown>,
  }
}

function startGoal(root: string, id: string, worktree: string) {
  return pan(
    root,
    ['goal', 'start', id, '--request', '-', '--worktree', worktree],
    'Write the notes',
  )
}

/** A run on a new worktree, started from a queued inbox request. */
function runOnWorktree(root: string, name: string) {
  const worktree = createWorktreeRecord(root, name)
  const request = `runtime/inbox/queue/${name}.md`

  mkdirSync(path.join(root, 'runtime/inbox/queue'), { recursive: true })
  writeFileSync(path.join(root, request), `# ${name}\n`)

  const run = createRun(root, {
    requestPath: request,
    workspace: worktree.path,
    worktree,
  })

  return { runId: run.run_id, workspace: path.join(root, worktree.path) }
}

test('an open run whose workspace is gone blocks only a goal on that workspace', () => {
  const root = createFixture()
  const { runId, workspace } = runOnWorktree(root, 'stale')

  createWorktreeRecord(root, 'fresh')
  rmSync(workspace, { recursive: true })

  const elsewhere = startGoal(root, 'elsewhere', 'fresh')

  assert.equal(elsewhere.status, 0, elsewhere.output)

  // The run could resume into a worktree recreated at its recorded path.
  removeWorktree(root, 'stale')
  spawnSync('git', ['branch', '-D', 'stale'], { cwd: root })
  createWorktreeRecord(root, 'stale')

  const recreated = startGoal(root, 'recreated', 'stale')

  assert.equal(recreated.status, 1)
  assert.match(recreated.output, /GOAL_WORKSPACE_OCCUPIED/u)
  assert.match(recreated.output, new RegExp(`abort ${runId}`, 'u'))
})

test('a run bound through a symlink still occupies the workspace, and an unreadable workspace is reported', () => {
  const root = createFixture()
  const worktree = createWorktreeRecord(root, 'real')
  const alias = path.join(root, 'runtime', 'alias')

  createWorktreeRecord(root, 'other')
  symlinkSync(path.join(root, worktree.path), alias)

  const { run_id: runId } = createRun(root, {
    requestPath: 'request.md',
    workspace: alias,
  })
  const occupied = startGoal(root, 'occupied', 'real')

  assert.equal(occupied.status, 1)
  assert.match(occupied.output, /GOAL_WORKSPACE_OCCUPIED/u)

  // A link to itself fails with ELOOP, which does not prove absence.
  unlinkSync(alias)
  symlinkSync(alias, alias)

  const unreadable = startGoal(root, 'unreadable', 'other')

  assert.equal(unreadable.status, 1)
  assert.match(unreadable.output, /WORKSPACE_UNREADABLE/u)
  assert.match(unreadable.output, new RegExp(runId, 'u'))
  assert.throws(() => abortRun(root, runId), { code: 'WORKSPACE_UNREADABLE' })
  assert.equal(loadState(root, runId).status, 'running')
})

test('abort ends a run whose workspace is gone, and other commands name that route', () => {
  const root = createFixture()
  const { runId, workspace } = runOnWorktree(root, 'gone')

  rmSync(workspace, { recursive: true })

  assert.throws(() => pauseRun(root, runId), {
    code: 'WORKSPACE_NOT_FOUND',
    message: new RegExp(`run '${runId}'.*abort ${runId}`, 'u'),
  })

  const resumed = pan(root, ['resume', runId])

  assert.equal(resumed.status, 1)
  assert.match(resumed.output, /WORKSPACE_NOT_FOUND/u)
  assert.match(resumed.output, new RegExp(`abort ${runId}`, 'u'))
  assert.equal(pan(root, ['status', runId]).status, 0)

  const aborted = pan(root, ['abort', runId, '--note', 'worktree deleted'])

  assert.equal(aborted.status, 0, aborted.output)

  const state = loadState(root, runId)

  assert.equal(state.status, 'canceled')
  assert.equal(state.current_stage, null)
  assert.deepEqual(state.pending_action, { type: 'none' })
  assert.equal(state.dirty_exit, undefined)
  assert.deepEqual(readdirSync(path.join(root, 'runtime/inbox/canceled')), [
    'gone.md',
  ])

  const events = readFileSync(
    path.join(resolveRunLayout(root, runId).agent.absolute, 'events.jsonl'),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  const canceled = events.find((event) => event.type === 'run_canceled')

  assert.ok(canceled)
  assert.match(JSON.stringify(canceled), /"note":"worktree deleted"/u)
  assert.match(JSON.stringify(canceled), /"workspace_gone":true/u)
})

test('status and cancel reach a goal whose worktree is gone', () => {
  const root = createFixture()
  const deleted = createWorktreeRecord(root, 'deleted')

  createWorktreeRecord(root, 'removed')

  for (const name of ['deleted', 'removed']) {
    const started = startGoal(root, name, name)

    assert.equal(started.status, 0, started.output)
  }

  rmSync(path.join(root, deleted.path), { recursive: true })
  removeWorktree(root, 'removed', { force: true })

  for (const name of ['deleted', 'removed']) {
    const goal = (action: string, ...args: string[]) =>
      pan(root, ['goal', action, name, '--worktree', name, ...args])
    const status = goal('status')

    assert.equal(status.status, 0, status.output)
    assert.equal(status.json().state, 'active')

    const finished = goal('finish', '--note', 'done')

    assert.equal(finished.status, 1)
    assert.match(finished.output, /WORKSPACE_NOT_FOUND/u)
    assert.match(finished.output, new RegExp(`goal cancel ${name}`, 'u'))

    const canceled = goal('cancel', '--note', 'worktree deleted')

    assert.equal(canceled.status, 0, canceled.output)
    assert.equal(canceled.json().state, 'canceled')
    assert.match(startGoal(root, name, name).output, /GOAL_EXISTS/u)
  }
})
