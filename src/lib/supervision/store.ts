/** Controller-owned, workspace-scoped reservation. Never delete stale locks automatically. */
import { mkdirSync, realpathSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import {
  ensureDir,
  fileExists,
  readJson,
  sha256,
  writeJsonAtomic,
} from '../io.js'
import type { Attempt, SupervisionRecord } from './types.js'

function locator(stateRoot: string, workspace: string): string {
  return path.join(stateRoot, 'supervision', `${sha256(workspace)}.json`)
}

export function readSupervision(
  stateRoot: string,
  workspace: string,
): SupervisionRecord {
  const file = locator(stateRoot, workspace)
  if (!fileExists(file))
    return {
      format: 'pancreator-supervision',
      version: 1,
      workspace,
      revision: 0,
      attempts: [],
    }
  const record = readJson(file) as SupervisionRecord
  invariant(
    record?.format === 'pancreator-supervision' &&
      record.version === 1 &&
      record.workspace === workspace &&
      Number.isSafeInteger(record.revision) &&
      record.revision > 0 &&
      Array.isArray(record.attempts) &&
      record.attempts.length > 0,
    'Unknown or invalid supervision record; preserve and reconcile',
  )
  const ids = new Set<string>()
  for (const [i, attempt] of record.attempts.entries()) {
    invariant(
      attempt?.binding?.workspace === workspace &&
        typeof attempt.binding.attemptId === 'string' &&
        !ids.has(attempt.binding.attemptId) &&
        Array.isArray(attempt.observations) &&
        Array.isArray(attempt.acknowledgments) &&
        Array.isArray(attempt.followUps) &&
        (i === record.attempts.length - 1 || !!attempt.reconciliation),
      'Invalid supervision history; preserve reservation',
    )
    ids.add(attempt.binding.attemptId)
  }
  return record
}

export function activeAttempt(record: SupervisionRecord): Attempt | undefined {
  const latest = record.attempts.at(-1)
  return latest && !latest.reconciliation ? latest : undefined
}

/** Share Phase D's lock so a direct effect cannot race a supervision reservation.
 * A crash during a transaction blocks both routes until trusted reconciliation. */
export function updateSupervision<T>(
  stateRoot: string,
  workspace: string,
  update: (record: SupervisionRecord) => T,
): T {
  invariant(
    realpathSync(workspace) === workspace,
    'Noncanonical supervision workspace',
  )
  ensureDir(stateRoot)
  const lock = path.join(stateRoot, `direct-${sha256(workspace)}.lock`)
  mkdirSync(lock)
  try {
    const record = readSupervision(stateRoot, workspace)
    const result = update(record)
    record.revision++
    writeJsonAtomic(locator(stateRoot, workspace), record)
    return result
  } finally {
    rmdirSync(lock)
  }
}
