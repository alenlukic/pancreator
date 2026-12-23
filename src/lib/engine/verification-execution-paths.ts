/**
 * Path confinement for verification collectors: no read or write follows a
 * relative path or a symlink out of its workspace.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { isRecord } from '../io.js'
import { relativePath } from '../validators/verification-execution.js'

export function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  )
}

/** Check existing ancestors too: a missing leaf does not hide a symlink escape. */
export function confinedPath(
  workspace: string,
  relative: string,
  ceiling?: string,
): string {
  if (!relativePath(relative)) {
    throw new Error(`Invalid relative path: ${relative}`)
  }

  const target = path.resolve(workspace, relative)
  const boundary = path.resolve(workspace, ceiling ?? '.')

  if (!inside(boundary, target)) {
    throw new Error(`Path escapes collector root: ${relative}`)
  }

  let ancestor = target

  while (!existsSync(ancestor)) {
    if (lstatExists(ancestor)) {
      throw new Error(`Dangling symlink: ${relative}`)
    }

    ancestor = path.dirname(ancestor)
  }

  if (!inside(realpathSync(workspace), realpathSync(ancestor))) {
    throw new Error(`Symlink escapes workspace: ${relative}`)
  }

  // No symlink in a write grant may redirect authority, even within runtime.
  if (ceiling) {
    let current = workspace

    for (const part of path.relative(workspace, target).split(path.sep)) {
      current = path.join(current, part)

      if (lstatExists(current) && lstatSync(current).isSymbolicLink()) {
        throw new Error(`Symlink in collector write path: ${relative}`)
      }
    }
  }

  return target
}

export function lstatExists(target: string): boolean {
  try {
    lstatSync(target)
    return true
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}
