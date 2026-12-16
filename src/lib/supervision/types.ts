import type {
  DelegationBinding,
  DispatchAttestation,
} from '../delegation/types.js'
import type { GoalReceipt, GoalSnapshot } from '../goals/types.js'

/** Full immutable identity. No shortened handles, role-only or PID-only matching. */
export interface AttemptBinding {
  attemptId: string
  assignmentId: string
  goalId: string
  goalRevision: number
  objectiveRevision: number
  snapshotDigest: string
  workspace: string
  parentId: string
  workerId: string
  adapterId: string
  instructionDigest: string
  writePaths: string[]
  delegation?: DelegationBinding
}

export interface LaunchIdentity {
  handle: string
  launchIdentity: string
  dispatch?: DispatchAttestation
}

export interface DirectObservation {
  binding: AttemptBinding
  /** Fresh challenge from the controller, not the watch ledger. */
  challenge: string
  source: 'direct-host' | 'independent-executor'
  launch: LaunchIdentity
  execution: 'running' | 'exited' | 'excluded' | 'unknown'
  exitCode?: number
  signal?: string
  /** These are independent of execution and of each other. */
  output: 'pending' | 'drained' | 'unknown'
  writers: 'present' | 'excluded' | 'unknown'
  shell?: LaunchIdentity
  descendants: LaunchIdentity[]
  audit: 'pending' | 'final' | 'unknown'
  /** Optional cumulative provider usage, scoped to this exact attempt. */
  usage?: { inputTokens: number; outputTokens: number; receipt: GoalReceipt }
  reportedOutcome: 'pass' | 'fail' | 'blocked' | 'unknown'
  receipt: GoalReceipt
}

export interface Observation {
  id: string
  startedAt: number
  endedAt: number
  /** Includes probe and scheduling costs, not just sleep duration. */
  gapMs: number
  overdueMs: number
  fact?: DirectObservation
  blocker?: string
  owner: string
}

export interface Attempt {
  binding: AttemptBinding
  admittedAt: number
  limits: ObservationLimits
  dispatchStartedAt?: number
  dispatchError?: string
  launch?: LaunchIdentity
  observations: Observation[]
  acknowledgments: { observationId: string; parentId: string; at: number }[]
  followUps: {
    observationId: string
    parentId: string
    at: number
    action: string
  }[]
  reconciliation?: (
    | { observationId: string; cancelled?: never }
    | { cancelled: true; observationId?: never }
  ) & {
    parentId: string
    at: number
    snapshot: GoalSnapshot
    receipt: GoalReceipt
    reason: string
  }
}

export interface SupervisionRecord {
  format: 'pancreator-supervision'
  version: 1 | 2
  workspace: string
  revision: number
  attempts: Attempt[]
}

/** No default ceiling: the trusted admission boundary must select finite bounds. */
export interface ObservationLimits {
  maxGapMs: number
  probeMs: number
  launchMs: number
}

export interface SupervisionBoundary {
  /** Controller-owned qualification, not worker-provided data. One adapter/version. */
  qualification(): {
    adapterId: string
    independentObservation: boolean
    boundedCalls: boolean
    exclusiveWrites: boolean
    rootRecovery: boolean
    limits: ObservationLimits
  }
  authorize(
    action: 'reserve' | 'dispatch' | 'observe' | 'reconcile',
    binding: AttemptBinding,
  ): boolean
  /** Phase G packets require a separate qualified admission boundary. */
  authorizeDelegation?(
    action: 'reserve' | 'dispatch',
    binding: AttemptBinding,
  ): boolean
  /** Qualified ancestor recovery; never authorizes dispatch or a new effect. */
  recoverParent?(actorId: string, binding: AttemptBinding): boolean
  /** Actual input snapshot, including dirty inputs and check configuration. */
  snapshot(): GoalSnapshot
  /** Must be nonblocking and enforce cancellation/deadlines at the adapter boundary.
   * A timed-out launch can have effects; it may never be blindly repeated. */
  launch(binding: AttemptBinding, signal: AbortSignal): Promise<LaunchIdentity>
  /** Independent of watcher, notifications and activity index. Locate an uncertain
   * launch by the full binding even if registration never reached the controller. */
  probe(
    binding: AttemptBinding,
    launch: LaunchIdentity | undefined,
    challenge: string,
    signal: AbortSignal,
  ): Promise<DirectObservation>
  /** Controller verifies prior effects and exclusion of ALL future writes, including
   * delayed dispatch, before releasing custody. Not a product acceptance decision. */
  reconcile(
    binding: AttemptBinding,
    observation: DirectObservation,
  ): {
    snapshot: GoalSnapshot
    receipt: GoalReceipt
    reason: string
    writersExcluded: boolean
  }
}
