import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { layout } from '../src/architecture/layout.js'
import { locate } from '../src/architecture/locate.js'
import { Graph, validate } from '../src/architecture/model.js'
import { routeAll } from '../src/architecture/route.js'

const file = new URL(
  '../architectures/pancreator-workflows.json',
  import.meta.url,
)
const doc = JSON.parse(await readFile(file, 'utf8'))
const graph = new Graph(doc)

test('the workflow map is valid and its flow steps connect', () => {
  assert.deepEqual(validate(doc), [])
  for (const flow of doc.flows) {
    const seen = new Set()
    flow.steps.forEach((id, i) => {
      const { from, to } = graph.edges.get(id)
      const joins = !i || seen.has(from) || seen.has(to)
      assert.ok(joins, `${flow.id} step ${i + 1} starts nowhere`)
      seen.add(from).add(to)
    })
  }
})

test('an operator note reaches the next worker', () => {
  const { nodes } = graph.trace('operator.decide', 'down')
  for (const id of ['run.feedback', 'prepare.card', 'run.card']) {
    assert.ok(nodes.has(id), id)
  }
})

test('whether a run can start depends on definitions and options only', () => {
  const { nodes } = graph.trace('create.executors', 'up')
  const areas = new Set([...nodes].map((id) => id.split('.')[0]))
  assert.deepEqual([...areas].sort(), ['create', 'defs', 'operator'])
})

test('the outcome traces back to the harness checks and the worker', () => {
  const { nodes } = graph.trace('submit.outcome', 'up')
  for (const id of ['submit.checks', 'run.output', 'deliver.native']) {
    assert.ok(nodes.has(id), id)
  }
})

test('anchors are found by symbol, by text, and by text after a symbol', () => {
  const source = 'load(x)\nexport async function run() {\n  load(x)\n}\n'
  assert.equal(locate(source, { symbol: 'run' }), 2)
  assert.equal(locate(source, { text: 'load(' }), 1)
  assert.equal(locate(source, { symbol: 'run', text: 'load(' }), 3)
  assert.equal(locate(source, { symbol: 'gone' }), null)
})

test('no line runs through a card, at the top or in any opened component', () => {
  const containers = graph.children(null).filter((n) => graph.isContainer(n.id))
  for (const open of [[], ...containers.map((n) => [n.id])]) {
    const expanded = new Set(open)
    const boxes = layout(graph, expanded)
    const lines = graph.bundles(
      expanded,
      new Set(['data', 'control', 'failure']),
    )
    const routes = routeAll(lines, boxes, expanded, (c, id) =>
      graph.contains(c, id),
    )
    for (const { key, from, to } of lines) {
      const points = routes.get(key)
      for (let i = 1; i < points.length; i++) {
        const [[ax, ay], [bx, by]] = [points[i - 1], points[i]]
        for (const [id, b] of boxes) {
          if (expanded.has(id) || id === from || id === to) continue
          const apart =
            Math.max(ax, bx) <= b.x ||
            Math.min(ax, bx) >= b.x + b.w ||
            Math.max(ay, by) <= b.y ||
            Math.min(ay, by) >= b.y + b.h
          assert.ok(apart, `${key} crosses ${id} with ${open} open`)
        }
      }
    }
  }
})
