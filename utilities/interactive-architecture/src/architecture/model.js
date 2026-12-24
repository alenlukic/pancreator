// The architecture model: one tree of nodes plus one flat list of edges.
// No DOM and no knowledge of any particular project. An architecture is plain
// JSON, so any program can build or change one and call validate() on it.

export const FORMAT = 'interactive-architecture'
export const VERSION = 1

export const NODE_KINDS = {
  operation: 'Operation',
  decision: 'Decision',
  store: 'Data store',
  artifact: 'Artifact',
  external: 'External',
  interface: 'Interface',
}

export const EDGE_KINDS = {
  data: 'Data',
  control: 'Control',
  failure: 'Failure',
  dependency: 'Static dependency',
}

export const NOTE_TYPES = {
  finding: 'Verified finding',
  docs: 'Docs differ from code',
  unverified: 'Not verified',
}

// Enough to search every path among a dozen well-connected siblings.
const PATH_SEARCH_STEPS = 60000

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Every source reference with the part of the map that cites it. */
export function references(doc) {
  const from = (owner, refs = []) => refs.map((ref) => ({ owner, ref }))
  return [
    ...doc.nodes.flatMap((n) => [
      ...from(`node ${n.id}`, n.refs),
      ...(n.notes ?? []).flatMap((note) => from(`note on ${n.id}`, note.refs)),
    ]),
    ...doc.edges.flatMap((e) => from(`edge ${e.id}`, e.refs)),
  ]
}

/** Return a list of problems. An empty list means the document is usable. */
export function validate(doc) {
  if (!isObject(doc)) return ['The document is not a JSON object.']
  if (doc.format !== FORMAT) return [`"format" must be "${FORMAT}".`]
  if (doc.version !== VERSION)
    return [`Unsupported version ${doc.version}; expected ${VERSION}.`]
  if (!Array.isArray(doc.nodes) || !Array.isArray(doc.edges)) {
    return ['"nodes" and "edges" must both be arrays.']
  }

  const errors = []
  const nodes = new Map()
  const listFields = [
    'inputs',
    'outputs',
    'fields',
    'config',
    'failures',
    'notes',
    'refs',
    'dependencies',
  ]
  const checkLists = (item, name, fields) => {
    for (const field of fields) {
      if (item[field] !== undefined && !Array.isArray(item[field])) {
        errors.push(`${name}: "${field}" must be an array.`)
      }
    }
  }

  for (const n of doc.nodes) {
    if (!isObject(n) || typeof n.id !== 'string' || !n.id) {
      errors.push('Every node needs a string "id".')
      continue
    }
    if (nodes.has(n.id)) errors.push(`Duplicate node id "${n.id}".`)
    nodes.set(n.id, n)
    if (typeof n.label !== 'string' || !n.label)
      errors.push(`Node "${n.id}" needs a "label".`)
    if (!Object.hasOwn(NODE_KINDS, n.kind))
      errors.push(`Node "${n.id}" has unknown kind "${n.kind}".`)
    if (n.supporting !== undefined && typeof n.supporting !== 'boolean')
      errors.push(`Node "${n.id}": "supporting" must be true or false.`)
    checkLists(n, `Node "${n.id}"`, listFields)
  }

  for (const n of nodes.values()) {
    if (n.parent != null && !nodes.has(n.parent)) {
      errors.push(`Node "${n.id}" has missing parent "${n.parent}".`)
    }
    const seen = new Set([n.id])
    for (let p = nodes.get(n.parent); p; p = nodes.get(p.parent)) {
      if (seen.has(p.id)) {
        errors.push(`Node "${n.id}" is inside a parent cycle.`)
        break
      }
      seen.add(p.id)
    }
  }

  const edges = new Set()
  for (const e of doc.edges) {
    if (!isObject(e) || typeof e.id !== 'string' || !e.id) {
      errors.push('Every edge needs a string "id".')
      continue
    }
    if (edges.has(e.id)) errors.push(`Duplicate edge id "${e.id}".`)
    edges.add(e.id)
    if (typeof e.label !== 'string' || !e.label)
      errors.push(`Edge "${e.id}" needs a "label".`)
    if (!Object.hasOwn(EDGE_KINDS, e.kind))
      errors.push(`Edge "${e.id}" has unknown kind "${e.kind}".`)
    for (const end of ['from', 'to']) {
      if (!nodes.has(e[end]))
        errors.push(`Edge "${e.id}" has missing ${end} node "${e[end]}".`)
    }
    checkLists(e, `Edge "${e.id}"`, ['refs', 'carries'])
  }

  if (doc.flows !== undefined && !Array.isArray(doc.flows))
    errors.push('"flows" must be an array.')
  else {
    for (const f of doc.flows ?? []) {
      if (
        !isObject(f) ||
        !f.id ||
        !f.label ||
        !Array.isArray(f.steps) ||
        !f.steps.length
      ) {
        errors.push(
          'Every flow needs an "id", a "label" and a non-empty "steps" array.',
        )
        continue
      }
      for (const s of f.steps)
        if (!edges.has(s))
          errors.push(`Flow "${f.id}" uses missing edge "${s}".`)
    }
  }

  const positions = doc.layout?.positions ?? {}
  if (!isObject(positions)) errors.push('"layout.positions" must be an object.')
  else {
    for (const [id, p] of Object.entries(positions)) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y))
        errors.push(`Position of "${id}" needs numeric x and y.`)
    }
  }
  return errors
}

/** Read-only queries over a valid document. */
export class Graph {
  constructor(doc) {
    this.doc = doc
    this.nodes = new Map(doc.nodes.map((n) => [n.id, n]))
    this.edges = new Map(doc.edges.map((e) => [e.id, e]))
    this.childMap = new Map([[null, []]])
    for (const n of doc.nodes) this.childMap.set(n.id, [])
    for (const n of doc.nodes) this.childMap.get(n.parent ?? null).push(n)

    // An edge drawn between containers is a summary once finer edges of the same
    // kind connect their contents. It names the bundle while both are closed and
    // gives way to those finer edges as soon as either one opens.
    this.refined = new Set()
    for (const e of doc.edges) {
      if (!this.isContainer(e.from) && !this.isContainer(e.to)) continue
      const hasFiner = doc.edges.some(
        (f) =>
          f !== e &&
          f.kind === e.kind &&
          (f.from !== e.from || f.to !== e.to) &&
          this.contains(e.from, f.from) &&
          this.contains(e.to, f.to),
      )
      if (hasFiner) this.refined.add(e.id)
    }

    this.outgoing = new Map(doc.nodes.map((n) => [n.id, []]))
    this.incoming = new Map(doc.nodes.map((n) => [n.id, []]))
    for (const e of doc.edges) {
      if (this.refined.has(e.id)) continue
      this.outgoing.get(e.from).push(e)
      this.incoming.get(e.to).push(e)
    }
  }

  node(id) {
    return this.nodes.get(id)
  }
  children(id) {
    return this.childMap.get(id ?? null) ?? []
  }
  isContainer(id) {
    return this.children(id).length > 0
  }
  /** Ancestors from the root down to the direct parent. */
  ancestors(id) {
    const chain = []
    for (let p = this.node(id)?.parent; p != null; p = this.node(p).parent)
      chain.unshift(p)
    return chain
  }
  /** True when `id` is `root` or sits anywhere inside it. */
  contains(root, id) {
    for (let n = id; n != null; n = this.node(n).parent)
      if (n === root) return true
    return false
  }
  descendants(id) {
    return this.children(id).flatMap((c) => [c.id, ...this.descendants(c.id)])
  }
  leaves(id) {
    return this.isContainer(id)
      ? this.children(id).flatMap((c) => this.leaves(c.id))
      : [id]
  }

  isVisible(id, expanded) {
    return this.ancestors(id).every((a) => expanded.has(a))
  }
  /** The node that stands for `id` on screen: itself, or its outermost closed ancestor. */
  representative(id, expanded) {
    return this.ancestors(id).find((a) => !expanded.has(a)) ?? id
  }
  visibleNodes(expanded, parent = null) {
    return this.children(parent).flatMap((n) => [
      n.id,
      ...(expanded.has(n.id) ? this.visibleNodes(expanded, n.id) : []),
    ])
  }

  /**
   * Lift every edge to the nodes now on screen and merge the ones that coincide.
   * This is the only thing that decides what is drawn, so each zoom level is a
   * view of the same graph.
   */
  bundles(expanded, kinds = new Set(Object.keys(EDGE_KINDS))) {
    const out = new Map()
    for (const e of this.edges.values()) {
      if (!kinds.has(e.kind)) continue
      const from = this.representative(e.from, expanded)
      const to = this.representative(e.to, expanded)
      if (from === to || this.contains(from, to) || this.contains(to, from))
        continue
      // Between two closed components only the data matters. Control and failure
      // lines appear once at least one of their real ends is on screen.
      if (
        (e.kind === 'control' || e.kind === 'failure') &&
        from !== e.from &&
        to !== e.to
      )
        continue
      const summary = this.refined.has(e.id)
      if (
        summary &&
        (from !== e.from ||
          to !== e.to ||
          expanded.has(from) ||
          expanded.has(to))
      )
        continue
      const key = `${from}|${to}|${e.kind}`
      if (!out.has(key))
        out.set(key, { key, from, to, kind: e.kind, edges: [], summary: null })
      const bundle = out.get(key)
      if (summary) bundle.summary = e
      else bundle.edges.push(e)
    }
    for (const b of out.values()) {
      b.label = bundleLabel(b)
      b.main = b.kind === 'data' && this.leads(b)
    }
    return this.pairUp(out)
  }

  /** Merge lines that run both ways between two nodes into one two-way line. */
  pairUp(bundles) {
    const out = []
    for (const b of bundles.values()) {
      const other = bundles.get(`${b.to}|${b.from}|${b.kind}`)
      if (!other) {
        out.push({ ...b, back: null })
        continue
      }
      const leads =
        b.main - other.main ||
        b.edges.length - other.edges.length ||
        (b.key < other.key ? 1 : -1)
      if (leads < 0) continue // drawn as the way back of the other line
      out.push({ ...b, back: other, edges: [...b.edges, ...other.edges] })
    }
    return out
  }

  /** How the children of a node feed each other: `{from, to, edges, flows}`. */
  siblingLinks(parent = null) {
    this.links ??= new Map()
    if (this.links.has(parent)) return this.links.get(parent)
    const child = (id) => {
      const chain = [...this.ancestors(id), id]
      return parent === null
        ? chain[0]
        : chain[chain.indexOf(parent) + 1 || chain.length]
    }
    const uses = new Map()
    for (const flow of this.doc.flows ?? [])
      for (const step of new Set(flow.steps))
        uses.set(step, [...(uses.get(step) ?? []), flow.id])
    const links = new Map()
    for (const e of this.edges.values()) {
      if (e.kind === 'dependency' || this.refined.has(e.id)) continue
      const from = child(e.from)
      const to = child(e.to)
      if (!from || !to || from === to) continue
      const key = `${from}|${to}`
      if (!links.has(key))
        links.set(key, { from, to, edges: 0, flows: new Set() })
      const link = links.get(key)
      link.edges += 1
      for (const flow of uses.get(e.id) ?? []) link.flows.add(flow)
    }
    const list = [...links.values()].map((l) => ({ ...l, flows: l.flows.size }))
    this.links.set(parent, list)
    return list
  }

  /**
   * The children of a node that a reader should follow first, in order. It is the
   * chain that the prepared flows use most, or the longest one when no flow
   * passes here. A node marked `supporting` is never part of it.
   */
  mainPath(parent = null) {
    this.paths ??= new Map()
    if (this.paths.has(parent)) return this.paths.get(parent)
    const links = this.siblingLinks(parent).filter(
      (l) => !this.node(l.from).supporting && !this.node(l.to).supporting,
    )
    const flowing = links.some((l) => l.flows)
    const next = new Map()
    for (const { from, to, edges, flows } of links) {
      const weight = flowing ? flows && 2 + flows : 1 + Math.log2(edges) / 4
      next.set(from, [...(next.get(from) ?? []), { to, weight }])
    }
    for (const list of next.values()) list.sort((a, b) => b.weight - a.weight)

    let best = []
    let most = 0
    let budget = PATH_SEARCH_STEPS
    const walk = (path, weight) => {
      if (weight > most) [best, most] = [[...path], weight]
      for (const step of next.get(path.at(-1)) ?? []) {
        if (path.includes(step.to) || budget-- <= 0) continue
        if (path.length === 1 && !step.weight) continue
        walk([...path, step.to], weight + step.weight)
      }
    }
    for (const n of this.children(parent)) walk([n.id], 0)
    this.paths.set(parent, best)
    return best
  }

  /**
   * Whether a line belongs to the main path of the level where its ends meet. An
   * open component can have many such lines; then only those in a flow count.
   */
  leads({ from, to, edges }) {
    const a = [...this.ancestors(from), from]
    const b = [...this.ancestors(to), to]
    const split = a.findIndex((id, i) => id !== b[i])
    const parent = a[split - 1] ?? null
    const path = this.mainPath(parent)
    const at = path.indexOf(a[split])
    if (at < 0 || path[at + 1] !== b[split]) return false
    this.steps ??= new Set((this.doc.flows ?? []).flatMap((f) => f.steps))
    const used = this.siblingLinks(parent).some(
      (l) => l.from === a[split] && l.to === b[split] && l.flows,
    )
    return !used || edges.some((e) => this.steps.has(e.id))
  }

  /** Edges that cross the boundary of a node, whether it is open or closed. */
  boundary(id) {
    const crossing = (e) => !this.refined.has(e.id)
    const all = [...this.edges.values()].filter(crossing)
    return {
      incoming: all.filter(
        (e) => this.contains(id, e.to) && !this.contains(id, e.from),
      ),
      outgoing: all.filter(
        (e) => this.contains(id, e.from) && !this.contains(id, e.to),
      ),
    }
  }

  /**
   * Follow data edges from a node. `carries` on an edge names the items it moves.
   * A node marked `passthrough` (a table, a bus, an endpoint) forwards items
   * unchanged, so an item only leaves on edges that carry it. Any other node
   * transforms its input, so everything it emits depends on everything it reads.
   */
  trace(id, direction = 'down') {
    const down = direction === 'down'
    const queue = this.leaves(id).map((n) => [n, null])
    const visited = new Set()
    const edges = new Set()
    const nodes = new Set(queue.map(([n]) => n))
    while (queue.length) {
      const [at, item] = queue.pop()
      const key = `${at}|${item ?? ''}`
      if (visited.has(key)) continue
      visited.add(key)
      const forwards = this.node(at).passthrough
      for (const e of (down ? this.outgoing : this.incoming).get(at)) {
        if (e.kind !== 'data') continue
        if (forwards && item && e.carries && !e.carries.includes(item)) continue
        const items = forwards && item ? [item] : (e.carries ?? [null])
        const next = down ? e.to : e.from
        edges.add(e.id)
        nodes.add(next)
        for (const i of items) queue.push([next, i])
      }
    }
    return { nodes, edges }
  }

  search(query, limit = 12) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    if (!terms.length) return []
    const scored = []
    for (const n of this.nodes.values()) {
      const label = n.label.toLowerCase()
      const names = [
        n.id,
        n.brief,
        ...[...(n.fields ?? []), ...(n.config ?? [])].map((f) => f.name),
      ]
      const refs = (n.refs ?? []).map((r) => `${r.path} ${r.symbol ?? ''}`)
      const rest = [...names, ...refs, n.description].join(' ').toLowerCase()
      if (!terms.every((t) => label.includes(t) || rest.includes(t))) continue
      const inLabel = terms.filter((t) => label.includes(t)).length
      scored.push([
        inLabel * 10 +
          (label.startsWith(terms[0]) ? 5 : 0) -
          this.ancestors(n.id).length * 0.1,
        n,
      ])
    }
    return scored
      .sort((a, b) => b[0] - a[0])
      .slice(0, limit)
      .map(([, n]) => n)
  }
}

const SHORT_LABEL = 28

export function bundleLabel({ summary, edges }) {
  if (summary) return summary.label
  const labels = [...new Set(edges.map((e) => e.label))]
  const all = labels.join(' · ')
  if (labels.length === 1 || (labels.length === 2 && all.length <= SHORT_LABEL))
    return all
  return `${labels[0]} +${labels.length - 1} more`
}
