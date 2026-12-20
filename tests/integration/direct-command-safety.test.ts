import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { watchAttach } from '../../src/lib/watch/attach.js'
import {
  resolveShellRecord,
  watchProcess,
  processWatchExitCode,
} from '../../src/lib/watch/process.js'
import { createTestTempDirectory } from '../temp.js'
import {
  PAN_RUN,
  findLatestLogDir,
  readRecord,
  runEnv,
  runPanRun,
} from './pan-run-fixture.js'

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 10_000

  while (Date.now() < deadline) {
    try {
      if (check()) {
        return
      }
    } catch {
      /* record not yet written */
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('fixture observation deadline passed')
}

async function observe(root: string) {
  const logDir = findLatestLogDir(root)
  assert.ok(logDir)
  const locator = path.relative(root, logDir)
  const target = resolveShellRecord(root, locator)
  return watchProcess(root, {
    pid: target.pid,
    label: target.label,
    shellRecord: locator,
    cadenceSeconds: 0.05,
    timeoutSeconds: 2,
  })
}

test('WR06: explicit 143 is a status, not proven signal; attach preserves it', async () => {
  const root = createTestTempDirectory('direct-exit-')
  const command = runPanRun(['--', 'bash', '-c', 'exit 143'], { root })
  assert.equal(command.status, 143)
  const result = await observe(root)
  assert.equal(result.exit_status, 143)
  assert.equal(processWatchExitCode(result.state, result.exit_status), 143)
  assert.equal(result.command_observation?.signal, null)
  assert.equal(result.command_observation?.command_exit_code, 143)
  assert.equal(result.command_observation?.writer_custody, 'unknown')
  const attached = await watchAttach(root, { ledgers: [result.record_path] })
  assert.equal(attached.exit_code, 143)
  assert.deepEqual(
    attached.ledgers[0]?.latest_wake?.command_observation,
    result.command_observation,
  )
})

test('WR10: command exits while a descendant holds output; neither drain nor attach proves writer custody', async (t) => {
  const root = createTestTempDirectory('direct-drain-')
  const release = path.join(root, 'release')
  const child = spawn(
    PAN_RUN,
    [
      '--',
      'bash',
      '-c',
      '(while [ ! -e "$1" ]; do sleep 0.05; done; echo done) & exit 17',
      'fixture',
      release,
    ],
    {
      cwd: root,
      env: runEnv(root, { PAN_RUN_DRAIN_SECONDS: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const closed = once(child, 'close')
  child.stdout.resume()
  child.stderr.resume()
  t.after(() => {
    writeFileSync(release, '')
    child.kill()
  })
  await waitFor(() => readRecord(root).exit_code === 17)
  const result = await observe(root)
  assert.equal(result.exit_status, 17)
  assert.equal(result.command_observation?.output_drained, false)
  assert.equal(result.command_observation?.writer_custody, 'unknown')
  const attached = await watchAttach(root, { ledgers: [result.record_path] })
  assert.equal(attached.exit_code, 17)
  assert.equal(
    attached.ledgers[0]?.latest_wake?.command_observation?.output_drained,
    false,
  )
  writeFileSync(release, '')
  assert.equal((await closed)[0], 17)
  assert.equal(readRecord(root).output_drained, true)
  assert.equal(
    (await observe(root)).command_observation?.writer_custody,
    'unknown',
  )
})

test('WR09: raw process watch rejects self before arming', async () => {
  const root = createTestTempDirectory('direct-self-')
  await assert.rejects(
    watchProcess(root, {
      pid: process.pid,
      label: 'self',
      cadenceSeconds: 0.05,
      timeoutSeconds: 1,
    }),
    /own|enclosing|ancestor|itself/i,
  )
})
