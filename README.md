# Pancreator

Pancreator is a workflow harness that helps teams use Cursor, VS Code with GitHub Copilot, Codex, or Claude Code as an engineering workflow. It brings structure, repeatability, and operator control to planning, implementation, review, QA, and release preparation without asking you to leave your repository.

It is built for teams that want faster agent-assisted delivery without turning approvals, validation, or release decisions into a black box.

## Why Pancreator

- Keep a human operator in control of high-impact decisions.
- Give agents durable repository context before they start changing code.
- Separate planning, implementation, review, and QA so one agent is not grading its own work.
- Resume work cleanly when a task spans multiple turns, sessions, or handoffs.
- Carry the material context from one agent conversation into another as a copyable handoff.
- Bring the same governed workflow into other repositories with an embedded install.

## What It Does

Pancreator adds a set of commands, supporting agents, and repository-aware workflow tools that help you:

- turn broad requests into scoped, reviewable work;
- run implementation through explicit validation and QA gates;
- audit suspicious Pancreator runs, including worker transcripts, into root-cause self-development intake;
- prepare release notes and version metadata with the operator still owning the release action;
- generate durable repository orientation docs so future agent work starts with better context;
- analyze Cursor token volume and cost in a compact Canvas report;
- render structured, project-themed operator briefs as portable semantic HTML when requested.

## Requirements

- Node.js 22 or newer
- Git
- Cursor with project commands and subagents enabled, VS Code with GitHub
  Copilot agent mode, Codex, Claude Code, or any combination
- Optional MCP servers configured in Cursor for teams that want them
- Optional external stage executors, each needed only when the active persona
  mapping routes a persona to one: the Claude Code CLI for `claude-code:`, an
  `OPENAI_API_KEY` for `openai:`, and the GitHub Copilot CLI 1.0.88 or later
  for `copilot:`
- Optional `CURSOR_SESSION_TOKEN` for personal `/pan-spend` reports, or
  `CURSOR_ADMIN_API_KEY` with `admin:*` scope for team reports; either
  credential may live in the process environment or repository `.env`

## Quick Start In Cursor

1. Sync the local Cursor projection:

   ```sh
   ./bin/pan models --sync
   ```

2. Open or reload the repository in Cursor, then validate the setup:

   ```sh
   /pan-validate
   ```

3. Build repository orientation and the project-specific operator brief system:

   ```sh
   /pan-build-docs
   /pan-build-briefs
   ```

4. Choose the workflow that matches the job:

   - Use `/pan-start <request>` for normal work. A small change runs as `one-shot`. A feature runs as `standard`: a plan you approve, then implementation, an independent review, and a repair when the review fails. Work that needs several chunks goes through `planning`, whose approved plan starts the delivery.
   - Use `/pan-repair <problem-or-artifact>` when Pancreator itself may have failed or missed governance.
   - Use `/pan-summarize-context` before continuing the work in a fresh agent conversation.
   - Use `/pan-spotfix <request>` for an explicitly small, bounded change.
   - Use `/pan-release` to complete local release preparation through final PR copy.

5. Continue the run with `/pan-resume <run-id> [prompt]` whenever Pancreator pauses for the next operator decision. Both commands adopt the supervisor brief and advance the workflow directly in the operator's session.

Workflow runs suppress stage briefs by default. Self-development ship always
creates final PR copy after local release commits. Pass
`--operator-artifacts` to `pan init` for all stages or to `pan prepare` for the
current stage. Use `pan briefs generate --run <run-id> [--stage <slug>]` after
submission to create validated HTML from retained stage records.

## Use In VS Code

1. The source checkout enables both editors and ships Copilot model profiles. In an installation that enables only Cursor, add `vscode` to the `hosts` list in `config.json` (or `config_overrides.json` to keep it local):

   ```json
   { "hosts": ["cursor", "vscode"] }
   ```

2. Choose `balanced`, `advanced`, or `ultra` with `active_config`. Model aliases include the Copilot executor, provider, and effort, for example `copilot:claude-opus-5-5[provider=anthropic,effort=high]`. Set `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` in the environment or repository `.env`, then project the skills, agents, instructions, and hooks:

   ```sh
   ./bin/pan models --sync
   ```

3. In the VS Code Copilot Agent Host, select the `pan-supervisor` agent, then run `/pan-start <request>` or `/pan-resume <run-id>`.

4. Optionally install the captured VS Code customizations yourself. The same command ships in embedded installations:

   ```bash
   ./bin/vscode-customizations --check
   ./bin/vscode-customizations --apply
   ```

   This bundles the provider sections in the model picker, stale BYOK registration recovery, default model resolution, Luna High effort, and Pancreator governance patches and settings. It changes the selected VS Code app and existing user profiles across all workspaces. Installation and projection never apply it automatically. See [optional VS Code customizations](docs/embedded-installation.md#optional-vs-code-customizations) for restore, version checks, and signature risks.

Remove `vscode` from `hosts` and sync again to remove those files. See [Choose editor hosts](docs/operator-guide.md#choose-editor-hosts) for the surfaces and the known limits.

## Use In Codex

1. Switch this installation to Codex:

   ```sh
   ./bin/pan host codex
   ```

   From an embedded target, use `./.pancreator/bin/pan host codex`.

2. Open the workspace in Codex. Review projected hooks with `/hooks`. Start a run with `$pan-start <request>` or `$pan-resume <run-id>`.

3. Switch back with `./bin/pan host cursor` or `./bin/pan host vscode`. Reopen that client before resuming a run that recorded its executor there.

See [Choose editor hosts](docs/operator-guide.md#choose-editor-hosts) for the projected surfaces.

## Use In Claude Code

1. Switch this installation to Claude Code:

   ```sh
   ./bin/pan host claude
   ```

   From an embedded target, use `./.pancreator/bin/pan host claude`.

2. Open the workspace in Claude Code and accept the workspace trust prompt. Review projected hooks with `/hooks`. Start a run with `/pan-start <request>` or `/pan-resume <run-id>`.

3. Switch back with `./bin/pan host <host>`. Reopen that client before resuming a run that recorded its executor there.

The `claude` host launches workers as subagents of your session. The separate `claude-code:` executor starts the Claude Code CLI from another host.

## Install Into Another Repository

Use Pancreator from this source checkout to install the workflow harness into a target repository:

```sh
./bin/install --target /path/to/your-project
cd /path/to/your-project
./.pancreator/bin/pan doctor
./.pancreator/bin/pan validate
```

Pancreator installs into `.pancreator/` and projects its commands and agents for each enabled host into the target repository, so the workflow travels with the codebase you actually want to manage.

For indexed release updates:

```sh
./bin/update --target /path/to/your-project
```

## Common Entry Points

- `/pan-start`: start the workflow that fits a new request
- `/pan-repair`: audit a harness problem or workflow run and write a transcript-aware self-development intake
- `/pan-build-docs`: generate or refresh repository orientation for future agent work
- `/pan-build-briefs`: generate or refresh project brief semantics and design tokens
- `/pan-map [map name | what to draw]`: refresh or create an interactive architecture map of the codebase
- `/pan-summarize-context`: emit a copyable Markdown handoff for a fresh agent conversation
- `/pan-cleanup`: report and apply configured retention to harness runtime state and finished worktrees
- `/pan-spend [--days <1..365>]`: render Cursor token volume, cost, and Pancreator attribution in Canvas
- `/pan-cost [--days <1..365>]`: render and open the combined cost of every synced instance, including the Cursor fee, in Canvas
- `/pan-release`: checkpoint, rebase, finalize local release commits, and write PR copy
- `/pan-write-pr [base-branch]`: draft a pull request description from the current branch

## Learn More

- [`docs/operator-guide.md`](docs/operator-guide.md) for day-to-day operation and remediation
- [`docs/operator-brief-system.md`](docs/operator-brief-system.md) for brief composition, semantics, rendering, and theming
- [`docs/embedded-installation.md`](docs/embedded-installation.md) for installation boundaries and update behavior
- [`docs/workflow-authoring.md`](docs/workflow-authoring.md) for defining or extending workflows
- [`utilities/README.md`](utilities/README.md) for standalone tools, including an interactive map of the workflow engine
- [`CHANGELOG.md`](CHANGELOG.md) for release history

## Execution environments and admin console

Run `./bin/pan host` to see the enabled hosts. Use `./bin/pan host codex`,
`./bin/pan host cursor`, `./bin/pan host vscode`, or `./bin/pan host claude` to
select a host for this installation. From an embedded target, use `./.pancreator/bin/pan host`.
Open the workspace in the selected client to pick up its agents and skills.
In Codex, review the projected hooks with `/hooks` and invoke command skills with
`$pan-start` or `$pan-resume`. New runs dispatch their stage and evidence workers in the selected client.
The switch records `model_config.execution_host` in local overrides. A persona
already mapped to that client keeps its mapping. Other personas inherit the
new client's model. Their original mappings remain available when switching
back. Existing runs retain their recorded executor and model. Reopen their
original client and switch back before resuming a run.

From the harness directory, run `npm ci --prefix admin` and
`npm start --prefix admin`. Open http://127.0.0.1:4311. The local console
offers run status, operator inbox, installation checks and host switching.
Set `ADMIN_PORT` to choose another port.
