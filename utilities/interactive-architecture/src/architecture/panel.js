// Builds the side pane as HTML strings from the generic model. Every pane has
// the same order: what this is, what to do with it, what it connects to, and
// then the facts for readers who need them, folded until asked for.

import { esc } from '../shared/dom.js'
import { outline } from '../shared/shapes.js'
import { EDGE_KINDS, NODE_KINDS, NOTE_TYPES } from './model.js'

const SHOWN = 3 // items of a long list shown before "more"

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

const kindName = (kind, text) => `<p class="kind ${kind}">${esc(text)}</p>`

const section = (title, body) =>
  body ? `<section><h3>${esc(title)}</h3>${body}</section>` : ''

/** Facts most readers skip, folded under a heading that says how many. */
const folded = (title, body, count) =>
  body
    ? `<details class="fold"><summary>${esc(title)}${count ? `<span class="count">${count}</span>` : ''}</summary>${body}</details>`
    : ''

const more = (items) =>
  items.length > SHOWN + 1
    ? items.slice(0, SHOWN).join('') +
      `<details class="more"><summary>${items.length - SHOWN} more</summary>${items.slice(SHOWN).join('')}</details>`
    : items.join('')

const link = (graph, id) =>
  `<button class="link" data-go="${esc(id)}">${esc(graph.node(id).label)}</button>`

const refs = (list = []) =>
  list.length
    ? `<ul class="refs">${list
        .map((r) => {
          const name = r.symbol ?? r.text ?? ''
          return `<li><button data-path="${esc(r.path)}" data-line="${r.line ?? 1}" data-symbol="${esc(r.symbol)}" data-text="${esc(r.text)}"><b>${esc(name || r.path)}</b><span>${esc(r.path)}${r.line ? `:${r.line}` : ''}</span></button></li>`
        })
        .join('')}</ul>`
    : ''

const rows = (list = []) =>
  list.length
    ? `<dl>${list
        .map(
          (f) =>
            `<div><dt><code>${esc(f.name)}</code>${f.type ? `<em>${esc(f.type)}</em>` : ''}${f.value !== undefined ? `<em>${esc(f.value)}</em>` : ''}</dt>${f.note ? `<dd>${esc(f.note)}</dd>` : ''}</div>`,
        )
        .join('')}</dl>`
    : ''

const failureRows = (list = []) =>
  list.length
    ? `<dl class="fail">${list.map((f) => `<div><dt>${esc(f.when)}</dt><dd>${esc(f.then)}</dd></div>`).join('')}</dl>`
    : ''

const notes = (list = []) =>
  list
    .map(
      (n) =>
        `<article class="note ${esc(n.type)}"><h4>${esc(NOTE_TYPES[n.type] ?? n.type)}</h4><p>${esc(n.text)}</p>${refs(n.refs)}</article>`,
    )
    .join('')

/** The same facts from a component and from every part inside it. */
function gather(graph, id, key, show) {
  const own = graph.node(id)[key] ?? []
  const parts = graph
    .descendants(id)
    .map((d) => graph.node(d))
    .filter((d) => d[key]?.length)
  return {
    count: parts.reduce((n, d) => n + d[key].length, own.length),
    body:
      show(own) +
      parts
        .map(
          (d) => `<div class="part">${link(graph, d.id)}${show(d[key])}</div>`,
        )
        .join(''),
  }
}

/**
 * Edges that cross a component's border, grouped by the neighbour a reader sees
 * beside it. One line per neighbour, then what moves.
 */
function neighbours(graph, id, edges, end) {
  const groups = new Map()
  for (const e of edges) {
    const far = [...graph.ancestors(e[end]), e[end]]
    const beside = far.find((a) => !graph.contains(a, id))
    if (!groups.has(beside)) groups.set(beside, new Map())
    const same = groups.get(beside)
    const key = `${e.kind} ${e.label}`
    same.set(key, [...(same.get(key) ?? []), e])
  }
  const items = [...groups].map(
    ([other, same]) =>
      `<li>${link(graph, other)}${more(
        [...same.values()].map(
          ([e, ...rest]) =>
            `<button class="edge ${e.kind}" data-edge="${esc(e.id)}">${esc(e.label)}${rest.length ? ` <small>× ${rest.length + 1}</small>` : ''}</button>`,
        ),
      )}</li>`,
  )
  return items.length ? `<ul class="neighbours">${items.join('')}</ul>` : ''
}

export function nodePanel(graph, id, { open, trace }) {
  const n = graph.node(id)
  const inner = graph.children(id)
  const { incoming, outgoing } = graph.boundary(id)
  const of = (edges, ...kinds) => edges.filter((e) => kinds.includes(e.kind))
  const list = (edges, end) => neighbours(graph, id, edges, end)

  const button = (dir, text) =>
    `<button data-trace="${dir}" aria-pressed="${trace === dir}">${text}</button>`
  const expand = inner.length
    ? `<button data-toggle="${esc(id)}" class="${open ? '' : 'primary'}">${open ? 'Close' : `Open ${plural(inner.length, 'part')}`}</button>`
    : ''

  const config = gather(graph, id, 'config', rows)
  const failures = gather(graph, id, 'failures', failureRows)
  const partNotes = graph
    .descendants(id)
    .map((d) => graph.node(d))
    .filter((d) => d.notes?.length)
  const failing = of(outgoing, 'failure')
  const failedBy = of(incoming, 'failure')
  const uses = of(outgoing, 'dependency')
  const usedBy = of(incoming, 'dependency')
  const libraries = (n.dependencies ?? [])
    .map((d) => `<code>${esc(d)}</code>`)
    .join(' ')

  return `
    <header>
      ${kindName(n.kind, NODE_KINDS[n.kind])}
      <h2>${esc(n.label)}</h2>
      ${n.brief ? `<p class="lead">${esc(n.brief)}</p>` : ''}
    </header>
    <div class="actions">${expand}${button('up', 'Trace back')}${button('down', 'Trace forward')}</div>
    ${n.description ? `<p>${esc(n.description)}</p>` : ''}
    ${notes(n.notes)}
    ${section('Receives', list(of(incoming, 'data', 'control'), 'from') + rows(n.inputs))}
    ${section('Sends', list(of(outgoing, 'data', 'control'), 'to') + rows(n.outputs))}
    ${section('Fields', rows(n.fields))}
    ${section('Source', refs(n.refs))}
    <div class="folds">
      ${folded('Parts', inner.length ? `<ul class="plain">${inner.map((c) => `<li>${link(graph, c.id)}${c.brief ? `<small>${esc(c.brief)}</small>` : ''}</li>`).join('')}</ul>` : '', inner.length)}
      ${folded(
        'Notes on the parts',
        partNotes
          .map(
            (d) =>
              `<div class="part">${link(graph, d.id)}${notes(d.notes)}</div>`,
          )
          .join(''),
        partNotes.reduce((total, d) => total + d.notes.length, 0),
      )}
      ${folded('Configuration', config.body, config.count)}
      ${folded(
        'Failure paths',
        failures.body + list(failing, 'to') + list(failedBy, 'from'),
        failures.count + failing.length + failedBy.length,
      )}
      ${folded(
        'Dependencies',
        (libraries && `<p>${libraries}</p>`) +
          list(uses, 'to') +
          list(usedBy, 'from'),
        (n.dependencies?.length ?? 0) + uses.length + usedBy.length,
      )}
    </div>`
}

const ends = (graph, e) =>
  `<p class="ends">${link(graph, e.from)} → ${link(graph, e.to)}</p>`

const edgeFacts = (e) => `
  ${e.detail ? `<p>${esc(e.detail)}</p>` : ''}
  ${e.carries?.length ? `<p>${e.carries.map((c) => `<code>${esc(c)}</code>`).join(' ')}</p>` : ''}
  ${notes(e.notes)}
  ${refs(e.refs)}`

/** Everything that moves one way along a line. */
function direction(graph, { summary, edges }, focus) {
  const items = edges.map((e) => {
    const body = `${ends(graph, e)}${edgeFacts(e)}`
    return `<details class="hop" ${e.id === focus ? 'open data-focus' : ''}><summary>${esc(e.label)}</summary>${body}</details>`
  })
  return `${summary?.detail ? `<p>${esc(summary.detail)}</p>` : ''}${items.join('')}`
}

export function edgePanel(graph, bundle, focus) {
  const { back, summary, edges } = bundle
  const name = (id) => graph.node(id).label
  const forward = back
    ? { summary, edges: edges.filter((e) => !back.edges.includes(e)) }
    : bundle
  const single = !summary && edges.length === 1
  const way = (from, to) => `${name(from)} → ${name(to)}`
  return `
    <header>
      ${kindName(bundle.kind, EDGE_KINDS[bundle.kind])}
      <h2>${esc(single ? bundle.label : `${name(bundle.from)} ${back ? '⇄' : '→'} ${name(bundle.to)}`)}</h2>
      ${single ? ends(graph, edges[0]) : back ? '' : `<p class="lead">${esc(bundle.label)}</p>`}
    </header>
    ${
      single
        ? edgeFacts(edges[0])
        : back
          ? section(
              way(bundle.from, bundle.to),
              direction(graph, forward, focus),
            ) +
            section(way(bundle.to, bundle.from), direction(graph, back, focus))
          : direction(graph, forward, focus)
    }`
}

/** One step of a flow: what moves, then what happens where it arrives. */
export function stepPanel(graph, e) {
  const n = graph.node(e.to)
  return `
    ${edgePanel(graph, { ...e, summary: null, back: null, edges: [e] })}
    <section class="arrival">
      ${kindName(n.kind, NODE_KINDS[n.kind])}
      <h2>${esc(n.label)}</h2>
      ${n.brief ? `<p class="lead">${esc(n.brief)}</p>` : ''}
      ${n.description ? `<p>${esc(n.description)}</p>` : ''}
      ${notes(n.notes)}
      ${rows([...(n.outputs ?? []), ...(n.fields ?? [])])}
      ${section('Source', refs(n.refs))}
      <div class="folds">
        ${folded('Configuration', rows(n.config), n.config?.length)}
        ${folded('Failure paths', failureRows(n.failures), n.failures?.length)}
      </div>
    </section>`
}

export function overviewPanel(graph) {
  const { doc } = graph
  const path = graph.mainPath(null)
  const others = graph.children(null).filter((n) => !path.includes(n.id))
  const [first, ...rest] = doc.flows ?? []
  const steps = (f) => plural(f.steps.length, 'step')

  const all = [...graph.nodes.values()].flatMap((n) =>
    (n.notes ?? []).map((note) => ({ ...note, id: n.id })),
  )
  const findings = Object.entries(NOTE_TYPES)
    .map(([type, title]) => {
      const list = all.filter((n) => n.type === type)
      const items = list.map(
        (n) =>
          `<li><button data-go="${esc(n.id)}"><b>${esc(graph.node(n.id).label)}</b><span>${esc(n.text)}</span></button></li>`,
      )
      return folded(
        title,
        items.length ? `<ul class="pick">${items.join('')}</ul>` : '',
        list.length,
      )
    })
    .join('')

  return `
    <header>
      <h2>${esc(doc.title ?? 'Architecture')}</h2>
      ${doc.description ? `<p class="lead">${esc(doc.description)}</p>` : ''}
    </header>
    ${section(
      'Main path',
      path.length
        ? `<ol class="path">${path
            .map((id) => {
              const n = graph.node(id)
              return `<li><button data-go="${esc(id)}"><b>${esc(n.label)}</b><span>${esc(n.brief ?? '')}</span></button></li>`
            })
            .join('')}</ol>`
        : '',
    )}
    ${
      path.length && others.length
        ? `<p class="also">Supported by ${others.map((n) => link(graph, n.id)).join(', ')}.</p>`
        : ''
    }
    ${section(
      'Walk through it',
      first &&
        `<div class="featured"><b>${esc(first.label)}</b><p>${esc(first.description ?? '')}</p><button class="primary" data-flow="${esc(first.id)}">Start, ${steps(first)}</button></div>` +
          `<ul class="flows">${rest
            .map(
              (f) =>
                `<li><button data-flow="${esc(f.id)}" title="${esc(f.description ?? '')}"><span>${esc(f.label)}</span><small>${steps(f)}</small></button></li>`,
            )
            .join('')}</ul>`,
    )}
    <div class="folds">${findings}</div>
    ${doc.source?.commit ? `<p class="from">Read from commit <code>${esc(doc.source.commit)}</code></p>` : ''}`
}

/** What shapes and lines mean, with a switch for each kind of line. */
export function keyPanel(shown) {
  const box = { x: 1, y: 1, w: 42, h: 24 }
  const shapes = Object.entries(NODE_KINDS).map(
    ([kind, label]) =>
      `<li class="${kind}"><svg width="44" height="26" aria-hidden="true">${outline(
        kind,
        box,
      )
        .map((d) => `<path d="${d}"/>`)
        .join('')}</svg>${label}</li>`,
  )
  const lines = Object.entries(EDGE_KINDS).map(
    ([kind, label]) =>
      `<li><button class="${kind}" data-kind="${kind}" aria-pressed="${shown.has(kind)}"><i></i>${label}<span>${shown.has(kind) ? 'Shown' : 'Hidden'}</span></button></li>`,
  )
  return `
    <h3>Components</h3>
    <ul class="shapes">${shapes.join('')}</ul>
    <p>A card with a <b>+</b> has parts inside. A dot marks a note.</p>
    <h3>Lines</h3>
    <ul class="kinds">${lines.join('')}</ul>
    <p>Thick lines follow the main path. Point at any line to see what it carries. Control and failure lines appear once you open a component they connect.</p>`
}

export function snippet(text, line, path) {
  const all = text.split('\n')
  const start = Math.max(0, line - 4)
  const shown = all.slice(start, line + 32)
  return `<figure class="code"><figcaption><span>${esc(path)}:${line}</span><button data-copy="${esc(path)}:${line}">Copy</button></figcaption><pre>${shown
    .map(
      (l, i) =>
        `<span class="${start + i + 1 === line ? 'at' : ''}"><i>${start + i + 1}</i>${esc(l) || ' '}</span>`,
    )
    .join('')}</pre></figure>`
}
