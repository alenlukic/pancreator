// The camera both modes look through: pan, zoom, fit and wheel input.

import { clamp } from './dom.js'

const LINE_PIXELS = 18

/** Smallest box around a list of `{x, y, w, h}` boxes. */
export function boundsOf(boxes) {
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  return {
    x,
    y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  }
}

export class Viewport {
  /**
   * @param element  the clipping element
   * @param options  {min, max, onChange, ignore} — `ignore` is a selector for
   *                 overlays that keep their own scrolling
   */
  constructor(element, { min, max, onChange, ignore }) {
    Object.assign(this, { element, min, max, onChange })
    this.camera = { x: 0, y: 0, k: 1 }
    element.addEventListener('wheel', (e) => this.wheel(e, ignore), {
      passive: false,
    })
  }

  moveTo(camera) {
    this.camera = camera
    this.onChange(camera)
  }

  /** Position of a pointer event inside the element. */
  local(e) {
    const rect = this.element.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  /** Position of a pointer event on the drawing. */
  world(e) {
    const { x, y, k } = this.camera
    const at = this.local(e)
    return { x: (at.x - x) / k, y: (at.y - y) / k }
  }

  /** Zoom around a point of the element, by default its center. */
  zoomBy(factor, at) {
    const { x, y, k } = this.camera
    const next = clamp(k * factor, this.min, this.max)
    const px = at?.x ?? this.element.clientWidth / 2
    const py = at?.y ?? this.element.clientHeight / 2
    this.moveTo({
      k: next,
      x: px - ((px - x) / k) * next,
      y: py - ((py - y) / k) * next,
    })
  }

  /** The camera that centers a box inside the element, less the insets. */
  fitting(box, { maxZoom, inset }) {
    const { clientWidth, clientHeight } = this.element
    const w = clientWidth - inset.left - inset.right
    const h = clientHeight - inset.top - inset.bottom
    const k = clamp(Math.min(maxZoom, w / box.w, h / box.h), this.min, this.max)
    return {
      k,
      x: inset.left + (w - box.w * k) / 2 - box.x * k,
      y: inset.top + (h - box.h * k) / 2 - box.y * k,
    }
  }

  /** Scroll pans. Pinch, or scroll with Ctrl or ⌘, zooms at the pointer. */
  wheel(e, ignore) {
    if (ignore && e.target.closest(ignore)) return
    e.preventDefault()
    if (e.ctrlKey || e.metaKey) {
      const speed = e.deltaMode ? 0.05 : 0.008
      this.zoomBy(Math.exp(-e.deltaY * speed), this.local(e))
      return
    }
    const unit = e.deltaMode ? LINE_PIXELS : 1
    const { x, y, k } = this.camera
    this.moveTo({
      k,
      x: x - (e.shiftKey ? e.deltaY : e.deltaX) * unit,
      y: y - (e.shiftKey ? 0 : e.deltaY) * unit,
    })
  }
}
