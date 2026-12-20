import { readFileSync, realpathSync } from 'node:fs'
import { invariant } from '../errors.js'
import { gitWorkspaceSnapshot } from '../git.js'
import { gitToplevel } from '../git/core.js'
import { sha256 } from '../io.js'
import {
  assertRepositoryCheckWorkspace,
  repositoryChecksSourcePath,
} from '../repository-checks/paths.js'
import type { GoalReceipt, GoalSnapshot } from './types.js'
import { evaluateGoal, replayGoal } from './model.js'
import type { GoalRecord } from './types.js'

/** Capture the actual selected workspace and check config, plus explicit parent,
 * contract, or ignored input files from the trusted adapter. A non-Git or
 * unreadable input cannot manufacture a cacheable snapshot. */
export function captureGoalSnapshot(
  installationRoot: string,
  workspaceRoot: string,
  workspaceId: string,
  inputFiles: Record<string, string> = {},
): GoalSnapshot {
  const root = realpathSync(workspaceRoot)
  assertRepositoryCheckWorkspace(installationRoot, root)
  invariant(
    realpathSync(gitToplevel(root)) === root,
    'Goal workspace must be the selected Git root',
    { code: 'GOAL_WORKSPACE_MISMATCH' },
  )
  const snapshot = gitWorkspaceSnapshot(root)
  invariant(
    snapshot.kind === 'git' && snapshot.head,
    'Goal snapshot is uncacheable',
    { code: 'GOAL_INPUT_UNCACHEABLE' },
  )
  const files = {
    ...inputFiles,
    repositoryChecks: repositoryChecksSourcePath(installationRoot, root),
  }
  const captureInputs = () =>
    Object.fromEntries(
      Object.entries(files).map(([key, file]) => [
        key,
        key === 'repositoryChecks'
          ? sha256(readFileSync(file))
          : sha256({
              path: realpathSync(file),
              digest: sha256(readFileSync(file)),
            }),
      ]),
    )
  const inputs = captureInputs()
  const after = gitWorkspaceSnapshot(root)
  invariant(
    after.head === snapshot.head &&
      after.fingerprint === snapshot.fingerprint &&
      sha256(captureInputs()) === sha256(inputs),
    'Workspace moved during goal snapshot capture',
    { code: 'GOAL_INPUT_MOVED' },
  )
  return {
    workspaceId,
    workspaceRoot: root,
    revision: snapshot.head,
    fingerprint: snapshot.fingerprint,
    inputs,
  }
}

/** A receipt is a reference to actual immutable bytes, not a copy of a report. */
export function goalReceipt(file: string): GoalReceipt {
  const absolute = realpathSync(file)
  return { path: absolute, digest: sha256(readFileSync(absolute)) }
}

export function receiptCurrent(receipt: GoalReceipt): boolean {
  try {
    return goalReceipt(receipt.path).digest === receipt.digest
  } catch {
    return false
  }
}

/** At acceptance/resume, use a freshly captured snapshot. Missing/changed
 * receipt bytes cannot support acceptance even when the journal claims pass. */
export function assessGoal(record: GoalRecord, current: GoalSnapshot) {
  const view = replayGoal(record)
  invariant(
    view.snapshot.workspaceId === current.workspaceId &&
      view.snapshot.workspaceRoot === current.workspaceRoot,
    'Goal is bound to a different workspace',
    { code: 'GOAL_WORKSPACE_MISMATCH' },
  )
  const staleSnapshot = sha256(view.snapshot) !== sha256(current)
  view.snapshot = current
  const missingReceipts: string[] = []

  for (const [id, entry] of view.evidence) {
    const { fact } = entry

    if (
      !receiptCurrent(fact.receipt) ||
      (fact.supportingReceipts ?? []).some(
        (receipt) => !receiptCurrent(receipt),
      )
    ) {
      missingReceipts.push(id)
      // Keep the historical fact, but withhold its ability to close proof or
      // supersede another report in this ephemeral assessment.
      view.evidence.set(id, {
        ...entry,
        fact: {
          ...fact,
          result: 'gap',
          coverageComplete: false,
          corrects: undefined,
        },
      })
    }
  }

  for (const [id, { fact }] of view.findings) {
    if (!receiptCurrent(fact.receipt)) {
      missingReceipts.push(`finding:${id}`)
    }
  }

  const result = evaluateGoal(view)
  const accepted =
    !staleSnapshot && missingReceipts.length === 0 && result.accepted
  return {
    ...result,
    accepted,
    recordedAcceptance:
      accepted && view.acceptance?.expectedRevision === view.revision - 1
        ? view.acceptance.id
        : null,
    staleSnapshot,
    missingReceipts,
  }
}

/** A passing command without durable matching proof is a gap, not a defect. */
export function classifyCheckReceipt(
  before: GoalSnapshot | null,
  after: GoalSnapshot | null,
  receipt: GoalReceipt | null,
): 'current' | 'uncacheable' | 'workspace_moved' | 'receipt_missing' {
  if (!before || !after) {
    return 'uncacheable'
  }

  if (sha256(before) !== sha256(after)) {
    return 'workspace_moved'
  }

  return receipt && receiptCurrent(receipt) ? 'current' : 'receipt_missing'
}
