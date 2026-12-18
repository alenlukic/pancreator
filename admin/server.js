import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node-pty'
import { WebSocketServer } from 'ws'
import { commands } from './catalog.js'
import { build } from './public/args.js'

const files = new Map([
  ['/', 'public/index.html'],
  ['/style.css', 'public/style.css'],
  ['/app.js', 'public/app.js'],
  ['/args.js', 'public/args.js'],
  ['/catalog.js', 'catalog.js'],
  ['/icons.js', 'node_modules/lucide/dist/umd/lucide.min.js'],
  ['/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
  ['/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ['/fit.js', 'node_modules/@xterm/addon-fit/lib/addon-fit.js'],
])
const root = fileURLToPath(new URL('../', import.meta.url))

function size({ cols, rows }) {
  if (![cols, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 1000))
    throw Error('Invalid terminal dimensions.')
  return [cols, rows]
}

export function consoleServer(catalog = commands) {
  let active
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 })
  const local = (req) =>
    req.headers.host === '127.0.0.1:' + server.address().port
  const server = createServer(async (req, res) => {
    const file = files.get(req.url)
    if (!local(req) || !file || req.method !== 'GET')
      return res.writeHead(404).end()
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
      req.headers.origin !== 'http://' + req.headers.host ||
      req.url !== '/run'
    )
      return socket.destroy()
    sockets.handleUpgrade(req, socket, head, (ws) => {
      let child, stopTimer, exitStatus
      let stopping = false
      const send = (message) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message))
      }
      const signalGroup = (pid, signal) => {
        try {
          process.kill(-pid, signal)
          return true
        } catch {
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
        if (!child || stopping) return
        stopping = true
        const pid = child.pid
        if (!signalGroup(pid, 'SIGTERM')) child.kill('SIGTERM')
        // The leader can exit while its process group still has live workers.
        stopTimer = setTimeout(() => {
          if (!signalGroup(pid, 'SIGKILL') && !exitStatus) child.kill('SIGKILL')
          if (exitStatus) finish()
          stopTimer = undefined
        }, 1500)
      }
      ws.on('close', stop)
      ws.on('error', stop)
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data)
          if (child) {
            if (msg.type === 'stop') stop()
            else if (msg.type === 'resize') child.resize(...size(msg))
            else if (msg.type === 'input' && typeof msg.data === 'string')
              child.write(msg.data)
            return
          }
          if (ws.readyState !== ws.OPEN) return
          if (active)
            throw Error('Another command is running. Wait for it to finish.')
          const command = catalog.find((c) => c.id === msg.id)
          if (!command || msg.type !== 'run') throw Error('Unknown command.')
          const { argv, confirmation, env } = build(command, msg.values)
          if (confirmation && msg.confirmed !== true)
            throw Error('Confirmation required.')
          const [cols, rows] = size(msg)
          const options = { cwd: root, cols, rows, name: 'xterm-256color' }
          if (Object.keys(env).length) options.env = { ...process.env, ...env }
          child = spawn(argv[0], argv.slice(1), options)
          active = stop
          child.onData((data) => send({ type: 'data', data }))
          send({ type: 'started' })
          child.onExit(({ exitCode, signal }) => {
            exitStatus = { exitCode, signal }
            if (!stopTimer || !signalGroup(child.pid, 0)) finish()
          })
        } catch (error) {
          send({ type: 'error', message: error.message })
          ws.close()
        }
      })
    })
  })
  server.shutdown = () => {
    active?.()
    for (const ws of sockets.clients) ws.terminate()
    server.close()
  }
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = consoleServer()
  server.listen(Number(process.env.ADMIN_PORT || 4311), '127.0.0.1', () => {
    console.log('Command console at http://127.0.0.1:' + server.address().port)
  })
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, server.shutdown)
}
