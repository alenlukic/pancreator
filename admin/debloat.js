import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const SESSION_ID = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/u
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function optionalJson(file) {
  return existsSync(file) ? readJson(file) : null
}

export function listSessionIds(root) {
  const directory = path.join(root, 'runtime/debloat')
  if (!existsSync(directory)) {
    return []
  }

  return readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        SESSION_ID.test(entry.name) &&
        existsSync(path.join(directory, entry.name, 'candidates.json')),
    )
    .map((entry) => entry.name)
    .sort()
}

export function latestSessionId(root) {
  return listSessionIds(root).at(-1) ?? null
}

export function emptySessionView() {
  return {
    session_id: null,
    generated_at: null,
    window_days: null,
    workspace: null,
    sources: {
      workflow_runs: 0,
      transcript_files: 0,
      operator_request_files: 0,
      incidental_mentions: 0,
      debloat_sessions_excluded: 0,
    },
    unused: 0,
    unclear: 0,
    candidates: [],
    orphans: [],
    selected: [],
    impact: null,
    verification: null,
  }
}

function requireSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new Error('Enter a valid debloat session id.')
  }
  return value
}

function byId(list, key = 'facility_id') {
  return new Map((list ?? []).map((entry) => [entry[key], entry]))
}

export function projectSession(root, sessionId) {
  const id = requireSessionId(sessionId)
  const directory = path.join(root, 'runtime/debloat', id)
  const candidatesFile = path.join(directory, 'candidates.json')
  if (!existsSync(candidatesFile)) {
    throw new Error('No scan for this session. Find unused facilities first.')
  }

  const scan = readJson(candidatesFile)
  const facilities = byId(scan.facilities ?? [], 'id')
  const assessments = byId(scan.candidate_assessments)
  const previews = byId(scan.previews)
  const selection = optionalJson(path.join(directory, 'selection.json'))
  const adjudication = optionalJson(path.join(directory, 'adjudication.json'))
  const saved = optionalJson(path.join(directory, 'closure.json'))
  const check = optionalJson(path.join(directory, 'verification.json'))
  const adjudications = byId(adjudication?.adjudications)

  const candidates = (scan.candidates ?? []).map((facilityId) => {
    const facility = facilities.get(facilityId)
    const assessment = assessments.get(facilityId)
    const preview = previews.get(facilityId)
    const verdict = assessment?.deterministic_verdict ?? 'unclear'
    return {
      id: facilityId,
      name: facility?.name ?? facilityId.split(':').slice(1).join(':'),
      category: facility?.category ?? facilityId.split(':')[0],
      path: facility?.path ?? null,
      verdict,
      reason: assessment?.deterministic_reason ?? '',
      cascade: preview?.cascaded ?? [],
      remove_count: preview?.remove_count ?? 0,
      edit_count: preview?.edit_count ?? 0,
      adjudication: adjudications.get(facilityId) ?? null,
    }
  })

  for (const record of [scan, selection, adjudication, saved, check]) {
    if (record && record.session_id !== id)
      throw new Error('Mismatched session records. Run a fresh scan.')
  }
  const allowed = new Set(
    candidates
      .filter(
        (c) =>
          c.verdict === 'unused' ||
          (c.verdict === 'unclear' && c.adjudication?.verdict === 'remove'),
      )
      .map((c) => c.id),
  )
  const selected = selection?.selected ?? []
  const valid = selected.length > 0 && selected.every((id) => allowed.has(id))
  const closure =
    valid &&
    saved?.computed_at >= selection.recorded_at &&
    JSON.stringify(saved.selected) === JSON.stringify(selected)
      ? saved
      : null
  const verification =
    closure && check?.verified_at >= closure.computed_at ? check : null
  const sources = scan.sources ?? {}
  return {
    session_id: scan.session_id ?? id,
    generated_at: scan.generated_at ?? null,
    window_days: scan.window_days ?? null,
    workspace: scan.workspace ?? null,
    sources: {
      workflow_runs: sources.workflow_runs ?? 0,
      transcript_files: sources.transcript_files ?? 0,
      operator_request_files: sources.operator_request_files ?? 0,
      incidental_mentions: sources.incidental_mentions ?? 0,
      debloat_sessions_excluded: sources.debloat_sessions_excluded ?? 0,
    },
    unused: candidates.filter((entry) => entry.verdict === 'unused').length,
    unclear: candidates.filter((entry) => entry.verdict === 'unclear').length,
    candidates,
    orphans: (scan.orphan_findings ?? []).slice(0, 50),
    selected,
    recorded_at: selection?.recorded_at,
    valid,
    impact: closure,
    review: closure
      ? createHash('sha256')
          .update(JSON.stringify({ ...closure, computed_at: null }))
          .digest('hex')
      : null,
    verification,
  }
}

export function sessionView(registry, data) {
  const installation = registry.resolve(data.installation ?? 'local')
  if (
    installation.id !== 'local' ||
    installation.kind !== 'self' ||
    installation.unavailable
  ) {
    throw new Error('Debloat requires the self-development checkout.')
  }
  const id = data.session || latestSessionId(installation.harness)
  return id ? projectSession(installation.harness, id) : emptySessionView()
}

export function checkReview(view, review) {
  if (
    !view.review ||
    view.review !== review ||
    view.verification?.status === 'clean'
  ) {
    throw new Error(
      'Review the current impact before removal. Reload the session and recompute impact.',
    )
  }
}
