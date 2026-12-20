import { assertNoForegroundGoal } from './foreground-custody.js'
import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import { runGit } from '../git/core.js'
import {
  readInstallationIdentity,
  loadProjectConfig,
} from '../project-config/resolve.js'
import { resolveExistingWorktree } from '../worktrees.js'
import { resolveRoots } from '../workspace/roots.js'
import type { RepositoryCheckResult } from '../repository-checks/config.js'
import { captureGoalSnapshot, assessGoal, goalReceipt } from './inputs.js'
import { criterionDigest, replayGoal } from './model.js'
import { appendGoalEvents, readGoal } from './store.js'
import { goalCheckEvidence, resolveGoalObligations } from './checks.js'
import { activeAttempt, readSupervision } from '../supervision/store.js'
import {
  directDiscretion,
  requireDirectAction,
  type DirectAction,
  type DirectAuthority,
} from './direct-authority.js'
import type {
  DirectPilotSpec,
  GoalActor,
  GoalChange,
  GoalCriterion,
  GoalObligation,
  GoalRecord,
  GoalTask,
} from './types.js'

/** Trusted foreground boundary, never agent-supplied JSON or CLI flags.
 * Host authentication, exclusive custody against legacy writers, binding target
 * instructions and independent review classification must be proven by caller. */
export interface DirectBoundary {
  authority(): DirectAuthority
  exclusive(): boolean
  obligations(): { obligation: GoalObligation; trigger?: string }[]
  triggers(): string[]
  inputFiles(): Record<string, string>
  runCheck?(profile: string): {
    result: RepositoryCheckResult
    custody: 'reconciled' | 'unknown'
    inspectedErrors: string[]
  }
}

export class DirectGoal {
  private readonly roots
  private readonly lead: GoalActor
  private holdReservation = false
  constructor(
    private readonly installation: string,
    private readonly id: string,
    actorId: string,
    private readonly boundary: DirectBoundary,
    worktree?: string,
  ) {
    const identity = readInstallationIdentity(installation)
    invariant(
      identity?.installation_mode && identity.workspace_root,
      'Unresolved direct installation identity',
    )
    this.roots = resolveRoots({
      installation_root: installation,
      workspace_root:
        worktree === undefined
          ? identity.workspace_root
          : resolveExistingWorktree(installation, worktree).path,
      state_root:
        loadProjectConfig(installation).state_root ?? '.pancreator/runtime',
    })
    this.lead = { id: actorId, role: 'lead' }
  }
  private authorize(action: DirectAction, resource?: string) {
    const a = this.boundary.authority()
    requireDirectAction(
      a,
      {
        actorId: this.lead.id,
        goalId: this.id,
        workspaceRoot: this.roots.workspace_root,
      },
      action,
      resource,
    )
    return a
  }
  private snapshot() {
    return captureGoalSnapshot(
      this.installation,
      this.roots.workspace_root,
      this.roots.workspace_id,
      this.boundary.inputFiles(),
    )
  }
  private read() {
    return readGoal(this.roots.state_root, this.id)
  }
  private append(record: GoalRecord, changes: GoalChange[]) {
    return appendGoalEvents(
      this.roots.state_root,
      this.id,
      changes.map((change, i) => ({
        id: randomUUID(),
        expectedRevision: record.events.length + i,
        actor: this.lead,
        at: new Date().toISOString(),
        change,
      })),
    )
  }
  /** Interrupted/uncertain custody retains the reservation. A caller must
   * reconcile it with actual owners, never clear it because a PID disappeared. */
  private exclusive<T>(work: () => T): T {
    const lock = path.join(
      this.roots.state_root,
      `direct-${sha256(this.roots.workspace_root)}.lock`,
    )
    invariant(
      this.boundary.exclusive(),
      'Direct workspace custody unknown; reconcile owners',
    )
    mkdirSync(lock)
    this.holdReservation = false

    try {
      assertNoForegroundGoal(this.roots.state_root, this.roots.workspace_root)
      invariant(this.boundary.exclusive(), 'Direct workspace custody changed')
      invariant(
        !activeAttempt(
          readSupervision(this.roots.state_root, this.roots.workspace_root),
        ),
        'Workspace reserved by supervised attempt; reconcile owner before direct work',
      )
      return work()
    } finally {
      if (!this.holdReservation && this.boundary.exclusive()) {
        rmdirSync(lock)
      }
    }
  }
  /** Only an authenticated operator invokes this trusted entrypoint. */
  create(
    operatorId: string,
    request: string,
    constraints: string[],
    criteria: GoalCriterion[],
    guides: DirectPilotSpec['guides'],
  ) {
    return this.exclusive(() => {
      this.authorize('plan')

      for (const guide of guides) {
        this.authorize('read', guide.path)
        invariant(
          sha256(readFileSync(this.guide(guide.path))) === guide.beforeDigest,
          'Guide does not match authorized starting bytes',
        )
      }
      return appendGoalEvents(this.roots.state_root, this.id, [
        {
          id: randomUUID(),
          expectedRevision: 0,
          actor: { id: operatorId, role: 'operator' },
          at: new Date().toISOString(),
          change: {
            type: 'create',
            request,
            constraints,
            criteria,
            snapshot: this.snapshot(),
            directPilot: { leadId: this.lead.id, guides },
          },
        },
      ])
    })
  }
  private reconcile(record: GoalRecord) {
    const view = replayGoal(record)
    invariant(
      view.route === 'direct' && view.directPilot?.leadId === this.lead.id,
      'Goal is not a direct pilot bound to this lead',
    )
    const snapshot = this.snapshot()
    invariant(
      snapshot.workspaceRoot === view.snapshot.workspaceRoot &&
        snapshot.workspaceId === view.snapshot.workspaceId,
      'Direct workspace identity changed',
    )
    const changes: GoalChange[] = []

    if (sha256(snapshot) !== sha256(view.snapshot)) {
      changes.push({
        type: 'snapshot',
        snapshot,
        reason: 'Reconcile actual workspace and inputs',
      })
    }

    const obligations = resolveGoalObligations(
      this.boundary.obligations(),
      this.boundary.triggers(),
    )
    const fresh = obligations.filter(
      (o) => sha256(view.obligations.get(o.id) ?? null) !== sha256(o),
    )

    if (fresh.length) {
      changes.push({ type: 'obligate', obligations: fresh })
    }
    return changes.length ? this.append(record, changes) : record
  }
  resume() {
    return this.exclusive(() => {
      const authority = this.authorize('read')
      const record = this.reconcile(this.read())
      const view = replayGoal(record)
      return {
        revision: view.revision,
        objectiveRevision: view.objectiveRevision,
        request: view.request,
        constraints: view.constraints,
        criteria: view.criteria,
        tasks: [...view.tasks.values()],
        obligations: [...view.obligations.values()],
        assessment: assessGoal(record, this.snapshot()),
        discretion: directDiscretion(authority),
      }
    })
  }
  private current(expectedRevision: number) {
    const record = this.reconcile(this.read())
    const view = replayGoal(record)
    invariant(
      view.revision === expectedRevision,
      'Stale direct view; resume and reconcile',
    )
    return { record, view }
  }
  task(
    expectedRevision: number,
    task: Omit<GoalTask, 'owner' | 'objectiveRevision'>,
  ) {
    return this.exclusive(() => {
      const authority = this.authorize('plan')
      const { record, view } = this.current(expectedRevision)
      invariant(
        authority.complexity === 'substantive',
        'Trivial work needs no task list',
      )
      return this.append(record, [
        {
          type: 'task',
          task: {
            ...task,
            owner: this.lead.id,
            objectiveRevision: view.objectiveRevision,
          },
        },
      ])
    })
  }
  private guide(relative: string): string {
    invariant(
      /^docs\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md$/u.test(relative) &&
        !/(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/iu.test(relative),
      'Outside direct guide scope',
    )
    const file = path.join(this.roots.workspace_root, relative)
    const stat = lstatSync(file)
    invariant(
      stat.isFile() &&
        stat.nlink === 1 &&
        realpathSync(file) === file &&
        runGit(
          this.roots.workspace_root,
          ['ls-files', '--error-unmatch', '--', relative],
          { allowFailure: true },
        ).status === 0,
      'Direct guide must be a tracked ordinary file',
    )
    return file
  }
  /** Bounded existing-file edit, not arbitrary shell or filesystem access. */
  edit(
    expectedRevision: number,
    relative: string,
    before: string,
    after: string,
  ) {
    return this.exclusive(() => {
      const authority = this.authorize('write', relative)
      const { record, view } = this.current(expectedRevision)
      invariant(
        ![...view.obligations.values()].some((o) => o.kind !== 'check'),
        'Independent review or prescribed approval/step not admitted',
      )
      invariant(
        authority.complexity === 'trivial' ||
          [...view.tasks.values()].some(
            (task) =>
              task.owner === this.lead.id &&
              task.state === 'active' &&
              task.objectiveRevision === view.objectiveRevision,
          ),
        'Substantive work requires current active task',
      )
      const intent = view.directPilot?.guides.find(
        (guide) => guide.path === relative,
      )
      invariant(
        intent &&
          sha256(before) === intent.beforeDigest &&
          sha256(after) === intent.afterDigest,
        'Edit differs from the authorized guide intent',
      )

      if (authority.complexity === 'substantive') {
        invariant(
          [...view.tasks.values()].some(
            (task) =>
              task.state === 'active' &&
              task.owner === this.lead.id &&
              task.objectiveRevision === view.objectiveRevision &&
              task.criterionIds.includes(intent.criterionId),
          ),
          'Active task does not cover this criterion',
        )
      }

      const file = this.guide(relative)
      invariant(
        before !== after && readFileSync(file, 'utf8') === before,
        'Guide changed; reconcile rather than overwrite',
      )
      this.authorize('write', relative)
      invariant(
        this.boundary.exclusive(),
        'Direct workspace custody changed before write',
      )
      const temp = `${file}.${randomUUID()}.tmp`
      this.holdReservation = true

      try {
        writeFileSync(temp, after, {
          flag: 'wx',
          mode: lstatSync(file).mode & 0o777,
        })
        this.authorize('write', relative)
        invariant(
          this.boundary.exclusive() &&
            readFileSync(this.guide(relative), 'utf8') === before,
          'Workspace changed before replacement',
        )
        renameSync(temp, file)
        const updated = this.reconcile(record)
        this.holdReservation = false
        return updated
      } finally {
        rmSync(temp, { force: true })
      }
    })
  }
  private receipt(value: unknown) {
    const directory = path.join(this.roots.state_root, 'goals', 'receipts')
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, `${randomUUID()}.json`)
    writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    return file
  }
  verifyGuide(
    expectedRevision: number,
    criterionId: string,
    relative: string,
    expected: string,
  ) {
    return this.exclusive(() => {
      this.authorize('read', relative)
      this.authorize('verify')
      const { record, view } = this.current(expectedRevision)
      const intent = view.directPilot?.guides.find(
        (guide) => guide.criterionId === criterionId && guide.path === relative,
      )
      invariant(
        intent && sha256(expected) === intent.afterDigest,
        'Verification must match authorized criterion and bytes',
      )
      const actual = readFileSync(this.guide(relative))
      const current = this.snapshot()
      invariant(
        sha256(current) === sha256(view.snapshot),
        'Workspace moved during verification',
      )
      const result = sha256(actual) === intent.afterDigest ? 'pass' : 'fail'
      const requirement = `guide:${relative}`
      const receipt = goalReceipt(
        this.receipt({
          relative,
          expected: sha256(expected),
          actual: sha256(actual),
          result,
          snapshot: current,
        }),
      )
      return this.append(record, [
        {
          type: 'evidence',
          evidence: {
            id: randomUUID(),
            criterionId,
            assignmentId: this.id,
            attemptId: randomUUID(),
            producer: this.lead,
            criterionDigest: criterionDigest(view, criterionId),
            snapshot: current,
            receipt,
            kind: 'observation',
            result,
            requirement,
            coverageComplete: true,
            explanation: 'Compared current guide bytes to intended text',
          },
        },
      ])
    })
  }
  check(expectedRevision: number, obligationId: string) {
    return this.exclusive(() => {
      const { record, view } = this.current(expectedRevision)
      const obligation = view.obligations.get(obligationId)
      invariant(obligation?.kind === 'check', 'Unknown check obligation')
      this.authorize('check', obligation.requirement)
      invariant(this.boundary.runCheck, 'No qualified foreground check runner')
      const before = this.snapshot()
      invariant(
        ![...view.obligations.values()].some((o) => o.kind !== 'check'),
        'Independent review or prescribed approval/step not admitted',
      )
      this.holdReservation = true
      const execution = this.boundary.runCheck(obligation.requirement)
      const resultPath = this.receipt(execution.result)
      const after =
        execution.custody === 'reconciled' && this.boundary.exclusive()
          ? this.snapshot()
          : null

      if (after) {
        this.holdReservation = false
      }

      const evidence = goalCheckEvidence(
        {
          id: randomUUID(),
          criterionId: obligation.criterionId,
          assignmentId: this.id,
          attemptId: randomUUID(),
          producer: { id: 'direct-check-runner', role: 'harness' },
          criterionDigest: criterionDigest(view, obligation.criterionId),
        },
        obligation,
        this.installation,
        before,
        after,
        resultPath,
        execution.inspectedErrors,
      )

      // A refreshed, matching pass can retire only prior gaps, never a confirmed
      // failure or contradictory result that needs independent corroboration.
      if (evidence.result === 'pass') {
        const gaps = [...view.evidence.values()]
          .filter(
            ({ fact }) =>
              fact.obligationId === obligation.id &&
              ['gap', 'skip', 'silence'].includes(fact.result) &&
              sha256(fact.snapshot) === sha256(before) &&
              fact.criterionDigest === evidence.criterionDigest &&
              fact.receipt.digest !== evidence.receipt.digest,
          )
          .map(({ fact }) => fact.id)

        if (gaps.length) {
          evidence.corrects = gaps
        }
      }
      return this.append(record, [{ type: 'evidence', evidence }])
    })
  }
  accept(expectedRevision: number, reason: string) {
    return this.exclusive(() => {
      this.authorize('accept')
      const { record } = this.current(expectedRevision)
      const snapshot = this.snapshot()
      invariant(
        assessGoal(record, snapshot).accepted,
        'Current proof or tasks remain open',
      )
      return this.append(record, [{ type: 'accept', snapshot, reason }])
    })
  }
}
