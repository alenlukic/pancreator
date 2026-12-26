import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { invariant } from '../lib/errors.js'
import { gitTracksFile } from '../lib/git/core.js'
import {
  fileExists,
  isRecord,
  readJson,
  readText,
  withOperationMutex,
  writeJsonAtomic,
} from '../lib/io.js'
import {
  enabledHosts,
  PROJECT_HOSTS,
  type ProjectHost,
} from '../lib/project-config.js'
import { loadPipelineConfig } from '../lib/pipeline-config.js'
import { localConfigName } from '../lib/project-config/files.js'
import {
  syncCursorProjection,
  projectionTargetPath,
} from '../lib/projection.js'
import { print } from './args.js'
import type { CliContext } from './context.js'

function assertLocalFile(target: string): void {
  invariant(
    !gitTracksFile(target),
    `Host switch would modify tracked file ${target}`,
    {
      code: 'TRACKED_PROJECTION',
    },
  )
  const stat = lstatSync(target, { throwIfNoEntry: false })
  invariant(!stat || stat.isFile(), `Host switch cannot replace ${target}`, {
    code: 'INVALID_PROJECTION_TARGET',
  })
}

/** Replace the enabled set in one transaction. Keep the first host as the
 * fallback for shells without a session identity. */
export function hostCommand({ root, args, json }: CliContext): void {
  const dryRun = args.includes('--dry-run')
  const hosts = args.filter(
    (arg) => arg !== '--json' && arg !== '--dry-run',
  ) as ProjectHost[]

  if (!hosts.length) {
    invariant(!dryRun, '--dry-run requires a host to switch to.')
    print(json ? { hosts: enabledHosts(root) } : enabledHosts(root).join(', '))
    return
  }
  const host = hosts[0] as ProjectHost
  invariant(
    new Set(hosts).size === hosts.length &&
      hosts.every((item) => PROJECT_HOSTS.includes(item)),
    'Choose distinct hosts from cursor, vscode, codex, or claude.',
    { code: 'INVALID_HOST' },
  )
  const applyOrPlan = () => {
    const config = path.join(root, localConfigName(root))
    assertLocalFile(config)
    const overrides = fileExists(config) ? readJson(config) : {}
    invariant(isRecord(overrides), 'Local configuration must be an object.', {
      code: 'INVALID_PROJECT_CONFIG',
    })
    const options = {
      hosts,
      pipeline: loadPipelineConfig(root, undefined, host),
    }
    const changes = syncCursorProjection(root, options).filter(
      (entry) => entry.changed,
    )
    const originals = changes.map((entry) => {
      const target = projectionTargetPath(root, entry.path)
      assertLocalFile(target)
      return {
        target,
        original: fileExists(target) ? readText(target) : null,
      }
    })

    if (dryRun) {
      return {
        config: localConfigName(root),
        projections: changes.map((entry) => entry.path),
      }
    }

    try {
      syncCursorProjection(root, { ...options, write: true })
      const next = {
        ...overrides,
        hosts,
        model_config: {
          ...(isRecord(overrides.model_config) ? overrides.model_config : {}),
          execution_host: host,
        },
      }
      if (JSON.stringify(next) !== JSON.stringify(overrides))
        writeJsonAtomic(config, next)
    } catch (error) {
      for (const { target, original } of originals) {
        if (original === null) {
          rmSync(target, { force: true })
        } else if (!fileExists(target) || readText(target) !== original) {
          mkdirSync(path.dirname(target), { recursive: true })
          writeFileSync(target, original)
        }
      }
      throw error
    }
    return { changed: changes.length }
  }
  const result = dryRun
    ? applyOrPlan()
    : withOperationMutex(
        path.join(root, 'runtime', 'host-switch.lock'),
        applyOrPlan,
      )

  if (dryRun) {
    print({ dry_run: true, hosts, ...result }, json)
    return
  }

  print(
    json
      ? { hosts, changed: result.changed }
      : `Selected ${hosts.join(', ')}. Updated ${result.changed} projections.`,
  )
}
