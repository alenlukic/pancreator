import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { ensureDir, sha256 } from '../io.js'
import { goalReceipt, receiptCurrent } from '../goals/inputs.js'
import { readSupervision } from '../supervision/store.js'
import type { GoalReceipt } from '../goals/types.js'

/** A parent's observation is not the worker's claim. Never modify the original
 * report or treat a missing read as an attestation. The caller authenticates
 * the parent and supplies independently captured workspace evidence. */
export function recordContributionCorrection(
  stateRoot: string,
  workspace: string,
  attemptId: string,
  parentId: string,
  original: GoalReceipt,
  delta: GoalReceipt,
  omittedPaths: string[],
  missingReads: string[],
) {
  const attempt = readSupervision(stateRoot, workspace).attempts.find(
    (a) => a.binding.attemptId === attemptId,
  )
  invariant(
    attempt?.binding.delegation &&
      attempt.binding.parentId === parentId &&
      attempt.reconciliation &&
      !attempt.reconciliation.cancelled &&
      receiptCurrent(original) &&
      receiptCurrent(delta) &&
      original.path !== delta.path &&
      (omittedPaths.length || missingReads.length),
    'Current attributed contribution and delta required',
  )
  const correction = {
    format: 'pancreator-contribution-correction',
    version: 1,
    binding: attempt.binding,
    parentId,
    original,
    delta,
    omittedPaths,
    missingReads,
    disposition: 'return_to_author',
  }
  const dir = path.join(stateRoot, 'contribution-corrections')
  ensureDir(dir)
  const file = path.join(dir, `${sha256(correction)}.json`)
  const bytes = JSON.stringify(correction, null, 2) + '\n'

  try {
    writeFileSync(file, bytes, { flag: 'wx' })
  } catch (error) {
    invariant(
      readFileSync(file, 'utf8') === bytes,
      'Conflicting correction receipt; preserve and reconcile',
    )
  }
  return goalReceipt(file)
}
