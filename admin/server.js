import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node-pty'
import { WebSocketServer } from 'ws'
import { commands, installationUpdate } from './catalog.js'
import { sessionView, checkReview } from './debloat.js'
import { build } from './public/args.js'
import { commandEnvironment, installationRegistry } from './installations.js'

const loopback = '127.0.0.1'
const defaultPort = 4311
const termWaitMs = 2500
const haltWaitMs = 2000

export function listeningPids(port, listenHost = loopback) {
  const run = spawnSync(
    'lsof',
    ['-nP', '-t', `-iTCP@${listenHost}:${port}`, '-sTCP:LISTEN'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
  )

  if (run.error) {
    if (run.error.code === 'ENOENT') {
      return []
    }

    throw run.error
  }

  return [
    ...new Set(
      (run.stdout ?? '')
        .split(/[\s,]+/)
        .map(Number)
        .filter((pid) => pid > 1),
    ),
  ]
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false
    }

    throw error
  }
}

export async function freePort(port, listenHost = loopback) {
  const self = process.pid
  const deadline = Date.now() + termWaitMs + 1500
  const escalateAt = Date.now() + termWaitMs

  while (Date.now() < deadline) {
    const pids = listeningPids(port, listenHost).filter((pid) => pid !== self)

    if (!pids.length) {
      return
    }

    const signal = Date.now() >= escalateAt ? 'SIGKILL' : 'SIGTERM'

    for (const pid of pids) {
      signalPid(pid, signal)
    }

    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  const leftover = listeningPids(port, listenHost).filter((pid) => pid !== self)

  if (leftover.length) {
    throw new Error(`Port ${port} still held by ${leftover.join(', ')}`)
  }
}

export async function listenExclusive(server, port, listenHost = loopback) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await freePort(port, listenHost)

    try {
      await new Promise((resolve, reject) => {
        const fail = (error) => {
          server.off('listening', ok)
          reject(error)
        }
        const ok = () => {
          server.off('error', fail)
          resolve()
        }

        server.once('error', fail)
        server.once('listening', ok)
        server.listen(port, listenHost)
      })
      return
    } catch (error) {
      const busy =
        error instanceof Error && 'code' in error && error.code === 'EADDRINUSE'

      if (!busy || attempt === 2) {
        throw error
      }
    }
  }
}

const files = new Map([
  ['/', 'public/index.html'],
  ['/style.css', 'public/style.css'],
  ['/app.js', 'public/app.js'],
  ['/workflow.js', 'public/workflow.js'],
  ['/debloat.js', 'public/debloat.js'],
  ['/args.js', 'public/args.js'],
  ['/catalog.js', 'catalog.js'],
  ['/icons.js', 'node_modules/lucide/dist/umd/lucide.min.js'],
  ['/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
  ['/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ['/fit.js', 'node_modules/@xterm/addon-fit/lib/addon-fit.js'],
])
const root = fileURLToPath(new URL('../', import.meta.url))

function size({ cols, rows }) {
  if (![cols, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 1000)) {
    throw new Error('Invalid terminal dimensions.')
  }

  return [cols, rows]
}

async function requestData(req) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 16_384) {
      throw new Error('Request is too large.')
    }
    chunks.push(chunk)
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Expected a request object.')
  }
  return result
}

export function consoleServer(
  catalog = [...commands, installationUpdate],
  { source = root, registry = installationRegistry(source) } = {},
) {
  let active
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 })
  const local = (req) => {
    const port = server.address().port
    const value = req.headers.host
    return value === `${loopback}:${port}` || value === `localhost:${port}`
  }
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/api/')) {
      if (
        !local(req) ||
        req.method !== 'POST' ||
        req.headers.origin !== `http://${req.headers.host}` ||
        req.headers['content-type'] !== 'application/json'
      ) {
        return res.writeHead(403).end()
      }
      const respond = (code, data) =>
        res
          .writeHead(code, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          .end(JSON.stringify(data))
      try {
        const data = await requestData(req)
        switch (req.url) {
          case '/api/installations':
            return respond(200, registry.list())
          case '/api/browse':
            return respond(200, await registry.browse(data.path))
          case '/api/register':
            if (typeof data.dryRun !== 'boolean') {
              throw new Error(
                'Specify whether to check or register this folder.',
              )
            }
            return respond(200, registry.register(data.path, data.dryRun))
          case '/api/installation-status':
            return respond(200, await registry.status(data.id))
          case '/api/debloat':
            return respond(200, sessionView(registry, data))
          default:
            return respond(404, { error: 'Unknown endpoint.' })
        }
      } catch (error) {
        return respond(400, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const file = files.get(req.url)

    if (!local(req) || !file || req.method !== 'GET') {
      return res.writeHead(404).end()
    }

    try {
      const data = await readFile(new URL(file, import.meta.url))
      res
        .writeHead(200, {
          'Content-Type':
            { js: 'text/javascript', css: 'text/css', html: 'text/html' }[
              file.split('.').pop()
            ] + '; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          'Cache-Control': 'no-store',
        })
        .end(data)
    } catch {
      res
        .writeHead(500)
        .end('Missing console assets. Run npm ci in the console directory.')
    }
  })

  server.on('upgrade', (req, socket, head) => {
    if (
      !local(req) ||
      req.headers.origin !== `http://${req.headers.host}` ||
      req.url !== '/run'
    ) {
      return socket.destroy()
    }

    sockets.handleUpgrade(req, socket, head, (ws) => {
      let child
      let stopTimer
      let exitStatus
      let stopping = false

      const send = (message) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(message))
        }
      }
      const signalGroup = (pid, signal) => {
        try {
          process.kill(-pid, signal)
          return true
        } catch {
          // The process group is already gone.
          return false
        }
      }

      function finish() {
        clearTimeout(stopTimer)
        child = active = undefined
        send({ type: 'exit', ...exitStatus, stopping })
        ws.close()
      }

      function stop() {
        if (!child || stopping) {
          return
        }

        stopping = true
        const pid = child.pid

        if (!signalGroup(pid, 'SIGTERM')) {
          child.kill('SIGTERM')
        }

        // The leader can exit while its process group still has live workers.
        stopTimer = setTimeout(() => {
          if (!signalGroup(pid, 'SIGKILL') && !exitStatus) {
            child.kill('SIGKILL')
          }

          if (exitStatus) {
            finish()
          }

          stopTimer = undefined
        }, 1500)
      }

      ws.on('close', stop)
      ws.on('error', stop)
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data)

          if (child) {
            if (msg.type === 'stop') {
              stop()
            } else if (msg.type === 'resize') {
              child.resize(...size(msg))
            } else if (msg.type === 'input' && typeof msg.data === 'string') {
              child.write(msg.data)
            }

            return
          }

          if (ws.readyState !== ws.OPEN) {
            return
          }

          if (active) {
            throw new Error(
              'Another command is running. Wait for it to finish.',
            )
          }

          const command = catalog.find((entry) => entry.id === msg.id)

          if (!command || msg.type !== 'run') {
            throw new Error('Unknown command.')
          }

          const selected = registry.resolve(msg.installation ?? 'local')
          if (
            command.installation === 'self' &&
            (selected.id !== 'local' || selected.kind === 'embedded')
          ) {
            throw new Error(
              'This command is unavailable for embedded installations.',
            )
          }
          if (
            command.installation === 'embedded' &&
            selected.kind !== 'embedded'
          ) {
            throw new Error('Select a registered embedded installation.')
          }
          if (command.targetFlag && registry.resolve('local').kind !== 'self') {
            throw new Error(
              'Start the console from the source checkout to update installations.',
            )
          }

          const { argv, confirmation, env } = build(command, msg.values, {
            dryRun: msg.dryRun,
            target: selected.target,
          })

          if (confirmation && msg.confirmed !== true) {
            throw new Error('Confirmation required.')
          }

          if (command.targetFlag && !msg.dryRun) {
            const { from, to } = msg.update ?? {}
            if (
              ![from, to].every(
                (commit) =>
                  typeof commit === 'string' &&
                  /^[a-f0-9]{40,64}$/.test(commit),
              )
            ) {
              throw new Error(
                'Check update eligibility before applying an update.',
              )
            }
            argv.push('--expect-from', from, '--expect-to', to)
          }

          if (
            command.id === 'debloat' &&
            !msg.dryRun &&
            msg.values.action === 'Apply selection'
          ) {
            checkReview(
              sessionView(registry, {
                installation: selected.id,
                session: msg.values.session,
              }),
              msg.review,
            )
            env.PANCREATOR_DEBLOAT_REVIEW = msg.review
          }
          const [cols, rows] = size(msg)
          const cwd = command.targetFlag ? source : selected.harness
          const options = {
            cwd,
            cols,
            rows,
            name: 'xterm-256color',
            env: commandEnvironment(cwd, env),
          }

          child = spawn(argv[0], argv.slice(1), options)
          active = stop
          child.onData((chunk) => send({ type: 'data', data: chunk }))
          send({ type: 'started' })
          child.onExit(({ exitCode, signal }) => {
            exitStatus = { exitCode, signal }

            if (!stopTimer || !signalGroup(child.pid, 0)) {
              finish()
            }
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          send({ type: 'error', message })
          ws.close()
        }
      })
    })
  })

  server.shutdown = () => {
    if (!server.closed) {
      active?.()

      for (const ws of sockets.clients) {
        ws.terminate()
      }

      sockets.close()
      server.closeAllConnections?.()
      server.closed = new Promise((resolve) => {
        server.close(() => resolve())
      })
    }

    return server.closed
  }

  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.ADMIN_PORT || defaultPort)
  const server = consoleServer()
  const halt = () => {
    const timer = setTimeout(() => process.exit(0), haltWaitMs)
    timer.unref()
    server.shutdown().finally(() => {
      clearTimeout(timer)
      process.exit(0)
    })
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, halt)
  }

  await listenExclusive(server, port)
  console.log(`Command console at http://${loopback}:${server.address().port}`)
}
