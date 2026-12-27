// A stage owns its controls and transient outcome. Only saved results unlock later stages.
export function element(parent, tag, text = '') {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}

export function button(parent, label, click) {
  const node = element(parent, 'button', label)
  node.type = 'button'
  node.onclick = click
  return node
}

export function field(parent, label, options) {
  const node = element(
    element(parent, 'label', label),
    options ? 'select' : 'input',
  )
  for (const value of options ?? []) node.add(new Option(value, value))
  return node
}

export function outcome(node, kind, message) {
  node.dataset.outcome = kind
  node.textContent = kind + ' · ' + message
}

export function stage(list, { title, input, output, action, danger }, execute) {
  const item = element(list, 'li')
  element(item, 'h3', title)
  const contract = element(item, 'dl')
  element(contract, 'dt', 'Input')
  element(contract, 'dd', input)
  element(contract, 'dt', 'Output')
  element(contract, 'dd', output)
  const controls = element(item, 'div')
  controls.className = 'workflow-controls'
  const result = element(item, 'div')
  result.className = 'workflow-result'
  const status = element(item, 'p')
  status.setAttribute('role', 'status')
  const actions = element(item, 'div')
  actions.className = 'workflow-actions'
  const preview = button(actions, 'Dry run', () => execute(true))
  preview.setAttribute('aria-label', 'Dry run · ' + title)
  const live = button(actions, action, () => execute(false))
  live.className = danger ? 'danger' : 'primary'
  return {
    controls,
    result,
    status,
    ready(reason, liveReason = reason) {
      preview.disabled = !!reason
      live.disabled = !!liveReason
      const hint = actions.querySelector('small') ?? element(actions, 'small')
      hint.textContent = liveReason || reason || ''
      hint.hidden = !hint.textContent
    },
  }
}
