/**
 * Untracked local configuration files, such as `.env`, copied from the target
 * checkout into its worktrees.
 *
 * Git checks out tracked files only, so a worktree starts without the local
 * configuration the application and its tests read. Every message here names
 * paths and never file contents, because these files usually hold secrets.
 */

import {
  accessSync,
  appendFileSync,
  constants,
  copyFileSync,
  lstatSync,
  realpathSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import path from 'node:path'

import { invariant, PanError } from '../errors.js'
import {
  gitCommonDir,
  gitToplevel,
  isGitRepository,
  runGit,
} from '../git/core.js'
import { ensureDir, fileExists, readText } from '../io.js'
import {
  configuredWorkspaceRoot,
  isCopyableLocalFile,
  isEmbeddedInstallation,
  worktreesConfig,
} from '../project-config.js'
import { repositoryChecksPath } from '../repository-checks/paths.js'

const ENV_PATHSPECS = [':(top,glob)**/.env', ':(top,glob)**/.env.*']
const ENV_FILE = /^\.env(?:\..+)?$/u
/** Templates and backups are not configuration that an application reads. */
const ENV_TEMPLATE_OR_BACKUP =
  /(?:\.(?:example|sample|template|dist|bak|backup|old|orig|swp)|~)$/iu

/** Installed dependencies, which each worktree needs to have for itself. */
const DEPENDENCY_DIRECTORIES = new Set(['node_modules', '.venv', 'venv'])

const EXCLUDE_COMMENT = '# Local files that Pancreator copied into a worktree'

/** Local files one worktree needs, checked before anything is created. */
export interface LocalFilePlan {
  /** Checkout that holds the original files. */
  source: string
  /** Repository-relative paths, sorted. */
  paths: string[]
  /** Repository-relative paths the worktree links to instead of copying. */
  links: string[]
}

export interface LocalFileCopyResult {
  copied: string[]
  linked: string[]
  /** One line for each path that needs operator attention. */
  notices: string[]
}

/**
 * Checkout the local files come from: the configured workspace, or the main
 * checkout when the worktree belongs to another repository.
 */
function localFileSource(
  root: string,
  repositoryRoot: string,
): { source: string; configured: boolean } {
  const workspace = path.resolve(root, configuredWorkspaceRoot(root))
  const commonDir = gitCommonDir(repositoryRoot)

  if (isGitRepository(workspace) && gitCommonDir(workspace) === commonDir) {
    return { source: gitToplevel(workspace), configured: true }
  }

  return {
    source:
      path.basename(commonDir) === '.git'
        ? path.dirname(commonDir)
        : gitToplevel(repositoryRoot),
    configured: false,
  }
}

function listFiles(checkout: string, args: string[]): string[] {
  return runGit(checkout, ['ls-files', '-z', ...args])
    .stdout.split('\0')
    .filter(Boolean)
}

/**
 * Untracked `.env` files of a checkout. `--directory` keeps Git out of wholly
 * ignored directories, which is where dependencies, caches, and nested
 * worktrees live.
 */
function untrackedEnvFiles(source: string): string[] {
  const untracked = ['--others', '--exclude-standard']

  return [
    ...listFiles(source, [
      ...untracked,
      '--ignored',
      '--directory',
      '--',
      ...ENV_PATHSPECS,
    ]),
    ...listFiles(source, [...untracked, '--', ...ENV_PATHSPECS]),
  ].filter((relative) => {
    const name = path.posix.basename(relative)

    return (
      !relative.endsWith('/') &&
      ENV_FILE.test(name) &&
      !ENV_TEMPLATE_OR_BACKUP.test(name) &&
      isCopyableLocalFile(relative)
    )
  })
}

/** The given paths the checkout tracks, in its index or at HEAD. */
function trackedPaths(checkout: string, paths: string[]): Set<string> {
  return new Set(
    paths.length === 0
      ? []
      : listFiles(checkout, [
          '--with-tree=HEAD',
          '--',
          ...paths.map((relative) => `:(top,literal)${relative}`),
        ]),
  )
}

/** True for any directory entry, a broken symbolic link included. */
function entryExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error
    ? String(error.code)
    : 'unknown error'
}

/** Why a source file cannot be copied, or null when it can. */
function sourceProblem(source: string, relative: string): string | null {
  const absolute = path.join(source, relative)

  try {
    if (!statSync(absolute).isFile()) {
      return 'it is not a regular file'
    }

    accessSync(absolute, constants.R_OK)
  } catch (error) {
    const code = errorCode(error)

    if (code !== 'ENOENT') {
      return `it cannot be read (${code})`
    }

    return entryExists(absolute)
      ? 'it is a broken symbolic link'
      : 'it does not exist'
  }

  const directory = path.dirname(absolute)

  return isGitRepository(directory) && gitToplevel(directory) === source
    ? null
    : 'its directory is outside this checkout'
}

/**
 * The embedded installation's check configuration, as a path in the target
 * checkout. Target code that reads `.pancreator/runtime/repository-checks.json`
 * finds nothing in a worktree, because Git never checks the harness out. A
 * link keeps one authority, where a copy would go stale. It names this one
 * file, so no other runtime state is shared.
 */
function linkedChecksConfig(root: string, source: string): string[] {
  const config = repositoryChecksPath(root)

  if (!isEmbeddedInstallation(root) || !fileExists(config)) {
    return []
  }

  const harness = path.relative(source, realpathSync(root))

  return harness === '' || harness.startsWith('..') || path.isAbsolute(harness)
    ? []
    : [
        path
          .join(harness, path.relative(root, config))
          .split(path.sep)
          .join('/'),
      ]
}

/**
 * Decide which local files a worktree of `repositoryRoot` needs, and refuse
 * when one cannot be copied. Pass `worktreePath` for a worktree that already
 * exists, so a file it holds needs no original. Throws `PanError`
 * `WORKTREE_LOCAL_FILE_UNAVAILABLE`. Writes nothing, so a caller can run it
 * before it creates the worktree.
 */
export function planLocalFiles(
  root: string,
  repositoryRoot: string,
  worktreePath?: string,
): LocalFilePlan {
  const config = worktreesConfig(root)
  const { source, configured } = localFileSource(root, repositoryRoot)

  if (worktreePath && gitToplevel(worktreePath) === source) {
    return { source, paths: [], links: [] }
  }

  // Declared paths describe the configured target, so they do not apply to a
  // worktree of another repository.
  const declared = configured
    ? config.local_files.map((entry) => path.posix.normalize(entry))
    : []
  const candidates = [
    ...new Set([
      ...(config.copy_env_files ? untrackedEnvFiles(source) : []),
      ...declared,
    ]),
  ]
    .filter(
      (relative) =>
        !worktreePath || !entryExists(path.join(worktreePath, relative)),
    )
    .sort()
  const tracked = trackedPaths(source, candidates)
  const paths = candidates.filter((relative) => !tracked.has(relative))

  for (const relative of paths) {
    const problem = sourceProblem(source, relative)

    if (problem) {
      throw new PanError(
        `Cannot copy the local file '${relative}' from '${source}' into a ` +
          `worktree: ${problem}. ` +
          (declared.includes(relative)
            ? 'Correct the file, or remove it from worktrees.local_files in ' +
              'the Pancreator configuration.'
            : 'Correct the file, or set worktrees.copy_env_files to false in ' +
              'the Pancreator configuration.'),
        {
          code: 'WORKTREE_LOCAL_FILE_UNAVAILABLE',
          details: { file: relative, source },
        },
      )
    }
  }

  return {
    source,
    paths,
    links: configured ? linkedChecksConfig(root, source) : [],
  }
}

/**
 * Dependency directories the source checkout has installed and a worktree
 * lacks. Git lists an ignored directory without reading its contents.
 */
export function missingDependencies(
  root: string,
  worktreePath: string,
): string[] {
  const checkout = gitToplevel(worktreePath)
  const { source } = localFileSource(root, checkout)

  if (source === checkout) {
    return []
  }

  return listFiles(source, [
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ])
    .map((entry) => entry.replace(/\/$/u, ''))
    .filter(
      (relative) =>
        DEPENDENCY_DIRECTORIES.has(path.posix.basename(relative)) &&
        entryExists(path.join(checkout, path.posix.dirname(relative))) &&
        !entryExists(path.join(checkout, relative)),
    )
    .sort()
}

/** The given paths Git would report as untracked changes in a worktree. */
function visiblePaths(worktreePath: string, paths: string[]): string[] {
  if (paths.length === 0) {
    return []
  }

  const result = runGit(
    worktreePath,
    ['check-ignore', '--no-index', '-z', '--stdin'],
    { allowFailure: true, input: paths.join('\0') },
  )

  // Exit status 1 means that Git ignores none of the paths.
  invariant(
    result.status === 0 || result.status === 1,
    `git check-ignore failed in '${worktreePath}': ${result.stderr}`,
    { code: 'GIT_FAILED' },
  )

  const ignored = new Set(result.stdout.split('\0'))

  return paths.filter((relative) => !ignored.has(relative))
}

/**
 * Ignore paths through `info/exclude`, which every checkout of the clone
 * shares and Git never commits.
 */
function excludePaths(worktreePath: string, paths: string[]): void {
  const excludePath = path.resolve(
    worktreePath,
    runGit(worktreePath, [
      'rev-parse',
      '--git-path',
      'info/exclude',
    ]).stdout.trim(),
  )
  const existing = fileExists(excludePath) ? readText(excludePath) : ''

  ensureDir(path.dirname(excludePath))
  appendFileSync(
    excludePath,
    [
      existing === '' || existing.endsWith('\n') ? '' : '\n',
      ...(existing.includes(EXCLUDE_COMMENT) ? [] : [`${EXCLUDE_COMMENT}\n`]),
      ...paths.map(
        (relative) => `/${relative.replace(/[\\*?[\]]| $/gu, '\\$&')}\n`,
      ),
    ].join(''),
  )
}

/** Whether every existing parent of a path is a real directory. */
function hasPlainParents(checkout: string, relative: string): boolean {
  const segments = relative.split('/').slice(0, -1)

  return segments.every((_, index) => {
    const stat = lstatSync(
      path.join(checkout, ...segments.slice(0, index + 1)),
      { throwIfNoEntry: false },
    )

    return stat === undefined || stat.isDirectory()
  })
}

/**
 * Copy the planned files into a worktree, with their permissions, and make the
 * planned links. A path the worktree tracks or already holds is left alone.
 * Neither shows as a workspace change: a path Git does not ignore is excluded
 * first, and one the repository's own rules keep visible is skipped. Throws
 * `PanError` `WORKTREE_LOCAL_FILE_COPY_FAILED` when a copy or link fails.
 */
export function copyPlannedLocalFiles(
  plan: LocalFilePlan,
  worktreePath: string,
): LocalFileCopyResult {
  const notices: string[] = []
  const links = new Set(plan.links)
  const planned = [...plan.paths, ...plan.links]
  const tracked = trackedPaths(worktreePath, planned)
  const missing = planned.filter((relative) => {
    if (tracked.has(relative)) {
      return false
    }

    if (!hasPlainParents(worktreePath, relative)) {
      notices.push(
        `Did not copy local file '${relative}': its directory is not a ` +
          'plain directory in the worktree.',
      )

      return false
    }

    return !entryExists(path.join(worktreePath, relative))
  })
  const unignored = visiblePaths(worktreePath, missing)

  if (unignored.length > 0) {
    excludePaths(worktreePath, unignored)
  }

  const stillVisible = new Set(visiblePaths(worktreePath, unignored))

  for (const relative of unignored) {
    notices.push(
      stillVisible.has(relative)
        ? `Did not copy local file '${relative}': the repository's ignore ` +
            'rules keep it visible to Git. Commit it, or ignore it.'
        : `Added local file '${relative}' to .git/info/exclude, because Git ` +
            'did not ignore it.',
    )
  }

  const copied: string[] = []
  const linked: string[] = []

  for (const relative of missing) {
    if (stillVisible.has(relative)) {
      continue
    }

    const target = path.join(worktreePath, relative)

    try {
      ensureDir(path.dirname(target))

      if (links.has(relative)) {
        symlinkSync(path.join(plan.source, relative), target)
        linked.push(relative)
        continue
      }

      // The resolved path makes a linked original arrive as a regular file.
      copyFileSync(
        realpathSync(path.join(plan.source, relative)),
        target,
        constants.COPYFILE_EXCL,
      )
      copied.push(relative)
    } catch (error) {
      if (errorCode(error) === 'EEXIST' && entryExists(target)) {
        continue
      }

      throw new PanError(
        `Failed to copy the local file '${relative}' from '${plan.source}' ` +
          `into '${worktreePath}' (${errorCode(error)}).`,
        {
          code: 'WORKTREE_LOCAL_FILE_COPY_FAILED',
          details: { file: relative, source: plan.source, target },
        },
      )
    }
  }

  return { copied, linked, notices }
}

/** Copy the local files an existing worktree lacks. */
export function fillLocalFiles(
  root: string,
  worktreePath: string,
): LocalFileCopyResult {
  const checkout = gitToplevel(worktreePath)

  return copyPlannedLocalFiles(
    planLocalFiles(root, checkout, checkout),
    checkout,
  )
}

/** Progress lines for one copy: the copied and linked paths, then each notice. */
export function describeLocalFiles(result: LocalFileCopyResult): string[] {
  return [
    ...(result.copied.length > 0
      ? [`copied local files into the worktree: ${result.copied.join(', ')}`]
      : []),
    ...(result.linked.length > 0
      ? [`linked local files into the worktree: ${result.linked.join(', ')}`]
      : []),
    ...result.notices,
  ]
}
