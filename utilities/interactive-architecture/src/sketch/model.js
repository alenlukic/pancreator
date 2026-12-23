// A sketch: plain JSON with shapes and links, plus the geometry between them.
// No DOM. Files saved by the original Sketch app have the same format.

import { clamp } from '../shared/dom.js'
import { linePath, NORMAL, simplify } from '../shared/shapes.js'

export const VERSION = 1
export const INK = '#000000'
const BORDER = '#253e79'
const LINE = '#416351'
const FILL = '#e4f0e5'
export const FILLS = [
  FILL,
  '#dbeafe',
  '#f8e3ec',
  '#fff1c6',
  '#eee6fb',
  '#ffffff',
  '#26372e',
]

export const SHAPES = {
  rect: { name: 'Box', w: 156, h: 74, label: '' },
  oval: { name: 'Oval', w: 156, h: 74, label: '' },
  diamond: { name: 'Diamond', w: 144, h: 100, label: 'Decision?' },
  text: { name: 'Text', w: 180, h: 42, label: 'Text' },
}
export const ROUTES = ['straight', 'elbow', 'curve']
export const HEADS = ['end', 'start', 'both', 'none']
export const PORTS = ['auto', 'top', 'right', 'bottom', 'left']
export const LIMITS = { w: [40, 1800], h: [30, 1200] }

const MAX_ITEMS = 3000
const MAX_LABEL = 1000
const MAX_COORDINATE = 1e6
const STUB = 22

export const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  Date.now().toString(36) + Math.random().toString(36).slice(2)

export const round = (n) => Math.round(n * 100) / 100
export const empty = () => ({ version: VERSION, nodes: [], links: [] })
export const isEmpty = (doc) => !doc.nodes.length && !doc.links.length
export const accepts = (raw) =>
  raw?.format === undefined &&
  Array.isArray(raw?.nodes) &&
  Array.isArray(raw?.links)

const number = (n, fallback = 0) =>
  Number.isFinite(n) ? clamp(n, -MAX_COORDINATE, MAX_COORDINATE) : fallback
const text = (s) => (typeof s === 'string' ? s.slice(0, MAX_LABEL) : '')
const color = (s, fallback) =>
  typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s) ? s : fallback
const oneOf = (list, value) => (list.includes(value) ? value : list[0])

/** A value typed into a field of an item, made safe to store. */
export function fieldValue(item, field, value) {
  if (LIMITS[field]) {
    return clamp(number(Number(value), item[field]), ...LIMITS[field])
  }
  if (field === 'label') return text(value)
  if (field === 'dash') return Boolean(value)
  if (field === 'route') return oneOf(ROUTES, value)
  if (field === 'heads') return oneOf(HEADS, value)
  return color(value, item[field])
}

/** A trusted copy of a parsed file. Throws when it is not a sketch. */
export function clean(raw) {
  if (!accepts(raw) || raw.version !== VERSION) {
    throw new Error('It is not a supported Sketch file.')
  }
  if (raw.nodes.length + raw.links.length > MAX_ITEMS) {
    throw new Error(`A sketch can hold at most ${MAX_ITEMS} items.`)
  }
  const seen = new Set()
  const identify = (item) => {
    const id = item?.id
    if (typeof id !== 'string' || !id || id.length > 100 || seen.has(id)) {
      throw new Error('An item has a missing or duplicate id.')
    }
    seen.add(id)
    return id
  }
  const nodes = raw.nodes.map((n) => {
    const id = identify(n)
    if (!Object.hasOwn(SHAPES, n.kind)) throw new Error('Unknown shape.')
    return {
      id,
      kind: n.kind,
      x: number(n.x),
      y: number(n.y),
      w: clamp(number(n.w, 160), ...LIMITS.w),
      h: clamp(number(n.h, 76), ...LIMITS.h),
      label: text(n.label),
      fill: color(n.fill, FILL),
      stroke: color(n.stroke, BORDER),
      text: color(n.text, INK),
    }
  })
  const shapes = new Set(nodes.map((n) => n.id))
  const end = (e) => {
    if (e === null || typeof e !== 'object') throw new Error('Invalid link.')
    if (e.node == null) return { x: number(e.x), y: number(e.y) }
    if (!shapes.has(e.node)) throw new Error('A link has a missing shape.')
    return { node: e.node, port: oneOf(PORTS, e.port) }
  }
  const links = raw.links.map((l) => {
    const line = color(l?.color, LINE)
    return {
      id: identify(l),
      kind: 'link',
      a: end(l.a),
      b: end(l.b),
      route: oneOf(ROUTES, l.route),
      heads: oneOf(HEADS, l.heads),
      dash: Boolean(l.dash),
      color: line,
      labelColor: color(l.labelColor, line),
      label: text(l.label),
    }
  })
  return { version: VERSION, nodes, links }
}

/** A new shape centered on a point. */
export function newShape(kind, at) {
  const { w, h, label } = SHAPES[kind]
  const x = round(at.x - w / 2)
  const y = round(at.y - h / 2)
  const colors = { fill: FILL, stroke: BORDER, text: INK }
  return { id: newId(), kind, x, y, w, h, label, ...colors }
}

export const newLink = (a, b, extra = {}) => ({
  id: newId(),
  kind: 'link',
  a,
  b,
  route: 'straight',
  heads: 'end',
  dash: false,
  color: LINE,
  labelColor: INK,
  label: '',
  ...extra,
})

export function example() {
  const shape = (kind, x, y, w, h, label, fill) => ({
    ...newShape(kind, { x: 0, y: 0 }),
    ...{ x, y, w, h, label, fill },
  })
  const start = shape('rect', 0, 60, 150, 68, 'Start', FILLS[0])
  const choice = shape('diamond', 224, 46, 142, 95, 'Decision?', FILLS[3])
  const first = shape('rect', 448, 0, 155, 66, 'Option A', FILLS[1])
  const second = shape('rect', 448, 131, 155, 66, 'Option B', FILLS[4])
  const join = (from, to, label, route) =>
    newLink(
      { node: from.id, port: 'right' },
      { node: to.id, port: 'left' },
      { label, route },
    )
  return {
    version: VERSION,
    nodes: [start, choice, first, second],
    links: [
      join(start, choice, '', 'straight'),
      join(choice, first, 'Yes', 'elbow'),
      join(choice, second, 'No', 'elbow'),
    ],
  }
}

// ---- Geometry ------------------------------------------------------------

export const middle = (n) => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 })
export const shapeOf = (doc, id) => doc.nodes.find((n) => n.id === id)

/** Where a link end touches its shape, seen from the point it leads to. */
export function anchor(doc, end, towards) {
  if (!end.node) return { x: end.x, y: end.y, normal: null }
  const n = shapeOf(doc, end.node)
  const c = middle(n)
  let port = end.port
  if (port === 'auto') {
    const dx = (towards.x - c.x) / n.w
    const dy = (towards.y - c.y) / n.h
    if (Math.abs(dx) >= Math.abs(dy)) port = dx >= 0 ? 'right' : 'left'
    else port = dy >= 0 ? 'bottom' : 'top'
  }
  const normal = NORMAL[port]
  return {
    x: c.x + (normal[0] * n.w) / 2,
    y: c.y + (normal[1] * n.h) / 2,
    normal,
  }
}

function elbow(a, b) {
  const step = (p) =>
    p.normal ? [p.x + p.normal[0] * STUB, p.y + p.normal[1] * STUB] : [p.x, p.y]
  const s = step(a)
  const e = step(b)
  const aVertical = Boolean(a.normal?.[1])
  const bVertical = Boolean(b.normal?.[1])
  let between
  if (aVertical && bVertical) {
    const y = (s[1] + e[1]) / 2
    between = [
      [s[0], y],
      [e[0], y],
    ]
  } else if (aVertical) between = [[s[0], e[1]]]
  else if (bVertical) between = [[e[0], s[1]]]
  else {
    const x = (s[0] + e[0]) / 2
    between = [
      [x, s[1]],
      [x, e[1]],
    ]
  }
  return linePath(simplify([[a.x, a.y], s, ...between, e, [b.x, b.y]]))
}

function curve(a, b) {
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  const pull = clamp(length * 0.36, 24, 105)
  const unit = [(b.x - a.x) / (length || 1), (b.y - a.y) / (length || 1)]
  const from = a.normal ?? unit
  const to = b.normal ?? [-unit[0], -unit[1]]
  return (
    `M${a.x} ${a.y}C${a.x + from[0] * pull} ${a.y + from[1] * pull} ` +
    `${b.x + to[0] * pull} ${b.y + to[1] * pull} ${b.x} ${b.y}`
  )
}

/** Path data and end points of a link. */
export function linkShape(doc, link) {
  const center = (end) => (end.node ? middle(shapeOf(doc, end.node)) : end)
  const a = anchor(doc, link.a, center(link.b))
  const b = anchor(doc, link.b, center(link.a))
  if (link.route === 'elbow') return { d: elbow(a, b), a, b }
  if (link.route === 'curve') return { d: curve(a, b), a, b }
  return { d: `M${a.x} ${a.y}L${b.x} ${b.y}`, a, b }
}

function holds(n, p) {
  const c = middle(n)
  const x = Math.abs((p.x - c.x) / (n.w / 2))
  const y = Math.abs((p.y - c.y) / (n.h / 2))
  if (n.kind === 'oval') return x * x + y * y <= 1
  if (n.kind === 'diamond') return x + y <= 1
  return x <= 1 && y <= 1
}

/** The link end for a point: a nearby port, the shape under it, or free. */
export function snap(doc, p, reach) {
  let best = null
  let distance = reach
  const topFirst = [...doc.nodes].reverse()
  for (const n of topFirst) {
    for (const port of PORTS.slice(1)) {
      const a = anchor(doc, { node: n.id, port }, p)
      const d = Math.hypot(a.x - p.x, a.y - p.y)
      if (d < distance) [best, distance] = [{ node: n.id, port }, d]
    }
  }
  if (best) return best
  const under = topFirst.find((n) => holds(n, p))
  if (under) return { node: under.id, port: 'auto' }
  return { x: round(p.x), y: round(p.y) }
}

export function canLink(a, b) {
  if (a.node || b.node) return a.node !== b.node
  return Math.hypot(a.x - b.x, a.y - b.y) > 4
}

// ---- Editing -------------------------------------------------------------

/** Remove items, and any link that would lose the shape it hangs on. */
export function without(doc, ids) {
  const lost = (end) => ids.has(end.node)
  return {
    version: VERSION,
    nodes: doc.nodes.filter((n) => !ids.has(n.id)),
    links: doc.links.filter((l) => !ids.has(l.id) && !lost(l.a) && !lost(l.b)),
  }
}

/** The chosen shapes with the links that run between them. */
export function pick(doc, ids) {
  return structuredClone({
    version: VERSION,
    nodes: doc.nodes.filter((n) => ids.has(n.id)),
    links: doc.links.filter((l) => ids.has(l.a.node) && ids.has(l.b.node)),
  })
}

/** Add a copy of a picked part. Returns the new sketch and new shape ids. */
export function insert(doc, part, offset) {
  const ids = new Map(part.nodes.map((n) => [n.id, newId()]))
  const end = (e) => ({ node: ids.get(e.node), port: e.port })
  const nodes = part.nodes.map((n) => ({
    ...n,
    id: ids.get(n.id),
    x: n.x + offset,
    y: n.y + offset,
  }))
  const links = part.links.map((l) => ({
    ...l,
    id: newId(),
    a: end(l.a),
    b: end(l.b),
  }))
  return {
    doc: {
      version: VERSION,
      nodes: [...doc.nodes, ...nodes],
      links: [...doc.links, ...links],
    },
    added: nodes.map((n) => n.id),
  }
}

/** Resize a shape from one edge or corner, such as `n` or `se`. */
export function resized(start, edge, dx, dy) {
  const next = { x: start.x, y: start.y, w: start.w, h: start.h }
  const along = (at, size, low, high, d) => {
    if (edge.includes(high)) {
      next[size] = round(clamp(start[size] + d, ...LIMITS[size]))
    } else if (edge.includes(low)) {
      next[size] = round(clamp(start[size] - d, ...LIMITS[size]))
      next[at] = round(start[at] + start[size] - next[size])
    }
  }
  along('x', 'w', 'w', 'e', dx)
  along('y', 'h', 'n', 's', dy)
  return next
}
