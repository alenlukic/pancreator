import path from 'node:path'
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import type {
  Attempt,
  AttemptBinding,
  SupervisionRecord,
} from '../supervision/types.js'
import type {
  DelegatedAction,
  DelegationGrant,
  DelegationPolicy,
  DelegationRequest,
} from './types.js'

const actions: DelegatedAction[] = [
  'read',
  'write',
  'check',
  'delegate',
  'review',
]
const nonblank = (s: unknown): s is string =>
  typeof s === 'string' && !!s.trim()
const validPath = (p: string) =>
  nonblank(p) &&
  !path.isAbsolute(p) &&
  p === path.posix.normalize(p) &&
  p !== '.' &&
  !p.includes('\\') &&
  !p
    .split('/')
    .some((part) => part === '..' || part === '.git' || part === '.pancreator')
function validGrant(g: DelegationGrant): boolean {
  return (
    !!g &&
    Array.isArray(g.actions) &&
    Array.isArray(g.paths) &&
    Array.isArray(g.profiles) &&
    g.actions.every((a) => actions.includes(a)) &&
    g.paths.every(validPath) &&
    g.profiles.every(nonblank) &&
    [g.actions, g.paths, g.profiles].every(
      (list) => new Set(list).size === list.length,
    )
  )
}
function subset(child: DelegationGrant, parent: DelegationGrant): boolean {
  return (
    validGrant(child) &&
    validGrant(parent) &&
    child.actions.every((a) => parent.actions.includes(a)) &&
    child.paths.every((p) => parent.paths.includes(p)) &&
    child.profiles.every((p) => parent.profiles.includes(p))
  )
}
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined
}
function requireCeilings(
  policy: DelegationPolicy,
  actor: string,
  grant: DelegationGrant,
) {
  const ceilings = own(policy.ceilings, actor)
  invariant(
    ceilings &&
      ['operator', 'host', 'repository', 'workspace', 'assignment'].every(
        (key) => subset(grant, ceilings[key as keyof typeof ceilings]),
      ),
    `Delegation authority denied for ${actor}`,
  )
}

/** Re-evaluate the entire ancestor chain against current trusted policy. No role
 * description, requested model or approval string confers capabilities. */
export function delegationPacket(
  policy: DelegationPolicy,
  binding: Omit<
    AttemptBinding,
    'delegation' | 'instructionDigest' | 'writePaths'
  >,
  request: DelegationRequest,
  history: Attempt[],
) {
  invariant(
    policy.admissionsEnabled === true &&
      nonblank(policy.approvalId) &&
      policy.goalId === binding.goalId &&
      policy.workspace === binding.workspace &&
      policy.adapterId === binding.adapterId &&
      Number.isSafeInteger(policy.maxDepth) &&
      policy.maxDepth > 0 &&
      Number.isSafeInteger(policy.maxConcurrent) &&
      policy.maxConcurrent > 0,
    'Missing approved delegation controls',
  )
  invariant(
    nonblank(request.instructions) &&
      nonblank(request.model) &&
      nonblank(request.parentModel) &&
      nonblank(request.role) &&
      validGrant(request.grant),
    'Invalid delegation request',
  )
  const model = own(policy.models, request.model)
  const parentModel = own(policy.models, request.parentModel)
  invariant(
    model &&
      parentModel &&
      subset(request.grant, model) &&
      subset(request.grant, parentModel) &&
      parentModel.actions.includes('delegate'),
    'Model pool or ceiling denied',
  )
  requireCeilings(policy, binding.workerId, request.grant)
  requireCeilings(policy, binding.parentId, {
    ...request.grant,
    actions: [...new Set([...request.grant.actions, 'delegate' as const])],
  })
  const parent = request.parentAttemptId
    ? history.find((a) => a.binding.attemptId === request.parentAttemptId)
    : undefined
  let depth = 1

  if (request.parentAttemptId) {
    invariant(
      parent?.binding.delegation &&
        !parent.reconciliation &&
        parent.dispatchStartedAt !== undefined &&
        parent.launch &&
        parent.binding.workerId === binding.parentId &&
        parent.binding.goalId === binding.goalId &&
        parent.binding.objectiveRevision === binding.objectiveRevision &&
        parent.binding.snapshotDigest === binding.snapshotDigest,
      'No matching live parent assignment',
    )
    const ancestor = parent.binding.delegation
    invariant(
      ancestor.model === request.parentModel &&
        ancestor.grant.actions.includes('delegate') &&
        subset(request.grant, ancestor.grant),
      'Ancestor authority denied',
    )
    invariant(
      sha256(delegationPacket(policy, parent.binding, ancestor, history)) ===
        sha256(ancestor),
      'Ancestor grant or policy changed',
    )
    invariant(
      binding.workerId !== policy.leadId &&
        !history.some(
          (a) =>
            !a.reconciliation &&
            a.binding.workerId === binding.workerId &&
            a.binding.attemptId !== binding.attemptId,
        ),
      'Repeated actor in active delegation tree',
    )
    depth = ancestor.depth + 1
  } else {
    invariant(
      binding.parentId === policy.leadId &&
        request.parentModel === policy.leadModel,
      'Only the authenticated lead may admit a root assignment',
    )
  }
  invariant(depth <= policy.maxDepth, 'Delegation depth limit exceeded')
  const role = own(policy.roles, request.role)
  let roleInstructions: string
  let origin: 'existing' | 'temporary'

  if (request.temporaryInstructions !== undefined) {
    invariant(
      policy.temporaryRoles &&
        !role &&
        /^pan-temp-[a-z0-9-]+$/u.test(request.role) &&
        nonblank(request.temporaryInstructions),
      'Temporary role unavailable or collides with existing role',
    )
    invariant(
      !Object.values(policy.roles).some((candidate) =>
        subset(request.grant, candidate.grant),
      ),
      'Use an existing suitable role before creating a temporary role',
    )
    invariant(
      !history.some(
        (a) =>
          a.binding.attemptId !== binding.attemptId &&
          !a.reconciliation &&
          a.binding.delegation?.role === request.role,
      ),
      'Temporary role already assigned',
    )
    roleInstructions = request.temporaryInstructions
    origin = 'temporary'
  } else {
    invariant(
      role && nonblank(role.instructions) && subset(request.grant, role.grant),
      'Existing role does not permit assignment',
    )
    roleInstructions = role.instructions
    origin = 'existing'
  }

  if (request.grant.actions.includes('review')) {
    invariant(
      !request.grant.actions.includes('write') &&
        !policy.authors.includes(binding.workerId) &&
        !history.some(
          (a) =>
            a.binding.workerId === binding.workerId &&
            !a.reconciliation?.cancelled &&
            a.binding.writePaths.length > 0,
        ),
      'Independent reviewer cannot author the product',
    )
  }
  return {
    ...(request.parentAttemptId
      ? { parentAttemptId: request.parentAttemptId }
      : {}),
    parentModel: request.parentModel,
    model: request.model,
    role: request.role,
    ...(request.temporaryInstructions !== undefined
      ? { temporaryInstructions: request.temporaryInstructions }
      : {}),
    instructions: request.instructions,
    grant: request.grant,
    approvalId: policy.approvalId,
    policyDigest: sha256(policy),
    depth,
    maxConcurrent: policy.maxConcurrent,
    roleInstructions,
    origin,
  }
}

export function validateDelegationPacket(
  policy: DelegationPolicy,
  binding: AttemptBinding,
  history: Attempt[],
) {
  const packet = binding.delegation
  invariant(
    packet &&
      sha256(delegationPacket(policy, binding, packet, history)) ===
        sha256(packet) &&
      binding.instructionDigest ===
        sha256({
          role: packet.roleInstructions,
          assignment: packet.instructions,
        }) &&
      sha256(binding.writePaths) ===
        sha256(
          packet.grant.actions.includes('write') ? packet.grant.paths : [],
        ),
    'Delegation packet changed; reconcile authority',
  )
}

/** Called under the same workspace lock as Phase E reservation. Nested work is
 * read-only until exclusive writer transfer is separately qualified. */
export function requireDelegationSlot(
  record: SupervisionRecord,
  binding: AttemptBinding,
) {
  const active = record.attempts.filter((a) => !a.reconciliation)
  const packet = binding.delegation

  if (!packet || !packet.parentAttemptId) {
    invariant(
      active.length === 0,
      'Workspace still reserved by an earlier attempt',
    )
    return
  }
  invariant(
    active.length < packet.maxConcurrent &&
      active.every(
        (a) =>
          a.binding.delegation &&
          a.binding.goalId === binding.goalId &&
          a.binding.writePaths.length === 0,
      ) &&
      binding.writePaths.length === 0,
    'Delegation concurrency or exclusive custody denied',
  )
  invariant(
    active.some(
      (a) =>
        a.binding.attemptId === packet.parentAttemptId &&
        a.binding.workerId === binding.parentId &&
        a.launch &&
        a.dispatchStartedAt !== undefined,
    ),
    'Nested parent is not active',
  )
}
