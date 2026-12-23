// The fields that edit the selection, as HTML. The side pane and the
// right-click popup show the same markup.

import { esc } from '../shared/dom.js'
import { FILLS, HEADS, PORTS, ROUTES, SHAPES } from './model.js'

const title = (s) => s[0].toUpperCase() + s.slice(1)

const field = (label, control) =>
  `<label class="field"><span>${label}</span>${control}</label>`

const area = (item, label) =>
  field(
    label,
    `<textarea data-field="label" rows="2" maxlength="1000">` +
      `${esc(item.label)}</textarea>`,
  )

const size = (item, key, label) =>
  field(
    label,
    `<input type="number" data-field="${key}" value="${item[key]}" />`,
  )

const color = (item, key, label) =>
  field(
    label,
    `<input type="color" data-field="${key}" value="${item[key]}" />`,
  )

const choice = (attributes, options, value, label) =>
  field(
    label,
    `<select ${attributes}>${options
      .map(
        (o) =>
          `<option value="${o}" ${o === value ? 'selected' : ''}>` +
          `${title(o)}</option>`,
      )
      .join('')}</select>`,
  )

const port = (link, end, label) =>
  link[end].node
    ? choice(`data-port="${end}"`, PORTS, link[end].port, label)
    : ''

const button = (name, label) =>
  `<button data-command="${name}">${label}</button>`

const swatches = (item) =>
  `<div class="swatches" role="group" aria-label="Fill">${FILLS.map(
    (c) =>
      `<button data-fill="${c}" aria-label="Fill ${c}" ` +
      `aria-pressed="${item.fill === c}" style="background:${c}"></button>`,
  ).join('')}</div>`

const actions = (...list) => `<div class="actions">${list.join('')}</div>`

const SHORTCUTS = [
  ['Draw', 'R O D T'],
  ['Connect', 'A'],
  ['Select', 'V'],
  ['Move around', 'Space + drag'],
  ['Edit a label', 'Enter'],
  ['Duplicate', '⌘D'],
  ['Undo', '⌘Z'],
  ['Fit to view', '0'],
]

export function shapePanel(n) {
  const looks =
    n.kind === 'text'
      ? ''
      : `<section><h3>Fill</h3>${swatches(n)}
         <div class="pair">${color(n, 'fill', 'Fill')}${color(n, 'stroke', 'Outline')}</div></section>`
  return `
    <header><h2>${SHAPES[n.kind].name}</h2></header>
    ${area(n, 'Text')}
    ${looks}
    <section><h3>Size and text</h3>
      <div class="pair">${size(n, 'w', 'Width')}${size(n, 'h', 'Height')}</div>
      ${color(n, 'text', 'Text color')}
    </section>
    ${actions(button('duplicate', 'Duplicate'), button('delete', 'Delete'))}`
}

export function linkPanel(l) {
  return `
    <header><h2>Connector</h2></header>
    ${area(l, 'Label')}
    <section><h3>Line</h3>
      <div class="pair">
        ${choice('data-field="route"', ROUTES, l.route, 'Routing')}
        ${choice('data-field="heads"', HEADS, l.heads, 'Arrowheads')}
      </div>
      <label class="check"><input type="checkbox" data-field="dash" ${l.dash ? 'checked' : ''} /> Dashed line</label>
      <div class="pair">${port(l, 'a', 'Start side')}${port(l, 'b', 'End side')}</div>
    </section>
    <section><h3>Color</h3>
      <div class="pair">${color(l, 'color', 'Line')}${color(l, 'labelColor', 'Label')}</div>
    </section>
    ${actions(button('delete', 'Delete'))}`
}

export const groupPanel = (count) => `
  <header><h2>${count} shapes selected</h2></header>
  ${actions(
    button('duplicate', 'Duplicate'),
    button('copy', 'Copy'),
    button('cut', 'Cut'),
    button('delete', 'Delete'),
  )}`

export const emptyPanel = () => `
  <header>
    <h2>Sketch</h2>
    <p class="lead">Select a shape or a connector to edit it.</p>
  </header>
  <section><h3>Shortcuts</h3>
    <dl class="keys">${SHORTCUTS.map(
      ([what, key]) => `<div><dt>${what}</dt><dd><kbd>${key}</kbd></dd></div>`,
    ).join('')}</dl>
  </section>`
