# v11 delegation pilot

The Phase G API composes `DelegationController` with the Phase E supervision
controller. It is harness-side code, not a CLI command or a native host
adapter. No installation admits it by default.

## Admission and effects

A trusted boundary supplies a current `DelegationPolicy` and a separately
qualified adapter. The policy identifies the approved goal, lead identity,
lead model, workspace, model pool, role catalog, finite depth/concurrency
limits, and per-actor authority ceilings. All ceilings and ancestor grants
must permit an assignment. Review grants exclude writers and known authors.
Temporary roles use exact inline instruction packets, not projected host
files, and require separate adapter qualification. Prefer an existing role
whose capability scope covers the request.

The controller reserves an attempt before dispatch. The adapter must start a
worker in a state that cannot perform effects until dispatch identity has been
verified and persisted. The dispatch receipt is JSON containing the exact
`binding`, `handle`, `launchIdentity`, actual `model`, `instructionDigest`, and
`grantDigest`. Its bytes and content must match the registered launch. The
adapter must independently confirm actual identity and enforce the gate; a
worker's statement about its own model is not sufficient.

Before every effect the adapter calls `authorizeDelegatedEffect` and enforces
its result at the host boundary, including path confinement, symlink safety,
check execution, and authorization changes. The API is not an OS sandbox.
The worker cannot start a nested assignment by calling a raw dispatch API.
The authenticated parent uses the qualified controller. Nested work is
read-only and requires current running observations of every ancestor. A
check that can write is not a read-only nested operation. The adapter must
prevent it. General nested writer transfers are not supported.

## Recovery and rollback

The workspace reservation covers every unresolved attempt. A parent cannot
reconcile until its children reconcile. The adapter can authorize an
ancestor to observe and reconcile a descendant after the immediate parent
has confirmed terminal execution; the ancestor records its own identity.
This does not authorize dispatch or a replacement worker. Uncertain custody
retains the reservation. The lead must independently reconcile contributions
and goal criteria; a transport verdict never accepts the goal.

Before each effect the controller checks the goal snapshot, acceptance,
adapter qualifications, and the authority of every ancestor. The first
observation is due within the approved gap after dispatch. Subsequent
effects require a current running observation.

For rollback, turn off `admissionsEnabled` (or return no policy). Keep the
qualified observation/recovery boundary available until outstanding attempts
reconcile. Before dispatch intent, the authenticated parent or recovering
ancestor can call `cancelUndispatched` with a reason. The adapter must
authorize cancellation with a current JSON receipt binding `actor`, `binding`
and `reason`. Dispatch intent closes this route permanently. Never delete a reservation on age or silence. Phase G records use
supervision format 2; format 1 remains readable. Older format-1-only readers
must refuse a format 2 record. Do not downgrade or rewrite it. Restore only
from an authorized backup after reconciling actual owners and subsequent
external effects. Keep referenced reports, dispatch receipts, observations,
corrections, and usage receipts together. The API does not compact or delete
records.

`recordContributionCorrection` preserves worker report bytes and records an
attributed delta and missing claims separately for the author to correct.
`delegationUsage` sums only final, current cumulative attempt usage receipts
once. Each usage receipt binds `attemptId`, `inputTokens`, and `outputTokens`
in JSON. Missing usage stays unknown. Lead usage, prices, shared budgets and
allocation/enforcement are not implemented by this API.

## Qualification

The integration fixture starts a local scripted process behind an effect gate
and injects a lost or mismatched dispatch, restricted roles, and ancestor
exit. It also restores a copied journal and verifies no duplicate launch.
These tests do not qualify Cursor, VS Code, Copilot, native task persistence,
dynamic host role discovery, real model identity, or external root recovery.
An operator-approved model pool, host capability matrix, resource controls,
measured observation ceiling, and real adapter enforcement are still needed
before activation. Keep legacy workflows on their original reader and route.
