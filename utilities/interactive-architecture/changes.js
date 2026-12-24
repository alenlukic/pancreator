// Lists what to review in a map because the code it describes has changed.
// Usage: node changes.js [name]... [--architectures <folder>]...

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { eachArchitecture, sourceRoot } from './folders.js'
import { changedFiles, fileAt, hasCommit } from './git.js'
import { citedCode } from './src/architecture/locate.js'
import { references, validate } from './src/architecture/model.js'

const describe = ({ path: file, symbol, text }) =>
  [file, symbol, text && `"${text.trim()}"`].filter(Boolean).join(' ')

/** Whether a file is in a folder that holds cited code, or in one below it. */
function isNear(file, folders) {
  let folder = path.posix.dirname(file)
  while (folder !== '.') {
    if (folders.has(folder)) return true
    folder = path.posix.dirname(folder)
  }
  return false
}

/**
 * Compare a map with the code since `source.commit`.
 *
 * - `gone` and `changed` map a cited anchor to the parts of the map that cite
 *   it. `changed` means that the function or class around the anchor differs.
 * - `uncited` are changed files near cited code that the map never mentions. A
 *   new module appears here and nowhere else.
 * - `elsewhere` counts the changed files in all other folders.
 */
export async function changes(doc, file) {
  const errors = validate(doc)
  if (errors.length) throw new Error(errors.join('\n'))
  const root = sourceRoot(doc, file)
  const commit = doc.source?.commit
  if (!hasCommit(root, commit)) {
    throw new Error(
      `source.commit is ${commit ? `"${commit}", which is not a commit in` : 'missing, so nothing can be compared in'} ${root}. ` +
        'Review the whole map, then run check.js --stamp.',
    )
  }

  const files = changedFiles(root, commit)
  const touched = new Set(files.map((f) => f.path))
  const cache = new Map()
  const versions = async (cited) => {
    if (!cache.has(cited)) {
      const target = path.join(root, cited)
      const now = existsSync(target) ? await readFile(target, 'utf8') : null
      cache.set(cited, { now, then: fileAt(root, commit, cited) })
    }
    return cache.get(cited)
  }

  const gone = new Map()
  const changed = new Map()
  const cited = new Set()
  const add = (found, ref, owner) => {
    const name = describe(ref)
    found.set(name, (found.get(name) ?? new Set()).add(owner))
  }
  for (const { owner, ref } of references(doc)) {
    cited.add(ref.path)
    // An anchor in an untouched file can still be wrong, so look at it too.
    const { now, then } = await versions(ref.path)
    const code = now === null ? null : citedCode(now, ref)
    if (code === null) add(gone, ref, owner)
    else if (
      touched.has(ref.path) &&
      (then === null || citedCode(then, ref) !== code)
    ) {
      add(changed, ref, owner)
    }
  }

  const folders = new Set([...cited].map((c) => path.posix.dirname(c)))
  const self = path.relative(root, file).split(path.sep).join('/')
  const others = files.filter((f) => !cited.has(f.path) && f.path !== self)
  const uncited = others.filter((f) => isNear(f.path, folders))
  return {
    commit,
    gone,
    changed,
    uncited,
    elsewhere: others.length - uncited.length,
  }
}

function report(name, result) {
  const { commit, gone, changed, uncited, elsewhere } = result
  const lines = [`${name}: changes since ${commit}`]
  const section = (title, found) => {
    if (!found.size) return
    lines.push('', `${title} (${found.size})`)
    for (const [ref, owners] of found) {
      lines.push(`  ${ref}`, `    ${[...owners].join(', ')}`)
    }
  }
  section('Cited code that no longer exists', gone)
  section('Cited code that changed', changed)
  if (uncited.length) {
    lines.push('', `Changed files the map does not cite (${uncited.length})`)
    for (const { status, path: file, from } of uncited) {
      lines.push(`  ${status} ${from ? `${from} -> ` : ''}${file}`)
    }
  }
  if (lines.length === 1) lines.push('Nothing to review.')
  if (elsewhere) {
    lines.push('', `Changed files in other folders: ${elsewhere}`)
  }
  return lines.join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await eachArchitecture(process.argv.slice(2), async (name, file) => {
    const doc = JSON.parse(await readFile(file, 'utf8'))
    console.log(report(name, await changes(doc, file)))
  })
}
