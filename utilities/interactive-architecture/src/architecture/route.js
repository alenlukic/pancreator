// Routes edges as right-angled lines around the visible nodes, then finds a spot
// for each label. Pure functions, no DOM.

import { NORMAL, simplify } from '../shared/shapes.js'
import { SIZE } from './layout.js'

const STUB = 24
const CLEARANCE = 14 // between a line and a card it passes
const DETOUR = 30 // between a card and a line that goes around it
const LINE_GAP = 14 // between parallel lines
const PORT_GAP = 28
const TITLE_WIDTH = 300 // part of an open component's top that its title fills
const STAGGER = 7 // keeps lines that turn off the track of lines that run straight

/** Lines with equal trunk ids share a start and need only one label. */
export const trunkOf = (b) => `${b.from}|${b.kind}|${b.label}`

const spansOverlap = (a1, a2, b1, b2) => Math.min(a2, b2) - Math.max(a1, b1)

function hits(x1, y1, x2, y2, box, gap) {
  return (
    Math.max(x1, x2) > box.x - gap &&
    Math.min(x1, x2) < box.x + box.w + gap &&
    Math.max(y1, y2) > box.y - gap &&
    Math.min(y1, y2) < box.y + box.h + gap
  )
}

function chooseSides(a, b) {
  if (b.x >= a.x + a.w + 2 * STUB) return ['right', 'left']
  if (a.x >= b.x + b.w + 2 * STUB) return ['left', 'right']
  if (b.y >= a.y + a.h) return ['bottom', 'top']
  return ['top', 'bottom']
}

/** Spread the ends that share a side so that no two lines start at one point. */
function assignPorts(routes, boxes) {
  const groups = new Map()
  for (const r of routes) {
    for (const end of ['from', 'to']) {
      const key = `${r[end]}|${r.sides[end]}`
      if (!groups.has(key)) groups.set(key, [])
      const slots = groups.get(key)
      const shared =
        end === 'from' &&
        slots.find((i) => i.end === 'from' && i.r.trunk === r.trunk)
      if (shared) shared.also.push(r)
      else slots.push({ r, end, also: [] })
    }
  }
  for (const [key, list] of groups) {
    const [id, side] = key.split('|')
    const box = boxes.get(id)
    const vertical = side === 'left' || side === 'right'
    const start = vertical ? box.y : box.x
    const length = vertical ? box.h : box.w
    const inset = Math.min(20, length / 4)
    for (const item of list) {
      const middles = [item.r, ...item.also].map((x) => {
        const other = boxes.get(x[item.end === 'from' ? 'to' : 'from'])
        return vertical ? other.y + other.h / 2 : other.x + other.w / 2
      })
      const middle = middles.reduce((a, b) => a + b) / middles.length
      item.want = Math.min(
        start + length - inset,
        Math.max(start + inset, middle),
      )
      item.sort = middle
    }
    list.sort((a, b) => a.sort - b.sort)
    const gap = Math.min(
      PORT_GAP,
      (length - 2 * inset) / Math.max(1, list.length - 1),
    )
    const low = list.map((i) => i.want)
    for (let i = 1; i < low.length; i++)
      low[i] = Math.max(low[i], low[i - 1] + gap)
    const over = low.at(-1) - (start + length - inset)
    if (over > 0) {
      low[low.length - 1] -= over
      for (let i = low.length - 2; i >= 0; i--)
        low[i] = Math.min(low[i], low[i + 1] - gap)
    }
    list.forEach((item, i) => {
      const at = low[i]
      const point = {
        left: [box.x, at],
        right: [box.x + box.w, at],
        top: [at, box.y],
        bottom: [at, box.y + box.h],
      }[side]
      for (const x of [item.r, ...item.also]) x[item.end + 'Point'] = point
    })
  }
}

/**
 * Remove small kinks from lines between facing sides, and move the ends of lines
 * that must turn a little apart, so that they never run along a straight one.
 */
function straighten(routes, boxes) {
  const flat = (r) => r.sides.from === 'left' || r.sides.from === 'right'
  const across = (r) => (flat(r) ? 1 : 0)
  const sideOf = (r, end) => `${r[end]}|${r.sides[end]}`
  const moveTo = (r, end, value) => {
    const point = [...r[`${end}Point`]]
    point[across(r)] = value
    r[`${end}Point`] = point
  }
  // Opposite offsets for facing sides keep two crossing lines on two tracks.
  const staggerOf = (side) =>
    side === 'right' || side === 'bottom' ? STAGGER : -STAGGER
  /** Whether an end can move along its side without crowding another line. */
  const free = (r, end, value) => {
    const box = boxes.get(r[end])
    const [start, length] = flat(r) ? [box.y, box.h] : [box.x, box.w]
    if (value < start + 12 || value > start + length - 12) return false
    return !routes.some((o) =>
      ['from', 'to'].some(
        (e) =>
          (o !== r || e !== end) &&
          sideOf(o, e) === sideOf(r, end) &&
          Math.abs(o[`${e}Point`][across(o)] - value) < LINE_GAP,
      ),
    )
  }
  for (const r of routes) {
    const from = r.fromPoint[across(r)]
    const to = r.toPoint[across(r)]
    if (from === to) continue
    if (Math.abs(from - to) > PORT_GAP) {
      moveTo(r, 'from', from + staggerOf(r.sides.from))
      moveTo(r, 'to', to + staggerOf(r.sides.to))
    } else if (free(r, 'from', to)) moveTo(r, 'from', to)
    else if (free(r, 'to', from)) moveTo(r, 'to', from)
  }
}

/**
 * Lines that carry the same thing from the same place leave as one trunk and
 * branch off along the way.
 * @param bundles  [{key, from, to, kind, label}]
 * @param boxes    Map id -> {x, y, w, h}
 * @param frames   Set of ids drawn as open containers
 * @param inside   (container, id) => boolean
 */
export function routeAll(bundles, boxes, frames, inside) {
  const routes = bundles.map((b) => {
    const [from, to] = chooseSides(boxes.get(b.from), boxes.get(b.to))
    return {
      key: b.key,
      from: b.from,
      to: b.to,
      trunk: trunkOf(b),
      sides: { from, to },
    }
  })
  assignPorts(routes, boxes)
  straighten(routes, boxes)

  const cards = [...boxes].filter(([id]) => !frames.has(id))
  const open = [...boxes].filter(([id]) => frames.has(id))
  const used = []
  const span = (r) =>
    Math.abs(r.fromPoint[0] - r.toPoint[0]) +
    Math.abs(r.fromPoint[1] - r.toPoint[1])

  for (const r of [...routes].sort((a, b) => span(a) - span(b))) {
    const [x1, y1] = r.fromPoint
    const [x2, y2] = r.toPoint
    const n1 = NORMAL[r.sides.from]
    const n2 = NORMAL[r.sides.to]
    const s = [x1 + n1[0] * STUB, y1 + n1[1] * STUB]
    const e = [x2 + n2[0] * STUB, y2 + n2[1] * STUB]
    const foreign = open
      .filter(([id]) => !inside(id, r.from) && !inside(id, r.to))
      .map(([, b]) => b)
    const headers = open
      .filter(([id]) => id !== r.from && id !== r.to)
      .map(([, b]) => ({
        x: b.x,
        y: b.y,
        w: Math.min(b.w, TITLE_WIDTH),
        h: SIZE.header,
      }))

    const cost = (path) => {
      let total = path.length * 26
      for (let i = 1; i < path.length; i++) {
        const [ax, ay] = path[i - 1]
        const [bx, by] = path[i]
        total += Math.abs(ax - bx) + Math.abs(ay - by)
        const end = i === 1 || i === path.length - 1
        for (const [id, box] of cards) {
          if (end && (id === r.from || id === r.to)) continue
          if (hits(ax, ay, bx, by, box, CLEARANCE)) total += 5000
        }
        for (const box of foreign)
          if (hits(ax, ay, bx, by, box, 0)) total += 420
        for (const box of headers)
          if (hits(ax, ay, bx, by, box, 0)) total += 1500
        const flat = ay === by
        for (const [ux, uy, vx, vy, trunk] of used) {
          const other = uy === vy
          if (flat === other) {
            if (Math.abs(flat ? ay - uy : ax - ux) < LINE_GAP) {
              const shared = flat
                ? spansOverlap(
                    Math.min(ax, bx),
                    Math.max(ax, bx),
                    Math.min(ux, vx),
                    Math.max(ux, vx),
                  )
                : spansOverlap(
                    Math.min(ay, by),
                    Math.max(ay, by),
                    Math.min(uy, vy),
                    Math.max(uy, vy),
                  )
              if (shared > 0)
                total +=
                  trunk === r.trunk && (flat ? ay === uy : ax === ux)
                    ? -shared * 0.9
                    : 40 + shared * 5
            }
          } else if (
            trunk !== r.trunk &&
            hits(
              ax,
              ay,
              bx,
              by,
              {
                x: Math.min(ux, vx),
                y: Math.min(uy, vy),
                w: Math.abs(ux - vx),
                h: Math.abs(uy - vy),
              },
              0,
            )
          ) {
            total += 40
          }
        }
      }
      return total
    }

    // Lines worth trying: evenly spaced between the ends, plus just outside
    // every card, nearest first.
    const channels = (lo, hi, axis, extent) => {
      const middle = (lo + hi) / 2
      const between = [0.5, 0.3, 0.7, 0.15, 0.85, 0.05, 0.95].map(
        (t) => lo + (hi - lo) * t,
      )
      const around = cards.flatMap(([, b]) => [
        b[axis] - DETOUR,
        b[axis] + b[extent] + DETOUR,
      ])
      return [
        ...between,
        ...around
          .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle))
          .slice(0, 40),
      ]
    }
    const xs = channels(s[0], e[0], 'x', 'w')
    const ys = channels(s[1], e[1], 'y', 'h')
    for (const [ux, uy, vx, vy, trunk] of used) {
      if (trunk !== r.trunk) continue
      if (ux === vx) xs.push(ux)
      else ys.push(uy)
    }
    const middles = [[[s[0], e[1]]], [[e[0], s[1]]]]
    for (const x of xs)
      middles.push([
        [x, s[1]],
        [x, e[1]],
      ])
    for (const y of ys)
      middles.push([
        [s[0], y],
        [e[0], y],
      ])
    for (const y of ys.slice(7, 27)) {
      for (const x of [xs[3], xs[4], ...xs.slice(7, 11)])
        middles.push(
          [
            [x, s[1]],
            [x, y],
            [e[0], y],
          ],
          [
            [s[0], y],
            [x, y],
            [x, e[1]],
          ],
        )
    }

    let best = null
    let bestCost = Infinity
    for (const m of middles) {
      const path = simplify([[x1, y1], s, ...m, e, [x2, y2]])
      const c = cost(path)
      if (c < bestCost) [best, bestCost] = [path, c]
    }
    r.points = best
    for (let i = 1; i < best.length; i++)
      used.push([...best[i - 1], ...best[i], r.trunk])
  }
  return new Map(routes.map((r) => [r.key, r.points]))
}

/**
 * Find the best spot for each label on its own line. `clear` is false when the
 * spot overlaps a card, another label or another line.
 * @param items [{key, points, w, h, priority}]
 */
export function placeLabels(items, obstacles) {
  const taken = [...obstacles]
  const segments = items.flatMap((i) =>
    i.points.slice(1).map((p, n) => ({ key: i.key, a: i.points[n], b: p })),
  )
  const out = new Map()
  for (const item of [...items].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0),
  )) {
    const spots = []
    for (let i = 1; i < item.points.length; i++) {
      const [ax, ay] = item.points[i - 1]
      const [bx, by] = item.points[i]
      const length = Math.hypot(bx - ax, by - ay)
      for (const t of [0.5, 0.35, 0.65, 0.2, 0.8]) {
        const x = ax + (bx - ax) * t
        const y = ay + (by - ay) * t
        const box = {
          x: x - item.w / 2,
          y: y - item.h / 2,
          w: item.w,
          h: item.h,
        }
        const blocked = taken.some(
          (o) =>
            box.x < o.x + o.w + 3 &&
            o.x < box.x + box.w + 3 &&
            box.y < o.y + o.h + 3 &&
            o.y < box.y + box.h + 3,
        )
        const crossed = segments.filter(
          (s) => s.key !== item.key && hits(...s.a, ...s.b, box, 0),
        ).length
        const short = Math.max(0, (ay === by ? item.w : item.h) - length)
        spots.push({
          x,
          y,
          box,
          blocked,
          crossed,
          score:
            crossed * 60 +
            short * 0.6 +
            Math.abs(t - 0.5) * 30 -
            Math.min(length, 200) * 0.1,
        })
      }
    }
    spots.sort((a, b) => a.blocked - b.blocked || a.score - b.score)
    const spot = spots[0]
    out.set(item.key, {
      x: spot.x,
      y: spot.y,
      clear: !spot.blocked && !spot.crossed,
    })
    if (!spot.blocked) taken.push(spot.box)
  }
  return out
}
