# v11 foreground goals — operator reference

The installed `pan goal` interface uses the versioned goal journal. `/pan-goal <request>` is the corresponding foreground host instruction; existing `/pan-start`, `/pan-resume`, `pan init`, `pan status`, `pan decide` and `pan watch` still use their original engine. This is not a release or a grant of new permissions. Do not switch a live run to another engine.

## Common commands

From the resolved installation, use `./bin/pan` (or the executable for your target installation). Forward the same `--worktree <name>` to every goal command if selected. This selects an existing worktree. `pan worktree resolve <name>` creates one first when none has that name, and `/pan-goal` runs it for you. The CLI emits JSON even without `--json`.

| Command                                               | Purpose / parameters                                                                                                                                                               |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/pan-goal <request>`                                 | Start a new foreground goal in a host with the installed command projection.                                                                                                       |
| `/pan-goal status <id>`                               | Recover the journal view and current proof.                                                                                                                                        |
| `/pan-goal resume <id>`                               | Continue the existing goal in the foreground; paused goals require the operator-directed resume transition.                                                                        |
| `pan goal start <id> --request <path or ->`           | Start from the request alone. Paths stay open, existing changes are allowed, and the result reports what changed.                                                                  |
| `pan goal finish <id> --note <report>`                | Verify, then accept when proof is complete and no blocking check remains. Nonzero means the goal stays open.                                                                       |
| `pan goal start <id> --spec <path>`                   | Reserve a clean workspace, bind the request and proof. `id`: 1–128 alphanumeric, underscore or hyphen characters, starting alphanumeric. `path`: installation-relative JSON input. |
| `pan goal status <id>`                                | Inspect state, revision, scope, criteria, obligations and current assessment. Read-only.                                                                                           |
| `pan goal verify <id> --revision <n>`                 | Execute configured check profiles and file observations. Nonzero means proof remains incomplete or execution failed.                                                               |
| `pan goal accept <id> --revision <n> --note <reason>` | Record completion only if current criterion proof is complete. No release or commit.                                                                                               |
| `pan goal pause <id> --revision <n> --note <reason>`  | Operator-directed pause; keep workspace reservation.                                                                                                                               |
| `pan goal resume <id> --revision <n> --note <reason>` | Resume a paused goal. For a still-active interrupted session, inspect status and continue only after reconciling owners.                                                           |
| `pan goal cancel <id> --revision <n> --note <reason>` | Close an active/paused goal without claiming success. Does not revert edits.                                                                                                       |

`--revision` is the latest returned **journal** revision, not a Git SHA. It is optional. A command without it acts on the current revision, and a command with it rejects a stale one. `--note-file <installation-relative-path>` is an alternative to `--note`. `--worktree <name>` and `--json` are optional for each goal command. Never hand-edit goal state. When the workspace directory of a goal no longer exists, only `goal status` and `goal cancel` still work, and an open run whose directory is gone does not block a goal elsewhere. An interrupted admission/check may retain `direct-<workspace-hash>.lock` under the installation state root. Do not clear it until actual writers and their effects have been reconciled by the operator. A lock is not proof that no worker exists. Existing checks must be trusted foreground commands, not commands that intentionally detach background writers or use external side effects.

## Open and fixed scope

A `--request` goal suits ordinary work. It records the request, runs each configured `configuration`, `static`, and `fast` profile at the finish, and lists the changed paths. `review_notes` names changed tests, changed check or package definitions, and files that already held changes at the start. When no profile is configured, or a criterion has no check, the proof is the session's own report. The journal labels that evidence `session-report`.

For known or suspected pre-existing test failures, run `pan goal verify <id>` after setup and before edits. Include the worktree option where applicable. For ordinary goals, the runner compares failing tests against the same profile on the opening revision and workspace fingerprint. A later retry cannot establish that baseline. New or worsened diagnostics block completion.

Ordinary goals report excluded failures as `warning` with the reason, receipt and failed commands. These include unchanged test failures, formatting-only Prettier output, recognized stylistic ESLint rules, and the file-length and communications brevity policies. A warning supplies no positive evidence. When all checks for a criterion are advisory, finish records the session report as its proof. Address any warning that is itself part of the request. Mixed failures, unknown diagnostics, invalid evidence, unsettled commands and fixed-scope proof requirements remain blocking.

When a check does not pass, inspect `reason` for evidence gaps and `failed_commands` for exit codes and output tails. The receipt holds the captured output.

On POSIX, foreground checks allow up to 250 ms within the profile deadline for helpers to exit after their shell. If the group still exists or its exit cannot be confirmed, even a zero exit code leaves a gap. The report flags `process_group_unsettled` and includes the observed `process_group_id` when available. The ID can be reused. The operator must reconcile any remaining writers and their effects before clearing the retained lock.

`goal start` reports missing `worktrees.readiness_paths` and the worktree setup commands in `workspace_setup`. Without declared readiness paths, it also looks for missing dependency directories such as `client/node_modules` by comparing with the target checkout. Run the reported commands in the worktree before you finish the goal.

A `--spec` goal enforces an exact scope, as the rest of this page describes. Use it when the operator wants the harness to refuse any other change.

## Example specification

Save in the installation runtime directory, not tracked target source. Adapt `fast` to an existing profile for the selected workspace; do not define a weaker check for this goal.

```json
{
  "request": "Correct the total in the example to 2.",
  "constraints": ["Do not weaken existing tests."],
  "criteria": [
    {
      "id": "C1",
      "description": "The example total is 2",
      "source": "operator request",
      "inferred": false
    }
  ],
  "paths": ["example.js"],
  "proof": [
    {
      "criterionId": "C1",
      "profiles": ["fast"],
      "file": { "path": "example.js", "contains": "result = 2" }
    }
  ]
}
```

`paths` is an exact scope, not a glob. `proof` maps each criterion to configured profiles and/or a regular-file text observation. Configured `configuration`, `static`, and `fast` checks are retained when available. A substring observation is useful only for a criterion it actually proves. It cannot establish independent review, semantic correctness or performance by itself. A green shell containing failing TAP output, truncated output, incomplete coverage, wrong root, stale input, changed config, or unsettled process group cannot prove acceptance. Actual receipts are stored beside the goal journal. Recheck after edits; do not infer completion from stale status.

## Compatibility and limits

This change makes a direct foreground goal usable without a model adapter. Host access and all target instructions remain binding. A foreground goal MAY launch ad-hoc subagents for auxiliary work. It MUST track them on its to-do list and check in when they do not return a status. It does not qualify live workflow workers, temporary roles, arbitrary new model pools, or prescribed v11 workflow adapters. Use the existing workflow commands when those are required. In a `--spec` goal, existing test/check changes detected in scope require an independent review route; repository-specific test discovery and review triggers must also be respected. Do not use the direct route to avoid mandatory review. Admission prevents new harness runs from acquiring the same reserved workspace, not arbitrary external programs or another installation sharing that workspace. No new remote authority is granted.
