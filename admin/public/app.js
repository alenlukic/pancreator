import { project, commands } from './catalog.js'
import { build } from './args.js'

const $ = (id) => document.getElementById(id)
const icon = (name) =>
  lucide.createElement(
    lucide.icons[name.replace(/(^|-)\w/g, (s) => s.slice(-1).toUpperCase())],
  )

const form = document.querySelector('form')
const nav = document.querySelector('nav')
const panel = document.querySelector('.console')

const drafts = new Map()
const terminals = new Map()

let current
let active

lucide.createIcons()
$('project').textContent = project
document.title = `${project} · Admin console`
$('address').textContent = location.host

function createTerminal() {
  const host = document.createElement('div')
  host.className = 'terminal-session'
  $('screen').append(host)

  const term = new Terminal({
    fontFamily: 'Menlo, Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.4,
    theme: { background: '#171922', foreground: '#e6e8f2', cursor: '#b9abff' },
    screenReaderMode: true,
    disableStdin: true,
  })
  const fit = new FitAddon.FitAddon()
  const view = { host, term, fit, label: 'Idle', state: '' }

  term.loadAddon(fit)
  term.open(host)
  // Let Shift+Tab move focus out during a run, and Tab through when idle.
  term.attachCustomKeyEventHandler(
    (event) =>
      event.key !== 'Tab' || (active?.view === view && !event.shiftKey),
  )
  term.onData((data) => send(view, { type: 'input', data }))
  term.onResize(({ cols, rows }) => send(view, { type: 'resize', cols, rows }))
  idle(view)
  return view
}

function send(view, message) {
  if (active?.view === view && active.socket.readyState === WebSocket.OPEN) {
    active.socket.send(JSON.stringify(message))
  }
}

function idle(view) {
  view.term.writeln(
    '\x1bc\x1b[38;5;147m❯\x1b[0m \x1b[38;5;146mRun a command to see output here.\x1b[0m',
  )
  status(view, 'Idle', '')
}

function syncTerminal() {
  const view = terminals.get(current?.id)

  if (!view) {
    return
  }

  const running = active?.view === view
  $('status').textContent = view.label
  $('status').className = view.state
  $('stop').hidden = !running || view.label === 'Connecting…'
  $('stop').disabled = view.label === 'Stopping…'
  $('run').disabled = !!active
  $('run').title = active && !running ? `${active.name} is running` : ''
}

new ResizeObserver(() => terminals.get(current?.id)?.fit.fit()).observe(
  $('screen'),
)
$('clear').onclick = () => {
  const view = terminals.get(current.id)

  if (active?.view === view) {
    view.term.clear()
  } else {
    idle(view)
  }
}
$('expand').onclick = () => {
  const full = panel.classList.toggle('full')
  $('expand').replaceChildren(icon(full ? 'minimize-2' : 'maximize-2'))
  $('expand').title = full ? 'Restore terminal' : 'Expand terminal'
  $('expand').setAttribute('aria-label', $('expand').title)
  document.querySelector('.panel').inert = nav.inert = full
}

function menu(open) {
  nav.classList.toggle('open', open)
  $('toggle').setAttribute('aria-expanded', String(open))
}

$('toggle').onclick = () => menu(!nav.classList.contains('open'))
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && panel.classList.contains('full')) {
    $('expand').click()
  }

  if (
    event.key === '/' &&
    !event.target.matches('input,textarea,select') &&
    !nav.inert
  ) {
    event.preventDefault()
    menu(true)
    $('search').focus()
  }
})

for (const category of new Set(commands.map((c) => c.category))) {
  const group = document.createElement('section')
  const heading = document.createElement('h2')
  heading.textContent = category
  group.append(heading)

  for (const command of commands.filter((c) => c.category === category)) {
    const button = document.createElement('button')
    button.dataset.id = command.id
    button.dataset.search = [category, command.name, ...command.argv]
      .join(' ')
      .toLowerCase()
    button.append(icon(command.icon), command.name)
    button.onclick = () => {
      menu(false)
      select(command)
      $('title').focus({ preventScroll: true })
      document.querySelector('main').scrollTop = 0

      if (matchMedia('(max-width: 760px)').matches) {
        window.scrollTo(0, 0)
      }
    }
    group.append(button)
  }

  $('list').append(group)
}

$('search').oninput = () => {
  const query = $('search').value.trim().toLowerCase()

  for (const group of $('list').children) {
    for (const button of group.querySelectorAll('button')) {
      button.hidden = !button.dataset.search.includes(query)
    }

    group.hidden = !group.querySelector('button:not([hidden])')
  }

  $('empty').hidden = !!$('list').querySelector('button:not([hidden])')
}

const values = () => Object.fromEntries(new FormData(form))

function update() {
  drafts.set(current.id, values())

  for (const field of current.fields ?? []) {
    const input = form.elements.namedItem(field.key)
    const hint = field.options?.[input.selectedIndex]?.hint ?? field.hint
    $(`${field.key}-hint`).textContent = hint ?? ''
  }

  try {
    $('preview').textContent = build(current, values()).line
    $('preview').className = ''
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    $('preview').textContent = message
    $('preview').className = 'invalid'
  }
}

function select(command) {
  const previous = terminals.get(current?.id)
  current = command

  if (!terminals.has(command.id)) {
    terminals.set(command.id, createTerminal())
  }

  const view = terminals.get(command.id)

  if (previous && previous !== view) {
    previous.host.hidden = true
  }

  view.host.hidden = false
  view.fit.fit()
  syncTerminal()

  for (const button of $('list').querySelectorAll('button')) {
    button.setAttribute(
      'aria-current',
      String(button.dataset.id === command.id),
    )
  }

  $('title').textContent = command.name
  $('description').textContent = command.description
  $('badge').replaceChildren(icon(command.icon))
  $('fields').replaceChildren()
  $('reset').hidden = !command.fields?.length

  if (!command.fields?.length) {
    $('fields').textContent = 'No parameters required.'
  }

  const example = {}

  for (const field of command.fields ?? []) {
    const label = document.createElement('label')
    label.textContent = `${field.label}${field.required ? ' *' : ''}`

    const input = document.createElement(field.options ? 'select' : 'input')
    input.name = field.key
    input.required = !!field.required
    input.placeholder = field.placeholder ?? ''
    input.maxLength = 2048

    if (field.type === 'ids') {
      label.className = 'wide'
    }

    if (field.env) {
      input.type = 'number'
      input.min = '1'
      input.max = '999'
      input.step = '1'
    }

    for (const option of field.options ?? []) {
      input.add(new Option(option.label, option.label))
    }

    if (drafts.get(command.id)) {
      input.value = drafts.get(command.id)[field.key]
    }

    const hint = document.createElement('small')
    hint.id = `${field.key}-hint`
    input.setAttribute('aria-describedby', hint.id)
    label.append(input, hint)
    $('fields').append(label)

    if (field.example) {
      example[field.key] = field.example
    }
  }

  $('example').textContent = build(command, example).line
  update()
}

form.oninput = update
$('reset').onclick = () => {
  drafts.delete(current.id)
  select(current)
}
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('example').textContent)
    $('copy').replaceChildren(icon('check'))
    setTimeout(() => $('copy').replaceChildren(icon('copy')), 1500)
  } catch {
    // Clipboard API can be missing or denied; fall back to a prompt.
    window.prompt('Copy the example', $('example').textContent)
  }
}
select(commands[0])

function status(view, label, state) {
  view.label = label
  view.state = state
  syncTerminal()
}

form.onsubmit = (event) => {
  event.preventDefault()

  if (active) {
    return
  }

  update()
  const params = values()
  let spec

  try {
    spec = build(current, params)
  } catch {
    document.querySelector('details').open = true
    $('preview').focus()
    return
  }

  if (spec.confirmation && !confirm(`${spec.confirmation}\n\n${spec.line}`)) {
    return
  }

  const { id, name } = current
  const view = terminals.get(id)
  const { term, fit } = view
  const socket = new WebSocket(`ws://${location.host}/run`)

  active = { socket, view, name }
  status(view, 'Connecting…', 'running')
  fit.fit()
  panel.scrollIntoView({ block: 'nearest' })

  let finished = false
  let started = false

  socket.onopen = () => {
    send(view, {
      type: 'run',
      id,
      values: params,
      confirmed: !!spec.confirmation,
      cols: term.cols,
      rows: term.rows,
    })
  }
  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data)

    if (msg.type === 'started' || msg.type === 'data') {
      if (!started) {
        started = true
        status(view, 'Running', 'running')
        term.writeln(`\x1bc\x1b[38;5;147m❯\x1b[0m ${spec.line}`)
        term.options.disableStdin = false

        if (current.id === id) {
          term.focus()
        }
      }

      if (msg.type === 'data') {
        term.write(msg.data)
      }

      return
    }

    finished = true

    if (msg.type === 'error') {
      status(view, 'Failed', 'error')

      if (started) {
        term.writeln(`\r\n${msg.message}`)
      } else {
        $('preview').textContent = msg.message
        $('preview').className = 'invalid'
        document.querySelector('details').open = true
      }
    } else if (msg.stopping) {
      status(view, 'Stopped', '')
    } else if (msg.signal) {
      status(view, `Signal ${msg.signal}`, 'error')
    } else {
      status(
        view,
        msg.exitCode ? `Failed · exit ${msg.exitCode}` : 'Completed · exit 0',
        msg.exitCode ? 'error' : 'success',
      )
    }
  }
  socket.onclose = () => {
    active = null
    term.options.disableStdin = true

    if (!finished) {
      status(view, 'Disconnected', 'error')
      term.writeln(
        '\r\nConnection lost. Check the local server before retrying.',
      )
    }

    syncTerminal()
  }
}

$('stop').onclick = () => {
  const view = terminals.get(current.id)
  status(view, 'Stopping…', 'running')
  send(view, { type: 'stop' })
}
