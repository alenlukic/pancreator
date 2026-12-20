/** Compact deployment witnesses retained with the worker index, independent
 * of the rotating global diagnostics. One file per worker/scope/build/event. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '../io.js'
import { invocationEvidenceIds } from '../workflow-artifacts/aliases.js'
import { AGENTS_DIR, type AgentEntry } from './store.js'

const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex')
const directory = (root: string, id: string): string =>
  path.join(root, AGENTS_DIR, 'hook-health-workers', digest(id))
export interface WorkerHookHealth {
  agent_id: string
  run_id: string | null
  invocation_id: string | null
  event: string
  outcome: string
  at: string
  entry_sha256: string
  build_stamp_sha256: string | null
}

export function retainWorkerHookHealth(
  root: string,
  agent: AgentEntry,
  row: {
    at: string
    event: string
    outcome: string
    entry_sha256: string | null
    build_stamp_sha256: string | null
  },
): void {
  if (!row.entry_sha256) {
    return
  }

  const witness: WorkerHookHealth = {
    agent_id: agent.agent_id,
    run_id: agent.run_id,
    invocation_id: agent.invocation_id,
    event: row.event,
    outcome: row.outcome,
    at: row.at,
    entry_sha256: row.entry_sha256,
    build_stamp_sha256: row.build_stamp_sha256,
  }
  const dir = directory(root, agent.agent_id)
  // Include the scope and build, not the event timestamp: ordinary tool
  // traffic can never grow one worker's proof set indefinitely.
  const key = digest(
    JSON.stringify([
      witness.run_id,
      witness.invocation_id,
      witness.event,
      witness.outcome,
      witness.entry_sha256,
      witness.build_stamp_sha256,
    ]),
  )
  const file = path.join(dir, `${key}.json`)

  if (existsSync(file)) {
    return
  }

  mkdirSync(dir, { recursive: true })
  writeJsonAtomic(file, witness)
}

export function readWorkerHookHealth(
  root: string,
  agentId: string,
  invocation?: { runId: string; invocationId: string },
): WorkerHookHealth[] {
  const dir = directory(root, agentId)

  if (!existsSync(dir)) {
    return []
  }

  const ids = invocation
    ? new Set(
        invocationEvidenceIds(root, invocation.runId, invocation.invocationId),
      )
    : null
  return readdirSync(dir)
    .filter((name) => /^[a-f0-9]{64}\.json$/u.test(name))
    .flatMap((name) => {
      try {
        const row = JSON.parse(
          readFileSync(path.join(dir, name), 'utf8'),
        ) as WorkerHookHealth
        return row.agent_id === agentId &&
          (!invocation ||
            (row.run_id === invocation.runId &&
              row.invocation_id !== null &&
              ids?.has(row.invocation_id))) &&
          typeof row.entry_sha256 === 'string' &&
          Number.isFinite(Date.parse(row.at))
          ? [row]
          : []
      } catch {
        return []
      }
    })
}
