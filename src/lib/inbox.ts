import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { TextDecoder } from 'node:util'

import { invariant, PanError } from './errors.js'
import {
  ensureDir,
  fileExists,
  resolveInside,
  withOperationMutex,
} from './io.js'
import { parseMarkdown } from './markdown.js'
import { loadState, operationMutexPath, persist } from './state.js'
import { resolveRunLayout } from './run-layout.js'
import type { RunState } from './types.js'

export const INBOX_WORK_STATUSES = [
  'queue',
  'active',
  'canceled',
  'complete',
] as const

export type InboxWorkStatus = (typeof INBOX_WORK_STATUSES)[number]

export interface InboxItem {
  file_name: string
  title: string
  modified_at: string
  run_id: string | null
  /** Lifecycle directory the item sits in. */
  status: InboxWorkStatus
  /** Per-file decode or parse failure; the row remains visible. */
  reason?: string
}

interface InboxEntry {
  item: InboxItem
  mtimeMs: number
}

export interface InboxLegacyMigrationSummary {
  migrated_files: number
  updated_runs: number
}

export interface InboxReconciliationMove {
  from: string
  to: string
  run_id: string | null
}

const INBOX_ROOT_SEGMENTS = ['runtime', 'inbox'] as const

function inboxRootRelative(): string {
  return path.join(...INBOX_ROOT_SEGMENTS)
}

function statusDirectoryRelative(status: InboxWorkStatus | 'archive'): string {
  return path.join(inboxRootRelative(), status)
}

function normalizeRepoPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/')
}

/** True when `relativePath` names a file under `runtime/inbox/`. */
export function isInboxRequestPath(relativePath: string): boolean {
  return inboxStatusOf(relativePath) !== null
}

/** Resolve the inbox status for a harness-relative inbox path, if any. */
export function inboxStatusOf(
  relativePath: string,
): InboxWorkStatus | 'archive' | 'legacy' | null {
  const normalized = normalizeRepoPath(relativePath)
  const prefix = `${inboxRootRelative()}/`

  if (!normalized.startsWith(prefix)) {
    return null
  }

  const remainder = normalized.slice(prefix.length)
  const segments = remainder.split('/')
  const [firstSegment] = segments

  if (segments.length === 1 && firstSegment.length > 0) {
    if (
      firstSegment === 'queue' ||
      firstSegment === 'active' ||
      firstSegment === 'canceled' ||
      firstSegment === 'complete' ||
      firstSegment === 'archive'
    ) {
      return null
    }

    return 'legacy'
  }

  if (segments.length !== 2 || !segments[1]) {
    return null
  }

  if (
    firstSegment === 'queue' ||
    firstSegment === 'active' ||
    firstSegment === 'canceled' ||
    firstSegment === 'complete'
  ) {
    return firstSegment
  }

  if (firstSegment === 'archive') {
    return 'archive'
  }

  return null
}

/** Creates every inbox status directory and the archive directory under `runtime/inbox/` when missing. */
export function ensureInboxStatusDirectories(root: string): void {
  for (const status of [...INBOX_WORK_STATUSES, 'archive'] as const) {
    ensureDir(resolveInside(root, statusDirectoryRelative(status)))
  }
}

/** Relative path a file of this name takes in the inbox queue directory. Touches no file. */
export function queueInboxRelativePath(fileName: string): string {
  return path.join(statusDirectoryRelative('queue'), fileName)
}

function assertInboxMoveTargetFree(
  root: string,
  sourceRelative: string,
  targetRelative: string,
): void {
  const target = resolveInside(root, targetRelative)

  invariant(
    !fileExists(target),
    `Inbox move collision: ${sourceRelative} -> ${targetRelative}`,
    { code: 'INBOX_MOVE_COLLISION' },
  )
}

const TERMINAL_INBOX_STATUSES: ReadonlySet<InboxWorkStatus | 'archive'> =
  new Set(['complete', 'canceled', 'archive'])

const INBOX_NAME_SUFFIX_LIMIT = 1_000

/**
 * A terminal directory is history, and one intake file can legitimately be
 * run more than once (a drill, a retry from `canceled`), so a name already
 * present there gets a numeric suffix instead of failing the move. `queue`
 * and `active` keep the collision: two live runs on one intake is a real
 * conflict.
 */
function uniqueTerminalInboxName(
  root: string,
  targetStatus: InboxWorkStatus | 'archive',
  fileName: string,
): string {
  const directory = statusDirectoryRelative(targetStatus)

  if (!fileExists(resolveInside(root, path.join(directory, fileName)))) {
    return fileName
  }

  const extension = path.extname(fileName)
  const stem = fileName.slice(0, fileName.length - extension.length)

  for (let index = 2; index <= INBOX_NAME_SUFFIX_LIMIT; index += 1) {
    const candidate = `${stem}-${index}${extension}`

    if (!fileExists(resolveInside(root, path.join(directory, candidate)))) {
      return candidate
    }
  }

  throw new PanError(
    `Inbox move collision: no free name for ${fileName} under ${directory}`,
    { code: 'INBOX_MOVE_COLLISION' },
  )
}

function moveInboxFile(
  root: string,
  sourceRelative: string,
  targetStatus: InboxWorkStatus | 'archive',
): string {
  const fileName = TERMINAL_INBOX_STATUSES.has(targetStatus)
    ? uniqueTerminalInboxName(root, targetStatus, path.basename(sourceRelative))
    : path.basename(sourceRelative)
  const targetRelative = path.join(
    statusDirectoryRelative(targetStatus),
    fileName,
  )

  return moveInboxFileToPath(root, sourceRelative, targetRelative)
}

function moveInboxFileToPath(
  root: string,
  sourceRelative: string,
  targetRelative: string,
): string {
  const normalizedSource = normalizeRepoPath(sourceRelative)
  const normalizedTarget = normalizeRepoPath(targetRelative)
  const source = resolveInside(root, normalizedSource)

  invariant(
    fileExists(source),
    `Inbox item does not exist: ${normalizedSource}`,
    {
      code: 'INBOX_ITEM_NOT_FOUND',
    },
  )

  assertInboxMoveTargetFree(root, normalizedSource, normalizedTarget)

  const target = resolveInside(root, normalizedTarget)

  ensureDir(path.dirname(target))
  renameSync(source, target)

  return normalizedTarget
}

/** Reject inbox requests that are not in queue or canceled. */
export function assertClaimableInboxRequest(relativePath: string): void {
  const status = inboxStatusOf(relativePath)

  invariant(status !== null, `Not an inbox request path: ${relativePath}`, {
    code: 'INVALID_INBOX_REQUEST',
  })

  if (status === 'queue' || status === 'canceled' || status === 'legacy') {
    return
  }

  throw new PanError(
    `Inbox request '${relativePath}' is in status '${status}' and cannot start a run.`,
    { code: 'INVALID_INBOX_REQUEST', details: { status } },
  )
}

/** Move a queue, canceled, or legacy inbox item to active. */
export function claimInboxRequest(root: string, relativePath: string): string {
  const normalized = normalizeRepoPath(relativePath)
  const status = inboxStatusOf(normalized)

  invariant(status !== null, `Not an inbox request path: ${normalized}`, {
    code: 'INVALID_INBOX_REQUEST',
  })

  if (status === 'legacy') {
    return moveInboxFile(root, normalized, 'active')
  }

  invariant(
    status === 'queue' || status === 'canceled',
    `Inbox request '${normalized}' is in status '${status}' and cannot be claimed.`,
    { code: 'INVALID_INBOX_REQUEST', details: { status } },
  )

  return moveInboxFile(root, normalized, 'active')
}

/**
 * Moves a claimed inbox item from the active directory back to the path it
 * was claimed from and returns that path. Throws `INVALID_INBOX_TRANSITION`
 * unless the original path was a queue, canceled, or legacy location,
 * `INBOX_ITEM_NOT_FOUND` when the active file is gone, and
 * `INBOX_MOVE_COLLISION` when the original path is occupied.
 */
export function rollbackInboxClaim(
  root: string,
  activePath: string,
  originalPath: string,
): string {
  const status = inboxStatusOf(originalPath)

  invariant(
    status === 'queue' || status === 'canceled' || status === 'legacy',
    `Inbox claim cannot return to '${originalPath}'.`,
    { code: 'INVALID_INBOX_TRANSITION', details: { status } },
  )

  return moveInboxFileToPath(root, activePath, originalPath)
}

export interface InboxArchiveResult {
  from: string
  to: string
}

/** Move a non-active, non-archived inbox item into archive history. */
export function archiveInboxRequest(
  root: string,
  relativePath: string,
): InboxArchiveResult {
  const normalized = normalizeRepoPath(relativePath)
  const status = inboxStatusOf(normalized)

  invariant(status !== null, `Not an inbox request path: ${normalized}`, {
    code: 'INVALID_INBOX_REQUEST',
  })
  invariant(
    status === 'queue' ||
      status === 'complete' ||
      status === 'canceled' ||
      status === 'legacy',
    `Inbox request '${normalized}' is in status '${status}' and cannot be archived.`,
    { code: 'INVALID_INBOX_TRANSITION', details: { status, to: 'archive' } },
  )

  return {
    from: normalized,
    to: moveInboxFile(root, normalized, 'archive'),
  }
}

/** What `restoreInboxRequest` moved, and which run it detached doing it. */
export interface InboxRestoreResult {
  from: string
  to: string
  /** The run that held an active item, which no longer owns it. */
  detached_run_id: string | null
}

/**
 * Return a canceled or active inbox item to the queue.
 *
 * `claimInboxRequest` already accepts a canceled item, so the reverse edge is
 * a supported state rather than a new one; it simply had no command, and the
 * only route was a manual file move that left no record. An active item
 * belongs to a live run, so the restore detaches that run onto its own stored
 * copy of the request before the file moves. A completed item is history and
 * is refused: no recorded need for reopening one exists.
 */
export function restoreInboxRequest(
  root: string,
  relativePath: string,
): InboxRestoreResult {
  const normalized = normalizeRepoPath(relativePath)
  const status = inboxStatusOf(normalized)

  invariant(status !== null, `Not an inbox request path: ${normalized}`, {
    code: 'INVALID_INBOX_REQUEST',
  })
  invariant(
    status === 'canceled' || status === 'active',
    status === 'queue'
      ? `Inbox request '${normalized}' is already in the queue.`
      : `Inbox request '${normalized}' is in status '${status}' and cannot be restored to the queue. Only a canceled or active item can.`,
    { code: 'INVALID_INBOX_TRANSITION', details: { status, to: 'queue' } },
  )

  const owner = findLatestMatchingRun(listRunsWithInboxSource(root), normalized)
  const target = moveInboxFileToPath(
    root,
    normalized,
    queueInboxRelativePath(path.basename(normalized)),
  )

  if (owner) {
    recordInboxRestore(root, owner.run_id, normalized, target)
  }

  return {
    from: normalized,
    to: target,
    // Only an active item's run is detached. A canceled item's run already
    // released it, so the restore records the move without claiming a detach.
    detached_run_id: status === 'active' ? (owner?.run_id ?? null) : null,
  }
}

/**
 * Repoint the run that claimed the item at its own stored copy of the request
 * and append the move to that run's event stream.
 *
 * A run's event stream is the only audit surface an inbox move has, so a
 * canceled item's owner records the move exactly as a live run's does. An item
 * no run claims moves without an event, because there is no stream to hold it.
 *
 * The load-mutate-persist sequence takes the run operation mutex every other
 * live-run mutation takes. `persist` bumps the revision blindly with no
 * compare-and-swap, and an active item belongs to a run that may be writing
 * concurrently, so an unguarded write here would silently lose one side.
 */
function recordInboxRestore(
  root: string,
  runId: string,
  from: string,
  to: string,
): void {
  withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)

    state.request.source_path = state.request.stored_path
    persist(root, state, 'inbox_request_restored', { from, to })
  })
}

/** Move an active inbox item to complete or canceled. */
export function finishInboxRequest(
  root: string,
  sourcePath: string,
  destination: 'complete' | 'canceled',
  recoverySourcePath?: string,
): string | null {
  const normalized = normalizeRepoPath(sourcePath)
  const status = inboxStatusOf(normalized)

  if (status === null) {
    return null
  }

  if (status === destination && fileExists(resolveInside(root, normalized))) {
    return normalized
  }

  invariant(
    status === 'active' || status === 'legacy',
    `Inbox request '${normalized}' is in status '${status}' and cannot move to '${destination}'.`,
    { code: 'INVALID_INBOX_TRANSITION', details: { status, destination } },
  )

  if (fileExists(resolveInside(root, normalized))) {
    return moveInboxFile(root, normalized, destination)
  }

  invariant(recoverySourcePath, `Inbox item does not exist: ${normalized}`, {
    code: 'INBOX_ITEM_NOT_FOUND',
  })

  const targetRelative = path.join(
    statusDirectoryRelative(destination),
    uniqueTerminalInboxName(root, destination, path.basename(normalized)),
  )

  assertInboxMoveTargetFree(root, normalized, targetRelative)

  const target = resolveInside(root, targetRelative)

  ensureDir(path.dirname(target))
  copyFileSync(resolveInside(root, recoverySourcePath), target)

  return targetRelative
}

function loadKnownRunIds(root: string): string[] {
  const workflowsDirectory = resolveInside(
    root,
    path.join('runtime', 'logs', 'workflows'),
  )

  if (!fileExists(workflowsDirectory)) {
    return []
  }

  return readdirSync(workflowsDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'archive')
    .map((entry) => entry.name)
}

/**
 * The workspace-and-sequence base of a run id, e.g. `63319_Aug-21-0127` from
 * `63319_Aug-21-0127_operator-upd`. Run ids truncate their title slug, so
 * inbox files named after the same run often differ beyond this base.
 */
function runIdBase(value: string): string | null {
  const match = /^(\d+_[A-Za-z]+-\d+-\d+)_/u.exec(value)

  return match ? match[1] : null
}

function resolveRunId(fileName: string, knownRunIds: string[]): string | null {
  const extension = path.extname(fileName)
  const stem = extension
    ? fileName.slice(0, fileName.length - extension.length)
    : fileName
  let best: string | null = null

  for (const runId of knownRunIds) {
    if (stem !== runId && !stem.startsWith(`${runId}-`)) {
      continue
    }

    if (!best || runId.length > best.length) {
      best = runId
    }
  }

  if (best) {
    return best
  }

  const stemBase = runIdBase(`${stem}_`)

  if (!stemBase) {
    return null
  }

  const baseMatches = knownRunIds.filter(
    (runId) => runIdBase(runId) === stemBase,
  )

  return baseMatches.length === 1 ? baseMatches[0] : null
}

function extractTitle(content: string, fileName: string): string {
  const parsed = parseMarkdown(content)
  const levelOne = parsed.headings.find((heading) => heading.level === 1)

  return levelOne?.text ?? fileName
}

function listRunsWithInboxSource(root: string): RunState[] {
  const base = path.join(root, 'runtime', 'logs', 'workflows')

  if (!existsSync(base)) {
    return []
  }

  const runs: RunState[] = []

  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'archive') {
      continue
    }

    const statePath = resolveRunLayout(root, entry.name).state.absolute

    if (!fileExists(statePath)) {
      continue
    }

    try {
      const run = loadState(root, entry.name)

      if (typeof run.request?.source_path !== 'string') {
        continue
      }

      runs.push(run)
    } catch {
      // Skip unreadable runs during migration.
    }
  }

  return runs
}

function targetStatusForRun(status: RunState['status']): InboxWorkStatus {
  if (status === 'succeeded') {
    return 'complete'
  } else if (status === 'canceled') {
    return 'canceled'
  } else {
    return 'active'
  }
}

function findLatestMatchingRun(
  runs: RunState[],
  inboxRelativePath: string,
): RunState | null {
  const normalized = normalizeRepoPath(inboxRelativePath)
  const matches = runs.filter(
    (run) => normalizeRepoPath(run.request.source_path) === normalized,
  )

  if (matches.length === 0) {
    return null
  }

  matches.sort((left, right) => right.updated_at.localeCompare(left.updated_at))

  return matches[0] ?? null
}

function findLatestRunClaimingFile(
  runs: RunState[],
  inboxRelativePath: string,
): RunState | null {
  const exact = findLatestMatchingRun(runs, inboxRelativePath)

  if (exact) {
    return exact
  }

  const fileName = path.basename(inboxRelativePath)
  const matches = runs.filter(
    (run) => path.basename(run.request.source_path) === fileName,
  )

  matches.sort((left, right) => right.updated_at.localeCompare(left.updated_at))

  return matches[0] ?? null
}

export interface InboxReconciliationMovePlan {
  /** Harness-relative path of the item in its current lifecycle directory. */
  from: string
  /** Lifecycle directory the claiming run's status implies. */
  to_status: InboxWorkStatus
  run_id: string | null
  run_status: RunState['status'] | null
}

export interface InboxReconciliationPlan {
  moves: InboxReconciliationMovePlan[]
  /**
   * Items in a terminal directory that no run record claims. Their directory
   * is the outcome the harness recorded, so they stay and are reported.
   */
  unclaimed: string[]
}

/**
 * The moves `reconcileInboxItems` would perform, without performing them. A
 * report-only cleanup lists these so the operator approves the complete plan.
 *
 * An unclaimed item returns to the queue only from `active/`: it is open work
 * whose claim vanished. An unclaimed item in `complete/` or `canceled/` keeps
 * its directory, because a run record ages out through archival and retention
 * long before the request it finished, and requeuing that request would
 * reopen finished work.
 */
export function planInboxReconciliation(root: string): InboxReconciliationPlan {
  const runs = listRunsWithInboxSource(root)
  const moves: InboxReconciliationMovePlan[] = []
  const unclaimed: string[] = []

  for (const status of INBOX_WORK_STATUSES) {
    const directory = resolveInside(root, statusDirectoryRelative(status))

    if (!fileExists(directory)) {
      continue
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) {
        continue
      }

      const source = normalizeRepoPath(
        path.join(statusDirectoryRelative(status), entry.name),
      )
      const run = findLatestRunClaimingFile(runs, source)

      if (!run && TERMINAL_INBOX_STATUSES.has(status)) {
        unclaimed.push(source)
        continue
      }

      const targetStatus = run ? targetStatusForRun(run.status) : 'queue'

      if (targetStatus === status) {
        continue
      }

      moves.push({
        from: source,
        to_status: targetStatus,
        run_id: run?.run_id ?? null,
        run_status: run?.status ?? null,
      })
    }
  }

  return { moves, unclaimed }
}

/**
 * Move each inbox item to the lifecycle directory implied by its claiming run.
 * An unclaimed active item is pending work and returns to the queue.
 */
export function reconcileInboxItems(root: string): InboxReconciliationMove[] {
  ensureInboxStatusDirectories(root)

  const runs = listRunsWithInboxSource(root)
  const moves: InboxReconciliationMove[] = []

  for (const planned of planInboxReconciliation(root).moves) {
    const run =
      planned.run_id === null
        ? null
        : (runs.find((entry) => entry.run_id === planned.run_id) ?? null)
    const target = moveInboxFile(root, planned.from, planned.to_status)

    if (run) {
      run.request.source_path = target
      persist(root, run, 'inbox_status_reconciled', {
        from: planned.from,
        to: target,
      })
    }

    moves.push({ from: planned.from, to: target, run_id: run?.run_id ?? null })
  }

  return moves
}

/**
 * Move direct legacy inbox regular files into status directories.
 *
 * Any extension may be a request, so the sweep does not filter on one. A
 * dot-prefixed name is not: it is a host or tool artifact such as `.DS_Store`,
 * and moving it would turn a Finder side effect into a queued operator
 * request. Such a file stays where it is, unlisted and unmoved.
 */
export function migrateLegacyInboxLayout(
  root: string,
  onMove?: (source: string, target: string) => void,
): InboxLegacyMigrationSummary {
  ensureInboxStatusDirectories(root)

  const inboxDir = resolveInside(root, inboxRootRelative())

  if (!fileExists(inboxDir)) {
    return { migrated_files: 0, updated_runs: 0 }
  }

  const runs = listRunsWithInboxSource(root)
  let migratedFiles = 0
  let updatedRuns = 0

  for (const entry of readdirSync(inboxDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.')) {
      continue
    }

    const legacyRelative = path.join(inboxRootRelative(), entry.name)
    const matchedRun = findLatestMatchingRun(runs, legacyRelative)
    const targetStatus = matchedRun
      ? targetStatusForRun(matchedRun.status)
      : 'queue'
    const targetRelative = moveInboxFile(root, legacyRelative, targetStatus)

    onMove?.(
      resolveInside(root, legacyRelative),
      resolveInside(root, targetRelative),
    )
    migratedFiles += 1

    if (matchedRun) {
      matchedRun.request.source_path = targetRelative
      persist(root, matchedRun, 'inbox_layout_migrated', {
        from: legacyRelative,
        to: targetRelative,
      })
      updatedRuns += 1
    }
  }

  return { migrated_files: migratedFiles, updated_runs: updatedRuns }
}

function inboxReadFailureReason(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim()
  }

  return 'The inbox file could not be decoded or parsed.'
}

function listInboxStatus(
  root: string,
  status: InboxWorkStatus,
  knownRunIds: string[],
): InboxEntry[] {
  const directory = resolveInside(root, statusDirectoryRelative(status))

  if (!fileExists(directory)) {
    return []
  }

  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const filePath = path.join(directory, entry.name)

      let mtimeMs = 0
      let modifiedAt = new Date(0).toISOString()

      try {
        const stat = statSync(filePath)

        mtimeMs = stat.mtimeMs
        modifiedAt = new Date(stat.mtimeMs).toISOString()

        const content = new TextDecoder('utf-8', { fatal: true }).decode(
          readFileSync(filePath),
        )

        return {
          mtimeMs,
          item: {
            file_name: entry.name,
            title: extractTitle(content, entry.name),
            modified_at: modifiedAt,
            run_id: resolveRunId(entry.name, knownRunIds),
            status,
          },
        }
      } catch (error) {
        return {
          mtimeMs,
          item: {
            file_name: entry.name,
            title: entry.name,
            modified_at: modifiedAt,
            run_id: resolveRunId(entry.name, knownRunIds),
            status,
            reason: inboxReadFailureReason(error),
          },
        }
      }
    })
}

/**
 * List every regular inbox file of every lifecycle status.
 *
 * `HR3-012`: the listing read `queue` alone, so an operator who wanted to see
 * an active, canceled, or completed item had to read the directories
 * themselves. Statuses are listed in lifecycle order and newest-first inside
 * one status, which keeps the queued items at the head of the table in the
 * order they already had.
 */
export function listInbox(root: string): InboxItem[] {
  const knownRunIds = loadKnownRunIds(root)
  const items: InboxItem[] = []

  for (const status of INBOX_WORK_STATUSES) {
    const entries = listInboxStatus(root, status, knownRunIds)

    entries.sort((left, right) => {
      const timeDifference = right.mtimeMs - left.mtimeMs

      if (timeDifference !== 0) {
        return timeDifference
      }

      return left.item.file_name.localeCompare(right.item.file_name)
    })

    items.push(...entries.map((entry) => entry.item))
  }

  return items
}

/** Render a tab-separated inbox listing or the empty-list message. */
export function renderInbox(items: InboxItem[]): string {
  if (items.length === 0) {
    return 'Inbox is empty.\n'
  }

  const lines = ['STATUS\tFILE\tTITLE\tMODIFIED\tRUN\tREASON']

  for (const item of items) {
    lines.push(
      `${item.status}\t${item.file_name}\t${item.title}\t${item.modified_at}\t${item.run_id ?? '-'}\t${item.reason ?? '-'}`,
    )
  }

  return `${lines.join('\n')}\n`
}

/** Relative inbox directories (queue, active, canceled, complete, archive) whose file names the temporal-name checks scan. */
export function inboxTemporalScanDirectories(): string[] {
  return [
    statusDirectoryRelative('queue'),
    statusDirectoryRelative('active'),
    statusDirectoryRelative('canceled'),
    statusDirectoryRelative('complete'),
    statusDirectoryRelative('archive'),
  ]
}
