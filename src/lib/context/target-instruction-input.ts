/** Output changed paths and the target-instruction input of an invocation. */

import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { snapshotEntryPath } from '../git.js'
import {
  ensureDir,
  fileExists,
  readJson,
  resolveInside,
  isRecord,
  sha256,
} from '../io.js'
import { resolveTargetInstructionPaths } from '../target-instructions.js'
import type {
  RunState,
  TargetInstructionInput,
  TargetInstructionSnapshot,
} from '../types.js'
import type { InvocationContextOptions } from './references.js'

/**
 * Returns the file paths the latest successful output of one stage declares:
 * the planned files of a plan output, or the changed files of an implementation
 * output for any other stage. Returns an empty list when the stage has no
 * successful output or the output carries no such list.
 */
export function outputChangedPaths(
  root: string,
  state: RunState,
  stageSlug: string,
): string[] {
  const outputPath = [...state.stage_history]
    .reverse()
    .find(
      (item) => item.stage === stageSlug && item.outcome === 'success',
    )?.output_path

  if (!outputPath) {
    return []
  }

  const value = readJson(resolveInside(root, outputPath))
  const data = isRecord(value) && isRecord(value.data) ? value.data : null

  if (!data) {
    return []
  }

  if (stageSlug === 'plan') {
    const plan = isRecord(data.engineering_plan) ? data.engineering_plan : null
    const files = plan && Array.isArray(plan.files) ? plan.files : []

    return files.flatMap((item) =>
      isRecord(item) && typeof item.path === 'string' ? [item.path] : [],
    )
  }

  const implementation = isRecord(data.implementation)
    ? data.implementation
    : null
  const files =
    implementation && Array.isArray(implementation.changed_files)
      ? implementation.changed_files
      : []

  return files.filter((item): item is string => typeof item === 'string')
}

/**
 * Computes the changed paths and the target instruction files to read for an
 * editing, review, test, or verify stage, and returns undefined for every other
 * stage. Editing stages take the paths the plan and earlier implementation
 * declared; review, test, and verify stages add the paths changed in the
 * current workspace snapshot.
 */
export function targetInstructionInput(
  options: InvocationContextOptions,
): TargetInstructionInput | undefined {
  const { root, state, stage, workspace } = options

  const editingStages = ['implement', 'consolidate', 'remediate']

  if (![...editingStages, 'review', 'test', 'verify'].includes(stage.slug)) {
    return undefined
  }

  const sourceStage =
    state.workflow_slug === 'metacritic' ? 'consolidate' : 'implement'
  // An editing stage reads the paths the plan declared, when the run holds a
  // plan stage, and the paths an earlier implement attempt already changed.
  // A delivery run starts at implement and holds no plan output, so its
  // remediate stage learns its scope from the implement output alone.
  const declared = editingStages.includes(stage.slug)
    ? [
        ...outputChangedPaths(root, state, 'plan'),
        ...outputChangedPaths(root, state, sourceStage),
      ]
    : outputChangedPaths(root, state, sourceStage)
  const current = editingStages.includes(stage.slug)
    ? []
    : (workspace?.entries ?? []).map((entry) => snapshotEntryPath(entry))
  const changedPaths = [...new Set([...declared, ...current])].sort()

  const workspaceRoot = path.resolve(root, state.workspace_root || '.')
  const readPaths = resolveTargetInstructionPaths(workspaceRoot, changedPaths)
  const snapshots = snapshotTargetInstructions(
    root,
    state.run_id,
    workspaceRoot,
    readPaths,
  )

  return {
    changed_paths: changedPaths,
    read_paths: readPaths,
    ...(snapshots.length > 0 ? { snapshots } : {}),
  }
}

function writeExactBytes(filePath: string, bytes: Buffer): void {
  ensureDir(path.dirname(filePath))
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tempPath, bytes)
  renameSync(tempPath, filePath)
}

function snapshotTargetInstructions(
  root: string,
  runId: string,
  workspaceRoot: string,
  readPaths: readonly string[],
): TargetInstructionSnapshot[] {
  const snapshots: TargetInstructionSnapshot[] = []

  for (const [index, instructionPath] of readPaths.entries()) {
    const absolute = path.resolve(workspaceRoot, instructionPath)

    if (!fileExists(absolute)) {
      continue
    }

    const bytes = readFileSync(absolute)
    const digest = sha256(bytes)
    const relativeSnapshot = path.join(
      'runtime/logs/workflows',
      runId,
      'agent/target-instructions',
      `${String(index)}-${digest}.snapshot.txt`,
    )
    writeExactBytes(resolveInside(root, relativeSnapshot), bytes)
    snapshots.push({
      path: instructionPath,
      snapshot_path: relativeSnapshot,
      sha256: digest,
    })
  }

  return snapshots
}
