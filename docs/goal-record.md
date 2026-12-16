# Versioned goals: Phase C foundation

This is the dormant v11 goal/acceptance kernel. No existing v10 run, stage,
retry policy, approval, or release path is migrated. No goal CLI, autonomous
execution, dispatch, host qualification, or new independent-review trigger is
admitted by this increment. Phase D supplies a restricted trusted direct adapter (see [direct-goal pilot](direct-goal-pilot.md)); live host admission and Phase F remain separate. A goal
record is not a grant of permission to write, run commands, or publish.

## Contract

- `src/lib/goals/types.ts`: explicit `pancreator-goal` format version 1 (format 2 for the bounded direct pilot).
  A stable ID locates `goals/<id>.json` beneath the canonical installation
  state root. The original request is immutable. Each event has an actor,
  timestamp, stable action ID, and expected journal revision. Objective
  revisions change separately from the journal; the reducer retains affected
  criterion IDs. A lead can add reasoned inferred criteria; changing existing
  criteria or constraints is conservatively operator-owned. Triggered
  obligations and unresolved findings cannot be removed by revising a goal.
- `store.ts`: atomic compare-and-append, including batches. Exact event replay
  is idempotent; conflicting replay and stale writes fail. A future format is
  refused without rewriting it. Exclusive directory reservation is deliberately
  fail-closed; if a writer crashes, reconcile the writer and the journal before
  removing the reservation. Automatic owner recovery is not part of Phase C.
- `checks.ts`: independent obligation selection from authoritative rules and
  observed facts, with prescribed steps as additional obligations. Triggered
  obligations are monotonic; route changes cannot weaken them. Ordering is
  enforced by predecessor proof. Actual independent-review categories remain
  operator decisions, not invented defaults in this kernel.
- `inputs.ts`: capture the selected Git root, revision, tracked/index/dirty
  fingerprint, current check definitions and explicit additional input files
  (including parent/contract snapshots and ignored inputs relevant to the
  check). Refuse a foreign root or unavailable Git snapshot. References carry
  digests, not duplicate report bodies. Fresh assessment rechecks receipt bytes
  and the supplied current snapshot. It distinguishes missing receipt,
  uncacheable inputs and movement. Missing historical receipt bytes also block
  acceptance rather than silently dropping the audit trail.
- `model.ts`: criterion-level proof, individual findings, recovery, objective
  revisions, and explicit acceptance checkpoint. A step or approval alone
  cannot establish product proof. Reported success is not verified acceptance.
  The caller must record the lead/operator's acceptance event; later facts
  invalidate its status as the current checkpoint. Publication authorization is
  distinct and not modeled as an effect of acceptance.
- `report.ts`: decode the flat and nested acceptance layouts into the same
  semantics. Gaps remain gaps; conflicting layouts fail. A caller retains the
  original raw report and submits each diagnosed finding separately; multiple
  findings may cite the same report. No role-count compression is performed.

## Integration boundary

Only trusted harness adapters may use these APIs. The actor, assignment,
producer, authors, exact input set, observations, obligation rules and receipt
paths are supplied by that boundary. The kernel checks their internal
consistency, not host authentication, execution custody or permission to act.
Do not expose arbitrary journal events or receipt paths as agent-controlled
commands. Before admitting a live route, enforce the Phase B authority rules
and the Phase D/F checks for authenticated identities, actual input coverage,
mandatory review independence and workspace ownership. Receipts must be
immutable and live under the owning harness/authorized evidence store. A
filesystem digest establishes bytes, not comprehension or truthful authorship.

`goalCheckEvidence` consumes a full result of the existing repository-check
runner, verifies the check configuration digest, workspace, profile and exact
probe/command coverage, inspects exit status and TAP failure records (even
when the command returns green), and takes additional structured diagnostics
from the responsible evaluator. It does not execute a check or decide that a
failed command is a product defect. A gap requires refreshed proof. A confirmed
finding requires an actual causal diagnosis. Independent corrections cite prior
evidence; they cannot satisfy missing mandatory proof with a mere rejection.
Every repair, including the first, must name a cause, action, and fresh proof
explicitly linked to the finding. Recurrence of the same diagnosed cause after
repair requires a concrete process/input change, not a count-based pause.
Plan defects require a later authorized amendment of the affected criterion.

The conservative first version invalidates proof when any captured workspace
or external input changes. Objective amendments invalidate affected criteria
without discarding unaffected proof. Granular dependency-scoped receipt reuse,
including approval/step evidence carried across legitimate workspace changes,
needs further adapter work before live prescribed workflows (F). No baseline
waiver or automatic reuse of a v10 cache entry is introduced. Non-Git and
unavailable snapshots stay open. No new v11 goal runs can be started by the
legacy CLI. This is a record and decision kernel, not a complete direct pilot.

## Verification

From the repository root after a normal build:

```sh
node --test dist/tests/unit/goal-record.test.js dist/tests/integration/goal-checks.test.js
```

The checks fixture uses a disposable local Git repository and the actual
repository-check runner. The journal tests use synthetic report facts and real
on-disk records/receipts; they do not represent live host/worker proof.
