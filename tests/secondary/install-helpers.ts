import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { cloneTree } from '../fixture-template.js'
import { recordFixtureEvent } from '../reporters/fixture-profile.js'
import { createTestTempDirectory } from '../temp.js'

export const REPO_ROOT = process.cwd()
export const INSTALLER = path.join(REPO_ROOT, 'bin', 'install')
export const RELEASE_FIXTURE_VERSION = '0.1.0'

export interface CommandResult {
  stdout: string
  stderr: string
  status: number | null
}

export interface InstallMarker {
  schema_version: number
  version: string
  source_commit: string
  source_dirty: boolean
  source_indexed: boolean
  payload_entries: string[]
  payload_files: Array<{ path: string; sha256: string }>
  cursor_files: Array<{ path: string; sha256: string }>
}

export function makeSkeletonProject(): string {
  const project = createTestTempDirectory('pancreator-embed-')

  writeFileSync(path.join(project, 'README.md'), '# skeleton\n')

  return project
}

export function run(
  executable: string,
  args: string[],
  cwd = REPO_ROOT,
): CommandResult {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  return {
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  }
}

export function runInstaller(
  project: string,
  args: string[] = [],
): CommandResult {
  const hasExplicitSource = args.some(
    (arg) =>
      arg === '--pancreator-root' || arg.startsWith('--pancreator-root='),
  )
  const sourceArgs = hasExplicitSource
    ? []
    : ['--pancreator-root', releaseFixtureSource()]

  return run(INSTALLER, [
    '--target',
    project,
    '--skip-dependencies',
    '--skip-shell-alias',
    ...sourceArgs,
    ...args,
  ])
}

/**
 * Run the installed `bin/pan` wrapper inside a `--skip-dependencies`
 * project. That install carries no toolchain of its own, so its own
 * on-demand build (`bin/build` inside `.pancreator`) can only find `tsc`
 * through whichever PATH the parent process supplies. Prefixing PATH with
 * this checkout's own `node_modules/.bin` supplies it; `@types/node`
 * resolves because every test fixture is created under this checkout's own
 * scratch root (`createTestTempDirectory`), so TypeScript's upward
 * directory walk from the installed `tsconfig.json` reaches this checkout's
 * `node_modules/@types` on its own.
 */
export function runInstalledPan(
  project: string,
  args: string[],
): CommandResult {
  const installedNodeModules = path.join(project, '.pancreator', 'node_modules')

  // A `--skip-dependencies` install carries no node_modules of its own, so
  // TypeScript's ambient `types: ["node"]` entry can only resolve through a
  // `node_modules/@types` an ancestor directory of the installed
  // tsconfig.json supplies. This checkout's own `test_scratch.root` puts
  // fixtures outside this repository tree (see config.json), so that
  // directory walk never reaches this repo's own node_modules on its own.
  // Linking it in is test-only scaffolding: it stands in for whatever
  // toolchain a real installation shares with its host, and lets the
  // installed harness's own on-demand build actually run `tsc`, which is
  // the whole point of a test that exercises HR-002.
  if (!existsSync(installedNodeModules)) {
    symlinkSync(
      path.join(REPO_ROOT, 'node_modules'),
      installedNodeModules,
      'dir',
    )
  }

  const result = spawnSync(
    path.join(project, '.pancreator', 'bin', 'pan'),
    args,
    {
      cwd: project,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(REPO_ROOT, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`,
      },
    },
  )

  return {
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  }
}

export function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

/** Read a persona mapping from a named config, whether flat or nested. */
export function namedConfigPersona(
  namedConfig: Record<string, unknown> | undefined,
  persona: string,
): string | undefined {
  if (namedConfig === undefined) {
    return undefined
  }

  const direct = namedConfig[persona]
  const nested = (
    namedConfig.personas as Record<string, unknown> | undefined
  )?.[persona]

  return typeof nested === 'string'
    ? nested
    : typeof direct === 'string'
      ? direct
      : undefined
}

export function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function buildReleaseFixtureTemplate(): string {
  const fixture = createTestTempDirectory('pancreator-release-template-')

  const sourceVersion = readFileSync(
    path.join(REPO_ROOT, 'VERSION'),
    'utf8',
  ).trim()
  const entries = [
    '.gitignore',
    '.npmrc',
    '.prettierignore',
    'README.md',
    'CHANGELOG.md',
    'VERSION',
    'admin',
    'bin',
    'docs',
    'governance',
    'library',
    'package-lock.json',
    'package.json',
    'prettier.config.js',
    'config.json',
    'release',
    'src',
    'target-extensions',
    'tests',
    'tsconfig.json',
    'utilities',
  ]

  for (const entry of entries) {
    cpSync(path.join(REPO_ROOT, entry), path.join(fixture, entry), {
      recursive: true,
      filter: (source) =>
        source !== path.join(REPO_ROOT, 'admin', 'node_modules'),
    })
  }

  // A release payload is already built. Installer tests skip dependency
  // installation, so carry the compiled runtime that the installer copies into
  // staging and uses for maintenance migrations.
  cpSync(path.join(REPO_ROOT, 'dist'), path.join(fixture, 'dist'), {
    recursive: true,
  })

  // The tracked config.json uses provider-tier aliases, with executor-specific
  // model strings in the untracked overrides. Keep the operator's enabled
  // hosts out so installer tests start from the tracked default.
  if (existsSync(path.join(REPO_ROOT, 'config_overrides.json'))) {
    const overrides = readJson<Record<string, unknown>>(
      path.join(REPO_ROOT, 'config_overrides.json'),
    )

    delete overrides.hosts

    writeFileSync(
      path.join(fixture, 'config_overrides.json'),
      `${JSON.stringify(overrides, null, 2)}\n`,
    )
  }

  writeFileSync(path.join(fixture, 'VERSION'), `${RELEASE_FIXTURE_VERSION}\n`)

  const packagePath = path.join(fixture, 'package.json')
  const packageDocument = readJson<{ version?: string }>(packagePath)

  if (packageDocument.version !== sourceVersion) {
    throw new Error('release fixture package version does not match VERSION')
  }

  packageDocument.version = RELEASE_FIXTURE_VERSION

  writeFileSync(packagePath, `${JSON.stringify(packageDocument, null, 2)}\n`)

  const lockPath = path.join(fixture, 'package-lock.json')
  const lockDocument = readJson<{
    version?: string
    packages?: Record<string, { version?: string }>
  }>(lockPath)
  const rootPackage = lockDocument.packages?.['']

  if (
    lockDocument.version !== sourceVersion ||
    rootPackage?.version !== sourceVersion
  ) {
    throw new Error('release fixture lock version does not match VERSION')
  }

  lockDocument.version = RELEASE_FIXTURE_VERSION
  rootPackage.version = RELEASE_FIXTURE_VERSION

  writeFileSync(lockPath, `${JSON.stringify(lockDocument, null, 2)}\n`)

  const documentationPath = path.join(fixture, 'docs/embedded-installation.md')

  if (existsSync(documentationPath)) {
    writeFileSync(
      documentationPath,
      readFileSync(documentationPath, 'utf8').replaceAll(
        sourceVersion,
        RELEASE_FIXTURE_VERSION,
      ),
    )
  }

  writeFileSync(
    path.join(fixture, 'CHANGELOG.md'),
    `# Changelog\n\n## [${RELEASE_FIXTURE_VERSION}] - 2026-09-01\n\n### Changed\n\n- Build the release fixture.\n`,
  )

  writeFileSync(
    path.join(fixture, 'release', 'index.json'),
    '{\n  "schema_version": 1,\n  "releases": []\n}\n',
  )
  chmodSync(path.join(fixture, 'bin', 'install'), 0o755)
  chmodSync(path.join(fixture, 'bin', 'install-support'), 0o755)
  chmodSync(path.join(fixture, 'bin', 'update'), 0o755)

  git(fixture, ['init', '-q'])
  git(fixture, ['config', 'user.email', 'fixture@example.com'])
  git(fixture, ['config', 'user.name', 'Fixture'])
  git(fixture, ['add', '.'])
  git(fixture, ['commit', '-qm', `release ${RELEASE_FIXTURE_VERSION}`])

  const release01 = git(fixture, ['rev-parse', 'HEAD'])

  writeFileSync(
    path.join(fixture, 'release', 'index.json'),
    `${JSON.stringify(
      {
        schema_version: 1,
        releases: [{ version: RELEASE_FIXTURE_VERSION, commit: release01 }],
      },
      null,
      2,
    )}\n`,
  )
  git(fixture, ['add', 'release/index.json'])
  git(fixture, ['commit', '-qm', `index ${RELEASE_FIXTURE_VERSION}`])

  return fixture
}

// The installer records no absolute path inside the target, so a copy of one
// installed skeleton is itself a valid installed project. Treat the template as
// read-only: every test that mutates or refreshes MUST clone it first.
let installedTemplate: string | null = null

export function installedProjectTemplate(): string {
  if (installedTemplate === null) {
    const started = performance.now()
    const project = makeSkeletonProject()

    const result = runInstaller(project)

    if (result.status !== 0) {
      throw new Error(
        `installed-project template failed to build: ${result.stderr}`,
      )
    }

    recordFixtureEvent('template_build', performance.now() - started)
    installedTemplate = project
  }

  return installedTemplate
}

export function cloneInstalledProject(): string {
  const template = installedProjectTemplate()

  const started = performance.now()
  const project = createTestTempDirectory('pancreator-embed-')

  cloneTree(template, project, { verbatimSymlinks: true })
  recordFixtureEvent('template_clone', performance.now() - started)

  return project
}

export function gitInit(project: string): void {
  git(project, ['init', '-q'])
  git(project, ['config', 'user.email', 'fixture@example.com'])
  git(project, ['config', 'user.name', 'Fixture'])
}

let releaseFixtureTemplate: string | null = null

function releaseFixtureSource(): string {
  if (releaseFixtureTemplate === null) {
    releaseFixtureTemplate = buildReleaseFixtureTemplate()
  }

  return releaseFixtureTemplate
}

export function createReleaseFixture(): string {
  const fixture = createTestTempDirectory('pancreator-release-source-')

  cloneTree(releaseFixtureSource(), fixture)

  return fixture
}
