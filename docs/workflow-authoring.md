# Workflow authoring

How to define a Pancreator workflow. A workflow is a small, reviewable set of
JSON files plus one task brief per stage. The harness assembles them, validates
the graph, and snapshots the result per run.

## File layout

```text
library/workflows/<slug>/
  workflow.json            # index: run-wide settings + ordered stage slugs
  stages/<stage>.json      # one file per stage
  prompts/<stage>.md       # one task brief per stage
```

The index lists stages by slug; each slug resolves to `stages/<slug>.json`.
Splitting stages into their own files keeps each unit small enough to read and
review on its own. This is the general rule: prefer one file per stage over a
single dense blob.

Schemas:

- [`library/schemas/workflow.schema.json`](../library/schemas/workflow.schema.json) - the index file.
- [`library/schemas/stage.schema.json`](../library/schemas/stage.schema.json) - one stage file.

These schemas are documentation and tooling aids. The dependency-free enforcer
is the imperative validator in `src/lib/workflow/`, run by `./bin/pan validate`.

## Index fields (`workflow.json`)

- `schema_version` - always `1`.
- `slug` - workflow id and directory name.
- `title`, `description` - human-readable summary.
- `start_stage` - slug of the entry stage; must appear in `stages`.
- `limits` - circuit breakers: `max_total_transitions`, `max_stage_attempts`,
  `max_consecutive_failures`. Exceeding any pauses the run with a decision
  record. These broad budgets are independent of the universal same-reason
  circuit breaker: two consecutive hard failures with the same normalized
  signature pause immediately. The harness never silently resets a budget.
- `stages` - unique stage slugs loaded for the base graph. The array is a load set; `start_stage` and transitions define execution order.
- `design_composition` - optional additive graph data applied only for runs created with `--with-design`. It can load extra `stages`, replace `start_stage`, merge `limits`, and append `required_stage_outputs`, `required_data`, or `evidence_workers` through `stage_overrides`. Composition never mutates the base definition, and repository validation checks both graphs.
- `lean` - `true` when every run of the workflow is lean.
- `lean_variant` - the ordered `stages` a `pan start` run follows. A slug with a file under `library/workflows/lean/stages/` uses that shared definition; any other slug keeps the workflow's own. See **Lean runs**.

## Pipeline model configuration

`config.json` is the single source of truth for persona-to-model selection.
It contains named configurations such as `default`, `complex`, `auto`, and `fable`.
Every named configuration MUST map every canonical Cursor agent template under `library/cursor/agents/`, including standalone command personas that are not referenced by a workflow.

After changing `active_config` or a model value, run:

```sh
./bin/pan models --sync
```

This regenerates the ignored local `.cursor/` surface from the canonical sources declared in `governance/registries/projection_manifest.json`, including the active model mapping in `.cursor/agents/pan-<persona>.md` frontmatter. `./bin/pan validate` validates the canonical projection sources even when local `.cursor/` output is absent; when a local projection exists, it also fails on drift. It also fails when a canonical agent template is unmapped, its `library/personas/<persona>.md` contract is missing, or a workflow worker template is missing.
Managed self-development worktree resolution uses the candidate's build wrapper
and projection renderer when its projection source exists. The installation
continues to own run state. A candidate build or rendering failure is explicit;
resolution never replaces that candidate's projection with the installation's
renderer after such a failure.
New runs copy the active mapping to `pipeline-config.snapshot.json`; every
invocation records the resolved model and configuration name. Because Cursor
subagent files are project-global, preparing an existing run fails if the live
active mapping no longer matches its snapshot. Restore and resynchronize that
mapping before resuming the run.

## Executor seam

A persona keeps one executor identity from the run's pipeline snapshot:
`cursor`, `claude-code`, `openai`, or `copilot`. Ordinary session delegation
stays operator-session owned, and `cursor` names that delegation in VS Code
too: the session's own host launches the subagent. The harness-owned headless
driver may dispatch the same `cursor` identity through
`delegateInvocation(..., { headless: true })`; this is who delegated the worker
changing, not another executor kind.

Every harness-dispatched adapter implements the shared `ExternalExecutorAdapter`
shape and returns the shared normalized execution result. The delegation record
sets `delegated_by` to `harness`, captures the exact argument vector and returned
session, and records any model and tool-policy evidence. Submission exempts a
worker from watch evidence only when that harness-authored execution record
names the active run and invocation.

External delegation holds a separate launch ownership mutex across executor
execution. The run mutation mutex protects only preparation and state commits,
so a live worker can append procedural exception records. Final commits reload
the current state before adding executor results; a changed invocation or stopped
run keeps its state and the completed execution evidence.

Stage observation uses `pan watch <run-id> --invocation <invocation-id>
--mark-background`. Evidence observation uses `pan watch <run-id> --invocation
<invocation-id> --until-evidence-complete` without stage launch flags. Each
procedure names the actual ledger returned by the run layout resolver for
`pan watch --attach`; evidence and stage ledgers are distinct.

A headless Cursor invocation consumes the prepared referenced-delivery artifact,
not a newly composed prompt. The adapter passes the persona's `model_spec`
verbatim and records the coarser workspace-root policy that the Cursor CLI
supports. It compares the `system/init` model against the local catalog
prediction and records that comparison as `model_verification`, either
`compared` with the predicted variant or `unverifiable` with the reason, so a
delegation that ran no drift check cannot be read as one that ran and matched.

A stage's parallel evidence workers take the same seam. `delegateEvidenceWorkers`
launches a Cursor persona only under the headless option a harness-owned caller
sets, and reports it as skipped otherwise, which keeps an operator session's own
delegation contract unchanged.

## Stage fields (`stages/<stage>.json`)

- `slug` - stage id; matches the file name and a slug in the index.
- `title` - shown on cards and records.
- `persona` - owner; resolves to `library/personas/<persona>.md` and, for
  delegated work, the `.cursor/agents/pan-<persona>.md` subagent. The run resolves
  the persona to a model through the active named mapping in
  [`config.json`](../config.json), then snapshots that mapping
  so an in-flight run cannot drift when the live config changes.
- `prompt_path` - the stage task brief; its contents become the card's Task
  section.
- `workspace_policy` - the mutation boundary the harness enforces with workspace
  fingerprints:
  - `source_allowed` - may modify product source (implement, remediate).
  - `release_metadata_only` - in Pancreator self-development, may modify only
    `CHANGELOG.md`, `VERSION`, npm version metadata, `README.md`, and
    version-bearing Markdown under `docs/`; in embedded installations it
    behaves as `read_only` (ship).
  - `runtime_only` - may write only under `runtime/` (intake, plan).
  - `read_only` - may not change any tracked content (verify and every review
    stage; `VERIFY-001` keeps verification read-only).
    Any policy other than `source_allowed` adds the deterministic criterion `scope.no_unattributed_changes`. This criterion detects external or unattributed contamination: a stage may report top-level `workspace_changes` with `attribution: internal` and every changed path to preserve attribution without blocking.
- `gate` - what decides advancement after a valid, successful output:
  - `operator` - pause for explicit operator approval (intake, ship).
  - `supervisor` - pause for independent supervisor judgment of the judgment
    criteria (plan).
  - `stage_verdict` - the worker's own verdict drives the transition
    (verify).
  - `next_stage` - advance directly along the success transition (implement).

  A run's operator-involvement profile MAY replace this gate; see
  **Operator involvement profiles** below.

- `gate_relaxable` - optional boolean, default `true`. Set `false` to stop an
  involvement profile lowering the gate. `delivery/ship` sets it because `SHIP-001`
  requires a pause before branch push, pull-request creation, merge, publication, or deployment; a
  stored configuration profile must not be able to remove that pause silently.
  Escalation is always allowed.

- `entry_gate` - optional `{ criterion, failure, max_loops }`. `criterion`
  names a shell criterion of this stage that the harness runs when the run
  enters the stage, before it delegates the worker, unless an active operator
  gate waiver covers that criterion, in which case the harness records the
  gate as waived and runs no command; `failure` names another
  stage a failure routes to; `max_loops` bounds the consecutive failures that
  route there. A pass is recorded on `state.entry_gates.<stage>`, covers the
  current visit of the stage, and is carried into the stage's submission
  instead of running the command again. The routed stage returns to this stage
  on success instead of following its own success transition. Once
  `max_loops` failures have routed, the next failure pauses the run with an
  `operator_decision` marked `operator_only`, which away mode cannot resume or
  redirect. Current release coordinators declare no entry or quality gates. The verifier owns evidence correctness and its final `verify.final_fast` check; generic entry gates remain available to other stage roles.
- `checkpoint` - optional role this stage plays for run contracts, one of
  `technical_plan` or `independent_review`. Contracts attach by role rather than
  by stage slug, so the same contract applies unchanged to `planning/plan`,
  `prototype/approach`, and `design/review`. At most one stage per workflow may
  declare a given checkpoint.
- `context` - the deterministic stage-scoped input projection:
  - `request` declares the original request as `required`, `conditional`, or
    `omit`.
  - `required_stage_outputs` selects effective outputs that MUST be read.
  - `conditional_stage_outputs` keeps records available behind an explicit
    retrieval condition.
  - `prior_attempts` and `operator_feedback` bound remediation history by count.
  - ship-like stages MAY include active operator waiver directives, current workspace
    ratifications, and the latest workspace-change validation.

  Each stage-output selector declares `stage` and `selection`. Use
  `latest_success` for ratified/effective upstream results and `latest` when a
  failed result may still be authoritative evidence, such as a waived review.
  The harness lists execution records as conditional provenance rather than a
  second required read and writes omitted history to an index-only context
  manifest.

- `required_data` - the output's `data` shape, as dotted paths mapped to JSON
  types (`object`, `array`, `string`, `number`, `boolean`). The harness rejects
  an output whose `data` does not match. Example:

  ```json
  {
    "engineering_plan": "object",
    "engineering_plan.approach": "string",
    "engineering_plan.components": "array",
    "acceptance_criteria": "array"
  }
  ```

- `criteria` - the checkable claims. See
  [`governance/criteria/index.md`](../governance/criteria/index.md) for naming
  and types. Prefer `shell`/`state` checks over `judgment` whenever a command or
  state can decide the claim.
- `transitions` - `success`, `failure`, and `blocked` targets. A target is
  another stage slug or a terminal status (`succeeded`, `failed`, `canceled`,
  `paused`). Every stage must be reachable from `start_stage`.

## Shipped workflows

- `delivery` - production-ready delivery of one ratified specification:
  implement, joint verify with parallel review and QA evidence workers and a
  graded verdict, verdict-routed remediate, and ship. The run reads its
  request, normally a child specification the `planning` workflow ratified,
  as the plan. The harness starts it in two places: from an approved
  single-chunk plan, at `implement`; and as the release run of an integrated
  cohort, at `verify`, because the chunk runs already implemented the work. An
  operator who brings a ratified specification starts it directly with
  `pan init --workflow delivery`. `delivery-candidate` is the autonomous
  best-of-N variant; it keeps its own `plan` stage and omits ship.
- `prototype-trace` - defines skeletons, executable boundary/end-to-end tests,
  and an interface schema before a new cross-layer contract is approved.
  The harness checks every declared artifact and executes every distinct trace
  test file through `runtime/repository-checks.json`'s `trace` profile. The
  profile must run the selected workspace-relative file and fail if no tests
  are collected; a pass from another suite is not sufficient. For a Node
  target, configure the profile as follows (adapt to the target's actual runner):

  ```json
  {
    "description": "Execute one declared trace test file",
    "probes": ["node --version"],
    "commands": ["node --test \"$PANCREATOR_TRACE_TEST_FILE\""]
  }
  ```

  Add this object at `profiles.trace` in the existing manifest; do not replace
  the other profiles. Self-development has a runner in the canonical
  self-development template, including compiled TypeScript tests. An existing
  custom manifest that lacks the profile must be updated before running a new
  trace. Successful trace validation binds the schema, skeletons, and tests to
  their content digests through approval and continuation. A failed trace can
  be approved only as a failure/retry transition, not as a successful contract.

- `prototype` - a fast spike that answers a technical question: intake,
  approach, build, evaluate. It applies `PROTO-001`, keeps the approach stage
  deliberately thin and ungated, gates only the `static` repository-check
  profile, and reports the other profiles as advisory evidence. Repository
  validation rejects any other hard shell gate in this workflow, because a hard
  full-suite gate would reintroduce the cost the workflow exists to avoid.
- `design` - UI/UX predecessor that hands off to a separately started `delivery` run.
- `planning` - the entry point for delivery work and the default of
  `pan init`: one `plan` stage owned by the `planner` persona, behind one
  operator gate that records the `technical_plan` checkpoint. It keeps the
  `runtime_only` workspace policy, hard criteria ids, and required data
  contract of the plan stage that `delivery` held before the split, so a
  contract that attaches by criterion id keeps attaching. It adds the
  `cohort_plan` data contract and resolves `PLAN-002` and `COHORT-001` through
  the policy lookup table rather than through prompt text. Ratifying its
  artifact produces a parent specification, one child specification per
  chunk, and the cohort plan. Approving the gate routes the work by harness
  rule, and `pan init --no-autostart` is the only way to stop there:

  | Ratified plan      | The harness starts                                                                                                                                  | Exit                                                                                                                                                                                                                                                                                                                                                                                                                                          |
  | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | one chunk          | one lean `delivery` run at `implement` in a fresh worktree                                                                                          | `ship`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
  | two or more chunks | a cohort session: classified XS/S chunks use `one-shot`, M use `standard`, legacy use `delivery-chunk`; each has its own worktree and no ship stage | the harness merges each succeeded chunk and starts ready dependents within the session limit; `pan cohort integrate` retries that advance; when all chunks are integrated the harness starts the release run, a `delivery` run at `verify` in a managed worktree on a `release-<digest>` branch created from the integration head, or on the integration branch itself when `--into-branch` recorded a worktree for it, which exits at `ship` |

  A run created before this workflow existed keeps its own snapshotted graph
  and needs no migration; a new `planning` run from the same request is how
  in-flight planning work reaches this lifecycle. See the operator guide for
  the full lifecycle.

### Lean runs

`pan start` launches `one-shot`, and the lean variants of `standard` and
`delivery`. Approving a single-chunk plan starts the lean `delivery` too, unless
the plan used design composition or away mode, or declared execution
operations. `pan init` keeps the full graph for cohort chunks, best-of-N, and
long-horizon sessions.

- The graph is plan (operator approval), implement, verify, and remediate.
  `delivery` starts at implement. `ship` follows only in self-development.
- Each stage has one worker. The coder writes code and tests, and one reviewer
  that did not write the change decides the verdict.
- A stage with an `output_example` gets a lean card: the request, what earlier
  stages handed over, the task, the safety policies, and the output shape. Rows
  with `"lean": true` in the policy lookup's `omissions` apply only to it.
- The launch packet stands in for the supervisor card, and no watch, custody, or
  read attestation is recorded.
- The verdict decides the review. A blocker finding fails it, and an unknown
  verdict is refused without spending the attempt. A second failed review pauses
  the run with a command to repair again and one to accept the work as it is.
- A file that appears while a plan or a review runs is reported, not failed.
- The implement and remediate gates are the same hard repository checks the full
  graph runs.

## Operator involvement profiles

`config.json.operator_involvement` declares named profiles that control how
heavily the operator gates each stage:

```json
{
  "active": "standard",
  "profiles": {
    "technical-director": {
      "summary": "Operator refines the plan and responds to review.",
      "gates": { "test": "operator" },
      "contracts": ["technical_director"]
    }
  }
}
```

- `gates` maps a stage slug, `workflow/stage`, or `*` for every stage, to the gate that stage uses
  for the run.
- `contracts` names run-wide contracts. `technical_director` loads
  `DIRECTOR-001` and escalates the `technical_plan` and `independent_review`
  checkpoints to operator gates. `long_horizon` selects the long-horizon policy
  set and forces away mode on for the run when its selected source leaves it off.
- `away_mode` optionally supplies the enabled value and guardrails that this
  profile snapshots instead of the installation-level block.

Select one with `./bin/pan init --involvement <profile>`; omitting the flag uses
`active`. List them with `./bin/pan involvement`.

Gates resolve by ascending specificity, so a blunt default cannot cancel a
targeted one:

1. the gate the workflow declares,
2. the profile's `*` gate,
3. run-contract escalations keyed by stage `checkpoint`,
4. the profile's explicit per-stage gate.

The run resolves its profile once at `init` and writes the result into
`workflow.snapshot.json` and `state.operator_involvement`. Later edits to
`config.json` never change a run already in flight. `./bin/pan validate` checks
every profile against the complete workflow set, so a mistyped stage slug fails
at authoring time. Applying that valid shared profile skips stage keys the
current workflow does not declare.

A contract-scoped policy lookup row keeps run contracts inside the single policy
applicability map:

```json
{
  "persona": "*",
  "workflow": "*",
  "stage": "*",
  "contract": "technical_director",
  "policies": ["DIRECTOR-001"]
}
```

The lookup table also supports `long_horizon: true|false`. The resolver derives
that value from whether the run's snapshotted contracts contain `long_horizon`;
callers cannot supply a separate mode flag. An omitted value applies in both
modes. A mismatched value skips the row without subtracting any mode-agnostic
policy. The two shipped wildcard rows select `HORIZON-001` for long-horizon runs
and `SINGLERUN-001` for regular runs. Row identity and cross-reference coverage
include the dimension, so opposite-mode rows stay distinct and cannot satisfy
each other's dependencies.

## Attempt accounting

`max_stage_attempts` bounds retries of the stage a run is currently on, not how
many times the run legitimately visits it. Leaving a stage for a different one
clears that stage's counter, so a later return starts fresh; the per-attempt
record stays in `stage_history`. An invocation prepared but never submitted does
no work and does not consume an attempt.

An operator revision (`./bin/pan decide <run-id> revise --note <directive>`) is
not a failed attempt. It re-runs the same stage with the directive as required
input and raises that stage's ceiling by one, recorded in
`state.operator_revisions`.

## Validation rules enforced by the harness

A stage whose `failure` transition points to itself is automatically covered
by same-reason tracking. The second consecutive hard failure with the same
normalized signature pauses before a third invocation can be prepared.

- `schema_version` is `1`; `slug`, `title`, and a non-empty `stages` list exist.
- Stage slugs are unique; each has a persona, a valid `gate`, `context`, and
  `workspace_policy`, an existing `prompt_path`, criteria, and transitions.
- Context selectors target real stages and use `latest` or `latest_success`.
- At most one stage per workflow declares a given `checkpoint`.
- Criterion ids are unique within a stage; `shell` criteria declare a command.
- Transition outcomes are `success`/`failure`/`blocked`, and every target is a
  terminal status or an existing stage.
- `start_stage` exists and every stage is reachable.

## Command governance rule

Every canonical command under `library/cursor/commands/` MUST deliver its
governance through a harness-resolved card, or be listed as read-only in
`governance/registries/command_governance.json`. `pan validate` enforces:

- A command MUST contain `pan governance card --mode <mode>` where `<mode>` is a
  registered `STANDALONE_MODES` entry, unless it appears in
  `read_only_commands`.
- A command in `supervisor_commands` (`pan-start`, `pan-resume`) MUST run
  `pan governance card --mode supervisor --run <run-id>`.
- A command MUST NOT tell the session to read or inline a
  `governance/policies/*.json` file by hand; the card is the only delivery path.
- A `pending_card_steps` entry turns a missing step into a warning until the
  named insertion lands, and becomes an error once the step exists.
- Every standalone mode MUST have a persona-specific lookup row, and every
  `workflow: standalone` lookup row MUST name a stage some mode declares.

A new mode therefore needs three edits together: the `STANDALONE_MODES` entry in
`src/lib/governance-card/modes.ts`, its lookup row in
`governance/registries/policy_lookup_table.json`, and the card step in the
command file. Run `./bin/pan models --sync` afterwards.

The `style` mode is the worked example. It adds the `style` entry to
`STANDALONE_MODES`, the `librarian` row on `workflow: standalone` at
`stage: style` that resolves `TSTYLE-001` and `PYSTYLE-001`, and the
`pan governance card --mode style` step in `library/cursor/commands/pan-style.md`.
`governance/registries/command_governance.json` registers the command as a card
command and as a target-mutating command, because the mode edits workspace
source.

## Policy instruction audiences

A policy instruction MAY be a string or an object with `text` and `audience`.

A plain string means audience `agent`. A structured instruction MUST list one
of `agent`, `supervisor`, and `harness`. An audience array MUST NOT combine
`harness` or `operator` with another audience, because each of those suppresses
the instruction at every other audience.

Worker and standalone cards render `agent` instructions. Supervisor cards
render `agent` and `supervisor` instructions. `harness` instructions never
render on a card.

No card producer renders audience `operator`, so a policy instruction MUST NOT
carry it. Repository validation rejects any audience that reaches no card, and
rejects a `supervisor` audience that no lookup row delivers to a supervisor
card.

Every `harness` instruction MUST name a same-policy requirement id or a
`` `tests/<path>::<test name>` `` citation whose file declares that test. One
citation MUST NOT serve two instructions of one policy. Repository validation
enforces that mapping in self-development.

### Capability and delivery on worker cards

A structured instruction MAY carry a `capabilities` predicate with `shell`
and/or `delegation` booleans. Fresh workers receive only matching duties.
Ordinary workers cannot delegate; an orchestrator retains its coordination
capability. Evidence workers are shellless. Historical snapshots without
capability fields retain their original audience interpretation.

Fresh version-1 context contracts require instruction-level delivery coverage
before replacing policy text with a pointer. Coverage binds invocation, role,
executor, host, route, status, source content, content digest, and the exact
instruction digests. A projected file, policy ID, configured hook, or prepared
receipt alone proves no delivery. Uncovered applicable clauses remain inline.
Missing, stale, unsupported, or misrouted evidence leaves an explicit diagnostic.

The initial reminder is snapshotted beside the invocation and included in
native and external launch packets. Its receipt verifies these exact packet
bytes, not future hook execution or recurring delivery. A worker receiving only
the card must retrieve the named snapshot when the reminder is absent. No
initial receipt claims recurring coverage. A native projection or recurring
receipt requires a supported native executor and known host. Current producers
conservatively inline other instructions rather than infer session delivery.

A structured instruction MAY set `excerpt: true`. The card then quotes that
instruction under the pointer, for a clause a worker has to meet on the card
itself. Keep excerpts few: each one grows every Cursor worker card.

A deferred instruction MAY set `shell_wrapper: true` when it applies only where
`bin/pan-run` wraps shell commands. The hook leaves it out on Claude Code and
Codex. The group digest, the card index, and `pan governance clause` still
cover the complete group.

A deferred clause receipt is scoped to the receiving worker, not just its
stage invocation. Parallel evidence workers and the stage worker use their
own canonical agent identity (host aliases resolve to the same identity).
New evidence-worker briefs pin their own persona's applicable policies and
capabilities. A registered worker retrieves a clause with its host session
identity, or with `pan governance clause --policy <id> --trigger <trigger>
--invocation <id> --worker <agent-id>`. For a shellless worker, the supervisor
retrieves the named worker's clause and relays the complete text. No sibling
receipt satisfies that worker's obligation. A new worker identity requires
new delivery; resuming the same identity in the same invocation retains its
receipts.

Submission independently reconciles attributable agent-index tool events and
wrapped shell records against the pinned policy groups, in addition to the
policy hook's firing ledger. An outstanding obligation refuses submission
without consuming a stage attempt. Historical invocation-wide firings are
conservatively reconciled to applicable registered workers; old shared
receipts cannot establish individual delivery. Unbound invocations retain
their existing ledger semantics. An action absent from all supported evidence
sources cannot be inferred by the submit check.

The native hook byte budget covers the complete injected reminder or pre-tool
message, including deferred text and recovery instructions. A hook delivers
whole clause groups only. If a group cannot fit, it prints a scoped
`pan governance clause` pull command and retains the firing without a delivery
receipt. Pre-tool retries remain denied until the applicable groups have
receipts; only the exact wrapped retrieval command for a pending group may
pass the deferred shell guard to prevent a self-blocking pull. A shellless
worker asks the supervisor to relay the complete scoped clause. Post-tool
hooks re-offer unresolved groups on subsequent events. The base reminder is
preserved when possible; if it leaves no room for recovery, the hook directs
the agent to read its complete pinned reminder and card rather than truncating
normative text. Wrapped governance clause pulls stream the full redacted body
and retain the full shell log; ordinary shell output remains bounded.

The invocation JSON records each policy's mode under `policy_delivery`. Card
validation checks the policy snapshot and covered instruction digests. Saved
contracts without `context_contract_version` keep their historical pointer
interpretation. See [Invocation context](invocation-context.md) for the audit
matrix, primer trigger, and procedural recovery contract.

## Instruction hierarchy

Agent behavior is authored in five layers. This list is the authoring view: it
names what each layer is for, from the north star down to task state, and a
lower layer executes under the higher ones without restating them. It is not
the precedence order, which only the authority order under
`## Authority and context` in [`AGENTS.md`](../AGENTS.md) states, ranking an
explicit operator directive first, the invariants second, and the mission and
operating principles third, so an invariant is never traded for the mission.

1. **Mission** - what the agent optimizes for. `PRINCIPLES-001` and the top of
   `AGENTS.md` state it once.
2. **Operating principles** - the ranked list, default biases, slack rule, and
   autonomy and escalation defaults that resolve an ambiguous tradeoff.
   `PRINCIPLES-001` owns them; it reaches every card and projects to the
   always-applied `pan-operating-principles.mdc` rule.
3. **Invariants** - constraints never traded for the objective: every MUST and
   MUST NOT in `AGENTS.md`, a policy, a card, or a persona. `AGENTS.md`
   gathers the universal ones under `## Invariants`.
4. **Skills and playbooks** - procedure for a class of work where deviation is
   costly. `library/skills/index.md` states the skill convention.
5. **Task state** - the invocation card, run snapshots, repository state, and
   tools.

The authoring test for a new instruction is: **specify outcomes when judgment
is valuable; specify procedures when deviation is costly.** Before adding a
MUST, ask what breaks when an agent deviates. A validator, a gate, a harness
record, a release contract, or a host-safety rule breaks: write the MUST and
keep the exact procedure. A preference, a cost, or a style breaks: write a
SHOULD or fold it into an existing principle, and let `PRINCIPLES-001` decide
the tradeoff. A rule backed only by cost MUST say so where it is written; a
bare prohibition with no stated reason reads as ritual, and an agent who cannot
see the cost cannot weigh it. Do not add a one-off exception rule when a
priority, an invariant, or a skill boundary can be corrected instead. Every policy
instruction still needs an RFC 2119 keyword; principles use SHOULD and MAY,
invariants use MUST and MUST NOT.

## Governance and projections

Normative behavior belongs in policy JSON. Role judgment belongs in personas.
Task procedure belongs in stage prompts or referenced skills.

Policy applicability belongs only in
`governance/registries/policy_lookup_table.json`. Requirements derive from the
resolved policy set. Pancreator resolves startup cards and deferred clauses from
one catalog across hosts. The startup rules in `AGENTS.md` apply to ordinary
questions and bounded local reads regardless of host.

Canonical Cursor sources live under `library/cursor/`; VS Code-only sources
live under `library/vscode/`, and Claude Code-only sources live under
`library/claude/`. The projection manifest declares every
Pancreator-owned target. Each entry is shared or bound to one `host`, and a
host-bound entry states its `format_difference` and writes only under that
host's roots: `.cursor/` for Cursor, `.github/` and `.vscode/` for VS Code, and
`.codex/` and `.agents/skills/` for Codex, and `.claude/` for Claude Code. A shared command in `.agents/skills/`
must not also appear in `.cursor/commands/`. Projection uses the enabled hosts
from the effective project configuration.

Cursor hooks call the shared scripts directly. VS Code, Copilot CLI, Codex,
and Claude Code use `bin/pan-hook-adapter` to translate host payloads and responses. Host
permissions and tool availability still apply to each call. Use
`governance/registries/host_tools.json` for registered tool terms.

Permission denials return `permissionDecision: "deny"` and
`permissionDecisionReason` with exit 0, in both the Copilot top-level output
and VS Code's `hookSpecificOutput`. Exit 2 hides the reason behind a generic
hook failure in Copilot. An allowed call prints no permission decision, so
normal host approvals still apply. Fail-closed adapters reject a child crash,
invalid output, or a five-second timeout before the host's ten-second limit.
Large tool arguments travel over stdin rather than environment variables.

The Cursor and VS Code shell guard accepts lifecycle calls through `bin/pan-run`, which already
selects bounded output. Read-only Git calls may use `--no-pager` and `-C`;
configuration overrides, executable helpers, and output redirection still
require the wrapper. Long or multiline shell commands use prepared requests.

Outer Cursor IDE hook executions load compiled `dist/` artifacts from the
outer checkout. A worktree or branch edit to hook sources takes effect in that
outer IDE only after that checkout rebuilds `dist/` (for example `./bin/build`).

`pan prepare` snapshots existing declared target instruction files such as
`AGENTS.md` into
`runtime/logs/workflows/<run-id>/agent/target-instructions/<index>-<hash>.snapshot.txt`
(never named `AGENTS.md`). Shell-free workers should read that snapshot when
the live target file sits under a parent `.gitignore` or `.cursorignore` tree.
Disposable acceptance clones that Cursor `Read` tools must open live should
not sit under a parent ignore tree unless explicitly negated.

Governance reminders cite the common operating card. They do not select a
worktree or choose a run or session card from global runtime state. The
operator's command and its resolved card own workspace selection.

Treat the local `.cursor/` tree and the projected VS Code files as ignored and
disposable. Run `./bin/pan models --sync` after a canonical projection, a
mapped-model change, or a `hosts` change.

TypeScript and TSX changes MUST apply the normative sections referenced by
`TS-001`. Code style lives in `TSTYLE-001`, which only the `/pan-style` batch
pass resolves. Do not inspect formatter-owned appendices during ordinary work.

Use `/pan-conform` for operator-timed Simplified Technical English repair, and
`/pan-style` for code style repair.

Run `./bin/pan validate` after editing any workflow file.

### Pinned content digests

`governance/registries/turn_reminder_profiles.json` pins content digests. A
policy selector pins the SHA-256 of one policy instruction. A card selector
pins the SHA-256 of one section of each mode's card: `AGENTS.md`,
`library/templates/embedded-AGENTS.md`, and
`library/templates/detached-AGENTS.md`. An edit to a pinned instruction or
section makes `./bin/pan validate` report the selector as stale.

Do not recompute these digests by hand. Run
`./bin/pan governance refresh-digests` after the edit, and
`./bin/pan governance refresh-digests --check` to list stale selectors without
writing. The command recovers an edited instruction's old text from the
policy file at `HEAD`, then from its earlier commits. It moves the selector to
the current instruction of the same policy that clearly matches the old text.
When the match is ambiguous or the old text cannot be found, it refuses, names
the selector and its candidates, and writes nothing. Pin that selector by hand,
then run the command again.
