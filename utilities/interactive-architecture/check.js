// Checks architecture files and the source references they cite.
// Usage: node check.js [name]... [--architectures <folder>]... [--fix]
//   --fix  rewrite line numbers that have moved

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  foldersFrom,
  listArchitectures,
  options,
  sourceRoot,
} from './folders.js'
import { locate } from './src/architecture/locate.js'
import { Graph, validate } from './src/architecture/model.js'

/**
 * Problems in one architecture. A moved line is not a problem, because the
 * viewer finds the anchor again: it is counted, and corrected with `fix`.
 */
export async function check(doc, file) {
  const errors = validate(doc)
  if (errors.length) return { errors, moved: 0, refs: 0 }
  const graph = new Graph(doc)
  const root = sourceRoot(doc, file)
  const cache = new Map()
  let moved = 0
  let refs = 0

  const verify = async (owner, list = []) => {
    for (const ref of list) {
      refs++
      const target = path.join(root, ref.path)
      if (!cache.has(target)) {
        const found = existsSync(target)
        cache.set(target, found ? await readFile(target, 'utf8') : null)
      }
      const source = cache.get(target)
      if (source === null) {
        errors.push(`${owner}: no such file ${ref.path}`)
      } else if (!ref.symbol && !ref.text) {
        errors.push(`${owner}: ${ref.path} needs a symbol or text to anchor it`)
      } else {
        const line = locate(source, ref)
        if (!line) {
          const anchor = [ref.symbol, ref.text].filter(Boolean).join(' ')
          errors.push(`${owner}: not found: ${ref.path} ${anchor}`)
        } else if (line !== ref.line) {
          ref.line = line
          moved++
        }
      }
    }
  }

  const linked = (id) =>
    graph
      .leaves(id)
      .some((l) => graph.incoming.get(l).length || graph.outgoing.get(l).length)

  for (const node of graph.nodes.values()) {
    const owner = `Node ${node.id}`
    if (!node.refs?.length) errors.push(`${owner} has no source reference`)
    if (!linked(node.id)) errors.push(`${owner} is not connected to anything`)
    await verify(owner, node.refs)
    for (const note of node.notes ?? []) {
      await verify(`Note on ${node.id}`, note.refs)
    }
  }
  for (const edge of graph.edges.values()) {
    if (graph.refined.has(edge.id)) continue
    const owner = `Edge ${edge.id}`
    if (!edge.refs?.length) errors.push(`${owner} has no source reference`)
    if (graph.isContainer(edge.from) || graph.isContainer(edge.to)) {
      errors.push(`${owner} ends on a container but no finer edge explains it`)
    }
    await verify(owner, edge.refs)
  }
  return { errors, moved, refs }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const fix = args.includes('--fix')
  const folders = options(args, '--architectures')
  const names = args.filter((a) => !a.startsWith('--') && !folders.includes(a))
  const files = await listArchitectures(foldersFrom(args))
  for (const name of names.length ? names : files.keys()) {
    const file = files.get(name.replace(/\.json$/, ''))
    if (!file) {
      console.error(`No architecture named ${name}`)
      process.exitCode = 1
      continue
    }
    const doc = JSON.parse(await readFile(file, 'utf8'))
    const { errors, moved, refs } = await check(doc, file)
    if (fix && moved) {
      await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`)
    }
    for (const error of errors) console.error(`  ${error}`)
    console.log(
      `${name}: ${doc.nodes?.length} nodes, ${doc.edges?.length} edges, ` +
        `${refs} references, ${moved} lines ${fix ? 'updated' : 'moved'}, ` +
        `${errors.length} problems`,
    )
    if (errors.length) process.exitCode = 1
  }
}
