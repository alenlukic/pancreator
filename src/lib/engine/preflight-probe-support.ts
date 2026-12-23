/**
 * Command, executable, and probe-record helpers the preflight lanes share.
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

import type { RepositoryChecksConfig } from '../repository-checks.js'
import { now } from '../state.js'
import type { PreflightProbeLane, PreflightProbeRecord } from '../types.js'

export const OPTIONAL_CHECK_PROFILES = new Set([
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

export const PYTHON_BASENAME = /^python3?(?:\.\d+)*$/u
export const NODE_BASENAME = /^node$/u

export function safeRealpath(target: string): string | null {
  try {
    return realpathSync(target)
  } catch {
    return null
  }
}

export function isExecutableAvailable(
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

export function extractLeadingCommandToken(command: string): string | null {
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

export function configuredProfileNames(
  checks: RepositoryChecksConfig,
): string[] {
  return Object.entries(checks.profiles)
    .filter(([, profile]) => profile.commands.length > 0)
    .map(([name]) => name)
}

export function reuseOrCreate(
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
