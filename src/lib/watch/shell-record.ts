/** Lookup of the `bin/pan-run` record that a `pan watch --shell` call names. */

import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import path from 'node:path'

import { sampleProcessTable } from '../agent-index/shell-records.js'
import { invariant } from '../errors.js'
import { gitCommonDir } from '../git/core.js'
import { isRecord, resolveInside } from '../io.js'

export function resolveInsideRuntimeLogs(
  root: string,
  relative: string,
  subject: string,
): string {
  const absolute = resolveInside(root, relative)
  const logsRoot = resolveInside(root, 'runtime/logs')

  invariant(
    absolute === logsRoot || absolute.startsWith(`${logsRoot}${path.sep}`),
    `${subject} MUST stay inside the runtime tree (runtime/logs): ${relative}`,
    { code: 'PATH_ESCAPE' },
  )

  return absolute
}

/** Where `bin/pan-run` writes one record directory per wrapped command. */
export const SHELL_RECORD_DIRECTORY = 'runtime/logs/shell'

/** What `pan watch --shell` reads from one `bin/pan-run` record directory. */
export interface ShellRecordTarget {
  /**
   * The installation root that holds the record. A linked worktree's
   * `bin/pan-run` writes to its main checkout, so this can differ from the
   * root `pan watch` runs in, and the watch runs against it.
   */
  root: string
  /** Root-relative record directory, pinned to the concrete command. */
  directory: string
  pid: number
  label: string
  output_path: string
  record_path: string
}

/**
 * The roots a `bin/pan-run` record can sit under, in lookup order: this root,
 * then the main checkout of a linked worktree. `bin/pan-run` resolves the
 * same main checkout when it picks where to write.
 */
export function shellRecordRoots(root: string): string[] {
  const roots = [root]

  try {
    if (statSync(path.join(root, '.git')).isFile()) {
      const main = path.dirname(gitCommonDir(root))

      if (
        path.resolve(main) !== path.resolve(root) &&
        existsSync(path.join(main, 'bin', 'pan-run')) &&
        existsSync(path.join(main, 'config.json'))
      ) {
        roots.push(main)
      }
    }
  } catch {
    // Outside Git, or with an unreadable common directory, only this root
    // can hold the record.
  }

  return roots
}

const SHELL_RECORD_HINT =
  'Use the original command’s printed ./bin/pan watch --shell runtime/logs/shell/<record-id>.'

/** The watcher and every enclosing wrapper wait on one another if selected. */
export function assertIndependentSubject(
  pid: number,
  wrapperPid: unknown,
): void {
  const table = sampleProcessTable()
  const seen = new Set<number>()
  let current = process.pid

  while (current > 0) {
    invariant(
      current !== pid && current !== wrapperPid,
      'Cannot watch this observer or an enclosing process. ' +
        SHELL_RECORD_HINT,
      { code: 'SHELL_RECORD_SELF_WATCH' },
    )
    const parent = table?.get(current)?.ppid
    invariant(
      parent !== undefined && !seen.has(current),
      'Cannot verify watcher ancestry. ' + SHELL_RECORD_HINT,
      { code: 'SHELL_ANCESTRY_UNAVAILABLE' },
    )
    seen.add(current)
    current = parent
  }
}

/**
 * Resolve a `pan watch --shell` argument to the process and paths of one
 * `bin/pan-run` record. The argument is a record directory path, its bare
 * name under `runtime/logs/shell/`. The record is looked up
 * under this root and then under a linked worktree's main checkout, where
 * that worktree's `bin/pan-run` writes. The pid and label come from the
 * record's `record.json`, which the wrapper writes before it prints the
 * watch command. Throws `PanError` `PATH_ESCAPE` outside `runtime/logs` and
 * `SHELL_RECORD_UNREADABLE` when no `record.json` names a pid.
 */
export function resolveShellRecord(
  root: string,
  reference: string,
): ShellRecordTarget {
  const trimmed = reference.trim().replace(/\/+$/u, '')

  invariant(trimmed.length > 0, '--shell MUST name a pan-run record.', {
    code: 'INVALID_ARGUMENT',
  })

  const named = trimmed.includes('/')
    ? path.posix.normalize(trimmed)
    : path.posix.join(SHELL_RECORD_DIRECTORY, trimmed)

  resolveInsideRuntimeLogs(root, named, 'A --shell record')

  invariant(
    named !== path.posix.join(SHELL_RECORD_DIRECTORY, 'latest'),
    'The latest alias moves on every wrapped command. ' + SHELL_RECORD_HINT,
    { code: 'SHELL_RECORD_ALIAS' },
  )

  const roots = shellRecordRoots(root)
  const recordRoot =
    roots.find((candidate) => {
      try {
        lstatSync(resolveInside(candidate, named))
        return true
      } catch {
        return false
      }
    }) ?? root
  let directory = named
  let absolute = resolveInsideRuntimeLogs(
    recordRoot,
    directory,
    'A --shell record',
  )

  if (existsSync(absolute)) {
    const canonical = realpathSync(absolute)
    directory = path.relative(recordRoot, canonical).split(path.sep).join('/')
    absolute = resolveInsideRuntimeLogs(
      recordRoot,
      directory,
      'A --shell record',
    )
  }

  const recordPath = path.posix.join(directory, 'record.json')
  let raw: unknown

  try {
    raw = JSON.parse(readFileSync(path.join(absolute, 'record.json'), 'utf8'))
  } catch {
    raw = null
  }

  const pid = isRecord(raw) ? raw.pid : undefined

  invariant(
    typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
    `${recordPath} is missing or names no pid. Check the record name, or ` +
      'use the `pan watch --process` form that bin/pan-run prints when it ' +
      'writes no record.json.',
    { code: 'SHELL_RECORD_UNREADABLE' },
  )

  assertIndependentSubject(pid, isRecord(raw) ? raw.wrapper_pid : undefined)

  const recordedLabel =
    isRecord(raw) && typeof raw.label === 'string' ? raw.label.trim() : ''
  const nameLabel = /^\d{8}T\d{6}Z-(.+)-[0-9a-f]+$/u.exec(
    path.posix.basename(directory),
  )?.[1]

  return {
    root: recordRoot,
    directory,
    pid,
    label: recordedLabel || nameLabel || 'shell',
    output_path: path.posix.join(directory, 'output.log'),
    record_path: recordPath,
  }
}
