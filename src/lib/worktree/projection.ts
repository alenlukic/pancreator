import { lstatSync, rmSync } from 'node:fs'
import path from 'node:path'

import { runGit } from '../git/core.js'
import { fileExists, readText, sha256, writeTextAtomic } from '../io.js'
import { enabledHosts } from '../project-config.js'
import { renderProjections } from '../projection.js'
import { HOST_OWNED_HOOK_FILES } from '../projection/manifest.js'

/** Worktrees share the installation, but each host reads its own local files.
 * Keep hashes outside the checkout so refresh never claims a local edit. */
export function syncTargetWorktreeProjection(
  root: string,
  workspace: string,
): void {
  const hosts = enabledHosts(root)
  const marker = path.join(
    root,
    'runtime/worktree-projections',
    sha256(workspace) + '.json',
  )
  if (
    !hosts.includes('codex') &&
    !hosts.includes('claude') &&
    !fileExists(marker)
  )
    return

  const previous: Record<string, string> = fileExists(marker)
    ? JSON.parse(readText(marker))
    : {}
  const next: Record<string, string> = {}
  const directories = ['.agents', '.claude', '.codex']
  const tracked = new Set([
    ...runGit(workspace, ['ls-files', '-z', '--', ...directories]).stdout.split(
      '\0',
    ),
    ...runGit(workspace, [
      'ls-tree',
      '-rz',
      '--name-only',
      'HEAD',
      '--',
      ...directories,
    ]).stdout.split('\0'),
  ])
  function protectedPath(target: string): boolean {
    const parts = target.split('/')
    if (!directories.includes(parts[0]!) || parts.includes('..')) return true
    let relative = ''
    for (const part of parts) {
      relative = relative ? relative + '/' + part : part
      const stat = lstatSync(path.join(workspace, relative), {
        throwIfNoEntry: false,
      })
      if (
        tracked.has(relative) ||
        (stat && !(relative === target ? stat.isFile() : stat.isDirectory()))
      )
        return true
    }
    return false
  }

  const { rendered, removals } = renderProjections(
    root,
    { hosts },
    { path: workspace, protectedPath },
  )
  for (const { target, content } of rendered) {
    const file = path.join(workspace, target)
    const current = fileExists(file) ? readText(file) : null
    if (current !== content) {
      if (
        current !== null &&
        !HOST_OWNED_HOOK_FILES.has(target) &&
        previous[target] !== sha256(current)
      )
        continue
      writeTextAtomic(file, content)
    }
    next[target] = sha256(readText(file))
  }
  for (const target of Object.keys(previous)) {
    if (
      target in next ||
      HOST_OWNED_HOOK_FILES.has(target) ||
      protectedPath(target)
    )
      continue
    const file = path.join(workspace, target)
    if (fileExists(file) && sha256(readText(file)) === previous[target])
      rmSync(file)
  }
  for (const { target } of removals) {
    if (HOST_OWNED_HOOK_FILES.has(target))
      rmSync(path.join(workspace, target), { force: true })
  }
  if (JSON.stringify(next) !== JSON.stringify(previous))
    writeTextAtomic(marker, JSON.stringify(next))
}
