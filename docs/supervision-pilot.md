# v11 supervised attempt pilot (Phase E)

Status: deterministic controller and fixture only. No live host adapter is qualified or enabled by this change. Existing v10 workflow and goal formats remain in use; this is not a workflow migration, worker pool, or permission grant.

## Boundary

`SupervisionController` is a trusted controller-side API. The caller supplies an authenticated parent, the same canonical state and workspace roots as the direct pilot, and a `SupervisionBoundary` specific to one adapter/version. Qualification must establish independent observation, bounded calls, exclusive writer custody (including against legacy and other host paths), and root recovery. It must supply finite measured limits; there is no v11 default ceiling. The controller does not authenticate the host, sandbox arbitrary executables, enforce OS-level write isolation, or turn a worker's assertion of qualification into a grant. An adapter that blocks the event loop cannot be qualified by a JavaScript timer.

The workspace record is `supervision/<sha256(canonical workspace)>.json` under the goal state root. The shared direct-pilot transaction lock protects the admission/check boundary. The reservation covers the whole workspace, even when the declared assignment is narrower. A surviving transaction lock or uncertain ownership requires trusted reconciliation, not automatic deletion. All callers that can mutate that workspace must honor the same custody boundary; legacy paths are not thereby made exclusive. No nested or concurrent assignments are admitted by this API.

## Lifecycle

1. `reserve(binding)` binds the goal revision, objective revision, input snapshot, parent, worker, adapter, exact brief digest and declared scope. Replayed attempt IDs must have identical bindings. Authorization and current inputs are checked before admission and again at dispatch. An intended dispatch is persisted before invoking the launch RPC.
2. `dispatch(attemptId)` records the launch identity when available. A lost registration response or timeout is an uncertain attempt, not permission to launch another worker. The trusted adapter is responsible for enforcing authority at the actual effect, including delayed launches.
3. `observe(attemptId)` challenges a separate host/executor status source. It rejects wrong attempt identities, old challenges, mismatched handles and unavailable receipt bytes. Execution, command identity, descendants, output drain, writer exclusion, audit finalization and reported product outcome remain separate. A product report alone supplies none of the missing custody facts.
4. `wait(attemptId, intervalMs, maxWaitMs)` uses finite independent timers and charges probe time against its schedule. A missed bound is retained; an unresolved observation returns control with an owner and blocker. It never waits on the normal watcher. Reopening a controller with the same trusted boundary loads the existing reservation. A real persistent broker/recovery supervisor is still needed to survive root-process loss.
5. `acknowledge` and `followUp` are separate parent actions, idempotent for the same observation. The latest terminal observation with drained output, excluded writers and final audit can be reconciled only after follow-up. The trusted boundary must establish actual prior effects and exclude all future writes; the controller stores the current snapshot and receipt. Releasing custody neither accepts goal criteria nor grants another assignment. The lead must reconcile the goal's snapshot/evidence through the goal kernel before further work.

A reserved-but-never-dispatched attempt, or an uncertain launch for which no real handle can be recovered, remains reserved. This prototype has no administrative cancellation/reconciliation route for those cases. Do not edit the record to bypass that restriction.

## Retained watch behavior

Evidence watches publish terminal transport results only after gate routing returns; attached callers receive the gate exit status, not an inferred success from `completed`. Old ledgers without an exact status are interpreted conservatively. One attach call pins each full session identity; a successor or session closure without a terminal wake yields `handoff` (exit 4), not a product verdict. The printed reattach command starts a new attach and therefore requires the parent to reconcile the successor identity first. A watch ledger lock protects ledger ownership only. Failed process table reads now return unknown, not dead; a malformed lock or interrupted recovery guard is held for explicit reconciliation.

## Qualification before activation

The fixture executes a known nondelegating local child and recreates a controller against an independently retained fixture broker. It tests failure mechanics, not host authentication, real host session persistence, arbitrary process-tree isolation, or actual root-process restart. A live adapter must separately demonstrate independent wake, real launch identity recovery, surviving descendants and delayed effects, bounded status calls, exact hook payloads/status, root recovery, and enforceable authority. Preserve existing required checks and independent review. Phase F and G remain separate; no activation based solely on this fixture is permitted.
