/**
 * Supervisor evidence-gap closure and worker policy relay detection (HR-004).
 *
 * Read-only evidence workers (such as `review`) lack shell tools and cannot
 * retrieve deferred policy clauses themselves (for example `PY-001` triggered
 * by Python source paths). Before grading or consolidating `verify`, the
 * supervisor closes recoverable gaps by relaying missing worker-bound policy
 * clauses or running one narrow current-fingerprint verification check, or
 * narrows only the unsupported criterion to `evidence_unavailable`.
 */

import { fileExists, readText, resolveInside } from './io.js'
import {
  hasClauseReceipt,
  readClauseReceipts,
  type ClauseReceipt,
} from './policy-clause.js'
import { invocationWorkers, workerReceiptScope } from './policy-worker-scope.js'
import { panCommand } from './project-config.js'
import type { Invocation } from './types.js'

export interface WorkerPolicyRelayGap {
  worker_id: string
  worker_role: string
  policy_id: string
  trigger: string
  relay_command: string
  evidence_path: string
  reason: string
}

export interface StaleCriterionEvidence {
  criterion_id: string
  receipt_fingerprint: string
  current_fingerprint: string
  targeted_command?: string
  runnable: boolean
}

export interface EvidenceGapActionInput {
  policy_relay_gaps: readonly WorkerPolicyRelayGap[]
  relay_available?: boolean
  stale_criteria: readonly StaleCriterionEvidence[]
  passing_criteria: readonly string[]
}

export type EvidenceGapResolutionAction =
  | 'relay_policy_clause'
  | 'targeted_rerun'
  | 'narrow_unverified'
  | 'reuse_current_evidence'

export interface EvidenceGapActionDecision {
  action: EvidenceGapResolutionAction
  relay_gaps: WorkerPolicyRelayGap[]
  targeted_criteria: string[]
  targeted_commands: string[]
  narrowed_unverified_criteria: string[]
  preserved_passing_criteria: string[]
  rationale: string
}

const PY001_UNDELIVERED_SIGNAL_PATTERNS = [
  /PY-001[^.\n]*(?:not\s+delivered|undelivered|missing|unavailable|cannot\s+(?:retrieve|fetch)|relay|without\s+shell|no\s+shell)/iu,
  /(?:not\s+delivered|undelivered|missing\s+deferred|cannot\s+(?:retrieve|fetch)|please\s+relay|(?:no|without)\s+shell)[^.\n]*PY-001/iu,
]

/** Whether any changed path is a Python source file matching the PY-001 path trigger. */
export function touchesPythonFiles(paths: readonly string[]): boolean {
  return paths.some((entry) => entry.toLowerCase().endsWith('.py'))
}

/** Whether a Markdown evidence report explicitly flags missing PY-001 delivery. */
export function reportFlagsUndeliveredPy001(reportText: string): boolean {
  return PY001_UNDELIVERED_SIGNAL_PATTERNS.some((pattern) =>
    pattern.test(reportText),
  )
}

function workerHasPolicyReceipt(
  root: string,
  invocation: Invocation,
  workerRole: string,
  policyId: string,
  trigger: 'path:**/*.py',
  overrideReceipts?: readonly ClauseReceipt[],
): { delivered: boolean; workerId: string } {
  let registered: ReturnType<typeof invocationWorkers> = []

  try {
    registered = invocationWorkers(root, invocation).filter(
      (entry) => entry.worker_role === workerRole,
    )
  } catch {
    registered = []
  }

  const workerId = registered[0]?.agent_id ?? workerRole

  if (overrideReceipts) {
    return {
      delivered: hasClauseReceipt(overrideReceipts, policyId, trigger),
      workerId,
    }
  }

  const candidateScopes = new Set<string>([
    workerReceiptScope(invocation.invocation_id, workerRole, invocation.run_id),
    ...registered.map((entry) =>
      workerReceiptScope(
        invocation.invocation_id,
        entry.agent_id,
        invocation.run_id,
      ),
    ),
  ])

  for (const scope of candidateScopes) {
    const receipts = readClauseReceipts(root, scope)

    if (hasClauseReceipt(receipts, policyId, trigger)) {
      return { delivered: true, workerId }
    }
  }

  return { delivered: false, workerId }
}

function safePanCommand(root: string): string {
  try {
    return panCommand(root)
  } catch {
    return './bin/pan'
  }
}

/**
 * Detect missing worker-bound deferred policy deliveries (such as `PY-001` for
 * a read-only `review` worker inspecting Python edits) and build the exact
 * supervisor relay command.
 */
export function detectMissingWorkerPolicyRelays(
  root: string,
  invocation: Invocation,
  changedPaths: readonly string[],
  overrideReceipts?: readonly ClauseReceipt[],
): WorkerPolicyRelayGap[] {
  const gaps: WorkerPolicyRelayGap[] = []
  const touchesPy = touchesPythonFiles(changedPaths)

  for (const worker of invocation.evidence_workers ?? []) {
    if (worker.role !== 'review') {
      continue
    }

    const reportAbsolute = worker.evidence_path
      ? resolveInside(root, worker.evidence_path)
      : null
    const reportText =
      reportAbsolute && fileExists(reportAbsolute)
        ? readText(reportAbsolute)
        : ''
    const workerFlaggedPy001 = reportFlagsUndeliveredPy001(reportText)

    // Check whether PY-001 applies to this worker's policies (or the report
    // explicitly named PY-001 as missing).
    const workerPolicies = worker.policies ?? invocation.policies ?? []
    const declaresPy001 = workerPolicies.some(
      (policy) => policy.id === 'PY-001',
    )

    if (!workerFlaggedPy001 && (!touchesPy || !declaresPy001)) {
      continue
    }

    const { delivered, workerId } = workerHasPolicyReceipt(
      root,
      invocation,
      worker.role,
      'PY-001',
      'path:**/*.py',
      overrideReceipts,
    )

    if (!delivered) {
      const command = safePanCommand(root)
      gaps.push({
        worker_id: workerId,
        worker_role: worker.role,
        policy_id: 'PY-001',
        trigger: 'path:**/*.py',
        relay_command:
          `${command} governance clause --policy PY-001 --trigger 'path:**/*.py' ` +
          `--invocation ${invocation.invocation_id} --worker ${workerId} --capabilities ''`,
        evidence_path: worker.evidence_path,
        reason: workerFlaggedPy001
          ? `Review worker reported undelivered PY-001 policy clause in \`${worker.evidence_path}\`; ` +
            'supervisor must relay the worker-scoped clause before asserting direct-review pass.'
          : 'Changed Python files trigger deferred policy PY-001 (`path:**/*.py`), ' +
            'but no worker-scoped delivery receipt exists for the read-only review worker.',
      })
    }
  }

  return gaps
}

/**
 * Decide the smallest lawful supervisor action to close an evidence gap before
 * verify consolidation:
 *  1. Relay missing worker-scoped policy clauses (`PY-001`) when recoverable.
 *  2. Run a narrow targeted check at the current fingerprint for stale criteria
 *     while preserving unrelated passing criteria intact.
 *  3. Narrow only unsupported criteria to `evidence_unavailable` when blocked.
 *  4. Otherwise reuse current-fingerprint evidence directly.
 */
export function evaluateEvidenceGapAction(
  input: EvidenceGapActionInput,
): EvidenceGapActionDecision {
  const relayAvailable = input.relay_available ?? true

  if (input.policy_relay_gaps.length > 0) {
    if (relayAvailable) {
      return {
        action: 'relay_policy_clause',
        relay_gaps: [...input.policy_relay_gaps],
        targeted_criteria: [],
        targeted_commands: [],
        narrowed_unverified_criteria: [],
        preserved_passing_criteria: [...input.passing_criteria],
        rationale:
          `Supervisor must relay ${input.policy_relay_gaps.length} missing ` +
          'worker-scoped deferred policy clause(s) before consolidating direct-review claims.',
      }
    }

    return {
      action: 'narrow_unverified',
      relay_gaps: [...input.policy_relay_gaps],
      targeted_criteria: [],
      targeted_commands: [],
      narrowed_unverified_criteria: input.policy_relay_gaps.map(
        (gap) => `${gap.worker_role}:${gap.policy_id}`,
      ),
      preserved_passing_criteria: [...input.passing_criteria],
      rationale:
        'Deferred policy relay is unavailable; narrow only the unsupported ' +
        'direct-review claim rather than asserting pass from proxy artifacts.',
    }
  }

  const stale = input.stale_criteria.filter(
    (entry) => entry.receipt_fingerprint !== entry.current_fingerprint,
  )

  if (stale.length > 0) {
    const runnable = stale.filter(
      (entry) =>
        entry.runnable &&
        typeof entry.targeted_command === 'string' &&
        entry.targeted_command.trim().length > 0,
    )
    const unrunnable = stale.filter((entry) => !runnable.includes(entry))

    if (runnable.length > 0) {
      return {
        action: 'targeted_rerun',
        relay_gaps: [],
        targeted_criteria: runnable.map((entry) => entry.criterion_id),
        targeted_commands: [
          ...new Set(
            runnable.flatMap((entry) =>
              typeof entry.targeted_command === 'string'
                ? [entry.targeted_command.trim()]
                : [],
            ),
          ),
        ],
        narrowed_unverified_criteria: unrunnable.map(
          (entry) => entry.criterion_id,
        ),
        preserved_passing_criteria: [...input.passing_criteria],
        rationale:
          `Stale receipt(s) detected for ${runnable.map((e) => e.criterion_id).join(', ')}; ` +
          'run only the targeted current-fingerprint check(s) while keeping unrelated passing criteria intact.',
      }
    }

    return {
      action: 'narrow_unverified',
      relay_gaps: [],
      targeted_criteria: [],
      targeted_commands: [],
      narrowed_unverified_criteria: stale.map((entry) => entry.criterion_id),
      preserved_passing_criteria: [...input.passing_criteria],
      rationale:
        'Stale criterion receipt(s) cannot be refreshed automatically; mark only ' +
        'those unsupported criteria as evidence_unavailable and preserve unrelated passing criteria.',
    }
  }

  return {
    action: 'reuse_current_evidence',
    relay_gaps: [],
    targeted_criteria: [],
    targeted_commands: [],
    narrowed_unverified_criteria: [],
    preserved_passing_criteria: [...input.passing_criteria],
    rationale:
      'All worker-scoped policies are delivered and receipts match the current workspace fingerprint.',
  }
}

// Derive the supervisor's next steps from the invocation, never from
// worker-supplied shell text. The supervisor owns execution and delivery.
export function supervisorEvidenceActions(
  root: string,
  invocation: Invocation,
): string[] {
  if (invocation.stage.slug !== 'verify') {
    return []
  }

  const changed = (invocation.workspace_before?.entries ?? []).map((entry) =>
    entry.slice(3),
  )
  const gaps = detectMissingWorkerPolicyRelays(root, invocation, changed)
  const action = evaluateEvidenceGapAction({
    policy_relay_gaps: gaps,
    stale_criteria: [],
    passing_criteria: [],
  })
  const instructions = action.relay_gaps.map(
    (gap) =>
      'After registering the review worker and before grading, run ' +
      gap.relay_command +
      ' and deliver the returned clause to ' +
      gap.worker_id +
      '. If unavailable, mark only the affected review claim evidence_unavailable.',
  )

  const fingerprint = invocation.workspace_before?.fingerprint

  if (!fingerprint) {
    return instructions
  }

  const gates = (invocation.inputs?.references ?? []).flatMap((ref) =>
    ref.gate_evidence ? [ref.gate_evidence] : [],
  )
  const current = new Set(
    gates
      .filter((g) => g.current && g.fingerprint === fingerprint)
      .map((g) => g.profile),
  )
  const stale = gates.filter(
    (g) => !current.has(g.profile) && g.fingerprint !== fingerprint,
  )

  if (!stale.length) {
    return instructions
  }

  const decision = evaluateEvidenceGapAction({
    policy_relay_gaps: [],
    passing_criteria: [...current],
    stale_criteria: stale.map((g) => ({
      criterion_id: g.profile,
      receipt_fingerprint: g.fingerprint,
      current_fingerprint: fingerprint,
      runnable: g.profile === 'impacted',
      targeted_command:
        safePanCommand(root) +
        ' repository-check impacted --run ' +
        invocation.run_id,
    })),
  })

  for (const command of decision.targeted_commands) {
    instructions.push(
      'For stale impacted evidence, run ' +
        command +
        ' once at ' +
        fingerprint +
        ' before grading. Use the new receipt only at that fingerprint.',
    )
  }

  for (const profile of new Set(decision.narrowed_unverified_criteria)) {
    instructions.push(
      'The ' +
        profile +
        ' receipt is stale. Mark claims relying solely on it evidence_unavailable unless refreshed by an authorized check. Preserve unrelated results.',
    )
  }

  return instructions
}
