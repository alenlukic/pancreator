import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type {
  AgenticAdjudication,
  CandidateAssessment,
} from './adjudication.js'
import type { CandidatePreview, ClosureRecord } from './closure.js'
import type { Facility } from './inventory.js'
import type { OrphanFinding } from './orphans.js'
import type { FacilityUsage, UsageScanSources } from './usage/model.js'
import { invariant } from '../errors.js'
import { fileExists, readJson } from '../io.js'

const SESSION_ID_PATTERN = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/u

export const DEBLOAT_ROOT = 'runtime/debloat'

export interface DebloatSessionPaths {
  sessionId: string
  /** Repo-relative session directory. */
  relative: string
  directory: string
  candidates: string
  report: string
  adjudication: string
  selection: string
  closure: string
  verification: string
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

/**
 * Session identity, shaped like the debloat worktree name so an operator
 * reading a report can tell at a glance which run produced it.
 */
export function newSessionId(now = new Date()): string {
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1, 2)}` +
    `${pad(now.getUTCDate(), 2)}-${pad(now.getUTCHours(), 2)}` +
    `${pad(now.getUTCMinutes(), 2)}${pad(now.getUTCSeconds(), 2)}`

  return `${stamp}-${randomUUID().replace(/-/gu, '').slice(0, 6)}`
}

/**
 * Absolute and repository-relative paths of every artifact in one debloat
 * session directory. Creates nothing. Throws `DEBLOAT_SESSION_INVALID` when
 * the session id does not match the session id pattern.
 */
export function sessionPaths(
  root: string,
  sessionId: string,
): DebloatSessionPaths {
  invariant(
    SESSION_ID_PATTERN.test(sessionId),
    `Invalid debloat session id: ${sessionId}`,
    { code: 'DEBLOAT_SESSION_INVALID' },
  )

  const relative = `${DEBLOAT_ROOT}/${sessionId}`
  const directory = path.join(root, DEBLOAT_ROOT, sessionId)

  return {
    sessionId,
    relative,
    directory,
    candidates: path.join(directory, 'candidates.json'),
    report: path.join(directory, 'report.md'),
    adjudication: path.join(directory, 'adjudication.json'),
    selection: path.join(directory, 'selection.json'),
    closure: path.join(directory, 'closure.json'),
    verification: path.join(directory, 'verification.json'),
  }
}

/**
 * Read one session artifact, refusing a missing one with the command that
 * produces it. A debloat step that runs out of order is a sequencing mistake
 * rather than a corrupt session, so the refusal names the next action.
 */
export function readSessionArtifact<T>(
  absolute: string,
  producedBy: string,
): T {
  invariant(
    fileExists(absolute),
    `Missing ${path.basename(absolute)}. Run \`${producedBy}\` first.`,
    { code: 'DEBLOAT_SESSION_INCOMPLETE' },
  )

  return readJson(absolute) as T
}

export interface DebloatScanRecord {
  schema_version: 1
  session_id: string
  generated_at: string
  window_days: number
  window_start: string
  workspace: { path: string; worktree: string | null }
  sources: UsageScanSources
  facilities: Facility[]
  usage: FacilityUsage[]
  /** Removable facility ids with no evidence in the window, sorted. */
  candidates: string[]
  candidate_assessments: CandidateAssessment[]
  previews: CandidatePreview[]
  orphan_findings: OrphanFinding[]
  /** Unused ids the protected set withholds from removal, sorted. */
  protected_candidates: string[]
}

export interface DebloatAdjudicationRecord {
  schema_version: 1
  session_id: string
  adjudications: AgenticAdjudication[]
}

export interface DebloatSelectionRecord {
  schema_version: 1
  session_id: string
  recorded_at: string
  /** Operator-chosen facility ids, sorted. Never broadened by an agent. */
  selected: string[]
}

export interface DebloatVerificationRecord {
  schema_version: 1
  session_id: string
  verified_at: string
  status: 'clean' | 'incomplete'
  /** Removal paths that still exist in the workspace. */
  surviving_paths: string[]
  /** Files that still name a removed facility, with the reference. */
  dangling_references: Array<{ path: string; references: string[] }>
  /** Freed paths or symbols that still survive. */
  surviving_freed: Array<{ path: string; symbol?: string }>
}

/**
 * Reads the session's scan record (candidates and assessments). Throws
 * `DEBLOAT_SESSION_INCOMPLETE`, naming the scan command, when the scan has
 * not run.
 */
export function readScanRecord(paths: DebloatSessionPaths): DebloatScanRecord {
  return readSessionArtifact<DebloatScanRecord>(
    paths.candidates,
    `pan debloat scan --days 30`,
  )
}

/**
 * Reads the session's agentic adjudication record, or returns an empty record
 * when none has been written yet.
 */
export function readAdjudicationRecord(
  paths: DebloatSessionPaths,
): DebloatAdjudicationRecord {
  if (!fileExists(paths.adjudication)) {
    return {
      schema_version: 1,
      session_id: paths.sessionId,
      adjudications: [],
    }
  }

  return readSessionArtifact<DebloatAdjudicationRecord>(
    paths.adjudication,
    `pan debloat adjudicate --session ${paths.sessionId} --facility <id>`,
  )
}

/**
 * Reads the operator's recorded facility selection for the session. Throws
 * `DEBLOAT_SESSION_INCOMPLETE` when nothing has been selected yet.
 */
export function readSelectionRecord(
  paths: DebloatSessionPaths,
): DebloatSelectionRecord {
  return readSessionArtifact<DebloatSelectionRecord>(
    paths.selection,
    `pan debloat select --session ${paths.sessionId} --facility <id>`,
  )
}

/**
 * Reads the session's removal closure computed by the impact step. Throws
 * `DEBLOAT_SESSION_INCOMPLETE` when impact has not run.
 */
export function readClosureRecord(paths: DebloatSessionPaths): ClosureRecord {
  return readSessionArtifact<ClosureRecord>(
    paths.closure,
    `pan debloat impact --session ${paths.sessionId}`,
  )
}
