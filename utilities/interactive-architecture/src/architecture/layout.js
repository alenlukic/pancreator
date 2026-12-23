// Places nodes. Pure functions, no DOM.
//
// Each container keeps one "resting" arrangement of its children, computed as if
// all of them were closed. Opening a child only pushes its neighbours right and
// down by the space it needs, so relative order never changes and closing it
// restores the resting arrangement exactly.

import { arrange } from './grid.js'

export const SIZE = { width: 232, height: 88, header: 52, pad: 48 }
const COLUMN_GAP = 168
const ROW_GAP = 104
const TIGHT_GAP = 80 // between nodes that only connect to the outside

/** Raised when card sizes or spacing change, so older positions are not reused. */
export const GEOMETRY = 2

const CARD = { w: SIZE.width, h: SIZE.height }

const overlaps = (a, b, gap = 0) =>
  a.x < b.x + b.w + gap &&
  b.x < a.x + a.w + gap &&
  a.y < b.y + b.h + gap &&
  b.y < a.y + a.h + gap

/** Resting boxes of a container's children: automatic, then manual overrides. */
export function restingBoxes(graph, parent, positions = {}) {
  const auto = arrangement(graph, parent)
  return new Map(
    graph
      .children(parent)
      .map((n) => [n.id, { ...auto.get(n.id), ...positions[n.id], ...CARD }]),
  )
}

const arranged = new WeakMap()

/** Automatic positions of a node's children. Computed once for each graph. */
function arrangement(graph, parent) {
  if (!arranged.has(graph)) arranged.set(graph, new Map())
  const known = arranged.get(graph)
  if (!known.has(parent)) {
    const links = graph.siblingLinks(parent)
    const linked = links.length > 0
    const pitch = {
      x: SIZE.width + (linked ? COLUMN_GAP : TIGHT_GAP),
      y: SIZE.height + (linked ? ROW_GAP : TIGHT_GAP),
    }
    const cells = arrange(
      graph.children(parent).map((n) => n.id),
      links,
      graph.mainPath(parent),
    )
    known.set(
      parent,
      new Map(
        [...cells].map(([id, { c, r }]) => [
          id,
          { x: c * pitch.x, y: r * pitch.y },
        ]),
      ),
    )
  }
  return known.get(parent)
}

/** Push boxes apart along one axis so growth never reorders or overlaps them. */
function spread(boxes, sizes, axis, extent) {
  const items = [...boxes].map(([id, b]) => ({
    id,
    start: b[axis],
    end: b[axis] + b[extent],
    size: sizes.get(id)[extent],
  }))
  items.sort((a, b) => a.start - b.start)
  const placed = new Map()
  for (const item of items) {
    let shift = 0
    for (const before of items) {
      if (before === item) break
      if (before.end <= item.start)
        shift = Math.max(
          shift,
          placed.get(before.id) + before.size - before.end,
        )
    }
    placed.set(item.id, item.start + shift)
  }
  return placed
}

/** Absolute boxes for every visible node. */
export function layout(graph, expanded, positions = {}) {
  const boxes = new Map()
  const place = (parent) => {
    const resting = restingBoxes(graph, parent, positions)
    const inner = new Map()
    const sizes = new Map()
    for (const [id, box] of resting) {
      if (expanded.has(id) && graph.isContainer(id)) {
        const content = place(id)
        inner.set(id, content)
        sizes.set(id, {
          w: Math.max(SIZE.width, content.w + 2 * SIZE.pad),
          h: content.h + SIZE.header + 2 * SIZE.pad,
        })
      } else sizes.set(id, { w: box.w, h: box.h })
    }
    const xs = spread(resting, sizes, 'x', 'w')
    const ys = spread(resting, sizes, 'y', 'h')
    const left = Math.min(...xs.values())
    const top = Math.min(...ys.values())
    let w = 0
    let h = 0
    const local = new Map()
    for (const id of resting.keys()) {
      const box = {
        x: xs.get(id) - left,
        y: ys.get(id) - top,
        ...sizes.get(id),
      }
      local.set(id, box)
      w = Math.max(w, box.x + box.w)
      h = Math.max(h, box.y + box.h)
      for (const [child, b] of inner.get(id)?.boxes ?? []) {
        local.set(child, {
          ...b,
          x: b.x + box.x + SIZE.pad,
          y: b.y + box.y + SIZE.header + SIZE.pad,
        })
      }
    }
    return { boxes: local, w, h }
  }
  for (const [id, box] of place(null).boxes) boxes.set(id, box)
  return boxes
}

/**
 * Resting position for a node that was dragged by (dx, dy) on screen. Space
 * opened up by expanded neighbours is removed first, so the node stays where it
 * was dropped. If the spot is taken, it moves to the nearest free one.
 */
export function movedPosition(graph, id, dx, dy, expanded, positions) {
  const parent = graph.node(id).parent ?? null
  const resting = restingBoxes(graph, parent, positions)
  const shown = layout(graph, expanded, positions)
  const own = resting.get(id)
  const target = { x: shown.get(id).x + dx, y: shown.get(id).y + dy }
  // Any sibling fixes how local resting coordinates map to the screen.
  const siblings = [...resting].filter(([other]) => other !== id)
  const origin = { x: Infinity, y: Infinity }
  for (const [other, box] of resting) {
    origin.x = Math.min(origin.x, shown.get(other).x)
    origin.y = Math.min(origin.y, shown.get(other).y)
    box.sx = shown.get(other)
  }
  const restLeft = Math.min(...[...resting.values()].map((b) => b.x))
  const restTop = Math.min(...[...resting.values()].map((b) => b.y))
  const unshift = (axis, extent, start, rest) => {
    let shift = 0
    for (const [, box] of siblings) {
      const end = box.sx[axis] + box.sx[extent]
      if (end <= target[axis])
        shift = Math.max(shift, end - start - (box[axis] + box[extent] - rest))
    }
    return target[axis] - start + rest - shift
  }
  const next = {
    x: Math.round(unshift('x', 'w', origin.x, restLeft)),
    y: Math.round(unshift('y', 'h', origin.y, restTop)),
    w: own.w,
    h: own.h,
  }
  const others = siblings.map(([, b]) => b)
  const free = (p) => !others.some((o) => overlaps({ ...next, ...p }, o, 12))
  if (!free(next)) {
    const xs = [
      next.x,
      ...others.flatMap((o) => [o.x - own.w - 14, o.x + o.w + 14]),
    ]
    const ys = [
      next.y,
      ...others.flatMap((o) => [o.y - own.h - 14, o.y + o.h + 14]),
    ]
    const spots = xs.flatMap((x) => ys.map((y) => ({ x, y }))).filter(free)
    spots.sort(
      (a, b) =>
        Math.hypot(a.x - next.x, a.y - next.y) -
        Math.hypot(b.x - next.x, b.y - next.y),
    )
    Object.assign(next, spots[0])
  }
  return { x: next.x, y: next.y }
}
