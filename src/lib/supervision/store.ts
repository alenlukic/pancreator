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

/** A partial release record must never free workspace custody on restart.
 * Check historical links without requiring archived files to remain online. */
function validReconciliation(attempt: Attempt): boolean {
  const proof = attempt.reconciliation

  if (proof === undefined) {
    return true
  }

  if (
    !proof ||
    typeof proof.parentId !== 'string' ||
    !proof.parentId.trim() ||
    !Number.isSafeInteger(proof.at) ||
    typeof proof.reason !== 'string' ||
    !proof.reason.trim() ||
    proof.snapshot?.workspaceRoot !== attempt.binding.workspace ||
    typeof proof.receipt?.path !== 'string' ||
    !proof.receipt.path ||
    !/^[a-f0-9]{64}$/u.test(proof.receipt.digest)
  ) {
    return false
  }

  if (proof.cancelled === true) {
    return (
      !!attempt.binding.delegation &&
      attempt.dispatchStartedAt === undefined &&
      !attempt.launch &&
      attempt.observations.length === 0 &&
      proof.observationId === undefined
    )
  }

  const last = attempt.observations.at(-1)
  const fact = last?.fact
  return (
    proof.cancelled === undefined &&
    attempt.dispatchStartedAt !== undefined &&
    !!last &&
    !last.blocker &&
    !!fact &&
    last.id === proof.observationId &&
    ['exited', 'excluded'].includes(fact.execution) &&
    fact.writers === 'excluded' &&
    fact.output === 'drained' &&
    fact.audit === 'final' &&
    attempt.acknowledgments.some(
      (a) => a.observationId === last.id && a.parentId === proof.parentId,
    ) &&
    attempt.followUps.some(
      (a) => a.observationId === last.id && a.parentId === proof.parentId,
    )
  )
}

export function readSupervision(
  stateRoot: string,
  workspace: string,
): SupervisionRecord {
  const file = locator(stateRoot, workspace)

  if (!fileExists(file)) {
    return {
      format: 'pancreator-supervision',
      version: 1,
      workspace,
      revision: 0,
      attempts: [],
    }
  }

  const record = readJson(file) as SupervisionRecord
  invariant(
    record?.format === 'pancreator-supervision' &&
      (record.version === 1 || record.version === 2) &&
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
        validReconciliation(attempt) &&
        (record.version === 2 ||
          (!attempt.binding.delegation &&
            (i === record.attempts.length - 1 || !!attempt.reconciliation))) &&
        (!attempt.binding.delegation?.parentAttemptId ||
          record.attempts
            .slice(0, i)
            .some(
              (parent) =>
                parent.binding.attemptId ===
                  attempt.binding.delegation?.parentAttemptId &&
                parent.binding.workerId === attempt.binding.parentId &&
                parent.binding.goalId === attempt.binding.goalId &&
                !!parent.binding.delegation &&
                parent.binding.delegation.depth + 1 ===
                  attempt.binding.delegation?.depth &&
                (!parent.reconciliation || !!attempt.reconciliation),
            )),
      'Invalid supervision history; preserve reservation',
    )
    ids.add(attempt.binding.attemptId)
  }

  const active = record.attempts.filter((attempt) => !attempt.reconciliation)
  invariant(
    active.length <= 1 ||
      (record.version === 2 &&
        active.every(
          (a) =>
            a.binding.delegation &&
            !a.binding.writePaths.length &&
            a.binding.goalId === active[0]?.binding.goalId &&
            active.length <= a.binding.delegation.maxConcurrent,
        ) &&
        active.filter((a) => !a.binding.delegation?.parentAttemptId).length ===
          1),
    'Conflicting supervision custody; preserve and reconcile',
  )
  return record
}

export function activeAttempt(record: SupervisionRecord): Attempt | undefined {
  return record.attempts.find((attempt) => !attempt.reconciliation)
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
