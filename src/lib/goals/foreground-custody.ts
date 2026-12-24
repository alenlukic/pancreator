import { mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs'
import path from 'node:path'
import { invariant, PanError } from '../errors.js'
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

  return withWorkspaceLock(roots.state_root, roots.workspace_root, (hold) =>
    work(roots.state_root, hold),
  )
}

/** The admission mutex alone, for a workspace that may no longer exist. */
export function withWorkspaceLock<T>(
  stateRoot: string,
  workspace: string,
  work: (hold: () => void) => T,
): T {
  ensureDir(stateRoot)
  const lock = path.join(stateRoot, `direct-${sha256(workspace)}.lock`)

  try {
    mkdirSync(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }

    throw new PanError(
      `Another pan command holds this workspace through ${lock}. ` +
        'Retry when it ends. When none runs, an interrupted check left it: ' +
        'confirm that no process still writes here, then remove the directory.',
      { code: 'GOAL_WORKSPACE_LOCKED' },
    )
  }

  let held = false

  try {
    return work(() => {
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
      `Workspace is occupied by foreground goal ${id}; complete or cancel it first with pan goal finish or pan goal cancel`,
      { code: 'GOAL_WORKSPACE_OCCUPIED' },
    )
  }
}
