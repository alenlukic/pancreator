import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { readJson, readJsonRaw, sha256 } from '../../src/lib/io.js'
import { writeInvocationSnapshot } from '../../src/lib/artifact-storage.js'
import { watchAttach } from '../../src/lib/watch/attach.js'
import { checkpoint } from './delivery-helpers.js'
import { resolveOrCreateWorktree } from '../../src/lib/worktree/create.js'
import { worktreeCheckpoint } from './worktree-helpers.js'

test('pinned policy scopes hydrate exactly; corrupt content fails closed', () => {
  const { root, state, invocation } = checkpoint('standard@implement-prepared')

  assert.ok(invocation && state.current_invocation)

  const file = path.join(root, state.current_invocation.json_path)
  const expected = sha256(invocation)
  const raw = readJsonRaw(file) as {
    policy_snapshot_format: number
    policies: { policy_snapshot_sha256: string }[]
  }

  assert.equal(raw.policy_snapshot_format, 1)
  assert.equal(sha256(readJson(file)), expected)
  assert.ok(
    readFileSync(file).length <
      Buffer.byteLength(JSON.stringify(invocation, null, 2)),
  )
  const directory = path.join(path.dirname(file), 'policy-snapshots')
  const count = readdirSync(directory).length

  writeInvocationSnapshot(file, invocation)
  assert.equal(readdirSync(directory).length, count)
  assert.equal(sha256(readJson(file)), expected)
  writeFileSync(
    path.join(
      directory,
      `policy-snapshot-${raw.policies[0].policy_snapshot_sha256}.json`,
    ),
    '{}\n',
  )
  assert.throws(() => readJson(file), /checksum mismatch/u)
})

test('managed worktree attachment is idempotent from self and sibling checkouts', () => {
  const { root, worktrees } = worktreeCheckpoint('two-sources')
  const first = path.resolve(root, worktrees['source-one'].path)
  const second = path.resolve(root, worktrees['source-two'].path)

  assert.equal(
    resolveOrCreateWorktree(first, 'source-one', 'existing').path,
    '.',
  )
  assert.equal(
    path.resolve(
      first,
      resolveOrCreateWorktree(first, 'source-two', 'existing').path,
    ),
    second,
  )
  assert.equal(
    path.resolve(
      root,
      resolveOrCreateWorktree(root, 'source-one', 'existing').path,
    ),
    first,
  )
})

test('watchAttach follows main checkout shell ledgers from a linked worktree and rejects escapes', async () => {
  const { root, worktrees } = worktreeCheckpoint('two-sources')
  const linked = path.resolve(root, worktrees['source-one'].path)
  const ledgerRelative = 'runtime/logs/watch/linked-shell.jsonl'
  const ledgerAbsolute = path.join(root, ledgerRelative)

  mkdirSync(path.join(root, 'bin'), { recursive: true })
  writeFileSync(path.join(root, 'bin', 'pan-run'), '')
  mkdirSync(path.dirname(ledgerAbsolute), { recursive: true })
  writeFileSync(
    ledgerAbsolute,
    [
      JSON.stringify({
        schema_version: 1,
        event: 'session_started',
        watch_session_id: 'linked-session',
        watcher_pid: process.pid,
      }),
      JSON.stringify({
        schema_version: 1,
        event: 'wake',
        watch_session_id: 'linked-session',
        wake: 1,
        terminal_state: 'exited',
      }),
    ].join('\n') + '\n',
  )

  const byRelative = await watchAttach(linked, {
    ledgers: [ledgerRelative],
    timeoutSeconds: 5,
    cadenceSeconds: 0.1,
  })
  const byAbsolute = await watchAttach(linked, {
    ledgers: [ledgerAbsolute],
    timeoutSeconds: 5,
    cadenceSeconds: 0.1,
  })

  assert.equal(byRelative.state, 'attach_completed')
  assert.equal(byRelative.exit_code, 0)
  assert.equal(byAbsolute.state, 'attach_completed')
  assert.equal(byAbsolute.exit_code, 0)

  await assert.rejects(
    () =>
      watchAttach(linked, {
        ledgers: ['../escape.jsonl'],
        timeoutSeconds: 5,
        cadenceSeconds: 0.1,
      }),
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'PATH_ESCAPE',
  )
  await assert.rejects(
    () =>
      watchAttach(linked, {
        ledgers: [path.join(root, 'README.md')],
        timeoutSeconds: 5,
        cadenceSeconds: 0.1,
      }),
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'PATH_ESCAPE',
  )
})
