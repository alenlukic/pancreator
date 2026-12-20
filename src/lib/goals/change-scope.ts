/** Exact comparison trees, independent of route and Git's rename heuristics. */
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { gitRevParse, gitToplevel, runGit } from '../git/core.js'
import { gitWorkspaceSnapshot } from '../git.js'
import { sha256 } from '../io.js'

export type ChangeSelection =
  | { kind: 'commit' | 'range'; base: string; head: string }
  | { kind: 'dirty'; base: string }

export interface SelectedChange {
  path: string
  before: string | null
  after: string | null
  beforeMode: string | null
  afterMode: string | null
}

function tree(
  root: string,
  commit: string,
): Map<string, { mode: string; oid: string }> {
  return new Map(
    runGit(root, ['ls-tree', '-r', '-z', commit])
      .stdout.split('\0')
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf('\t')
        const [mode, , oid] = entry.slice(0, tab).split(' ')

        if (mode === undefined || oid === undefined) {
          throw new Error(`Malformed ls-tree entry: ${entry}`)
        }

        return [entry.slice(tab + 1), { mode, oid }]
      }),
  )
}

function workingBlob(
  root: string,
  relative: string,
): { mode: string; oid: string } | undefined {
  const absolute = path.join(root, relative)
  let stat

  try {
    stat = lstatSync(absolute)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }

    throw error
  }

  // Do not follow a symlink, nested checkout, or an unexpected special file.
  invariant(
    stat.isFile() && realpathSync(absolute) === absolute,
    `Unsupported selected workspace path: ${relative}`,
  )
  return {
    mode: stat.mode & 0o111 ? '100755' : '100644',
    oid: sha256(readFileSync(absolute)),
  }
}

/** Resolve one exact two-tree comparison; dirty includes committed, staged,
 * unstaged and untracked changes relative to the explicit base. */
export function selectChanges(workspace: string, selection: ChangeSelection) {
  const root = realpathSync(workspace)
  invariant(
    realpathSync(gitToplevel(root)) === root,
    'Selection requires the exact Git root',
  )
  const base = gitRevParse(root, selection.base)
  const head = gitRevParse(
    root,
    selection.kind === 'dirty' ? 'HEAD' : selection.head,
  )
  const before = tree(root, base)
  const committed = tree(root, head)

  const initial = selection.kind === 'dirty' ? gitWorkspaceSnapshot(root) : null
  const indexDigest =
    selection.kind === 'dirty'
      ? sha256(runGit(root, ['ls-files', '--stage', '-z']).stdout)
      : null
  const paths = [...new Set([...before.keys(), ...committed.keys()])].sort()
  const changes: SelectedChange[] = []

  if (selection.kind !== 'dirty') {
    for (const relative of paths) {
      const old = before.get(relative)
      const next = committed.get(relative)

      if (old?.oid === next?.oid && old?.mode === next?.mode) {
        continue
      }

      changes.push({
        path: relative,
        before: old?.oid ?? null,
        after: next?.oid ?? null,
        beforeMode: old?.mode ?? null,
        afterMode: next?.mode ?? null,
      })
    }
  } else {
    invariant(
      !runGit(root, ['ls-files', '-v', '-z'])
        .stdout.split('\0')
        .some((entry) => /^[a-zS] /u.test(entry)),
      'Selection cannot establish hidden index paths',
    )
    const diff = [
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--ignore-submodules=none',
    ]
    const changed = [
      ...runGit(root, [...diff, base, '--']).stdout.split('\0'),
      ...runGit(root, [...diff, '--cached', base, '--']).stdout.split('\0'),
    ].filter(Boolean)
    const untracked = runGit(root, [
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
    ])
      .stdout.split('\0')
      .filter(Boolean)

    for (const relative of [...new Set([...changed, ...untracked])].sort()) {
      const old = before.get(relative)
      const current = workingBlob(root, relative)
      // Old OID and new raw content digest are deliberately distinct formats.
      // The selection is a scope/currency record, not a blob equivalence test.
      changes.push({
        path: relative,
        before: old?.oid ?? null,
        after: current?.oid ?? null,
        beforeMode: old?.mode ?? null,
        afterMode: current?.mode ?? null,
      })
    }

    const final = gitWorkspaceSnapshot(root)
    invariant(
      initial?.head === head &&
        final.head === head &&
        initial.fingerprint === final.fingerprint,
      'Workspace moved during selection',
    )
  }

  return {
    root,
    kind: selection.kind,
    base,
    head,
    changes,
    fingerprint: initial?.fingerprint ?? null,
    indexDigest,
  }
}

export type ResolvedChangeSelection = ReturnType<typeof selectChanges>

/** Read precisely the selected blob, not HEAD's working copy. */
export function selectedText(
  scope: ResolvedChangeSelection,
  change: SelectedChange,
): string {
  invariant(
    scope.changes.some((item) => sha256(item) === sha256(change)) &&
      change.after !== null &&
      ['100644', '100755'].includes(change.afterMode ?? ''),
    'Not a selected ordinary file',
  )

  let bytes: Buffer

  if (scope.kind === 'dirty') {
    invariant(
      workingBlob(scope.root, change.path)?.oid === change.after,
      'Selected file changed before scan',
    )
    bytes = readFileSync(path.join(scope.root, change.path))
    invariant(
      sha256(bytes) === change.after,
      'Selected file changed during scan',
    )
  } else {
    const result = spawnSync('git', ['cat-file', 'blob', change.after], {
      cwd: scope.root,
      maxBuffer: 20 * 1024 * 1024,
    })
    invariant(result.status === 0, `Cannot read selected blob ${change.path}`)
    bytes = result.stdout
  }
  const text = bytes.toString('utf8')
  invariant(
    Buffer.from(text).equals(bytes) && !text.includes('\0'),
    'Selected blob is not UTF-8 prose or source',
  )
  return text
}

/** Conventional test files include colocated tests, not only tests/. Target
 * discovery may supply additional names; unknown target removals are reviewed
 * conservatively by legacy scoped-return callers. */
export function potentialTestPath(relative: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__|specs?)(?:\/|$)|(?:^|\/)(?:test_[^/]+|[^/]+_test\.[^/]+|[^/]+\.(?:test|spec)\.[^/]+)$/iu.test(
    relative,
  )
}
