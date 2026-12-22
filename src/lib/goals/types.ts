import type { WorkflowDefinition } from '../types.js'

/** Phase C record contract. Admission and actor authentication belong to D/F. */
export interface GoalActor {
  id: string
  role: 'operator' | 'lead' | 'worker' | 'harness' | 'reviewer'
}

export interface GoalCriterion {
  id: string
  description: string
  source: string
  inferred: boolean
  rationale?: string
}

export interface GoalSnapshot {
  workspaceId: string
  workspaceRoot: string
  revision: string
  /** Git index, dirty and untracked content, as captured by the harness. */
  fingerprint: string
  /** Includes the resolved check definitions and any other external inputs. */
  inputs: Record<string, string>
}

export interface GoalObligation {
  id: string
  criterionId: string
  kind: 'check' | 'review' | 'approval' | 'step'
  source: string
  /** Check profile, review dimension, approval scope, or step name. */
  requirement: string
  after: string[]
}

export interface GoalReceipt {
  path: string
  digest: string
}

export interface GoalEvidence {
  id: string
  criterionId: string
  obligationId?: string
  assignmentId: string
  attemptId: string
  producer: GoalActor
  snapshot: GoalSnapshot
  criterionDigest: string
  receipt: GoalReceipt
  /** Additional immutable receipts supporting a trusted stage verdict. */
  supportingReceipts?: GoalReceipt[]
  /** Exact approved stage proof, not merely a stage name. */
  approvalOf?: string
  kind: 'check' | 'review' | 'approval' | 'step' | 'observation'
  result: 'pass' | 'fail' | 'gap' | 'warning' | 'skip' | 'silence'
  /** Exact executed check/profile, not the intended command. */
  requirement: string
  /** Only true for a complete, matching, validated observation. */
  coverageComplete: boolean
  /** Actual process status and structured errors for check results. */
  exitCode?: number
  structuredErrors?: string[]
  /** Actual author identities, across personas. Required for review. */
  authors?: string[]
  explanation: string
  /** Prior evidence this corrects; original reports stay immutable. */
  corrects?: string[]
  /** Findings this proof explicitly verifies, not merely adjacent criteria. */
  verifiesFindings?: string[]
}

export interface GoalFinding {
  id: string
  criterionId: string
  severity: 'minor' | 'major' | 'blocker'
  kind: 'product' | 'plan'
  assignmentId: string
  attemptId: string
  producer: GoalActor
  snapshot: GoalSnapshot
  criterionDigest: string
  statement: string
  receipt: GoalReceipt
  /** Stable causal identity, independent of reporting role or stage. */
  causeKey: string
}

export interface GoalRepair {
  id: string
  findingId: string
  cause: string
  action: string
  /** Concrete change to causal inputs/parameters on recurrence. */
  causalChange?: string
  strategy: 'same_process' | 'changed_process'
  /** Fresh evidence for the repaired criterion, produced after the finding. */
  proofIds: string[]
  /** Required for any plan error; references an authorized objective revision. */
  amendmentRevision?: number
}

/** A durable task is coordination, never criterion proof. */
export interface GoalTask {
  id: string
  description: string
  owner: string
  criterionIds: string[]
  dependsOn: string[]
  state: 'pending' | 'active' | 'done' | 'blocked' | 'retired'
  reason: string
  objectiveRevision: number
}

/** Phase D deliberately admits only explicitly bound reversible guide edits. */
export interface DirectPilotSpec {
  leadId: string
  guides: {
    path: string
    criterionId: string
    beforeDigest: string
    afterDigest: string
  }[]
}

/** Phase F admission pins the workflow and comparison base. No live engine
 * is enabled by this record format. The trusted adapter authenticates actors. */
export interface RoutedPilotSpec {
  leadId: string
  comparisonBase: string
  workflow?: {
    name: string
    digest: string
    obligations: GoalObligation[]
    historical: string[]
    definition: WorkflowDefinition
  }
}

/** Observed from the actual comparison trees, not a declared changed-file list. */
export interface GoalReviewScope {
  snapshot: GoalSnapshot
  digest: string
  paths: string[]
  authors: string[]
  obligations: GoalObligation[]
}

/** The parts of a workspace snapshot a later change report compares with. */
export interface OpenGoalBaseline {
  head: string | null
  fingerprint: string
  entries: string[]
  dirty_content: Record<string, string>
}

/** Operator-session goals: proof comes from configured checks and actual files.
 * This format does not confer authority to execute a worker or publish changes. */
export interface ForegroundGoalSpec {
  paths: string[]
  /** Workspace state at the start of an open-scope goal. Its presence means
   * `paths` bounds nothing and changes are reported rather than refused. */
  baseline?: OpenGoalBaseline
  proof: {
    criterionId: string
    profiles: string[]
    file?: { path: string; contains: string }
  }[]
}

export type GoalChange =
  | {
      type: 'create'
      request: string
      constraints: string[]
      criteria: GoalCriterion[]
      snapshot: GoalSnapshot
      directPilot?: DirectPilotSpec
      routedPilot?: RoutedPilotSpec
      foreground?: ForegroundGoalSpec
    }
  | {
      type: 'revise'
      reason: string
      constraints: string[]
      criteria: GoalCriterion[]
    }
  | { type: 'snapshot'; snapshot: GoalSnapshot; reason: string }
  | {
      type: 'route'
      route: 'direct' | 'prescribed'
      name: string
      reason: string
      obligations: GoalObligation[]
    }
  | { type: 'obligate'; obligations: GoalObligation[] }
  | { type: 'review_scope'; scope: GoalReviewScope }
  | { type: 'task'; task: GoalTask }
  | { type: 'evidence'; evidence: GoalEvidence }
  | { type: 'finding'; finding: GoalFinding }
  | { type: 'repair'; repair: GoalRepair }
  | { type: 'accept'; snapshot: GoalSnapshot; reason: string }
  | {
      type: 'foreground_state'
      state: 'paused' | 'active' | 'canceled'
      reason: string
    }

export interface GoalEvent {
  id: string
  expectedRevision: number
  actor: GoalActor
  at: string
  change: GoalChange
}

export interface GoalRecord {
  format: 'pancreator-goal'
  formatVersion: 1 | 2 | 3 | 4
  id: string
  events: GoalEvent[]
}
