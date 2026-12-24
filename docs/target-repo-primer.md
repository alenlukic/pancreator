# Target repository primer

<!-- pancreator-primer-status: ready -->
<!-- generated-at: 2026-12-17T20:18:00Z -->
<!-- source-head: 4049dd55a170519364cf499e1bb77f874664e26b -->

**Freshness:** `pan validate` and `pan doctor` report when this primer's `source-head` differs from the checkout; run `/pan-build-docs` to refresh it.

## Summary

This checkout is the Pancreator self-development source (`config.json.installation_mode: self_development`, version `10.36.0`). Cursor, VS Code, Codex, or Claude Code supplies the agent environment. Pancreator's Node.js CLI records decisions, validates work and controls workflow transitions. Foreground goals use a separate journal. Read the governance card and `AGENTS.md` for operating rules. Browser inspection follows `BROWSER-001`.

## Administrative commands

### Install

- Use Git, Node.js 22 or newer and `npm ci` at the repository root. The prepare script configures `.githooks/`. Managed worktrees also build via `config.json` → `worktrees.setup`.
- Run `./bin/pan models --sync` after model mapping changes. For an external target, see `docs/embedded-installation.md` and `./bin/install --target <path>`.

### Build

- `npm run build` uses `bin/run-built` to compile strict TypeScript into `dist/`. `npm run typecheck` checks without emitting files.
- `npm run check` runs build, lint and validation in order. `bin/lint` reuses a fresh build for type checking and checks formatting and shell scripts.

### Test

- `fast`: `npm test` runs compiled unit and regression tests. `npm run test:integration` runs the integration lane separately.
- `secondary`: `npm run test:secondary` runs installer tests; `./bin/install --smoke` exercises installation.
- `full`: `npm run check`, `npm run test:coverage`, then `./bin/install --smoke`. Coverage runs all four lanes and requires 80% lines, 80% functions and 70% branches in `dist/src/lib/**`.
- `./bin/pan tests impacted` selects affected unit and regression tests. `impacted-integration` selects integration tests against `pan-dev`. `impacted-release` explicitly selects all three lanes and excludes release metadata. A selected run does not prove full coverage.

### Other

- `./bin/pan doctor` diagnoses setup. `./bin/pan repository-check validate --json` checks profile configuration. `configuration` runs `npm run validate`; `static` runs `npm run lint`.
- In Cursor and VS Code, use `bin/pan-run` for agent commands as specified in `AGENTS.md`. Observe asynchronous commands through `pan watch`. For verbose test output see `docs/output-verbosity.md`.

## Architecture

```mermaid
flowchart TD
  Host[Operator session] --> CLI[bin/pan and src/cli.ts]
  CLI --> Runs[Workflow engine]
  Inputs[Workflow definitions, policies and configuration] --> Snapshot[Run snapshot]
  Snapshot --> Runs
  Runs --> Workers[Stage invocations]
  Workers --> Gates[Validation and repository checks]
  Gates --> Runs
  Runs --> Records[Run state and evidence]
  CLI --> Goals[Foreground goals]
  Goals --> Journal[Versioned criteria and proof]
```

The engine evaluates submissions against the recorded invocation and configuration snapshot. It checks workspace changes against the invocation baseline. See `docs/runtime-protocol.md`, `docs/lifecycle-isolation.md` and `docs/scope-custody.md`.

## Project structure

- `bin/` contains launchers, build and test wrappers, and installers. `src/cli/` handles commands; `src/lib/` implements the engine, goals, checks and validators.
- `library/` holds workflows, personas, skills, templates and host commands. `governance/` holds policies, registries and handbooks. See `docs/workflow-authoring.md` and `docs/validation-framework.md`.
- `runtime/` holds local state, logs and evidence. `worktrees/` isolates checkouts. `tests/` contains TypeScript tests; `evals/` holds separate scenarios and fixtures (`docs/evals.md`).
- `services/spend-sync/` has its own dependencies. `release/index.json` maps versions to payload commits.
- `utilities/` holds standalone tools that no workflow uses. `utilities/interactive-architecture/` draws software as a zoomable diagram, including this repository's workflow engine, and `/pan-map` creates and refreshes those maps. See `utilities/README.md`.

## Public interfaces

- `/pan-start` and `/pan-resume` supervise workflows. Use `./bin/pan` for lifecycle operations. `src/lib/pan-command-grammar.ts` defines CLI usage; `docs/operator-guide.md` covers operation.
- `/pan-goal` and `pan goal` manage foreground goals. Verification records evidence; acceptance requires current proof. Continue with the same worktree and engine (`docs/v11-foreground-operator.md`).
- `runtime/repository-checks.json` defines workspace setup and verification commands. The `trace` profile runs the test named by `PANCREATOR_TRACE_TEST_FILE`.

## Gotchas

- `package.json` pins pnpm 11.6.0, but the operator's profiles, installer and worktree setup use npm. Keep the configured npm entrypoints. The fast wall metric is advisory; coverage's 300000 ms test timeout is not a profile deadline.
- The verification note in `config.json` describes `full` at ship. For this installation `src/lib/verification.ts` maps the enabled release gate to `impacted-release`. The template omits lane flags, so its selector defaults to unit and regression only.
- Keep executor mappings in `config_overrides.json.model_config`. Preserve `active_config`. Change canonical inputs before syncing host projections. Never edit generated run records.
- Use one mutating workflow per workspace. Installable changes reach `pan-dev` through `pan release land` as a release payload followed by its index commit. The operator promotes and pushes.
- Browser inspection follows `BROWSER-001`.
