import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { BUILT_IN, listArchitectures } from '../folders.js'
import { citedFile, createArchitectureServer } from '../serve.js'

const DOC = {
  format: 'interactive-architecture',
  version: 1,
  source: { root: '..' },
  nodes: [
    { id: 'a', kind: 'operation', label: 'A', refs: [{ path: 'src/a.js' }] },
  ],
  edges: [],
}

let folder
let server
let base

before(async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'architecture-'))
  folder = path.join(project, 'maps')
  await mkdir(folder)
  await mkdir(path.join(project, 'src'))
  await writeFile(path.join(folder, 'example.json'), JSON.stringify(DOC))
  await writeFile(path.join(project, 'src/a.js'), 'const a = 1\n')
  await writeFile(path.join(project, 'secret.txt'), 'secret')
  server = createArchitectureServer([BUILT_IN, folder])
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  server.close()
  server.closeAllConnections()
  await rm(path.dirname(folder), { recursive: true, force: true })
})

const url = (name) => `${base}/api/architectures/${name}`
const put = (name, body, type = 'application/json') =>
  fetch(url(name), { method: 'PUT', headers: { 'content-type': type }, body })

test('architectures come from the built-in folder and every added one', async () => {
  const names = await (await fetch(`${base}/api/architectures`)).json()
  assert.ok(names.includes('pancreator-workflows'))
  assert.ok(names.includes('example'))
  const files = await listArchitectures([folder, folder])
  assert.deepEqual([...files.keys()], ['example'])
})

test('a saved architecture reopens exactly as it was saved', async () => {
  const doc = {
    ...DOC,
    layout: {
      positions: { a: { x: 12, y: 34 } },
      camera: { x: 1, y: 2, k: 1 },
    },
  }
  assert.equal((await put('example', JSON.stringify(doc))).status, 200)
  assert.deepEqual(await (await fetch(url('example'))).json(), doc)
})

test('an invalid save is refused and changes nothing', async () => {
  const file = path.join(folder, 'example.json')
  const saved = await readFile(file, 'utf8')
  assert.equal((await put('example', '{')).status, 400)
  assert.equal((await put('example', '{"nodes":[]}')).status, 422)
  assert.equal((await put('example', saved, 'text/plain')).status, 415)
  assert.equal((await put('unknown', saved)).status, 404)
  assert.equal(await readFile(file, 'utf8'), saved)
})

test('only cited files inside the source root can be read', async () => {
  const read = (cited) =>
    fetch(`${url('example')}/source?path=${encodeURIComponent(cited)}`)
  assert.equal(await (await read('src/a.js')).text(), 'const a = 1\n')
  for (const cited of ['secret.txt', '../x', '/etc/passwd', '']) {
    assert.equal((await read(cited)).status, 404, cited)
  }
  const escape = { ...DOC, nodes: [{ refs: [{ path: '../../out.txt' }] }] }
  const file = path.join(folder, 'example.json')
  assert.equal(citedFile(escape, '../../out.txt', file), null)
  assert.equal((await fetch(`${base}/serve.js`)).status, 404)
  assert.equal((await fetch(`${base}/src/..%2fserve.js`)).status, 404)
})

test('requests for another host name are refused', async () => {
  const status = await new Promise((done) => {
    const headers = { host: 'example.com' }
    request(`${base}/api/architectures`, { headers }, (res) => {
      res.resume()
      done(res.statusCode)
    }).end()
  })
  assert.equal(status, 403)
})
