import { isNativeExecutor } from './executors/mapping.js'
/** Resolve a worker's policy delivery identity independently of its stage. */
import path from 'node:path'
import {
  findAgent,
  newAgentEntry,
  readIndex,
  resolveCanonicalId,
  type AgentEntry,
} from './agent-index/store.js'
import { PanError } from './errors.js'
import { invocationEvidenceIds } from './workflow-artifacts/aliases.js'
import { asInvocationContext } from './policy-delivery.js'
import { readJson, resolveInside, sha256 } from './io.js'
import { listRunStatesWhere, loadState } from './state.js'
import type { Invocation, InvocationEvidenceWorker } from './types.js'
import type { DeliveryScope } from './governance/prompt-context/deferred.js'

export function findInvocationWorker(
  root: string,
  identity: string | null,
  parentToolCallId?: string | null,
): AgentEntry | undefined {
  const index = readIndex(root)
  const canonical =
    (identity ? resolveCanonicalId(index, identity) : null) ??
    (parentToolCallId ? resolveCanonicalId(index, parentToolCallId) : null)
  const worker = canonical ? findAgent(index, canonical) : null

  if (worker?.run_id && worker.invocation_id) {
    return {
      ...worker,
      invocation_id: invocationEvidenceIds(
        root,
        worker.run_id,
        worker.invocation_id,
      )[0],
    }
  }

  // A supervisor launch record is independent of subagentStart. If the host
  // omitted that hook, a known handle still identifies the worker.
  const identities = new Set(
    [identity, parentToolCallId, canonical].filter(Boolean),
  )

  if (!identities.size) {
    return undefined
  }

  for (const run of listRunStatesWhere(root, (run) =>
    (run.delegated_workers ?? []).some((record) =>
      identities.has(record.handle),
    ),
  )) {
    const record = (run.delegated_workers ?? []).find(
      (record) =>
        record.invocation_id === run.current_invocation?.id &&
        identities.has(record.handle),
    )

    if (record) {
      return {
        ...(worker ?? newAgentEntry(record.handle, record.launched_at)),
        run_id: run.run_id,
        invocation_id: record.invocation_id,
        worker_role: record.role,
      }
    }
  }

  return undefined
}

export function invocationWorkers(
  root: string,
  invocation: Invocation,
): AgentEntry[] {
  const index = readIndex(root)
  const ids = new Set(
    invocationEvidenceIds(root, invocation.run_id, invocation.invocation_id),
  )
  const workers = index.agents.filter(
    (worker) =>
      worker.run_id === invocation.run_id &&
      worker.invocation_id !== null &&
      ids.has(worker.invocation_id),
  )

  if (!invocation.run_id) {
    return workers // older minimal test fixtures
  }

  for (const record of loadState(root, invocation.run_id).delegated_workers ??
    []) {
    if (!ids.has(record.invocation_id)) {
      continue
    }

    const id = resolveCanonicalId(index, record.handle) ?? record.handle

    if (workers.some((worker) => worker.agent_id === id)) {
      continue
    }

    const indexed = findAgent(index, id)

    if (
      indexed?.invocation_id &&
      (indexed.run_id !== invocation.run_id || !ids.has(indexed.invocation_id))
    ) {
      continue
    }

    workers.push({
      ...(indexed ?? newAgentEntry(id, record.launched_at)),
      run_id: invocation.run_id,
      invocation_id: invocation.invocation_id,
      worker_role: record.role,
    })
  }

  return workers
}

function loadActiveInvocation(
  root: string,
  invocationId: string | null | undefined,
): Invocation | undefined {
  if (!invocationId) {
    return undefined
  }

  const active = listRunStatesWhere(
    root,
    (run) => run.current_invocation?.id === invocationId,
  ).find(
    (run) => run.current_invocation?.id === invocationId,
  )?.current_invocation

  if (!active) {
    return undefined
  }

  try {
    const snapshot = readJson(resolveInside(root, active.json_path))
    const invocation = asInvocationContext(snapshot)

    return invocation?.invocation_id === active.id ? invocation : undefined
  } catch {
    return undefined
  }
}

function formatRegisteredWorkers(workers: readonly AgentEntry[]): string {
  if (workers.length === 0) {
    return '(none)'
  }

  return workers
    .map((worker) => {
      const role = worker.worker_role ?? 'unspecified'
      const persona = worker.subagent_type ?? 'unspecified'

      return `${worker.agent_id} (role ${role}, persona ${persona})`
    })
    .join(', ')
}

function workerIdentityNames(
  root: string,
  invocation: Invocation,
  worker: AgentEntry,
): Set<string> {
  const names = new Set<string>([worker.agent_id, ...worker.aliases])

  if (worker.worker_role) {
    names.add(worker.worker_role)
  }

  if (worker.subagent_type) {
    names.add(worker.subagent_type)

    if (worker.subagent_type.startsWith('pan-')) {
      names.add(worker.subagent_type.slice('pan-'.length))
    } else {
      names.add(`pan-${worker.subagent_type}`)
    }
  }

  const evidence = evidenceRole(root, invocation, worker)

  if (evidence) {
    names.add(evidence.role)
    names.add(evidence.persona)
    names.add(evidence.agent)

    if (!evidence.persona.startsWith('pan-')) {
      names.add(`pan-${evidence.persona}`)
    }
  } else {
    names.add(invocation.stage.persona)
    names.add(`pan-${invocation.stage.persona}`)
    names.add('stage')
  }

  return names
}

/**
 * Resolve `--worker` to a canonical registered worker: exact handles first,
 * then an unambiguous role or persona on the active invocation.
 */
export function resolveInvocationWorker(
  root: string,
  identity: string,
  options?: { invocationId?: string; sessionWorker?: AgentEntry },
): AgentEntry {
  const token = identity.trim()
  const exact = findInvocationWorker(root, token)
  const invocation = loadActiveInvocation(
    root,
    options?.invocationId ??
      exact?.invocation_id ??
      options?.sessionWorker?.invocation_id,
  )
  const registered = invocation ? invocationWorkers(root, invocation) : []

  const refuseSibling = (candidate: AgentEntry): AgentEntry => {
    const session = options?.sessionWorker

    if (session && session.agent_id !== candidate.agent_id) {
      throw new PanError(
        `A worker cannot retrieve a sibling’s policy receipt. Rejected --worker '${token}'. Registered workers: ${formatRegisteredWorkers(registered)}.`,
        { code: 'INVALID_ARGUMENT' },
      )
    }

    return candidate
  }

  if (exact) {
    return refuseSibling(exact)
  }

  const matched = invocation
    ? registered.filter((worker) =>
        workerIdentityNames(root, invocation, worker).has(token),
      )
    : []
  const session = options?.sessionWorker

  if (
    session &&
    matched.some((worker) => worker.agent_id === session.agent_id)
  ) {
    return session
  }

  if (matched.length === 1) {
    return refuseSibling(matched[0])
  }

  const reason =
    matched.length === 0
      ? `Unknown invocation worker: ${token}.`
      : `Ambiguous invocation worker: ${token}.`
  throw new PanError(
    `${reason} Registered workers: ${formatRegisteredWorkers(registered)}.`,
    { code: 'INVALID_ARGUMENT' },
  )
}

/** Hash the canonical identity, not an alias or a shared persona/role name. */
export function workerReceiptScope(
  invocationId: string,
  agentId: string,
  runId: string,
): string {
  return `${invocationId}.worker-${sha256(JSON.stringify([runId, agentId]))}`
}

function evidenceRole(
  root: string,
  invocation: Invocation,
  agent: AgentEntry,
): InvocationEvidenceWorker | undefined {
  const workers = invocation.evidence_workers ?? []

  if (!workers.length) {
    return undefined
  }

  const ids = new Set([agent.agent_id, ...agent.aliases])
  const invocationIds = new Set(
    invocationEvidenceIds(root, invocation.run_id, invocation.invocation_id),
  )
  const record = (
    loadState(root, invocation.run_id).delegated_workers ?? []
  ).find(
    (entry) => invocationIds.has(entry.invocation_id) && ids.has(entry.handle),
  )

  if (record) {
    return workers.find((worker) => worker.role === record.role)
  }

  if (agent.worker_role) {
    return workers.find((worker) => worker.role === agent.worker_role)
  }

  // A persona distinct from the stage worker can also identify an older brief.
  if (
    agent.subagent_type === invocation.stage.persona ||
    agent.subagent_type === `pan-${invocation.stage.persona}`
  ) {
    return undefined
  }

  const matches = workers.filter(
    (worker) =>
      worker.agent === agent.subagent_type ||
      worker.persona === agent.subagent_type,
  )
  return matches.length === 1 ? matches[0] : undefined
}

export function workerDelivery(
  root: string,
  invocation: Invocation,
  agent: AgentEntry,
): DeliveryScope {
  const evidence = evidenceRole(root, invocation, agent)

  return {
    scope: workerReceiptScope(
      invocation.invocation_id,
      agent.agent_id,
      invocation.run_id,
    ),
    policies: evidence?.policies ?? invocation.policies,
    capabilities: evidence
      ? { shell: false, delegation: false }
      : (invocation.capabilities ?? { shell: true, delegation: true }),
    audiences: ['agent'],
    invocationId: invocation.invocation_id,
    runId: invocation.run_id,
    workerId: agent.agent_id,
    ...(typeof invocation.workspace_root === 'string'
      ? { workspaceRoot: path.resolve(root, invocation.workspace_root) }
      : {}),
  }
}

/** Inline delivery was recorded for the stage executor, never its siblings. */
export function workerHasInlineDelivery(
  root: string,
  invocation: Invocation,
  agent: AgentEntry,
): boolean {
  return Boolean(
    invocation.stage.persona_executor &&
    !isNativeExecutor(invocation.stage.persona_executor) &&
    !evidenceRole(root, invocation, agent),
  )
}
