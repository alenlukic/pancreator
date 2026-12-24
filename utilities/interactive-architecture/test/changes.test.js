import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

import { changes } from '../changes.js'
import { HERE } from '../folders.js'

const SOURCE = `import { tax } from './tax.js'

export function price(item) {
  return item.cost + tax(item)
}

export function label(item) {
  return item.name
}
`

let project
let file

const git = (...args) =>
  execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim()

function commit() {
  git('add', '-A')
  git(
    ...['-c', 'user.name=Test', '-c', 'user.email=test@example.com'],
    ...['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'],
    ...['commit', '-q', '-m', 'x'],
  )
  return git('rev-parse', '--short', 'HEAD')
}

const write = (name, text) => writeFile(path.join(project, name), text)
const load = async () => JSON.parse(await readFile(file, 'utf8'))
const save = (doc) => writeFile(file, `${JSON.stringify(doc, null, 2)}\n`)
const run = (script, ...args) =>
  spawnSync(
    process.execPath,
    [
      path.join(HERE, script),
      ...['shop', '--architectures', path.dirname(file), ...args],
    ],
    { encoding: 'utf8' },
  )

beforeEach(async () => {
  project = await mkdtemp(path.join(os.tmpdir(), 'architecture-'))
  await mkdir(path.join(project, 'src'))
  await mkdir(path.join(project, 'maps'))
  file = path.join(project, 'maps/shop.json')
  await write('src/shop.js', SOURCE)
  await write('notes.md', 'x\n')
  git('init', '-q')
  const node = (id, text) => ({
    id,
    kind: 'operation',
    label: id,
    refs: [{ path: 'src/shop.js', symbol: id, ...(text && { text }) }],
  })
  await save({
    format: 'interactive-architecture',
    version: 1,
    source: { root: '..', commit: commit() },
    nodes: [node('price', 'tax(item)'), node('label')],
    edges: [
      {
        id: 'price>label',
        from: 'price',
        to: 'label',
        kind: 'data',
        label: 'x',
        refs: [{ path: 'src/shop.js', text: 'return item.name' }],
      },
    ],
  })
})

afterEach(() => rm(project, { recursive: true, force: true }))

test('code that only moved needs no review', async () => {
  await write('src/shop.js', `// A comment.\n\n${SOURCE}`)
  const { gone, changed, uncited, elsewhere } = await changes(
    await load(),
    file,
  )
  assert.deepEqual([gone.size, changed.size], [0, 0])
  assert.deepEqual([uncited, elsewhere], [[], 0])
  assert.match(run('changes.js').stdout, /Nothing to review/)
})

test('a changed function is listed with each part of the map that cites it', async () => {
  await write('src/shop.js', SOURCE.replace('item.name\n', 'item.name || 1\n'))
  commit()
  const { gone, changed } = await changes(await load(), file)
  assert.equal(gone.size, 0)
  assert.deepEqual(
    [...changed].map(([ref, owners]) => [ref, ...owners]),
    [
      ['src/shop.js label', 'node label'],
      ['src/shop.js "return item.name"', 'edge price>label'],
    ],
  )
})

test('removed code is gone, and a new module beside it is uncited', async () => {
  await write('src/shop.js', SOURCE.replace('price', 'total'))
  await write('src/tax.js', 'export const tax = () => 0\n')
  await write('notes.md', 'y\n')
  const { gone, uncited, elsewhere } = await changes(await load(), file)
  assert.deepEqual([...gone.keys()], ['src/shop.js price "tax(item)"'])
  assert.deepEqual(
    uncited.map((f) => [f.status, f.path]),
    [['A', 'src/tax.js']],
  )
  assert.equal(elsewhere, 1)
})

test('a map without a known commit asks for a full review', async () => {
  const doc = await load()
  doc.source.commit = 'abcdef0'
  await save(doc)
  const result = run('changes.js')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not a commit.*Review the whole map/)
})

test('a stamp records the commit only when the map has no problems', async () => {
  const first = (await load()).source.commit
  await write('src/shop.js', `// Moved.\n${SOURCE}`)
  const second = commit()
  assert.notEqual(first, second)

  assert.equal(run('check.js', '--fix').status, 0)
  assert.equal((await load()).source.commit, first)

  assert.equal(run('check.js', '--stamp').status, 0)
  assert.equal((await load()).source.commit, second)
  assert.equal((await load()).nodes[1].refs[0].line, 8)

  await write('src/shop.js', '')
  commit()
  const refused = run('check.js', '--stamp')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /not stamped/)
  assert.equal((await load()).source.commit, second)
})
