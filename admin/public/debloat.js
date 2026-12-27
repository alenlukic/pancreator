import { button, element, field, outcome, stage } from './workflow.js'

const stages = [
  {
    title: 'Scan',
    input: 'Lookback window and optional managed worktree',
    output: 'New session with candidates.json and report.md',
    action: 'Scan facilities',
  },
  {
    title: 'Adjudicate',
    input: 'One unclear candidate, verdict, reason and evidence',
    output: 'Decision in adjudication.json. Only Remove permits selection.',
    action: 'Save verdict',
  },
  {
    title: 'Select',
    input: 'Unused facilities and unclear facilities approved for removal',
    output: 'selection.json replaces the previous list of IDs',
    action: 'Save selection',
  },
  {
    title: 'Impact',
    input: 'Saved selection and current workspace',
    output: 'closure.json with cascades, file changes and freed symbols',
    action: 'Compute impact',
  },
  {
    title: 'Apply selection',
    input: 'Reviewed closure in the scanned workspace',
    output:
      'Agent edits and automatic verification.json. Dry run computes impact only.',
    action: 'Remove facilities',
    danger: true,
  },
  {
    title: 'Verify',
    input: 'Saved closure and current workspace',
    output:
      'verification.json with surviving paths, symbols and dangling references',
    action: 'Verify changes',
  },
]

function details(parent, title, entries) {
  if (!entries.length) return
  const group = element(parent, 'details')
  element(group, 'summary', title + ' · ' + entries.length)
  const list = element(group, 'ul')
  for (const entry of entries) element(list, 'li', entry)
}

export function hasOutput(previous, view, values) {
  switch (values.action) {
    case 'Scan':
      return !!view.session_id && previous?.session_id !== view.session_id
    case 'Adjudicate': {
      const decision = (record) =>
        record.candidates.find((c) => c.id === values.facility)?.adjudication
      const saved = decision(view)
      return (
        saved?.verdict === values.verdict.toLowerCase() &&
        saved.recorded_at !== decision(previous)?.recorded_at
      )
    }
    case 'Select':
      return (
        view.valid &&
        view.recorded_at !== previous.recorded_at &&
        view.selected.length === values.facility.length &&
        values.facility.every((id) => view.selected.includes(id))
      )
    case 'Impact':
      return (
        !!view.impact &&
        view.impact.computed_at !== previous.impact?.computed_at
      )
    case 'Apply selection':
    case 'Verify':
      return (
        view.verification?.status === 'clean' &&
        view.verification.verified_at !== previous.verification?.verified_at
      )
    default:
      return false
  }
}

export function createDebloat(root, api, run) {
  let view,
    busy = false,
    initialized = false
  const chosen = new Set()
  const session = root.querySelector('#session-id')
  const summary = root.querySelector('#session-summary')
  const message = root.querySelector('#session-status')
  const list = root.querySelector('ol')
  const panels = stages.map((spec, i) =>
    stage(list, spec, (dry) => execute(i, dry)),
  )
  const [scan, judge, select, impact, apply, verify] = panels
  const days = field(scan.controls, 'Look back (days)')
  days.type = 'number'
  days.min = 1
  days.max = 365
  days.value = 30
  const worktree = field(scan.controls, 'Worktree (optional)')
  const facility = field(judge.controls, 'Unclear facility', [])
  const context = element(judge.controls, 'p')
  function explainCandidate() {
    const c = view?.candidates.find((c) => c.id === facility.value)
    context.textContent = c
      ? [
          c.path,
          c.reason,
          c.adjudication && 'Saved verdict · ' + c.adjudication.verdict,
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
    context.hidden = !c
  }
  facility.onchange = explainCandidate
  const verdict = field(judge.controls, 'Verdict', ['Keep', 'Remove'])
  const reason = field(judge.controls, 'Reason')
  const evidence = field(judge.controls, 'Evidence reference')
  const all = button(select.controls, 'Select unused', () => {
    chosen.clear()
    for (const c of view.candidates)
      if (c.verdict === 'unused') chosen.add(c.id)
    renderSelection()
  })
  const clear = button(select.controls, 'Clear', () => {
    chosen.clear()
    renderSelection()
  })
  const count = element(select.controls, 'strong')
  const picker = element(select.controls, 'div')
  picker.className = 'debloat-list'

  function readiness() {
    const missing = !view?.session_id
      ? 'Run Scan or load a session.'
      : session.value.trim() !== view.session_id &&
        'Load the entered session or restore the displayed ID.'
    const changed =
      view &&
      (chosen.size !== view.selected.length ||
        view.selected.some((id) => !chosen.has(id)))
    const needSelection =
      missing ||
      (changed && 'Save your changed selection first.') ||
      (!view?.valid && 'Select eligible facilities and save the selection.')
    const needImpact =
      needSelection ||
      (!view?.impact && 'Compute impact for the saved selection.')
    scan.ready(!days.value || !days.validity.valid ? 'Enter 1–365 days.' : '')
    judge.ready(
      missing ||
        (!facility.value && 'No unclear candidates. Continue to Select.') ||
        ((!reason.value.trim() || !evidence.value.trim()) &&
          'Enter a reason and evidence.'),
    )
    select.ready(
      missing || (!chosen.size && 'Choose at least one eligible facility.'),
    )
    impact.ready(needSelection)
    apply.ready(
      needSelection,
      needImpact ||
        (view?.verification?.status === 'clean' &&
          'Already verified clean. Scan again for new work.'),
    )
    verify.ready(needImpact)
    count.textContent = chosen.size + ' chosen'
    all.disabled = !view?.unused
    clear.disabled = !chosen.size
  }

  function renderSelection() {
    picker.replaceChildren()
    const groups = new Map()
    for (const c of view?.candidates ?? []) {
      if (!groups.has(c.category)) groups.set(c.category, [])
      groups.get(c.category).push(c)
    }
    for (const [name, entries] of groups) {
      const group = element(picker, 'details')
      element(group, 'summary', name + ' · ' + entries.length)
      for (const c of entries) {
        const row = element(group, 'label')
        row.className = 'debloat-row'
        const box = element(row, 'input')
        box.type = 'checkbox'
        box.checked = chosen.has(c.id)
        box.disabled =
          c.verdict !== 'unused' && c.adjudication?.verdict !== 'remove'
        box.onchange = () => {
          if (box.checked) chosen.add(c.id)
          else chosen.delete(c.id)
          readiness()
        }
        const body = element(row, 'span')
        element(body, 'strong', c.id)
        element(body, 'p', [c.path, c.reason].filter(Boolean).join(' · '))
        element(
          body,
          'p',
          'Estimate · ' +
            c.remove_count +
            ' removals, ' +
            c.edit_count +
            ' edits, ' +
            c.cascade.length +
            ' cascades',
        )
        const badge = element(row, 'span', c.adjudication?.verdict ?? c.verdict)
        badge.className = 'debloat-badge ' + c.verdict
      }
    }
    readiness()
  }

  function render(next) {
    view = next
    chosen.clear()
    for (const id of view?.selected ?? []) chosen.add(id)
    facility.replaceChildren()
    reason.value = evidence.value = ''
    verdict.value = 'Keep'
    for (const p of panels) {
      p.result.replaceChildren()
      p.status.textContent = ''
      delete p.status.dataset.outcome
    }
    summary.textContent = view?.session_id
      ? 'runtime/debloat/' +
        view.session_id +
        ' · ' +
        (view.workspace.worktree ?? view.workspace.path) +
        ' · ' +
        view.window_days +
        ' days · ' +
        view.generated_at
      : 'No session loaded. Scan or load an existing session.'
    if (view?.session_id) {
      const unclear = view.candidates.filter((c) => c.verdict === 'unclear')
      for (const c of unclear) facility.add(new Option(c.id, c.id))
      element(
        scan.result,
        'p',
        view.unused +
          ' unused · ' +
          view.unclear +
          ' unclear · ' +
          view.sources.workflow_runs +
          ' runs · ' +
          view.sources.transcript_files +
          ' transcripts',
      )
      if (!view.candidates.length)
        element(
          scan.result,
          'p',
          'No candidates. Check the worktree and window before scanning again.',
        )
      details(
        judge.result,
        'Saved decisions',
        unclear
          .filter((c) => c.adjudication)
          .map((c) =>
            [
              c.id,
              c.adjudication.verdict,
              c.adjudication.reasoning,
              ...c.adjudication.evidence,
            ].join(' · '),
          ),
      )
      details(select.result, 'Saved IDs', view.selected)
      const plan = view.impact
      if (plan) {
        element(
          impact.result,
          'strong',
          plan.remove.length +
            ' file removals · ' +
            plan.edit.length +
            ' edits · ' +
            plan.cascaded.length +
            ' cascades',
        )
        details(impact.result, 'Selected', plan.selected)
        details(impact.result, 'Cascaded', plan.cascaded)
        details(
          impact.result,
          'Remove',
          plan.remove.map((e) => e.path + ' · ' + e.reason),
        )
        details(
          impact.result,
          'Edit',
          plan.edit.map((e) => e.path + ' · ' + e.reason),
        )
        details(
          impact.result,
          'Freed',
          plan.freed.map((e) =>
            [e.path, e.symbol, e.stranded_by].filter(Boolean).join(' · '),
          ),
        )
        details(
          impact.result,
          'Review before removal',
          plan.adjudication_required,
        )
        element(
          apply.result,
          'p',
          'Target · ' +
            (view.workspace.worktree ?? view.workspace.path) +
            ' · ' +
            plan.removed_facilities.length +
            ' facilities',
        )
      }
      const check = view.verification
      if (check) {
        outcome(
          verify.result,
          check.status === 'clean' ? 'Success' : 'Failure',
          check.status === 'clean'
            ? 'Clean · ' + check.verified_at
            : 'Incomplete. Repair the remaining items and verify again.',
        )
        details(verify.result, 'Surviving paths', check.surviving_paths)
        details(
          verify.result,
          'Surviving symbols or files',
          check.surviving_freed.map((e) => [e.path, e.symbol].join(' ')),
        )
        details(
          verify.result,
          'Dangling references',
          check.dangling_references.map(
            (e) => e.path + ' · ' + e.references.join(', '),
          ),
        )
      }
    }
    for (const [p, hint] of [
      [scan, 'No scan. Run Scan.'],
      [judge, 'No saved verdicts. Review unclear candidates if present.'],
      [select, 'No saved IDs. Choose facilities and save.'],
      [impact, 'No current closure. Compute impact after selection.'],
      [apply, 'No reviewed plan. Compute impact first.'],
      [verify, 'No current verification. Run Verify after edits.'],
    ]) {
      if (!p.result.textContent) outcome(p.result, 'Informational', hint)
      else if (p !== verify) {
        const tag = element(
          p.result,
          'strong',
          p === apply ? 'Informational · Review target' : 'Saved output',
        )
        p.result.prepend(tag)
      }
    }
    explainCandidate()
    renderSelection()
  }

  async function load(id) {
    const next = await api('debloat', { session: id })
    session.value = next.session_id ?? ''
    render(next)
  }

  function lock(active) {
    root.inert = busy || !!active
  }
  async function reload() {
    if (busy) return
    busy = true
    lock()
    outcome(message, 'Informational', 'Loading session…')
    try {
      await load(session.value.trim())
      outcome(
        message,
        'Informational',
        view.session_id ? 'Loaded saved records.' : 'No scans found.',
      )
    } catch (error) {
      render(null)
      outcome(
        message,
        'Failure',
        error.message + ' Check the session ID or scan again.',
      )
    } finally {
      busy = false
      lock()
    }
  }

  function params(i) {
    const action = stages[i].title
    if (i === 0) return { action, days: days.value, worktree: worktree.value }
    const base = { action, session: view.session_id }
    if (i === 1)
      return {
        ...base,
        facility: facility.value,
        verdict: verdict.value,
        reason: reason.value,
        evidence: evidence.value,
      }
    if (i === 2) return { ...base, facility: [...chosen] }
    if (i === 4 && view.workspace.worktree)
      return { ...base, worktree: view.workspace.worktree }
    return base
  }

  async function execute(i, dry) {
    if (busy) return
    const { status } = panels[i]
    const values = params(i)
    const draft = [...chosen]
    const previous = view
    const plan = view?.impact
    const warning =
      i === 4 && plan
        ? '\n' +
          (view.workspace.worktree ?? view.workspace.path) +
          ' · ' +
          plan.remove.length +
          ' removals, ' +
          plan.edit.length +
          ' edits\n' +
          plan.removed_facilities.join(', ')
        : ''
    busy = true
    lock()
    try {
      const pending = run(values, dry, view?.review, warning)
      if (!pending) return
      outcome(
        status,
        'Informational',
        dry ? 'Dry run in terminal…' : 'Running in terminal…',
      )
      const result = await pending
      if (!dry && (i !== 0 || !result.error)) {
        const id = values.session ?? result.session
        render(null)
        if (!id)
          throw new Error(
            'Missing scan ID. Load the session shown in the terminal.',
          )
        await load(id)
        if (i === 1) {
          chosen.clear()
          for (const c of view.candidates)
            if (
              draft.includes(c.id) &&
              (c.verdict === 'unused' || c.adjudication?.verdict === 'remove')
            )
              chosen.add(c.id)
          renderSelection()
        }
      }
      if (result.error)
        throw new Error(
          result.error +
            (dry
              ? ' Dry run wrote no records.'
              : ' Check the session before retrying.'),
        )
      if (!dry && !hasOutput(previous, view, values))
        throw new Error(
          'Expected output missing or incomplete. Check saved records and rerun this stage.',
        )
      outcome(
        status,
        dry ? 'Informational' : 'Success',
        dry
          ? 'Dry run complete. See terminal. Saved outputs unchanged.'
          : 'Completed. Saved records refreshed.',
      )
      if (!dry) message.textContent = ''
    } catch (error) {
      outcome(status, 'Failure', error.message)
    } finally {
      busy = false
      lock()
    }
  }

  root.oninput = readiness
  root.querySelector('#load-session').onclick = reload
  render(null)
  return {
    lock,
    open() {
      if (!initialized) {
        initialized = true
        reload()
      }
    },
  }
}
