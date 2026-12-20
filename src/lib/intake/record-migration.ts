import { existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { readJson, toRepoRelative, writeJsonAtomic } from '../io.js'
import { intakeRecordPath, type IntakeRecord } from './record.js'

/** Plan before renaming the request; never overwrite an unrelated classification.
 * Only the stem-indexed record moves. Augmented inputs keep their original
 * paths and bytes, because immutable invocation history may still cite them.
 */
export function planIntakeRecordRename(
  root: string,
  source: string,
  target: string,
) {
  const from = intakeRecordPath(root, source)
  const to = intakeRecordPath(root, target)

  if (from === to) {
    return null
  }

  invariant(
    !existsSync(to),
    `Intake classification target already exists: ${to}`,
    {
      code: 'MIGRATION_COLLISION',
    },
  )

  if (!existsSync(from)) {
    return null
  }

  const record = readJson(from) as IntakeRecord
  invariant(
    path.basename(record.request) === path.basename(source),
    `Intake classification does not identify ${source}: ${from}`,
    { code: 'INVALID_INTAKE_RECORD' },
  )
  return {
    from,
    to,
    record: { ...record, request: toRepoRelative(root, target) },
  }
}

export function applyIntakeRecordRename(
  plan: NonNullable<ReturnType<typeof planIntakeRecordRename>>,
): void {
  mkdirSync(path.dirname(plan.to), { recursive: true })
  renameSync(plan.from, plan.to)
  writeJsonAtomic(plan.to, plan.record)
}
