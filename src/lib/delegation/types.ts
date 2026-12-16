import type { GoalReceipt } from '../goals/types.js'

/** Trusted admission contract. No host adapter is admitted by default. */
export type DelegatedAction = 'read' | 'write' | 'check' | 'delegate' | 'review'

export interface DelegationGrant {
  actions: DelegatedAction[]
  paths: string[]
  profiles: string[]
}

export interface DelegationPolicy {
  /** Stable operator-approved configuration identity, not model-supplied data. */
  approvalId: string
  admissionsEnabled: boolean
  goalId: string
  leadId: string
  leadModel: string
  workspace: string
  adapterId: string
  maxDepth: number
  maxConcurrent: number
  models: Record<string, DelegationGrant>
  roles: Record<string, { instructions: string; grant: DelegationGrant }>
  temporaryRoles: boolean
  /** The independent ceilings apply to each authenticated actor. */
  ceilings: Record<
    string,
    {
      operator: DelegationGrant
      host: DelegationGrant
      repository: DelegationGrant
      workspace: DelegationGrant
      assignment: DelegationGrant
    }
  >
  /** Cumulative authors of the product under review, across personas. */
  authors: string[]
}

export interface DelegationRequest {
  parentAttemptId?: string
  parentModel: string
  model: string
  role: string
  temporaryInstructions?: string
  instructions: string
  grant: DelegationGrant
}

/** The exact packet is part of the full attempt identity and durable custody. */
export interface DelegationBinding extends DelegationRequest {
  approvalId: string
  policyDigest: string
  depth: number
  maxConcurrent: number
  roleInstructions: string
  origin: 'existing' | 'temporary'
}

export interface DispatchAttestation {
  model: string
  instructionDigest: string
  grantDigest: string
  receipt: GoalReceipt
}
