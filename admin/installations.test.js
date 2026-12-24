import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { installationRegistry } from './installations.js'
import { consoleServer } from './server.js'
import { commands, installationUpdate, navigationFor } from './catalog.js'
import { build } from './public/args.js'

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'pan-admin-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source')
  const target = path.join(root, 'local project')
  const marker = path.join(target, '.pancreator', 'install.json')
  mkdirSync(source)
  mkdirSync(path.dirname(marker), { recursive: true })
  writeFileSync(marker, JSON.stringify({ schema_version: 4, version: '1.0.0' }))
  const file = path.join(root, 'runtime', 'installations.json')
  return {
    root,
    source,
    target,
    file,
    registry: installationRegistry(source, file),
  }
}

test('check, register, deduplicate and retain an unavailable embedded target', async (t) => {
  const { root, source, target, file, registry } = fixture(t)
  assert.deepEqual(
    registry.list().map(({ kind }) => kind),
    ['self'],
  )
  assert.ok((await registry.browse(root)).folders.includes('local project'))
  assert.throws(
    () => registry.register(source, true),
    /Invalid embedded installation/,
  )
  assert.equal(registry.register(target, true).status, 'eligible')
  assert.equal(existsSync(file), false)
  assert.equal(registry.register(target, false).status, 'registered')
  assert.equal(
    registry.register(path.join(target, '..', 'local project'), false).status,
    'duplicate',
  )
  const restarted = installationRegistry(source, file)
  assert.equal(restarted.list()[1].version, '1.0.0')
  renameSync(target, `${target} moved`)
  assert.ok(restarted.list()[1].unavailable)
  assert.throws(() => restarted.resolve(target))
})

test('only local and registered embedded targets have Harness navigation', (t) => {
  const { registry, target } = fixture(t)
  const harness = path.join(target, '.pancreator')
  const installed = installationRegistry(harness)
  const registered = registry.register(target, false).installation
  const local = installed.resolve('local')
  assert.deepEqual(local, { ...registered, id: 'local' })
  for (const entry of [local, registered]) {
    const menu = navigationFor(entry)
    assert.deepEqual(
      menu.filter(({ category }) => category === 'Harness').map(({ id }) => id),
      ['host', 'style', 'lint', 'runs', 'manage-run', 'goal-status'],
    )
    assert.ok(menu.every(({ installation }) => installation !== 'self'))
  }
  writeFileSync(
    path.join(harness, 'config_overrides.json'),
    JSON.stringify({ installation_mode: 'detached', workspace_root: target }),
  )
  assert.throws(() => registry.resolve(registered.id), /Only embedded/)
  assert.ok(installed.list()[0].unavailable)
  for (const entry of [
    registry.resolve('local'),
    installationRegistry(harness).resolve('local'),
  ]) {
    const menu = navigationFor(entry)
    assert.ok(!menu.some(({ category }) => category === 'Harness'))
    assert.ok(menu.some(({ id }) => id === 'status'))
  }
})

test('run and lint previews omit mutation parameters and real actions require confirmation', () => {
  const manage = commands.find(({ id }) => id === 'manage-run')
  const lint = commands.find(({ id }) => id === 'lint')
  for (const [command, values, expected, preview] of [
    [
      manage,
      { action: 'Pause', run: 'one', note: 'check tests' },
      ['pause', 'one', '--note', 'check tests'],
      ['status', 'one'],
    ],
    [
      manage,
      { action: 'Resume', run: 'one', worktree: 'dev' },
      ['resume', 'one', '--worktree', 'dev'],
      ['status', 'one'],
    ],
    [
      lint,
      { action: 'Run static checks', worktree: 'dev' },
      ['repository-check', 'static', '--worktree', 'dev'],
      ['repository-check', 'validate'],
    ],
  ]) {
    const actual = build(command, values)
    assert.ok(actual.confirmation)
    assert.deepEqual(actual.argv, ['./bin/pan', ...expected])
    const dry = build(command, values, { dryRun: true })
    assert.equal(dry.confirmation, undefined)
    assert.deepEqual(dry.argv, ['./bin/pan', ...preview])
  }
  assert.throws(() => build(manage, { action: 'Pause' }), /Run ID/)
  assert.throws(
    () => build(manage, { action: 'Resume', run: 'one', note: 'no' }),
    /Unexpected/,
  )
})

test('the server runs Harness commands in the selected harness and enforces scope', async (t) => {
  const { registry, source, target } = fixture(t)
  const { harness, id } = registry.register(target, false).installation
  const probe = commands.map((entry) => ({
    ...entry,
    argv: [
      process.execPath,
      '-e',
      'console.log(process.cwd(), process.env.PANCREATOR_ROOT, ...process.argv.slice(1))',
      '--',
      ...entry.argv.slice(1),
    ],
  }))
  const server = consoleServer(probe, { source, registry })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const host = `127.0.0.1:${server.address().port}`
  async function execute(command, values = {}, extra = {}) {
    const ws = new WebSocket(`ws://${host}/run`, { origin: `http://${host}` })
    let output = ''
    ws.on('message', (data) => {
      const msg = JSON.parse(data)
      output += msg.message ?? msg.data ?? ''
    })
    await once(ws, 'open')
    ws.send(
      JSON.stringify({
        type: 'run',
        id: command,
        installation: id,
        values,
        cols: 120,
        rows: 24,
        ...extra,
      }),
    )
    await once(ws, 'close')
    return output.trim()
  }
  assert.equal(
    await execute('host', { action: 'Cursor' }, { dryRun: true }),
    `${harness} ${harness} host cursor --dry-run`,
  )
  assert.equal(
    await execute('style', { action: 'Repair' }, { dryRun: true }),
    `${harness} ${harness} style scan`,
  )
  assert.match(
    await execute('manage-run', { action: 'Pause', run: 'one' }),
    /Confirmation required/,
  )
  assert.match(
    await execute('host', { action: 'Cursor' }),
    /Confirmation required/,
  )
  assert.match(
    await execute('lint', {}, { installation: 'local' }),
    /embedded installation/,
  )
  assert.match(await execute('debloat'), /unavailable/)
  assert.match(
    await execute('style', {}, { installation: source }),
    /registered installation/,
  )
})

test('installation endpoints enforce local origin and registration', async (t) => {
  const { source, target, registry } = fixture(t)
  const server = consoleServer(undefined, { source, registry })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const origin = `http://127.0.0.1:${server.address().port}`
  const post = (endpoint, data, requestOrigin = origin) =>
    fetch(`${origin}/api/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: requestOrigin },
      body: JSON.stringify(data),
    })
  assert.equal(
    (
      await post(
        'register',
        { path: target, dryRun: false },
        'http://example.test',
      )
    ).status,
    403,
  )
  assert.equal((await post('installation-status', { id: target })).status, 400)
  assert.equal((await post('register', { path: target })).status, 400)
  const result = await post('register', { path: target, dryRun: false })
  assert.equal(result.status, 200)
  assert.equal((await result.json()).status, 'registered')
})

test('switch action and preview together, and reject inputs belonging to another action', () => {
  const style = commands.find(({ id }) => id === 'style')
  const repair = build(style, {
    action: 'Repair',
    scope: 'Since a Git ref',
    since: 'main',
  })
  assert.deepEqual(repair.argv.slice(2), ['repair', '--since', 'main'])
  assert.ok(repair.steps.some((step) => step.includes('cursor-agent')))
  const preview = build(
    style,
    { action: 'Repair', scope: 'Since a Git ref', since: 'main' },
    { dryRun: true },
  )
  assert.deepEqual(preview.argv.slice(2), ['scan', '--since', 'main'])
  assert.equal(preview.confirmation, undefined)
  const checkpoint = build(style, { action: 'Checkpoint' }, { dryRun: true })
  assert.deepEqual(checkpoint.argv.slice(2), ['checkpoint', '--dry-run'])
  assert.ok(checkpoint.steps.some((step) => step.includes('checkpoint')))
  assert.throws(
    () => build(style, { action: 'Checkpoint', since: 'main' }),
    /Unexpected parameters/,
  )
  assert.throws(
    () => build(installationUpdate, { target: '/tmp/arbitrary' }),
    /Unexpected parameters/,
  )
  assert.throws(() => build(installationUpdate, {}), /Select a registered/)
  const verification = commands.find(({ id }) => id === 'verification')
  assert.match(build(verification, {}).steps.at(-1), /active default/)
  assert.match(
    build(verification, { run: 'run-001' }).steps.at(-1),
    /report its verification level/,
  )
})
