/**
 * Worktree record shapes, the operator worktree store and its paths, and the
 * self-development local configuration handoff into a new worktree.
 */

import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  readFileSync,
  lstatSync,
  openSync,
  writeFileSync,
  closeSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'

import { invariant, PanError, errorMessage } from '../errors.js'
import {
  fileExists,
  resolveInside,
  toRepoRelative,
  ensureDir,
  isRecord,
} from '../io.js'
import { parsePipelineConfig } from '../pipeline-config.js'
import {
  harnessConfigName,
  mergeConfigValues,
  LOCAL_CONFIG_PATH,
  LEGACY_LOCAL_CONFIG_PATH,
  STARTER_OVERRIDE_PATH,
  withStarterOverrides,
} from '../project-config/files.js'
import {
  isSelfDevelopmentInstallation,
  configuredWorktreeRoot,
  DEFAULT_WORKTREE_ROOT,
  LEGACY_DEFAULT_WORKTREE_ROOT,
  localConfigName,
} from '../project-config.js'
import { syncCursorProjection } from '../projection.js'
import type { ManagedWorktreeReference } from '../types.js'
import {
  workspaceAttributions,
  workspaceAttributionDisposition,
} from '../workspace-attribution.js'

const WORKTREE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

/** Refresh disposable Cursor state after a self-development worktree moves. */
export function syncSelfDevelopmentWorktreeProjection(
  worktreePath: string,
): void {
  if (
    fileExists(path.join(worktreePath, 'config.json')) &&
    isSelfDevelopmentInstallation(worktreePath)
  ) {
    if (fileExists(path.join(worktreePath, 'src', 'lib', 'projection.ts'))) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PANCREATOR_ROOT: worktreePath,
      }
      delete env.PANCREATOR_BUILD_READY
      delete env.PANCREATOR_EXEC_ROOT
      const result = spawnSync(
        path.join(worktreePath, 'bin', 'run-built'),
        [
          '--',
          process.execPath,
          '--input-type=module',
          '--eval',
          'import { refreshCursorProjection } from "./dist/src/lib/projection.js"; await refreshCursorProjection(process.cwd());',
        ],
        { cwd: worktreePath, env, encoding: 'utf8' },
      )
      invariant(
        result.status === 0 && result.error === undefined,
        `Candidate projection refresh failed in ${worktreePath}: ` +
          (result.error?.message ?? result.stderr ?? `exit ${result.status}`),
        { code: 'WORKTREE_PROJECTION_FAILED' },
      )
      return
    }
    // Minimal installations without harness source write projections here.
    // Live confirmation still runs when `bin/pan` is present.
    syncCursorProjection(worktreePath, { write: true })
    const panBin = path.join(worktreePath, 'bin', 'pan')

    if (fileExists(panBin)) {
      spawnSync(panBin, ['models', '--check-live'], {
        cwd: worktreePath,
        encoding: 'utf8',
      })
    }
  }
}

/** A scratch tree `sweepWorktreeTestScratch` renamed out of its worktree. */
export const DISCARDED_SCRATCH_NAME = /^\..+-tests-\d+-\d+\.noindex$/u

export interface WorktreeRecord extends ManagedWorktreeReference {
  created_from: string
  description: string
  created_at: string
  /** Present when the harness took over a worktree it did not create. */
  adopted_at?: string
  /**
   * Absolute path of the Git repository this worktree belongs to, when it is
   * not the configured workspace repository. A cohort fanned out from a plan
   * run whose workspace is another repository (an eval fixture, an explicit
   * `--workspace`) records it here so listing, removal, and reconciliation
   * address the right repository.
   */
  repository_root?: string
}

export interface WorktreeIndex {
  schema_version: 1
  worktrees: WorktreeRecord[]
}

export interface CreatedWorktree extends WorktreeRecord {
  /**
   * Recorded read-only inputs the harness placed in the new worktree. The
   * index entry does not carry them, because they describe one creation
   * rather than the worktree's durable identity.
   */
  carried_paths: string[]
  /** Untracked local files, such as `.env`, copied from the target checkout. */
  copied_local_files: string[]
  /** Local files the worktree links to, so that they never go stale. */
  linked_local_files: string[]
  /** One line for each local file that needs operator attention. */
  local_file_notices: string[]
}

/** A record with what resolving it copied into the worktree. */
export type ResolvedWorktree = Omit<CreatedWorktree, 'carried_paths'>

export interface ListedWorktree extends WorktreeRecord {
  registered: boolean
  /** The record names a repository that no longer resolves anywhere. */
  orphaned: boolean
  current_commit: string | null
  dirty: boolean | null
}

export interface CreateWorktreeOptions {
  from?: string | null
  description?: string | null
  /**
   * Git repository to add the worktree to. Defaults to the configured
   * workspace repository; a cohort passes the repository of its plan run's
   * workspace.
   */
  repositoryRoot?: string | null
}

export interface RemoveWorktreeResult {
  name: string
  path: string
  /** Present unless `--delete-branch` deleted the branch. */
  kept_branch?: string
  /** Present when `--delete-branch` deleted a merged branch. */
  deleted_branch?: string
  /** Why a requested branch deletion did not happen. */
  branch_deletion_refused?: string
  removed_worktree: boolean
  pruned_index_entry: boolean
  /** Where the worktree's test scratch went for its detached removal. */
  discarded_test_scratch?: string
}

export interface ReconcileTarget {
  /** Name of a recorded worktree the sources merge into. */
  into?: string | null
  /** Existing local branch the sources merge into through a recorded worktree. */
  into_branch?: string | null
}

export interface ReconcileOptions {
  /**
   * Cohort integration merges chunk branches into the session's own base
   * branch, which defaults to the branch the repository root holds. That merge
   * path predates `pan release land` and stays outside the landing guard; the
   * cohort's release run lands on pan-dev through its ship stage.
   */
  cohortIntegration?: boolean
}

export interface ReconcileWorktreesResult {
  status: 'merged' | 'conflict'
  target: string
  target_branch: string
  /** `worktree` merges inside a recorded worktree; `checkout` merges inside the checkout that already holds the target branch. */
  target_kind: 'worktree' | 'checkout'
  target_path: string
  sources: string[]
  merged_sources: string[]
  conflicted_source?: string
  conflicted_paths: string[]
  conflict_request?: string
  /** True when a conflict inside a held checkout was aborted to restore it. */
  merge_aborted?: boolean
  evidence_path: string
}

/**
 * True when the name is lowercase alphanumeric words joined by single
 * hyphens.
 */
export function isWorktreeName(value: string): boolean {
  return WORKTREE_NAME_PATTERN.test(value)
}

interface OperatorWorktreeStore {
  indexPath: string
  mutexPath: string
  newWorktreeRoot: string
}

function resolveOperatorWorktreeStore(root: string): OperatorWorktreeStore {
  const declared = configuredWorktreeRoot(root)

  if (declared !== undefined) {
    return {
      indexPath: resolveInside(root, path.join(declared, 'index.json')),
      mutexPath: resolveInside(root, path.join(declared, '.operation-mutex')),
      newWorktreeRoot: declared,
    }
  }

  const currentIndex = resolveInside(
    root,
    path.join(DEFAULT_WORKTREE_ROOT, 'index.json'),
  )
  const legacyIndex = resolveInside(
    root,
    path.join(LEGACY_DEFAULT_WORKTREE_ROOT, 'index.json'),
  )
  const currentExists = fileExists(currentIndex)
  const legacyExists = fileExists(legacyIndex)

  invariant(
    !(currentExists && legacyExists),
    `Both operator worktree indexes exist: ${toRepoRelative(root, currentIndex)} ` +
      `and ${toRepoRelative(root, legacyIndex)}. Remove or merge one index ` +
      'before continuing.',
    { code: 'WORKTREE_INDEX_CONFLICT' },
  )

  if (legacyExists) {
    return {
      indexPath: legacyIndex,
      mutexPath: resolveInside(
        root,
        path.join(LEGACY_DEFAULT_WORKTREE_ROOT, '.operation-mutex'),
      ),
      newWorktreeRoot: DEFAULT_WORKTREE_ROOT,
    }
  }

  return {
    indexPath: currentIndex,
    mutexPath: resolveInside(
      root,
      path.join(DEFAULT_WORKTREE_ROOT, '.operation-mutex'),
    ),
    newWorktreeRoot: DEFAULT_WORKTREE_ROOT,
  }
}

/**
 * Path of the operator worktree index: under the configured worktree root, or
 * the legacy default root when only its index exists, else the current
 * default. Throws `PanError` `WORKTREE_INDEX_CONFLICT` when both default
 * indexes exist.
 */
export function worktreeIndexPath(root: string): string {
  return resolveOperatorWorktreeStore(root).indexPath
}

/**
 * Path of the operation mutex that serializes worktree index changes, beside
 * the resolved index. Throws `PanError` `WORKTREE_INDEX_CONFLICT` when both
 * default indexes exist.
 */
export function worktreeMutexPath(root: string): string {
  return resolveOperatorWorktreeStore(root).mutexPath
}

/**
 * Harness-relative directory new worktrees are created under: the configured
 * worktree root, else the current default even while a legacy index is in
 * use. Throws `PanError` `WORKTREE_INDEX_CONFLICT` when both default indexes
 * exist.
 */
export function newWorktreeRoot(root: string): string {
  return resolveOperatorWorktreeStore(root).newWorktreeRoot
}

/**
 * Validate the merged override and atomically publish it before setup. An
 * override may select a different active_config than the tracked file, but
 * must preserve a receiving checkout's explicit local selection. Refuse
 * changed inputs before publication. Target installations retain
 * installation-root ownership.
 *
 * Exported so a test can drive the copy failure directly; a worktree creation
 * that reaches this point has already added a Git worktree, which is too much
 * setup to stand behind one filesystem error.
 */
export function handoffSelfDevelopmentLocalConfig(
  installationRoot: string,
  worktreePath: string,
): void {
  const configName = localConfigName(installationRoot)
  const sourcePath = path.join(installationRoot, configName)
  const targetPath = path.join(worktreePath, configName)
  let temporaryPath: string | undefined

  const pinnedDescriptors: number[] = []
  let phase = 'read'
  let fields = ['configuration']

  try {
    if (!isSelfDevelopmentInstallation(installationRoot)) {
      return
    }

    if (!fileExists(sourcePath)) {
      return
    }

    const trackedName = harnessConfigName(worktreePath)
    invariant(trackedName !== null, 'Missing receiver tracked configuration.')
    const trackedPath = path.join(worktreePath, trackedName)
    const watchedPaths = [
      path.join(worktreePath, 'config.json'),
      path.join(worktreePath, 'project.json'),
      path.join(worktreePath, LOCAL_CONFIG_PATH),
      path.join(worktreePath, LEGACY_LOCAL_CONFIG_PATH),
      path.join(worktreePath, STARTER_OVERRIDE_PATH),
    ]
    const before = watchedPaths.map(snapshotHandoffFile)

    if (process.platform !== 'win32') {
      // Pin existing watched inodes so Linux ext4 cannot recycle an unlinked
      // file's inode and coarse kernel timestamps across a concurrent replace.
      for (const [index, file] of watchedPaths.entries()) {
        if (before[index] !== undefined) {
          pinnedDescriptors.push(openSync(file, 'r'))
        }
      }
    }
    const tracked = JSON.parse(readFileSync(trackedPath, 'utf8')) as unknown
    const receiverName = localConfigName(worktreePath)
    const receiverBytes =
      before[watchedPaths.indexOf(path.join(worktreePath, receiverName))]?.bytes
    const bytes = readFileSync(sourcePath)
    phase = 'validation'
    fields = ['override']
    const override = JSON.parse(bytes.toString('utf8')) as unknown
    invariant(isRecord(override), 'Override MUST contain an object.')
    const candidate = mergeConfigValues(
      withStarterOverrides(worktreePath, tracked),
      override,
    )
    fields = ['configuration']
    parsePipelineConfig(candidate, 'candidate')

    // A fresh receiver inherits the source override. An existing local
    // selection is operator-owned and must not be silently replaced or lost.
    if (receiverBytes !== undefined) {
      fields = ['receiver override']
      const previousOverride: unknown = JSON.parse(
        receiverBytes.toString('utf8'),
      )
      invariant(
        isRecord(previousOverride),
        'Receiver override MUST contain an object.',
      )

      if (Object.hasOwn(previousOverride, 'active_config')) {
        fields = ['active_config']
        invariant(
          isRecord(candidate) &&
            candidate.active_config === previousOverride.active_config,
          'The receiving local active_config MUST be preserved.',
        )
      }
    }

    // A legacy source must never be hidden by a current-name destination.
    fields = ['override']
    invariant(
      configName === LOCAL_CONFIG_PATH ||
        receiverName === configName ||
        receiverBytes === undefined,
      'Receiver override filename precedence conflicts with the source.',
    )
    phase = 'staged_write'
    const staged = path.join(worktreePath, `.${configName}.${randomUUID()}.tmp`)
    const descriptor = openSync(staged, 'wx', 0o600)
    temporaryPath = staged

    try {
      writeFileSync(descriptor, bytes)
    } finally {
      closeSync(descriptor)
    }
    invariant(
      readFileSync(staged).equals(bytes),
      'Staged override bytes changed.',
    )
    phase = 'pre_publication'

    for (const [index, file] of watchedPaths.entries()) {
      invariant(
        sameHandoffFile(before[index], snapshotHandoffFile(file)),
        'Receiving configuration changed during handoff. Retry.',
      )
    }
    phase = 'publication'
    renameSync(staged, targetPath)
    temporaryPath = undefined
  } catch (error) {
    // Parser messages can include model specs or JSON fragments. Retain only
    // the field path, never the raw diagnostic or error cause.
    if (phase === 'validation' && fields[0] === 'configuration') {
      const message = errorMessage(error)
      const field = message.match(/\bcandidate\.([a-zA-Z0-9_.-]+)/u)?.[1]

      if (field) {
        fields = [field]
      }

      const missingAlias = message.match(
        /but ((?:anthropic|oai|open|cursor|google)\.(?:balanced|advanced|ultra)) is not defined in model_config/u,
      )?.[1]

      if (missingAlias) {
        fields.push(`model_config.${missingAlias}`)
      }
    }
    throw new PanError(
      `Configuration handoff from '${sourcePath}' to '${targetPath}' failed ` +
        `during ${phase} at ${fields.join(', ')}. Correct these fields in ` +
        `'${sourcePath}' for the receiver's tracked configuration, then run ` +
        './bin/pan worktree create <unused-name> --from <compatible-ref>. ' +
        'Keep the failed worktree for inspection.',
      {
        code: 'WORKTREE_OVERRIDE_COPY_FAILED',
        details: {
          operation: 'configuration_handoff',
          file: configName,
          source: sourcePath,
          target: targetPath,
          phase,
          fields,
        },
      },
    )
  } finally {
    for (const descriptor of pinnedDescriptors) {
      try {
        closeSync(descriptor)
      } catch {
        // Best-effort release of read-only inode pins.
      }
    }

    if (temporaryPath !== undefined) {
      try {
        unlinkSync(temporaryPath)
      } catch {
        throw new PanError(
          `Configuration handoff cleanup failed for '${temporaryPath}'. ` +
            'Remove this staged file, correct filesystem access, then retry ' +
            './bin/pan worktree create <unused-name> --from <compatible-ref>.',
          {
            code: 'WORKTREE_OVERRIDE_COPY_FAILED',
            details: {
              operation: 'configuration_handoff',
              file: configName,
              source: sourcePath,
              target: targetPath,
              phase: 'cleanup',
            },
          },
        )
      }
    }
  }
}

function snapshotHandoffFile(file: string) {
  try {
    const stat = lstatSync(file)
    invariant(stat.isFile(), 'Configuration handoff requires regular files.')
    return {
      bytes: readFileSync(file),
      dev: stat.dev,
      ino: stat.ino,
      mtime: stat.mtimeMs,
      ctime: stat.ctimeMs,
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

function sameHandoffFile(
  before: ReturnType<typeof snapshotHandoffFile>,
  after: ReturnType<typeof snapshotHandoffFile>,
): boolean {
  return before === undefined || after === undefined
    ? before === after
    : before.dev === after.dev &&
        before.ino === after.ino &&
        before.mtime === after.mtime &&
        before.ctime === after.ctime &&
        before.bytes.equals(after.bytes)
}

/**
 * Place every recorded read-only input into a new worktree.
 *
 * An operator who attributed an input once should not copy it into each new
 * worktree by hand. Placement reads the attribution records themselves, so
 * nothing new has to be declared in configuration, and a path already present
 * in the new worktree is left alone.
 */
export function carryAttributedInputs(
  root: string,
  worktreePath: string,
): string[] {
  const carried = new Set<string>()

  for (const record of workspaceAttributions(root, worktreePath)) {
    if (workspaceAttributionDisposition(record) !== 'read-only-input') {
      continue
    }

    if (!fileExists(record.recorded_in)) {
      continue
    }

    for (const relative of record.paths) {
      const source = resolveInside(record.recorded_in, relative)
      const destination = resolveInside(worktreePath, relative)

      if (!fileExists(source) || fileExists(destination)) {
        continue
      }

      try {
        ensureDir(path.dirname(destination))
        copyFileSync(source, destination)
      } catch (error) {
        // Mirrors WORKTREE_OVERRIDE_COPY_FAILED: a bare filesystem error at
        // this point names no operation an agent can act on.
        throw new PanError(
          `Failed to copy the recorded read-only input '${relative}' into ` +
            `the new worktree: ${errorMessage(error)}`,
          {
            code: 'WORKTREE_CARRY_COPY_FAILED',
            details: {
              operation: 'attributed_input_placement',
              file: relative,
              source,
              target: destination,
            },
          },
        )
      }

      carried.add(relative)
    }
  }

  return [...carried].sort()
}
