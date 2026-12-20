/**
 * Harness-owned post-plan environment preflight stage (`standard/preflight`).
 *
 * Probes implementation, testing, and QA readiness using independently keyed
 * probe records so unchanged lanes are reused and only changed or previously
 * blocked lanes refresh. Readiness never substitutes for real repository
 * checks or QA execution.
 */
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { fileExists, isDirectory, isRecord, readText, sha256 } from '../io.js'
import { resolveWriteSandbox } from '../executors/write-sandbox.js'
import { repositoryChecksConfigDigest } from '../gate-cache.js'
import { resolveReconciliationFallbackProfile } from '../reconciliation-profile.js'
import { panCommand } from '../project-config.js'
import {
  loadRepositoryChecks,
  type RepositoryChecksConfig,
} from '../repository-checks.js'
import { readPlanHints, type PlanHints } from './preflight-plan.js'
import { now, writeDecision } from '../state.js'
import type {
  PreflightProbeLane,
  PreflightProbeRecord,
  RunPreflightState,
  RunState,
  StageDefinition,
  WorkflowDefinition,
} from '../types.js'
import { persistRun, recordRunAdvisories, workspaceDirectory } from './core.js'
import { ensureWorkspaceProvisioned } from './baselines.js'
import { collectStageRepositoryCheckProfiles } from './profiles.js'
import { applyTransition } from './transition.js'
import {
  isLauncherExecutionFailure,
  resolveVerificationExecutionLauncher,
} from './verification-execution-launcher.js'
import { runVerificationExecutionProcess } from './verification-execution-process.js'

const OPTIONAL_CHECK_PROFILES = new Set([
  'impacted',
  'static',
  'configuration',
  'impacted-integration',
])

const SHELL_BUILTINS = new Set([
  'true',
  'false',
  ':',
  'echo',
  'printf',
  'test',
  '[',
  'cd',
  'export',
  'set',
  'unset',
  'env',
  'exec',
])

const PYTHON_BASENAME = /^python3?(?:\.\d+)*$/u
const NODE_BASENAME = /^node$/u

export interface PreflightExecutionOptions {
  env?: NodeJS.ProcessEnv
  onProgress?: (line: string) => void
}

function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

function isExecutableAvailable(
  token: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!token || SHELL_BUILTINS.has(token)) {
    return true
  }

  if (token.includes('/') || token.includes('\\')) {
    const resolved = path.isAbsolute(token)
      ? token
      : path.resolve(workspace, token)

    try {
      if (!statSync(resolved).isFile()) {
        return false
      }
      accessSync(resolved, constants.X_OK)
      return true
    } catch {
      return false
    }
  }

  const dirs = (env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)

  for (const dir of dirs) {
    const candidate = path.join(dir, token)

    try {
      if (!statSync(candidate).isFile()) {
        continue
      }
      accessSync(candidate, constants.X_OK)
      return true
    } catch {
      continue
    }
  }

  return false
}

function extractLeadingCommandToken(command: string): string | null {
  const trimmed = command.trim()

  if (!trimmed) {
    return null
  }

  const tokens = trimmed.split(/\s+/u)
  let index = 0

  while (index < tokens.length) {
    const raw = tokens[index]

    if (raw === undefined) {
      break
    }

    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      index += 1
      continue
    }

    if (raw === 'env') {
      index += 1
      continue
    }

    return raw.replace(/^['"]|['"]$/gu, '')
  }

  return null
}

function configuredProfileNames(checks: RepositoryChecksConfig): string[] {
  return Object.entries(checks.profiles)
    .filter(([, profile]) => profile.commands.length > 0)
    .map(([name]) => name)
}

function reuseOrCreate(
  lane: PreflightProbeLane,
  inputKey: string,
  previous: PreflightProbeRecord | undefined,
  run: () => Omit<
    PreflightProbeRecord,
    'lane' | 'input_key' | 'checked_at' | 'reused' | 'run_count' | 'reuse_count'
  >,
): PreflightProbeRecord {
  if (
    previous &&
    previous.status === 'ready' &&
    previous.input_key === inputKey
  ) {
    return {
      ...previous,
      checked_at: now(),
      reused: true,
      reuse_count: previous.reuse_count + 1,
    }
  }

  const outcome = run()
  return {
    lane,
    input_key: inputKey,
    checked_at: now(),
    reused: false,
    run_count: (previous?.run_count ?? 0) + 1,
    reuse_count: previous?.reuse_count ?? 0,
    ...outcome,
  }
}

function implementationProbeKey(
  root: string,
  workspace: string,
  state: RunState,
  planHints: PlanHints,
): string {
  let setupInfo: unknown = null

  try {
    const checks = loadRepositoryChecks(root, workspace)
    setupInfo = checks.setup ?? null
  } catch {
    setupInfo = 'unreadable'
  }

  const extensions = [
    ...new Set(planHints.files.map((file) => path.extname(file).toLowerCase())),
  ].sort()

  return sha256(
    JSON.stringify({
      lane: 'implementation',
      workspace,
      worktree: state.managed_worktree ?? null,
      workspace_exists: isDirectory(workspace),
      dependencies: [
        'node_modules',
        '.venv',
        'package-lock.json',
        'poetry.lock',
        'uv.lock',
        'requirements.txt',
      ].map((name) => {
        const stat = statSync(path.join(workspace, name), {
          throwIfNoEntry: false,
        })
        return stat && [stat.ino, stat.mtimeMs]
      }),
      workspace_setup_status: state.workspace_setup?.status ?? null,
      setup: setupInfo,
      extensions,
    }),
  )
}

function runImplementationProbe(
  root: string,
  workspace: string,
  state: RunState,
  workflow: WorkflowDefinition,
  planHints: PlanHints,
  env: NodeJS.ProcessEnv,
  onProgress?: (line: string) => void,
): Omit<
  PreflightProbeRecord,
  'lane' | 'input_key' | 'checked_at' | 'reused' | 'run_count' | 'reuse_count'
> {
  const recoveryAttempted: string[] = []

  if (!isDirectory(workspace)) {
    return {
      status: 'blocked',
      summary: `Bound workspace directory does not exist: ${workspace}`,
      blocker: {
        reason: `Workspace directory '${workspace}' is missing or inaccessible.`,
        operator_action:
          'Restore or recreate the bound worktree/workspace directory, then resume the run.',
      },
    }
  }

  const previousSetupStatus = state.workspace_setup?.status
  const setupFailed = ensureWorkspaceProvisioned(
    root,
    state,
    workflow,
    onProgress,
  )

  if (
    previousSetupStatus !== state.workspace_setup?.status &&
    state.workspace_setup?.status === 'passed'
  ) {
    recoveryAttempted.push(
      'Provisioned bound workspace via declared setup commands.',
    )
  }

  if (setupFailed) {
    return {
      status: 'blocked',
      summary: 'Workspace setup provisioning failed.',
      ...(recoveryAttempted.length > 0
        ? { recovery_attempted: recoveryAttempted }
        : {}),
      blocker: {
        reason:
          state.pause_reason ??
          'Declared workspace setup commands failed to provision the workspace.',
        operator_action:
          'Repair the workspace setup or missing host dependency, then resume the run.',
      },
    }
  }

  let probeDir: string | undefined

  try {
    probeDir = mkdtempSync(path.join(workspace, '.pan-preflight-'))
    const probeFile = path.join(probeDir, 'write.tmp')
    writeFileSync(probeFile, 'ok', 'utf8')
    const content = readFileSync(probeFile, 'utf8')

    if (content !== 'ok') {
      throw new Error('Scratch probe round-trip content mismatch.')
    }
  } catch (error) {
    return {
      status: 'blocked',
      summary: 'Workspace scratch write probe failed.',
      blocker: {
        reason: `Cannot write disposable scratch file in '${workspace}': ${error instanceof Error ? error.message : String(error)}`,
        operator_action:
          'Check workspace filesystem permissions and disk space, then resume the run.',
      },
    }
  } finally {
    if (probeDir) {
      rmSync(probeDir, { recursive: true, force: true })
    }
  }

  const needsPython = planHints.files.some((file) =>
    file.toLowerCase().endsWith('.py'),
  )

  if (needsPython) {
    const pythonCheck = resolveVerificationExecutionLauncher({
      argv0: 'python3',
      cwd: workspace,
      workspace,
      env,
    })

    if (!pythonCheck.ok) {
      const hasAnyPython =
        isExecutableAvailable('python3', workspace, env) ||
        isExecutableAvailable('python', workspace, env)

      if (!hasAnyPython) {
        return {
          status: 'blocked',
          summary: 'Python toolchain unavailable for Python plan files.',
          blocker: {
            reason:
              pythonCheck.launcher.reason ??
              'No python3 or python executable is available for planned Python files.',
            operator_action:
              'Install or activate Python in the workspace (.venv or PATH), then resume the run.',
          },
        }
      }
    }
  }

  return {
    status: 'ready',
    summary: 'Workspace directory, provisioning, and scratch writes are ready.',
    ...(recoveryAttempted.length > 0
      ? { recovery_attempted: recoveryAttempted }
      : {}),
    details: {
      workspace_root: workspace,
      workspace_setup: state.workspace_setup?.status ?? 'not_needed',
    },
  }
}

function checkRunnerAvailability(
  root: string,
  workspace: string,
  profiles: string[],
  env: NodeJS.ProcessEnv,
) {
  try {
    const checks = loadRepositoryChecks(root, workspace)
    return profiles.flatMap((name) =>
      (checks.profiles[name]?.commands ?? []).map((command) => {
        const token = extractLeadingCommandToken(command)
        return token && isExecutableAvailable(token, workspace, env)
      }),
    )
  } catch {
    return null
  }
}

function testingProbeKey(
  root: string,
  workspace: string,
  state: RunState,
  workflow: WorkflowDefinition,
  env: NodeJS.ProcessEnv,
): string {
  const implementStage = workflow.stages.find(
    (stage) => stage.slug === 'implement',
  )
  const declaredProfiles = implementStage
    ? collectStageRepositoryCheckProfiles([implementStage], state).map(
        (entry) => entry.name,
      )
    : []

  return sha256(
    JSON.stringify({
      lane: 'testing',
      workspace,
      runners: checkRunnerAvailability(root, workspace, declaredProfiles, env),
      checks_config_sha256: repositoryChecksConfigDigest(root, workspace),
      verification_level: state.verification?.level ?? null,
      declared_profiles: [...new Set(declaredProfiles)].sort(),
      path_env: env.PATH ?? '',
    }),
  )
}

function runTestingProbe(
  root: string,
  workspace: string,
  state: RunState,
  workflow: WorkflowDefinition,
  env: NodeJS.ProcessEnv,
): Omit<
  PreflightProbeRecord,
  'lane' | 'input_key' | 'checked_at' | 'reused' | 'run_count' | 'reuse_count'
> {
  let checks: RepositoryChecksConfig

  try {
    checks = loadRepositoryChecks(root, workspace)
  } catch (error) {
    return {
      status: 'blocked',
      summary: 'Repository check configuration is unreadable or invalid.',
      blocker: {
        reason: `Unable to load runtime/repository-checks.json: ${error instanceof Error ? error.message : String(error)}`,
        operator_action:
          'Fix runtime/repository-checks.json in the workspace, then resume the run.',
      },
    }
  }

  const implementStage = workflow.stages.find(
    (stage) => stage.slug === 'implement',
  )
  const declaredProfiles = implementStage
    ? [
        ...new Set(
          collectStageRepositoryCheckProfiles([implementStage], state).map(
            (entry) => entry.name,
          ),
        ),
      ]
    : ['fast']

  const configured = configuredProfileNames(checks)
  const optionalUnconfigured: string[] = []
  const brokenConfigured: string[] = []

  for (const name of declaredProfiles) {
    const profile = checks.profiles[name]

    if (!profile || profile.commands.length === 0) {
      if (OPTIONAL_CHECK_PROFILES.has(name)) {
        optionalUnconfigured.push(name)
      }
      continue
    }

    for (const command of profile.commands) {
      const token = extractLeadingCommandToken(command)

      if (token && !isExecutableAvailable(token, workspace, env)) {
        if (OPTIONAL_CHECK_PROFILES.has(name)) {
          optionalUnconfigured.push(name)
          break
        }
        brokenConfigured.push(`${name}: missing executable '${token}'`)
      }
    }
  }

  for (const optional of ['impacted', 'static']) {
    if (
      (checks.profiles[optional]?.commands.length ?? 0) === 0 &&
      !optionalUnconfigured.includes(optional)
    ) {
      optionalUnconfigured.push(optional)
    }
  }

  const fastProfile = checks.profiles.fast
  const hasMandatoryTestLane =
    (fastProfile?.commands.length ?? 0) > 0 ||
    (checks.profiles.full?.commands.length ?? 0) > 0

  if (!hasMandatoryTestLane) {
    return {
      status: 'blocked',
      summary:
        'Mandatory test check profile is empty or unconfigured in runtime/repository-checks.json.',
      blocker: {
        reason:
          'No runnable check profile (such as `fast`) is configured in runtime/repository-checks.json. An empty mandatory profile is a setup blocker, never a passing suite.',
        operator_action:
          'Configure at least one runnable test command in runtime/repository-checks.json (for example under `profiles.fast.commands`), then resume the run.',
      },
      details: {
        configured_profiles: configured,
        optional_unconfigured_profiles: optionalUnconfigured,
      },
    }
  }

  const mandatoryFastEmpty =
    declaredProfiles.includes('fast') &&
    (fastProfile?.commands.length ?? 0) === 0

  if (mandatoryFastEmpty) {
    return {
      status: 'blocked',
      summary:
        'Mandatory `fast` check profile has no commands in runtime/repository-checks.json.',
      blocker: {
        reason:
          'Stage `implement` requires the `fast` check profile, but `profiles.fast.commands` is empty. An empty mandatory profile is a setup blocker, never a passing suite.',
        operator_action:
          'Add the repository fast test command(s) under `profiles.fast.commands` in runtime/repository-checks.json, then resume the run.',
      },
      details: {
        configured_profiles: configured,
        optional_unconfigured_profiles: optionalUnconfigured,
      },
    }
  }

  if (brokenConfigured.length > 0) {
    return {
      status: 'blocked',
      summary: `Configured check command executable unavailable: ${brokenConfigured.join('; ')}`,
      blocker: {
        reason: `Configured repository-check executable(s) are not runnable: ${brokenConfigured.join('; ')}.`,
        operator_action:
          'Install the missing test runner or update runtime/repository-checks.json to reference the installed executable, then resume the run.',
      },
      details: {
        configured_profiles: configured,
        broken_configured: brokenConfigured,
        optional_unconfigured_profiles: optionalUnconfigured,
      },
    }
  }

  const fallback = resolveReconciliationFallbackProfile(
    root,
    workspace,
    undefined,
    optionalUnconfigured,
  )

  return {
    status: 'ready',
    summary: fallback
      ? `Testing probes ready; optional impacted/static unconfigured, bound reconciliation fallback '${fallback}'.`
      : `Testing probes ready (${configured.join(', ')}).`,
    details: {
      configured_profiles: configured,
      reconciliation_fallback_profile: fallback,
      optional_unconfigured_profiles: optionalUnconfigured,
    },
  }
}

function qaProbeKey(
  workspace: string,
  planHints: PlanHints,
  env: NodeJS.ProcessEnv,
): string {
  const pythonVersionPath = path.join(workspace, '.python-version')
  const pythonVersionSha = fileExists(pythonVersionPath)
    ? sha256(readText(pythonVersionPath))
    : null
  const venvTargets = [
    path.join(workspace, '.venv', 'bin', 'python3'),
    path.join(workspace, '.venv', 'bin', 'python'),
    path.join(workspace, 'venv', 'bin', 'python3'),
    path.join(workspace, 'venv', 'bin', 'python'),
  ].map((candidate) => ({
    candidate,
    realpath: existsSync(candidate) ? safeRealpath(candidate) : null,
  }))

  return sha256(
    JSON.stringify({
      lane: 'qa',
      sandbox: process.env.PANCREATOR_WRITE_SANDBOX,
      workspace,
      platform: process.platform,
      arch: process.arch,
      path_env: env.PATH ?? '',
      pyenv_version: env.PYENV_VERSION ?? '',
      pyenv_root: env.PYENV_ROOT ?? '',
      python_version_sha: pythonVersionSha,
      venv_targets: venvTargets,
      launchers: planHints.qaOperations.map((op) => {
        const argv0 = op.argv[0] ?? ''
        const { launcher } = resolveVerificationExecutionLauncher({
          argv0,
          cwd: path.resolve(workspace, op.cwd),
          workspace,
          env,
        })
        const stat = launcher.resolved
          ? statSync(launcher.resolved, { throwIfNoEntry: false })
          : undefined
        return [
          launcher.realpath,
          launcher.resolved,
          stat?.ino,
          stat?.mtimeMs,
          stat?.mode,
        ]
      }),
      operations: planHints.qaOperations.map((op) => ({
        id: op.id,
        argv0: op.argv[0],
        cwd: op.cwd,
      })),
    }),
  )
}

function runQaProbe(
  workspace: string,
  planHints: PlanHints,
  env: NodeJS.ProcessEnv,
): Omit<
  PreflightProbeRecord,
  'lane' | 'input_key' | 'checked_at' | 'reused' | 'run_count' | 'reuse_count'
> {
  if (planHints.qaOperations.length === 0) {
    return {
      status: 'ready',
      summary: 'No planned live QA verification operations to probe.',
      details: {
        qa_launchers: {},
        operations_probed: 0,
      },
    }
  }

  const qaLaunchers: Record<string, string> = {}
  const recoveryAttempted: string[] = []
  const uniqueLaunchTargets = new Map<
    string,
    { argv0: string; cwd: string; operationIds: string[] }
  >()

  for (const op of planHints.qaOperations) {
    const argv0 = op.argv[0]

    if (!argv0) {
      continue
    }

    const key = `${argv0}\0${op.cwd}`
    const existing = uniqueLaunchTargets.get(key)

    if (existing) {
      existing.operationIds.push(op.id)
    } else {
      uniqueLaunchTargets.set(key, {
        argv0,
        cwd: op.cwd,
        operationIds: [op.id],
      })
    }
  }

  const parent = path.join(workspace, 'runtime', 'verification-execution')
  let smokeRoot: string | undefined

  try {
    mkdirSync(parent, { recursive: true })
    smokeRoot = mkdtempSync(path.join(parent, '_preflight-smoke-'))
    const sandbox = resolveWriteSandbox([smokeRoot], {
      strict: true,
      denySubprocesses: true,
    })

    if (sandbox.mode === 'none') {
      return {
        status: 'blocked',
        summary: 'QA sandbox unavailable.',
        blocker: {
          reason: sandbox.reason,
          operator_action:
            'Enable the required single-process QA sandbox on the runner.',
        },
      }
    }

    for (const target of uniqueLaunchTargets.values()) {
      const opCwd = path.resolve(workspace, target.cwd)
      const resolution = resolveVerificationExecutionLauncher({
        argv0: target.argv0,
        cwd: opCwd,
        workspace,
        env,
      })

      if (!resolution.ok || !resolution.launcher.resolved) {
        return {
          status: 'blocked',
          summary: `QA launcher probe blocked for '${target.argv0}'.`,
          ...(recoveryAttempted.length > 0
            ? { recovery_attempted: recoveryAttempted }
            : {}),
          blocker: {
            reason:
              resolution.launcher.reason ??
              `Cannot resolve a verified direct executable for '${target.argv0}'.`,
            operator_action:
              'Provide an unambiguous direct interpreter (workspace .venv, .python-version with installed PYENV_ROOT version, or explicit direct executable path), then resume the run.',
          },
          details: {
            requested: target.argv0,
            operation_ids: target.operationIds,
            launcher: resolution.launcher,
          },
        }
      }

      const resolvedBinary = resolution.launcher.resolved

      if (resolution.launcher.shim_bypassed) {
        recoveryAttempted.push(
          `Bypassed shim '${resolution.launcher.shim_bypassed}' for '${target.argv0}' using verified direct interpreter '${resolvedBinary}' (${resolution.launcher.source}).`,
        )
      }

      if (sandbox.mode === 'sandbox-exec') {
        const baseName = path.basename(resolvedBinary)
        const smokeFile = path.join(
          smokeRoot,
          `smoke-${process.pid}-${Date.now()}.txt`,
        )
        let smokeArgs: string[] | null = null

        if (PYTHON_BASENAME.test(baseName)) {
          smokeArgs = [
            '-c',
            'import pathlib, sys; pathlib.Path(sys.argv[1]).write_text("ok", encoding="utf-8")',
            smokeFile,
          ]
        } else if (NODE_BASENAME.test(baseName)) {
          smokeArgs = [
            '-e',
            'require("node:fs").writeFileSync(process.argv[1], "ok", "utf8")',
            smokeFile,
          ]
        }

        if (smokeArgs) {
          const launch = sandbox.wrap(resolvedBinary, smokeArgs)

          try {
            const result = runVerificationExecutionProcess(
              {
                binary: launch.binary,
                argv: launch.argv,
                timeout_ms: 10_000,
                max_bytes: 65_536,
              },
              opCwd,
              {
                PATH: env.PATH,
                HOME: smokeRoot,
                TMPDIR: smokeRoot,
              },
            )

            const wroteOk =
              existsSync(smokeFile) &&
              readFileSync(smokeFile, 'utf8').trim() === 'ok'

            if (result.status !== 0 || result.error || !wroteOk) {
              const kind = isLauncherExecutionFailure(result)
                ? 'launcher/sandbox fault'
                : 'smoke execution failure'
              return {
                status: 'blocked',
                summary: `QA sandboxed smoke probe failed for '${target.argv0}' (${resolvedBinary}).`,
                ...(recoveryAttempted.length > 0
                  ? { recovery_attempted: recoveryAttempted }
                  : {}),
                blocker: {
                  reason: `Direct interpreter '${resolvedBinary}' failed single-process sandbox smoke test (${kind}): ${result.error ?? (result.stderr.trim() || `exit ${String(result.status)}`)}`,
                  operator_action:
                    'Supply a direct interpreter compatible with single-process sandboxed execution (no forking shims), then resume the run.',
                },
                details: {
                  requested: target.argv0,
                  resolved: resolvedBinary,
                  operation_ids: target.operationIds,
                  exit_code: result.status,
                },
              }
            }
          } finally {
            launch.cleanup()
            rmSync(smokeFile, { force: true })
          }
        }
      }

      qaLaunchers[target.argv0] = resolvedBinary
    }

    return {
      status: 'ready',
      summary: `QA launcher probe ready for ${uniqueLaunchTargets.size} executable target(s).`,
      ...(recoveryAttempted.length > 0
        ? { recovery_attempted: recoveryAttempted }
        : {}),
      details: {
        qa_launchers: qaLaunchers,
        operations_probed: planHints.qaOperations.length,
        sandbox_mode: sandbox.mode,
      },
    }
  } catch (error) {
    return {
      status: 'blocked',
      summary: 'QA scratch or sandbox setup failed.',
      blocker: {
        reason: String(error),
        operator_action:
          'Check QA scratch permissions and sandbox availability.',
      },
    }
  } finally {
    if (smokeRoot) {
      rmSync(smokeRoot, { recursive: true, force: true })
    }
  }
}

/**
 * Evaluate the three independently keyed preflight probes (implementation,
 * testing, QA), reusing unchanged passing probes and refreshing only changed
 * or previously blocked probes.
 */
export function runPreflightProbes(
  root: string,
  state: RunState,
  workflow: WorkflowDefinition,
  options: PreflightExecutionOptions = {},
): RunPreflightState {
  const env = options.env ?? process.env
  const workspace = workspaceDirectory(root, state)
  const planHints = readPlanHints(root, state)
  const previous = state.preflight?.probes

  const implKey = implementationProbeKey(root, workspace, state, planHints)
  const implProbe = reuseOrCreate(
    'implementation',
    implKey,
    previous?.implementation,
    () =>
      runImplementationProbe(
        root,
        workspace,
        state,
        workflow,
        planHints,
        env,
        options.onProgress,
      ),
  )

  const testKey = testingProbeKey(root, workspace, state, workflow, env)
  const testProbe = reuseOrCreate('testing', testKey, previous?.testing, () =>
    runTestingProbe(root, workspace, state, workflow, env),
  )

  const qaKey = qaProbeKey(workspace, planHints, env)
  const qaProbe = reuseOrCreate('qa', qaKey, previous?.qa, () =>
    runQaProbe(workspace, planHints, env),
  )

  const allReady =
    implProbe.status === 'ready' &&
    testProbe.status === 'ready' &&
    qaProbe.status === 'ready'

  const testDetails = testProbe.details ?? {}
  const qaDetails = qaProbe.details ?? {}

  const reconciliationFallback =
    typeof testDetails.reconciliation_fallback_profile === 'string'
      ? testDetails.reconciliation_fallback_profile
      : null
  const optionalUnconfigured = Array.isArray(
    testDetails.optional_unconfigured_profiles,
  )
    ? (testDetails.optional_unconfigured_profiles as string[])
    : []
  const qaLaunchers = isRecord(qaDetails.qa_launchers)
    ? (qaDetails.qa_launchers as Record<string, string>)
    : {}

  return {
    schema_version: 1,
    status: allReady ? 'ready' : 'blocked',
    checked_at: now(),
    probes: {
      implementation: implProbe,
      testing: testProbe,
      qa: qaProbe,
    },
    reconciliation_fallback_profile: reconciliationFallback,
    qa_launchers: qaLaunchers,
    optional_unconfigured_profiles: optionalUnconfigured,
  }
}

/**
 * Execute the harness-owned `preflight` stage in place during preparation:
 * - On green: persists `state.preflight`, advances automatically to
 *   `stage.transitions.success` (`implement`) with zero worker launches and
 *   zero operator approval.
 * - On persistent blocker after bounded recovery: pauses the run naming the
 *   exact blocked lane(s), attempted recovery, and operator-owned action.
 */
export function executeHarnessPreflightStage(
  root: string,
  state: RunState,
  workflow: WorkflowDefinition,
  stage: StageDefinition,
  options: PreflightExecutionOptions = {},
): { ready: boolean; preflight: RunPreflightState } {
  const preflight = runPreflightProbes(root, state, workflow, options)
  state.preflight = preflight

  if (preflight.status === 'ready') {
    const optional = preflight.optional_unconfigured_profiles ?? []

    if (optional.length > 0 && preflight.reconciliation_fallback_profile) {
      recordRunAdvisories(
        state,
        { kind: 'preflight', source: 'prepare', stage: stage.slug },
        [
          `Optional check profile(s) unconfigured (${optional.join(', ')}); reconciliation fallback bound to '${preflight.reconciliation_fallback_profile}'.`,
        ],
      )
    }

    applyTransition(root, state, stage, 'success')
    persistRun(root, state, 'preflight_completed', {
      status: 'ready',
      reconciliation_fallback_profile:
        preflight.reconciliation_fallback_profile ?? null,
      qa_launchers: preflight.qa_launchers ?? {},
      optional_unconfigured_profiles: optional,
      probes: {
        implementation: {
          status: preflight.probes.implementation.status,
          reused: preflight.probes.implementation.reused,
        },
        testing: {
          status: preflight.probes.testing.status,
          reused: preflight.probes.testing.reused,
        },
        qa: {
          status: preflight.probes.qa.status,
          reused: preflight.probes.qa.reused,
        },
      },
    })

    return { ready: true, preflight }
  }

  const blocked = (['implementation', 'testing', 'qa'] as const)
    .map((lane) => preflight.probes[lane])
    .filter((probe) => probe.status === 'blocked')

  const summaryLines = blocked.map((probe) => {
    const tried = probe.recovery_attempted?.length
      ? ` Recovery attempted: ${probe.recovery_attempted.join(' ')}`
      : ''
    const reason = probe.blocker?.reason ?? probe.summary
    const action =
      probe.blocker?.operator_action ??
      'Resolve the environment blocker, then resume.'
    return `[${probe.lane}] ${reason}${tried} Operator action: ${action}`
  })

  state.status = 'paused'
  state.pause_reason = `Environment preflight blocked: ${summaryLines.join(' | ')}`
  state.pending_action = { type: 'operator_decision' }

  writeDecision(
    root,
    state,
    'Environment preflight blocked before implementation',
    state.pause_reason,
    [
      ...blocked.map(
        (probe) =>
          `${probe.lane}: ${probe.blocker?.operator_action ?? probe.summary}`,
      ),
      `After resolving the environment issue, resume without re-running planning: ${panCommand(root)} resume ${state.run_id}`,
    ],
  )

  persistRun(root, state, 'preflight_blocked', {
    status: 'blocked',
    reason: state.pause_reason,
    blocked_lanes: blocked.map((probe) => probe.lane),
  })

  return { ready: false, preflight }
}
