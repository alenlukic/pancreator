Carry out `$ARGUMENTS` as a goal in this session. The journal keeps the request and the check results, so the work survives a restart.

This file is complete for an ordinary goal. Do not read the operating card or a governance card first. Read the target repository's own instructions for the files you edit.

## Run a goal

1. Start it before you read or edit any project file. The goal reports what changed from this point on, so work done earlier is lost to it. Choose a short id. Pass the operator's request verbatim.

   ```bash
   {{PANCREATOR_PAN_COMMAND}} goal start <id> --request - <<'REQUEST'
   <the operator's request>
   REQUEST
   ```

   The request carries its own acceptance criteria, so do not restate them. When the operator selected an existing worktree, name it on every goal command, as in `goal start <id> --request - --worktree <name>` and `goal finish <id> --note - --worktree <name>`. The workspace may already hold other changes. Leave them alone.

2. Do the work in this session. Make the smallest coherent change that delivers the request, and test it. Edit whatever files the work needs. Make ordinary judgment calls yourself. Ask only when the request is ambiguous in a way that changes the result, or when an action is destructive or hard to reverse.
3. Finish it with the command `goal start` printed. It runs the repository's configured checks once and closes the goal when they pass. Your note states what you delivered and how you tested it.
4. When a check fails because of your change, fix it and finish again. When it fails for another reason, or still fails after three attempts, stop and leave the goal open. Report the failure and its cause.
5. Report what changed, the check results, each entry in `review_notes`, and any known gap. An open goal reserves the workspace, so say so when one stays open.

Finishing a goal does not authorize a commit, push, publication, or release. Do not edit the journal.

## Other requests

- `status <id>`: run `{{PANCREATOR_PAN_COMMAND}} goal status <id> --worktree <name>`, report it, and change nothing. Omit the worktree option when the goal has none.
- `resume <id>`: read the status first. When the goal is paused, run `{{PANCREATOR_PAN_COMMAND}} goal resume <id> --note <reason>`. Then continue at step 2. Do not continue a canceled or accepted goal.
- The operator asks to pause or cancel: run `goal pause` or `goal cancel` with `--note <reason>`. Canceling does not undo any edit.

## Subagents

Ad-hoc subagents are fine for auxiliary work such as exploration or debugging. Launch each in the background, omit `model`, and keep it on your to-do list. If one does not report, check in as a matter of course. Do not hand a subagent a `pan goal` command or a journal edit, and do not start a workflow run in the reserved workspace.

## Goals with a fixed scope

Use this only when the operator asks for exact paths, or for proof per criterion.

1. Run `{{PANCREATOR_PAN_RUN_COMMAND}} -- {{PANCREATOR_PAN_COMMAND}} governance card --mode goal --worktree <name>` and read the returned `card_absolute_path`.
2. Write a JSON specification in the installation's runtime directory with `request`, `constraints`, `criteria`, `paths`, and `proof`, as `docs/v11-foreground-operator.md` shows. Start it with `{{PANCREATOR_PAN_COMMAND}} goal start <id> --spec <path> --worktree <name>`. Omit the worktree option when the operator selected none.
3. This form needs a clean workspace. It refuses a change outside `paths` and a change to an existing test or check, because those need independent review. Do not weaken a check to pass.
