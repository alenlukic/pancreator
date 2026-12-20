import { assertNoForegroundGoal } from '../goals/foreground-custody.js'
/** Phase E transport and custody. Deliberately not an agent-facing dispatch route. */
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { invariant } from '../errors.js'
import { isRecord, sha256 } from '../io.js'
import { receiptCurrent } from '../goals/inputs.js'
import { replayGoal } from '../goals/model.js'
import { readGoal } from '../goals/store.js'
import { readSupervision, updateSupervision } from './store.js'
import { requireDelegationSlot } from '../delegation/authority.js'
import type {
  Attempt,
  AttemptBinding,
  DirectObservation,
  LaunchIdentity,
  Observation,
  ObservationLimits,
  SupervisionBoundary,
  SupervisionRecord,
} from './types.js'
import type { GoalReceipt } from '../goals/types.js'

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}
function identity(value: LaunchIdentity): boolean {
  return !!value && text(value.handle) && text(value.launchIdentity)
}
/** Check the digest and structure against a single read of the receipt. */
export function matchesReceipt(
  receipt: GoalReceipt,
  expected: object,
): boolean {
  try {
    const bytes = readFileSync(receipt.path)

    if (sha256(bytes) !== receipt.digest) {
      return false
    }

    const payload: unknown = JSON.parse(bytes.toString('utf8'))
    return isRecord(payload) && sha256(payload) === sha256(expected)
  } catch {
    return false
  }
}

export function attestedLaunch(
  binding: AttemptBinding,
  launch: LaunchIdentity,
): boolean {
  if (!identity(launch)) {
    return false
  }

  const packet = binding.delegation

  if (!packet) {
    return true
  }

  const proof = launch.dispatch

  if (
    !proof ||
    proof.model !== packet.model ||
    proof.instructionDigest !== binding.instructionDigest ||
    proof.grantDigest !== sha256(packet.grant)
  ) {
    return false
  }

  return matchesReceipt(proof.receipt, {
    binding,
    handle: launch.handle,
    launchIdentity: launch.launchIdentity,
    model: proof.model,
    instructionDigest: proof.instructionDigest,
    grantDigest: proof.grantDigest,
  })
}
/** A current file alone does not bind the counters to this attempt. */
export function usageMatchesAttempt(
  attemptId: string,
  usage: NonNullable<DirectObservation['usage']>,
): boolean {
  const { inputTokens, outputTokens } = usage
  return (
    [inputTokens, outputTokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) && matchesReceipt(usage.receipt, { attemptId, inputTokens, outputTokens })
  )
}

export function qualifiedLimits(
  boundary: SupervisionBoundary,
  binding: AttemptBinding,
) {
  const q = boundary.qualification()
  invariant(
    q.adapterId === binding.adapterId &&
      q.independentObservation === true &&
      q.boundedCalls === true &&
      q.exclusiveWrites === true &&
      q.rootRecovery === true &&
      validLimits(q.limits),
    'Adapter is not qualified for supervised work',
  )
  return q.limits
}

function validLimits(limits: ObservationLimits): boolean {
  return (
    !!limits &&
    [limits.maxGapMs, limits.probeMs, limits.launchMs].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647,
    ) &&
    limits.probeMs < limits.maxGapMs
  )
}

/** Timer independent of the adapter's result. Ignore late replies; abort is not
 * exit or custody evidence. A blocking synchronous adapter is not qualified. */
async function bounded<T>(
  ms: number,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  invariant(ms > 0, 'Observation deadline exhausted')

  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const start = performance.now()

  try {
    const result = await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Independent deadline expired'))
          abort.abort()
        }, ms)
      }),
      Promise.resolve().then(() => action(abort.signal)),
    ])
    invariant(performance.now() - start <= ms, 'Independent deadline exceeded')
    return result
  } finally {
    clearTimeout(timer)
  }
}

export type SupervisionState =
  | 'not_dispatched'
  | 'running'
  | 'uncertain'
  | 'awaiting_audit'
  | 'ready_to_reconcile'
  | 'reconciled'

/** A product report, watcher wake, quiet process or drained output alone is never a verdict. */
export function supervisionState(attempt: Attempt): SupervisionState {
  if (attempt.reconciliation) {
    return 'reconciled'
  }

  if (attempt.dispatchStartedAt === undefined) {
    return 'not_dispatched'
  }

  const observation = attempt.observations.at(-1)
  const fact = observation?.fact

  if (
    !fact ||
    observation.blocker ||
    !receiptCurrent(fact.receipt) ||
    !attestedLaunch(attempt.binding, fact.launch)
  ) {
    return 'uncertain'
  }

  if (fact.execution === 'running') {
    return 'running'
  }

  if (
    !['exited', 'excluded'].includes(fact.execution) ||
    fact.writers !== 'excluded'
  ) {
    return 'uncertain'
  }

  if (fact.audit !== 'final' || fact.output !== 'drained') {
    return 'awaiting_audit'
  }

  return 'ready_to_reconcile'
}

export class SupervisionController {
  private readonly stateRoot: string
  private readonly workspace: string
  constructor(
    stateRoot: string,
    workspace: string,
    private readonly parentId: string,
    private readonly boundary: SupervisionBoundary,
  ) {
    this.stateRoot = realpathSync(stateRoot)
    this.workspace = realpathSync(workspace)
    invariant(text(parentId), 'Missing authenticated parent')
  }
  private authorize(
    action: Parameters<SupervisionBoundary['authorize']>[0],
    binding: AttemptBinding,
  ) {
    invariant(
      binding.workspace === this.workspace &&
        (binding.parentId === this.parentId ||
          ((action === 'observe' || action === 'reconcile') &&
            this.boundary.recoverParent?.(this.parentId, binding) === true)) &&
        this.boundary.authorize(action, binding) === true,
      `Supervision ${action} denied for ${binding.attemptId}`,
    )

    if (binding.delegation && (action === 'reserve' || action === 'dispatch')) {
      invariant(
        this.boundary.authorizeDelegation?.(action, binding) === true,
        'Delegation admission boundary required',
      )
    }

    return qualifiedLimits(this.boundary, binding)
  }
  private current(record: SupervisionRecord, attemptId: string) {
    const attempt = record.attempts.find(
      (item) => item.binding.attemptId === attemptId && !item.reconciliation,
    )
    invariant(
      attempt?.binding.attemptId === attemptId,
      'No matching active supervised attempt; reconcile current owner',
    )
    return attempt
  }
  private mutate<T>(attemptId: string, update: (attempt: Attempt) => T): T {
    return updateSupervision(this.stateRoot, this.workspace, (record) =>
      update(this.current(record, attemptId)),
    )
  }
  read(attemptId: string): Attempt {
    const attempt = readSupervision(
      this.stateRoot,
      this.workspace,
    ).attempts.find((item) => item.binding.attemptId === attemptId)
    invariant(attempt, 'Unknown supervised attempt')
    this.authorize('observe', attempt.binding)
    return attempt
  }
  private verifyInput(binding: AttemptBinding) {
    const view = replayGoal(readGoal(this.stateRoot, binding.goalId))
    invariant(
      (!binding.delegation || !view.acceptance) &&
        view.revision === binding.goalRevision &&
        view.objectiveRevision === binding.objectiveRevision &&
        view.snapshot.workspaceRoot === this.workspace &&
        sha256(view.snapshot) === binding.snapshotDigest &&
        sha256(this.boundary.snapshot()) === binding.snapshotDigest,
      'Goal or workspace input changed before dispatch',
    )
  }
  /** Persist intended identity and exclusive scope before any launch. A repeated
   * admission of the same token returns the original reservation, never a new one. */
  reserve(binding: AttemptBinding): Attempt {
    invariant(
      [
        binding.attemptId,
        binding.assignmentId,
        binding.goalId,
        binding.parentId,
        binding.workerId,
        binding.adapterId,
      ].every(text) &&
        /^[a-f0-9]{64}$/u.test(binding.instructionDigest) &&
        binding.parentId !== binding.workerId &&
        Array.isArray(binding.writePaths) &&
        binding.writePaths.every(
          (p) =>
            text(p) &&
            !path.isAbsolute(p) &&
            p === path.posix.normalize(p) &&
            !p.split('/').includes('..') &&
            p !== '.' &&
            !p.includes('\\'),
        ) &&
        new Set(binding.writePaths).size === binding.writePaths.length,
      'Invalid supervised assignment identity or scope',
    )
    const limits = this.authorize('reserve', binding)
    return updateSupervision(this.stateRoot, this.workspace, (record) => {
      assertNoForegroundGoal(this.stateRoot, this.workspace)
      const existing = record.attempts.find(
        (item) => item.binding.attemptId === binding.attemptId,
      )

      if (existing) {
        invariant(
          sha256(existing.binding) === sha256(binding),
          'Conflicting attempt replay',
        )
        return existing
      }

      this.authorize('reserve', binding)
      requireDelegationSlot(record, binding)

      if (binding.delegation) {
        record.version = 2
      }

      this.verifyInput(binding)
      const attempt: Attempt = {
        binding,
        limits,
        admittedAt: Date.now(),
        observations: [],
        acknowledgments: [],
        followUps: [],
      }
      record.attempts.push(attempt)
      return attempt
    })
  }
  async dispatch(attemptId: string): Promise<Attempt> {
    const attempt = this.mutate(attemptId, (current) => {
      const limits = this.authorize('dispatch', current.binding)
      invariant(
        sha256(limits) === sha256(current.limits),
        'Supervision limits changed; reconcile admission',
      )
      invariant(
        current.dispatchStartedAt === undefined,
        'Dispatch already intended; observe and reconcile instead of relaunching',
      )
      this.verifyInput(current.binding)
      current.dispatchStartedAt = Date.now()
      return current
    })
    let launch: LaunchIdentity | undefined
    let failure: string | undefined

    try {
      launch = await bounded(attempt.limits.launchMs, (signal) =>
        this.boundary.launch(attempt.binding, signal),
      )
      invariant(
        attestedLaunch(attempt.binding, launch),
        'Invalid or unattested launch identity',
      )
    } catch (error) {
      failure = String(error)
      launch = undefined
    }

    return this.mutate(attemptId, (current) => {
      invariant(
        current.binding.parentId === this.parentId,
        'Dispatch parent changed',
      )
      invariant(
        !launch || !current.launch || sha256(current.launch) === sha256(launch),
        'Contradictory launch registration; retain reservation',
      )

      if (launch) {
        current.launch = launch
      }

      if (failure) {
        current.dispatchError = failure
      }

      return current
    })
  }
  private validateFact(
    fact: DirectObservation,
    attempt: Attempt,
    challenge: string,
  ) {
    invariant(
      fact &&
        sha256(fact.binding) === sha256(attempt.binding) &&
        fact.challenge === challenge &&
        ['direct-host', 'independent-executor'].includes(fact.source) &&
        attestedLaunch(attempt.binding, fact.launch) &&
        (!attempt.launch || sha256(attempt.launch) === sha256(fact.launch)) &&
        ['running', 'exited', 'excluded', 'unknown'].includes(fact.execution) &&
        ['pending', 'drained', 'unknown'].includes(fact.output) &&
        ['present', 'excluded', 'unknown'].includes(fact.writers) &&
        ['pending', 'final', 'unknown'].includes(fact.audit) &&
        ['pass', 'fail', 'blocked', 'unknown'].includes(fact.reportedOutcome) &&
        Array.isArray(fact.descendants) &&
        fact.descendants.every(identity) &&
        (!fact.shell || identity(fact.shell)) &&
        receiptCurrent(fact.receipt),
      'Missing, stale, or mismatched independent observation',
    )

    if (fact.usage) {
      const previous = [...attempt.observations]
        .reverse()
        .find((o) => o.fact?.usage)?.fact?.usage
      invariant(
        usageMatchesAttempt(attempt.binding.attemptId, fact.usage) &&
          (!previous ||
            (fact.usage.inputTokens >= previous.inputTokens &&
              fact.usage.outputTokens >= previous.outputTokens)),
        'Invalid or regressed cumulative attempt usage',
      )
    }
    invariant(
      fact.execution !== 'exited' ||
        (typeof fact.exitCode === 'number' &&
          Number.isSafeInteger(fact.exitCode) &&
          fact.exitCode >= 0 &&
          fact.exitCode <= 255) ||
        text(fact.signal),
      'Exit lacks status or signal evidence',
    )
    invariant(
      fact.execution !== 'running' ||
        fact.writers !== 'excluded' ||
        (!!attempt.binding.delegation &&
          attempt.binding.writePaths.length === 0),
      'Running execution contradicts writer exclusion',
    )
  }
  /** Observe now, even if a previous watcher never returned. Do not wait for a
   * ledger. A fresh challenge prevents a delayed result crossing attempts. */
  async observe(attemptId: string, budgetMs?: number): Promise<Observation> {
    const attempt = this.read(attemptId)
    invariant(
      !attempt.reconciliation && attempt.dispatchStartedAt !== undefined,
      'No unresolved dispatch to observe',
    )
    const limits = this.authorize('observe', attempt.binding)
    const gapLimit = Math.min(limits.maxGapMs, attempt.limits.maxGapMs)
    const previous =
      [...attempt.observations]
        .reverse()
        .find((o) => o.fact && o.fact.execution !== 'unknown')?.startedAt ??
      attempt.dispatchStartedAt

    const startedAt = Date.now()
    const monotonicStart = performance.now()
    const id = randomUUID()

    let fact: DirectObservation | undefined
    let blocker: string | undefined

    try {
      const remainingGap = gapLimit - (startedAt - previous)
      const budget = Math.min(
        // If already overdue, attempt recovery immediately with a bounded
        // probe, but report the missed deadline rather than hiding it.
        remainingGap > 0 ? remainingGap : Infinity,
        limits.probeMs,
        attempt.limits.probeMs,
        budgetMs ?? Infinity,
      )
      fact = await bounded(budget, (signal) =>
        this.boundary.probe(attempt.binding, attempt.launch, id, signal),
      )
      this.validateFact(fact, attempt, id)

      if (
        fact.execution === 'unknown' ||
        fact.writers === 'unknown' ||
        (fact.execution !== 'running' && fact.writers === 'present')
      ) {
        blocker =
          'Independent status or writer custody unresolved; retain assignment'
      }
    } catch (error) {
      fact = undefined
      blocker = String(error)
    }

    const endedAt = Date.now()
    const gapMs = Math.max(
      0,
      endedAt - previous,
      Math.ceil(performance.now() - monotonicStart),
    )

    if (startedAt < previous || endedAt < startedAt) {
      fact = undefined
      blocker = 'Observation clock moved backwards; reconcile time and custody'
    }
    const observation: Observation = {
      id,
      startedAt,
      endedAt,
      gapMs,
      overdueMs: Math.max(0, gapMs - gapLimit),
      ...(fact ? { fact } : {}),
      ...(blocker ? { blocker } : {}),
      owner: this.parentId,
    }
    return this.mutate(attemptId, (current) => {
      this.authorize('observe', current.binding)
      invariant(
        current.observations.at(-1)?.id === attempt.observations.at(-1)?.id &&
          (!current.launch ||
            !fact ||
            sha256(current.launch) === sha256(fact.launch)),
        'Observation superseded; reconcile latest observation',
      )

      if (fact && !current.launch) {
        current.launch = fact.launch
      }

      current.observations.push(observation)
      return observation
    })
  }
  /** Finite independent wait. Probe time reduces sleep, and a failed probe
   * returns control rather than retrying forever. Resume makes a new observation. */
  async wait(
    attemptId: string,
    intervalMs: number,
    maxWaitMs: number,
  ): Promise<Attempt> {
    const attempt = this.read(attemptId)
    const limits = this.authorize('observe', attempt.binding)
    const probeMs = Math.min(limits.probeMs, attempt.limits.probeMs)
    const maxGapMs = Math.min(limits.maxGapMs, attempt.limits.maxGapMs)
    invariant(
      Number.isSafeInteger(intervalMs) &&
        intervalMs > 0 &&
        intervalMs + probeMs <= maxGapMs &&
        Number.isSafeInteger(maxWaitMs) &&
        maxWaitMs > 0 &&
        maxWaitMs <= 2_147_483_647,
      'Invalid independent observation schedule',
    )
    const deadline = performance.now() + maxWaitMs

    for (;;) {
      const start = performance.now()
      const remaining = Math.floor(deadline - start)

      if (remaining <= 0) {
        return this.read(attemptId)
      }

      const observation = await this.observe(attemptId, remaining)
      const current = this.read(attemptId)

      if (
        observation.blocker ||
        observation.overdueMs ||
        !['running', 'awaiting_audit'].includes(supervisionState(current))
      ) {
        return current
      }

      const sleepMs = Math.min(
        intervalMs - (performance.now() - start),
        deadline - performance.now(),
      )

      if (sleepMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, sleepMs))
      }
    }
  }
  acknowledge(attemptId: string, observationId: string) {
    return this.mutate(attemptId, (attempt) => {
      this.authorize('observe', attempt.binding)
      invariant(
        attempt.observations.some((o) => o.id === observationId),
        'Unknown observation acknowledgment',
      )

      if (
        !attempt.acknowledgments.some(
          (a) =>
            a.observationId === observationId && a.parentId === this.parentId,
        )
      ) {
        attempt.acknowledgments.push({
          observationId,
          parentId: this.parentId,
          at: Date.now(),
        })
      }

      return attempt
    })
  }
  followUp(attemptId: string, observationId: string, action: string) {
    return this.mutate(attemptId, (attempt) => {
      this.authorize('observe', attempt.binding)
      invariant(
        text(action) &&
          attempt.acknowledgments.some(
            (a) =>
              a.observationId === observationId && a.parentId === this.parentId,
          ),
        'Follow-up requires acknowledged observation',
      )
      const previous = attempt.followUps.find(
        (a) =>
          a.observationId === observationId && a.parentId === this.parentId,
      )
      invariant(
        !previous || previous.action === action,
        'Conflicting follow-up replay',
      )

      if (!previous) {
        attempt.followUps.push({
          observationId,
          parentId: this.parentId,
          at: Date.now(),
          action,
        })
      }

      return attempt
    })
  }
  /** Release only after current direct evidence, acknowledgment, actual follow-up
   * and trusted reconciliation of effects. Never accepts a goal or grants retry. */
  reconcile(attemptId: string, observationId: string): Attempt {
    return this.mutate(attemptId, (attempt) => {
      this.authorize('reconcile', attempt.binding)
      invariant(
        !readSupervision(this.stateRoot, this.workspace).attempts.some(
          (child) =>
            child.binding.delegation?.parentAttemptId === attemptId &&
            !child.reconciliation,
        ),
        'Unresolved descendants retain parent custody',
      )
      const last = attempt.observations.at(-1)
      invariant(
        last?.id === observationId &&
          last.fact &&
          supervisionState(attempt) === 'ready_to_reconcile' &&
          attempt.followUps.some(
            (f) =>
              f.observationId === observationId && f.parentId === this.parentId,
          ),
        'Current terminal custody evidence and parent follow-up required',
      )
      const proof = this.boundary.reconcile(attempt.binding, last.fact)
      invariant(
        proof.writersExcluded === true &&
          text(proof.reason) &&
          proof.snapshot.workspaceRoot === this.workspace &&
          sha256(proof.snapshot) === sha256(this.boundary.snapshot()) &&
          receiptCurrent(proof.receipt),
        'Prior effects or future writes not reconciled',
      )
      attempt.reconciliation = {
        observationId,
        parentId: this.parentId,
        at: Date.now(),
        snapshot: proof.snapshot,
        receipt: proof.receipt,
        reason: proof.reason,
      }
      return attempt
    })
  }
}
