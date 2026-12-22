import { mkdirSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import {
  ensureDir,
  fileExists,
  readJson,
  sha256,
  writeJsonAtomic,
} from '../io.js'
import { replayGoal } from './model.js'
import { assessGoal } from './inputs.js'
import type { GoalEvent, GoalRecord } from './types.js'

export function goalPath(stateRoot: string, id: string): string {
  invariant(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(id), 'Invalid goal ID', {
    code: 'INVALID_GOAL_ID',
  })
  return path.join(stateRoot, 'goals', `${id}.json`)
}

/** Unknown versions and malformed histories fail closed, without a write. */
export function readGoal(stateRoot: string, id: string): GoalRecord {
  const record = readJson(goalPath(stateRoot, id)) as GoalRecord
  invariant(record.id === id, 'Goal identity does not match locator', {
    code: 'INVALID_GOAL_ID',
  })
  replayGoal(record)
  return record
}

/** Atomic compare-and-append, including multi-finding report batches.
 * An interrupted writer leaves a reservation; do not guess that it is dead.
 * The operator must reconcile it before clearing the lock. No stale-lock race.
 * Callers must use the canonical installation state root and trusted actors.
 */
export function appendGoalEvents(
  stateRoot: string,
  id: string,
  events: GoalEvent[],
): GoalRecord {
  const file = goalPath(stateRoot, id)
  ensureDir(path.dirname(file))
  const lock = `${file}.lock`

  try {
    mkdirSync(lock)
  } catch (error) {
    throw new Error(
      `Cannot acquire goal reservation ${lock}; reconcile the writer before retrying`,
      { cause: error },
    )
  }

  try {
    const record: GoalRecord = fileExists(file)
      ? readGoal(stateRoot, id)
      : {
          format: 'pancreator-goal',
          formatVersion:
            events[0]?.change.type === 'create'
              ? events[0].change.foreground
                ? 4
                : events[0].change.routedPilot
                  ? 3
                  : events[0].change.directPilot
                    ? 2
                    : 1
              : 1,
          id,
          events: [],
        }
    let changed = false

    for (const event of events) {
      const existing = record.events.find((e) => e.id === event.id)

      if (existing) {
        invariant(
          sha256(existing) === sha256(event),
          `Conflicting replay of ${event.id}`,
          { code: 'GOAL_REPLAY_CONFLICT' },
        )
        continue
      }

      invariant(
        event.expectedRevision === record.events.length,
        `Stale goal revision: expected ${record.events.length}, got ${event.expectedRevision}`,
        { code: 'STALE_GOAL_REVISION' },
      )

      if (event.change.type === 'accept') {
        invariant(
          assessGoal(record, event.change.snapshot).accepted,
          'Cannot accept without current receipt bytes and criterion proof',
          { code: 'GOAL_PROOF_INCOMPLETE' },
        )
      }

      record.events.push(event)
      changed = true
    }

    replayGoal(record)

    if (changed) {
      writeJsonAtomic(file, record)
    }

    return record
  } finally {
    rmdirSync(lock)
  }
}
