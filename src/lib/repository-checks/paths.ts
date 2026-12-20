import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileExists } from '../io.js'
import { gitCommonDir, gitToplevel } from '../git/core.js'
import { invariant } from '../errors.js'
import {
  configuredWorkspaceRoot,
  isSelfDevelopmentInstallation,
} from '../project-config.js'

/** Absolute path of this installation's `runtime/repository-checks.json`, whether or not it exists. */
export function repositoryChecksPath(root: string): string {
  return path.join(root, 'runtime', 'repository-checks.json')
}

/** A linked Git worktree carries a `.git` file that names its gitdir. */
function isLinkedWorktree(root: string): boolean {
  try {
    return statSync(path.join(root, '.git')).isFile()
  } catch {
    return false
  }
}

/** `<installation>/worktrees/...` and legacy paths resolve to the installation root. */
function owningInstallationRoot(root: string): string | null {
  // The path alone is not enough: a test fixture under a worktree's
  // runtime/tmp/tests.noindex/ also has a `worktrees` segment, and must not read the
  // installation's configuration in place of its own.
  if (!isLinkedWorktree(root)) {
    return null
  }

  const segments = path.resolve(root).split(path.sep)
  const index = segments.lastIndexOf('worktrees')

  if (index <= 0) {
    return null
  }

  const owner =
    segments
      .slice(0, segments[index - 1] === 'runtime' ? index - 1 : index)
      .join(path.sep) || path.sep
  return sameWorkspaceRepository(owner, root) ? owner : null
}

/**
 * The repository-check configuration file to read: this installation's
 * runtime file when present, else the owning installation's file for a
 * harness-managed linked worktree, else the self-development template in a
 * self-development checkout. A target without any file resolves to its own
 * (missing) runtime path.
 */
export function repositoryChecksSourcePath(
  root: string,
  workspace?: string,
): string {
  const evalPath = workspace && evalRepositoryChecksPath(root, workspace)

  if (evalPath) {
    return evalPath
  }

  const runtimePath = repositoryChecksPath(root)

  if (fileExists(runtimePath)) {
    return runtimePath
  }

  // The runtime configuration is untracked per-installation state, so a git
  // worktree never carries it. A harness-managed worktree resolves the owning
  // installation's file instead of silently weakening the suite through the
  // template fallback.
  const installationRoot = owningInstallationRoot(root)

  if (installationRoot) {
    const installationPath = repositoryChecksPath(installationRoot)

    if (fileExists(installationPath)) {
      return installationPath
    }
  }

  if (!isSelfDevelopmentInstallation(root)) {
    return runtimePath
  }

  return path.join(
    root,
    'library',
    'templates',
    'repository-checks.self-development.json',
  )
}

/** Exact configured directory, or another checkout of the same Git repository.
 * A nested independent repository (or a subdirectory) is not that checkout. */
export function sameWorkspaceRepository(
  configured: string,
  candidate: string,
): boolean {
  try {
    const expected = realpathSync(configured)
    const actual = realpathSync(candidate)

    if (expected === actual) {
      return true
    }
    return (
      realpathSync(gitToplevel(expected)) === expected &&
      realpathSync(gitToplevel(actual)) === actual &&
      gitCommonDir(expected) === gitCommonDir(actual)
    )
  } catch {
    return false
  }
}

/** Eval authority is emitted by the harness outside the independently writable
 * fixture. A foreign repository cannot opt itself in with an internal file. */
function evalRepositoryChecksPath(
  root: string,
  workspace: string,
): string | null {
  const evals = path.join(root, 'runtime/logs/evals')
  const absolute = path.resolve(root, workspace)

  if (
    !/^[^/]+\/workspace$/u.test(
      path.relative(evals, absolute).split(path.sep).join('/'),
    )
  ) {
    return null
  }

  const manifest = path.join(path.dirname(absolute), 'repository-checks.json')

  try {
    if (
      realpathSync(absolute) !== absolute ||
      realpathSync(manifest) !== manifest
    ) {
      return null
    }

    return fileExists(manifest) ? manifest : null
  } catch {
    return null
  }
}

/** The installation owns its declared repository, including linked worktrees.
 * Do not apply setup or check commands from a different repository. */
export function assertRepositoryCheckWorkspace(
  root: string,
  workspace: string,
): void {
  const configured = path.resolve(root, configuredWorkspaceRoot(root))
  invariant(
    sameWorkspaceRepository(configured, workspace) ||
      !!evalRepositoryChecksPath(root, workspace),
    `Repository-check configuration belongs to ${configured}, not ${workspace}. ` +
      'Install/configure Pancreator for the target repository and start the run from that installation.',
    { code: 'REPOSITORY_CHECK_WORKSPACE_MISMATCH' },
  )
}
