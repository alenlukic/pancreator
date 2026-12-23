// The folders that hold architecture files, shared by the server and checker.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const BUILT_IN = path.join(HERE, 'architectures')

const NAME = /^[\w-][\w.-]*$/

/** Values of a repeatable `--flag value` option. */
export function options(args, flag) {
  return args.flatMap((arg, i) =>
    arg === flag && args[i + 1] ? [args[i + 1]] : [],
  )
}

/** Built-in folder first, then every folder named with --architectures. */
export function foldersFrom(args) {
  const named = options(args, '--architectures').map((f) => path.resolve(f))
  return [...new Set([BUILT_IN, ...named])]
}

/**
 * Architecture name to file path. The first folder that holds a name wins, so
 * adding a folder can never change what an existing name opens.
 */
export async function listArchitectures(folders) {
  const found = new Map()
  for (const folder of folders) {
    for (const file of (await readdir(folder)).sort()) {
      const name = file.replace(/\.json$/, '')
      if (name === file || !NAME.test(name) || found.has(name)) continue
      found.set(name, path.join(folder, file))
    }
  }
  return found
}

/** Folder that an architecture's `source.root` names. */
export const sourceRoot = (doc, file) =>
  path.resolve(path.dirname(file), doc.source?.root ?? '.')
