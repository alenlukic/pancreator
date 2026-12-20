import { mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { ensureDir, fileExists, sha256 } from '../io.js'
import { resolveRoots } from '../workspace/roots.js'
import { replayGoal } from './model.js'
import { readGoal } from './store.js'

/** Shared admission mutex for the foreground and legacy engines. A lost
 * admission owner leaves the lock in place for explicit reconciliation. */
export function withGoalAdmission<T>(
  root: string,
  workspace: string,
  work: (stateRoot: string, hold: () => void) => T,
): T {
  const roots = resolveRoots({
    installation_root: root,
    workspace_root: workspace,
  })
  ensureDir(roots.state_root)
  const lock = path.join(
    roots.state_root,
    `direct-${sha256(roots.workspace_root)}.lock`,
  )
  mkdirSync(lock)
  let held = false

  try {
    return work(roots.state_root, () => {
      held = true
    })
  } finally {
    if (!held) {
      rmdirSync(lock)
    }
  }
}

export function assertNoForegroundGoal(
  stateRoot: string,
  workspace: string,
  except?: string,
): void {
  const dir = path.join(stateRoot, 'goals')

  if (!fileExists(dir)) {
    return
  }

  const canonical = realpathSync(workspace)

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue
    }

    const id = entry.name.slice(0, -5)

    if (id === except) {
      continue
    }

    const view = replayGoal(readGoal(stateRoot, id))
    invariant(
      !(
        view.foreground &&
        view.snapshot.workspaceRoot === canonical &&
        ['active', 'paused'].includes(view.foregroundState ?? '')
      ),
      `Workspace is occupied by foreground goal ${id}; complete or cancel it first`,
      { code: 'GOAL_WORKSPACE_OCCUPIED' },
    )
  }
}
