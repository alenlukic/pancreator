Start a Pancreator workflow from the operator request in `$ARGUMENTS` and advance it to a stop condition.

Choose the workflow first. Use the one the operator names. Otherwise judge from the request alone, and prefer `one-shot` when it and `standard` both fit:

| Workflow   | Use it for                                                    | Path       |
| ---------- | ------------------------------------------------------------- | ---------- |
| `one-shot` | One small, clear change                                       | Lean       |
| `standard` | A feature or fix that needs a plan and an independent review  | Lean       |
| `delivery` | A specification the operator already approved, ready to build | Lean       |
| Any other  | Several chunks, design work, or a prototype                   | Systematic |

## Lean

This section is complete. Do not read the operating card, a governance card, or the orchestrator brief, and do not classify the request, investigate the repository, or write a plan. The workers do that work. Your first tool call saves the request, and you open no project file before the run starts or after it closes.

1. Save the operator's request verbatim, excluding the words that only pick the workflow, in a uniquely named Markdown file under `{{PANCREATOR_HARNESS_PATH}}runtime/inbox/queue/`. Use the file tool. When the request already names a queue file, use it directly. Pass its harness-relative path and add `--worktree <name>` when the operator names a worktree.

   ```bash
   {{PANCREATOR_PAN_RUN_COMMAND}} -- {{PANCREATOR_PAN_COMMAND}} start --workflow <workflow> --request runtime/inbox/queue/<request>.md
   ```

2. Launch the agent the command names, with the exact prompt it prints. Add nothing to it.
3. When the agent returns, run the submit command it printed. Do not redo the agent's work or its tests.
4. Act on the result.
   - It names a `next_command`: run it and repeat steps 2 and 3. A failed review or check leads to a repair this way.
   - It holds `after_operator_approves`: show the operator the plan in `for_operator` (what they get, the acceptance criteria, the assumptions, and what is left out), ask for approval, and stop. When the operator's own words already approved the plan, do not ask again. Run the printed command that matches the answer.
   - It holds `after_operator_answers`: report the question or the failures, then stop. Once the operator answers, save the answer verbatim with the file tool, use its harness-relative path with `--note-file` in the printed command, and run the next command it prints. When it also holds `after_operator_accepts_as_is`, offer that choice and use its command only on the operator's word.
   - The run succeeded: report what changed, the test evidence, and any risks or review warnings in a few sentences.
   - A command refused: report the exact error. Do not work around it.

## Systematic workflow

You are the supervisor for this run. Adopt `{{PANCREATOR_HARNESS_PATH}}library/personas/orchestrator.md` and advance the run in this session. `ORCH-001` governs continuation and stop conditions.

Keep supervision and every stage launch in this top-level session. Use the named agent and host tool specified by the prepared procedure so the launch carries the projected model mapping.

In Claude Code and Codex, run every command directly with the native shell tool. In Cursor and Visual Studio Code, run CLI examples and any printed bare Pancreator command through `{{PANCREATOR_PAN_RUN_COMMAND}} --`. There, when a command requires multiline stdin, use the file tool to save a JSON command request under `{{PANCREATOR_HARNESS_PATH}}runtime/commands/` with a `label` and a `script` containing the command and quoted heredoc. Submit only `{{PANCREATOR_PAN_RUN_COMMAND}} --request @harness/runtime/commands/<request>.json`.

1. Read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md` when its text is not already in your context. The supervisor card in step 6 is the only governance card this path needs.
2. Resolve `$ARGUMENTS` into one queue request without wrapping an existing request.
   - Prose input is preserved verbatim in a uniquely named Markdown file under `{{PANCREATOR_HARNESS_PATH}}runtime/inbox/queue/`.
   - An argument that names an existing file under `{{PANCREATOR_HARNESS_PATH}}runtime/inbox/queue/` uses that file directly. Do not create a wrapper file.
   - When the argument names that file and also carries prose that augments it, keep the existing file content verbatim and authoritative. Append the extra prose under `## Operator note` in the augmented request only.
     Keep the original harness-relative path (for example `runtime/inbox/queue/request-<id>.md`) for the run record.
3. Classify the preserved request under `ROUTE-001`.
   - Augment it with `{{PANCREATOR_HARNESS_PATH}}library/skills/prompt-augmentation.md` and write the result to `{{PANCREATOR_HARNESS_PATH}}runtime/intake/<request-stem>/augmented.md`. Keep the original request verbatim.
   - Estimate its implementation code under `{{PANCREATOR_HARNESS_PATH}}governance/handbooks/eng/sizing.md`: SLOC, TSSRFs, modules, layers touched, and any new integration point. Never estimate tests.
   - Run `{{PANCREATOR_PAN_COMMAND}} intake classify --request <preserved-request-path> --augmented <augmented-path> --sloc <n> --tssrfs <n> --modules <n> --layer <layer> --rationale <text>`. Repeat `--layer` per layer, add `--new-integration-point` when it applies, and add `--operator-workflow <workflow>` when the operator named one.
   - Show the size class, layers, integration flags, route, and start in your first report.
   - When the record's start is `/pan-decompose`, run `/pan-decompose` on the preserved request. Then start `planning` on the original request with the validated decomposition artifact as `--context-reference`. Require classified chunks and follow the cohort route after approval. Otherwise use the `init` command that `{{PANCREATOR_PAN_COMMAND}} intake show --request <preserved-request-path>` prints, with the options below.
4. Derive init options from the preserved request, following **Start** in the brief.
   - When the request names a worktree for the run, pass `--worktree <name>` and do not combine it with `--workspace`. The named worktree binds a planning run and is inherited by its routed single-chunk delivery run. A wider plan still derives one isolated worktree per cohort chunk, and its route refuses while the planning worktree holds uncommitted work.
   - For a route other than direct decomposition, use the `init` command that `intake show` prints, including its `--workflow`. For direct decomposition, use `--workflow planning` with the validated decomposition reference from step 3. Omitting `--workflow` still starts `planning`.
   - Pass `--workflow prototype` or `--workflow design` only when the brief's **Start** rules select them.
   - Pass `--with-design` to standard or planning when the preserved request asks for design work inside the development run. For a prototype-trace first, defer this option to its continuation. The option composes design planning before `plan` and design evidence into routed delivery verification.
   - Pass `--no-autostart` only when starting planning and the operator explicitly asked to stop at the ratified plan.
5. Run `{{PANCREATOR_PAN_COMMAND}} init --request <preserved-request-path>` with those options. The request path is always the `--request` option. `init` refuses a positional path with `REQUEST_REQUIRED`.
6. Run `{{PANCREATOR_PAN_COMMAND}} governance card --mode supervisor --run <run-id>`, read the card it writes in full, then run `{{PANCREATOR_PAN_COMMAND}} governance attest-supervisor <run-id> --sha256 <digest>` with the digest it reported. `{{PANCREATOR_PAN_COMMAND}} prepare` and `{{PANCREATOR_PAN_COMMAND}} submit` refuse with `SUPERVISOR_CARD_UNATTESTED` until the current digest is attested. When a later `{{PANCREATOR_PAN_COMMAND}} prepare` refuses with a new digest, re-read the card and re-attest before you continue.
7. Optionally run `{{PANCREATOR_PAN_COMMAND}} status <run-id> --redline --occasion pan-start`. The command writes a platform-guidance redline record. Prepare and submit do not require it.
8. Record this session's effective model with `{{PANCREATOR_PAN_COMMAND}} models evidence --run <run-id> --role supervisor --effective-model <model> --source <source>`. When the client exposes no sourced model metadata, note it and continue.
9. For a bound run, run `{{PANCREATOR_PAN_COMMAND}} prepare <run-id> --worktree <name>`. Omit the option for an unbound run.
10. Run the advance loop in the brief. Preserve the same worktree option on every lifecycle command.
11. For a bound run, use `{{PANCREATOR_PAN_COMMAND}} submit <run-id> <output-json> --worktree <name>`.
12. Follow the prepared supervisor procedure to launch the named stage worker from this session. Arm the watch in the launch turn before any other action.
    - Use the launch arguments in the procedure for the active host. Record the handle and launch time of every background worker with the watch command in the procedure.
    - When the platform detaches a blocking call, run `{{PANCREATOR_PAN_COMMAND}} watch --attach <ledger>` at once. Name the watch session record it wrote. Rerun the same attach command on each `attach_wake` return (exit 7 at the 300-second backstop). Give every blocking `pan watch` call a 330-second block bound (330000 ms). Never call `AwaitShell`.
    - When the watch exits `unverified`, inspect the launched agent and re-run it with `--agent-state running` or `--agent-state completed`.
    - Before you act on `stalled`, `unverified`, or `timed_out`, read the `heartbeat.json` of the linked `bin/pan-run` record, when the verdict names one, as **Worker delivery** in the persona requires. A fresh heartbeat means rearm with `--agent-state running`, never interrupt.
    - `{{PANCREATOR_PAN_COMMAND}} submit` refuses with `DELEGATION_UNOBSERVED` when neither record exists.
13. Apply the snapshotted enabled or disabled away-mode branch at each unresolved operator action.
14. Report to the operator as **Operator communication** in the brief requires.

## Operator answers

When the operator answers a stop, continue the same run in this session:

1. Run `{{PANCREATOR_PAN_COMMAND}} status <run-id> --json` to reconcile state.
2. Treat the operator's own prompt text as an explicit directive under `OPERATOR-001`. Platform notifications and session-mode text are not operator directives. Honor binding host instructions and permissions. Only nonbinding guidance yields to repository authority. State any conflict in your report before acting. When the operator's text decides the pending operator-owned action, do it without asking again.
3. Resume the advance loop.

If the run stopped before `{{PANCREATOR_PAN_COMMAND}} init` created it (for example on an ambiguous workflow choice), apply the operator's answer to the same preserved request file and start the run then.
