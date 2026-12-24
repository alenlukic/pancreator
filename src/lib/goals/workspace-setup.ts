/**
 * What a goal's worktree lacks before its checks can run. A workflow run
 * provisions its worktree. A goal only reports the gap: an installation can
 * take minutes, and many goals need none of it before they finish.
 */

import { worktreesConfig } from '../project-config.js'
import { loadRepositoryChecks } from '../repository-checks/config.js'
import { missingDependencies, worktreeReadiness } from '../worktrees.js'

export interface GoalWorkspaceSetup {
  /** Worktree-relative paths that the target checkout has or declares. */
  missing: string[]
  /** The target's own setup commands, to run in the worktree. */
  commands: string[]
}

/** The setup a worktree still needs, or null when nothing is missing. */
export function goalWorkspaceSetup(
  root: string,
  workspace: string,
): GoalWorkspaceSetup | null {
  const readiness = worktreeReadiness(root, workspace)
  // Match workflow provisioning. An optional dependency in the main checkout
  // need not be an output of the worktree's declared setup.
  const declaredPaths = readiness.declared_setup_paths.length > 0
  const missing = [
    ...new Set([
      ...readiness.gaps.map((gap) => gap.path),
      ...(declaredPaths ? [] : missingDependencies(root, workspace)),
    ]),
  ].sort()

  if (missing.length === 0) {
    return null
  }

  const worktreeSetup = worktreesConfig(root).setup
  if (declaredPaths && worktreeSetup.length > 0) {
    return { missing, commands: worktreeSetup }
  }

  const declared = loadRepositoryChecks(root, workspace).setup ?? []
  return { missing, commands: declared.length > 0 ? declared : worktreeSetup }
}
