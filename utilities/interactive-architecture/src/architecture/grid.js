// Finds a grid cell for each of a group of connected nodes. Pure, no DOM.
//
// It searches for the arrangement with the shortest and straightest lines, fewest
// crossings, and links that read left to right and top to bottom. Links on the
// main path count most, so that path ends up as the backbone of the drawing. The
// same input always gives the same result.

const SHAPE = 1.5 // width to height of a drawing that fills a screen
const CELL_SHAPE = 2.1 // width to height of one grid cell with its gaps
const MAX_COLUMNS = 5
const ROUNDS = 500 // search steps for each node
const COST = {
  main: 3,
  distance: 1,
  bend: 0.8,
  leftward: 1.6, // for each step
  upward: 1.4, // for each step
  covered: 7, // a straight line would run through another card
  crossing: 2.5,
  spread: 0.35, // for each row, so drawings stay compact
  start: 1.2, // for each step the main path starts away from the top left
}

function columnsFor(count) {
  const ideal = Math.ceil(Math.sqrt((count * 1.25 * SHAPE) / CELL_SHAPE))
  return Math.min(MAX_COLUMNS, Math.max(2, ideal))
}

/** Small repeatable random source, so that a map always looks the same. */
function random(seed) {
  let state = seed
  return () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
}

const side = (a, b, p) =>
  Math.sign((b.c - a.c) * (p.r - a.r) - (b.r - a.r) * (p.c - a.c))

const crosses = (a, b, c, d) =>
  side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0

function costOf(cells, links, taken) {
  let total = 0
  let rows = 0
  for (const cell of cells) rows = Math.max(rows, cell.r)
  total += rows * COST.spread + (cells[0].c + cells[0].r) * COST.start
  for (let i = 0; i < links.length; i++) {
    const { from, to, weight, twoWay } = links[i]
    const a = cells[from]
    const b = cells[to]
    const dc = b.c - a.c
    const dr = b.r - a.r
    const against = twoWay ? 0.5 : 1
    let cost = (Math.abs(dc) + Math.abs(dr) - 1) ** 1.3 * COST.distance
    if (dc && dr) cost += COST.bend
    if (dc < 0) cost -= dc * COST.leftward * against
    if (dr < 0) cost -= dr * COST.upward * against
    if (!dc || !dr) {
      const steps = Math.max(Math.abs(dc), Math.abs(dr))
      for (let s = 1; s < steps; s++) {
        const c = a.c + Math.sign(dc) * s
        const r = a.r + Math.sign(dr) * s
        if (taken.has(`${c},${r}`)) cost += COST.covered / weight
      }
    }
    total += cost * weight
    for (let j = i + 1; j < links.length; j++) {
      const other = links[j]
      if (crosses(a, b, cells[other.from], cells[other.to]))
        total += COST.crossing
    }
  }
  return total
}

/** Improve one starting arrangement by moving and swapping nodes. */
function improve(start, links, columns, rows, next) {
  const cells = start.map((c) => ({ ...c }))
  const at = new Map(cells.map((c, i) => [`${c.c},${c.r}`, i]))
  let cost = costOf(cells, links, at)
  let best = { cost, cells: cells.map((c) => ({ ...c })) }
  const steps = ROUNDS * cells.length
  const move = (i, to) => {
    const from = cells[i]
    const other = at.get(`${to.c},${to.r}`)
    at.delete(`${from.c},${from.r}`)
    cells[i] = to
    at.set(`${to.c},${to.r}`, i)
    if (other !== undefined && other !== i) {
      cells[other] = from
      at.set(`${from.c},${from.r}`, other)
    }
    return from
  }
  for (let step = 0; step < steps; step++) {
    const heat = 4 * (1 - step / steps) ** 2 + 0.01
    const i = Math.floor(next() * cells.length)
    const to = {
      c: Math.floor(next() * columns),
      r: Math.floor(next() * rows),
    }
    const from = move(i, to)
    const changed = costOf(cells, links, at)
    if (changed <= cost || next() < Math.exp((cost - changed) / heat)) {
      cost = changed
      if (cost < best.cost - 1e-9)
        best = { cost, cells: cells.map((c) => ({ ...c })) }
    } else move(i, from)
  }
  return best
}

/**
 * @param ids    nodes in document order
 * @param links  [{from, to, edges}]
 * @param main   ids of the main path in order
 * @returns Map id -> {c, r}
 */
export function arrange(ids, links, main = []) {
  const linked = new Set(links.flatMap((l) => [l.from, l.to]))
  const inside = ids.filter((id) => linked.has(id))
  const loose = ids.filter((id) => !linked.has(id))
  const result = new Map()
  let rowsUsed = 0
  let columns = columnsFor(ids.length)

  if (inside.length) {
    columns = columnsFor(inside.length)
    // The main path first, then the rest: a good first guess in reading order.
    const order = [...new Set([...main, ...inside])]
    const index = new Map(order.map((id, i) => [id, i]))
    const pairs = new Map()
    for (const { from, to, edges } of links) {
      const back = pairs.get(`${to}|${from}`)
      const onMain = main[main.indexOf(from) + 1] === to && main.includes(from)
      if (back) {
        back.twoWay = true
        if (onMain || (!back.main && edges > back.edges))
          Object.assign(back, { from: index.get(from), to: index.get(to) })
        if (onMain) back.main = true
      } else {
        pairs.set(`${from}|${to}`, {
          from: index.get(from),
          to: index.get(to),
          edges,
          main: onMain,
        })
      }
    }
    const list = [...pairs.values()].map((p) => ({
      ...p,
      weight: p.main ? COST.main : 1,
    }))
    const rows = Math.ceil(order.length / columns) + 1
    // Two sensible first guesses: every row left to right, or back and forth.
    const guesses = [false, true].map((turning) =>
      order.map((_, i) => {
        const r = Math.floor(i / columns)
        const c = i % columns
        return { c: turning && r % 2 ? columns - 1 - c : c, r }
      }),
    )
    const next = random(order.length * 7919 + 1)
    let best = null
    for (let attempt = 0; attempt < 6; attempt++) {
      const found = improve(guesses[attempt % 2], list, columns, rows, next)
      if (!best || found.cost < best.cost - 1e-9) best = found
    }
    const left = Math.min(...best.cells.map((p) => p.c))
    const top = Math.min(...best.cells.map((p) => p.r))
    order.forEach((id, i) => {
      const { c, r } = best.cells[i]
      result.set(id, { c: c - left, r: r - top })
      rowsUsed = Math.max(rowsUsed, r - top + 1)
    })
  }
  loose.forEach((id, i) =>
    result.set(id, {
      c: i % columns,
      r: rowsUsed + Math.floor(i / columns),
    }),
  )
  return result
}
