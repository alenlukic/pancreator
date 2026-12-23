// Draws a scene and turns pointer and keyboard input into callbacks. It knows
// about boxes, lines and highlight state, and nothing about where they come from.

import { esc } from '../shared/dom.js'
import { arrowhead, linePath, outline } from '../shared/shapes.js'
import { boundsOf, Viewport } from '../shared/viewport.js'
import { SIZE } from './layout.js'
import { EDGE_KINDS } from './model.js'
import { placeLabels, routeAll, trunkOf } from './route.js'

const READABLE = 0.62
const COMFORTABLE = 1.1 // largest zoom that fitting picks by itself
const MOVE_MS = 260
const LABEL_WIDTH = 116
const LABEL_LINE = 15
const LABEL_FONT = '600 12px system-ui, sans-serif'
// Lines look different when they are on the main path, supporting, or traced.
const TIP_SIZE = { main: 12, side: 9, lit: 12 }

export class View {
  constructor(root, on) {
    this.stage = root.querySelector('#stage')
    this.world = root.querySelector('#world')
    this.frames = root.querySelector('#frames')
    this.cards = root.querySelector('#cards')
    this.paths = root.querySelector('#paths')
    this.labels = root.querySelector('#labels')
    this.map = root.querySelector('#map')
    this.on = on
    this.viewport = new Viewport(this.stage, {
      min: 0.08,
      max: 2.2,
      ignore: '#flowbar',
      onChange: () => this.applyCamera(),
    })
    this.boxes = new Map()
    this.scene = null
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)')
    this.ink = document.createElement('canvas').getContext('2d')
    root.querySelector('#markers').innerHTML = Object.keys(EDGE_KINDS)
      .flatMap((k) =>
        Object.entries(TIP_SIZE).map(([look, size]) =>
          arrowhead(`tip-${k}-${look}`, `class="tip ${k} ${look}"`, size),
        ),
      )
      .join('')
    this.listen()
  }

  get camera() {
    return this.viewport.camera
  }

  // ---- Scene -------------------------------------------------------------

  /**
   * @param scene  {graph, expanded, bundles, boxes, marks}
   * @param move   {camera?} or {anchor?} — where to end up; omit to stay put
   */
  show(scene, move = {}) {
    const from = this.boxes
    const start = { ...this.camera }
    let end = move.camera ?? start
    if (move.anchor && from.has(move.anchor) && scene.boxes.has(move.anchor)) {
      const a = from.get(move.anchor)
      const b = scene.boxes.get(move.anchor)
      end = {
        k: start.k,
        x: start.x + (a.x - b.x) * start.k,
        y: start.y + (a.y - b.y) * start.k,
      }
    }
    if (move.reveal)
      end = this.cameraShowing(
        move.reveal.map((id) => scene.boxes.get(id)),
        end,
        move.maxZoom,
      )

    this.scene = scene
    this.build()
    const moved = [...scene.boxes].some(([id, b]) => {
      const a = from.get(id)
      return !a || a.x !== b.x || a.y !== b.y || a.w !== b.w || a.h !== b.h
    })
    cancelAnimationFrame(this.frame)
    clearTimeout(this.fallback)

    const finish = () => {
      cancelAnimationFrame(this.frame)
      clearTimeout(this.fallback)
      this.stage.classList.remove('moving')
      this.boxes = scene.boxes
      this.position(scene.boxes)
      this.viewport.moveTo(end)
      const all = this.fitAll()
      if (['x', 'y', 'k'].every((n) => Math.abs(all[n] - end[n]) < 0.01))
        this.fittedAt = this.camera
      if (moved || !this.routes) this.route()
      this.drawLines()
    }
    const still =
      !moved && end.x === start.x && end.y === start.y && end.k === start.k
    if (still || !from.size || this.reduced.matches || document.hidden)
      return finish()

    if (moved) this.stage.classList.add('moving')
    else this.drawLines()
    const began = performance.now()
    const step = (now) => {
      const t = Math.min(1, (now - began) / MOVE_MS)
      const f = 1 - (1 - t) ** 3
      const mix = (a, b) => a + (b - a) * f
      const camera = {
        x: mix(start.x, end.x),
        y: mix(start.y, end.y),
        k: mix(start.k, end.k),
      }
      if (moved) {
        this.position(
          new Map(
            [...scene.boxes].map(([id, b]) => {
              const a = from.get(id) ?? b
              return [
                id,
                {
                  x: mix(a.x, b.x),
                  y: mix(a.y, b.y),
                  w: mix(a.w, b.w),
                  h: mix(a.h, b.h),
                },
              ]
            }),
          ),
        )
      }
      this.viewport.moveTo(camera)
      if (t < 1) this.frame = requestAnimationFrame(step)
      else finish()
    }
    this.frame = requestAnimationFrame(step)
    // Frames stop in a background tab; never leave the scene half moved.
    this.fallback = setTimeout(finish, MOVE_MS + 300)
  }

  build() {
    const { graph, expanded, boxes, marks } = this.scene
    this.stage.classList.toggle('soft', Boolean(marks.soft))
    this.elements ??= new Map()
    for (const [id, parts] of this.elements) {
      if (boxes.has(id)) continue
      parts.card.remove()
      parts.frame?.remove()
      this.elements.delete(id)
    }
    // Keep DOM order equal to reading order so that Tab follows the diagram.
    let previous = null
    for (const id of boxes.keys()) {
      const node = graph.node(id)
      let parts = this.elements.get(id)
      if (!parts) {
        parts = { card: document.createElement('div') }
        parts.card.dataset.id = id
        this.elements.set(id, parts)
      }
      const open = expanded.has(id) && graph.isContainer(id)
      if (parts.open !== open || parts.node !== node) {
        parts.open = open
        parts.node = node
        const inner = graph.children(id).length
        const notes = node.notes?.length ?? 0
        // Numbers match the main path listed in the side pane.
        const order = node.parent == null && graph.mainPath().indexOf(id) + 1
        const { w, h } = boxes.get(id)
        const picture = open
          ? ''
          : `<svg class="shape" width="${w}" height="${h}">${outline(
              node.kind,
              { x: 1, y: 1, w: w - 2, h: h - 2 },
            )
              .map((d, i) => `<path d="${d}"${i ? ' class="detail"' : ''}/>`)
              .join('')}</svg>`
        parts.card.innerHTML =
          `${picture}<button class="main"><span class="name">${order ? `<i>${order}</i>` : ''}${esc(node.label)}</span>${node.brief && !open ? `<span class="brief">${esc(node.brief)}</span>` : ''}</button>` +
          (notes
            ? `<i class="notes" title="${notes === 1 ? 'Has a note' : `Has ${notes} notes`}"></i>`
            : '') +
          (inner
            ? `<button class="toggle" aria-expanded="${open}" aria-label="${open ? 'Close' : 'Open'} ${esc(node.label)}" title="${open ? 'Close' : `Open to see ${inner} parts`}">${open ? '−' : '+'}</button>`
            : '')
      }
      const onPath = graph.mainPath(node.parent ?? null).includes(id)
      const state = [
        onPath ? 'main-path' : 'side',
        marks.selected === id && 'selected',
        marks.nodes && !marks.nodes.has(id) && 'dim',
      ]
        .filter(Boolean)
        .join(' ')
      parts.card.className = `card ${node.kind} ${open ? 'open' : ''} ${graph.isContainer(id) ? 'container' : ''} ${state}`
      if (open && !parts.frame) {
        parts.frame = document.createElement('div')
        this.frames.append(parts.frame)
      } else if (!open && parts.frame) {
        parts.frame.remove()
        parts.frame = null
      }
      if (parts.frame) {
        parts.frame.className = `frame ${node.kind} ${state}`
        parts.frame.dataset.id = id
        parts.frame.style.zIndex = graph.ancestors(id).length
      }
      const place = previous ? previous.nextSibling : this.cards.firstChild
      if (place !== parts.card) this.cards.insertBefore(parts.card, place)
      previous = parts.card
    }
  }

  position(boxes) {
    for (const [id, b] of boxes) {
      const { card, frame, open } = this.elements.get(id)
      const at = `translate(${b.x}px, ${b.y}px)`
      card.style.transform = at
      card.style.width = `${b.w}px`
      card.style.height = `${open ? SIZE.header : b.h}px`
      if (frame) {
        frame.style.transform = at
        frame.style.width = `${b.w}px`
        frame.style.height = `${b.h}px`
      }
    }
  }

  route() {
    const { graph, bundles, expanded, boxes } = this.scene
    const open = new Set(
      [...boxes.keys()].filter(
        (id) => expanded.has(id) && graph.isContainer(id),
      ),
    )
    this.routes = routeAll(bundles, boxes, open, (c, id) =>
      graph.contains(c, id),
    )
  }

  /** Break a label into short lines and measure it. */
  measure(text) {
    this.ink.font = LABEL_FONT
    const lines = ['']
    for (const word of text.split(' ')) {
      const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word
      if (lines.at(-1) && this.ink.measureText(next).width > LABEL_WIDTH)
        lines.push(word)
      else lines[lines.length - 1] = next
    }
    return {
      lines,
      w: Math.max(...lines.map((l) => this.ink.measureText(l).width)) + 14,
      h: lines.length * LABEL_LINE + 6,
    }
  }

  /** What a line carries, with both directions of a two-way line. */
  describe({ from, to, label, back }) {
    const name = (id) => this.scene.graph.node(id).label
    const way = (a, b, what) => `${name(a)} → ${name(b)}: ${what}`
    return [
      way(from, to, label),
      ...(back ? [way(to, from, back.label)] : []),
    ].join('\n')
  }

  drawLines() {
    const { bundles, boxes, expanded, graph, marks } = this.scene
    const bright = (b) => !marks.edges || marks.edges.has(b.key)
    const drawn = bundles.filter((b) => this.routes.has(b.key))
    const lit = (b) => Boolean(marks.edges) && bright(b) && !marks.plain
    const rank = (b) => bright(b) * 2 + b.main
    this.paths.innerHTML = [...drawn]
      .sort((a, b) => rank(a) - rank(b))
      .map((b) => {
        const d = linePath(this.routes.get(b.key))
        const look = lit(b) ? 'lit' : b.main ? 'main' : 'side'
        const tip = `url(#tip-${b.kind}-${look})`
        const cls = `${b.kind} ${look} ${bright(b) ? '' : 'dim'} ${marks.edge === b.key ? 'current' : ''}`
        return `<g class="line ${cls}" data-key="${esc(b.key)}"><path class="hit" d="${d}"/><path class="stroke" d="${d}" marker-end="${tip}"${b.back ? ` marker-start="${tip}"` : ''}/></g>`
      })
      .join('')

    const items = drawn.map((b) => ({
      ...this.measure(b.label),
      key: b.key,
      bundle: b,
      points: this.routes.get(b.key),
      priority:
        (marks.edge === b.key ? 4 : 0) + (lit(b) ? 2 : 0) + (b.main ? 1 : 0),
    }))
    const obstacles = [...boxes].map(([id, b]) =>
      expanded.has(id) && graph.isContainer(id) ? { ...b, h: SIZE.header } : b,
    )
    // One label per trunk; the other branches show theirs on hover.
    const named = new Map()
    for (const i of items) {
      const key = trunkOf(i.bundle)
      if (!named.has(key) || named.get(key).priority < i.priority)
        named.set(key, i)
    }
    const spots = placeLabels([...named.values()], obstacles)
    for (const i of items) {
      if (spots.has(i.key)) continue
      const [[ax, ay], [bx, by]] = i.points.slice(-2)
      spots.set(i.key, { x: (ax + bx) / 2, y: (ay + by) / 2, echo: true })
    }
    this.labels.innerHTML = items
      .map(({ key, bundle, lines, priority }) => {
        const { x, y, clear, echo } = spots.get(key)
        // A label without a clear spot waits until its line is pointed at.
        const quiet = echo || (!clear && !priority)
        const cls = `${bundle.kind} ${quiet ? 'quiet' : ''} ${bright(bundle) ? '' : 'dim'} ${lit(bundle) ? 'lit' : bundle.main ? 'main' : 'side'} ${marks.edge === key ? 'current' : ''}`
        return `<button class="tag ${cls}" tabindex="-1" data-key="${esc(key)}" title="${esc(this.describe(bundle))}" style="left:${x}px;top:${y}px"><span>${lines.map(esc).join('<br>')}</span></button>`
      })
      .join('')
    this.drawMap()
  }

  // ---- Camera ------------------------------------------------------------

  applyCamera() {
    const { x, y, k } = this.camera
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${k})`
    this.stage.style.setProperty(
      '--boost',
      Math.min(2.1, Math.max(1, 0.72 / k)),
    )
    this.stage.classList.toggle('far', k < 0.55)
    this.drawMap()
    this.on.zoom(k)
  }

  cameraFitting(list, maxZoom = COMFORTABLE) {
    return this.viewport.fitting(boundsOf(list), {
      maxZoom,
      inset: { left: 48, right: 48, top: 56, bottom: this.covered() },
    })
  }

  /** Height at the bottom of the stage that is hidden behind controls. */
  covered() {
    const bar = this.stage.querySelector('#flowbar')
    return bar.hidden ? 60 : bar.offsetHeight + 76
  }

  /**
   * Smallest change to `camera` that brings the boxes fully into view. If they do
   * not fit, zoom out as far as text stays readable and start at their top left.
   */
  cameraShowing(list, camera, maxZoom) {
    if (maxZoom) return this.cameraFitting(list, maxZoom)
    const b = boundsOf(list)
    const { clientWidth: W, clientHeight: H } = this.stage
    const edge = {
      left: 36,
      right: 36,
      top: 56,
      bottom: Math.max(124, this.covered()),
    }
    const roomX = W - edge.left - edge.right
    const roomY = H - edge.top - edge.bottom
    const fit = Math.min(roomX / b.w, roomY / b.h)
    const k =
      fit >= camera.k ? camera.k : Math.max(fit, Math.min(camera.k, READABLE))
    const place = (now, start, size, low, room) => {
      const slack = room - size * k
      if (slack < 0) return low - start * k
      if (k !== camera.k) return low + slack / 2 - start * k
      return Math.max(low - start * k, Math.min(low + slack - start * k, now))
    }
    return {
      k,
      x: place(camera.x, b.x, b.w, edge.left, roomX),
      y: place(camera.y, b.y, b.h, edge.top, roomY),
    }
  }

  fitAll() {
    return this.cameraFitting([...this.scene.boxes.values()])
  }

  fit() {
    if (this.scene) this.show(this.scene, { camera: this.fitAll() })
  }

  /** Whether the camera is where fitting would put it. */
  get fitted() {
    return this.fittedAt === this.camera
  }

  drawMap() {
    if (!this.scene?.boxes.size) return
    const ctx = this.map.getContext('2d')
    const { width, height } = this.map
    const b = boundsOf([...this.scene.boxes.values()])
    const k = Math.min((width - 16) / b.w, (height - 16) / b.h)
    const ox = (width - b.w * k) / 2 - b.x * k
    const oy = (height - b.h * k) / 2 - b.y * k
    this.mapScale = { k, ox, oy }
    const { x, y, k: zoom } = this.camera
    const { clientWidth, clientHeight } = this.stage
    this.map.hidden =
      b.x * zoom + x >= 0 &&
      b.y * zoom + y >= 0 &&
      (b.x + b.w) * zoom + x <= clientWidth &&
      (b.y + b.h) * zoom + y <= clientHeight
    if (this.map.hidden) return
    const style = getComputedStyle(this.stage)
    ctx.clearRect(0, 0, width, height)
    for (const [id, box] of this.scene.boxes) {
      const node = this.scene.graph.node(id)
      const open = this.scene.expanded.has(id)
      ctx.globalAlpha = open ? 0.16 : 0.75
      ctx.fillStyle = style.getPropertyValue(`--${node.kind}`)
      ctx.fillRect(
        box.x * k + ox,
        box.y * k + oy,
        Math.max(2, box.w * k),
        Math.max(2, box.h * k),
      )
    }
    ctx.globalAlpha = 1
    ctx.strokeStyle = style.getPropertyValue('--ink')
    const c = this.camera
    ctx.strokeRect(
      (-c.x / c.k) * k + ox,
      (-c.y / c.k) * k + oy,
      (this.stage.clientWidth / c.k) * k,
      (this.stage.clientHeight / c.k) * k,
    )
  }

  // ---- Input -------------------------------------------------------------

  listen() {
    const { stage, on } = this
    const idAt = (t) => t.closest?.('[data-id]')?.dataset.id
    const keyAt = (t) => t.closest?.('[data-key]')?.dataset.key

    stage.addEventListener('pointerdown', (e) => {
      if (
        e.button !== 0 ||
        !e.target.closest('#world, #stage') ||
        e.target.closest('#crumbs, #flowbar, #map, .toggle')
      )
        return
      const card = e.target.closest('.card')
      const begin = {
        x: e.clientX,
        y: e.clientY,
        camera: { ...this.camera },
        id: card && idAt(card),
      }
      let dragging = false
      let last = null
      const shift = (box) => ({ ...box, x: box.x + last.x, y: box.y + last.y })
      const move = (m) => {
        const dx = m.clientX - begin.x
        const dy = m.clientY - begin.y
        if (!dragging && Math.hypot(dx, dy) < 5) return
        if (!dragging) {
          dragging = true
          stage.classList.add(begin.id ? 'dragging' : 'panning')
        }
        if (!begin.id) {
          return this.viewport.moveTo({
            ...begin.camera,
            x: begin.camera.x + dx,
            y: begin.camera.y + dy,
          })
        }
        last = { x: dx / this.camera.k, y: dy / this.camera.k }
        const { graph, boxes } = this.scene
        this.position(
          new Map(
            [...boxes]
              .filter(([id]) => graph.contains(begin.id, id))
              .map(([id, b]) => [id, shift(b)]),
          ),
        )
      }
      const stop = () => {
        removeEventListener('pointermove', move)
        removeEventListener('pointerup', up)
        removeEventListener('pointercancel', cancel)
        stage.classList.remove('dragging', 'panning')
      }
      const up = () => {
        stop()
        if (!dragging) return
        // The click that follows a drag is not a selection.
        const swallow = (c) => {
          c.stopPropagation()
          c.preventDefault()
        }
        addEventListener('click', swallow, { capture: true, once: true })
        setTimeout(
          () => removeEventListener('click', swallow, { capture: true }),
          0,
        )
        if (begin.id && last) {
          const { graph, boxes } = this.scene
          const dropped = new Map(
            [...boxes].map(([id, b]) => [
              id,
              graph.contains(begin.id, id) ? shift(b) : b,
            ]),
          )
          on.move(begin.id, last.x, last.y, () => {
            this.boxes = dropped
          })
        }
      }
      const cancel = () => {
        stop()
        this.position(this.boxes)
      }
      addEventListener('pointermove', move)
      addEventListener('pointerup', up)
      addEventListener('pointercancel', cancel)
    })

    stage.addEventListener('click', (e) => {
      // The controls redraw themselves on click, so ask where the click began.
      if (e.composedPath().some((n) => n.matches?.('#crumbs, #flowbar, #map')))
        return
      const id = idAt(e.target)
      const key = keyAt(e.target)
      if (e.target.closest('.toggle')) on.toggle(id)
      else if (key) on.selectEdge(key)
      else if (e.target.closest('.card')) on.select(id)
      else on.select(null)
    })
    stage.addEventListener('dblclick', (e) => {
      const card = e.target.closest('.card')
      if (card && !e.target.closest('.toggle')) on.toggle(idAt(card))
    })
    stage.addEventListener('keydown', (e) => {
      const card = e.target.closest('.card')
      if (!card) return
      const id = idAt(card)
      const open = this.scene.expanded.has(id)
      if (
        (e.key === 'ArrowRight' && !open) ||
        (e.key === 'ArrowLeft' && open)
      ) {
        e.preventDefault()
        on.toggle(id)
      }
    })
    const hover = (state) => (e) => {
      const key = keyAt(e.target)
      if (!key) return
      for (const el of stage.querySelectorAll(
        `[data-key="${CSS.escape(key)}"]`,
      ))
        el.classList.toggle('hover', state)
    }
    stage.addEventListener('pointerover', hover(true))
    stage.addEventListener('pointerout', hover(false))

    this.map.addEventListener('pointerdown', (e) => {
      const go = (m) => {
        const rect = this.map.getBoundingClientRect()
        const { k, ox, oy } = this.mapScale
        const x =
          (((m.clientX - rect.left) / rect.width) * this.map.width - ox) / k
        const y =
          (((m.clientY - rect.top) / rect.height) * this.map.height - oy) / k
        this.viewport.moveTo({
          k: this.camera.k,
          x: stage.clientWidth / 2 - x * this.camera.k,
          y: stage.clientHeight / 2 - y * this.camera.k,
        })
      }
      go(e)
      this.map.setPointerCapture(e.pointerId)
      this.map.onpointermove = go
      this.map.onpointerup = () => {
        this.map.onpointermove = null
      }
    })
    // Keep a fitted diagram fitted, but never move one the person has placed.
    new ResizeObserver(() => {
      if (!stage.clientWidth) return // another mode is showing
      if (this.fitted && this.scene) {
        this.viewport.moveTo(this.fitAll())
        this.fittedAt = this.camera
      } else this.drawMap()
    }).observe(stage)
  }

  focus(id) {
    this.elements
      .get(id)
      ?.card.querySelector('.main')
      .focus({ preventScroll: true })
  }
}
