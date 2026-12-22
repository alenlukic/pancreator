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

/**
 * Show enabled hosts, or switch this installation to one host and rewrite its
 * projections. The switch writes `hosts` and `model_config.execution_host` in
 * local overrides, then regenerates Cursor, VS Code, Codex, or Claude
 * Code surfaces.
 */
export function hostCommand({ root, args, json }: CliContext): void {
  const hosts = args.filter((arg) => arg !== '--json')

  if (!hosts.length) {
    print(json ? { hosts: enabledHosts(root) } : enabledHosts(root).join(', '))
    return
  }
  const host = hosts[0] as ProjectHost
  invariant(
    hosts.length === 1 && PROJECT_HOSTS.includes(host),
    'Choose one host: cursor, vscode, codex, or claude.',
    { code: 'INVALID_HOST' },
  )
  const changed = withOperationMutex(
    path.join(root, 'runtime', 'host-switch.lock'),
    () => {
      const config = path.join(root, localConfigName(root))
      assertLocalFile(config)
      const overrides = fileExists(config) ? readJson(config) : {}
      invariant(isRecord(overrides), 'Local configuration must be an object.', {
        code: 'INVALID_PROJECT_CONFIG',
      })
      const options = {
        hosts: [host],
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

      try {
        syncCursorProjection(root, { ...options, write: true })
        writeJsonAtomic(config, {
          ...overrides,
          hosts: [host],
          model_config: {
            ...(isRecord(overrides.model_config) ? overrides.model_config : {}),
            execution_host: host,
          },
        })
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
      return changes.length
    },
  )
  print(
    json
      ? { hosts: [host], changed }
      : `Selected ${host}. Updated ${changed} projections.`,
  )
}
