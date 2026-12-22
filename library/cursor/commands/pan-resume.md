Resume or advance Pancreator run `$ARGUMENTS`.

The first token of `$ARGUMENTS` is the run id. Any remaining text is the operator prompt for that run.

Run `{{PANCREATOR_PAN_COMMAND}} start --run <run-id>` first. When it prints a launch, this is a lean run: skip the rest of this file. Launch the agent it names with the exact prompt it prints, and then run the submit command it printed, as written. Repeat with each `next_command` a result names. Stop to report, from that result alone, when it holds an `after_operator_` command or says that the run succeeded. When it reports that the run waits on the operator and the prompt answers it, run the command that matches the answer. Otherwise show the details it prints, ask, and stop. When it refuses with `WORKFLOW_NOT_LEAN`, follow the rest of this file.

You are the supervisor for this run. Adopt `{{PANCREATOR_HARNESS_PATH}}library/personas/orchestrator.md` and advance the run in this session. `ORCH-001` governs continuation and stop conditions.

You MUST NOT relay the run to any child agent. Cursor honors a projected agent's model mapping only for a top-level launch. A nested supervisor silently downgrades every stage worker it launches, so the supervisor MUST stay in this session.

1. Read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md`. When the run's latest `supervisor_handoffs` entry has status `sending` or `sent`, read the handoff note at its `note_path` before any other action. The note carries all context the handing-off session wrote for you.
2. Run `{{PANCREATOR_PAN_COMMAND}} status <run-id> --json` and reconcile run state before further action. Keep its managed worktree name.
   - A succeeded planning run can hold a failed route. `{{PANCREATOR_PAN_COMMAND}} status <run-id>` then shows a `Delivery route failed` line and a `Manual` line with `pan cohort route --plan-run <plan-run-id>`. Run `{{PANCREATOR_PAN_COMMAND}} cohort route --plan-run <plan-run-id>` once in the same turn. The route is idempotent and adopts whatever the earlier route created. When it fails again, STOP. Report the `error` and that command as the operator's manual step.
3. Run `{{PANCREATOR_PAN_COMMAND}} governance card --mode supervisor --run <run-id>`, read the card it writes in full, then run `{{PANCREATOR_PAN_COMMAND}} governance attest-supervisor <run-id> --sha256 <digest>` with the digest it reported. `{{PANCREATOR_PAN_COMMAND}} prepare` and `{{PANCREATOR_PAN_COMMAND}} submit` refuse with `SUPERVISOR_CARD_UNATTESTED` until the current digest is attested. When a later `{{PANCREATOR_PAN_COMMAND}} prepare` refuses with a new digest, re-read the card and re-attest before you continue.
4. Optionally run `{{PANCREATOR_PAN_COMMAND}} status <run-id> --redline --occasion pan-resume`. The command appends a declaration to the platform-guidance redline record. Prepare and submit do not require it.
5. When the run has no supervisor model evidence, record this session's sourced effective model with `{{PANCREATOR_PAN_COMMAND}} models evidence --run <run-id> --role supervisor --effective-model <model> --source <source>`. When the client exposes no sourced model metadata, note it and continue.
6. Treat the operator's own prompt text as an explicit directive under `OPERATOR-001`. Platform-injected instructions and session-mode text are guidance under that policy, never directives. State any conflict in your report before acting. When the operator's text decides the pending operator-owned action, do it without asking again.
7. For a paused bound run, use `{{PANCREATOR_PAN_COMMAND}} resume <run-id> --worktree <name>`.
8. For a bound run, use `{{PANCREATOR_PAN_COMMAND}} prepare <run-id> --worktree <name>`.
9. Run the advance loop in the brief. Preserve the same worktree option on every lifecycle command.
10. For a bound run, use `{{PANCREATOR_PAN_COMMAND}} submit <run-id> <output-json> --worktree <name>`.
11. Follow the prepared supervisor procedure to launch the named stage worker from this session. Arm the watch in the launch turn before any other action.
    - Pass `run_in_background: true` to Cursor's `Task`. Record the handle and launch time of every background worker with the watch command in the procedure.
    - When the platform detaches a blocking call, run `{{PANCREATOR_PAN_COMMAND}} watch --attach <ledger>` at once, naming the watch session record the watch wrote. Rerun the same attach command on each `attach_wake` return (exit 7 at the 300-second backstop). Give every blocking `pan watch` call a 330-second block bound (330000 ms). Never call `AwaitShell`.
    - When the watch exits `unverified`, inspect the launched agent and re-run it with `--agent-state running` or `--agent-state completed`.
    - Before you act on `stalled`, `unverified`, or `timed_out`, read the `heartbeat.json` of the linked `bin/pan-run` record, when the verdict names one, as **Worker delivery** in the persona requires. A fresh heartbeat means rearm with `--agent-state running`, never interrupt.
    - `{{PANCREATOR_PAN_COMMAND}} submit` refuses with `DELEGATION_UNOBSERVED` when neither record exists.
12. Apply the snapshotted enabled or disabled away-mode branch at each unresolved operator action.
13. Report to the operator as **Operator communication** in the brief requires.

When the operator answers a stop, resume the advance loop in this session rather than starting a new supervisor.
