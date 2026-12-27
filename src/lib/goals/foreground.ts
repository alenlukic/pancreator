import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { invariant } from '../errors.js'
import { ensureDir, fileExists, resolveInside, sha256 } from '../io.js'
import {
  panCommand,
  readInstallationIdentity,
} from '../project-config/resolve.js'
import { loadRepositoryChecks } from '../repository-checks/config.js'
import { runRepositoryCheck } from '../repository-checks/runner.js'
import { listRunIds, loadState, runIsLive } from '../state.js'
import { resolveExistingWorktree } from '../worktrees.js'
import { recordedWorkspace, resolveRoots } from '../workspace/roots.js'
import { activeAttempt, readSupervision } from '../supervision/store.js'
import { selectChanges } from './change-scope.js'
import { changeReviewObligations } from './routed.js'
import { openGoalAdvisory } from './advisories.js'
import { goalCheckEvidence } from './checks.js'
import { assessGoal, captureGoalSnapshot, goalReceipt } from './inputs.js'
import { criterionDigest, replayGoal } from './model.js'
import { appendGoalEvents, goalPath, readGoal } from './store.js'
import {
  assertNoForegroundGoal,
  withGoalAdmission,
  withWorkspaceLock,
} from './foreground-custody.js'
import type {
  ForegroundGoalSpec,
  GoalActor,
  GoalChange,
  GoalCriterion,
  GoalObligation,
  GoalRecord,
  GoalSnapshot,
} from './types.js'
import {
  openGoalBaseline,
  openGoalChanges,
  goalChecks,
  SESSION_REPORT,
} from './open.js'

export interface ForegroundRequest extends ForegroundGoalSpec {
  request: string
  constraints: string[]
  criteria: GoalCriterion[]
  /** Start from the workspace as it is and let the work decide the paths. */
  open?: boolean
}
const operator: GoalActor = { id: 'operator', role: 'operator' }
const harness: GoalActor = { id: 'foreground-check-runner', role: 'harness' }

/** An operator-session lifecycle, not a tool permission grant. The foreground
 * host retains responsibility for executing authorized edits; the CLI owns
 * scope, current proof, and completion. No caller-supplied evidence receipts. */
export class ForegroundGoal {
  private readonly roots
  /** The goal's recorded workspace no longer exists, so it can only end. */
  private readonly workspaceGone: boolean
  private readonly lead: GoalActor
  constructor(
    private readonly installation: string,
    private readonly id: string,
    worktree?: string,
  ) {
    const identity = readInstallationIdentity(installation)
    invariant(
      identity?.installation_mode && identity.workspace_root,
      'Unresolved installation identity',
    )
    // The journal sits under the installation, whatever became of the workspace.
    const installed = resolveRoots({
      installation_root: installation,
      workspace_root: installation,
    })
    const recorded = fileExists(goalPath(installed.state_root, id))
      ? replayGoal(readGoal(installed.state_root, id)).snapshot
      : null

    this.workspaceGone =
      recorded !== null &&
      recordedWorkspace(recorded.workspaceRoot, `goal '${id}'`) === null

    this.roots =
      recorded && this.workspaceGone
        ? {
            ...installed,
            workspace_root: recorded.workspaceRoot,
            workspace_id: recorded.workspaceId,
          }
        : resolveRoots({
            installation_root: installation,
            workspace_root: worktree
              ? resolveExistingWorktree(installation, worktree).path
              : identity.workspace_root,
          })
    this.lead = { id: `foreground:${id}`, role: 'lead' }
  }
  private assertWorkspace() {
    invariant(
      !this.workspaceGone,
      `The workspace of goal '${this.id}' no longer exists: ` +
        `${this.roots.workspace_root}. Restore it to continue the goal, or ` +
        `end an open goal with ${panCommand(this.installation)} goal cancel ` +
        `${this.id} --note <reason>.`,
      { code: 'WORKSPACE_NOT_FOUND' },
    )
  }
  private snapshot(paths: string[]) {
    this.assertWorkspace()

    // Git can omit ignored files even when a criterion explicitly names one.
    const files: Record<string, string> = {}

    for (const relative of paths) {
      const file = resolveInside(this.roots.workspace_root, relative)
      const stat = lstatSync(file, { throwIfNoEntry: false })

      if (!stat) {
        continue
      }

      invariant(
        realpathSync(file) === file && stat.isFile(),
        'Foreground scope requires regular workspace files',
      )
      files[`scope:${relative}`] = file
    }

    return captureGoalSnapshot(
      this.installation,
      this.roots.workspace_root,
      this.roots.workspace_id,
      files,
    )
  }
  private record() {
    const record = readGoal(this.roots.state_root, this.id)
    const view = replayGoal(record)
    invariant(
      view.foreground &&
        view.snapshot.workspaceRoot === this.roots.workspace_root &&
        view.snapshot.workspaceId === this.roots.workspace_id,
      'Goal is not a foreground goal in this workspace',
    )
    return record
  }
  private append(record: GoalRecord, changes: GoalChange[], actor = this.lead) {
    return appendGoalEvents(
      this.roots.state_root,
      this.id,
      changes.map((change, i) => ({
        id: randomUUID(),
        expectedRevision: record.events.length + i,
        at: new Date().toISOString(),
        actor,
        change,
      })),
    )
  }
  private assertCustody() {
    assertNoForegroundGoal(
      this.roots.state_root,
      this.roots.workspace_root,
      this.id,
    )
    invariant(
      !activeAttempt(
        readSupervision(this.roots.state_root, this.roots.workspace_root),
      ),
      'Workspace reserved by supervised attempt',
    )

    for (const runId of listRunIds(this.installation)) {
      const run = loadState(this.installation, runId)
      // A run whose workspace is gone holds nothing. One recreated at the same
      // path resolves again, so its run still refuses the goal.
      invariant(
        !runIsLive(run) ||
          recordedWorkspace(
            path.resolve(this.installation, run.workspace_root),
            `run '${runId}'`,
          ) !== this.roots.workspace_root,
        `Workspace occupied by legacy run ${runId}; finish it, or end it with ${panCommand(this.installation)} abort ${runId}`,
        { code: 'GOAL_WORKSPACE_OCCUPIED' },
      )
    }
  }
  private withAdmission<T>(work: (hold: () => void) => T): T {
    this.assertWorkspace()

    return withGoalAdmission(
      this.installation,
      this.roots.workspace_root,
      (_root, hold) => {
        this.assertCustody()
        return work(hold)
      },
    )
  }
  start(spec: ForegroundRequest) {
    invariant(
      !fileExists(goalPath(this.roots.state_root, this.id)),
      `Goal ${this.id} already exists; choose another id`,
      { code: 'GOAL_EXISTS' },
    )

    return this.withAdmission(() => {
      invariant(
        Array.isArray(spec.paths) &&
          spec.paths.every(
            (p) =>
              typeof p === 'string' &&
              p.length > 0 &&
              p === path.posix.normalize(p) &&
              !path.isAbsolute(p) &&
              p !== '.' &&
              !p.startsWith('../') &&
              p !== '..' &&
              !p.includes('\\') &&
              !p
                .split('/')
                .some((part) =>
                  [
                    '.git',
                    '.pancreator',
                    'runtime',
                    'node_modules',
                    'dist',
                  ].includes(part),
                ),
          ),
        'Invalid foreground paths',
      )
      const snapshot = this.snapshot(spec.paths)
      invariant(
        spec.open ||
          selectChanges(this.roots.workspace_root, {
            kind: 'dirty',
            base: snapshot.revision,
          }).changes.length === 0,
        'Start in a clean workspace; retain unrelated edits in their existing worktree',
      )
      invariant(
        Array.isArray(spec.criteria) && Array.isArray(spec.proof),
        'Criteria and proof are required',
      )
      const config = loadRepositoryChecks(
        this.installation,
        this.roots.workspace_root,
      )
      const obligations: GoalObligation[] = []

      for (const proof of spec.proof) {
        invariant(
          Array.isArray(proof.profiles) &&
            proof.profiles.every(
              (p) =>
                typeof p === 'string' &&
                Object.hasOwn(config.profiles, p) &&
                config.profiles[p].commands.length > 0,
            ),
          'Unknown or empty repository-check profile',
        )

        for (const profile of proof.profiles) {
          obligations.push({
            id: `check:${proof.criterionId}:${profile}`,
            criterionId: proof.criterionId,
            kind: 'check',
            requirement: profile,
            source: 'Foreground goal proof',
            after: [],
          })
        }
      }
      // Carry the standard repository checks into every direct source task where
      // configured. Target-specific requirements are additionally listed in the
      // operator-approved proof specification; this never waives existing rules.
      const first = spec.criteria[0]
      invariant(first, 'At least one criterion is required')

      for (const profile of ['configuration', 'static', 'fast']) {
        if (
          Object.hasOwn(config.profiles, profile) &&
          config.profiles[profile].commands.length &&
          !obligations.some(
            (o) => o.criterionId === first.id && o.requirement === profile,
          )
        ) {
          obligations.push({
            id: `check:${first.id}:${profile}`,
            criterionId: first.id,
            kind: 'check',
            requirement: profile,
            source: 'Repository verification',
            after: [],
          })
        }
      }
      invariant(
        spec.open || obligations.length > 0,
        'Configure repository checks before admitting a foreground goal',
      )
      const at = new Date().toISOString()
      const record = appendGoalEvents(this.roots.state_root, this.id, [
        {
          id: randomUUID(),
          expectedRevision: 0,
          at,
          actor: operator,
          change: {
            type: 'create',
            request: spec.request,
            constraints: spec.constraints,
            criteria: spec.criteria,
            snapshot,
            foreground: {
              paths: spec.paths,
              proof: spec.proof,
              ...(spec.open
                ? { baseline: openGoalBaseline(this.roots.workspace_root) }
                : {}),
            },
          },
        },
        ...(obligations.length > 0
          ? [
              {
                id: randomUUID(),
                expectedRevision: 1,
                at,
                actor: harness,
                change: { type: 'obligate' as const, obligations },
              },
            ]
          : []),
      ])
      return this.describe(record)
    })
  }
  private describe(record: GoalRecord) {
    const view = replayGoal(record)
    const foreground = view.foreground
    invariant(foreground, 'Goal is not a foreground goal in this workspace')

    // Keep the revision available for recovery even when inputs disappear.
    let assessment

    try {
      assessment = assessGoal(record, this.snapshot(foreground.paths))
    } catch (error) {
      assessment = {
        accepted: false,
        recordedAcceptance: null,
        staleSnapshot: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }

    if (foreground.baseline) {
      return {
        id: record.id,
        state: view.foregroundState,
        revision: view.revision,
        workspace: view.snapshot.workspaceRoot,
        request: view.request,
        criteria: view.criteria.map((item) => item.description),
        checks: [
          ...new Set([...view.obligations.values()].map((o) => o.requirement)),
        ],
        check_results: goalChecks(view),
        ...(this.workspaceGone
          ? {}
          : openGoalChanges(this.roots.workspace_root, foreground.baseline)),
        assessment,
      }
    }

    return {
      id: record.id,
      state: view.foregroundState,
      revision: view.revision,
      request: view.request,
      constraints: view.constraints,
      workspace: view.snapshot.workspaceRoot,
      scope: foreground.paths,
      criteria: view.criteria,
      proof: foreground.proof,
      obligations: [...view.obligations.values()],
      check_results: goalChecks(view),
      assessment,
    }
  }
  status() {
    return this.describe(this.record())
  }
  private reconcile(record: GoalRecord) {
    const view = replayGoal(record)
    invariant(
      view.foregroundState === 'active',
      'Foreground goal is not active',
    )

    const foreground = view.foreground
    invariant(foreground, 'Goal is not a foreground goal in this workspace')
    const snapshot = this.snapshot(foreground.paths)

    if (foreground.baseline) {
      return this.adopt(record, snapshot)
    }

    const original = record.events[0].change
    invariant(original.type === 'create', 'Missing goal creation')
    invariant(
      snapshot.inputs.repositoryChecks ===
        original.snapshot.inputs.repositoryChecks,
      'Repository check definitions changed; retain existing proof and use a separately authorized route',
    )
    const changes = selectChanges(this.roots.workspace_root, {
      kind: 'dirty',
      base: original.snapshot.revision,
    })
    invariant(
      changes.fingerprint === snapshot.fingerprint,
      'Workspace moved during scope inspection',
    )
    invariant(
      changes.changes.every((c) => foreground.paths.includes(c.path)),
      'Changed path outside foreground goal scope',
    )
    invariant(
      changeReviewObligations(changes, [], view.criteria).length === 0,
      'Existing test/check changes require independent review; use the existing review-capable workflow',
    )

    return this.adopt(record, snapshot)
  }
  private adopt(record: GoalRecord, snapshot: GoalSnapshot) {
    if (sha256(snapshot) !== sha256(replayGoal(record).snapshot)) {
      return this.append(record, [
        {
          type: 'snapshot',
          snapshot,
          reason: 'Reconcile actual workspace on foreground continuation',
        },
      ])
    }

    return record
  }
  /** The journal revision a command without an explicit one acts on. */
  revision() {
    return this.record().events.length
  }
  /** Verify, then accept when the proof is complete. */
  finish(expected: number, reason: string) {
    const verified = this.verify(expected, reason)

    return verified.assessment.accepted
      ? this.accept(verified.revision, reason)
      : verified
  }
  verify(expected: number, report?: string) {
    return this.withAdmission((hold) => {
      let record = this.record()
      invariant(
        record.events.length === expected,
        'Stale goal revision; inspect status',
      )
      record = this.reconcile(record)
      const view = replayGoal(record)
      const foreground = view.foreground
      invariant(foreground, 'Goal is not a foreground goal in this workspace')
      const paths = foreground.paths
      const directory = path.join(
        this.roots.state_root,
        'goals',
        'receipts',
        this.id,
      )
      ensureDir(directory)

      const changes: GoalChange[] = []
      const warnings = new Set<string>()
      const priorGaps = (criterionId: string, obligationId?: string) =>
        [...view.evidence.values()]
          .map((e) => e.fact)
          .filter(
            (e) =>
              e.criterionId === criterionId &&
              e.obligationId === obligationId &&
              sha256(e.snapshot) === sha256(view.snapshot) &&
              ['gap', 'skip', 'silence'].includes(e.result),
          )
          .map((e) => e.id)

      for (const obligation of view.obligations.values()) {
        invariant(
          obligation.kind === 'check',
          'Unsupported foreground obligation',
        )

        const before = this.snapshot(paths)
        invariant(
          sha256(before) === sha256(view.snapshot),
          'Workspace moved before check',
        )
        const attemptId = randomUUID()
        let result: ReturnType<typeof runRepositoryCheck>

        try {
          result = runRepositoryCheck(
            this.installation,
            obligation.requirement,
            { workspace: this.roots.workspace_root, require_settled: true },
          )
        } catch (error) {
          hold()
          throw error
        }
        // A check that was stopped cleanly has no writer left to wait for, so
        // it must not strand the reservation of an open goal.
        const unsettled = result.results.some(
          (r) =>
            r.process_group_unsettled ||
            (!foreground.baseline && (r.timed_out || r.signal)),
        )

        if (unsettled) {
          hold()
        }

        const receiptPath = path.join(directory, `${attemptId}.json`)
        writeFileSync(receiptPath, JSON.stringify({ ...result, attemptId }), {
          flag: 'wx',
        })
        let after: ReturnType<typeof this.snapshot> | null = null

        try {
          after = this.snapshot(paths)
        } catch {
          /* retain the check receipt as an evidence gap */
        }
        const evidence = goalCheckEvidence(
          {
            id: attemptId,
            criterionId: obligation.criterionId,
            assignmentId: this.id,
            attemptId,
            producer: harness,
            criterionDigest: criterionDigest(view, obligation.criterionId),
          },
          obligation,
          this.installation,
          before,
          after,
          receiptPath,
          [],
        )

        const advisory = openGoalAdvisory(view, evidence, result)
        if (advisory) {
          evidence.result = 'warning'
          evidence.explanation = advisory
          warnings.add(obligation.id)
        }
        if (evidence.result === 'pass') {
          const gaps = priorGaps(obligation.criterionId, obligation.id)

          if (gaps.length) {
            evidence.corrects = gaps
          }
        }

        record = this.append(record, [{ type: 'evidence', evidence }], harness)

        // Preserve the real result before returning on changed inputs or uncertain process status.
        if (sha256(before) !== sha256(after) || unsettled) {
          return this.describe(record)
        }
      }

      for (const proof of foreground.proof) {
        if (!proof.file) {
          continue
        }

        const file = path.join(this.roots.workspace_root, proof.file.path)
        invariant(
          realpathSync(file) === file && lstatSync(file).isFile(),
          'Foreground file proof requires a regular workspace file',
        )
        const before = this.snapshot(paths)
        invariant(
          sha256(before) === sha256(view.snapshot),
          'Workspace moved before file proof',
        )
        const bytes = readFileSync(file)
        const pass = bytes.toString('utf8').includes(proof.file.contains)
        const attemptId = randomUUID()
        const receiptPath = path.join(directory, `${attemptId}.json`)
        writeFileSync(
          receiptPath,
          JSON.stringify({
            path: proof.file.path,
            digest: sha256(bytes),
            contains: proof.file.contains,
            pass,
            attemptId,
          }),
          { flag: 'wx' },
        )
        invariant(
          sha256(before) === sha256(this.snapshot(paths)),
          'Workspace moved during file proof',
        )
        changes.push({
          type: 'evidence',
          evidence: {
            id: attemptId,
            criterionId: proof.criterionId,
            assignmentId: this.id,
            attemptId,
            producer: harness,
            snapshot: before,
            criterionDigest: criterionDigest(view, proof.criterionId),
            receipt: goalReceipt(receiptPath),
            kind: 'observation',
            result: pass ? 'pass' : 'fail',
            requirement: `file:${proof.file.path}`,
            coverageComplete: true,
            explanation: pass
              ? 'Required file text observed'
              : 'Required file text absent',
          },
        })
      }

      if (foreground.baseline && report) {
        // A criterion no check covers rests on what the session reports. The
        // evidence names that basis, so nobody reads it as a passed check.
        const covered = new Set(
          [...view.obligations.values()]
            .filter((o) => !warnings.has(o.id))
            .map((o) => o.criterionId),
        )

        for (const criterion of view.criteria) {
          if (covered.has(criterion.id)) {
            continue
          }

          const attemptId = randomUUID()
          const receiptPath = path.join(directory, `${attemptId}.json`)

          writeFileSync(receiptPath, JSON.stringify({ report, attemptId }), {
            flag: 'wx',
          })
          changes.push({
            type: 'evidence',
            evidence: {
              id: attemptId,
              criterionId: criterion.id,
              assignmentId: this.id,
              attemptId,
              producer: this.lead,
              snapshot: view.snapshot,
              criterionDigest: criterionDigest(view, criterion.id),
              receipt: goalReceipt(receiptPath),
              kind: 'observation',
              result: 'pass',
              requirement: SESSION_REPORT,
              coverageComplete: true,
              explanation: report,
            },
          })
        }
      }

      if (changes.length) {
        record = this.append(
          record,
          changes,
          foreground.baseline ? this.lead : harness,
        )
      }

      return this.describe(record)
    })
  }
  accept(expected: number, reason: string) {
    return this.withAdmission(() => {
      const record = this.record()
      invariant(
        record.events.length === expected,
        'Stale goal revision; inspect status',
      )
      const current = this.reconcile(record)
      invariant(
        current.events.length === expected,
        'Workspace changed; verify current inputs before accepting',
      )
      const acceptedView = replayGoal(current)
      const acceptedForeground = acceptedView.foreground
      invariant(
        acceptedForeground,
        'Goal is not a foreground goal in this workspace',
      )
      const snapshot = this.snapshot(acceptedForeground.paths)
      invariant(
        assessGoal(current, snapshot).accepted,
        'Goal proof is incomplete',
      )
      return this.describe(
        this.append(current, [{ type: 'accept', snapshot, reason }]),
      )
    })
  }
  transition(
    expected: number,
    state: 'active' | 'paused' | 'canceled',
    reason: string,
  ) {
    const apply = () => {
      const record = this.record()
      invariant(
        record.events.length === expected,
        'Stale goal revision; inspect status',
      )
      return this.describe(
        this.append(
          record,
          [{ type: 'foreground_state', state, reason }],
          operator,
        ),
      )
    }

    // Canceling only releases the reservation, so it needs no workspace.
    return this.workspaceGone && state === 'canceled'
      ? withWorkspaceLock(
          this.roots.state_root,
          this.roots.workspace_root,
          apply,
        )
      : this.withAdmission(apply)
  }
}
