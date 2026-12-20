/** On-disk projections for high-volume immutable invocation and history data.
 * Existing inline artifacts remain readable. The hydrated API remains unchanged. */
import path from 'node:path'
import { invariant } from './errors.js'
import {
  ensureDir,
  fileExists,
  isRecord,
  readJsonRaw,
  resolveInside,
  sha256,
  writeJsonAtomic,
} from './io.js'
import type { Invocation, RunState } from './types.js'

const DIGEST = /^[a-f0-9]{64}$/u
const PAGE_SIZE = 8
const RECENT_HISTORY = 4

function storedBlob(directory: string, prefix: string, digest: string): string {
  invariant(DIGEST.test(digest), 'Invalid artifact digest.', {
    code: 'ARTIFACT_INTEGRITY',
  })
  return resolveInside(directory, `${prefix}-${digest}.json`)
}
function putBlob(directory: string, prefix: string, value: unknown): string {
  const persisted = JSON.parse(JSON.stringify(value)) as unknown
  const digest = sha256(persisted)
  const file = storedBlob(directory, prefix, digest)

  if (!fileExists(file)) {
    writeJsonAtomic(file, persisted)
  }
  invariant(
    sha256(readJsonRaw(file)) === digest,
    `Immutable artifact checksum mismatch: ${file}`,
    { code: 'ARTIFACT_INTEGRITY' },
  )
  return digest
}
function getBlob(directory: string, prefix: string, digest: unknown): unknown {
  invariant(typeof digest === 'string', 'Missing artifact digest.', {
    code: 'ARTIFACT_INTEGRITY',
  })
  const file = storedBlob(directory, prefix, digest)
  const value = readJsonRaw(file)
  invariant(
    sha256(value) === digest,
    `Immutable artifact checksum mismatch: ${file}`,
    { code: 'ARTIFACT_INTEGRITY' },
  )
  return value
}
function policyScopes(
  value: Record<string, unknown>,
): Record<string, unknown>[] {
  return [
    value,
    ...(isRecord(value.delegation) ? [value.delegation] : []),
    ...(Array.isArray(value.evidence_workers)
      ? value.evidence_workers.filter(isRecord)
      : []),
  ]
}

/** Store each unique pinned policy body once per run, irrespective of role/attempt. */
export function writeInvocationSnapshot(
  file: string,
  invocation: Invocation,
): void {
  const projected = JSON.parse(JSON.stringify(invocation)) as Record<
    string,
    unknown
  >
  const directory = path.join(path.dirname(file), 'policy-snapshots')
  ensureDir(directory)

  for (const scope of policyScopes(projected)) {
    if (!Array.isArray(scope.policies)) {
      continue
    }
    scope.policies = scope.policies.map((policy) => ({
      policy_id: isRecord(policy) ? policy.id : undefined,
      policy_snapshot_sha256: putBlob(directory, 'policy-snapshot', policy),
    }))
  }
  projected.policy_snapshot_format = 1
  writeJsonAtomic(file, projected)
}

/** Pages are fixed-size, content-addressed and shared across state revisions. */
export function projectRunState(directory: string, state: RunState): RunState {
  const pageCount = Math.max(
    0,
    Math.floor((state.stage_history.length - RECENT_HISTORY) / PAGE_SIZE),
  )

  if (!pageCount) {
    return state
  }

  ensureDir(directory)
  const pages = Array.from({ length: pageCount }, (_, index) => ({
    sha256: putBlob(
      directory,
      'stage-history-page',
      state.stage_history.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE),
    ),
    count: PAGE_SIZE,
  }))
  return {
    ...state,
    stage_history: state.stage_history.slice(pageCount * PAGE_SIZE),
    stage_history_pages: pages,
  } as RunState
}

/** Decode projections only on marked artifacts, checking all immutable content. */
export function hydrateStoredJson(file: string, value: unknown): unknown {
  if (!isRecord(value)) {
    return value
  }

  if (value.policy_snapshot_format !== undefined) {
    invariant(
      value.policy_snapshot_format === 1 &&
        typeof value.invocation_id === 'string' &&
        typeof value.run_id === 'string',
      'Invalid invocation snapshot format.',
      { code: 'ARTIFACT_INTEGRITY' },
    )

    for (const scope of policyScopes(value)) {
      if (!Array.isArray(scope.policies)) {
        continue
      }
      scope.policies = scope.policies.map((ref) => {
        invariant(isRecord(ref), 'Invalid policy snapshot reference.', {
          code: 'ARTIFACT_INTEGRITY',
        })
        const policy = getBlob(
          path.join(path.dirname(file), 'policy-snapshots'),
          'policy-snapshot',
          ref.policy_snapshot_sha256,
        )
        invariant(
          isRecord(policy) &&
            policy.id === ref.policy_id &&
            Array.isArray(policy.instructions),
          'Invalid pinned policy body.',
          { code: 'ARTIFACT_INTEGRITY' },
        )
        return policy
      })
    }
    delete value.policy_snapshot_format
  }

  if (value.stage_history_pages !== undefined) {
    invariant(
      Array.isArray(value.stage_history_pages) &&
        Array.isArray(value.stage_history),
      'Invalid stage history pages.',
      { code: 'ARTIFACT_INTEGRITY' },
    )
    const directory =
      path.basename(file) === 'state.json'
        ? path.dirname(file)
        : path.resolve(path.dirname(file), '../..')
    const older = value.stage_history_pages.flatMap((ref) => {
      invariant(isRecord(ref), 'Invalid history page reference.', {
        code: 'ARTIFACT_INTEGRITY',
      })
      const page = getBlob(directory, 'stage-history-page', ref.sha256)
      invariant(
        Array.isArray(page) &&
          page.length === PAGE_SIZE &&
          ref.count === PAGE_SIZE,
        'Invalid history page length.',
        { code: 'ARTIFACT_INTEGRITY' },
      )
      return page
    })
    value.stage_history = [...older, ...value.stage_history]
    delete value.stage_history_pages
  }
  return value
}
