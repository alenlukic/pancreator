/** Merges Pancreator's handlers into a hook file the host also writes. */

import { createRequire } from 'node:module'
import path from 'node:path'

import { fileExists, readText } from '../io.js'
import type { ProjectHost } from '../project-config.js'
import { projectionTargetPath } from './manifest.js'

type MergeHooks = (
  previous: string | null,
  canonical: string | null,
  host: ProjectHost,
) => string | null

/**
 * The merged content of a host-owned hook file. A null `canonical` strips the
 * host's Pancreator handlers. Returns `unchanged` when there is nothing to
 * strip, and null when stripping leaves nothing of the file.
 */
export function mergeHostHooks(
  root: string,
  host: ProjectHost,
  target: string,
  canonical: string | null,
  workspace?: string,
): { content: string | null } | 'unchanged' {
  const targetPath = workspace
    ? path.join(workspace, target)
    : projectionTargetPath(root, target)
  const previous = fileExists(targetPath) ? readText(targetPath) : null

  if (canonical === null && !previous?.includes(`PAN_HOOK_HOST=${host} `)) {
    return 'unchanged'
  }

  const merge = createRequire(import.meta.url)(
    path.join(root, 'library/codex/merge-hooks.cjs'),
  ) as MergeHooks

  return { content: merge(previous, canonical, host) }
}
