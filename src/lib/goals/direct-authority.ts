import { invariant } from '../errors.js'

export type DirectAction =
  | 'plan'
  | 'read'
  | 'write'
  | 'check'
  | 'verify'
  | 'accept'
export interface DirectAuthority {
  actorId: string
  goalId: string
  workspaceRoot: string
  operator: readonly DirectAction[]
  host: readonly DirectAction[]
  repository: readonly DirectAction[]
  workspace: readonly DirectAction[]
  model: readonly DirectAction[]
  persona: readonly DirectAction[]
  assignment: readonly DirectAction[]
  paths: readonly string[]
  profiles: readonly string[]
  tier: 'directed' | 'adaptive' | 'unknown'
  risk: 'low' | 'elevated' | 'unknown'
  complexity: 'trivial' | 'substantive'
  uncertain: boolean
  reversible: boolean
  requiresReview: boolean
  reservedDecision: boolean
}

export function directDiscretion(a: DirectAuthority): 'adaptive' | 'directed' {
  return a.tier === 'adaptive' &&
    a.risk === 'low' &&
    !a.uncertain &&
    a.reversible &&
    !a.requiresReview &&
    !a.reservedDecision
    ? 'adaptive'
    : 'directed'
}

/** Each independent ceiling is resolved by the trusted admission boundary. */
export function requireDirectAction(
  a: DirectAuthority,
  binding: { actorId: string; goalId: string; workspaceRoot: string },
  action: DirectAction,
  resource?: string,
): void {
  const deny = (reason: string): never => {
    throw new Error(
      `Direct ${action} denied: ${reason}. Reconcile authority or use an existing authorized route.`,
    )
  }
  invariant(
    a.actorId === binding.actorId &&
      a.goalId === binding.goalId &&
      a.workspaceRoot === binding.workspaceRoot,
    'Direct authority identity mismatch',
    { code: 'DIRECT_AUTHORITY_MISMATCH' },
  )

  if (a.tier !== 'adaptive' && a.tier !== 'directed') {
    deny('unknown model ceiling')
  }

  for (const layer of [
    'operator',
    'host',
    'repository',
    'workspace',
    'model',
    'persona',
    'assignment',
  ] as const) {
    if (!a[layer]?.includes(action)) {
      deny(`${layer} does not permit the action`)
    }
  }

  if (
    action !== 'read' &&
    action !== 'plan' &&
    (a.risk !== 'low' ||
      a.uncertain !== false ||
      a.reversible !== true ||
      a.requiresReview !== false ||
      a.reservedDecision !== false)
  ) {
    deny(
      'outside the reversible low-risk pilot or requires independent decision',
    )
  }

  if (
    (action === 'write' || (action === 'read' && resource !== undefined)) &&
    !a.paths.includes(resource ?? '')
  ) {
    deny('path outside assignment')
  }

  if (action === 'check' && !a.profiles.includes(resource ?? '')) {
    deny('profile outside assignment')
  }
}
