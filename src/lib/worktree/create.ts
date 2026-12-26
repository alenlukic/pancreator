/**
 * Worktree creation and adoption, listing, and workspace resolution by
 * worktree name or path.
 */

import path from 'node:path'

import { syncTargetWorktreeProjection } from './projection.js'
import { invariant } from '../errors.js'
import {
  gitBranchNameIsValid,
  gitCurrentBranch,
  gitDefaultBranch,
  gitSwitchBranch,
} from '../git/branches.js'
import {
  gitHead,
  gitRevParse,
  gitBranchExists,
  gitCommonDir,
  runGit,
} from '../git/core.js'
import {
  gitWorktreeAddOnBranch,
  gitWorktreeIsDirty,
  gitWorktreeForBranch,
} from '../git/worktree-merge.js'
import {
  withOperationMutex,
  resolveInside,
  fileExists,
  toRepoRelative,
  ensureDir,
} from '../io.js'
import {
  isSelfDevelopmentInstallation,
  worktreesConfig,
} from '../project-config.js'
import { runSetupCommands } from '../setup-commands.js'
import { now } from '../state.js'
import {
  workspaceCleanliness,
  cleanTreeRefusal,
} from '../workspace-attribution.js'
import {
  copyPlannedLocalFiles,
  fillLocalFiles,
  planLocalFiles,
} from './local-files.js'
import {
  carryAttributedInputs,
  handoffSelfDevelopmentLocalConfig,
  isWorktreeName,
  newWorktreeRoot,
  syncSelfDevelopmentWorktreeProjection,
  worktreeMutexPath,
  type CreateWorktreeOptions,
  type CreatedWorktree,
  type ListedWorktree,
  type ResolvedWorktree,
  type WorktreeIndex,
  type WorktreeRecord,
} from './store.js'
import {
  absoluteWorktreePath,
  isPresent,
  persistWorktreeIndex,
  readWorktreeIndex,
  recordByName,
  recordRepositoryRoot,
  registeredWorktreePaths,
  resolveRecordRepository,
  resolveRepositoryRoot,
  workspaceRepositoryRoot,
} from './registry.js'

/**
 * Resolve the start point of a new worktree.
 *
 * An indexed worktree name wins over an identically named revision, because
 * the operator named something the harness itself created. An omitted source
 * means the branch the main checkout currently holds.
 */
function sourceCommit(
  root: string,
  repositoryRoot: string,
  index: WorktreeIndex,
  from: string | null | undefined,
): string {
  if (!from) {
    const head = gitHead(repositoryRoot)

    invariant(head, 'The workspace repository has no commit to branch from.', {
      code: 'WORKTREE_SOURCE_NOT_FOUND',
    })

    return head
  }

  const indexed = index.worktrees.find((entry) => entry.name === from)

  if (indexed) {
    const indexedPath = absoluteWorktreePath(root, indexed)

    invariant(
      isPresent(registeredWorktreePaths(repositoryRoot), indexedPath),
      `Indexed worktree '${from}' is not registered with Git.`,
      { code: 'WORKTREE_NOT_REGISTERED' },
    )

    const head = gitHead(indexedPath)

    invariant(head, `Indexed worktree '${from}' has no readable HEAD commit.`, {
      code: 'WORKTREE_SOURCE_NOT_FOUND',
    })

    return head
  }

  return gitRevParse(repositoryRoot, from)
}

/**
 * Under the worktree index mutex, add a Git worktree on a new branch named
 * after it (from `from` or the repository HEAD), or adopt an existing
 * registered checkout already on that branch. Records it in the index before
 * handing off local configuration, carrying attributed inputs, copying
 * untracked local files such as `.env`, and running the configured setup
 * commands. Throws `PanError` `INVALID_WORKTREE_NAME`, `WORKTREE_EXISTS`,
 * `WORKTREE_PATH_EXISTS`, `WORKTREE_BRANCH_EXISTS`,
 * `WORKTREE_LOCAL_FILE_UNAVAILABLE`, or `WORKTREE_SETUP_FAILED`, among others.
 */
export function createWorktree(
  root: string,
  name: string,
  options: CreateWorktreeOptions = {},
): CreatedWorktree {
  invariant(
    isWorktreeName(name),
    'Worktree names MUST use lowercase words separated by single hyphens.',
    { code: 'INVALID_WORKTREE_NAME' },
  )

  return withOperationMutex(worktreeMutexPath(root), () =>
    addWorktree(root, name, options),
  )
}

/** The caller holds the index mutex. */
function addWorktree(
  root: string,
  name: string,
  options: CreateWorktreeOptions,
): CreatedWorktree {
  const index = readWorktreeIndex(root)

  invariant(
    !index.worktrees.some((entry) => entry.name === name),
    `Worktree '${name}' already exists in the index.`,
    { code: 'WORKTREE_EXISTS' },
  )

  const config = worktreesConfig(root)
  const worktreePath = resolveInside(
    root,
    path.join(newWorktreeRoot(root), name),
  )

  const configuredRepositoryRoot = workspaceRepositoryRoot(root)
  const repositoryRoot = options.repositoryRoot
    ? resolveRepositoryRoot(options.repositoryRoot)
    : configuredRepositoryRoot

  const branch = name

  invariant(
    gitBranchNameIsValid(repositoryRoot, branch),
    `Configured worktree branch is invalid: ${branch}`,
    { code: 'INVALID_WORKTREE_BRANCH' },
  )

  const adoptable = adoptableWorktree(repositoryRoot, worktreePath, branch)

  invariant(
    adoptable || !fileExists(worktreePath),
    `Worktree path already exists: ${toRepoRelative(root, worktreePath)}`,
    { code: 'WORKTREE_PATH_EXISTS' },
  )
  invariant(
    adoptable ||
      !registeredWorktreePaths(repositoryRoot).has(path.resolve(worktreePath)),
    `Git already registers worktree path: ${worktreePath}`,
    { code: 'WORKTREE_PATH_EXISTS' },
  )
  invariant(
    adoptable || !gitBranchExists(repositoryRoot, branch),
    `Worktree branch already exists: ${branch}. Choose another worktree ` +
      'name, or delete that branch yourself first.',
    { code: 'WORKTREE_BRANCH_EXISTS' },
  )

  const adoptedHead = adoptable ? gitHead(worktreePath) : null

  invariant(
    !adoptable || adoptedHead,
    `Worktree '${name}' is registered with Git but has no commit to adopt.`,
    { code: 'WORKTREE_BRANCH_NOT_FOUND' },
  )

  const commit =
    adoptedHead ?? sourceCommit(root, repositoryRoot, index, options.from)

  // Checked before Git creates anything, so an unreadable file leaves no
  // half-made worktree behind.
  const localFilePlan = planLocalFiles(
    root,
    repositoryRoot,
    adoptable ? worktreePath : undefined,
  )

  if (!adoptable) {
    ensureDir(path.dirname(worktreePath))
    gitWorktreeAddOnBranch(repositoryRoot, worktreePath, branch, commit)
  }

  const description = options.description?.trim() || name
  const record: WorktreeRecord = {
    name,
    path: toRepoRelative(root, worktreePath),
    branch,
    created_from: commit,
    description,
    created_at: now(),
    ...(adoptable ? { adopted_at: now() } : {}),
    ...(path.resolve(repositoryRoot) !== path.resolve(configuredRepositoryRoot)
      ? { repository_root: repositoryRoot }
      : {}),
  }

  // The index entry is written before the setup commands run, so a failed
  // setup leaves a worktree the operator can inspect and remove through the
  // harness rather than an unrecorded directory.
  persistWorktreeIndex(root, {
    schema_version: 1,
    worktrees: [...index.worktrees, record],
  })
  handoffSelfDevelopmentLocalConfig(root, worktreePath)

  const carriedPaths = carryAttributedInputs(root, worktreePath)
  const localFiles = copyPlannedLocalFiles(localFilePlan, worktreePath)

  runSetupCommands(config.setup, worktreePath, {
    label: `worktree '${name}'`,
    code: 'WORKTREE_SETUP_FAILED',
  })

  if (isSelfDevelopmentInstallation(root)) {
    syncSelfDevelopmentWorktreeProjection(worktreePath)
  } else {
    syncTargetWorktreeProjection(root, worktreePath)
  }

  return {
    ...record,
    carried_paths: carriedPaths,
    copied_local_files: localFiles.copied,
    linked_local_files: localFiles.linked,
    local_file_notices: localFiles.notices,
  }
}

/**
 * Whether an existing path is a worktree the harness can take over.
 *
 * An operator who made a worktree with plain `git worktree add` met the
 * refusal that protects an unrelated path, with no route to the repair. A
 * path Git already registers, on the branch this name maps to, is that
 * operator's worktree and nothing else: indexing it, handing off the local
 * configuration, and running the setup commands is exactly what creation
 * would have produced. Every other existing path still refuses.
 */
function adoptableWorktree(
  repositoryRoot: string,
  worktreePath: string,
  branch: string,
): boolean {
  if (!fileExists(worktreePath)) {
    return false
  }

  if (
    !registeredWorktreePaths(repositoryRoot).has(path.resolve(worktreePath))
  ) {
    return false
  }

  return gitCurrentBranch(worktreePath) === branch
}

/**
 * Every indexed worktree with its live state: whether Git still registers it,
 * whether its record resolves to no repository (orphaned), and, when
 * registered, its HEAD commit and whether it has uncommitted work. Read-only.
 */
export function listWorktrees(
  root: string,
  inspectMerge = false,
): (ListedWorktree & {
  merge_status?: {
    base: string | null
    state: 'merged' | 'unmerged' | 'unavailable'
  }
})[] {
  const registrations = new Map<string, Set<string>>()
  const registeredFor = (repositoryRoot: string): Set<string> => {
    let known = registrations.get(repositoryRoot)

    if (!known) {
      known = fileExists(repositoryRoot)
        ? registeredWorktreePaths(repositoryRoot)
        : new Set<string>()
      registrations.set(repositoryRoot, known)
    }

    return known
  }

  return readWorktreeIndex(root).worktrees.map((record) => {
    const worktreePath = absoluteWorktreePath(root, record)
    const resolved = resolveRecordRepository(root, record)
    const present =
      resolved.repositoryRoot !== null &&
      isPresent(registeredFor(resolved.repositoryRoot), worktreePath)

    const currentCommit = present ? gitHead(worktreePath) : null
    const repository = resolved.repositoryRoot
    const base =
      inspectMerge && repository ? gitDefaultBranch(repository) : null
    const ancestry =
      base && repository && currentCommit
        ? runGit(
            repository,
            [
              'merge-base',
              '--is-ancestor',
              currentCommit,
              `refs/heads/${base}`,
            ],
            { allowFailure: true },
          ).status
        : null

    return {
      ...record,
      registered: present,
      // A record that resolves against no repository is orphaned, which is a
      // different state from a worktree Git no longer registers.
      orphaned: resolved.kind === 'orphaned',
      current_commit: currentCommit,
      dirty: present ? gitWorktreeIsDirty(worktreePath) : null,
      ...(inspectMerge
        ? {
            merge_status: {
              base,
              state:
                ancestry === 0
                  ? ('merged' as const)
                  : ancestry === 1
                    ? ('unmerged' as const)
                    : ('unavailable' as const),
            },
          }
        : {}),
    }
  })
}

/** Workspace path a command targeting the named worktree should use. */
export function resolveWorktreeWorkspace(root: string, name: string): string {
  const host = worktreeIndexHost(root, name)

  if (host !== path.resolve(root)) {
    const relative = resolveWorktreeWorkspace(host, name)
    return path.relative(root, path.resolve(host, relative)) || '.'
  }
  const index = readWorktreeIndex(root)
  const record = recordByName(index, name)
  const repositoryRoot = recordRepositoryRoot(root, record)
  const worktreePath = absoluteWorktreePath(root, record)

  invariant(
    isPresent(registeredWorktreePaths(repositoryRoot), worktreePath),
    `Indexed worktree '${name}' is not registered with Git.`,
    { code: 'WORKTREE_NOT_REGISTERED' },
  )
  const currentBranch = gitCurrentBranch(worktreePath)

  if (currentBranch !== record.branch) {
    invariant(
      gitBranchExists(repositoryRoot, record.branch),
      `Recorded branch does not exist: ${record.branch}`,
      { code: 'WORKTREE_BRANCH_NOT_FOUND' },
    )

    const heldBy = gitWorktreeForBranch(repositoryRoot, record.branch)

    invariant(
      !heldBy || path.resolve(heldBy) === path.resolve(worktreePath),
      `Recorded branch '${record.branch}' is checked out at '${heldBy}'.`,
      { code: 'WORKTREE_BRANCH_HELD' },
    )
    const cleanliness = workspaceCleanliness(root, worktreePath)

    if (!cleanliness.clean) {
      invariant(
        false,
        cleanTreeRefusal(cleanliness, {
          action:
            `Worktree '${name}' is on branch ` +
            `'${currentBranch ?? '(detached)'}' and cannot switch`,
          remedy: `Resolve each path before switching to '${record.branch}'.`,
        }),
        { code: 'WORKTREE_DIRTY_BRANCH_MISMATCH' },
      )
    }

    gitSwitchBranch(worktreePath, record.branch)
  }

  invariant(
    gitCurrentBranch(worktreePath) === record.branch,
    `Indexed worktree '${name}' could not switch to its recorded branch '${record.branch}'.`,
    { code: 'WORKTREE_BRANCH_MISMATCH' },
  )

  // The projection derives from the canonical sources at the checked-out
  // head, and a fast-forward moves that head without changing the branch
  // name. The refresh therefore follows every resolution rather than only a
  // branch switch: it is a render and a compare that writes nothing when the
  // projection already matches.
  if (isSelfDevelopmentInstallation(root)) {
    syncSelfDevelopmentWorktreeProjection(worktreePath)
  } else {
    syncTargetWorktreeProjection(root, worktreePath)
  }

  return record.path
}

/**
 * Worktree a `--worktree <name>` option names, created when the index does
 * not hold it yet. An existing worktree receives the local files it lacks.
 * Run, utility, and standalone surfaces that create or
 * resolve a workspace use this function. Release surfaces use
 * `resolveReleaseWorktree` instead: they name an existing candidate and
 * must not create one.
 */
export function resolveOrCreateWorktree(
  root: string,
  name: string,
  description: string,
): ResolvedWorktree {
  const host = worktreeIndexHost(root, name)
  const existing = indexedWorktree(host, name)

  if (!existing) {
    return createWorktree(root, name, { description })
  }

  const workspace = path.resolve(host, resolveWorktreeWorkspace(host, name))
  const localFiles = fillLocalFiles(host, workspace)

  return {
    ...existing,
    path: path.relative(root, workspace) || '.',
    copied_local_files: localFiles.copied,
    linked_local_files: localFiles.linked,
    local_file_notices: localFiles.notices,
  }
}

function indexedWorktree(root: string, name: string): WorktreeRecord | null {
  try {
    return (
      readWorktreeIndex(root).worktrees.find((entry) => entry.name === name) ??
      null
    )
  } catch {
    return null
  }
}

function worktreePathMatches(
  host: string,
  record: WorktreeRecord,
  candidate: string,
): boolean {
  try {
    return (
      path.resolve(absoluteWorktreePath(host, record)) ===
      path.resolve(candidate)
    )
  } catch {
    return false
  }
}

/** A sibling lookup requires a recorded, registered source and target in
 * the same Git repository. An arbitrary nested directory has no authority. */
function indexedSibling(
  host: string,
  target: WorktreeRecord,
  candidate: string,
): boolean {
  try {
    const source = readWorktreeIndex(host).worktrees.find((record) =>
      worktreePathMatches(host, record, candidate),
    )

    if (!source) {
      return false
    }

    const repository = recordRepositoryRoot(host, source)
    const targetPath = absoluteWorktreePath(host, target)
    const registered = registeredWorktreePaths(repository)
    return (
      isPresent(registered, candidate) &&
      isPresent(registered, targetPath) &&
      gitCommonDir(candidate) === gitCommonDir(targetPath)
    )
  } catch {
    return false
  }
}

/**
 * Installation that owns the named worktree's index record.
 *
 * Release commands often run from the candidate checkout itself, whose local
 * index is empty. Walking ancestors finds the parent installation that
 * recorded this path. A name present in the invocation root wins. A name
 * recorded against a different path does not.
 */
export function worktreeIndexHost(root: string, name: string): string {
  const start = path.resolve(root)

  if (indexedWorktree(start, name)) {
    return start
  }

  let current = path.dirname(start)
  const seen = new Set<string>([start])

  while (!seen.has(current)) {
    seen.add(current)
    const record = indexedWorktree(current, name)

    if (
      record &&
      (worktreePathMatches(current, record, start) ||
        indexedSibling(current, record, start))
    ) {
      return current
    }

    const parent = path.dirname(current)

    if (parent === current) {
      break
    }

    current = parent
  }

  return start
}

/**
 * Existing worktree a release `--worktree <name>` option names.
 *
 * Never creates and never switches the checkout. Continuation and a busy
 * workspace both need the current HEAD, including a detached rebase and a
 * branch other than the recorded name. Throws `WORKTREE_NOT_FOUND` when the
 * name is unrecorded and `WORKTREE_NOT_REGISTERED` when Git does not hold
 * the path. When the invocation root is the named checkout, returns the
 * parent installation that holds the index so later path joins stay valid.
 */
export function resolveReleaseWorktree(
  root: string,
  name: string,
): { root: string; record: WorktreeRecord } {
  const host = worktreeIndexHost(root, name)
  const record = recordByName(readWorktreeIndex(host), name)
  const repositoryRoot = recordRepositoryRoot(host, record)
  const worktreePath = absoluteWorktreePath(host, record)

  invariant(
    isPresent(registeredWorktreePaths(repositoryRoot), worktreePath),
    `Indexed worktree '${name}' is not registered with Git.`,
    { code: 'WORKTREE_NOT_REGISTERED' },
  )

  return { root: host, record }
}

/** Existing, branch-matched worktree for a maintenance or verification action. */
export function resolveExistingWorktree(
  root: string,
  name: string,
): WorktreeRecord {
  const { root: host, record } = resolveReleaseWorktree(root, name)
  const absolute = absoluteWorktreePath(host, record)
  invariant(
    gitCurrentBranch(absolute) === record.branch,
    `Worktree '${name}' does not hold its recorded branch '${record.branch}'.`,
    { code: 'WORKTREE_BRANCH_MISMATCH' },
  )
  return { ...record, path: path.relative(root, absolute) || '.' }
}

/**
 * Workspace specifier for a utility command: an indexed worktree name resolves
 * to its recorded path, and anything else passes through as a directory path.
 */
export function resolveWorkspacePathOrWorktree(
  root: string,
  value: string,
): string {
  if (!isWorktreeName(value)) {
    return value
  }

  const host = worktreeIndexHost(root, value)
  const record = readWorktreeIndex(host).worktrees.find(
    (entry) => entry.name === value,
  )

  if (!record) {
    return value
  }

  const selected = resolveExistingWorktree(root, value).path
  invariant(
    !fileExists(path.resolve(root, value)) ||
      path.resolve(root, value) === path.resolve(root, selected),
    `Ambiguous workspace '${value}': directory and managed worktree disagree. Use an explicit path or --worktree.`,
    { code: 'AMBIGUOUS_WORKSPACE' },
  )
  return selected
}
