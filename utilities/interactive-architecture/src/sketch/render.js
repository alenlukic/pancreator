// Draws a sketch as SVG markup, for the canvas and for export.

import { esc } from '../shared/dom.js'
import { arrowhead, outline } from '../shared/shapes.js'
import { anchor, canLink, linkShape, middle, PORTS } from './model.js'

export const PAPER = '#f6f8f4'
const MARK = '#207b52'
const FONT = 'system-ui, sans-serif'
const LINE_HEIGHT = 18
const DASH = '6 5'

const tipId = (color) => `sketch-tip-${color.slice(1)}`

/** One arrowhead for each line color in use. */
export const arrowheads = (links, extra = []) =>
  [...new Set([...links.map((l) => l.color), ...extra])]
    .map((color) => arrowhead(tipId(color), `fill="${color}"`))
    .join('')

export function shapeMarkup(n) {
  const c = middle(n)
  const isText = n.kind === 'text'
  const paint = isText
    ? 'fill="transparent"'
    : `fill="${n.fill}" stroke="${n.stroke}" stroke-width="1.75"`
  const x = isText ? n.x + 5 : c.x
  const lines = n.label.split('\n')
  const spans = lines
    .map(
      (l, i) => `<tspan x="${x}" dy="${i ? LINE_HEIGHT : 0}">${esc(l)}</tspan>`,
    )
    .join('')
  return (
    `<g data-item="${esc(n.id)}" role="img" ` +
    `aria-label="${esc(n.label || n.kind)}">` +
    `<path d="${outline(n.kind, n)[0]}" ${paint}/>` +
    `<text x="${x}" y="${c.y - ((lines.length - 1) * LINE_HEIGHT) / 2}" ` +
    `text-anchor="${isText ? 'start' : 'middle'}" ` +
    `dominant-baseline="central" font-family="${FONT}" font-size="15" ` +
    `font-weight="${isText ? 500 : 600}" fill="${n.text}" ` +
    `pointer-events="none">${spans}</text></g>`
  )
}

export function linkMarkup(doc, l) {
  const { d } = linkShape(doc, l)
  const tip = `url(#${tipId(l.color)})`
  const at = (end) => l.heads === 'both' || l.heads === end
  return (
    `<g data-item="${esc(l.id)}" role="img" ` +
    `aria-label="${esc(l.label || 'Connector')}">` +
    `<path class="hit" d="${d}" fill="none"/>` +
    `<path class="line-path" d="${d}" fill="none" stroke="${l.color}" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ` +
    `${l.dash ? `stroke-dasharray="${DASH}"` : ''} ` +
    `${at('end') ? `marker-end="${tip}"` : ''} ` +
    `${at('start') ? `marker-start="${tip}"` : ''}/></g>`
  )
}

/** Caption beside the middle of a drawn link. */
export const captionMarkup = (l, at) =>
  `<text class="caption" x="${at.x}" y="${at.y - 10}" text-anchor="middle" ` +
  `font-family="${FONT}" font-size="13" fill="${l.labelColor}" ` +
  `stroke="${PAPER}" stroke-width="4" paint-order="stroke">` +
  `${esc(l.label)}</text>`

const dot = (p, k, attributes = '') =>
  `<circle cx="${p.x}" cy="${p.y}" r="${6 / k}" fill="white" ` +
  `stroke="${MARK}" stroke-width="${2 / k}" ${attributes}/>`

/** Handles that move either end of the selected link. */
export function linkHandles(doc, l, k) {
  const { a, b } = linkShape(doc, l)
  return dot(a, k, 'data-handle="a"') + dot(b, k, 'data-handle="b"')
}

export const selectionBox = (n, k) =>
  `<rect x="${n.x - 4 / k}" y="${n.y - 4 / k}" width="${n.w + 8 / k}" ` +
  `height="${n.h + 8 / k}" rx="3" fill="none" stroke="${MARK}" ` +
  `stroke-width="${1.4 / k}" stroke-dasharray="4 3" pointer-events="none"/>`

/** Edges and corners that resize the selected shape. */
export function resizeHandles({ x, y, w, h }, k) {
  const right = x + w
  const bottom = y + h
  const cx = x + w / 2
  const cy = y + h / 2
  const edges = [
    ['n', x, y, right, y],
    ['e', right, y, right, bottom],
    ['s', x, bottom, right, bottom],
    ['w', x, y, x, bottom],
  ].map(
    ([edge, x1, y1, x2, y2]) =>
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="transparent" ` +
      `stroke-width="${10 / k}" pointer-events="stroke" data-resize="${edge}"/>`,
  )
  const corners = [
    ['nw', x, y],
    ['n', cx, y],
    ['ne', right, y],
    ['e', right, cy],
    ['se', right, bottom],
    ['s', cx, bottom],
    ['sw', x, bottom],
    ['w', x, cy],
  ].map(
    ([edge, hx, hy]) =>
      `<rect x="${hx - 4 / k}" y="${hy - 4 / k}" width="${8 / k}" ` +
      `height="${8 / k}" rx="${1 / k}" fill="white" stroke="${MARK}" ` +
      `stroke-width="${1.3 / k}" data-resize="${edge}"/>`,
  )
  return edges.join('') + corners.join('')
}

/** The ports of a shape, shown while a link is being drawn. */
export const portDots = (doc, n, k) =>
  PORTS.slice(1)
    .map((port) => anchor(doc, { node: n.id, port }, middle(n)))
    .map((p) => dot(p, k, 'pointer-events="none"'))
    .join('')

/** The link that would be created by letting go here. */
export function draftLink(doc, a, b) {
  if (!canLink(a, b)) return ''
  const { d } = linkShape(doc, { a, b, route: 'straight' })
  return (
    `<path d="${d}" fill="none" stroke="${MARK}" stroke-width="1.8" ` +
    `stroke-dasharray="${DASH}" marker-end="url(#${tipId(MARK)})" ` +
    `pointer-events="none"/>`
  )
}

export const DRAFT_COLOR = MARK

export const marquee = ({ x, y, w, h }, k) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${MARK}" ` +
  `fill-opacity=".13" stroke="${MARK}" stroke-width="${1.2 / k}" ` +
  `pointer-events="none"/>`

/** A standalone SVG file of the whole sketch. */
export function svgFile(doc, box, captions) {
  const { x, y, w, h } = box
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" ` +
    `width="${Math.ceil(w)}" height="${Math.ceil(h)}">` +
    `<defs>${arrowheads(doc.links)}</defs>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${PAPER}"/>` +
    doc.links.map((l) => linkMarkup(doc, l)).join('') +
    captions +
    doc.nodes.map(shapeMarkup).join('') +
    `</svg>\n`
  )
}
