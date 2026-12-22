import path from 'node:path'

import { invariant } from '../errors.js'
import {
  PROJECT_HOSTS,
  enabledHosts,
  type ProjectHost,
} from '../project-config.js'
import { readProjectionManifest } from './manifest.js'

/**
 * Separator between a persona and a run-scoped variant suffix. Two hyphens keep
 * a variant filename distinguishable from a persona whose own name contains a
 * hyphen, such as `design-qa`.
 */
export const VARIANT_SEPARATOR = '--'

/**
 * The host whose projected instructions an in-host worker reads, or null
 * when the session cannot tell. `PAN_HOST` names it outright, `CLAUDECODE`
 * marks a Claude Code session, a Cursor conversation id marks a Cursor session, and a single enabled host leaves
 * no doubt.
 */
export function workerCardHost(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectHost | null {
  const named = env.PAN_HOST

  if ((PROJECT_HOSTS as readonly unknown[]).includes(named)) {
    return named as ProjectHost
  }

  if (named !== undefined && named !== '') {
    return null
  }

  if (env.CODEX_THREAD_ID) {
    return 'codex'
  }

  if (env.CLAUDECODE) {
    return 'claude'
  }

  if ((env.CURSOR_CONVERSATION_ID ?? '') !== '') {
    return 'cursor'
  }

  const hosts = enabledHosts(root)

  return hosts.length === 1 ? (hosts[0] as ProjectHost) : null
}

/**
 * Root-relative `.cursor` path of a persona's projected subagent. Resolved from
 * the projection manifest so the manifest stays the only place the namespaced
 * filename is declared.
 */
export function cursorAgentTarget(
  root: string,
  persona: string,
  suffix?: string,
): string {
  const agents = readProjectionManifest(root).projections.find(
    (projection) => projection.id === 'cursor-agents',
  )

  invariant(agents, 'projection manifest MUST declare cursor-agents', {
    code: 'INVALID_PROJECTION_MANIFEST',
  })

  return agents.target.replace(
    '{persona}',
    suffix ? `${persona}${VARIANT_SEPARATOR}${suffix}` : persona,
  )
}

/**
 * Root-relative projected agent path for a native executor. Cursor uses the
 * cursor-agents manifest entry. VS Code, Codex, and Claude Code use the
 * matching host agents or readonly-agents entry.
 */
export function nativeAgentTarget(
  root: string,
  executor: string,
  persona: string,
  readOnly: boolean,
  suffix?: string,
): string {
  if (executor !== 'codex' && executor !== 'vscode' && executor !== 'claude') {
    return cursorAgentTarget(root, persona, suffix)
  }

  const id = executor + (readOnly ? '-readonly-agents' : '-agents')
  const entry = readProjectionManifest(root).projections.find(
    (projection) => projection.id === id,
  )

  invariant(entry, 'Missing host projection ' + id, {
    code: 'INVALID_PROJECTION_MANIFEST',
  })

  return entry.target.replace('{persona}', persona)
}

/**
 * The agent name a projected Cursor, VS Code, Codex, or Claude Code agent path launches
 * under: the file's basename without its extension. Every surface that labels
 * a delegation derives it this way, so the label and the launch always agree.
 */
export function cursorAgentName(
  cursorAgentPath: string | null | undefined,
): string | null {
  if (typeof cursorAgentPath !== 'string' || cursorAgentPath.length === 0) {
    return null
  }

  return path
    .basename(cursorAgentPath)
    .replace(/(?:\.agent)?\.(?:md|toml)$/u, '')
}

/** Throws `INVALID_AGENT_SUFFIX` unless the variant suffix is lowercase alphanumerics joined by single hyphens. */
export function assertVariantSuffix(suffix: string): void {
  invariant(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(suffix),
    `Cursor agent variant suffix '${suffix}' MUST be lowercase alphanumeric ` +
      'with single hyphens.',
    { code: 'INVALID_AGENT_SUFFIX' },
  )
}
