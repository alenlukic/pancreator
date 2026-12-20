/**
 * Direct target-interpreter resolution for sandboxed verification execution
 * and preflight QA probes.
 *
 * Resolves a verified direct executable before single-process `sandbox-exec`
 * runs, without executing untrusted shims outside isolation. Ambiguous or
 * unapproved interpreters fail closed.
 */
import {
  accessSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  closeSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { VerificationExecutionLauncher } from '../types/verification-execution.js'

const DISALLOWED_SHELL_BASENAME =
  /^(?:ba|da|z|fi|c|k)?sh$|^cmd(?:\.exe)?$|^powershell$|^pwsh$|^eval$|^env$|^sudo$|^doas$|^xargs$|^timeout$/iu

const PYTHON_NAME = /^python3?(?:\.\d+)*$/u
const SHIM_DIR_SEGMENT =
  /(?:^|\/)(?:\.pyenv|\.asdf|\.mise|\.rbenv|\.nodenv)\/shims(?:\/|$)|(?:^|\/)shims\/[^/]+$/u
const SHELL_SHEBANG =
  /^#!\s*(?:\/\S*\/)?(?:env\s+(?:-\S+\s+)*)?(?:ba|da|z|k)?sh\b/u
const VERSION_MANAGER_SHIM_BODY =
  /\b(?:pyenv|asdf|mise|rbenv|nodenv)\b|\bPYENV_ROOT\b|\bASDF_DIR\b|\bMISE_DATA_DIR\b/u
const LAUNCHER_STDERR_SIGNATURE =
  /^(?:sandbox-exec:\s*execvp|(?:pyenv|asdf|mise|xcrun):\s|.*\/shims\/\S+:.*(?:cannot fork|fork: Operation not permitted))/iu

export interface ResolveLauncherOptions {
  argv0: string
  cwd: string
  workspace: string
  env?: NodeJS.ProcessEnv
  /** Verified direct interpreter bindings, keyed by requested command or basename. */
  trustedBindings?: Record<string, string>
}

export interface LauncherResolution {
  ok: boolean
  launcher: VerificationExecutionLauncher
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target)

  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  )
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false
    }
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function safeRealpath(filePath: string): string | null {
  try {
    return realpathSync(filePath)
  } catch {
    return null
  }
}

function readHeader(filePath: string, bytes = 512): Buffer | null {
  let fd: number | null = null

  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.alloc(bytes)
    const count = readSync(fd, buffer, 0, bytes, 0)
    return buffer.subarray(0, count)
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors after read.
      }
    }
  }
}

function isNativeBinaryHeader(header: Buffer): boolean {
  if (header.length < 4) {
    return false
  }
  const magic = header.readUInt32BE(0)

  return (
    magic === 0x7f454c46 || // ELF
    magic === 0xfeedface || // Mach-O 32-bit BE
    magic === 0xfeedfacf || // Mach-O 64-bit BE
    magic === 0xcefaedfe || // Mach-O 32-bit LE
    magic === 0xcffaedfe || // Mach-O 64-bit LE
    magic === 0xcafebabe || // Mach-O universal BE
    magic === 0xbebafeca // Mach-O universal LE
  )
}

/**
 * Detect whether an executable path is a version-manager shim or shell wrapper
 * incompatible with strict single-process isolation. Never executes the file.
 */
export function isShimExecutable(
  candidatePath: string,
  realPath: string,
  requestedName: string,
): boolean {
  const normalizedCandidate = candidatePath.replaceAll('\\', '/')
  const normalizedReal = realPath.replaceAll('\\', '/')

  if (
    SHIM_DIR_SEGMENT.test(normalizedCandidate) ||
    SHIM_DIR_SEGMENT.test(normalizedReal)
  ) {
    return true
  }

  // On macOS, /usr/bin/python3 is Apple's xcrun stub binary, which spawns
  // developer-tool shims and fails under strict single-process isolation.
  if (
    process.platform === 'darwin' &&
    (normalizedCandidate === '/usr/bin/python3' ||
      normalizedReal === '/usr/bin/python3')
  ) {
    return true
  }

  const header = readHeader(realPath)

  if (!header || header.length === 0) {
    return false
  }

  if (isNativeBinaryHeader(header)) {
    return false
  }

  const text = header.toString('utf8')

  if (!text.startsWith('#!')) {
    return false
  }

  const firstLine = text.split(/\r?\n/u, 1)[0] ?? ''

  if (SHELL_SHEBANG.test(firstLine)) {
    if (PYTHON_NAME.test(path.basename(requestedName))) {
      return true
    }

    if (VERSION_MANAGER_SHIM_BODY.test(text)) {
      return true
    }
  }

  return false
}

function isApprovedTarget(
  realPath: string,
  requestedBase: string,
): { ok: true } | { ok: false; reason: string } {
  const targetBase = path.basename(realPath)

  if (DISALLOWED_SHELL_BASENAME.test(targetBase)) {
    return {
      ok: false,
      reason: `Resolved interpreter '${realPath}' is an unapproved shell or wrapper binary.`,
    }
  }

  if (
    PYTHON_NAME.test(requestedBase) &&
    !/^python3?(?:\.\d+)*$/iu.test(targetBase)
  ) {
    return {
      ok: false,
      reason: `Resolved target '${realPath}' does not match requested Python interpreter '${requestedBase}'.`,
    }
  }

  return { ok: true }
}

function unresolved(
  requested: string,
  reason: string,
  shimBypassed?: string,
): LauncherResolution {
  return {
    ok: false,
    launcher: {
      requested,
      resolved: null,
      realpath: null,
      source: 'unresolved',
      ...(shimBypassed ? { shim_bypassed: shimBypassed } : {}),
      reason,
    },
  }
}

function resolvedResult(
  requested: string,
  resolved: string,
  realpath: string,
  source: Exclude<VerificationExecutionLauncher['source'], 'unresolved'>,
  shimBypassed?: string,
): LauncherResolution {
  return {
    ok: true,
    launcher: {
      requested,
      resolved,
      realpath,
      source,
      ...(shimBypassed ? { shim_bypassed: shimBypassed } : {}),
    },
  }
}

function validateDirectCandidate(
  candidate: string,
  requestedBase: string,
):
  | { ok: true; resolved: string; realpath: string }
  | { ok: false; shim: boolean; reason: string } {
  if (!isExecutableFile(candidate)) {
    return {
      ok: false,
      shim: false,
      reason: `Executable '${candidate}' does not exist or is not executable.`,
    }
  }

  const realPath = safeRealpath(candidate)

  if (!realPath) {
    return {
      ok: false,
      shim: false,
      reason: `Unable to resolve realpath for '${candidate}'.`,
    }
  }

  if (isShimExecutable(candidate, realPath, requestedBase)) {
    return {
      ok: false,
      shim: true,
      reason: `Executable '${candidate}' is an incompatible shim under single-process isolation.`,
    }
  }

  const approved = isApprovedTarget(realPath, requestedBase)

  if (!approved.ok) {
    return { ok: false, shim: false, reason: approved.reason }
  }

  return { ok: true, resolved: candidate, realpath: realPath }
}

function readPinnedPythonVersion(
  cwd: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
): { versions: string[]; source: string } | null {
  const fromEnv = env.PYENV_VERSION?.trim()

  if (fromEnv) {
    const versions = fromEnv
      .split(':')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)

    if (versions.length > 0) {
      return { versions, source: 'PYENV_VERSION' }
    }
  }

  const resolvedWorkspace = path.resolve(workspace)
  let current = path.resolve(cwd)

  while (inside(resolvedWorkspace, current)) {
    const versionFile = path.join(current, '.python-version')

    if (existsSync(versionFile)) {
      const versions = readFileSync(versionFile, 'utf8')
        .split(/\r?\n/u)
        .map((line) => line.replace(/#.*$/u, '').trim())
        .filter((line) => line.length > 0)

      if (versions.length > 0) {
        return { versions, source: versionFile }
      }
    }

    if (current === resolvedWorkspace) {
      break
    }

    const parent = path.dirname(current)

    if (parent === current) {
      break
    }
    current = parent
  }

  return null
}

function resolveWorkspaceVenvPython(
  workspace: string,
  requested: string,
  requestedBase: string,
  shimBypassed?: string,
): LauncherResolution | null {
  const candidateNames =
    requestedBase === 'python' ? ['python', 'python3'] : [requestedBase]
  const venvDirs = ['.venv', 'venv']
  const found = new Map<string, string>()

  for (const venvDir of venvDirs) {
    for (const name of candidateNames) {
      const candidate = path.join(workspace, venvDir, 'bin', name)

      if (!existsSync(candidate)) {
        continue
      }
      const validated = validateDirectCandidate(candidate, requestedBase)

      if (validated.ok) {
        if (!found.has(validated.realpath)) {
          found.set(validated.realpath, validated.resolved)
        }
        break
      }
    }
  }

  if (found.size > 1) {
    return unresolved(
      requested,
      `Ambiguous workspace virtualenv interpreters for '${requested}': ${[...found.values()].join(', ')}.`,
      shimBypassed,
    )
  }

  const first = [...found.entries()][0]

  if (!first) {
    return null
  }

  return resolvedResult(
    requested,
    first[1],
    first[0],
    'workspace_venv',
    shimBypassed,
  )
}

function resolvePinnedPyenvPython(
  cwd: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
  requested: string,
  requestedBase: string,
  shimBypassed?: string,
): LauncherResolution | null {
  const pinned = readPinnedPythonVersion(cwd, workspace, env)

  if (!pinned) {
    return null
  }

  if (pinned.versions.length > 1) {
    return unresolved(
      requested,
      `Ambiguous pinned Python versions in ${pinned.source}: ${pinned.versions.join(', ')}.`,
      shimBypassed,
    )
  }

  const version = pinned.versions[0]

  if (!version || version === 'system') {
    return null
  }

  if (
    version.includes('/') ||
    version.includes('\\') ||
    version.includes('..') ||
    version.includes('\0')
  ) {
    return unresolved(
      requested,
      `Unapproved pinned Python version '${version}' in ${pinned.source}.`,
      shimBypassed,
    )
  }

  const pyenvRoot =
    env.PYENV_ROOT && env.PYENV_ROOT.trim().length > 0
      ? env.PYENV_ROOT.trim()
      : path.join(os.homedir(), '.pyenv')
  const candidate = path.join(
    pyenvRoot,
    'versions',
    version,
    'bin',
    requestedBase,
  )
  const validated = validateDirectCandidate(candidate, requestedBase)

  if (!validated.ok) {
    return unresolved(
      requested,
      `Pinned Python version '${version}' (${pinned.source}) cannot supply a verified direct interpreter at '${candidate}': ${validated.reason}`,
      shimBypassed,
    )
  }

  return resolvedResult(
    requested,
    validated.resolved,
    validated.realpath,
    'pinned_version',
    shimBypassed,
  )
}

function scanPathForCommand(
  commandName: string,
  envPath: string | undefined,
): {
  firstHit: string | null
  firstShim: string | null
  directCandidates: Array<{ resolved: string; realpath: string }>
  rejectedReasons: string[]
} {
  const dirs = (envPath ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0)
  let firstHit: string | null = null
  let firstShim: string | null = null
  const seenRealpaths = new Set<string>()

  const directCandidates: Array<{ resolved: string; realpath: string }> = []
  const rejectedReasons: string[] = []

  for (const dir of dirs) {
    const candidate = path.join(dir, commandName)

    if (!existsSync(candidate)) {
      continue
    }

    if (!firstHit) {
      firstHit = candidate
    }

    const validated = validateDirectCandidate(candidate, commandName)

    if (validated.ok) {
      if (!seenRealpaths.has(validated.realpath)) {
        seenRealpaths.add(validated.realpath)
        directCandidates.push({
          resolved: validated.resolved,
          realpath: validated.realpath,
        })
      }
      continue
    }

    if (validated.shim) {
      firstShim ??= candidate
    } else {
      rejectedReasons.push(validated.reason)
    }
  }

  return { firstHit, firstShim, directCandidates, rejectedReasons }
}

/**
 * Resolve a direct executable for a sandboxed verification operation without
 * running untrusted shims outside isolation.
 */
export function resolveVerificationExecutionLauncher(
  options: ResolveLauncherOptions,
): LauncherResolution {
  const env = options.env ?? process.env
  const requested = options.argv0
  const requestedBase = path.basename(requested)

  if (!requested || requested.includes('\0')) {
    return unresolved(requested, 'Operation executable is empty or invalid.')
  }

  if (DISALLOWED_SHELL_BASENAME.test(requestedBase)) {
    return unresolved(
      requested,
      `Executable '${requested}' is a disallowed shell or wrapper binary.`,
    )
  }

  const trustedTarget = options.trustedBindings?.[requested]

  if (trustedTarget) {
    if (!path.isAbsolute(trustedTarget)) {
      return unresolved(
        requested,
        `Trusted interpreter binding '${trustedTarget}' must be an absolute path.`,
      )
    }

    const validated = validateDirectCandidate(trustedTarget, requestedBase)

    if (!validated.ok) {
      return unresolved(
        requested,
        `Trusted interpreter binding '${trustedTarget}' is invalid: ${validated.reason}`,
      )
    }

    return resolvedResult(
      requested,
      validated.resolved,
      validated.realpath,
      'trusted_config',
    )
  }

  const hasSeparator = requested.includes('/') || requested.includes('\\')
  let shimBypassed: string | undefined

  if (hasSeparator) {
    const candidate = path.isAbsolute(requested)
      ? requested
      : path.resolve(options.cwd, requested)

    if (!path.isAbsolute(requested) && !inside(options.workspace, candidate)) {
      return unresolved(
        requested,
        `Relative executable '${requested}' escapes workspace root.`,
      )
    }

    const validated = validateDirectCandidate(candidate, requestedBase)

    if (validated.ok) {
      return resolvedResult(
        requested,
        validated.resolved,
        validated.realpath,
        'direct_path',
      )
    }

    if (!validated.shim) {
      return unresolved(requested, validated.reason)
    }

    shimBypassed = candidate
  }

  const pathScan = scanPathForCommand(requestedBase, env.PATH)

  if (
    !shimBypassed &&
    pathScan.firstShim &&
    pathScan.firstHit === pathScan.firstShim
  ) {
    shimBypassed = pathScan.firstShim
  }

  if (PYTHON_NAME.test(requestedBase)) {
    const venv = resolveWorkspaceVenvPython(
      options.workspace,
      requested,
      requestedBase,
      shimBypassed,
    )

    if (venv) {
      return venv
    }

    const pinned = resolvePinnedPyenvPython(
      options.cwd,
      options.workspace,
      env,
      requested,
      requestedBase,
      shimBypassed,
    )

    if (pinned) {
      return pinned
    }
  }

  if (!shimBypassed && pathScan.firstHit) {
    const firstDirect = pathScan.directCandidates.find(
      (candidate) => candidate.resolved === pathScan.firstHit,
    )

    if (firstDirect) {
      return resolvedResult(
        requested,
        firstDirect.resolved,
        firstDirect.realpath,
        'path_direct',
      )
    }
  }

  if (shimBypassed) {
    if (pathScan.directCandidates.length === 1) {
      const [only] = pathScan.directCandidates

      if (!only) {
        return unresolved(
          requested,
          `Shim '${shimBypassed}' is incompatible with single-process isolation and no verified direct '${requestedBase}' interpreter was found.`,
          shimBypassed,
        )
      }

      return resolvedResult(
        requested,
        only.resolved,
        only.realpath,
        'path_direct',
        shimBypassed,
      )
    }

    if (pathScan.directCandidates.length > 1) {
      const list = pathScan.directCandidates
        .map((candidate) => candidate.resolved)
        .join(', ')

      return unresolved(
        requested,
        `Shim '${shimBypassed}' is incompatible with single-process isolation and multiple direct '${requestedBase}' interpreters are ambiguous (${list}). Pin a workspace virtualenv, .python-version, or explicit direct interpreter.`,
        shimBypassed,
      )
    }

    return unresolved(
      requested,
      `Shim '${shimBypassed}' is incompatible with single-process isolation and no verified direct '${requestedBase}' interpreter was found.`,
      shimBypassed,
    )
  }

  if (pathScan.rejectedReasons.length > 0) {
    const reason = pathScan.rejectedReasons[0]

    if (!reason) {
      return unresolved(
        requested,
        `No executable '${requestedBase}' found on PATH.`,
      )
    }

    return unresolved(requested, reason)
  }

  return unresolved(
    requested,
    `No executable '${requestedBase}' found on PATH.`,
  )
}

/**
 * Distinguish an executor/launcher startup fault from a real application failure.
 */
export function isLauncherExecutionFailure(result: {
  status: number | null
  signal: string | null
  timed_out: boolean
  stderr: string
  error?: string
}): boolean {
  if (result.timed_out) {
    return false
  }

  if (result.error) {
    if (
      /\b(?:ENOENT|EACCES|ENOEXEC|ENOTDIR|EPERM)\b|spawn\b/u.test(result.error)
    ) {
      return true
    }
  }

  if (result.status !== 0 && LAUNCHER_STDERR_SIGNATURE.test(result.stderr)) {
    return true
  }

  return false
}
