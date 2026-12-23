// Architecture mode: wires the model, layout, view and details together.

import { $, download, esc, toast, toJsonFile } from '../shared/dom.js'
import { GEOMETRY, layout, movedPosition } from './layout.js'
import { locate } from './locate.js'
import { FORMAT, Graph, validate } from './model.js'
import {
  edgePanel,
  keyPanel,
  nodePanel,
  overviewPanel,
  snippet,
  stepPanel,
} from './panel.js'
import { View } from './view.js'

const panel = $('details')
let shell = null

const state = {
  name: null, // name on the server, or null for a file opened from disk
  graph: null,
  expanded: new Set(),
  positions: {},
  kinds: new Set(['data', 'control', 'failure']),
  selected: null, // node id
  edge: null, // bundle key
  focusEdge: null, // edge id inside that bundle
  trace: null, // {id, dir}
  flow: null, // {flow, step, before}
  returnTo: new Map(), // node id -> view to restore when it is collapsed again
  dirty: false,
}

const view = new View(document, {
  toggle: (id) => toggle(id),
  select: (id) => select(id),
  selectEdge: (key) => selectEdge(key),
  move: (id, dx, dy, keep) => {
    state.positions = {
      ...state.positions,
      [id]: movedPosition(
        state.graph,
        id,
        dx,
        dy,
        state.expanded,
        state.positions,
      ),
    }
    keep()
    markDirty(true)
    state.returnTo.clear()
    render({ anchor: id })
  },
  zoom: (k) => shell?.showZoom(k),
})

// ---- Rendering -----------------------------------------------------------

function bundles() {
  return state.graph.bundles(state.expanded, state.kinds)
}

/** Which nodes and lines stand out. Null means nothing is dimmed. */
function marks(all) {
  const { graph, flow, trace, selected, edge } = state
  const result = { selected, edge, nodes: null, edges: null }
  const light = (nodeIds, keys) => {
    result.edges = new Set(keys)
    result.nodes = new Set()
    for (const id of nodeIds) {
      const shown = graph.representative(id, state.expanded)
      result.nodes.add(shown)
      for (const a of graph.ancestors(shown)) result.nodes.add(a)
    }
  }
  const touching = (ids) =>
    all.filter((b) => b.edges.some((e) => ids.has(e.id))).map((b) => b.key)

  if (flow) {
    const steps = flow.flow.steps.map((s) => graph.edges.get(s))
    light(
      steps.flatMap((e) => [e.from, e.to]),
      touching(new Set(flow.flow.steps)),
    )
    result.edge = all.find((b) =>
      b.edges.some((e) => e.id === flow.flow.steps[flow.step]),
    )?.key
  } else if (trace) {
    const { nodes, edges } = graph.trace(trace.id, trace.dir)
    light([...nodes, trace.id], touching(edges))
  } else if (selected) {
    result.soft = true
    // Inside an open component, main and supporting lines keep their weights.
    result.plain = state.expanded.has(selected)
    const near = all.filter(
      (b) => graph.contains(selected, b.from) || graph.contains(selected, b.to),
    )
    light(
      [
        selected,
        ...graph
          .descendants(selected)
          .filter((d) => graph.isVisible(d, state.expanded)),
        ...near.flatMap((b) => [b.from, b.to]),
      ],
      near.map((b) => b.key),
    )
  } else if (edge) {
    const b = all.find((x) => x.key === edge)
    if (b) light([b.from, b.to], [edge])
  }
  return result
}

function render(move) {
  const { graph, expanded, positions } = state
  const all = bundles()
  const visible = new Set(graph.visibleNodes(expanded))
  const boxes = new Map(
    [...layout(graph, expanded, positions)].filter(([id]) => visible.has(id)),
  )
  renderCrumbs()
  renderFlow() // before the view, which keeps clear of this bar
  view.show(
    {
      graph,
      expanded: new Set(expanded),
      bundles: all,
      boxes,
      marks: marks(all),
    },
    move,
  )
}

function renderPanel() {
  const { graph, selected, edge, trace } = state
  const bundle = edge && bundles().find((b) => b.key === edge)
  if (bundle) panel.innerHTML = edgePanel(graph, bundle, state.focusEdge)
  else if (selected) {
    panel.innerHTML = nodePanel(graph, selected, {
      open: state.expanded.has(selected),
      trace: trace?.id === selected ? trace.dir : null,
    })
  } else panel.innerHTML = overviewPanel(graph)
  panel.scrollTop = 0
  if (bundle && bundle.edges.length > 1)
    panel.querySelector('[data-focus]')?.scrollIntoView({ block: 'center' })
}

function renderCrumbs() {
  const { graph, selected } = state
  const path = selected ? [...graph.ancestors(selected), selected] : []
  $('crumbs').innerHTML = path.length
    ? `<button data-go="">${esc(graph.doc.title ?? 'Overview')}</button>${path.map((id) => `<i>›</i><button data-go="${esc(id)}">${esc(graph.node(id).label)}</button>`).join('')}`
    : ''
}

function renderFlow() {
  const bar = $('flowbar')
  bar.hidden = !state.flow && !state.trace
  if (state.flow) {
    const { flow, step } = state.flow
    const e = state.graph.edges.get(flow.steps[step])
    const name = (id) => esc(state.graph.node(id).label)
    bar.innerHTML = `
      <div class="steps">${flow.steps.map((_, i) => `<button data-step="${i}" class="${i < step ? 'done' : i === step ? 'now' : ''}" aria-label="Step ${i + 1}"></button>`).join('')}</div>
      <div class="row">
        <div class="what"><small>${esc(flow.label)} · ${step + 1} of ${flow.steps.length}</small>
        <b>${name(e.from)} → ${name(e.to)}</b><span>${esc(e.label)}</span></div>
        <button data-move="-1" ${step ? '' : 'disabled'}>Back</button>
        <button data-move="1" class="primary" ${step < flow.steps.length - 1 ? '' : 'disabled'}>Next</button>
        <button data-exit>Exit</button>
      </div>`
  } else if (state.trace) {
    const { id, dir } = state.trace
    const { nodes, edges } = state.graph.trace(id, dir)
    const hidden = [...nodes].filter(
      (n) => !state.graph.isVisible(n, state.expanded),
    ).length
    bar.innerHTML = `
      <div class="row">
        <div class="what"><small>${dir === 'down' ? 'Everything that depends on' : 'Everything that feeds'}</small>
        <b>${esc(state.graph.node(id).label)}</b><span>${nodes.size} components, ${edges.size} connections</span></div>
        ${hidden ? `<button data-unfold title="${hidden} more components are inside closed ones">Open one level</button>` : ''}
        <button data-exit>Exit</button>
      </div>`
  }
}

// ---- Actions -------------------------------------------------------------

const signature = () => [...state.expanded].sort().join('\n')

function select(id, move) {
  if (state.flow) return
  state.selected = id
  state.edge = null
  state.focusEdge = null
  render(move)
  renderPanel()
}

function selectEdge(key, edgeId = null, move) {
  if (state.flow) {
    const step = state.flow.flow.steps.findIndex((s) =>
      bundles()
        .find((b) => b.key === key)
        ?.edges.some((e) => e.id === s),
    )
    if (step >= 0) goToStep(step)
    return
  }
  Object.assign(state, { edge: key, focusEdge: edgeId, selected: null })
  render(move)
  renderPanel()
}

function reveal(id) {
  for (const a of state.graph.ancestors(id)) state.expanded.add(a)
}

/** Open whatever hides a node, select it and bring it into view. */
function goTo(id) {
  if (!id) return overview()
  leaveFlow(false)
  reveal(id)
  select(id, { reveal: [id] })
}

function goToEdge(id) {
  const e = state.graph.edges.get(id)
  leaveFlow(false)
  state.kinds.add(e.kind)
  renderKinds()
  reveal(e.from)
  reveal(e.to)
  const b = bundles().find((x) => x.edges.includes(e))
  selectEdge(b.key, id, { reveal: [b.from, b.to] })
}

function toggle(id) {
  const { graph, expanded, returnTo } = state
  if (!graph.isContainer(id) || state.flow) return
  if (expanded.has(id)) {
    expanded.delete(id)
    for (const d of graph.descendants(id)) expanded.delete(d)
    const back = returnTo.get(id)
    returnTo.delete(id)
    const move =
      back?.expanded === signature()
        ? { camera: back.camera }
        : { anchor: id, reveal: [id] }
    select(id, move)
  } else {
    returnTo.set(id, { camera: { ...view.camera }, expanded: signature() })
    expanded.add(id)
    select(id, { anchor: id, reveal: [id] })
  }
  view.focus(id)
}

function overview() {
  leaveFlow(false)
  state.expanded.clear()
  state.returnTo.clear()
  Object.assign(state, { selected: null, edge: null, trace: null })
  render({ reveal: state.graph.children(null).map((n) => n.id), maxZoom: 1.1 })
  renderPanel()
}

function startFlow(id) {
  const flow = state.graph.doc.flows.find((f) => f.id === id)
  const before = {
    expanded: new Set(state.expanded),
    camera: { ...view.camera },
  }
  Object.assign(state, {
    selected: null,
    edge: null,
    trace: null,
    flow: { flow, step: 0, before },
  })
  state.expanded = new Set()
  for (const s of flow.steps) {
    const e = state.graph.edges.get(s)
    state.kinds.add(e.kind)
    reveal(e.from)
    reveal(e.to)
  }
  renderKinds()
  goToStep(0)
}

function goToStep(step) {
  const { flow } = state.flow
  if (step < 0 || step >= flow.steps.length) return
  state.flow.step = step
  const e = state.graph.edges.get(flow.steps[step])
  render({ reveal: [e.from, e.to], maxZoom: 1 })
  panel.innerHTML = stepPanel(state.graph, e)
  panel.scrollTop = 0
}

function leaveFlow(restore = true) {
  if (!state.flow) return
  const { before } = state.flow
  state.flow = null
  if (!restore) return
  state.expanded = before.expanded
  render({ camera: before.camera })
  renderPanel()
}

function trace(id, dir) {
  state.trace =
    state.trace?.id === id && state.trace.dir === dir ? null : { id, dir }
  // The bar this opens or closes changes how much of the stage is free.
  const visible = state.graph.visibleNodes(state.expanded)
  render(view.fitted ? { reveal: visible, maxZoom: 1.1 } : undefined)
  renderPanel()
}

function renderKinds() {
  $('key').innerHTML = keyPanel(state.kinds)
}

// ---- Documents -----------------------------------------------------------

function markDirty(dirty) {
  state.dirty = dirty
  shell.refresh()
}

function load(doc, name) {
  const errors = validate(doc)
  if (errors.length) throw new Error(errors.slice(0, 3).join(' '))
  const graph = new Graph(doc)
  // Positions saved for other card sizes would put cards too close together.
  const outdated = doc.layout && doc.layout.geometry !== GEOMETRY
  const saved = outdated ? {} : (doc.layout ?? {})
  Object.assign(state, {
    name,
    graph,
    positions: { ...saved.positions },
    expanded: new Set(
      (saved.expanded ?? []).filter((id) => graph.nodes.has(id)),
    ),
    selected: null,
    edge: null,
    trace: null,
    flow: null,
  })
  state.returnTo.clear()
  $('doc').value = name ?? ''
  markDirty(false)
  view.boxes = new Map()
  view.routes = null
  render(
    saved.camera
      ? { camera: saved.camera }
      : { reveal: graph.children(null).map((n) => n.id), maxZoom: 1.1 },
  )
  renderPanel()
  if (outdated && Object.keys(doc.layout.positions ?? {}).length)
    toast(
      'Arranged automatically, because the saved layout is from an older version. Save layout keeps this one.',
    )
}

function exportDoc() {
  const { x, y, k } = view.camera
  const round = (v) => Math.round(v * 1000) / 1000
  return {
    ...state.graph.doc,
    layout: {
      geometry: GEOMETRY,
      positions: state.positions,
      expanded: [...state.expanded],
      camera: { x: round(x), y: round(y), k: round(k) },
    },
  }
}

function downloadCopy() {
  download(`${state.name ?? 'architecture'}.json`, toJsonFile(exportDoc()))
  markDirty(false)
}

async function save() {
  if (!state.graph) return
  if (!state.name) return downloadCopy()
  try {
    const res = await fetch(
      `api/architectures/${encodeURIComponent(state.name)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(exportDoc()),
      },
    )
    if (!res.ok) throw new Error(await res.text())
    markDirty(false)
    toast('Saved the layout and the current view.')
  } catch (err) {
    toast(`Not saved: ${err.message}. Use Download to keep a copy.`)
  }
}

function resetLayout() {
  state.positions = {}
  state.returnTo.clear()
  markDirty(true)
  render({ reveal: state.graph.visibleNodes(state.expanded), maxZoom: 1.1 })
}

const confirmDiscard = () =>
  !state.dirty || confirm('Discard the layout changes you have not saved?')

async function openNamed(name) {
  try {
    const res = await fetch(`api/architectures/${encodeURIComponent(name)}`)
    if (!res.ok) throw new Error(await res.text())
    load(await res.json(), name)
  } catch (err) {
    toast(`Could not open ${name}: ${err.message}`)
  }
}

async function showSource(button) {
  const item = button.closest('li')
  const shown = item.querySelector('.code')
  if (shown) return shown.remove()
  const { path, line, symbol, text } = button.dataset
  try {
    if (!state.name)
      throw new Error(
        'Source is only available for architectures served from this folder',
      )
    const res = await fetch(
      `api/architectures/${encodeURIComponent(state.name)}/source?path=${encodeURIComponent(path)}`,
    )
    if (!res.ok) throw new Error(await res.text())
    const source = await res.text()
    item.insertAdjacentHTML(
      'beforeend',
      snippet(source, locate(source, { symbol, text }) ?? Number(line), path),
    )
  } catch (err) {
    toast(`${path}: ${err.message}`)
  }
}

// ---- Events --------------------------------------------------------------

function onAction(e) {
  const b = e.target.closest('button')
  if (!b) return
  const d = b.dataset
  if (d.go !== undefined) goTo(d.go)
  else if (d.edge) goToEdge(d.edge)
  else if (d.toggle) toggle(d.toggle)
  else if (d.trace) trace(state.selected, d.trace)
  else if (d.flow) startFlow(d.flow)
  else if (d.path) showSource(b)
  else if (d.copy)
    navigator.clipboard.writeText(d.copy).then(() => toast('Copied.'))
  else if (d.step) goToStep(Number(d.step))
  else if (d.move) goToStep(state.flow.step + Number(d.move))
  else if (d.exit !== undefined)
    state.flow ? leaveFlow() : trace(state.trace.id, state.trace.dir)
  else if (d.unfold !== undefined) {
    const { nodes } = state.graph.trace(state.trace.id, state.trace.dir)
    const { graph, expanded } = state
    const closed = [...nodes].map((n) => graph.representative(n, expanded))
    for (const id of closed) if (graph.isContainer(id)) expanded.add(id)
    render({ reveal: closed, maxZoom: 1 })
  } else if (d.kind) {
    state.kinds.has(d.kind)
      ? state.kinds.delete(d.kind)
      : state.kinds.add(d.kind)
    renderKinds()
    view.routes = null
    render()
  }
}
for (const id of ['details', 'crumbs', 'flowbar', 'key'])
  $(id).addEventListener('click', onAction)

$('overview').onclick = overview

function showKey(show) {
  $('key').hidden = !show
  $('show-key').setAttribute('aria-expanded', String(show))
}
$('show-key').onclick = () => showKey($('key').hidden)

$('doc').onchange = (e) => {
  if (confirmDiscard()) openNamed(e.target.value)
  else e.target.value = state.name ?? ''
}

const search = $('search')
const results = $('results')
search.oninput = () => {
  const found = state.graph ? state.graph.search(search.value) : []
  results.hidden = !search.value.trim()
  results.innerHTML = found.length
    ? found
        .map(
          (n) =>
            `<li><button data-go="${esc(n.id)}"><b>${esc(n.label)}</b><small>${esc(
              state.graph
                .ancestors(n.id)
                .map((a) => state.graph.node(a).label)
                .join(' › ') || 'Overview',
            )}</small></button></li>`,
        )
        .join('')
    : '<li class="none">Nothing matches</li>'
}
search.onkeydown = (e) => {
  if (e.key === 'Enter') results.querySelector('button')?.click()
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    results.querySelector('button')?.focus()
  }
}
results.onkeydown = (e) => {
  const next = {
    ArrowDown: 'nextElementSibling',
    ArrowUp: 'previousElementSibling',
  }[e.key]
  if (!next) return
  e.preventDefault()
  const li = e.target.closest('li')[next]
  if (li) li.querySelector('button').focus()
  else if (e.key === 'ArrowUp') search.focus()
}
results.onclick = (e) => {
  onAction(e)
  results.hidden = true
  search.value = ''
}
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.search')) results.hidden = true
  if (!e.target.closest('#key, #show-key')) showKey(false)
})

/** Keys that belong to this mode. Returns true when the key was used. */
function onKey(e) {
  if (e.key === 'Escape') {
    if (!results.hidden) results.hidden = true
    else if (!$('key').hidden) showKey(false)
    else if (state.flow) leaveFlow()
    else if (state.trace) trace(state.trace.id, state.trace.dir)
    else if (state.graph) select(null)
  } else if (e.key === '/') search.focus()
  else if (e.key === 'Home') overview()
  else if (state.flow && e.key === 'ArrowRight') goToStep(state.flow.step + 1)
  else if (state.flow && e.key === 'ArrowLeft') goToStep(state.flow.step - 1)
  else return false
  return true
}

async function start() {
  renderKinds()
  try {
    const res = await fetch('api/architectures')
    const names = await res.json()
    $('doc').innerHTML = names.map((n) => `<option>${esc(n)}</option>`).join('')
    const wanted = new URLSearchParams(location.search).get('doc')
    const first = names.includes(wanted) ? wanted : names[0]
    if (state.graph) $('doc').value = state.name ?? ''
    else if (first) await openNamed(first)
    else toast('No architectures yet. Open a JSON file to start.')
  } catch {
    toast('Start the local server with: node serve.js')
  }
}

let started = false

export const architecture = {
  id: 'architecture',
  saveLabel: 'Save layout',
  connect(host) {
    shell = host
  },
  show() {
    if (!started) start()
    else if (state.graph) view.show(view.scene)
    started = true
  },
  title: () => state.graph?.doc.title ?? 'Interactive Architecture',
  accepts: (raw) => raw?.format === FORMAT,
  /** Open a parsed file. Returns false when the person keeps what they had. */
  open(raw) {
    if (!confirmDiscard()) return false
    load(raw, null)
    return true
  },
  actions: () => [
    ...(Object.keys(state.positions).length
      ? [
          {
            label: 'Reset layout',
            title: 'Arrange everything automatically',
            run: resetLayout,
          },
        ]
      : []),
    { label: 'Download', run: downloadCopy },
  ],
  save,
  isDirty: () => state.dirty,
  onKey,
  fit: () => view.fit(),
  zoomBy: (factor) => view.viewport.zoomBy(factor),
  zoom: () => view.camera.k,
}
