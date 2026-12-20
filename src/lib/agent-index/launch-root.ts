/** Resolve a brief reference without requiring the model to copy its entire card. */
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { gitWorktreePaths } from '../git/worktree-merge.js'
import { registeredInstallations } from '../project-config.js'
import { isHarnessDirectory, parseHarnessRoot } from './store.js'

const REFERENCE =
  /runtime\/logs\/workflows\/[^/\s]+\/agent\/invocations\/[^/\s]+?\.(?:json|md)\b/gu

export function resolveLaunchHarnessRoot(
  root: string,
  text: string,
): string | null {
  const explicit = parseHarnessRoot(text)

  if (explicit) {
    return explicit
  }

  const refs = [...text.matchAll(REFERENCE)]

  if (!refs.length) {
    return null
  }

  const candidates = new Set<string>([root])
  // Absolute references are authoritative only if they name an existing file
  // beneath an actual harness. Quoted paths may contain spaces.
  const absolute = new Set<string>()

  for (const ref of refs) {
    const prefix = text.slice(0, ref.index)
    const match = /(?:^|[\s`'"])(\/[^`'"\n]*?)\/$/u.exec(prefix)

    if (match?.[1]) {
      const candidate = path.resolve(match[1])

      if (
        isHarnessDirectory(candidate) &&
        existsSync(path.join(candidate, ref[0]))
      ) {
        absolute.add(realpathSync(candidate))
      }
    }
  }

  if (absolute.size) {
    const [only] = [...absolute]
    return absolute.size === 1 ? (only ?? null) : null
  }

  try {
    for (const item of gitWorktreePaths(root)) {
      candidates.add(item)
    }
  } catch {
    /* not Git */
  }

  try {
    for (const item of registeredInstallations(root)) {
      candidates.add(path.resolve(root, item.path))
    }
  } catch {
    /* minimal fixture */
  }

  const matched = new Set<string>()

  for (const candidate of candidates) {
    if (
      isHarnessDirectory(candidate) &&
      refs.some((ref) => existsSync(path.join(candidate, ref[0])))
    ) {
      matched.add(realpathSync(candidate))
    }
  }

  const [only] = [...matched]
  return matched.size === 1 ? (only ?? null) : null
}
