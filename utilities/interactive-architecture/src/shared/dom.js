// Small browser helpers used by both modes.

export const $ = (id) => document.getElementById(id)

export const clamp = (n, low, high) => Math.max(low, Math.min(high, n))

const ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c])

/** True while the user types, so single-key shortcuts stay out of the way. */
export const isTyping = (e) =>
  Boolean(e.target.closest?.('input, select, textarea, [contenteditable=true]'))

export function download(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const toJsonFile = (value) => `${JSON.stringify(value, null, 2)}\n`

let toastTimer

export function toast(text) {
  const el = $('toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    el.hidden = true
  }, 4500)
}
