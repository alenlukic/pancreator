import assert from 'node:assert/strict'
import test from 'node:test'
import { Graph, validate } from '../src/architecture/model.js'
import { layout, movedPosition } from '../src/architecture/layout.js'
import { arrange } from '../src/architecture/grid.js'
import { routeAll } from '../src/architecture/route.js'

const node = (id, parent = null, extra = {}) => ({
  id,
  parent,
  kind: 'operation',
  label: id,
  ...extra,
})
const edge = (from, to, extra = {}) => ({
  id: `${from}>${to}`,
  from,
  to,
  kind: 'data',
  label: 'x',
  ...extra,
})
const doc = (nodes, edges, extra = {}) => ({
  format: 'interactive-architecture',
  version: 1,
  nodes,
  edges,
  ...extra,
})

/** a{a1,a2} → store{red,blue} → b{b1,b2}; red and blue must not mix. */
const colors = () =>
  doc(
    [
      node('a'),
      node('a1', 'a'),
      node('a2', 'a'),
      node('save', null, { passthrough: true }),
      node('s'),
      node('red', 's'),
      node('blue', 's'),
      node('b'),
      node('b1', 'b'),
      node('b2', 'b'),
    ],
    [
      edge('a1', 'save', { carries: ['red'] }),
      edge('a2', 'save', { carries: ['blue'] }),
      edge('save', 'red', { carries: ['red'] }),
      edge('save', 'blue', { carries: ['blue'] }),
      edge('red', 'b1', { carries: ['red'] }),
      edge('blue', 'b2', { carries: ['blue'] }),
      edge('s', 'b', { label: 'colors' }),
      edge('a1', 'b1', { id: 'fail', kind: 'failure' }),
    ],
  )

test('validate reports what is wrong instead of throwing', () => {
  assert.deepEqual(validate(colors()), [])
  for (const bad of [
    null,
    [],
    {},
    doc([node('a'), node('a')], []),
    doc([node('a', 'missing')], []),
    doc([node('a')], [edge('a', 'z')]),
    doc([node('a', 'b'), node('b', 'a')], []),
  ]) {
    assert.ok(validate(bad).length > 0, JSON.stringify(bad))
  }
})

test('closed components merge lines, and a summary gives way when one opens', () => {
  const g = new Graph(colors())
  const between = (open) =>
    g
      .bundles(new Set(open))
      .filter((b) => b.kind === 'data' && g.contains('s', b.from))
  assert.deepEqual(
    between([]).map((b) => [b.from, b.to, b.label, b.edges.length]),
    [['s', 'b', 'colors', 2]],
  )
  assert.deepEqual(
    between(['s']).map((b) => [b.from, b.to]),
    [
      ['red', 'b'],
      ['blue', 'b'],
    ],
  )
})

test('failure lines wait until one of their real ends is visible', () => {
  const g = new Graph(colors())
  const failures = (open) =>
    g.bundles(new Set(open)).filter((b) => b.kind === 'failure').length
  assert.equal(failures([]), 0)
  assert.equal(failures(['a']), 1)
})

test('a trace follows one item through a shared step', () => {
  const g = new Graph(colors())
  assert.deepEqual([...g.trace('a1', 'down').nodes].sort(), [
    'a1',
    'b1',
    'red',
    'save',
  ])
  assert.deepEqual([...g.trace('b2', 'up').nodes].sort(), [
    'a2',
    'b2',
    'blue',
    'save',
  ])
})

test('opening never overlaps siblings, and closing restores every position', () => {
  const g = new Graph(colors())
  const positions = { s: { x: 40, y: 300 } }
  const closed = layout(g, new Set(), positions)
  const open = layout(g, new Set(['a', 's', 'b']), positions)
  for (const parent of [null, 'a', 's', 'b']) {
    const boxes = g.children(parent).map((n) => open.get(n.id))
    boxes.forEach((p, i) =>
      boxes.slice(i + 1).forEach((q) => {
        assert.ok(
          p.x + p.w <= q.x ||
            q.x + q.w <= p.x ||
            p.y + p.h <= q.y ||
            q.y + q.h <= p.y,
          `overlap in ${parent}`,
        )
      }),
    )
  }
  assert.deepEqual(layout(g, new Set(), positions), closed)
})

test('a dragged component lands where it was dropped', () => {
  const g = new Graph(colors())
  const before = layout(g, new Set(), {}).get('b')
  const at = movedPosition(g, 'b', 500, 300, new Set(), {})
  const after = layout(g, new Set(), { b: at }).get('b')
  assert.deepEqual([after.x - before.x, after.y - before.y], [500, 300])
})

test('lines do not run through unrelated cards', () => {
  const boxes = new Map([
    ['a', { x: 0, y: 0, w: 200, h: 60 }],
    ['wall', { x: 300, y: -40, w: 200, h: 140 }],
    ['b', { x: 600, y: 0, w: 200, h: 60 }],
  ])
  const path = routeAll(
    [{ key: 'k', from: 'a', to: 'b', kind: 'data', label: 'x' }],
    boxes,
    new Set(),
    () => false,
  ).get('k')
  for (let i = 1; i < path.length; i++) {
    const [[ax, ay], [bx, by]] = [path[i - 1], path[i]]
    const clear =
      Math.max(ax, bx) <= 300 ||
      Math.min(ax, bx) >= 500 ||
      Math.max(ay, by) <= -40 ||
      Math.min(ay, by) >= 100
    assert.ok(clear, `segment ${i} crosses the card`)
  }
})

const chain = (ids, extra = {}) => ({
  format: 'interactive-architecture',
  version: 1,
  nodes: ids.map((id) => ({ id, kind: 'operation', label: id })),
  edges: ids.slice(1).map((id, i) => ({
    id: `${ids[i]}>${id}`,
    from: ids[i],
    to: id,
    kind: 'data',
    label: 'x',
  })),
  ...extra,
})

test('lines that run both ways are drawn as one', () => {
  const doc = chain(['a', 'b', 'c'])
  doc.edges.push({ id: 'back', from: 'b', to: 'a', kind: 'data', label: 'y' })
  doc.edges.push({
    id: 'fail',
    from: 'b',
    to: 'a',
    kind: 'failure',
    label: 'z',
  })
  const lines = new Graph(doc).bundles(new Set())
  const pair = lines.find((l) => l.back)
  assert.equal(lines.length, 3)
  assert.deepEqual([pair.from, pair.to, pair.label], ['a', 'b', 'x'])
  assert.equal(pair.back.label, 'y')
  assert.deepEqual(pair.edges.map((e) => e.id).sort(), ['a>b', 'back'])
})

test('the main path follows the flows and skips supporting nodes', () => {
  const doc = chain(['a', 'b', 'c', 'd'])
  doc.nodes.push({ id: 'log', kind: 'store', label: 'log' })
  doc.edges.push({ id: 'long', from: 'd', to: 'log', kind: 'data', label: 'x' })
  assert.deepEqual(new Graph(doc).mainPath(), ['a', 'b', 'c', 'd', 'log'])

  const marked = structuredClone(doc)
  marked.nodes.at(-1).supporting = true
  assert.deepEqual(new Graph(marked).mainPath(), ['a', 'b', 'c', 'd'])

  const flows = [{ id: 'f', label: 'f', steps: ['b>c', 'c>d'] }]
  const graph = new Graph({ ...doc, flows })
  assert.deepEqual(graph.mainPath(), ['b', 'c', 'd'])
  const main = graph.bundles(new Set()).filter((l) => l.main)
  assert.deepEqual(
    main.map((l) => l.key),
    ['b|c|data', 'c|d|data'],
  )
  marked.nodes[0].supporting = 'yes'
  assert.match(validate(marked)[0], /supporting/)
})

test('a long chain wraps, and the same map is always arranged the same way', () => {
  const ids = [...'abcdefghi']
  const graph = new Graph(chain(ids))
  const place = () => arrange(ids, graph.siblingLinks(), graph.mainPath())
  const cells = place()
  assert.deepEqual(place(), cells)
  assert.equal(new Set([...cells.values()].map((p) => `${p.c},${p.r}`)).size, 9)
  assert.ok(Math.max(...[...cells.values()].map((p) => p.c)) < 4)
  assert.deepEqual(cells.get('a'), { c: 0, r: 0 })
  for (let i = 1; i < ids.length; i++) {
    const [p, q] = [cells.get(ids[i - 1]), cells.get(ids[i])]
    const steps = Math.max(Math.abs(p.c - q.c), Math.abs(p.r - q.r))
    assert.equal(steps, 1, `${ids[i - 1]} and ${ids[i]} are side by side`)
  }
})

test('separate lines keep apart and stay off cards and titles', () => {
  const doc = chain(['a', 'b', 'c', 'd'])
  doc.edges.push(
    { id: 'ac', from: 'a', to: 'c', kind: 'data', label: 'p' },
    { id: 'bd', from: 'b', to: 'd', kind: 'data', label: 'q' },
  )
  const graph = new Graph(doc)
  const boxes = layout(graph, new Set())
  const routes = routeAll(
    graph.bundles(new Set()),
    boxes,
    new Set(),
    () => false,
  )
  const runs = [...routes].flatMap(([key, points]) =>
    points.slice(1).map((p, i) => ({ key, a: points[i], b: p })),
  )
  const span = (r, axis) => [r.a[axis], r.b[axis]].sort((x, y) => x - y)
  for (const r of runs) {
    for (const o of runs) {
      if (o.key === r.key) continue
      for (const axis of [0, 1]) {
        const other = 1 - axis
        if (r.a[axis] !== r.b[axis] || o.a[axis] !== o.b[axis]) continue
        const [s1, e1] = span(r, other)
        const [s2, e2] = span(o, other)
        const shared = Math.min(e1, e2) - Math.max(s1, s2)
        if (shared > 1) assert.notEqual(r.a[axis], o.a[axis])
      }
    }
  }
})
