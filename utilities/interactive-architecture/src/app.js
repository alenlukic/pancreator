// The shell around both modes: mode switch, files, zoom and shared keys.
//
// A mode is an object with: id, saveLabel, connect(shell), show(), title(),
// accepts(json), open(json, name), actions(), save(), isDirty(), onKey(event),
// fit(), zoomBy(factor) and zoom().

import { architecture } from './architecture/mode.js'
import { $, esc, isTyping, toast } from './shared/dom.js'
import { sketch } from './sketch/mode.js'

const MODES = [architecture, sketch]
const ZOOM_STEP = 1.25
const MAX_FILE_BYTES = 20 * 1024 * 1024

let active = null

const shell = {
  showZoom(k) {
    $('zoom').textContent = `${Math.round(k * 100)}%`
  },
  /** Redraw the bar after a mode's title, actions or saved state changed. */
  refresh() {
    if (!active) return
    document.title = active.title()
    $('save').textContent = active.saveLabel
    $('save').classList.toggle('primary', active.isDirty())
    $('actions').innerHTML = active
      .actions()
      .map(
        ({ label, title, disabled }, i) =>
          `<button data-action="${i}" title="${esc(title ?? '')}" ` +
          `${disabled ? 'disabled' : ''}>${esc(label)}</button>`,
      )
      .join('')
  },
}

function use(mode) {
  if (mode === active) return
  active = mode
  for (const el of document.querySelectorAll('[data-in]')) {
    el.hidden = el.dataset.in !== mode.id
  }
  for (const el of document.querySelectorAll('[data-mode]')) {
    el.setAttribute('aria-pressed', String(el.dataset.mode === mode.id))
  }
  const url = new URL(location.href)
  url.searchParams.set('mode', mode.id)
  history.replaceState(null, '', url)
  mode.show()
  shell.showZoom(mode.zoom())
  shell.refresh()
}

/** Open a JSON file in whichever mode understands it. */
async function openFile(file) {
  if (!file) return
  try {
    if (file.size > MAX_FILE_BYTES) throw new Error('The file is too large.')
    const raw = JSON.parse(await file.text())
    const mode = MODES.find((m) => m.accepts(raw))
    if (!mode) throw new Error('It is not an architecture or a sketch.')
    const before = active
    use(mode)
    try {
      if (!mode.open(raw, file.name)) use(before)
    } catch (err) {
      use(before)
      throw err
    }
  } catch (err) {
    toast(`Could not open ${file.name}. ${err.message}`)
  }
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('button')
  if (button?.dataset.mode) {
    use(MODES.find((m) => m.id === button.dataset.mode))
  } else if (button?.dataset.action) {
    active.actions()[button.dataset.action].run()
  }
})

$('fit').onclick = () => active.fit()
$('in').onclick = () => active.zoomBy(ZOOM_STEP)
$('out').onclick = () => active.zoomBy(1 / ZOOM_STEP)
$('save').onclick = () => active.save()
$('open').onclick = () => $('file').click()
$('file').onchange = (e) => {
  openFile(e.target.files[0])
  e.target.value = ''
}

addEventListener('dragover', (e) => e.preventDefault())
addEventListener('drop', (e) => {
  e.preventDefault()
  openFile(e.dataTransfer.files[0])
})
addEventListener('beforeunload', (e) => {
  if (MODES.some((m) => m.isDirty())) e.preventDefault()
})

const SHARED_KEYS = {
  0: () => active.fit(),
  '+': () => active.zoomBy(ZOOM_STEP),
  '=': () => active.zoomBy(ZOOM_STEP),
  '-': () => active.zoomBy(1 / ZOOM_STEP),
}

addEventListener('keydown', (e) => {
  const command = e.metaKey || e.ctrlKey
  if (command && e.key.toLowerCase() === 's') {
    e.preventDefault()
    e.target.blur?.() // finish an edit in progress first
    active.save()
  } else if (command && e.key.toLowerCase() === 'o') {
    e.preventDefault()
    $('file').click()
  } else if (isTyping(e) && e.key !== 'Escape') {
    // Leave typing alone.
  } else if (active.onKey(e)) {
    e.preventDefault()
  } else if (!command && !e.altKey && SHARED_KEYS[e.key]) {
    e.preventDefault()
    SHARED_KEYS[e.key]()
  }
})

for (const mode of MODES) mode.connect(shell)
const asked = new URLSearchParams(location.search).get('mode')
use(MODES.find((m) => m.id === asked) ?? architecture)
