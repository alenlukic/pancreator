# Runtime protocol

## Run invariants

- One run executes one workflow snapshot and one pipeline model-config snapshot.
- A run has exactly one current stage or a terminal status.
- A run exposes exactly one pending action.
- State changes occur under a per-run exclusive file lock.
- `state.json` is atomically replaced; `events.jsonl` is append-only.
- Every invocation has a unique ID and one canonical output path.
- Repeating `pan prepare` while an invocation is pending returns the same invocation.
- Output from any other invocation ID is rejected.
- Invocation preparation and delegation conform to `INVOCATION-001`; their
  validation artifacts make policy delivery observable and fail closed.

## Runtime naming

`DATETIME_ANCHOR` is `2200-01-01T00:00:00.000Z`. A run ID is
`<days-to-anchor>_<MMM-DD>-<minutes-to-end-of-UTC-day>_<keyword-suffix>`, where
days-to-anchor is the floor of the UTC duration from the run creation instant to
the anchor divided by one day. The minute component is the ceiling of the
remaining duration to the next UTC midnight, zero-padded to four digits. For
example, a run created at `2026-07-03T23:00:00Z` is named
`63368_Jul-03-0060_<keyword-suffix>`.

The suffix is a hyphenated high-signal keyword slug of at most 12 characters
derived from the request name (falling back to request content), so a listing
reveals what each run was about at a glance; abrupt mid-word cutoffs are
accepted. Timestamps, stopwords, and UUID/commit hex fragments are stripped
from the seed. When two same-minute runs derive identical keywords the later
one takes an ordinal (`…_fixture-2`), and when no keywords are derivable the
suffix falls back to the legacy 8-hex UUID fragment, which remains valid.
Best-of-N session and standalone session directories use the same convention.

Every non-durable file under `runtime/inbox/<status>/` (for `queue`, `active`,
`canceled`, `complete`, and `archive`), `runtime/pr-descriptions/`,
`runtime/research/`, and `runtime/benchmarks/` uses the same temporal prefix:
`<prefix>_<slug>.<ext>`. Operator-chosen keyword slugs are kept verbatim; only
missing or opaque hex slugs are re-derived from file content.

Inbox-backed workflow requests start in `runtime/inbox/queue/` or may restart from
`runtime/inbox/canceled/`. A started run moves the item to `active`. A succeeded
run moves it to `complete`; an aborted run moves it to `canceled`. A terminal
failed run leaves the item in `active`.

Stage-scoped artifact IDs are
`<reverse-step>_<stage>-<stage-iteration>_<uuid-suffix>`. While a run is open,
the reverse step is the two-digit value `99 - stage sequence in the run`, where
the first stage occurrence is sequence `0`. Each prepared worker invocation and
executed harness stage consumes the next sequence. Sequence `0` is `99` and
sequence `8` is `91`. Retries and workflow loops receive their actual
chronological sequence rather than reusing the stage's position in the workflow
definition.

When a run becomes terminal (`succeeded`, `failed`, or `canceled`), the harness
automatically invokes the artifact finalizer. It renumbers all stage occurrences
against the actual count so the final occurrence is `00`; a seven-stage run is
renumbered from `99` through `93` to `06` through `00`. A workflow run supports
at most 100 stage occurrences. The finalizer is idempotent and harness-owned:
the engine invokes it when a run becomes terminal, and no script exposes it.

New runs use layout v2. Machine state and evidence live under `agent/`.
Operator-readable files live under `operator/`. The request and rendered stage
briefs are operator files. State, events, snapshots, invocations, outputs,
assessments, decisions, validations, and task records are agent files.

The harness scaffolds brief source JSON under `agent/artifacts/json/`. During
submission, it renders the operator HTML and validates both the output and
brief. A successful validation records the source checksum and deletes the
source. A failed render or validation retains the source for diagnosis. Layout
v1 runs retain their original root-level directories and artifact lifecycle.

Supervisor assessment files retain the invocation artifact ID as their sortable
prefix: `<invocation-id>.assessment-request.json` and
`<invocation-id>.assessment.json`.

`./bin/pan archive` performs idempotent runtime maintenance in four passes:

1. **Name standardization** renames non-compliant files under each inbox status
   directory and under `runtime/pr-descriptions/` onto the temporal prefix
   scheme, recovering the timestamp from the legacy name when one is embedded
   and from file modification time otherwise, then rewrites persisted references.
   Legacy Markdown files still sitting directly under `runtime/inbox/` migrate
   into status directories before archiving runs.
2. **Prefix migration** migrates recognized legacy workflow directory names,
   chooses open or terminal artifact numbering from run status, consolidates
   legacy `records/` and flat `artifacts/` contents, removes redundant rendered
   execution-record Markdown, removes an empty legacy `--help` run directory,
   and updates persisted references alongside names.
3. **Suffix migration** replaces legacy 8-hex directory suffixes under
   `runtime/logs/workflows/`, `runtime/logs/best-of-n/`, and
   `runtime/logs/sessions/` (archives included) with keyword suffixes derived
   from run state, again rewriting references. Directories without a derivable
   seed, and best-of-N sessions whose worktrees still exist on disk, keep their
   hash suffix and are reported as skipped.
4. **Archiving** moves everything non-durable older than the retention window
   into the owning directory's `archive/` child: workflow directories from both
   `runtime/logs/workflows/` and the legacy `runtime/workflows/` mirror,
   standalone session directories, best-of-N session directories, expired inbox
   items from selected terminal statuses (`complete` by default; `--complete`
   and/or `--canceled` override the selection), and temporal files in
   `runtime/pr-descriptions/`, `runtime/research/`, and `runtime/benchmarks/`
   (their prefix is the age authority). Archived items are excluded from active
   discovery.

The default retention window is 30 days. `config.json` sets it at
`retention.default_days`; `retention.classes` overrides one artifact class.
Use `--days <positive-integer>` only for one deliberate command override. Use
`--complete` and/or `--canceled` to select which inbox terminal statuses
`./bin/pan archive` moves into `runtime/inbox/archive/`. With no inbox flags,
only `complete` is selected.

`./bin/pan cleanup` adds the deletion tier. It reports its plan by default and
requires `--apply` to mutate state. The class table covers workflow and
standalone runs, best-of-N and cohort sessions, traces, evaluations, horizon,
hypervisor, away mode, event logs, terminal inbox history, PR descriptions,
research, benchmarks, scratch, and managed worktrees. Cache checkpoints,
`runtime/release/allocations.jsonl`, the observation resolution ledger under
`runtime/observations/`, and `runtime/repository-checks.json` are durable
retained classes.

The plan lists every action the apply performs, and the apply performs no
action the plan omitted. Deletion runs first and removes exactly the expired
paths the plan names, from both the active root and the `archive/` child of an
archived class; a class whose name carries a temporal prefix is aged by that
name, so the archive tier and the deletion tier agree on what is old. Cleanup
then reconciles inbox lifecycle directories, relocates legacy loose inbox
files, renames the surviving files of the selected classes onto the temporal
convention, and retires aged clean worktrees that no nonterminal run names. A
live run, live process, queue or active inbox item, dirty worktree, or
unresolved checkout is preserved with a recorded skip reason. An unclaimed item
in `active/` returns to the queue; an unclaimed item in `complete/` or
`canceled/` keeps its directory and is reported, because its run record ages
out long before the request it finished. Worktree removal always keeps the
branch and reports whether that branch is an ancestor of the default branch.

## Invocation and delegation validation

During `prepare`, the harness validates the rendered invocation markdown against
the invocation-time policy snapshot. Layout v2 writes the result under
`agent/validations/`. During `submit`, it validates the delegation audit before
stage history can advance. `INVOCATION-001` defines the canonical delivery
contract and the supervisor-owned-stage exception.

Every prepared worker card ends with a **Supervisor delivery procedure**
section that names the sibling `<invocation-id>.supervisor.md` procedure
document. That document carries `INVOCATION-001` with this invocation's
resolved paths and owns every workflow lifecycle command — `pan submit` above
all — so the worker-visible contract never prints one; the invocation
validator rejects a card that does. The pointer section is part of the
canonical body: removing it breaks delegation equality, and the validator
checks the pointer, the procedure document, and the worker isolation
together.

## External stage executors

A persona mapping may carry an executor prefix from a closed set: `cursor`
(the default, no prefix required), `claude-code`, or `openai`, as in
`"reviewer": "openai:gpt-6-astra[effort=high,session-resume=true]"`.
A stage whose persona resolves to an external executor is not delegated by the
supervisor. Instead, `pending_action: invoke_agent` is fulfilled by running
`pan delegate <run-id>`: the harness delivers the complete canonical card to
that executor, working directory set to the run's workspace root, and awaits
the result. Verbatim delivery becomes a property of code, so no delivery
prompt, contract manifest, or read attestation is generated for external
invocations.

`claude-code` pipes the card to the operator-installed CLI
(`claude -p --output-format json`), which brings its own tools. `openai` calls
the Responses API directly and runs the tool loop in the harness: the card is
the first input item, the harness offers a fixed catalog of file and shell
tools, and each round returns tool results to the model until it stops calling
tools. Because the harness owns that loop, its bounds are explicit — maximum
tool rounds, a session wall clock, and a per-result byte cap, each configurable
per persona and each naming itself in the execution record when it ends a
session. The `openai` author is offered no MCP tool, so a stage that owes a
browser verdict under `BROWSER-001` stays on `cursor`.

The harness authors the delegation audit itself: the delivered prompt body byte
for byte at `agent/invocations/<invocation-id>.delegation.md`, and an execution
record at `agent/invocations/<invocation-id>.delegation-execution.json` carrying
executor identity, the resolved argument vector (excluding the prompt body),
exit status, duration, and the returned `session_id`. An `openai` record also
carries the non-secret request settings, the per-tool call counts, the response
ids, token usage, the offered MCP capability set, and any bounded-failure
reason. Executor stdout and stderr are captured under `agent/evidence/` per the
OUTPUT-001 pattern. No credential value reaches any of these records: the key
travels to the executor through the environment only, never through an
argument vector, and a redaction marker replaces it in every captured stream.
`delegation-validate` passes on these harness-authored records.

Delegation is preflighted fail-closed per `EXECUTOR-001`: run creation verifies
the executor is reachable — for `claude-code`, a binary at or above the tested
minimum version; for `openai`, a runtime with `fetch` and a resolvable
`OPENAI_API_KEY` — and the first delegation of a run verifies credentials. A failed
preflight pauses the run with an `operator_decision`; the harness never
silently substitutes an executor, because that would falsify the model
snapshot. The spawned process runs non-interactively under a stage-derived
tool policy — stages that do not permit source mutation receive write tools
only inside the harness runtime tree — while `scope.no_unattributed_changes`
remains the gate of record for workspace mutation.

Sessions persist beside the invocation artifacts
(`agent/invocations/<invocation-id>.session.json`) and on the run state. When
`pan decide <run-id> revise` re-runs an external stage, the harness resumes the
recorded session with the operator directive so the author keeps its full
context; the delivered directive is persisted as both the delivery prompt and
the delegation artifact. `claude-code` resumes server-side (`--resume
<session_id>`). `openai` resumes locally, because retention is disabled on
every request: the prior conversation is persisted as a transcript under
`agent/evidence/` and replayed as input items ahead of the directive. A
transcript that exceeds its byte cap drops its oldest items, keeping the
initial card, and records that it was truncated; a truncated transcript still
resumes. A failed resume falls back to a
fresh full-card delegation and is audited as `resume_fallback`. A retry after a
_failed_ attempt never resumes: the retry contract requires confronting the
recorded failure, and `prior_failure` inlining serves that. Mapping option
`session-resume=false` disables resumption for a persona.

`./bin/pan status` renders a dedicated validation section from the active
invocation's validation artifacts. Missing or malformed artifacts are reported
as observable state rather than crashing status.

## Invocation context projection

Each agent stage declares a `context` projection in its stage definition. During
`prepare`, the harness resolves only the effective stage outputs, bounded prior
attempts, targeted operator feedback, and active exception evidence required by
that stage.

Invocation references have three retrieval classes:

- `required`: the worker MUST read the artifact before stage work.
- `conditional`: the worker reads the artifact only when its rendered condition
  applies.
- `index_only`: the worker MUST NOT expand the reference merely because it is
  listed.

The harness writes
`agent/invocations/<invocation-id>.context-manifest.json` when workflow records are
omitted from the card or required context is unavailable. The manifest preserves
full traceability without making superseded history part of the default model
context. It may be opened only to resolve a named inconsistency, missing
disposition, provenance question, or missing required input.

For selected stage outputs, the semantic output is the primary reference. The
matching execution record is conditional provenance evidence rather than a
second required read. A required selector that cannot be resolved is surfaced
under `Missing required context`; the worker MUST report the gap instead of
inventing state.

Immutable workflow snapshots created before context projections existed retain
legacy all-history input behavior for compatibility. New runs use the scoped
`context` declarations in the current workflow files.

## Pending actions

| Action                  | Owner                     | Meaning                                           |
| ----------------------- | ------------------------- | ------------------------------------------------- |
| `prepare_invocation`    | supervisor/CLI            | Generate the next immutable invocation card       |
| `invoke_agent`          | supervisor + named worker | Execute the card and write its declared output    |
| `supervisor_assessment` | supervisor                | Judge only the listed prose criteria              |
| `operator_approval`     | operator                  | Ratify intake or release preparation              |
| `operator_decision`     | operator                  | Resolve a pause/circuit breaker or operator pause |
| `none`                  | nobody                    | Run is terminal                                   |

### Recovery when hooks fail

The deferred policy hook runs on every tool. It can hold a call only when
it delivers a complete clause or offers a retrieval command. A broken
catalog, unreadable request, or delivery failure leaves tools available
for diagnosis and repair. Undelivered clauses remain pending. Restore the
missing guidance or fix its policy reference, then retry the governance
card. The next call evaluates the repaired catalog automatically.

VS Code and Copilot run guards without host matchers. The adapter scopes
each guard to its own tools before enforcing a failure. If Python cannot
start, the adapter uses Node to identify the top-level tool before a guard
denies it. If both runtimes fail, the adapter still checks the top-level tool
field for standard shell calls under a restricted launch policy. Other
tools remain available for repair. The shell monitor may deny a
command only after evaluating it. If it fails, shell access remains
available for repairs. Keep using the wrapper. The launch policy denies
shell access to read-only workers independently of the monitor. Host
permissions and submission checks still apply.

### Cursor RTK hook interoperability (Linux, WSL and macOS)

RTK's optional Cursor `preToolUse` hook rewrites supported read-only shell
commands, for example `git status` to `rtk git status`, through Cursor's
`updated_input`. Pancreator's `beforeShellExecution` monitor
validates the command that reaches the shell. The unwrapped exception covers
read-only allowlisted commands with an `rtk` prefix, or `rtk bypass` when raw
read-only output is needed, including allowlisted pipeline segments. The
monitor still refuses `rtk bypass npm test`, `rtk run ...`, and other
unwrapped mutations. Its approval does not authorize a blocked action.

In Cursor and VS Code, `bin/pan-run` must be the **outermost executable**. Invoke it directly to preserve
full redacted logs, heartbeats, exit status, and shell records.

### Supervisor continuation contract

`ORCH-001` defines how the supervisor consumes `pending_action`, which actions it
must continue through, and where operator handoff is required.

Continuation never depends on a platform completion notification. Every worker
`Task` call sets `run_in_background: true`, and in the same turn the supervisor
awaits `pan watch <run-id> --mark-background`. The command loops on the
`DELEGATE-001` cadence, inspects the invocation's output and evidence paths,
and appends every arming and wake to
`agent/evidence/<invocation-id>-watch.jsonl`. It exits `completed` (0),
`stalled` (2), `timed_out` (3), or `unverified` (4). `--mark-background`
writes `agent/evidence/<invocation-id>-delegation-background.json`.

Each wake also reads the hook-fed agent index under `runtime/logs/agents/` for
the worker the launch `--handle` names, else the agent whose task text named
the invocation. The wake records that agent's latest event, any open call, and
its stop. A new agent event counts as progress. An open call holds off a stall
verdict, but an open Cursor shell call does so only while its linked `bin/pan-run`
heartbeat is younger than two cadences. Claude Code and Codex commands carry no
heartbeat, so their open shell call holds it off until the call returns. A `stalled` or `unverified` wake names
the open shell call, the linked `runtime/logs/shell/` record, its heartbeat
age, and its last output line, so the supervisor can read `heartbeat.json`
before it acts. `DELEGATE-001` requires that read and permits interruption
only for a dead wrapper, a stall with no live wrapped command and no new
agent event, or an operator directive. A completed stop with the output
present completes the watch with `terminal_basis: agent_state`. An error stop,
an aborted stop, or a completed stop without output ends it `unverified` with
`agent_stopped_error`, `agent_stopped_aborted`, or
`agent_stopped_without_output`.

The first arming writes the launch record
`agent/evidence/<invocation-id>-launch.json` with the launch time, the source
of that time, the launch mode, and the platform handle. `--launched-at`
records a supervisor-supplied time with source `supervisor`; without it the
arming time is recorded with source `watch_arm`. `--handle` records the
delegated worker for the invocation, and an arming with no handle succeeds
and records `null`. Every launch-relative number the harness reports reads
that record, including the `DELEGATION_WATCH_LATE` advisory.

As recovery only, a worker call that still returned in the foreground with the
declared output already present exposes no observation point. The supervisor
records that return with
`pan watch <run-id> --foreground-returned [--invocation <id>] [--launched-at <iso-8601>]`,
which writes `agent/evidence/<invocation-id>-foreground-return.json` beside the
watch record with the launch and return wall-clock times, the elapsed seconds,
and a terminal-state inspection. The launch time comes from the invocation's
launch record; an attestation written with neither a supervisor time nor a
prior arming falls back to the invocation record's modification time, which
is an upper bound on the launch rather than the launch itself. An elapsed
time below the watch record's own first-to-last wake span is labeled
`elapsed_implausible` and names both numbers.

`pan submit` requires one of three records for every `cursor`-executor
worker invocation: a watch record whose last wake carries
`terminal_state: completed`, a watch record that reached no verdict of its
own whose last wake observed the final output and that output has not moved
since, or the foreground-return attestation. A submission with none of the
three fails with the hard error `DELEGATION_UNOBSERVED`
before any validator or gate runs. Like a missing evidence report, the refusal
is a supervisor-owned precondition: it changes no run state and consumes no
attempt. Stages whose invocation names an external `persona_executor` are
exempt because `pan delegate` writes their delegation-execution record. The
stage record carries the observation as `delegation_observation` with its
`source` (`watch_completed`, `watch_observed_final_output`,
`foreground_return`, or `external_executor`), the
watch digest when a watch record or background marker exists, and the
attestation digest when one exists.

`pan status <run-id> --redline` writes
`agent/evidence/platform-guidance-redline.json` and records the event
`platform_guidance_redline_recorded`. The record is the supervisor's
pre-declaration that platform polling, awaiting, backgrounding, session-mode,
model, tool, and command-execution guidance is non-authoritative for the run.

### Supervisor governance card

The supervisor holds no invocation card of its own, so the harness renders one
for the run. `pan init` and every `pan prepare` render
`runtime/logs/workflows/<run-id>/agent/supervisor-card.md` with the full text of
every policy the lookup table resolves for the `orchestrator` persona and the
run's workflow (the wildcard stage plus each declared stage), the guidance
digests, and the run binding. `pan governance card --mode supervisor --run
<run-id>` renders or refreshes the same card on demand and reports its digest.

Run state records the card as `supervisor_card = { path, sha256, rendered_at,
attested_sha256?, attested_at? }` and the events
`supervisor_card_rendered` and `supervisor_card_attested`. The render is
idempotent: an unchanged digest rewrites nothing. A changed policy set produces
a new digest, and the previous attestation stays on record as evidence but no
longer binds.

The supervisor MUST read the card in full and attest the reported digest with
`pan governance attest-supervisor <run-id> --sha256 <digest>`. `pan prepare`
and `pan submit` MUST fail with `SUPERVISOR_CARD_UNATTESTED` while the current
digest is unattested; the failure is a hard error, never an advisory. A digest
that does not match the current card fails with
`SUPERVISOR_CARD_DIGEST_MISMATCH`.

A run created before the card existed has no `supervisor_card`. Its next
`pan prepare` renders the card and proceeds once; every later prepare and
submit requires the attestation.

Each `<invocation-id>.supervisor.md` procedure prints the card path, the
digest, and the attest command beside the inlined delivery policy, so the
supervisor's complete governance is one read away from every delegation.

### Away-mode control loop

The top-level supervisor owns ordinary workflow continuation. It reads the full
run state after each prepare, worker return, submission, assessment, and away
decision. For a disabled snapshot, `operator_approval` and `operator_decision`
keep their existing operator stops. For an enabled snapshot, the supervisor
decides each action itself, records it with `pan away decide`, then continues
from the new `pending_action`. The supervisor is the authority for every
away-mode decision, and the hypervisor checks agent liveness only.

The original stall had two causes. First, the supervisor contract stopped
unconditionally at every operator action, even when the run snapshot enabled
away mode. Second, the detached hypervisor applied at most one away decision.
That decision changed run state but did not resume the top-level supervisor
loop. Later preparation, worker routing, submission, and gate handling therefore
had no control owner. The hypervisor now applies no away decision at all.

The stalled entry point also broke model routing. The previous
`/pan-qa-workflow` command delegated the supervisor role to a child agent, and
Cursor honors a persona model mapping only for a top-level launch. Every stage
worker launched from that nested supervisor therefore ran the platform default
model. The repaired command adopts the supervisor brief in the operator's
top-level session, so each mapped worker keeps its configured model.

The repaired ownership matrix is:

| Condition                  | Owner                                  | Result                                         |
| -------------------------- | -------------------------------------- | ---------------------------------------------- |
| `prepare_invocation`       | Top-level supervisor                   | Prepare, read state, and continue              |
| `invoke_agent`             | Top-level supervisor                   | Launch the mapped worker, submit, and continue |
| `supervisor_assessment`    | Top-level supervisor                   | Assess, read state, and continue               |
| Enabled operator action    | Top-level supervisor via `away decide` | Decide, read state, and continue               |
| Disabled operator action   | Operator                               | Stop with the decision packet                  |
| Stalled or dead agent      | Hypervisor                             | Quarantine and pause the run                   |
| Refused or failed decision | Operator                               | Stop at a real blocker                         |
| `none`                     | Nobody                                 | Report the terminal result                     |

Applied away actions use away authorship. They do not create operator decision,
resume, or stage-repair events. Each supervisor decision appends one record to
`runtime/logs/away-mode/supervisor-decisions.jsonl`, whether it applied or
failed. A hypervisor quarantine writes to the hypervisor event log and the
run's quarantine pause, never to that ledger.

The supervisor can approve a successful ship packet with `pan away decide` only
when the snapshot enables away mode and `allowed_actions` includes `approve`.
The approval applies the recorded successful outcome and terminal workflow
transition. It does not authorize or run push, publication, deployment, or
branch deletion.

## Effective stage outcome

A stage is successful only when all of the following hold:

1. Output shape is valid and belongs to the active invocation.
2. Every declared criterion has a self-evaluation.
3. No hard self-evaluated criterion is failed or marked not applicable.
4. Workspace mutation policy is respected.
5. Every hard deterministic criterion passes.
6. The worker result is `success`.

A `blocked` result pauses. A failure follows the declared remediation transition. A successful result may still wait at a supervisor or operator gate.

### Validator order at submit

`pan submit` runs the claim, attestation, and artifact validators before any
repository-check shell gate. The harness-authoritative policy validators (for
example `IMPLEMENTATION-CLAIMS-VALIDATE-001` and
`TARGET-INSTRUCTION-COVERAGE-VALIDATE-001`) come from `resolveSubmitValidators`,
the one resolution both `pan submit` and `pan output validate` use, so the two
commands never disagree about which validators apply to an invocation.
`pan output validate` runs the same set without persisting validation records;
`pan submit` persists one record per requirement under `agent/validations/`.

A shell gate can only confirm a success. When the submission has already
decided a non-success outcome — a declared `failure` or `blocked` result, a
failed read attestation, a blocking harness validator, a blocking artifact or
stage-output diagnostic at ship, or a failed hard self-criterion — every shell
gate is recorded with `skipped: true` and an `explanation` that names the
deciding reason (for example
`harness validator IMPLEMENTATION-CLAIMS-VALIDATE-001 rejected the output`)
instead of executing. State criteria such as workspace scope still evaluate.
A skipped gate keeps `passed: true` so it never masquerades as the failure
reason.

### Same-reason circuit breaker

The broad workflow attempt and consecutive-failure limits are not the only retry
controls. Pancreator tracks normalized hard-failure signatures for review, test,
and every stage whose failure transition loops directly to itself. The second
consecutive failure with the same signature pauses the run for
`operator_decision` before another invocation is prepared. A successful attempt,
an operator waiver, or an explicit operator rewind clears the tracker.

For an implementation self-loop, the retry invocation includes the prior failed
attempt and requires `implementation.remediation`. The coder must identify the
recorded cause, make a targeted change that addresses it, and provide evidence.
An unchanged or paperwork-only retry is invalid even when the general attempt
budget has capacity.

### Verification levels

Every run resolves a verification level at init from the `verification` block
of `config.json` (built-ins: `minimal`, `light`, `thorough`; default `light`)
or from `pan init --verification <level>`. The level maps shell-criterion ids
to the repository-check profile each gate actually runs (or `false` to skip a
gate), and the run snapshots the resolved mapping so later config edits cannot
change it. Under the default `light` level the implement and remediate loops
gate on `static` and `fast`; no verify or remediate gate runs `full`. The
`full` profile runs only as the ship stage's release gate (`SHIP-001`): the
stage declares it as an `entry_gate`, and the harness runs it when the run
enters ship, before it delegates the release steward, unless an active
operator gate waiver covers `ship.full_suite`, in which case the gate is
recorded as waived and the profile does not run. A pass is recorded on
`state.entry_gates.ship`, covers that visit of ship, and is carried into the
ship submission instead of running again. A failure routes the run to
`remediate` with the evidence log as required input; that remediation returns
along its own success transition to verify, which retakes its evidence at the
repaired workspace before ship runs the gate again. After two such loops a
third failure pauses the run with an `operator_decision` marked
`operator_only`, which away mode cannot resume or redirect. A cohort session
shares exactly one `static` and `fast` baseline under
`runtime/logs/cohorts/<cohort-id>/baselines/`: the first run of the session
that prepares a source-allowed stage captures it, every other chunk run and
the release run adopts it (`DEV-001`). Agents never run `full`. The coder and
remediator iterate on the `impacted` profile plus the tests they added and
leave `fast` and the integration lane to the gates. The reviewer and QA worker
iterate the same way and may run `fast` once each as final validation, and
the consolidating verifier runs neither. A worker that runs
`pan repository-check <profile> --run <run-id>` or
`pan repository-check <profile> --worktree <name>` leaves one line per
execution in that run's `agent/evidence/repository-check-runs.jsonl`
(`profile`, `workspace_fingerprint`, `status`, `duration_ms`, `started_at`,
`invoked_by: "agent"`, and the `invocation_id` of the stage invocation that
ran it). The record is written only when the command names the run through
`--run` or `--worktree`; a bare `pan repository-check <profile>` records
nothing on any run. The command's JSON response carries `run_evidence_paths`,
the repository-relative evidence path of each run it recorded against, and
omits the key when it recorded against none. Every execution, recorded or
bare, also writes its complete output to
`runtime/logs/repository-check/<temporal-prefix>_<profile>-<hex>.log`; the
default text response is one pass line, or the failing entries with their
failing tests and that log path, and `--json` adds `log_path` and
`failing_tests` to the structured result. `pan output validate` reads those
records and reports the `repository_check_fast_repeated` advisory when one
invocation ran `fast` more often than the stage's declared `evidence_workers`
count allows, so the once-per-worker rule is judged from harness records rather
than from the worker's narrative. `pan submit` of a `source_allowed` stage
counts the same records for the submitting invocation: every agent-run profile
other than `impacted`, `static`, and `configuration` is a worker-run gate
profile. When that count or the
worker transcript's shell browsing count is nonzero, the submission records a
`suite_cost` advisory and a `suite_cost_advisory` event with
`scope: "worker_invocation"`. The evidence-worker brief names the harness
root and asks for a `fast` run only when no gate has already passed `fast` at
the current workspace fingerprint. `minimal` disables both `full` gates;
`thorough` is an alias of `light`.

Intake and plan workers MAY set `data.verification_recommendation`
(`{ "level": ..., "reason": ... }`) when the change warrants a different
level. The next prepare pauses once with an operator decision naming
`pan verification <run-id> set <level>`; resuming without applying it declines
the recommendation. `pan verification` lists levels; with a run id it shows or
changes that run's snapshot.

### Pre-implementation repository-check baseline

Baselines exist to answer one question: did this run's own edits break a
check? They are captured once, before the first `source_allowed` stage edits
anything, and cover only the profiles the run's verification level gates its
source-mutating stages on (for delivery: implementation `static`/`fast`). The same
profiles run again at submission for their owning stages. A profile that still
reports only normalized diagnostics already present in the baseline is
recorded as a visible `preexisting_failure` but passes the workflow gate. Any
new command failure, changed exit behavior, or new/changed diagnostic fails
the gate. A passing baseline that later fails always blocks.

A gate reuses a baseline when its effective profile has one (remediate's
`static` gate) and is judged on its own result otherwise (the `full` gates at
verify and remediate, ship's `configuration`): the `full` profile is never
baselined, even though the source-allowed remediate stage gates on it. A
recorded baseline that is unreadable or incompatible still pauses the run
before delegation.

Baselines are captured only for attempt 1. An upgraded in-flight run that has
already entered a later implementation attempt does not retroactively baseline
its modified workspace.

## Workspace boundaries

Pancreator fingerprints Git-visible source state without recursively indexing the filesystem. Compiled artifacts, caches, virtual environments, and third-party dependency/package directories are excluded from fingerprints and are outside agent remit. There is no pre-ship workspace-audit stage.

Governance, invocation, delegation, path-resolution, and operator-artifact diagnostics are non-blocking before ship and are accumulated for release-steward review. The release steward repairs safe runtime-only issues and continues; a materially concerning implementation, test, security, or release issue returns `blocked` and pauses for the operator. These diagnostics never route the workflow back to implementation.

## Operator rejection

At an operator gate, `./bin/pan decide <run-id> reject` follows the stage's declared `failure` transition (ship pauses for operator-directed remediation; intake retries `intake`). The operator MAY override the remediation target with `--stage <slug>`, which is restricted to a real stage in the workflow. An overridden target, and every stage declared after it, restarts with a fresh attempt budget, and consecutive-failure tracking is cleared because the rewind is an explicit human decision rather than an automated retry. In all cases the operator's `--note` is written to `agent/decisions/operator-feedback-<n>.md` (`decisions/` in a legacy-layout run). The most recent feedback targeting the remediation stage is attached as a required input; older feedback remains discoverable through the context manifest.

## Landing outside the ship stage

`./bin/pan decide <run-id> landed --note "<directive>"` closes a run at the `ship` stage as `succeeded` after the operator landed its release on `pan-dev` outside the stage. It runs only for an operator, for a run that is `awaiting_operator` or `paused` at ship, and it needs a non-empty note. The command reads the run's landing from `runtime/release/landing.jsonl` (the newest session of this run and worktree that reached `fast_forward`) and refuses with `RELEASE_LANDING_NOT_FOUND` when none exists, and with `RELEASE_LANDING_NOT_ON_INTEGRATION` when the landed commit is not an ancestor of `pan-dev`.

It stores `release_landing` on the run state (`version`, `release_commit`, `index_commit`, `tip_before`, `tip_after`, `verified_profiles`, `verification_basis`, `landed_at`, `landing_token`, `directive_note`, `recorded_at`), appends a `release_landed` event with the same fields, and then the usual `operator_decision_recorded` event with `decision: landed`. The run ends `succeeded`, so `pan status` no longer lists it as pending.

## Post-ship observations

A ship output records `data.release.observations[]`, one entry per acceptance criterion the run's latest successful verify output marks `result: observe`. Each entry is `{ criterion, signal, source, window, check }`, all non-empty strings, and `RELEASE-VALIDATE-001` refuses a missing or incomplete entry with `release.observation_missing` or `release.observation_shape`, and a `window` that is not a positive `<n>h`, `<n>d`, or `<n>w` span with `release.observation_window`. A run whose verify output defers nothing, including every run created before the `observe` proof type, needs no entry.

`./bin/pan observations` reads the latest successful ship output of every run under `runtime/logs/workflows/`, or under that directory of the installation root `--root` names. Each item carries `run_id`, `criterion`, `signal`, `source`, `window`, `check`, `shipped_at` (that ship submission's `submitted_at`), `due_at` (`shipped_at` plus a `<n>h`, `<n>d`, or `<n>w` window, or null), and `status`: `open` before `due_at`, and `due` after it or when the window does not parse. `./bin/pan observations resolve` appends `{ schema_version: 1, run_id, criterion, status: confirmed|refuted, note, intake?, resolved_at }` to `runtime/observations/resolutions.jsonl` under a mutex. It refuses an unknown run (`RUN_NOT_FOUND`), an unknown criterion (`OBSERVATION_NOT_FOUND`), a confirmation while `due_at` is still ahead (`OBSERVATION_NOT_DUE`), a second resolution (`OBSERVATION_ALREADY_RESOLVED`), and a refutation without an existing `--intake` file (`OBSERVATION_INTAKE_REQUIRED`, `OBSERVATION_INTAKE_NOT_FOUND`). A refutation may close an open item. With `--root`, the ledger is the one under that installation root, and a relative `--intake` resolves against the invoking checkout. A resolved item appears only under `--all`.

`pan archive` and `pan cleanup` keep a closed run in `runtime/logs/workflows/` past its retention window while it owes an unresolved observation, because both observation commands read only live runs. The archive summary lists each such run in `observation_held_run_ids`, and the cleanup plan records it as a skip.

## Operator stage repair

`./bin/pan set-stage <run-id> --stage <stage> --note "<reason>"` is an
operator-owned escape hatch that may target any stage regardless of the run's
current stage or status. It validates the target against the run's immutable
workflow snapshot, clears the active invocation, resets attempts from the target
forward, resets transition and consecutive-failure budgets, and makes
`prepare_invocation` the next action.

The command writes an operator-feedback artifact and an `operator_stage_set`
event. The most recent artifact targeting the repaired stage is included as a required
input, so the target worker receives the repair reason without inheriting older,
superseded feedback by default. Durable state cannot observe whether a Cursor worker process is still executing. Stopping an obsolete worker first is operationally prudent, but it is not a restriction on operator authority. Agents MUST NOT originate the decision, but MUST invoke the command when the operator explicitly directs it.

## Deliverable workspace

Each run declares a deliverable workspace at `./bin/pan init --workspace <dir>`, stored as `workspace_root` in `state.json` and defaulting to the repository root (`.`). The harness fingerprints that directory's Git state, runs every shell gate command with that directory as the working directory, and evaluates `scope.no_unattributed_changes` against it as an external-contamination check. A worker may declare `workspace_changes.attribution: internal` with every changed path to show that the delta came from the active stage; those traced changes remain visible but do not block. External, mixed, unknown, or unattributed deltas still fail the gate. The target MAY be a nested Git repository, including one the surrounding repository ignores; Git runs with that directory as its working directory and is scoped with a `.` pathspec, so changes inside the deliverable are observed even when the outer repository ignores the path. Each invocation card states the active workspace so the worker and operator can see what is being fingerprinted and gated. A run whose deliverable is not its declared workspace produces deterministic evidence about the wrong files; declare the workspace so the gates measure the actual work.

## Gate overrides

Deterministic shell gates default to the commands declared in the workflow snapshot, which assume a particular project shape. A run MAY supply `./bin/pan init --gates <file>` mapping a shell criterion id to a replacement command, or to `false` to disable that gate. Overrides are stored in `state.gate_overrides`, listed on each invocation card, and recorded on every deterministic result (`overridden` or `disabled`) so a customized or skipped gate is never silent. Use overrides to make gates measure the actual deliverable rather than weakening assurance; disabling a hard gate is an explicit, audited operator choice.

A shell gate can only confirm a success; it can never rescue an outcome the submission has already decided. When a submitted output declares a `failure` or `blocked` result, self-evaluates a hard criterion as failed, or fails its read attestation, the harness routes that outcome without executing shell gate commands. Each affected gate is recorded with `skipped: true` and an explanation naming the deciding reason, so the record shows the gate did not run rather than pretending it passed or failed. State criteria such as `scope.no_unattributed_changes` still evaluate on every submission, because workspace contamination matters regardless of the outcome.

## Operator involvement and run contracts

A run resolves one operator-involvement profile at `./bin/pan init [--involvement <profile>]` from `config.json.operator_involvement`, rewrites the gates in its own `workflow.snapshot.json`, and records the resolution in `state.operator_involvement` (`profile`, `summary`, `contracts`, and `applied_gates` for every stage whose gate differs from the workflow default). Because the snapshot is authoritative for the run, a later edit to `config.json` cannot change a run in flight. Each invocation card renders the profile, active contracts, and applied gates so the worker and operator see where the run will stop.

Gates resolve by ascending specificity: the workflow's declared gate, then the profile's `*` gate, then run-contract escalations keyed by stage `checkpoint`, then the profile's explicit per-stage gate. A stage declaring `gate_relaxable: false` rejects any assignment that lowers operator involvement; escalation is always permitted.

A run contract is orthogonal to workflow choice and attaches by stage `checkpoint` role rather than stage slug. `technical_director` escalates `technical_plan` and `independent_review` checkpoints to operator gates and activates the `contract`-scoped policy lookup row that loads `DIRECTOR-001`, keeping run contracts inside the single policy applicability map rather than a second one that could drift. An operator gate reached under an active contract carries `pending_action.checkpoint` so the supervisor presents refinement options rather than a plain approve/reject.

## Operator revisions

`./bin/pan decide <run-id> revise --note <directive>` records an operator refinement of otherwise acceptable work. It writes an operator-feedback artifact, re-runs the same stage with that directive as required input, clears the stage's same-reason tracker, and transitions as operator-directed so run-wide limit counters are unaffected. Each revision increments `state.operator_revisions[<stage>]`, which raises that stage's attempt ceiling by one: a refinement round is not a failed attempt and must not consume budget reserved for failures. `reject` remains the path for work the operator declares unacceptable.

## Attempt accounting

`max_stage_attempts` bounds retries of the stage a run is currently on rather than lifetime visits. Leaving a stage for a different target clears `state.attempts[<stage>]` and its granted revisions, so a later return to that stage starts fresh; the per-attempt record remains in `stage_history`. Because a transition only reaches a different stage after the stage's gate has passed, this is equivalent to resetting when a stage is fully gated. An invocation prepared but never submitted performed no work and does not consume an attempt: the next `prepare` reuses that attempt number. Run-wide looping stays bounded by `max_total_transitions`, `max_consecutive_failures`, and the same-reason circuit breaker.

## Retry failure disclosure

When a stage retries after a failure, its invocation carries `prior_failure` and the card renders a **Why the previous attempt failed** section inlining the failed hard criteria with their recorded explanations, the failed deterministic checks with commands and evidence paths, output validation errors, and governance diagnostics. `stage_history` records each attempt's `self_criteria` so a failure caused solely by a judgment criterion is recoverable from durable state. Invocation validation asserts every recorded reason is actually inlined. A path reference to the prior output is not sufficient: a worker handed only a pointer tends to resubmit the same defect.

## Bounded evidence

Deterministic-gate evidence logs and pre-implementation baselines bound each captured stream to a head and tail window with an explicit elision marker, and write the untruncated capture to a sibling artifact (`*.full.log`, `*.full.json`, referenced by `full_result_path`). The bounded artifact is what an invocation promotes to required reading; a multi-megabyte transcript promoted to required reading crowds out the contract it is meant to support.

## Operator gate waivers

`./bin/pan waive-gate` records and executes a flexible operator directive that bypasses ordinary process or checks. It may target the current stage or a historical stage, including a harness-owned stage, whether or not the run is paused or terminal. Malformed output, missing evidence, partial criterion selection, workspace drift, and a previously chosen failure transition do not make a waiver unavailable.

The operator note is the directive. `--criteria` is optional descriptive scope, `--stage` selects the source stage when needed, and `--to` optionally selects the destination; otherwise the waived stage's success transition is used. The harness records known failures, source and directive-time fingerprints, the operator's terms, and the resulting route, but does not reinterpret those facts as restrictions. A waiver remains active until a later attempt of the same stage supersedes it. Deferred criteria and linked spotfix cases are optional operator choices.

Away mode can author a waiver when its snapshotted `allowed_actions` includes `waive-gate`. The supervisor's decision note becomes the directive, and it must name the destination stage or the gate it waives, because a route forward past a gate is otherwise refused. Such a waiver records away authorship: the artifact heading names the away-mode directive, the persisted event is `away_gate_waived` rather than `operator_gate_waived`, and the waiver carries `actor: "away"`. Nothing about it is presented as the operator's own decision. An agent still may not originate a waiver.

## Evidence and invalidation

Every deterministic check records:

- exact command
- start and finish time
- exit code or signal
- stdout and stderr
- workspace fingerprint

Review and QA records also carry a workspace fingerprint. Ship refuses stale QA evidence if the Git-visible workspace changed after QA.

## Circuit breakers

Each workflow declares:

- maximum total transitions
- maximum attempts per stage
- maximum consecutive failures

Exceeding a limit pauses the run and writes a decision record. The operator may resume from an explicit stage or abort. The harness never silently resets a budget.

## Recovery

- Inspect: `./bin/pan status <run-id> --json`
- Operator pause: `./bin/pan pause <run-id> [--note "reason"]`
- Resume same stage: `./bin/pan resume <run-id>`
- Resume chosen stage: `./bin/pan resume <run-id> --stage implement`
- Repair directly to any stage: `./bin/pan set-stage <run-id> --stage <stage> --note "reason"`
- Waive or bypass a stage/gate: `./bin/pan waive-gate <run-id> --note "directive" [--stage <stage>] [--to <stage>] [--criteria <ids>]`
- Abort: `./bin/pan abort <run-id> --note "reason"`. This also ends a run whose workspace directory no longer exists.

### Operator pause

Operators MAY pause any non-terminal run at any time with `./bin/pan pause <run-id> [--note "reason"]`. The harness saves the current gate, pending action, and workspace snapshot. While paused, operators MAY modify tracked files in the deliverable workspace directly. Every resume, including one with `--stage`, compares the pause-start snapshot with the current workspace, records a ratification artifact for pause-only changes, updates the accepted workspace fingerprint, and invalidates a stale prepared invocation. A normal resume restores the saved gate; `--stage` restarts at the chosen stage with `prepare_invocation`. The harness refuses to auto-ratify divergence that already existed when the pause began.

### Intentional operator changes

Pause before operator-authored tracked changes. Resume records the pause-only delta, updates the accepted fingerprint, and invalidates a stale invocation. If later review or QA evidence is stale, the operator may route or waive the gate explicitly with `pan set-stage` or `pan waive-gate`; agents must execute that directive.

## Pipeline model snapshot

At run creation, the harness resolves `config.json` `active_config`, verifies
that projected Cursor agent models are synchronized, and writes
`pipeline-config.snapshot.json` into the run directory. The snapshot records
each persona's executor alongside its expanded mapping string. When a config
mapping references a tier alias (for example `anthropic:balanced`), the
snapshot stores the explicit expanded model spec, so later alias edits do not
change a run in flight. Each invocation resolves
its persona from that snapshot and records `stage.model`,
`stage.model_config`, and — for external personas — `stage.persona_executor`;
`stage_history` records the executor per attempt. Preparing a snapshotted run
requires the live active mapping to still match that snapshot, and projected
Cursor-agent frontmatter to match for `cursor`-executor personas; external
personas have no projected frontmatter, and `pan models --sync` removes a stale
projected agent file when a persona moves to an external executor. A
configuration switch therefore blocks older runs until their mapping is
restored; this prevents an invocation card from claiming one model while
another executes. Runs created before model snapshots use the current live
mapping for backward compatibility.

## Supervisor handoff record

`pan handoff` records a `supervisor_handoffs` list on the run state. Each handoff attempt appends one record, and each later transition replaces that record in place while the run event log keeps every transition. A record carries:

- `id`: a UUID for this attempt.
- `status`: `sending` (before Send), `sent` (after Send), `aborted` (Send failed), or `accepted` (new session attested).
- `from_session_generation`: the supervisor-card session generation of the handing-off session.
- `prompt`, `model`, `effort`, and `verified_label`, which the `sending` record already carries.
- `initiated_at`, `sent_at`, `resolved_at`.

The `sending` record is written immediately before Send, under the run operation mutex, and only after the eligibility checks pass again inside that critical section. A second handoff that passed its own earlier checks therefore aborts with `HANDOFF_ALREADY_PENDING` and never presses Send.

- `note_path`: harness-relative path of the handoff note written to run evidence.
- `evidence_path`: harness-relative path of the step-evidence JSON.
- `aborted_code`, `accepted_session_generation`: set by the `aborted` and `accepted` transitions.

### Fence

While the latest record is `sending` or `sent` and the session generation is unchanged, `pan prepare` and `pan submit` refuse with `SUPERVISOR_HANDED_OFF`. The new session lifts the fence by attesting the supervisor card, which increments the session generation and marks the record `accepted`.

### Note

A non-dry-run handoff writes the `--note` or `--note-file` text to `runtime/logs/workflows/<run-id>/agent/evidence/handoff-note-<id>.md` before any UI action. `pan status` reports the latest handoff's note path.
