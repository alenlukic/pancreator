// Sketch mode: a small editor for shapes and connectors.

import {
  $,
  clamp,
  download,
  isTyping,
  toast,
  toJsonFile,
} from '../shared/dom.js'
import { boundsOf, Viewport } from '../shared/viewport.js'
import { emptyPanel, groupPanel, linkPanel, shapePanel } from './inspector.js'
import {
  accepts,
  canLink,
  clean,
  empty,
  example,
  fieldValue,
  insert,
  isEmpty,
  middle,
  newLink,
  newShape,
  pick,
  resized,
  round,
  shapeOf,
  snap,
  without,
} from './model.js'
import {
  arrowheads,
  captionMarkup,
  DRAFT_COLOR,
  draftLink,
  linkHandles,
  linkMarkup,
  marquee,
  portDots,
  resizeHandles,
  selectionBox,
  shapeMarkup,
  svgFile,
} from './render.js'

const DRAFT_KEY = 'sketch.local.v1'
const CLIPBOARD = 'sketch-selection'
const HISTORY = 60
const COPY_OFFSET = 22
const SNAP_PIXELS = 13
const DOUBLE_CLICK_MS = 450
const MARGIN = 32

const TOOLS = [
  {
    id: 'select',
    label: 'Select',
    key: 'v',
    hint: 'Drag blank space to select shapes. Double-click a shape to label it.',
  },
  { id: 'rect', label: '▭ Box', key: 'r', hint: 'Click to place a box.' },
  { id: 'oval', label: '○ Oval', key: 'o', hint: 'Click to place an oval.' },
  {
    id: 'diamond',
    label: '◇ Diamond',
    key: 'd',
    hint: 'Click to place a diamond.',
  },
  { id: 'text', label: 'T Text', key: 't', hint: 'Click to place text.' },
  {
    id: 'link',
    label: '→ Arrow',
    key: 'a',
    hint: 'Drag between shapes, or click two endpoints.',
  },
  {
    id: 'pan',
    label: 'Pan',
    key: 'h',
    hint: 'Drag the canvas to move around.',
  },
]

const board = $('board')
const inspector = $('inspector')
const popup = $('popup')

let shell = null
let doc = empty()
let past = []
let future = []
let chosen = new Set() // ids of selected shapes, or of one link
let tool = 'select'
let drag = null
let pending = null // first end of a link being drawn
let hover = null // link end under the pointer
let spaceHeld = false
let editing = null // {id, element} while a label is edited on the canvas
let menu = null // {id, point} while the popup is open
let clipboard = null
let pastes = 0
let lastClick = null
let saved = true // the draft in this browser is up to date

const viewport = new Viewport(board, {
  min: 0.2,
  max: 4,
  onChange: (camera) => {
    if (!isActive()) return
    keepDraft()
    paint()
    shell.showZoom(camera.k)
  },
})

const isActive = () => !$('desk').hidden
const shape = (id) => shapeOf(doc, id)
const linkOf = (id) => doc.links.find((l) => l.id === id)
const item = (id) => shape(id) ?? linkOf(id)
/** The selected item, when exactly one is selected. */
const single = () => (chosen.size === 1 ? item([...chosen][0]) : null)

// ---- Draft and history ---------------------------------------------------

function keepDraft() {
  try {
    const draft = JSON.stringify({ doc, camera: viewport.camera })
    localStorage.setItem(DRAFT_KEY, draft)
    saved = true
  } catch {
    saved = false
  }
}

function restoreDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT_KEY))
    if (!draft) return
    doc = clean(draft.doc)
    const { x, y, k } = draft.camera
    if ([x, y, k].every(Number.isFinite)) {
      viewport.camera = { x, y, k: clamp(k, viewport.min, viewport.max) }
    }
  } catch {
    toast('The draft kept in this browser could not be read.')
  }
}

function record(before) {
  if (JSON.stringify(before) === JSON.stringify(doc)) return
  past.push(before)
  if (past.length > HISTORY) past.shift()
  future = []
  keepDraft()
  shell.refresh()
}

function change(edit) {
  const before = structuredClone(doc)
  edit()
  record(before)
  paint()
  showFields()
}

function travel(from, to) {
  if (!from.length) return
  to.push(doc)
  doc = from.pop()
  chosen = new Set()
  pending = null
  hover = null
  keepDraft()
  shell.refresh()
  paint()
  showFields()
}

const undo = () => travel(past, future)
const redo = () => travel(future, past)

// ---- Drawing -------------------------------------------------------------

function paint() {
  const { x, y, k } = viewport.camera
  const move = `translate(${x} ${y}) scale(${k})`
  $('drawing').setAttribute('transform', move)
  $('dots').setAttribute('patternTransform', move)
  board.dataset.tool = spaceHeld ? 'pan' : tool
  board.classList.toggle('dragging', Boolean(drag))

  $('arrowheads').innerHTML = arrowheads(doc.links, [DRAFT_COLOR])
  $('drawn-links').innerHTML = doc.links.map((l) => linkMarkup(doc, l)).join('')
  $('drawn-links').insertAdjacentHTML('beforeend', captions())
  $('drawn-shapes').innerHTML = doc.nodes.map(shapeMarkup).join('')
  $('handles').innerHTML = overlay(k)

  $('blank').hidden = !isEmpty(doc) || tool !== 'select'
  const current = TOOLS.find((t) => t.id === tool)
  $('hint').textContent =
    (pending ? 'Choose the second endpoint. Esc cancels.' : current.hint) +
    (saved ? '' : ' This browser cannot keep a draft, so save a file.')
  placeEditor()
  placePopup()
}

const drawnPath = (id) =>
  $('drawn-links').querySelector(`[data-item="${CSS.escape(id)}"] .line-path`)

const captions = () =>
  doc.links
    .filter((l) => l.label)
    .map((l) => {
      const path = drawnPath(l.id)
      return captionMarkup(l, path.getPointAtLength(path.getTotalLength() / 2))
    })
    .join('')

function overlay(k) {
  const parts = []
  if (pending && hover) parts.push(draftLink(doc, pending, hover))
  const only = single()
  if (only?.kind === 'link') parts.push(linkHandles(doc, only, k))
  if (tool === 'select') {
    for (const n of doc.nodes) {
      if (chosen.has(n.id)) parts.push(selectionBox(n, k))
    }
    if (only && only.kind !== 'link' && !editing) {
      parts.push(resizeHandles(only, k))
    }
  }
  if (tool === 'link') {
    for (const n of doc.nodes) {
      if (hover?.node === n.id || pending?.node === n.id) {
        parts.push(portDots(doc, n, k))
      }
    }
  }
  if (drag?.kind === 'marquee' && drag.box) parts.push(marquee(drag.box, k))
  return parts.join('')
}

function setTool(id) {
  closePopup()
  tool = id
  pending = null
  hover = null
  $('tools').innerHTML = TOOLS.map(
    (t) =>
      `<button data-tool="${t.id}" title="${t.key.toUpperCase()}" ` +
      `aria-pressed="${t.id === id}">${t.label}</button>`,
  ).join('')
  paint()
}

// ---- Selection and its fields --------------------------------------------

function select(ids) {
  chosen = new Set(ids)
  paint()
  showFields()
}

function fields() {
  if (chosen.size > 1) return groupPanel(chosen.size)
  const only = single()
  if (!only) return emptyPanel()
  return only.kind === 'link' ? linkPanel(only) : shapePanel(only)
}

/** Redraw the fields, except in a container where one is being edited. */
function showFields(except = null) {
  if (menu && !chosen.has(menu.id)) closePopup()
  const html = fields()
  if (except !== inspector) inspector.innerHTML = html
  if (menu && except !== popup) popup.innerHTML = html
  placePopup()
}

function onField(e) {
  const only = single()
  const { field, port } = e.target.dataset
  if (!only || (!field && !port)) return
  const before = structuredClone(doc)
  if (port) only[port].port = e.target.value
  else {
    const { type, checked, value } = e.target
    only[field] = fieldValue(only, field, type === 'checkbox' ? checked : value)
    if (type !== 'checkbox') e.target.value = only[field]
  }
  record(before)
  paint()
  showFields(e.currentTarget)
}

const COMMANDS = {
  duplicate,
  delete: remove,
  copy: () => copy(),
  cut: () => copy({ cut: true }),
}

function onFieldClick(e) {
  const { command, fill } = e.target.closest('button')?.dataset ?? {}
  if (command) COMMANDS[command]()
  else if (fill) {
    change(() => {
      single().fill = fill
    })
  }
}

for (const container of [inspector, popup]) {
  container.addEventListener('change', onField)
  container.addEventListener('click', onFieldClick)
}

function closePopup() {
  if (!menu) return
  // Leaving a field saves it, so let that happen before the field goes.
  if (popup.contains(document.activeElement)) document.activeElement.blur()
  menu = null
  popup.hidden = true
  popup.innerHTML = ''
}

/** Beside the item, or on its other side when there is no room. */
function placePopup() {
  if (!menu) return
  const view = board.getBoundingClientRect()
  const { x, y, k } = viewport.camera
  const n = shape(menu.id)
  const left = n ? view.left + n.x * k + x : menu.point.x
  const right = n ? left + n.w * k : menu.point.x
  const top = n ? view.top + n.y * k + y : menu.point.y
  const gap = 12
  const fits = right + gap + popup.offsetWidth < innerWidth
  const at = fits ? right + gap : left - gap - popup.offsetWidth
  const lastX = Math.max(gap, innerWidth - popup.offsetWidth - gap)
  const lastY = Math.max(gap, innerHeight - popup.offsetHeight - gap)
  popup.style.left = `${clamp(at, gap, lastX)}px`
  popup.style.top = `${clamp(top, gap, lastY)}px`
}

// ---- Labels on the canvas ------------------------------------------------

function editLabel(n) {
  if (editing?.id === n.id) return
  editing?.element.blur()
  const element = document.createElement('textarea')
  const rows = () => clamp(element.value.split('\n').length, 1, 5)
  Object.assign(element, {
    className: 'label-editor',
    value: n.label,
    maxLength: 1000,
    placeholder: 'Add a label',
  })
  element.rows = rows()
  element.setAttribute('aria-label', 'Shape label')
  editing = { id: n.id, element }
  $('desk').append(element)

  const finish = (keep) => {
    if (editing?.element !== element) return
    editing = null
    const label = element.value
    element.remove()
    if (keep && shape(n.id)) {
      change(() => {
        shape(n.id).label = label
      })
    } else paint()
  }
  element.addEventListener('blur', () => finish(true))
  element.addEventListener('input', () => {
    element.rows = rows()
  })
  element.addEventListener('keydown', (e) => {
    const enter = e.key === 'Enter' && !e.shiftKey
    if (!enter && e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    finish(enter)
    board.focus({ preventScroll: true })
  })
  paint()
  element.focus()
  element.select()
}

function placeEditor() {
  const n = editing && shape(editing.id)
  if (!n) return
  const { x, y, k } = viewport.camera
  const c = middle(n)
  Object.assign(editing.element.style, {
    width: `${Math.max(n.w * k, 130)}px`,
    left: `${c.x * k + x}px`,
    top: `${c.y * k + y}px`,
  })
}

function edit(target) {
  if (target.kind === 'link') {
    const field = inspector.querySelector('[data-field=label]')
    field.focus()
    field.select()
  } else editLabel(target)
}

// ---- Commands ------------------------------------------------------------

function remove() {
  if (!chosen.size) return
  change(() => {
    doc = without(doc, chosen)
    chosen = new Set()
  })
}

const count = (n) => `${n} ${n === 1 ? 'shape' : 'shapes'}`

function copy({ cut = false, transfer = null } = {}) {
  const part = pick(doc, chosen)
  if (!part.nodes.length) return false
  clipboard = part
  pastes = 0
  const value = JSON.stringify({ format: CLIPBOARD, data: part })
  transfer?.setData('text/plain', value)
  if (cut) remove()
  toast(`${cut ? 'Cut' : 'Copied'} ${count(part.nodes.length)}.`)
  return true
}

function add(part, offset) {
  if (!part.nodes.length) return
  change(() => {
    const result = insert(doc, part, offset)
    doc = result.doc
    chosen = new Set(result.added)
  })
}

function duplicate() {
  add(pick(doc, chosen), COPY_OFFSET)
}

/** Shapes on the clipboard. Text copied elsewhere since then wins. */
function pasted(transfer) {
  const value = transfer?.getData('text/plain') ?? ''
  if (!value) return clipboard
  try {
    const raw = JSON.parse(value)
    return raw.format === CLIPBOARD ? clean(raw.data) : null
  } catch {
    return null
  }
}

function contentBounds() {
  const boxes = [...$('drawn-links').children, ...$('drawn-shapes').children]
    .map((el) => el.getBBox())
    .map(({ x, y, width, height }) => ({ x, y, w: width, h: height }))
  const { x, y, w, h } = boundsOf(boxes)
  const pad = MARGIN
  return { x: x - pad, y: y - pad, w: w + 2 * pad, h: h + 2 * pad }
}

function fit() {
  if (isEmpty(doc)) return viewport.moveTo({ x: 0, y: 0, k: 1 })
  const inset = { left: 0, right: 0, top: 0, bottom: 60 }
  viewport.moveTo(viewport.fitting(contentBounds(), { maxZoom: 1.3, inset }))
}

function exportSvg() {
  if (isEmpty(doc)) return toast('Add something before exporting.')
  chosen = new Set()
  paint()
  const file = svgFile(doc, contentBounds(), captions())
  download('sketch.svg', file, 'image/svg+xml;charset=utf-8')
}

/** Replace the sketch. It can be undone, but ask before hiding work. */
function replace(next, question) {
  if (!isEmpty(doc) && !confirm(`${question} You can undo this.`)) return false
  change(() => {
    doc = next
    chosen = new Set()
  })
  setTool('select')
  fit()
  return true
}

// ---- Pointer -------------------------------------------------------------

function onDown(e) {
  if (e.button > 1) return
  const at = viewport.world(e)
  const { handle, resize } = e.target.dataset
  const hit = e.target.closest('[data-item]')?.dataset.item
  const only = single()
  if (isTyping({ target: document.activeElement })) {
    document.activeElement.blur()
  }
  e.preventDefault()
  board.focus({ preventScroll: true })
  const begin = (state) => {
    drag = { at, ...state }
    board.setPointerCapture(e.pointerId)
  }
  const before = structuredClone(doc)

  if (spaceHeld || tool === 'pan' || e.button === 1) {
    const { x, y } = viewport.local(e)
    begin({ kind: 'pan', x, y, camera: viewport.camera })
  } else if (tool === 'link') {
    const end = snap(doc, at, SNAP_PIXELS / viewport.camera.k)
    begin({ kind: 'link', second: Boolean(pending) })
    pending ??= end
    hover = end
  } else if (tool !== 'select') {
    const made = newShape(tool, at)
    setTool('select')
    change(() => {
      doc.nodes.push(made)
      chosen = new Set([made.id])
    })
    if (made.kind === 'text') editLabel(made)
  } else if (resize) {
    begin({
      kind: 'resize',
      edge: resize,
      target: only,
      from: { ...only },
      before,
    })
  } else if (handle) {
    begin({ kind: 'end', end: handle, target: only, before })
  } else if (hit && e.shiftKey && shape(hit)) {
    const ids = new Set([...chosen].filter(shape))
    if (!ids.delete(hit)) ids.add(hit)
    select(ids)
  } else if (hit) {
    if (!chosen.has(hit)) select([hit])
    const entries = doc.nodes
      .filter((n) => chosen.has(n.id))
      .map((n) => ({ n, x: n.x, y: n.y }))
    begin({ kind: 'move', hit, entries, before })
  } else {
    const kept = e.shiftKey ? [...chosen].filter(shape) : []
    if (!e.shiftKey && chosen.size) select([])
    begin({ kind: 'marquee', kept, box: null })
  }
  paint()
}

const DRAGGING = {
  pan(d, e) {
    const { x, y } = viewport.local(e)
    const { camera } = d
    viewport.moveTo({
      ...camera,
      x: camera.x + x - d.x,
      y: camera.y + y - d.y,
    })
  },
  move(d, e, { dx, dy, far }) {
    d.moved ||= far
    if (!d.moved) return
    for (const { n, x, y } of d.entries) {
      n.x = round(x + dx)
      n.y = round(y + dy)
    }
  },
  resize(d, e, { dx, dy }) {
    Object.assign(d.target, resized(d.from, d.edge, dx, dy))
  },
  marquee(d, e, { at, dx, dy, far }) {
    if (!d.box && !far) return
    d.box = {
      x: Math.min(d.at.x, at.x),
      y: Math.min(d.at.y, at.y),
      w: Math.abs(dx),
      h: Math.abs(dy),
    }
    const { x, y, w, h } = d.box
    const touched = doc.nodes.filter(
      (n) => n.x <= x + w && n.y <= y + h && n.x + n.w >= x && n.y + n.h >= y,
    )
    chosen = new Set([...d.kept, ...touched.map((n) => n.id)])
  },
  link(d, e, { at }) {
    hover = snap(doc, at, SNAP_PIXELS / viewport.camera.k)
  },
  end(d, e, { at }) {
    const end = snap(doc, at, SNAP_PIXELS / viewport.camera.k)
    const other = d.target[d.end === 'a' ? 'b' : 'a']
    if (canLink(end, other)) d.target[d.end] = end
  },
}

function onMove(e) {
  const at = viewport.world(e)
  if (!drag) {
    if (tool !== 'link') return
    hover = snap(doc, at, SNAP_PIXELS / viewport.camera.k)
    return paint()
  }
  const dx = at.x - drag.at.x
  const dy = at.y - drag.at.y
  const far = Math.hypot(dx, dy) * viewport.camera.k > 4
  drag.far ||= far
  DRAGGING[drag.kind](drag, e, { at, dx, dy, far })
  paint()
}

function onUp() {
  if (!drag) return
  const d = drag
  drag = null
  if (d.kind === 'link') {
    if ((d.second || d.far) && canLink(pending, hover)) {
      const made = newLink(pending, hover)
      setTool('select')
      change(() => {
        doc.links.push(made)
        chosen = new Set([made.id])
      })
      return
    }
  } else if (d.before) record(d.before)
  paint()
  if (d.kind !== 'pan' && d.kind !== 'link') showFields()

  const now = performance.now()
  const clicked = d.kind === 'move' && !d.moved
  if (!clicked) lastClick = null
  else if (lastClick?.id === d.hit && now - lastClick.time < DOUBLE_CLICK_MS) {
    lastClick = null
    select([d.hit])
    edit(item(d.hit))
  } else {
    lastClick = { id: d.hit, time: now }
  }
}

function onCancel() {
  if (drag?.before) doc = drag.before
  drag = null
  pending = null
  hover = null
  paint()
  showFields()
}

board.addEventListener('pointerdown', onDown)
board.addEventListener('pointermove', onMove)
board.addEventListener('pointerup', onUp)
board.addEventListener('pointercancel', onCancel)
board.addEventListener('contextmenu', (e) => {
  const only = single()
  const id = e.target.closest('[data-item]')?.dataset.item ?? only?.id
  const { handle, resize } = e.target.dataset
  if (!id || (!e.target.closest('[data-item]') && !handle && !resize)) return
  e.preventDefault()
  setTool('select')
  select([id])
  menu = { id, point: { x: e.clientX, y: e.clientY } }
  popup.hidden = false
  showFields()
})
addEventListener(
  'pointerdown',
  (e) => {
    if (menu && !popup.contains(e.target)) closePopup()
  },
  true,
)
addEventListener('resize', placePopup)

// ---- Keys and clipboard --------------------------------------------------

function onKey(e) {
  const key = e.key.toLowerCase()
  const onButton = Boolean(e.target.closest?.('button'))
  if (e.metaKey || e.ctrlKey) {
    if (key === 'z') e.shiftKey ? redo() : undo()
    else if (key === 'y') redo()
    else if (key === 'd') duplicate()
    else if (key === 'a') select(doc.nodes.map((n) => n.id))
    else return false
    return true
  }
  if (e.altKey) return false
  if (key === 'escape') {
    if (menu) closePopup()
    else if (isTyping(e)) e.target.blur()
    else {
      setTool('select')
      select([])
    }
  } else if (e.code === 'Space' && !onButton) {
    spaceHeld = true
    paint()
  } else if (key === 'delete' || key === 'backspace') remove()
  else if (key === 'enter' && single() && !onButton) edit(single())
  else if (TOOLS.some((t) => t.key === key)) {
    setTool(TOOLS.find((t) => t.key === key).id)
  } else return false
  return true
}

function releaseSpace() {
  if (!spaceHeld) return
  spaceHeld = false
  paint()
}
addEventListener('keyup', (e) => e.code === 'Space' && releaseSpace())
addEventListener('blur', releaseSpace)

const ownsClipboard = (e) => isActive() && !isTyping(e)
document.addEventListener('copy', (e) => {
  if (ownsClipboard(e) && copy({ transfer: e.clipboardData })) {
    e.preventDefault()
  }
})
document.addEventListener('cut', (e) => {
  if (ownsClipboard(e) && copy({ cut: true, transfer: e.clipboardData })) {
    e.preventDefault()
  }
})
document.addEventListener('paste', (e) => {
  const part = ownsClipboard(e) && pasted(e.clipboardData)
  if (!part) return
  e.preventDefault()
  pastes += 1
  add(part, pastes * COPY_OFFSET)
})

$('tools').addEventListener('click', (e) => {
  const id = e.target.closest('button')?.dataset.tool
  if (id) setTool(id)
})
$('example').onclick = () => {
  change(() => {
    doc = example()
  })
  fit()
}

export const sketch = {
  id: 'sketch',
  saveLabel: 'Save JSON',
  connect(host) {
    shell = host
    restoreDraft()
  },
  show() {
    setTool(tool)
    showFields()
  },
  title: () => 'Sketch',
  accepts,
  open: (raw, name) =>
    replace(clean(raw), `Open ${name} instead of the current sketch?`),
  actions: () => [
    {
      label: 'Undo',
      title: '⌘Z',
      run: undo,
      disabled: !past.length,
    },
    {
      label: 'Redo',
      title: '⇧⌘Z',
      run: redo,
      disabled: !future.length,
    },
    { label: 'New', run: () => replace(empty(), 'Start a blank sketch?') },
    { label: 'Export SVG', run: exportSvg },
  ],
  save() {
    download('sketch.json', toJsonFile(doc))
    toast('Downloaded the sketch.')
  },
  isDirty: () => !saved && !isEmpty(doc),
  onKey,
  fit,
  zoomBy: (factor) => viewport.zoomBy(factor),
  zoom: () => viewport.camera.k,
}
