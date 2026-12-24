// The folders that hold architecture files, shared by the server and checker.

import { existsSync } from 'node:fs'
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

/**
 * Built-in folder first, then every folder named with --architectures. An
 * installed copy has no built-in maps.
 */
export function foldersFrom(args) {
  const named = options(args, '--architectures').map((f) => path.resolve(f))
  const builtIn = existsSync(BUILT_IN) ? [BUILT_IN] : []
  return [...new Set([...builtIn, ...named])]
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

/**
 * Run `action(name, file)` for each architecture named in `args`, or for all of
 * them. A failure is printed and sets the exit code; the others still run.
 */
export async function eachArchitecture(args, action) {
  const folders = options(args, '--architectures')
  const names = args.filter((a) => !a.startsWith('--') && !folders.includes(a))
  const files = await listArchitectures(foldersFrom(args))
  if (!files.size) {
    console.error('No architecture files. Name a folder with --architectures.')
    process.exitCode = 1
  }
  for (const name of names.length ? names : files.keys()) {
    const file = files.get(name.replace(/\.json$/, ''))
    try {
      if (!file) throw new Error('no such architecture')
      await action(name, file)
    } catch (err) {
      console.error(`${name}: ${err.message}`)
      process.exitCode = 1
    }
  }
}
