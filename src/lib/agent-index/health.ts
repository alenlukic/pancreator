import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AGENTS_DIR,
  withLock,
  readIndex,
  findAgent,
  resolveCanonicalId,
} from './store.js'
import { retainWorkerHookHealth } from './health-worker.js'

const MAX_BYTES = 512 * 1024
const entry = fileURLToPath(
  new URL('../../agent-index-hook.js', import.meta.url),
)
function fileDigest(file: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

/** Best effort, bounded operational metadata. Never persist prompts or tool arguments. */
export function recordHookHealth(
  root: string,
  event: string,
  outcome: string,
  metadata: Record<string, unknown> = {},
): void {
  try {
    const directory = path.join(root, AGENTS_DIR)
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'hook-health.jsonl')
    const row = {
      at: new Date().toISOString(),
      event,
      outcome,
      entry_sha256: fileDigest(entry),
      build_stamp_sha256: fileDigest(
        path.resolve(path.dirname(entry), '../.build-stamp'),
      ),
      ...metadata,
    }
    const line = `${JSON.stringify(row)}\n`

    if (Buffer.byteLength(line) > 4096) {
      return
    }

    // Preserve a compact identity-bound deployment witness separately from
    // the noisy rotating log. Watch traffic cannot evict worker evidence.
    if (outcome === 'dispatched' || outcome === 'mirrored') {
      const index = readIndex(root)
      const candidates =
        event === 'subagentStart' || event === 'subagentStop'
          ? [
              metadata.subagent_id,
              metadata.tool_call_id,
              ...(metadata.subagent_id || metadata.tool_call_id
                ? []
                : [metadata.conversation_id]),
            ]
          : [metadata.conversation_id, metadata.parent_tool_call_id]

      for (const candidate of candidates) {
        if (typeof candidate !== 'string') {
          continue
        }

        const canonical = resolveCanonicalId(index, candidate)
        const agent = canonical ? findAgent(index, canonical) : null

        if (!agent || (!agent.parent_agent_id && !agent.run_id)) {
          continue
        }

        retainWorkerHookHealth(root, agent, row)
        break
      }
    }

    withLock(path.join(directory, 'hook-health.lock'), () => {
      if (
        existsSync(file) &&
        statSync(file).size + Buffer.byteLength(line) > MAX_BYTES
      ) {
        renameSync(file, `${file}.previous`)
      }

      appendFileSync(file, line)
    })
  } catch {
    /* health collection must not obstruct a host tool */
  }
}
