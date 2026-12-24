// The Git facts the map tools need, read from the folder a map describes.

import { execFileSync } from 'node:child_process'

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024

/** Output of a Git command, or null when it fails. */
export function git(root, ...args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

/** Short hash of the current commit, or null outside a repository. */
export const headCommit = (root) =>
  git(root, 'rev-parse', '--short', 'HEAD')?.trim() || null

/** Whether a map's recorded commit is a hash that this repository holds. */
export const hasCommit = (root, commit) =>
  /^[0-9a-f]{4,64}$/i.test(commit ?? '') &&
  git(root, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`) !== null

/** A file as it was at a commit, or null when it did not exist. */
export const fileAt = (root, commit, file) =>
  git(root, 'show', `${commit}:./${file}`)

/**
 * Files under `root` that differ between a commit and the working tree, as
 * `{ status, path, from }`. Status is `A`, `M`, `D` or `R`. Untracked files
 * count as added.
 */
export function changedFiles(root, commit) {
  const diff = git(
    root,
    'diff',
    '--name-status',
    '--find-renames',
    '--relative',
    '-z',
    commit,
    '--',
    '.',
  )
  const untracked = git(
    root,
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  )
  if (diff === null || untracked === null) {
    throw new Error(`Git cannot compare ${root} with ${commit}`)
  }
  const files = []
  const parts = diff.split('\0').filter(Boolean)
  while (parts.length) {
    const status = parts.shift()[0]
    // A rename or copy lists the old path first.
    const from = status === 'R' || status === 'C' ? parts.shift() : undefined
    files.push({ status, path: parts.shift(), from })
  }
  for (const file of untracked.split('\0').filter(Boolean)) {
    files.push({ status: 'A', path: file, from: undefined })
  }
  return files
}
