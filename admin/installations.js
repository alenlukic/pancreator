import { execFile } from 'node:child_process'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'

import { installationUpdate } from './catalog.js'
import { build } from './public/args.js'

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function configuration(harness) {
  const read = (name) => {
    try {
      return json(path.join(harness, name))
    } catch {
      // Missing or malformed configuration belongs in the diagnostics.
      return null
    }
  }
  return { ...read('config.json'), ...read('config_overrides.json') }
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

function absolute(value) {
  if (
    typeof value !== 'string' ||
    !path.isAbsolute(value) ||
    value.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(value)
  ) {
    throw new Error('Choose an absolute local folder.')
  }
  return realpathSync(value)
}

export function commandEnvironment(harness, extra = {}) {
  const env = { ...process.env, PANCREATOR_ROOT: harness, ...extra }
  delete env.PANCREATOR_EXEC_ROOT
  delete env.PANCREATOR_STATE_ROOT
  // A console launched from another checkout must inspect the selected Git tree.
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
  ]) {
    delete env[key]
  }
  return env
}

function run(cwd, argv, harness = cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      argv[0],
      argv.slice(1),
      {
        cwd,
        timeout: 45_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...commandEnvironment(harness), GIT_OPTIONAL_LOCKS: '0' },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(new Error(stderr.trim() || message(error)))
        } else {
          resolve({ exit: error?.code ?? 0, stdout, stderr })
        }
      },
    )
  })
}

async function inspect(cwd, argv, harness, decode) {
  try {
    const result = await run(cwd, argv, harness)
    if (!result.stdout.trim()) {
      let detail = result.stderr.trim()
      try {
        detail = JSON.parse(detail).message || detail
      } catch {
        // Shell and operating system failures do not always return JSON.
      }
      throw new Error(
        detail || `Command exited with ${result.exit} without a report.`,
      )
    }
    const report = decode(JSON.parse(result.stdout))
    return report
  } catch (error) {
    return { state: 'unavailable', message: message(error) }
  }
}

export function installationRegistry(
  sourceRoot,
  file = path.join(sourceRoot, 'runtime', 'admin', 'installations.json'),
) {
  const source = realpathSync(sourceRoot)
  // The console also ships with the payload. It can still inspect its local
  // installation there, while indexed updates require a source checkout.
  const hasSource = !lstatSync(path.join(source, 'install.json'), {
    throwIfNoEntry: false,
  })
  const config = hasSource ? {} : configuration(source)
  const embeddedHere =
    !hasSource &&
    path.basename(source) === '.pancreator' &&
    config.installation_mode !== 'detached'
  const local = {
    id: 'local',
    kind: hasSource ? 'self' : embeddedHere ? 'embedded' : 'local',
    target: hasSource
      ? source
      : !embeddedHere && typeof config.workspace_root === 'string'
        ? path.resolve(source, config.workspace_root)
        : path.dirname(source),
    harness: source,
  }

  function registered() {
    let record
    try {
      record = json(file)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return []
      }
      throw new Error(
        `Cannot read the installation registry: ${message(error)}`,
      )
    }
    if (
      record?.schema_version !== 1 ||
      !Array.isArray(record.targets) ||
      !record.targets.every(
        (target) => typeof target === 'string' && path.isAbsolute(target),
      )
    ) {
      throw new Error('The installation registry has an invalid format.')
    }
    return record.targets
  }

  function embedded(raw) {
    const target = absolute(raw)
    const harness = path.join(target, '.pancreator')
    const markerPath = path.join(harness, 'install.json')
    if (
      !statSync(target).isDirectory() ||
      realpathSync(harness) !== harness ||
      !lstatSync(markerPath).isFile()
    ) {
      throw new Error(
        'Choose the target folder of an embedded Pancreator installation.',
      )
    }

    const marker = json(markerPath)
    if (
      !Number.isInteger(marker?.schema_version) ||
      typeof marker.version !== 'string' ||
      !marker.version.trim()
    ) {
      throw new Error('The embedded installation marker is invalid.')
    }
    const config = configuration(harness)
    if (config?.installation_mode && config.installation_mode !== 'embedded') {
      throw new Error('Only embedded installations can be registered.')
    }
    if (
      typeof config.workspace_root === 'string' &&
      path.resolve(harness, config.workspace_root) !== target
    ) {
      throw new Error(
        'The embedded installation is configured for a different workspace.',
      )
    }
    return {
      id: target,
      target,
      harness,
      kind: 'embedded',
      version: marker.version,
    }
  }

  function resolve(id) {
    if (id === 'local') {
      if (embeddedHere) {
        return { ...embedded(local.target), id }
      }
      return local
    }
    if (typeof id !== 'string' || !registered().includes(id)) {
      throw new Error('Select a registered installation.')
    }
    const entry = embedded(id)
    if (entry.id !== id) {
      throw new Error('The registered path now points to a different folder.')
    }
    return entry
  }

  function list() {
    return ['local', ...registered()].map((id) => {
      try {
        return resolve(id)
      } catch (error) {
        return {
          id,
          target: id === 'local' ? local.target : id,
          kind: 'embedded',
          unavailable: message(error),
        }
      }
    })
  }

  function register(target, dryRun) {
    let entry
    try {
      entry = embedded(target)
    } catch (error) {
      throw new Error(`Invalid embedded installation. ${message(error)}`)
    }
    const targets = registered()
    if (entry.harness === source || targets.includes(entry.id)) {
      return { status: 'duplicate', installation: entry }
    }
    if (dryRun) {
      return { status: 'eligible', installation: entry }
    }
    mkdirSync(path.dirname(file), { recursive: true })
    const staged = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(
        staged,
        JSON.stringify(
          { schema_version: 1, targets: [...targets, entry.id] },
          null,
          2,
        ) + '\n',
        { flag: 'wx', mode: 0o600 },
      )
      renameSync(staged, file)
    } finally {
      rmSync(staged, { force: true })
    }
    return { status: 'registered', installation: entry }
  }

  async function browse(value) {
    const directory = absolute(value ?? homedir())
    const entries = await readdir(directory, { withFileTypes: true })
    return {
      directory,
      parent: path.dirname(directory),
      folders: entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b)),
    }
  }

  async function updatePlan(entry) {
    if (!hasSource || entry.kind !== 'embedded') {
      return {
        status: 'unavailable',
        message:
          'Indexed updates require the self-development console and a registered embedded installation.',
      }
    }
    const { argv } = build(
      installationUpdate,
      {},
      { dryRun: true, target: entry.target },
    )
    let version
    try {
      version = readFileSync(path.join(source, 'VERSION'), 'utf8').trim()
      const result = await run(source, argv)
      if (result.exit) {
        return {
          status: 'refused',
          available_version: version,
          message:
            result.stderr.trim() ||
            result.stdout.trim() ||
            `Updater exited with ${result.exit}.`,
        }
      }
      const plan = JSON.parse(result.stdout)
      if (
        !['eligible', 'current'].includes(plan.status) ||
        plan.target !== entry.target ||
        ![plan.from, plan.to].every(
          (commit) =>
            typeof commit === 'string' && /^[a-f0-9]{40,64}$/.test(commit),
        )
      ) {
        throw new Error('Updater returned an invalid plan.')
      }
      return plan
    } catch (error) {
      return {
        status: 'unavailable',
        available_version: version,
        message: message(error),
      }
    }
  }

  async function status(id) {
    const entry = resolve(id)
    const { harness } = entry
    let version = entry.version
    let versionError
    try {
      version ??= readFileSync(path.join(harness, 'VERSION'), 'utf8').trim()
      if (!version) {
        throw new Error('Version metadata is empty.')
      }
    } catch (error) {
      versionError = message(error)
    }

    const [worktrees, diagnostics, update] = await Promise.all([
      inspect(
        source,
        ['./bin/pan', 'worktree', 'list', '--unmerged', '--json'],
        harness,
        (report) => {
          if (
            !Array.isArray(report.worktrees) ||
            report.worktrees.some((tree) => !tree.merge_status)
          ) {
            throw new Error(
              'Worktree inspection returned no merge information.',
            )
          }
          return {
            state: 'complete',
            pending: report.worktrees.filter(
              ({ dirty, merge_status }) =>
                dirty || merge_status.state === 'unmerged',
            ),
            unavailable: report.worktrees.filter(
              ({ merge_status }) => merge_status.state === 'unavailable',
            ),
          }
        },
      ),
      inspect(
        harness,
        ['./bin/pan', 'validate', '--json'],
        harness,
        (report) => {
          if (
            typeof report.ok !== 'boolean' ||
            !Array.isArray(report.errors) ||
            !Array.isArray(report.warnings)
          ) {
            throw new Error('Validation returned no diagnostics.')
          }
          return {
            state: report.ok ? 'clean' : 'issues',
            errors: report.errors,
            warnings: report.warnings,
          }
        },
      ),
      updatePlan(entry),
    ])

    const missing = ['config.json', 'runtime/repository-checks.json'].filter(
      (relative) =>
        !statSync(path.join(harness, relative), {
          throwIfNoEntry: false,
        })?.isFile(),
    )
    return {
      ...entry,
      version,
      versionError,
      missing,
      worktrees,
      diagnostics,
      update,
    }
  }

  return { browse, list, register, resolve, status, updatePlan }
}
