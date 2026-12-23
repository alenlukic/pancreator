// Local server: static files, saved architectures and the source they cite.
// Usage: node serve.js [--port 4180] [--architectures <folder>]...

import { readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  foldersFrom,
  HERE,
  listArchitectures,
  options,
  sourceRoot,
} from './folders.js'
import { validate } from './src/architecture/model.js'

const DEFAULT_PORT = 4180
const MAX_BODY_BYTES = 20 * 1024 * 1024
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
}

/** Absolute path of a cited file, or null when the architecture omits it. */
export function citedFile(doc, cited, file) {
  const refs = [...doc.nodes, ...doc.edges].flatMap((item) => [
    ...(item.refs ?? []),
    ...(item.notes ?? []).flatMap((note) => note.refs ?? []),
  ])
  if (!refs.some((ref) => ref.path === cited)) return null
  const root = sourceRoot(doc, file)
  const target = path.resolve(root, cited)
  const inside = path.relative(root, target)
  const escapes = inside.startsWith('..') || path.isAbsolute(inside)
  return inside && !escapes ? target : null
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Too large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function saveArchitecture(req, file) {
  // A JSON content type makes browsers ask first, and this server never agrees.
  if (!req.headers['content-type']?.startsWith('application/json')) {
    return [415, 'Send JSON']
  }
  const doc = JSON.parse(await readBody(req))
  const errors = validate(doc)
  if (errors.length) return [422, errors.join('\n')]
  await writeFile(`${file}.tmp`, `${JSON.stringify(doc, null, 2)}\n`)
  await rename(`${file}.tmp`, file)
  return [200, 'Saved']
}

async function handle(req, folders) {
  // Refuse other host names so that a web page cannot reach this server by
  // pointing its own domain at 127.0.0.1.
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) {
    return [403, 'Forbidden']
  }
  const url = new URL(req.url, 'http://localhost')
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)

  if (parts[0] === 'api') {
    if (parts[1] !== 'architectures') return [404, 'Not found']
    const files = await listArchitectures(folders)
    if (parts.length === 2) {
      return [200, JSON.stringify([...files.keys()]), '.json']
    }
    const file = files.get(parts[2])
    if (!file) return [404, 'No such architecture']
    if (req.method === 'PUT') return saveArchitecture(req, file)
    const text = await readFile(file, 'utf8')
    if (parts[3] !== 'source') return [200, text, '.json']
    const cited = citedFile(
      JSON.parse(text),
      url.searchParams.get('path') ?? '',
      file,
    )
    return cited
      ? [200, await readFile(cited, 'utf8')]
      : [404, 'Not cited by this architecture']
  }

  const wanted = parts.length ? parts.join('/') : 'index.html'
  if (
    wanted !== 'index.html' &&
    !/^src\/([\w-]+\/)?[\w-]+\.\w+$/.test(wanted)
  ) {
    return [404, 'Not found']
  }
  return [
    200,
    await readFile(path.join(HERE, wanted), 'utf8'),
    path.extname(wanted),
  ]
}

function errorStatus(err) {
  if (err.status) return err.status
  if (err.code === 'ENOENT') return 404
  return err instanceof SyntaxError || err instanceof URIError ? 400 : 500
}

export const createArchitectureServer = (folders) =>
  createServer(async (req, res) => {
    let result
    try {
      result = await handle(req, folders)
    } catch (err) {
      result = [errorStatus(err), err.message]
    }
    const [status, text, type] = result
    res.writeHead(status, {
      'content-type': `${TYPES[type] ?? 'text/plain'}; charset=utf-8`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(text)
  })

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const port = Number(options(args, '--port')[0] ?? DEFAULT_PORT)
  const folders = foldersFrom(args)
  try {
    await listArchitectures(folders)
  } catch (err) {
    console.error(`Cannot read an architecture folder: ${err.message}`)
    process.exit(1)
  }
  const server = createArchitectureServer(folders)
  server.on('error', (err) => {
    console.error(
      err.code === 'EADDRINUSE'
        ? `Port ${port} is in use. Try: node serve.js --port ${port + 1}`
        : err.message,
    )
    process.exit(1)
  })
  server.listen(port, '127.0.0.1', () =>
    console.log(`Interactive Architecture: http://localhost:${port}`),
  )
}
