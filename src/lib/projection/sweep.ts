/**
 * Orphan-sweep guard for host directories a target repository may also own.
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

import { fileExists } from '../io.js'
import { projectionTargetPath, SKILLS_ROOTS } from './manifest.js'

/**
 * Projection directories whose `pan`-namespaced files Pancreator owns. A full
 * sync removes each such file no enabled projection renders, which is also how
 * disabling a host removes that host's projections.
 */
export const PANCREATOR_OWNED_DIRECTORIES = [
  '.cursor/agents',
  '.cursor/commands',
  '.cursor/rules',
  '.github/agents',
  '.codex/agents',
  '.github/hooks',
  '.github/instructions',
  '.github/skills',
  '.agents/skills',
  '.claude/agents',
  '.claude/rules',
  '.claude/skills',
] as const

export function isSkillsDirectory(relativeDirectory: string): boolean {
  return SKILLS_ROOTS.some((root) => root === `${relativeDirectory}/`)
}

/**
 * Remove each non-Cursor owned directory a sync left empty, then its parent
 * when that is empty too. An empty directory carries no target content, and
 * `.cursor/` keeps its existing layout.
 */
export function pruneEmptyHostDirectories(root: string): void {
  for (const relativeDirectory of PANCREATOR_OWNED_DIRECTORIES) {
    if (relativeDirectory.startsWith('.cursor/')) {
      continue
    }

    const directory = projectionTargetPath(root, relativeDirectory)

    for (const candidate of [directory, path.dirname(directory)]) {
      if (fileExists(candidate) && readdirSync(candidate).length === 0) {
        rmSync(candidate, { recursive: true, force: true })
      }
    }
  }
}

/** A removed skill leaves its `pan-*` folder behind unless it is now empty. */
export function removeEmptySkillFolder(
  target: string,
  targetPath: string,
): void {
  const folder = path.dirname(targetPath)

  if (
    SKILLS_ROOTS.some((root) => target.startsWith(root)) &&
    fileExists(folder) &&
    readdirSync(folder).length === 0
  ) {
    rmSync(folder, { recursive: true, force: true })
  }
}

/**
 * The candidates under `directory` that an orphan sweep may delete. Git never
 * reports a tracked file as ignored, so a target-tracked `pan-*` file stays,
 * while a projection the clone-local exclusions or `.gitignore` cover goes.
 * Outside a Git work tree every candidate is sweepable.
 */
export function sweepableCandidates(
  directory: string,
  candidates: readonly string[],
): Set<string> {
  if (candidates.length === 0) {
    return new Set()
  }

  const result = spawnSync(
    'git',
    ['-C', directory, 'check-ignore', '--stdin', '-z'],
    { input: candidates.join('\0'), encoding: 'utf8' },
  )

  if (result.status !== 0 && result.status !== 1) {
    return new Set(candidates)
  }

  return new Set(result.stdout.split('\0').filter(Boolean))
}
