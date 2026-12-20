import { realpathSync } from 'node:fs'
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import { replayGoal } from '../goals/model.js'
import { readGoal } from '../goals/store.js'
import type { GoalReceipt } from '../goals/types.js'
import { receiptCurrent } from '../goals/inputs.js'
import {
  attestedLaunch,
  matchesReceipt,
  qualifiedLimits,
  SupervisionController,
} from '../supervision/controller.js'
import { readSupervision, updateSupervision } from '../supervision/store.js'
import type {
  AttemptBinding,
  SupervisionBoundary,
} from '../supervision/types.js'
import { delegationPacket, validateDelegationPacket } from './authority.js'
import type {
  DelegatedAction,
  DelegationPolicy,
  DelegationRequest,
} from './types.js'

export interface DelegationBoundary extends SupervisionBoundary {
  /** Independently authenticate an exact, undispatched cancellation. */
  authorizeCancellation?(
    actor: string,
    binding: AttemptBinding,
    reason: string,
  ): GoalReceipt | undefined
  /** Trusted, current control plane. Undefined means no new admissions. */
  policy(): DelegationPolicy | undefined
  delegationQualification(): {
    attestedDispatch: boolean
    effectEnforcement: boolean
    nestedReadOnly: boolean
    temporaryPacket: boolean
    ancestorRecovery: boolean
  }
}

function requireQualification(
  adapter: DelegationBoundary,
  binding: AttemptBinding,
) {
  const q = adapter.delegationQualification()
  invariant(
    binding.delegation &&
      q.attestedDispatch === true &&
      q.effectEnforcement === true &&
      (!binding.delegation.parentAttemptId ||
        (q.nestedReadOnly === true && q.ancestorRecovery === true)) &&
      (binding.delegation.origin !== 'temporary' || q.temporaryPacket === true),
    'Delegation adapter is not qualified for requested capability',
  )
}

/** A qualified adapter must invoke this before each effect and enforce its
 * result, including while a parent or policy changes. It is not a sandbox. */
export function authorizeDelegatedEffect(
  stateRoot: string,
  binding: AttemptBinding,
  boundary: DelegationBoundary,
  action: DelegatedAction,
  resource?: string,
): void {
  const record = readSupervision(stateRoot, binding.workspace)
  const current = record.attempts.find(
    (a) => a.binding.attemptId === binding.attemptId,
  )
  invariant(
    current &&
      !current.reconciliation &&
      current.dispatchStartedAt !== undefined &&
      sha256(current.binding) === sha256(binding),
    'No current delegated assignment',
  )
  invariant(
    current.launch && attestedLaunch(binding, current.launch),
    'No current attested launch; hold worker effects',
  )
  const observation = current.observations.at(-1)
  invariant(
    !observation ||
      (!observation.blocker &&
        observation.fact?.execution === 'running' &&
        receiptCurrent(observation.fact.receipt)),
    'Delegated execution not running',
  )
  const now = Date.now()
  const lastSeen = observation?.endedAt ?? current.dispatchStartedAt
  invariant(
    now >= lastSeen && now - lastSeen <= current.limits.maxGapMs,
    'Current supervision observation required',
  )
  requireQualification(boundary, binding)
  invariant(
    sha256(qualifiedLimits(boundary, binding)) === sha256(current.limits),
    'Supervision limits changed',
  )
  const policy = boundary.policy()
  invariant(
    policy && boundary.authorize('dispatch', binding) === true,
    'Delegation effect enforcement unavailable',
  )
  validateDelegationPacket(policy, binding, record.attempts)
  requireRunningAncestors(binding, record.attempts, boundary)
  const view = replayGoal(readGoal(stateRoot, binding.goalId))
  invariant(
    view.objectiveRevision === binding.objectiveRevision &&
      sha256(view.snapshot) === binding.snapshotDigest &&
      !view.acceptance,
    'Goal changed or accepted; reconcile delegated work',
  )
  const packet = binding.delegation
  invariant(packet, 'Delegation packet required')
  const grant = packet.grant
  invariant(grant.actions.includes(action), `Delegated ${action} denied`)

  if (action === 'read' || action === 'write') {
    invariant(
      resource && grant.paths.includes(resource),
      'Delegated path denied',
    )
  } else if (action === 'check') {
    invariant(
      resource && grant.profiles.includes(resource),
      'Delegated profile denied',
    )
  }
}

function requireRunningAncestors(
  binding: AttemptBinding,
  history: ReturnType<typeof readSupervision>['attempts'],
  adapter: DelegationBoundary,
) {
  let parentId = binding.delegation?.parentAttemptId
  const now = Date.now()

  while (parentId) {
    const parent = history.find((a) => a.binding.attemptId === parentId)
    const observation = parent?.observations.at(-1)
    invariant(
      parent &&
        !parent.reconciliation &&
        observation?.fact?.execution === 'running' &&
        !observation.blocker &&
        receiptCurrent(observation.fact.receipt) &&
        attestedLaunch(parent.binding, observation.fact.launch) &&
        now - observation.endedAt <= parent.limits.maxGapMs &&
        now >= observation.endedAt,
      'Nested parent requires current running observation',
    )
    requireQualification(adapter, parent.binding)
    invariant(
      adapter.authorize('dispatch', parent.binding) === true &&
        sha256(qualifiedLimits(adapter, parent.binding)) ===
          sha256(parent.limits),
      'Delegated ancestor authority changed',
    )
    parentId = parent.binding.delegation?.parentAttemptId
  }
}

/** Compose Phase E transport/custody rather than providing a second dispatcher.
 * All callers and adapters are trusted harness code, not worker tool inputs. */
export class DelegationController extends SupervisionController {
  constructor(
    private readonly state: string,
    private readonly root: string,
    private readonly actor: string,
    private readonly adapter: DelegationBoundary,
  ) {
    super(state, root, actor, {
      qualification: () => adapter.qualification(),
      snapshot: () => adapter.snapshot(),
      launch: (binding, signal) => adapter.launch(binding, signal),
      probe: (binding, launch, challenge, signal) =>
        adapter.probe(binding, launch, challenge, signal),
      reconcile: (binding, observation) =>
        adapter.reconcile(binding, observation),
      // Disabling admission must never prevent observation/reconciliation.
      authorize: (action, binding) =>
        !!binding.delegation && adapter.authorize(action, binding),
      recoverParent: (actorId, binding) => {
        if (
          !binding.delegation?.parentAttemptId ||
          adapter.delegationQualification().ancestorRecovery !== true ||
          adapter.recoverParent?.(actorId, binding) !== true
        ) {
          return false
        }
        const history = readSupervision(
          realpathSync(state),
          realpathSync(root),
        ).attempts
        const parent = history.find(
          (a) => a.binding.attemptId === binding.delegation?.parentAttemptId,
        )
        const fact = parent?.observations.at(-1)?.fact

        // Confirm the immediate parent has exited; a silent live parent is not replaceable.
        if (
          !parent ||
          !fact ||
          !['exited', 'excluded'].includes(fact.execution) ||
          !receiptCurrent(fact.receipt) ||
          !attestedLaunch(parent.binding, fact.launch)
        ) {
          return false
        }

        let ancestor = parent

        while (ancestor) {
          if (ancestor.binding.parentId === actorId) {
            return true
          }

          const next = history.find(
            (a) =>
              a.binding.attemptId ===
              ancestor.binding.delegation?.parentAttemptId,
          )

          if (!next) {
            break
          }

          ancestor = next
        }
        return false
      },
      authorizeDelegation: (_action, binding) => {
        if (!binding.delegation) {
          return false
        }
        const policy = adapter.policy()
        requireQualification(adapter, binding)
        invariant(policy, 'No approved delegation policy')
        const history = readSupervision(
          realpathSync(state),
          realpathSync(root),
        ).attempts
        validateDelegationPacket(policy, binding, history)
        requireRunningAncestors(binding, history, adapter)
        return true
      },
    })
  }
  /** Serialize cancellation with dispatch intent. Never infer a failed launch. */
  cancelUndispatched(attemptId: string, reason: string) {
    return updateSupervision(
      realpathSync(this.state),
      realpathSync(this.root),
      (record) => {
        const attempt = record.attempts.find(
          (a) => a.binding.attemptId === attemptId,
        )
        invariant(
          attempt?.binding.delegation &&
            !attempt.reconciliation &&
            attempt.dispatchStartedAt === undefined &&
            !attempt.launch &&
            !attempt.observations.length &&
            reason.trim(),
          'Only an undispatched reservation can be cancelled',
        )
        // read authenticates the parent or a qualified recovering ancestor.
        this.read(attemptId)
        const receipt = this.adapter.authorizeCancellation?.(
          this.actor,
          attempt.binding,
          reason,
        )
        invariant(
          receipt &&
            matchesReceipt(receipt, {
              actor: this.actor,
              binding: attempt.binding,
              reason,
            }),
          'Authenticated cancellation receipt required',
        )
        const snapshot = this.adapter.snapshot()
        invariant(
          snapshot.workspaceRoot === attempt.binding.workspace,
          'Cancellation workspace mismatch',
        )
        attempt.reconciliation = {
          cancelled: true,
          parentId: this.actor,
          at: Date.now(),
          reason,
          receipt,
          snapshot,
        }
        return attempt
      },
    )
  }
  admit(
    binding: Omit<
      AttemptBinding,
      'delegation' | 'instructionDigest' | 'writePaths'
    >,
    request: DelegationRequest,
  ) {
    const policy = this.adapter.policy()
    invariant(policy, 'No approved delegation policy')
    const history = readSupervision(
      realpathSync(this.state),
      realpathSync(this.root),
    ).attempts
    const delegation = delegationPacket(policy, binding, request, history)
    return this.reserve({
      ...binding,
      delegation,
      instructionDigest: sha256({
        role: delegation.roleInstructions,
        assignment: delegation.instructions,
      }),
      writePaths: delegation.grant.actions.includes('write')
        ? delegation.grant.paths
        : [],
    })
  }
}
