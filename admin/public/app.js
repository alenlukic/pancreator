import { createDebloat } from './debloat.js'
import { project, navigationFor, installationUpdate } from './catalog.js'
import { build, flow } from './args.js'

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
let installations = []
let selectedId = 'local'
let selectedStatus
let statusRequest = 0
let checkedFolder
let folderRequest = 0

const debloating = () => current?.id === 'debloat'
const wizard = createDebloat(
  $('debloat'),
  api,
  (params, dryRun, review, summary) =>
    runCommand(params, buildOptions(dryRun), review, summary),
)
const terminalKey = () => JSON.stringify([current?.id, selectedId])
const selectedInstallation = () =>
  installations.find(({ id }) => id === selectedId)
const managing = () => current === installationUpdate
const buildOptions = (dryRun = $('dry-run').checked) => ({
  dryRun,
  target: selectedInstallation()?.target,
})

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
  const view = terminals.get(terminalKey())

  if (!view) {
    return
  }

  const running = active?.view === view
  $('status').textContent = view.label
  $('status').className = view.state
  $('stop').hidden = !running || view.label === 'Connecting…'
  $('stop').disabled = view.label === 'Stopping…'
  wizard.lock(!!active)
  $('run').disabled =
    !!active ||
    form.hidden ||
    $('preview').className === 'invalid' ||
    (managing() &&
      !($('dry-run').checked || selectedStatus?.update.status === 'eligible'))
  $('run').title = active && !running ? `${active.name} is running` : ''
}

new ResizeObserver(() => terminals.get(terminalKey())?.fit.fit()).observe(
  $('screen'),
)
$('clear').onclick = () => {
  const view = terminals.get(terminalKey())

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

function renderNavigation() {
  const navigation = navigationFor(selectedInstallation())
  $('list').replaceChildren()
  for (const category of new Set(navigation.map((c) => c.category))) {
    const group = document.createElement('section')
    const heading = document.createElement('h2')
    heading.textContent = category
    group.append(heading)

    for (const command of navigation.filter((c) => c.category === category)) {
      const button = document.createElement('button')
      button.dataset.id = command.id
      const actions = command.fields?.find(({ key }) => key === 'action')
      button.dataset.search = [
        category,
        command.name,
        ...command.argv,
        ...(actions?.options.map(({ label }) => label) ?? []),
      ]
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

  $('search').oninput()
  const next =
    navigation.find(({ id }) => id === current?.id) ??
    navigation.find(({ id }) => id === 'runs')
  select(next)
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
  const raw = Object.fromEntries(
    Array.from(form.elements)
      .filter((input) => input.name)
      .map((input) => [input.name, input.value]),
  )
  const activeFlow = flow(current, raw)
  const visible = new Set(activeFlow.fields.map(({ key }) => key))

  for (const field of current.fields ?? []) {
    const input = $('fields').querySelector(`[name="${field.key}"]`)
    input.disabled = !visible.has(field.key)
    input.parentElement.hidden = input.disabled
    const hint = field.options?.[input.selectedIndex]?.hint ?? field.hint
    $(`${field.key}-hint`).textContent = hint ?? ''
  }

  const params = values()
  drafts.set(terminalKey(), raw)
  $('dry-run-control').hidden =
    !activeFlow.preview || !!activeFlow.preview.readOnly
  if ($('dry-run-control').hidden) {
    $('dry-run').checked = false
  }
  const options = buildOptions()
  $('run').lastChild.textContent =
    managing() && !options.dryRun
      ? 'Apply update'
      : options.dryRun || activeFlow.preview?.readOnly
        ? 'Run preview'
        : 'Run command'
  const { steps } = flow(current, params, options.dryRun)
  $('execution-steps').replaceChildren(
    ...steps.map((step) => {
      const item = document.createElement('li')
      item.textContent = step
      return item
    }),
  )

  try {
    $('preview').textContent = build(current, params, options).line
    $('preview').className = ''
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    $('preview').textContent = message
    $('preview').className = 'invalid'
  }
  const example = { ...params }
  for (const field of activeFlow.fields) {
    if (!example[field.key] && field.example) {
      example[field.key] = field.example
    }
  }
  try {
    $('example').textContent = build(current, example, options).line
  } catch {
    $('example').textContent = ''
  }
  $('example').closest('.example').hidden =
    !$('example').textContent ||
    $('example').textContent === $('preview').textContent
  updateAvailability()
}

function select(command) {
  const wasManaging = managing()
  current = command

  showTerminal()

  for (const button of $('list').querySelectorAll('button')) {
    button.setAttribute(
      'aria-current',
      String(button.dataset.id === command.id),
    )
  }

  $('title').textContent = command.name
  $('description').textContent = command.description
  $('badge').replaceChildren(icon(command.icon))
  $('debloat').hidden = !debloating() || !!selectedInstallation().unavailable
  $('fields').replaceChildren()
  $('reset').hidden = !command.fields?.length

  $('fields').closest('.params').hidden = !command.fields?.length
  $('dry-run').checked = false

  if (debloating()) {
    updateAvailability()
    wizard.open()
    return
  }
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

    const saved =
      drafts.get(terminalKey())?.[field.key] ??
      (field.key === 'action' && command.defaultAction)
    if (saved) {
      input.value = saved
    }

    const hint = document.createElement('small')
    hint.id = `${field.key}-hint`
    input.setAttribute('aria-describedby', hint.id)
    label.append(input, hint)
    $('fields').append(label)
  }

  update()
  if (managing() && !wasManaging) {
    refreshStatus()
  }
}

function showTerminal() {
  const key = terminalKey()
  if (!terminals.has(key)) {
    terminals.set(key, createTerminal())
  }
  for (const [id, view] of terminals) {
    view.host.hidden = key !== id
  }
  terminals.get(key).fit.fit()
  syncTerminal()
}

form.oninput = update
$('reset').onclick = () => {
  drafts.delete(terminalKey())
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
function status(view, label, state) {
  view.label = label
  view.state = state
  syncTerminal()
}

form.onsubmit = (event) => {
  event.preventDefault()

  if (debloating() || active || !current || form.hidden) return
  update()
  runCommand(values(), buildOptions())
}

function runCommand(params, options, review, summary = '') {
  if (active || (form.hidden && !debloating()))
    throw new Error('Command unavailable.')
  const installation = selectedId
  const updatePlan = selectedStatus?.update
  let spec

  try {
    spec = build(current, params, options)
  } catch (error) {
    if (debloating()) throw error
    document.querySelector('footer details').open = true
    $('preview').focus()
    return
  }

  const updateSummary =
    managing() && !options.dryRun
      ? `\n${updatePlan?.installed_version} → ${updatePlan?.available_version}`
      : ''
  if (
    spec.confirmation &&
    !confirm(
      `${spec.confirmation}${summary}${updateSummary}\n\n${selectedInstallation().target}\n${spec.line}`,
    )
  ) {
    return
  }

  const { id, name } = current
  return new Promise((resolve) => {
    let outcome = { error: 'Disconnected. Reload the session before retrying.' }
    let scanOutput = ''
    const view = terminals.get(terminalKey())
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
        review,
        installation,
        dryRun: options.dryRun,
        update: id === installationUpdate.id ? updatePlan : undefined,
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

          if (terminals.get(terminalKey()) === view) {
            term.focus()
          }
        }

        if (msg.type === 'data') {
          if (id === 'debloat' && params.action === 'Scan' && !options.dryRun)
            scanOutput = (scanOutput + msg.data).slice(-32768)
          term.write(msg.data)
        }

        return
      }

      finished = true
      outcome =
        msg.type === 'exit' &&
        !msg.stopping &&
        !msg.signal &&
        msg.exitCode === 0
          ? { session: scanOutput.match(/"session_id"\s*:\s*"([^"]+)"/u)?.[1] }
          : {
              error:
                msg.message ||
                (msg.stopping
                  ? 'Stopped.'
                  : 'Command failed. See the terminal for details.'),
            }

      if (msg.type === 'error') {
        status(view, 'Failed', 'error')

        if (
          id === 'debloat' ||
          started ||
          terminals.get(terminalKey()) !== view
        ) {
          term.writeln(`\r\n${msg.message}`)
        } else {
          $('preview').textContent = msg.message
          $('preview').className = 'invalid'
          document.querySelector('footer details').open = true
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
      resolve(outcome)
      if (
        id === installationUpdate.id &&
        managing() &&
        selectedId === installation
      ) {
        refreshStatus()
      }
    }
  })
}

$('stop').onclick = () => {
  const view = terminals.get(terminalKey())
  status(view, 'Stopping…', 'running')
  send(view, { type: 'stop' })
}

async function api(endpoint, data = {}) {
  const response = await fetch(`/api/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
  const result = await response.json()
  if (!response.ok) {
    throw new Error(
      result.error || 'The console could not complete the request.',
    )
  }
  return result
}

function updateAvailability() {
  const selected = selectedInstallation()
  $('installations').hidden = !managing()
  form.hidden =
    debloating() ||
    !!selected?.unavailable ||
    (managing() &&
      (selected?.kind !== 'embedded' || installations[0]?.kind !== 'self'))
  $('installation-error').textContent = selected?.unavailable ?? ''
  syncTerminal()
}

function textItem(parent, tag, text) {
  const element = document.createElement(tag)
  element.textContent = text
  parent.append(element)
  return element
}

function renderStatus(entry) {
  const report = $('installation-status')
  report.replaceChildren()
  textItem(report, 'p', entry.target)
  textItem(
    report,
    'p',
    entry.version
      ? `Installed version ${entry.version}`
      : `Version unavailable · ${entry.versionError}`,
  )

  textItem(report, 'h3', 'Managed worktrees with unmerged work')
  if (entry.worktrees.state === 'unavailable') {
    textItem(
      report,
      'p',
      `Worktree inspection unavailable · ${entry.worktrees.message}`,
    )
  } else {
    const { pending, unavailable } = entry.worktrees
    if (!pending.length && !unavailable.length) {
      textItem(report, 'p', 'No managed worktrees have unmerged work.')
    }
    const list = textItem(report, 'ul', '')
    for (const tree of pending) {
      const details = [
        tree.dirty && 'working changes',
        tree.merge_status.state === 'unmerged' &&
          `commits outside ${tree.merge_status.base}`,
      ]
        .filter(Boolean)
        .join(', ')
      textItem(list, 'li', `${tree.name} (${tree.branch}) · ${details}`)
    }
    for (const tree of unavailable) {
      textItem(list, 'li', `${tree.name} · merge status unavailable`)
    }
  }

  textItem(report, 'h3', 'Diagnostics')
  const diagnostics = entry.diagnostics
  const messages = [
    ...entry.missing.map((file) => `Missing configuration · ${file}`),
    ...(diagnostics.errors ?? []),
    ...(diagnostics.warnings ?? []),
  ]
  if (diagnostics.state === 'unavailable') {
    textItem(report, 'p', `Validation unavailable · ${diagnostics.message}`)
  } else if (!messages.length) {
    textItem(report, 'p', 'No issues found.')
  }
  if (messages.length) {
    const list = textItem(report, 'ul', '')
    messages.forEach((message) => textItem(list, 'li', message))
  }

  if (entry.kind === 'embedded') {
    const labels = {
      eligible: 'Eligible for a fast-forward update',
      current: 'Already current',
      unavailable: 'Update eligibility unavailable',
      refused: 'Update refused',
    }
    textItem(report, 'h3', 'Indexed update')
    textItem(
      report,
      'p',
      `Available version ${entry.update.available_version ?? 'unknown'} · ${labels[entry.update.status]}`,
    )
    if (entry.update.message) {
      textItem(report, 'p', entry.update.message)
    }
  }
}

async function refreshStatus() {
  const request = ++statusRequest
  selectedStatus = undefined
  syncTerminal()
  $('installation-status').textContent = 'Inspecting installation…'
  try {
    const result = await api('installation-status', { id: selectedId })
    if (request === statusRequest) {
      selectedStatus = result
      renderStatus(result)
    }
  } catch (error) {
    if (request === statusRequest) {
      $('installation-status').textContent =
        `Inspection unavailable · ${error.message}`
    }
  } finally {
    syncTerminal()
  }
}

async function loadInstallations() {
  installations = await api('installations')
  $('installation').replaceChildren(
    ...installations.map(
      (entry) =>
        new Option(
          entry.kind === 'self'
            ? 'Self-development'
            : `${entry.target}${entry.unavailable ? ' (unavailable)' : ''}`,
          entry.id,
        ),
    ),
  )
  $('installation').value = selectedId
}

$('installation').onchange = () => {
  selectedId = $('installation').value
  selectedStatus = undefined
  renderNavigation()
  if (managing()) {
    refreshStatus()
  }
}
$('refresh-installation').onclick = refreshStatus

function resetFolder() {
  folderRequest++
  checkedFolder = undefined
  $('register-folder').disabled = true
  $('folder-result').textContent = ''
}

async function openFolder(path) {
  resetFolder()
  const request = folderRequest
  try {
    const result = await api('browse', { path })
    if (request !== folderRequest) {
      return
    }
    $('folder-path').value = result.directory
    $('parent-folder').disabled = result.parent === result.directory
    $('parent-folder').onclick = () => openFolder(result.parent)
    const list = $('folder-list')
    list.replaceChildren()
    for (const name of result.folders) {
      const button = textItem(textItem(list, 'li', ''), 'button', name)
      button.onclick = () => openFolder(`${result.directory}/${name}`)
    }
  } catch (error) {
    if (request === folderRequest) {
      $('folder-result').textContent = error.message
    }
  }
}

$('browse').onclick = () => {
  $('folder-picker').showModal()
  openFolder()
}
$('open-folder').onclick = () => openFolder($('folder-path').value)
$('folder-path').oninput = resetFolder
$('close-folder').onclick = () => $('folder-picker').close()
$('folder-picker').onclose = resetFolder
$('check-folder').onclick = async () => {
  resetFolder()
  const request = folderRequest
  const path = $('folder-path').value
  try {
    const result = await api('register', { path, dryRun: true })
    if (request === folderRequest) {
      $('folder-result').textContent =
        result.status === 'duplicate'
          ? 'This installation is already registered.'
          : `Ready to register Pancreator ${result.installation.version} in ${result.installation.target}.`
      if (result.status === 'eligible') {
        checkedFolder = result.installation.target
        $('register-folder').disabled = false
      }
    }
  } catch (error) {
    if (request === folderRequest) {
      $('folder-result').textContent = error.message
    }
  }
}
$('register-folder').onclick = async () => {
  const path = checkedFolder
  resetFolder()
  try {
    const result = await api('register', { path, dryRun: false })
    selectedId = result.installation.id
    await loadInstallations()
    $('folder-picker').close()
    $('installation').onchange()
  } catch (error) {
    $('folder-result').textContent = error.message
  }
}

loadInstallations().then(renderNavigation, (error) => {
  $('installation-error').textContent = error.message
})
