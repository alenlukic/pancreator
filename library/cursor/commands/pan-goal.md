Carry out `$ARGUMENTS` as a goal in this session. The journal keeps the request and the check results, so the work survives a restart.

This file is complete for an ordinary goal. Do not read the operating card or a governance card first. Read the target repository's own instructions for the files you edit.

## Run a goal

1. Start it before you read or edit any project file. The goal reports what changed from this point on, so work done earlier is lost to it. Choose a short id and use the file tool to save the operator's request verbatim in a uniquely named Markdown file under `{{PANCREATOR_HARNESS_PATH}}runtime/inbox/queue/`.

   ```bash
   {{PANCREATOR_PAN_RUN_COMMAND}} -- {{PANCREATOR_PAN_COMMAND}} goal start <id> --request runtime/inbox/queue/<request>.md
   ```

   The request carries its own acceptance criteria, so do not restate them. The workspace may already hold other changes. Leave them alone.

   When the operator names a worktree, run `{{PANCREATOR_PAN_RUN_COMMAND}} -- {{PANCREATOR_PAN_COMMAND}} worktree resolve <name> --json` first. It creates the worktree when none has that name, and reports its path. Do the work there, and name the worktree on every goal command. Use `goal start <id> --request runtime/inbox/queue/<request>.md --worktree <name>` to start and `goal finish <id> --worktree <name> --note-file runtime/inbox/queue/<report>.md` to finish. When the start output has `workspace_setup`, the worktree lacks each path in `missing`. Run `commands` in the worktree before you finish, because the checks need them.

2. If tests are known or suspected to fail already, run `{{PANCREATOR_PAN_COMMAND}} goal verify <id>` before editing. Include `--worktree <name>` for a named worktree. This records a comparison on the opening tree. Inspect failures and follow the process-group rule in step 4. Continue the work after a settled baseline failure.

   Do the work in this session. Make the smallest coherent change that delivers the request, and test it. Edit whatever files the work needs. Make ordinary judgment calls yourself. Ask only when the request is ambiguous in a way that changes the result, or when an action is destructive or hard to reverse.

3. Use the file tool to save your report under `{{PANCREATOR_HARNESS_PATH}}runtime/inbox/queue/`. Pass its harness-relative path to the printed finish command with `--note-file`. The report states what you delivered and how you tested it. The command runs the configured checks and closes the goal when the evidence covers the request and no blocking check remains.
4. Check `result` and read `reason` for any gap. A command in `failed_commands` can exit zero while its process group is still running. When `process_group_unsettled` appears, report the command, group ID if available, and retained workspace lock. Leave the goal open. The operator must reconcile remaining writers and their effects before clearing a lock. Do not remove it yourself.
   Ordinary goals exclude verified pre-existing test failures and non-consequential formatting, lint and presentation policy diagnostics from acceptance blockers. Report each `warning`, its reason and receipt. A warning does not prove the work succeeded. If the request itself concerns the warning, fix it and verify the requested outcome.

   Inspect the exit code and output tail in `failed_commands`. Keep working on new or worsened failures, missing proof and consequential issues. Preserve security, functional correctness and explicit operator requirements. Repair bounded blockers and finish again when you have new evidence. A retry count alone is no reason to stop. If no authorized action can resolve a blocker, leave the goal open and explain what remains.

5. Report what changed, the check results, each entry in `review_notes`, and any known gap. An open goal reserves the workspace, so say so when one stays open.

Finishing a goal does not authorize a commit, push, publication, or release. Do not edit the journal.

## Other requests

In Claude Code and Codex, run every goal command directly with the native shell tool. In Cursor and Visual Studio Code, run it through `{{PANCREATOR_PAN_RUN_COMMAND}} --`. There, for a multiline argument that needs stdin, put the command and a quoted heredoc in the `script` field of a JSON request with a `label` under `{{PANCREATOR_HARNESS_PATH}}runtime/commands/`. Submit only `{{PANCREATOR_PAN_RUN_COMMAND}} --request @harness/runtime/commands/<request>.json`.

- `status <id>`: run `{{PANCREATOR_PAN_COMMAND}} goal status <id> --worktree <name>`, report it, and change nothing. Omit the worktree option when the goal has none.
- `resume <id>`: read the status first. When the goal is paused, run `{{PANCREATOR_PAN_COMMAND}} goal resume <id> --worktree <name> --note <reason>`. Then continue at step 2. Do not continue a canceled or accepted goal.
- When the operator asks to pause or cancel, run `goal pause <id>` or `goal cancel <id>` with `--worktree <name> --note <reason>`. Canceling does not undo any edit. Omit the worktree option on all commands for a goal without one.

## Subagents

Ad-hoc subagents are fine for auxiliary work such as exploration or debugging. Launch each in the background, omit `model`, and keep it on your to-do list. If one does not report, check in as a matter of course. Do not hand a subagent a `pan goal` command or a journal edit, and do not start a workflow run in the reserved workspace.

## Goals with a fixed scope

Use this only when the operator asks for exact paths, or for proof per criterion.

1. Run `{{PANCREATOR_PAN_RUN_COMMAND}} -- {{PANCREATOR_PAN_COMMAND}} governance card --mode goal --worktree <name>` and read the returned `card_absolute_path`.
2. Write a JSON specification in the installation's runtime directory with `request`, `constraints`, `criteria`, `paths`, and `proof`, as `docs/v11-foreground-operator.md` shows. Start it with `{{PANCREATOR_PAN_COMMAND}} goal start <id> --spec <path> --worktree <name>`. Omit the worktree option when the operator selected none.
3. This form needs a clean workspace. It refuses a change outside `paths` and a change to an existing test or check, because those need independent review. Do not weaken a check to pass.
