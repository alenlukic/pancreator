# Write a stage output

Use when completing any worker stage and producing its declared JSON output.

## Principle

The stage output is a validated machine contract. The operator-facing narrative
is authored as brief JSON and rendered to self-contained HTML.
The stage output references both while carrying the structured fields the
harness checks.

## Steps

1. Start from `library/templates/stage-output.example.json` and keep the
   invocation ID exactly as the card states.
   Planning workers fill the scaffold preparation already created. They use
   file tools and draft parent digests as `harness-pending`. Validation and
   submission finalize only declared reference metadata after merge patches.
   Other workers retain their card's scaffold automation requirement.
2. Follow the card's `output.operator_brief` contract. When it exists, author
   schema-valid brief JSON at its `source_path` and do not run the renderer.
3. Create each extra evidence artifact before referencing it. Markdown
   is permitted only for execution-contract exceptions such as
   invocation/delegation records, PR copy, or legacy artifacts.
4. Fill every rubric criterion with a result, concrete evidence, and an
   explanation of why the evidence is enough.
   Use `pending_harness` for shell criteria in the resolved invocation rubric.
   Those checks belong to the harness. Selected tests do not prove a gate
   profile passed.

   Leave worker judgments as `pass`, `fail`, or
   `not_applicable` with their evidence. Never submit `unevaluated`.

   Validation checks eligibility before gates run. Submission records each gate
   in the task record's `evaluation.deterministic` and retains the original
   claims in `evaluation.self` and the stage history's `self_criteria`.
   Missing results and unauthorized skips cannot settle pending checks.
   Explicitly disabled gates retain their disabled evidence.

5. Populate every required `data` field with the declared type.
6. State risks and unknowns honestly. An empty list means you checked, not that
   you skipped.
7. When the output carries `invocation_attestation`, the scaffold prefills the
   identity fields and status `pending`.
   Change the status to `read` after you read the complete contract, or to
   `reference_failed` with the concrete error and result `blocked`.
   Submission rejects `pending`.
8. Do not transcribe per-section or per-guidance digest tables into the
   attestation — the single `contract_sha256` is the whole requirement.
   Do not recompute any digest. The harness wrote each digest with the card
   and checks it at submission.

   Read every referenced guidance selection the card lists from its source
   file. Read the exact selected bytes from the invocation JSON snapshot only
   when the source file is absent or unreadable.

9. On a retry, you may submit a revision rather than the whole document.
   A revision is a JSON file of the form
   `{ "revises": "<prior-invocation-id>", "patch": { ... } }`, where `patch` is
   an RFC 7386 JSON merge patch over the prior output (objects merge
   recursively, arrays replace whole, `null` deletes).
10. The patch has to set `invocation_id` and `invocation_attestation` to the
    current card's values.
    The harness applies the patch and validates the merged document.
    Keep everything you were not asked to change.
11. `CONTRACT-001`: a worker MUST write its stage output after its last edit to
    every claimed path. An edit to a claimed path after the output write makes
    that output stale. Coverage:
    `tests/integration/validators-stage-validators-claims.test.ts::a claimed path modified after the output fails, and an ordered one passes`.

The harness rerenders the declared brief source during submission. A missing or
invalid source, a non-HTML primary artifact, or artifact paths that differ from
the invocation contract fail the stage.

## Quality bar

- The summary is concise and operator-first: outcome, blockers, evidence
  pointers, next action. Raw logs belong in evidence files, not the summary.
- The HTML brief begins with an executive summary and follows the profile
  headings required by the active stage.
- Set `result` to `blocked` only when you genuinely cannot proceed, and say why.
- Never claim a hard criterion passed without evidence the harness or a
  supervisor could verify.
