import assert from 'node:assert/strict'
import test from 'node:test'
import {
  accepts,
  canLink,
  clean,
  empty,
  example,
  fieldValue,
  insert,
  linkShape,
  newLink,
  newShape,
  pick,
  resized,
  snap,
  without,
} from '../src/sketch/model.js'
import { shapeMarkup, svgFile } from '../src/sketch/render.js'

const box = (x, y) => newShape('rect', { x, y })
const pair = () => {
  const a = box(0, 0)
  const b = box(400, 0)
  const link = newLink(
    { node: a.id, port: 'auto' },
    { node: b.id, port: 'auto' },
  )
  return { doc: { version: 1, nodes: [a, b], links: [link] }, a, b, link }
}

test('a file written by the original Sketch app opens unchanged', () => {
  const { doc } = pair()
  assert.deepEqual(clean(JSON.parse(JSON.stringify(doc))), doc)
  const old = structuredClone(doc)
  delete old.links[0].kind
  delete old.links[0].labelColor
  const [link] = clean(old).links
  assert.equal(link.kind, 'link')
  assert.equal(link.labelColor, link.color)
})

test('unsafe or broken files are repaired or refused', () => {
  const { doc } = pair()
  const [node] = doc.nodes
  const repaired = clean({
    ...doc,
    nodes: [{ ...node, w: 9e9, x: NaN, fill: 'red"/><script>' }, doc.nodes[1]],
  }).nodes[0]
  assert.equal(repaired.w, 1800)
  assert.equal(repaired.x, 0)
  assert.match(repaired.fill, /^#[0-9a-f]{6}$/)

  const refuse = (change) =>
    assert.throws(() => clean({ ...structuredClone(doc), ...change }))
  refuse({ version: 2 })
  refuse({ nodes: [node, node] })
  refuse({ nodes: [{ ...node, kind: 'constructor' }], links: [] })
  refuse({ nodes: [node] }) // the link loses its second shape
  refuse({ nodes: Array(3001).fill(node) })
})

test('labels are escaped in drawings and exports', () => {
  const shape = { ...box(0, 0), label: '<b>&"' }
  assert.ok(shapeMarkup(shape).includes('&lt;b&gt;&amp;&quot;'))
  const doc = { version: 1, nodes: [shape], links: [] }
  const file = svgFile(doc, { x: 0, y: 0, w: 10, h: 10 }, '')
  assert.ok(file.startsWith('<svg xmlns='))
  assert.ok(!file.includes('<b>'))
})

test('a link follows the side that faces the other shape', () => {
  const { doc, b, link } = pair()
  assert.deepEqual(
    [linkShape(doc, link).a.x, linkShape(doc, link).b.x],
    [78, 322],
  )
  b.x = -78
  b.y = 400
  assert.deepEqual(
    [linkShape(doc, link).a.y, linkShape(doc, link).b.y],
    [37, 400],
  )
  for (const route of ['straight', 'elbow', 'curve']) {
    const { d } = linkShape(doc, { ...link, route })
    assert.ok(d.startsWith('M0 37') && d.endsWith('0 400'), d)
  }
})

test('a new end snaps to a port, then to a shape, then stays free', () => {
  const { doc, a } = pair()
  assert.deepEqual(snap(doc, { x: 80, y: 3 }, 13), {
    node: a.id,
    port: 'right',
  })
  assert.deepEqual(snap(doc, { x: 20, y: 5 }, 13), { node: a.id, port: 'auto' })
  assert.deepEqual(snap(doc, { x: 200, y: 200 }, 13), { x: 200, y: 200 })
  assert.equal(canLink({ node: a.id }, { node: a.id }), false)
  assert.equal(canLink({ x: 0, y: 0 }, { x: 2, y: 0 }), false)
})

test('deleting a shape deletes its links', () => {
  const { doc, a } = pair()
  const left = without(doc, new Set([a.id]))
  assert.equal(left.nodes.length, 1)
  assert.equal(left.links.length, 0)
})

test('a copy keeps inner links and shares nothing with the original', () => {
  const { doc, a, b } = pair()
  const part = pick(doc, new Set([a.id, b.id]))
  const { doc: next, added } = insert(doc, part, 22)
  assert.equal(next.nodes.length, 4)
  assert.equal(next.links.length, 2)
  assert.deepEqual([next.links[1].a.node, next.links[1].b.node], added)
  assert.equal(new Set(next.nodes.map((n) => n.id)).size, 4)
  assert.equal(pick(doc, new Set([a.id])).links.length, 0)
})

test('resizing holds the opposite edge and respects the limits', () => {
  const start = { x: 0, y: 0, w: 100, h: 60 }
  assert.deepEqual(resized(start, 'se', 20, 10), { x: 0, y: 0, w: 120, h: 70 })
  assert.deepEqual(resized(start, 'nw', 90, 90), { x: 60, y: 30, w: 40, h: 30 })
})

test('a value typed into a field is made safe', () => {
  const shape = box(0, 0)
  assert.equal(fieldValue(shape, 'w', '5'), 40)
  assert.equal(fieldValue(shape, 'w', 'abc'), shape.w)
  assert.equal(fieldValue(shape, 'fill', 'red'), shape.fill)
})

test('sketches and architectures are told apart', () => {
  assert.ok(accepts(empty()) && accepts(example()))
  assert.ok(!accepts({ format: 'interactive-architecture', nodes: [] }))
  assert.ok(!accepts(null))
  assert.deepEqual(clean(example()).links.length, 3)
})
