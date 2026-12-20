import assert from 'node:assert/strict'
import { withInitialPolicyReminder } from '../../src/lib/policy-delivery.js'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createCopilotAdapter } from '../../src/lib/engine/executors.js'
import {
  decideRun,
  delegateInvocation,
  getRunState,
  prepareInvocation,
} from '../../src/lib/engine.js'
import { operationMutexPath } from '../../src/lib/state.js'
import { processIsAlive, withOperationMutex } from '../../src/lib/io.js'
import {
  listProceduralExceptions,
  recordProceduralException,
} from '../../src/lib/procedural-exceptions.js'
import {
  COPILOT_CLI_REQUIRED_FLAGS,
  copilotCliPreflight,
} from '../../src/lib/executors/copilot-cli.js'
import { parsePersonaMapping } from '../../src/lib/executors/mapping.js'
import type {
  ExternalDelegationRecord,
  StageDefinition,
} from '../../src/lib/types.js'
import { createTestTempDirectory } from '../temp.js'
import { pinFixturePersonaModel } from '../fixture-template.js'
import { attestRunCard, makeOutput, writeJson } from '../helpers.js'
import { submitAsSupervisor } from '../run-helpers.js'
import { checkpoint, runWorkflow } from './delivery-helpers.js'
import { stageBySlug } from '../../src/lib/workflow.js'
import { resolveRunLayout } from '../../src/lib/run-layout.js'
import {
  loadDelegationLiveRecord,
  delegationLivePaths,
  type DelegationLiveRecord,
  type DelegationLiveIdentity,
} from '../../src/lib/executors/delegation-live.js'

const FAKE_KEY = 'sk-fake-copilot-key-0123456789'

function stage(policy: StageDefinition['workspace_policy']): StageDefinition {
  return { slug: 'implement', workspace_policy: policy } as StageDefinition
}

function harnessRoot(): string {
  const root = createTestTempDirectory('copilot-root-')
  writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ schema_version: 1, workspace_root: '.' }),
  )
  return root
}

/** A fake `copilot` that records its stdin and argv and prints JSONL. */
function fakeCopilot(
  options: { omitFlag?: string; revision?: boolean; root?: string } = {},
): string {
  const dir = options.root
    ? path.join(options.root, 'runtime', 'copilot-fixture')
    : createTestTempDirectory('copilot-bin-')
  mkdirSync(dir, { recursive: true })
  const help = COPILOT_CLI_REQUIRED_FLAGS.filter(
    (flag) => flag !== options.omitFlag,
  )
    .map((flag) => `      ${flag} <value>`)
    .join('\n')

  writeFileSync(path.join(dir, 'help.txt'), `Options:\n${help}\n`)
  writeFileSync(
    path.join(dir, 'copilot'),
    [
      '#!/bin/bash',
      'here="$(dirname "$0")"',
      'if [ "$1" = "--version" ]; then echo "GitHub Copilot CLI 1.0.90."; exit 0; fi',
      'if [ "$1" = "--help" ]; then cat "$here/help.txt"; exit 0; fi',
      ...(options.revision
        ? [`exec "${process.execPath}" "$here/revision.mjs" "$@"`]
        : []),
      'cat > "$here/stdin.txt"',
      'printf "%s\\n" "$@" > "$here/argv.txt"',
      'printf "%s\\n" "$COPILOT_ALLOW_ALL" "$COPILOT_PROVIDER_TYPE" "$PAN_HOST" "${CURSOR_CONVERSATION_ID-unset}" > "$here/env.txt"',
      'for arg in "$@"; do case "$arg" in --session-id=*|--resume=*) session="${arg#*=}";; esac; done',
      'echo "{\\"type\\":\\"assistant.message\\",\\"data\\":{\\"model\\":\\"${FAKE_MODEL}\\",\\"content\\":\\"done $COPILOT_PROVIDER_API_KEY\\"}}"',
      'echo "{\\"type\\":\\"result\\",\\"sessionId\\":\\"$session\\",\\"exitCode\\":0}"',
      '',
    ].join('\n'),
  )

  if (options.revision) {
    writeFileSync(
      path.join(dir, 'revision.mjs'),
      `
import fs from 'node:fs'
const argv = process.argv.slice(2)
const resumed = argv.some(arg => arg.startsWith('--resume='))
const countPath = new URL('fresh-count', import.meta.url)
const count = resumed ? 0 : (fs.existsSync(countPath) ? Number(fs.readFileSync(countPath)) : 0) + 1
if (!resumed) fs.writeFileSync(countPath, String(count))
const label = resumed ? 'session-resume' : count === 1 ? 'session-first' : 'session-fallback'
const session = argv.find(arg => arg.startsWith('--resume=') || arg.startsWith('--session-id='))?.split('=')[1]
let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
const metadata = new URL(label + '.json', import.meta.url)
const temporary = new URL(label + '.tmp', import.meta.url)
fs.writeFileSync(temporary, JSON.stringify({argv,prompt,session}))
fs.renameSync(temporary, metadata)
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n')
// Register before publishing readiness. The test releases this exact live PID.
const release = new Promise(resolve => process.once('SIGUSR2', resolve))
const keepAlive = setInterval(() => {}, 1000)
emit({type:'session.start',data:{sessionId:session}})
emit({type:'assistant.message',data:{model:'gpt-5.6-sol',content:'done ' + process.env.COPILOT_PROVIDER_API_KEY}})
emit({type:'result',sessionId:session,exitCode:resumed ? 1 : 0})
await release
clearInterval(keepAlive)
fs.writeFileSync(new URL(label + '.released', import.meta.url), session)
process.exitCode = resumed ? 1 : 0
`,
    )
  }
  chmodSync(path.join(dir, 'copilot'), 0o755)
  return path.join(dir, 'copilot')
}

function withEnv<T>(
  values: Record<string, string | undefined>,
  run: () => T,
): T {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  )

  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }

  try {
    return run()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

test('preflight names a flag the installed CLI no longer offers', () => {
  withEnv({ PANCREATOR_COPILOT_BIN: fakeCopilot() }, () => {
    assert.deepEqual(copilotCliPreflight().ok, true)
  })
  withEnv(
    { PANCREATOR_COPILOT_BIN: fakeCopilot({ omitFlag: '--available-tools' }) },
    () => {
      const result = copilotCliPreflight()

      assert.equal(result.ok, false)
      assert.deepEqual(result.missing_flags, ['--available-tools'])
    },
  )
})

test('resume failure and fresh fallback keep distinct live identities and explicit model failures', () => {
  const root = harnessRoot()
  const binary = fakeCopilot({ root })
  const live = {
    run_id: 'run-1',
    invocation_id: 'inv-1',
    role: 'stage',
    attempt: 1,
  }

  withEnv(
    {
      PANCREATOR_COPILOT_BIN: binary,
      OPENAI_API_KEY: FAKE_KEY,
      FAKE_MODEL: 'wrong-model',
    },
    () => {
      const adapter = createCopilotAdapter({
        root,
        live,
        workspaceDir: root,
        stage: stage('read_only'),
        persona: 'reviewer',
        mapping: parsePersonaMapping('copilot:gpt-5.6-sol[provider=openai]'),
      })
      const failed = adapter.run('private resume directive', 'sess-previous')
      assert.equal(failed.ok, false)
      assert.match(failed.error ?? '', /reported model/u)
      const fresh = withEnv({ FAKE_MODEL: 'gpt-5.6-sol' }, () =>
        adapter.run('private full card'),
      )
      assert.equal(fresh.ok, true, fresh.error ?? '')
      assert.equal(
        fresh.argv.some((argument) => argument.startsWith('--resume=')),
        false,
      )
      const directory = resolveRunLayout(root, live.run_id).evidence(
        '',
      ).absolute
      const identities = readdirSync(directory)
        .filter((name) => name.endsWith('.live.json'))
        .map(
          (name) =>
            JSON.parse(
              readFileSync(path.join(directory, name), 'utf8'),
            ) as DelegationLiveIdentity,
        )
      assert.equal(identities.length, 2)
      assert.notEqual(identities[0]?.launch_id, identities[1]?.launch_id)
      const records = identities.map((identity) =>
        loadDelegationLiveRecord(root, identity),
      )
      const resumed = records.find((record) => record?.resumed_from_session_id)
      const fallback = records.find(
        (record) => !record?.resumed_from_session_id,
      )
      assert.equal(resumed?.resumed_from_session_id, 'sess-previous')
      assert.ok(resumed?.ended_at)
      assert.match(resumed?.error ?? '', /reported model/u)
      assert.equal(fallback?.error, undefined)
      assert.match(fallback?.requested_session_id ?? '', /^[0-9a-f-]{36}$/u)
      assert.equal(fallback?.session_id, fallback?.requested_session_id)
      assert.equal(resumed?.requested_session_id, 'sess-previous')
    },
  )
})

test(
  'operator revision automatically resumes Copilot and falls back to a fresh full card after failure',
  { timeout: 180_000 },
  async (context) => {
    // Run creation preflights every external executor in the workflow. Use
    // a stub before creating the checkpoint, not just for the later dispatch.
    const run = withEnv(
      { PANCREATOR_COPILOT_BIN: fakeCopilot(), OPENAI_API_KEY: FAKE_KEY },
      () =>
        checkpoint('planning@created', {
          key: 'copilot-automatic-revision',
          fixture: (root) => {
            pinFixturePersonaModel(
              root,
              'planner',
              'copilot:gpt-5.6-sol[provider=openai]',
            )
            execFileSync('git', ['add', 'config.json'], { cwd: root })
            execFileSync(
              'git',
              ['commit', '-qm', 'Configure Copilot planner'],
              {
                cwd: root,
              },
            )
          },
        }),
    )
    const { root, runId } = run
    const binary = fakeCopilot({ revision: true, root })
    const directory = resolveRunLayout(root, runId).evidence('').absolute

    const records = (): DelegationLiveRecord[] =>
      readdirSync(directory)
        .filter((name) => name.endsWith('.live.json'))
        .map(
          (name) =>
            JSON.parse(
              readFileSync(path.join(directory, name), 'utf8'),
            ) as DelegationLiveIdentity,
        )
        .map((identity) => {
          const record = loadDelegationLiveRecord(root, identity)
          assert.ok(record)
          return record
        })
    // Keep each stub launch bounded independently, with headroom for the
    // coverage suite's low-priority, concurrent fixture and process work.
    const workerTimeoutMs = 60_000
    const handshakeSignal = () =>
      AbortSignal.any([context.signal, AbortSignal.timeout(75_000)])
    const dispatch = () => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
      import {delegateInvocation} from ${JSON.stringify(new URL('../../src/lib/engine.js', import.meta.url).href)}
      process.stdout.write(JSON.stringify(delegateInvocation(${JSON.stringify(root)},${JSON.stringify(runId)}, {timeoutMs: ${workerTimeoutMs}}).execution))
    `,
        ],
        {
          env: {
            ...process.env,
            PANCREATOR_COPILOT_BIN: binary,
            OPENAI_API_KEY: FAKE_KEY,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let stdout = ''
      let progress = ''
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk)
      })
      child.stderr.on('data', (chunk) => {
        progress += String(chunk)
      })
      const stop = () => child.kill('SIGTERM')
      context.signal.addEventListener('abort', stop, { once: true })
      const result = once(child, 'close').then(([code]) => {
        context.signal.removeEventListener('abort', stop)
        assert.equal(code, 0, progress)
        return JSON.parse(stdout) as ExternalDelegationRecord
      })
      const beforeExit = async <T>(pending: Promise<T>, phase: string) => {
        try {
          return await Promise.race([
            pending,
            result.then((execution) =>
              assert.fail(
                `dispatcher returned before ${phase}: ${JSON.stringify(execution)}`,
              ),
            ),
          ])
        } catch (error) {
          const acknowledged = [
            'session-first',
            'session-resume',
            'session-fallback',
          ]
            .filter((label) =>
              existsSync(path.join(path.dirname(binary), label + '.released')),
            )
            .join(', ')
          throw new Error(
            `Copilot revision ${phase}: ${String(error)}\n` +
              `Worker release acknowledgments: ${acknowledged || 'none'}\n${progress}`,
            { cause: error },
          )
        }
      }
      const observe = async (label: string) => {
        const file = path.join(path.dirname(binary), label + '.json')
        const signal = handshakeSignal()

        // The stub publishes its metadata before emitting session/result JSONL.
        // No socket connection or ordering of connection events is needed.
        while (!existsSync(file)) {
          await beforeExit(
            once(child.stderr, 'data', { signal }),
            `${label} readiness`,
          )
        }
        const { session } = JSON.parse(readFileSync(file, 'utf8')) as {
          session: string
        }

        while (!progress.includes(`"sessionId":"${session}","exitCode"`)) {
          await beforeExit(
            once(child.stderr, 'data', { signal }),
            `${label} result observation`,
          )
        }
        const record = records().find(
          (item) => item.session_id === session && !item.ended_at,
        )
        assert.ok(record?.child_pid && processIsAlive(record.child_pid))
        assert.equal(record.requested_session_id, session)
        assert.equal(record.ended_at, undefined)
        const mutex = operationMutexPath(root, runId)
        assert.doesNotThrow(() => withOperationMutex(mutex, () => undefined))
        const launchMutex = `${mutex}.delegate`
        assert.equal(
          Number(readFileSync(launchMutex, 'utf8').trim()),
          child.pid,
        )
        assert.throws(
          () => delegateInvocation(root, runId),
          /operation.*progress|busy|held|mutex/iu,
        )
        const invocationId = getRunState(root, runId).current_invocation?.id
        assert.ok(invocationId)
        const exceptionFile = resolveRunLayout(root, runId).evidence(
          `${invocationId}-worker-exception.json`,
        )
        writeJson(exceptionFile.absolute, {
          schema_version: 1,
          client_id: 'live-worker',
          affected: 'worker-ledger',
          classification: 'harness_defect',
          observed_defect:
            'A live delegation previously held the mutation mutex.',
          evidence: ['live-executor-handshake'],
          workaround: 'Serialize only state commits.',
          justification:
            'Keep worker accountability available during execution.',
          preserved_constraints: [
            'authorization',
            'scope',
            'event serialization',
          ],
          required_follow_up: 'Retain live delegation regression.',
        })
        const receipt = recordProceduralException(
          root,
          runId,
          exceptionFile.relative,
        )
        assert.equal(receipt.actor.invocation_id, invocationId)
        assert.equal(
          recordProceduralException(root, runId, exceptionFile.relative).id,
          receipt.id,
        )
        assert.ok(
          listProceduralExceptions(root, runId).some(
            (entry) => entry.id === receipt.id,
          ),
        )
        return record
      }
      return { child, result, beforeExit, observe, progress: () => progress }
    }
    let running: ReturnType<typeof dispatch> | undefined
    const release = (record: DelegationLiveRecord) => {
      assert.ok(record.child_pid && processIsAlive(record.child_pid))
      process.kill(record.child_pid, 'SIGUSR2')
    }
    const assertReleased = (label: string, record: DelegationLiveRecord) => {
      assert.equal(
        readFileSync(
          path.join(path.dirname(binary), label + '.released'),
          'utf8',
        ),
        record.session_id,
      )
    }

    try {
      const first = prepareInvocation(root, runId)
      assert.ok(first.invocation)
      running = dispatch()
      const initialLive = await running.observe('session-first')
      release(initialLive)
      const initial = await running.result
      assertReleased('session-first', initialLive)
      assert.equal(initial.delegation_kind, 'fresh')
      assert.equal(initial.session_id, initialLive.requested_session_id)
      assert.match(initial.session_id ?? '', /^[0-9a-f-]{36}$/u)
      const output = makeOutput(
        root,
        first.invocation,
        stageBySlug(runWorkflow(root, first.state), 'plan'),
        'success',
        first.state,
      )
      writeJson(path.join(root, first.invocation.output.path), output)
      assert.equal(
        submitAsSupervisor(root, runId, first.invocation.output.path).record
          .outcome,
        'success',
      )
      assert.equal(getRunState(root, runId).status, 'awaiting_operator')
      decideRun(root, runId, 'revise', 'Tighten the rollout risks.')
      attestRunCard(root, runId)
      const revision = prepareInvocation(root, runId).invocation
      assert.ok(revision)
      running = dispatch()
      const resumed = await running.observe('session-resume')
      assert.equal(resumed.resumed_from_session_id, initial.session_id)
      assert.equal(resumed.session_id, initial.session_id)
      const input = (session: string) =>
        JSON.parse(
          readFileSync(
            path.join(path.dirname(binary), session + '.json'),
            'utf8',
          ),
        ) as { argv: string[]; prompt: string }
      assert.ok(
        input('session-resume').argv.includes(`--resume=${initial.session_id}`),
      )
      assert.equal(
        input('session-resume').argv.some((arg) =>
          arg.startsWith('--session-id='),
        ),
        false,
      )
      assert.match(
        input('session-resume').prompt,
        /Tighten the rollout risks\./u,
      )
      assert.match(
        input('session-resume').prompt,
        /# Operator revision directive/u,
      )
      release(resumed)
      const fresh = await running.observe('session-fallback')
      assertReleased('session-resume', resumed)

      for (const record of [resumed, fresh]) {
        assert.equal(record.invocation_id, revision.invocation_id)
        assert.equal(record.attempt, revision.attempt)
        assert.equal(record.role, 'stage')
      }

      assert.equal(fresh.resumed_from_session_id, undefined)
      assert.notEqual(fresh.requested_session_id, resumed.requested_session_id)
      assert.notEqual(fresh.launch_id, resumed.launch_id)
      assert.match(fresh.launch_id, /^[0-9a-f-]{36}$/u)
      assert.match(resumed.launch_id, /^[0-9a-f-]{36}$/u)
      assert.ok(loadDelegationLiveRecord(root, resumed)?.ended_at)
      assert.match(
        loadDelegationLiveRecord(root, resumed)?.error ?? '',
        /reported exit code 1/u,
      )
      assert.equal(
        input('session-fallback').argv.some((arg) =>
          arg.startsWith('--resume='),
        ),
        false,
      )
      assert.equal(
        input('session-fallback').prompt,
        withInitialPolicyReminder(
          revision,
          readFileSync(
            resolveRunLayout(root, runId).invocation(
              revision.invocation_id,
              '.md',
            ).absolute,
            'utf8',
          ),
        ),
      )
      release(fresh)
      const final = await running.result
      assertReleased('session-fallback', fresh)
      assert.equal(final.delegation_kind, 'resume_fallback')
      assert.equal(final.is_error, false)
      assert.equal(final.resumed_from_session_id, initial.session_id)
      assert.equal(final.session_id, fresh.requested_session_id)
      assert.equal(final.session_id, fresh.session_id)
      assert.equal(final.resume_attempt?.exit_code, 1)
      assert.equal(final.resume_attempt?.timed_out, false)
      assert.ok(final.resume_attempt)
      assert.ok(existsSync(path.join(root, final.resume_attempt.stderr_path)))
      assert.match(
        readFileSync(path.join(root, final.resume_attempt.stdout_path), 'utf8'),
        /"exitCode":1/u,
      )
      assert.equal(final.reported_model, 'gpt-5.6-sol')
      assert.equal(final.model_verification?.status, 'compared')
      assert.equal(
        getRunState(root, runId).external_executor_sessions?.plan?.session_id,
        fresh.session_id,
      )
      assert.equal(existsSync(operationMutexPath(root, runId)), false)
      assert.equal(
        existsSync(`${operationMutexPath(root, runId)}.delegate`),
        false,
      )
      const workerEntries = listProceduralExceptions(root, runId)
      assert.equal(workerEntries.length, 2)
      assert.deepEqual(
        new Set(workerEntries.map((entry) => entry.actor.invocation_id)),
        new Set([first.invocation.invocation_id, revision.invocation_id]),
      )
      assert.equal(new Set(records().map((record) => record.launch_id)).size, 3)

      for (const record of records()) {
        assert.ok(record.ended_at)
        assert.equal(
          record.invocation_id === first.invocation.invocation_id ||
            record.invocation_id === revision.invocation_id,
          true,
        )
        assert.equal(processIsAlive(record.child_pid ?? 0), false)
        const events = readFileSync(
          delegationLivePaths(root, record).events,
          'utf8',
        )
        assert.equal((events.match(/"kind":"completion"/gu) ?? []).length, 1)
        assert.ok(!events.includes(FAKE_KEY))
      }
      assert.equal(
        (running.progress().match(/"type":"result"/gu) ?? []).length,
        2,
      )
      assert.ok(!running.progress().includes(FAKE_KEY))
    } finally {
      running?.child.kill('SIGTERM')
      await running?.result.catch(() => {})
    }
  },
)

test('the adapter pipes the card on stdin, trusts the workspace, and redacts the key', () => {
  const root = harnessRoot()
  const binary = fakeCopilot({ root })
  const binDir = path.dirname(binary)

  withEnv(
    {
      PANCREATOR_COPILOT_BIN: binary,
      OPENAI_API_KEY: FAKE_KEY,
      FAKE_MODEL: 'gpt-5.6-sol',
      CURSOR_CONVERSATION_ID: 'supervisor-conversation',
    },
    () => {
      const adapter = createCopilotAdapter({
        root,
        workspaceDir: root,
        stage: stage('read_only'),
        persona: 'reviewer',
        mapping: parsePersonaMapping(
          'copilot:gpt-5.6-sol[provider=openai,effort=high]',
        ),
      })
      const result = adapter.run('# Card body', 'sess-0')

      assert.equal(result.ok, true, result.error ?? 'adapter failed')
      assert.equal(result.session_id, 'sess-0')
      assert.equal(result.reported_model, 'gpt-5.6-sol')
      assert.deepEqual(result.model_verification, {
        status: 'compared',
        expected_model: 'gpt-5.6-sol',
      })
      assert.equal(
        readFileSync(path.join(binDir, 'stdin.txt'), 'utf8'),
        '# Card body',
      )
      assert.deepEqual(
        readFileSync(path.join(binDir, 'env.txt'), 'utf8')
          .split('\n')
          .slice(0, 4),
        ['true', 'openai', 'copilot-cli', 'unset'],
      )

      const argv = readFileSync(path.join(binDir, 'argv.txt'), 'utf8')

      assert.match(argv, /^--reasoning-effort\nhigh$/mu)
      assert.match(argv, /^--resume=sess-0$/mu)
      assert.ok(!argv.includes('Card body'))
      assert.ok(!argv.includes(FAKE_KEY))
      assert.ok(!result.argv.join(' ').includes(FAKE_KEY))
      assert.ok(!result.stdout.includes(FAKE_KEY))
      assert.match(result.stdout, /done \[REDACTED\]/u)
    },
  )
})

test('the adapter fails when the stream names another model', () => {
  const root = harnessRoot()

  withEnv(
    {
      PANCREATOR_COPILOT_BIN: fakeCopilot({ root }),
      OPENAI_API_KEY: FAKE_KEY,
      FAKE_MODEL: 'gpt-6-luna',
    },
    () => {
      const result = createCopilotAdapter({
        root,
        workspaceDir: root,
        stage: stage('source_allowed'),
        persona: 'coder',
        mapping: parsePersonaMapping('copilot:gpt-5.6-sol[provider=openai]'),
      }).run('# Card')

      assert.equal(result.ok, false)
      assert.equal(result.is_error, true)
      assert.match(result.error ?? '', /reported model 'gpt-6-luna'/u)
    },
  )
})

test('a worktree worker launches with the projected hooks and its persona agent beside it', () => {
  const root = harnessRoot()
  const workspace = createTestTempDirectory('copilot-worktree-')
  const binary = fakeCopilot({ root })

  mkdirSync(path.join(root, '.github', 'hooks'), { recursive: true })
  mkdirSync(path.join(root, '.github', 'agents'), { recursive: true })
  writeFileSync(
    path.join(root, '.github/hooks/pan-hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: {
        preToolUse: [
          {
            type: 'command',
            bash: 'bin/pan-hook-adapter --fail-closed preToolUse pan-hook-deny-await-shell',
          },
        ],
      },
    }),
  )
  writeFileSync(path.join(root, '.github/agents/pan-coder.agent.md'), '---\n')

  withEnv(
    {
      PANCREATOR_COPILOT_BIN: binary,
      OPENAI_API_KEY: FAKE_KEY,
      FAKE_MODEL: 'gpt-5.6-sol',
    },
    () => {
      const result = createCopilotAdapter({
        root,
        workspaceDir: workspace,
        stage: stage('source_allowed'),
        persona: 'coder',
        mapping: parsePersonaMapping('copilot:gpt-5.6-sol[provider=openai]'),
      }).run('# Card')

      assert.equal(result.ok, true, result.error ?? 'adapter failed')
    },
  )

  const hooks = JSON.parse(
    readFileSync(path.join(workspace, '.github/hooks/pan-hooks.json'), 'utf8'),
  ) as { hooks: { preToolUse: { bash: string }[] } }
  const argv = readFileSync(path.join(path.dirname(binary), 'argv.txt'), 'utf8')

  assert.equal(
    hooks.hooks.preToolUse[0]?.bash,
    `${path.resolve(root)}/bin/pan-hook-adapter --fail-closed preToolUse pan-hook-deny-await-shell`,
  )
  assert.equal(
    readFileSync(
      path.join(workspace, '.github/agents/pan-coder.agent.md'),
      'utf8',
    ),
    '---\n',
  )
  assert.match(argv, /^--agent\npan-coder$/mu)
  assert.ok(argv.includes(`--add-dir\n${path.resolve(root)}\n`))
})
