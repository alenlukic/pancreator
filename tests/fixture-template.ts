/**
 * The harness fixture template and the clones every test takes of it.
 *
 * This module is deliberately free of the engine and of every module that
 * reaches it. A test that only reads a fixture imports it directly, so an
 * engine change no longer drags that test into the impacted selection.
 * `tests/helpers.ts` re-exports the same names for the tests that also drive
 * runs.
 */
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { recordFixtureEvent } from './reporters/fixture-profile.js'
import { sharedTemplate } from './shared-template.js'
import { createTestTempDirectory } from './temp.js'

import { personaExecutorOf } from '../src/lib/executors/mapping.js'
import { isRecord } from '../src/lib/io.js'
import { readHarnessConfig } from '../src/lib/project-config.js'
import { syncCursorProjection } from '../src/lib/projection.js'

const REPO_ROOT = process.cwd()
const CURRENT_VERSION = readFileSync(
  path.join(REPO_ROOT, 'VERSION'),
  'utf8',
).trim()

// The suite runs one fixture per test file in parallel, so fixture setup shares
// the machine with every other suite. The limit guards against a hung Git
// process, not against a slow one.
const FIXTURE_GIT_TIMEOUT_MS = 180_000
const FIXTURE_GIT_MAX_BUFFER = 1_024 * 1_024
const FIXTURE_INVOLVEMENT_PROFILE = 'standard'
const FIXTURE_PASS_COMMAND = 'node -e "process.exit(0)"'

/** Cache key of the template every `createFixture` call clones. */
const MAIN_TEMPLATE_KEY = 'fixture:main'

function agentsSection(heading: string): string {
  const lines = readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8')
    .trim()
    .split('\n')
  const start = lines.findIndex((line) => line.trimEnd() === heading)

  if (start < 0) {
    throw new Error(`AGENTS.md no longer holds the section '${heading}'.`)
  }

  const depth = heading.match(/^#+/u)?.[0].length ?? 0
  let end = lines.length

  for (let index = start + 1; index < lines.length; index += 1) {
    const match = /^(#{1,6}) /u.exec(lines[index] ?? '')

    if (match && match[1].length <= depth) {
      end = index
      break
    }
  }

  return lines.slice(start, end).join('\n')
}

export const MAX_FIXTURE_TEMPLATE_BYTES = 30 * 1024 * 1024

export interface FixtureTemplateMeasurement {
  bytes: number
  files: number
}

export function measureFixtureTemplate(
  root: string,
): FixtureTemplateMeasurement {
  let bytes = 0
  let files = 0
  const pending = [root]

  while (pending.length > 0) {
    const directory = pending.pop()

    if (!directory) {
      continue
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name)

      if (entry.isDirectory()) {
        pending.push(target)
        continue
      }

      files += 1
      bytes += lstatSync(target).size
    }
  }

  return { bytes, files }
}

export function assertFixtureTemplateWithinLimit(
  measurement: FixtureTemplateMeasurement,
  limitBytes = MAX_FIXTURE_TEMPLATE_BYTES,
): void {
  if (measurement.bytes <= limitBytes) {
    return
  }

  const measuredMb = (measurement.bytes / (1024 * 1024)).toFixed(2)
  const limitMb = (limitBytes / (1024 * 1024)).toFixed(0)

  throw new Error(
    `Fixture template is ${measuredMb} MB (${measurement.bytes} bytes), ` +
      `over the ${limitMb} MB limit.`,
  )
}

export function fixtureGit(
  args: string[],
  options: { cwd: string; encoding: 'utf8' },
): string {
  return execFileSync('git', args, {
    cwd: options.cwd,
    encoding: options.encoding,
    timeout: FIXTURE_GIT_TIMEOUT_MS,
    maxBuffer: FIXTURE_GIT_MAX_BUFFER,
  })
}

/**
 * Pin the involvement profile a fixture run resolves.
 *
 * A fixture copies the repository configuration, so the checked-in operator
 * preference would otherwise decide which stages stop for approval in every
 * workflow test. Tests that need another profile select it explicitly.
 */
function pinFixtureInvolvement(root: string): void {
  const configPath = path.join(root, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    operator_involvement?: { active?: string }
  }

  if (!config.operator_involvement) {
    return
  }

  config.operator_involvement.active = FIXTURE_INVOLVEMENT_PROFILE

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
}

/**
 * Route fixture persona mappings through an in-host Cursor model.
 *
 * Fixture builds pass a provider alias backed by their local model_config.
 * Direct callers without that alias retain the shared Cursor fallback.
 */
export function pinFixtureCursorExecutors(
  config: Record<string, unknown>,
  cursorAlias?: string,
): void {
  const defaults = config.defaults as Record<string, unknown> | undefined

  if (!defaults) {
    return
  }

  const resolveAlias = (value: string): string => {
    const match =
      /^(anthropic|oai|open|cursor|google):(balanced|advanced|ultra)$/u.exec(
        value,
      )
    const aliases = match ? config[match[1]] : undefined
    const resolved = match && isRecord(aliases) ? aliases[match[2]] : undefined

    return typeof resolved === 'string' ? resolved : value
  }
  const cursorSpec =
    Object.values(defaults)
      .filter(
        (value): value is string =>
          typeof value === 'string' && value.length > 0,
      )
      .map(resolveAlias)
      .find((value) => personaExecutorOf(value) === 'cursor') ?? 'gpt-5.6-sol'

  const pin = (mapping: unknown): void => {
    if (!mapping || typeof mapping !== 'object') {
      return
    }

    const entries = mapping as Record<string, unknown>

    for (const [persona, value] of Object.entries(entries)) {
      if (persona === 'summary' || typeof value !== 'string' || value === '') {
        continue
      }

      if (cursorAlias) {
        entries[persona] = cursorAlias
      } else if (personaExecutorOf(resolveAlias(value)) !== 'cursor') {
        entries[persona] = cursorSpec
      }
    }
  }

  pin(defaults)

  for (const entry of Object.values(
    (config.configs as Record<string, unknown> | undefined) ?? {},
  )) {
    pin(entry)
    pin((entry as { personas?: unknown } | null)?.personas)
  }
}

/**
 * Keep fixture repository checks process-local.
 *
 * A fixture is its own repository, so its baselines resolve this file. Direct
 * Node commands preserve each profile's passing contract without paying for
 * an npm process that would only dispatch the fixture's stub scripts.
 */
function writeFixtureRepositoryChecks(root: string): void {
  const profile = (name: string, description: string) => ({
    description,
    probes: ['node --version'],
    commands: [`${FIXTURE_PASS_COMMAND} ${name}`],
  })

  writeFileSync(
    path.join(root, 'runtime', 'repository-checks.json'),
    `${JSON.stringify(
      {
        schema_version: 1,
        profiles: {
          configuration: profile(
            'configuration',
            'Validate fixture configuration.',
          ),
          static: profile('static', 'Run fixture static checks.'),
          fast: profile('fast', 'Run the fixture mainline tests.'),
          impacted: profile('impacted', 'Run fixture blast-radius tests.'),
          'impacted-integration': profile(
            'impacted-integration',
            'Run fixture integration blast-radius tests.',
          ),
          'impacted-release': profile(
            'impacted-release',
            'Run the fixture release-landing touch-set tests.',
          ),
          trace: {
            probes: [],
            commands: ['node --test "$PANCREATOR_TRACE_TEST_FILE"'],
          },
          secondary: profile('secondary', 'Run fixture secondary tests.'),
          full: profile('full', 'Run complete fixture verification.'),
        },
      },
      null,
      2,
    )}\n`,
  )
}

/**
 * Pin the model one persona resolves to in a fixture, in every named config.
 *
 * A fixture copies this checkout's effective configuration, so the operator's
 * untracked `config_overrides.json` would otherwise decide which model the
 * active config maps for the persona. The pin lives in `defaults` and no named
 * config shadows it, so the mapping is identical in every checkout. The Cursor
 * projection is re-synced so projected agent frontmatter agrees with it.
 */
export function pinFixturePersonaModel(
  root: string,
  persona: string,
  model: string,
): void {
  const configPath = path.join(root, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    configs?: Record<string, Record<string, unknown>>
  }
  const overridePath = path.join(root, 'config_overrides.json')
  const override = JSON.parse(readFileSync(overridePath, 'utf8')) as {
    defaults?: Record<string, string>
  }

  override.defaults = { ...override.defaults, [persona]: model }

  for (const entry of Object.values(config.configs ?? {})) {
    if (!entry || typeof entry !== 'object') {
      continue
    }

    delete entry[persona]

    if (typeof entry.personas === 'object' && entry.personas !== null) {
      delete (entry.personas as Record<string, unknown>)[persona]
    }
  }

  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  writeFileSync(overridePath, `${JSON.stringify(override, null, 2)}\n`)
  syncCursorProjection(root, { write: true })
}

export interface CloneTreeOptions {
  verbatimSymlinks?: boolean
}

/**
 * Copy a directory tree into `destination`, copy-on-write where the
 * filesystem offers it.
 *
 * `COPYFILE_FICLONE` asks for a reflink and degrades to a byte copy per file
 * when the filesystem has none, so one in-process call covers every platform.
 * The suite takes hundreds of these clones, and the `cp` process this
 * replaced charged a fork and exec for each one on top of the same per-file
 * clone syscalls.
 */
export function cloneTree(
  template: string,
  destination: string,
  options: CloneTreeOptions = {},
): void {
  cpSync(template, destination, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    ...(options.verbatimSymlinks ? { verbatimSymlinks: true } : {}),
  })
}

// Scratch space comes from tests/temp.ts, which allocates under the runner's
// per-run directory rather than the shared OS temp directory. Re-exported so
// existing imports from helpers keep working.
export { createTestTempDirectory } from './temp.js'

/** Populate and measure `root` with the harness fixture every test clones. */
function buildFixtureTemplate(root: string): FixtureTemplateMeasurement {
  for (const entry of [
    'governance',
    'library',
    'release',
    'docs',
    'target-extensions',
    '.pancreator',
  ]) {
    const source = path.join(REPO_ROOT, entry)

    // The generated function index describes this checkout's source, not the
    // fixture's, and the harness regenerates it at prepare.
    if (existsSync(source)) {
      cpSync(source, path.join(root, entry), {
        recursive: true,
        filter: (from) =>
          !from.startsWith(path.join(REPO_ROOT, 'docs', 'function-index')),
      })
    }
  }

  for (const entry of [
    'CHANGELOG.md',
    'README.md',
    'VERSION',
    'package-lock.json',
    '.gitignore',
    '.cursorignore',
  ]) {
    cpSync(path.join(REPO_ROOT, entry), path.join(root, entry))
  }

  // Fixtures receive this checkout's effective configuration, but keep model
  // aliases in config.json and the concrete model in config_overrides.json.
  // Operator toggles are pinned to defaults so a live checkout's preferences
  // do not change every fixture; a test that wants away mode enables it.
  const fixtureConfig = readHarnessConfig(
    REPO_ROOT,
    path.join(REPO_ROOT, 'config.json'),
  ) as Record<string, unknown>

  fixtureConfig.away_mode = { enabled: false }
  // Enabling the vscode host is an operator choice too; a test that needs it
  // enables it on its own fixture.
  fixtureConfig.hosts = ['cursor']
  const modelConfig = fixtureConfig.model_config as
    | Record<string, Record<string, string>>
    | undefined
  const configuredModel = modelConfig?.anthropic?.balanced
  const fixtureModel =
    typeof configuredModel === 'string' && configuredModel.startsWith('cursor:')
      ? configuredModel
      : 'cursor:gpt-5.6-sol'

  delete fixtureConfig.model_config
  pinFixtureCursorExecutors(fixtureConfig, 'anthropic:balanced')
  // Worktree provisioning on this checkout is a real dependency install and
  // build. A fixture's stub package scripts need neither, so the block is
  // dropped; a test that wants setup commands declares its own.
  delete fixtureConfig.worktrees
  // The operator's registry names absolute machine-local installation roots,
  // so a fixture that inherited it would reach outside its own tree.
  delete fixtureConfig.installations
  // A declared scratch root is a machine-local directory outside the fixture.
  delete fixtureConfig.test_scratch
  // Picker labels are per-machine Cursor UI selections.
  delete fixtureConfig.handoff
  // The spend sync host names this machine's deployed service.
  delete fixtureConfig.spend

  writeFileSync(
    path.join(root, 'config.json'),
    `${JSON.stringify(fixtureConfig, null, 2)}\n`,
  )
  writeFileSync(
    path.join(root, 'config_overrides.json'),
    `${JSON.stringify(
      {
        active_config: fixtureConfig.active_config,
        model_config: { anthropic: { balanced: fixtureModel } },
      },
      null,
      2,
    )}\n`,
  )

  pinFixtureInvolvement(root)

  mkdirSync(path.join(root, 'runtime', 'logs', 'orchestrator'), {
    recursive: true,
  })
  mkdirSync(path.join(root, 'runtime', 'logs', 'workflows'), {
    recursive: true,
  })
  mkdirSync(path.join(root, 'runtime', 'inbox'), { recursive: true })
  mkdirSync(path.join(root, 'runtime', 'backlog'), { recursive: true })
  mkdirSync(path.join(root, 'docs'), { recursive: true })
  mkdirSync(path.join(root, 'src'), { recursive: true })

  writeFixtureRepositoryChecks(root)

  writeFileSync(
    path.join(root, 'AGENTS.md'),
    [
      '# fixture',
      '',
      'Ad-hoc Subagent calls MUST omit `model` so they inherit the parent model unless the operator explicitly selects a model.',
      'Named personas retain their projected model routing through projected frontmatter and `config.json`.',
      '',
      agentsSection('## Mission and operating principles'),
      '',
      agentsSection('## Invariants'),
      '',
    ].join('\n'),
  )
  writeFileSync(
    path.join(root, 'request.md'),
    'Build a dependency-free workflow harness.\n',
  )
  writeFileSync(path.join(root, 'src', 'base.ts'), 'export const base = true\n')
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify(
      {
        name: 'pancreator-v2-prototype',
        version: CURRENT_VERSION,
        private: true,
        type: 'module',
        scripts: {
          check: 'node -e "process.exit(0)"',
          lint: 'node -e "process.exit(0)"',
          test: 'node -e "process.exit(0)"',
          'test:coverage': 'node -e "process.exit(0)"',
          validate: 'node -e "process.exit(0)"',
        },
      },
      null,
      2,
    ),
  )
  // The self-development template's full profile also runs the installer
  // smoke harness; the fixture answers with a passing stub so a full gate
  // (verify and remediate submission) can pass without the real installer.
  mkdirSync(path.join(root, 'bin'), { recursive: true })
  writeFileSync(path.join(root, 'bin', 'install'), '#!/bin/sh\nexit 0\n')
  chmodSync(path.join(root, 'bin', 'install'), 0o755)

  syncCursorProjection(root, { write: true })

  fixtureGit(['init', '-q'], { cwd: root, encoding: 'utf8' })
  fixtureGit(['config', 'user.email', 'fixture@example.com'], {
    cwd: root,
    encoding: 'utf8',
  })
  fixtureGit(['config', 'user.name', 'Fixture'], {
    cwd: root,
    encoding: 'utf8',
  })
  fixtureGit(['add', '.'], { cwd: root, encoding: 'utf8' })
  fixtureGit(['commit', '-qm', 'fixture'], { cwd: root, encoding: 'utf8' })
  // The baseline commit leaves several thousand loose objects, and every
  // clone of this template copies each one as its own file. Packing them once
  // here turns that per-clone cost into a handful of files.
  fixtureGit(['repack', '-a', '-d', '-q'], { cwd: root, encoding: 'utf8' })

  const measurement = measureFixtureTemplate(root)

  assertFixtureTemplateWithinLimit(measurement)

  return measurement
}

let fixtureTemplateRoot: string | null = null

function buildTemplateInThisProcess(): string {
  const started = performance.now()
  const root = createTestTempDirectory('v2-template-')

  const measurement = buildFixtureTemplate(root)

  recordFixtureEvent('template_build', performance.now() - started, measurement)

  return root
}

/**
 * The template this process clones. The suite run builds it once: the first
 * process to arrive builds and publishes it, the rest wait for that copy.
 */
function mainTemplate(): string {
  if (fixtureTemplateRoot) {
    return fixtureTemplateRoot
  }

  const shared = sharedTemplate(MAIN_TEMPLATE_KEY, (destination) => {
    const started = performance.now()

    mkdirSync(destination, { recursive: true })
    const measurement = buildFixtureTemplate(destination)

    recordFixtureEvent(
      'template_build',
      performance.now() - started,
      measurement,
    )

    return null
  })

  fixtureTemplateRoot = shared?.path ?? buildTemplateInThisProcess()

  return fixtureTemplateRoot
}

function cloneFixtureTemplate(template: string): string {
  const started = performance.now()
  const root = createTestTempDirectory('v2-')

  cloneTree(template, root)
  recordFixtureEvent('template_clone', performance.now() - started)

  return root
}

let sharedFixtureRoot: string | null = null

/**
 * One fixture clone per process for tests that only read. A test that writes
 * into its root must use createFixture(), because a shared root keeps every
 * earlier write.
 */
export function sharedFixture(): string {
  sharedFixtureRoot ??= createFixture()

  return sharedFixtureRoot
}

export function createFixture(): string {
  return cloneFixtureTemplate(mainTemplate())
}
