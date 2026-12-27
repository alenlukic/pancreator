import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { get } from 'node:http'
import { createServer } from 'node:net'
import { WebSocket, createWebSocketStream } from 'ws'
import { commands } from './catalog.js'
import { build } from './public/args.js'
import { consoleServer, freePort, listenExclusive } from './server.js'

async function holdPort(t, stubborn = false) {
  const ignore = stubborn
    ? "for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => {})\n"
    : ''
  const child = spawn(
    process.execPath,
    [
      '-e',
      ignore +
        `
        require('node:http').createServer(() => {}).listen(0, '127.0.0.1', function () {
          process.stdout.write(String(this.address().port))
        })
      `,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  t.after(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  })
  const [chunk] = await once(child.stdout, 'data')
  return { child, port: Number(String(chunk)) }
}

test('every command has a runnable example and unique ID', () => {
  assert.equal(
    new Set(commands.map((command) => command.id)).size,
    commands.length,
  )

  for (const command of commands) {
    assert.ok(command.description && command.category && command.name)
    const values = Object.fromEntries(
      (command.fields ?? [])
        .filter((field) => !field.when && !field.requires)
        .map((field) => [field.key, field.example ?? '']),
    )
    assert.ok(build(command, values).line)
  }

  for (const id of ['debloat', 'style', 'conform', 'cleanup']) {
    assert.ok(
      commands.some((command) => command.id === id),
      id,
    )
  }
  assert.ok(!commands.some(({ id }) => id === 'spend'))
  assert.deepEqual(
    build(
      commands.find(({ id }) => id === 'style'),
      {},
    ).argv,
    ['./bin/pan', 'style', 'repair'],
  )
  assert.deepEqual(
    build(
      commands.find(({ id }) => id === 'debloat'),
      {},
    ).argv,
    ['./bin/pan', 'debloat', 'scan'],
  )
})
async function fixture(t, extraCommands = []) {
  const server = consoleServer([
    {
      id: 'prompt',
      argv: [
        process.execPath,
        '-e',
        `
      console.log('Ready',process.stdin.isTTY)
      process.stdin.once('data',chunk=>{console.log('Received',String(chunk)); process.exit(3)})
    `,
      ],
    },
    { id: 'write', argv: ['echo', 'write'], confirm: 'Proceed?' },
    ...extraCommands,
  ])
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const host = `127.0.0.1:${server.address().port}`
  return async (id, origin = `http://${host}`, run = {}) => {
    const ws = new WebSocket(`ws://${host}/run`, { origin })
    await once(ws, 'open')
    const send = (msg) => ws.send(JSON.stringify(msg))
    const stream = createWebSocketStream(ws, { readableObjectMode: true })[
      Symbol.asyncIterator
    ]()
    const read = async () => JSON.parse((await stream.next()).value)
    send({ type: 'run', id, cols: 80, rows: 24, values: {}, ...run })
    return { send, read, ws }
  }
}

test('reject foreign origins, unknown commands and missing confirmation', async (t) => {
  const connect = await fixture(t)
  await assert.rejects(connect('prompt', 'https://example.org'))

  for (const id of ['unknown', 'write']) {
    const client = await connect(id)
    assert.equal((await client.read()).type, 'error')
  }
})

test('accept an explicit confirmation and keep user values out of flags', async (t) => {
  const connect = await fixture(t)
  const client = await connect('write', undefined, { confirmed: true })
  assert.equal((await client.read()).type, 'started')
  assert.match((await client.read()).data, /write/)
  assert.equal((await client.read()).exitCode, 0)

  const status = commands.find(({ id }) => id === 'status')
  assert.throws(
    () => build(status, { run: '--json' }),
    /cannot start with a dash/,
  )
  assert.throws(
    () => build(status, { run: 'run-001', extra: 'value' }),
    /Unexpected parameters/,
  )
  assert.deepEqual(build(status, { run: 'run one' }).argv, [
    './bin/pan',
    'status',
    'run one',
  ])
})

test('serve the console page and every client script', async (t) => {
  const server = consoleServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.shutdown())
  const base = `http://127.0.0.1:${server.address().port}`

  for (const asset of [
    '/',
    '/app.js',
    '/args.js',
    '/workflow.js',
    '/debloat.js',
    '/catalog.js',
    '/icons.js',
    '/xterm.js',
    '/fit.js',
  ]) {
    const response = await fetch(`${base}${asset}`)
    assert.equal(response.status, 200, asset)
    assert.match(
      response.headers.get('content-type'),
      asset === '/' ? /text\/html/ : /text\/javascript/,
    )
    assert.ok((await response.text()).length > 0)
  }
  const unlisted = await fetch(`${base}/server.js`)
  assert.equal(unlisted.status, 404)
  const localhost = await new Promise((resolve, reject) => {
    get(
      {
        hostname: '127.0.0.1',
        port: server.address().port,
        path: '/',
        headers: { host: `localhost:${server.address().port}` },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      },
    ).on('error', reject)
  })
  assert.equal(localhost, 200)
})

test(
  'stream a live prompt, accept input and report a nonzero exit',
  { timeout: 5000 },
  async (t) => {
    const connect = await fixture(t)
    const client = await connect('prompt')
    assert.equal((await client.read()).type, 'started')
    assert.match((await client.read()).data, /Ready true/)
    client.send({ type: 'resize', cols: 90, rows: 28 })
    client.send({ type: 'input', data: 'hello\r' })
    let output = ''

    while (true) {
      const msg = await client.read()

      if (msg.type === 'exit') {
        assert.equal(msg.exitCode, 3)
        break
      }

      output += msg.data
    }
    assert.match(output, /Received hello/)
  },
)

test(
  'pass catalog environment overrides to the child process',
  { timeout: 5000 },
  async (t) => {
    const server = consoleServer([
      {
        id: 'env',
        argv: [
          process.execPath,
          '-e',
          'process.stdout.write(process.env.TRAIT_WORKERS || "")',
        ],
        fields: [
          { key: 'traitWorkers', label: 'Trait workers', env: 'TRAIT_WORKERS' },
        ],
      },
    ])
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.shutdown())
    const host = `127.0.0.1:${server.address().port}`
    const ws = new WebSocket(`ws://${host}/run`, {
      origin: `http://${host}`,
    })
    await once(ws, 'open')
    const stream = createWebSocketStream(ws, { readableObjectMode: true })[
      Symbol.asyncIterator
    ]()
    ws.send(
      JSON.stringify({
        type: 'run',
        id: 'env',
        cols: 80,
        rows: 24,
        values: { traitWorkers: '4' },
      }),
    )
    let output = ''
    let started = false

    while (true) {
      const msg = JSON.parse((await stream.next()).value)

      if (msg.type === 'started') {
        started = true
        continue
      } else if (msg.type === 'exit') {
        assert.equal(msg.exitCode, 0)
        break
      } else if (msg.type === 'data') {
        output += msg.data
      }
    }
    assert.equal(started, true)
    assert.match(output, /4/)
  },
)

test(
  'prevent overlapping runs and stop a running process',
  { timeout: 5000 },
  async (t) => {
    const connect = await fixture(t)
    const client = await connect('prompt')
    assert.equal((await client.read()).type, 'started')
    assert.match((await client.read()).data, /Ready true/)
    const second = await connect('prompt')
    assert.match((await second.read()).message, /running/)
    client.send({ type: 'stop' })
    assert.equal((await client.read()).stopping, true)
  },
)

test(
  'stopping also kills workers that outlive the terminal process',
  { timeout: 6000 },
  async (t) => {
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    t.after(() => listener.close())
    const connected = once(listener, 'connection')
    const stubbornWorker = `
    for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => {})
    const socket = require('node:net').connect(${listener.address().port}, '127.0.0.1')
    socket.on('close', () => process.exit())
  `
    const connect = await fixture(t, [
      {
        id: 'parent',
        argv: [
          process.execPath,
          '-e',
          `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(stubbornWorker)}], { stdio: 'ignore' })
    `,
        ],
      },
    ])
    const client = await connect('parent')
    assert.equal((await client.read()).type, 'started')
    const [worker] = await connected
    t.after(() => worker.destroy())
    const closed = once(worker, 'close')
    client.send({ type: 'stop' })
    assert.equal((await client.read()).stopping, true)
    await closed
  },
)

test('shutdown releases the listen port', async (t) => {
  const first = consoleServer([])
  first.listen(0, '127.0.0.1')
  await once(first, 'listening')
  const port = first.address().port
  await first.shutdown()
  const second = consoleServer([])
  t.after(() => second.shutdown())
  second.listen(port, '127.0.0.1')
  await once(second, 'listening')
  assert.equal(second.address().port, port)
})

test('listenExclusive replaces a previous occupant', async (t) => {
  const { port } = await holdPort(t)
  const server = consoleServer([])
  t.after(() => server.shutdown())
  await listenExclusive(server, port)
  assert.equal(server.address().port, port)
  const response = await fetch(`http://127.0.0.1:${port}/`)
  assert.equal(response.status, 200)
})

test(
  'freePort SIGKILLs an occupant that ignores SIGTERM',
  { timeout: 8000 },
  async (t) => {
    const { child, port } = await holdPort(t, true)
    const exited = once(child, 'exit')
    await freePort(port)
    await exited
    const probe = createServer()
    t.after(() => probe.close())
    probe.listen(port, '127.0.0.1')
    await once(probe, 'listening')
    assert.equal(probe.address().port, port)
  },
)
