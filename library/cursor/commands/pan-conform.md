Scan changed operator artifacts, repair eligible prose, and record a clean checkpoint.

1. Read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md`. Run `{{PANCREATOR_PAN_COMMAND}} governance card --mode conform --worktree <name>` when the operator selected a worktree. Otherwise run `{{PANCREATOR_PAN_COMMAND}} governance card --mode conform`. Read the card in full.

   In self-development, a selected worktree scan covers its tracked instruction surfaces only. Run a separate unselected conform pass for installation runtime artifacts. Use the absolute path in each scan entry. Do not generate a second card for the same session.
2. Treat `$ARGUMENTS` as one optional `--worktree <name>` selection plus `--since <ref>` or `--all`. Reject any other option, multiple overrides, shell syntax, or a ref that `git rev-parse --verify` cannot resolve to a commit.
3. Run `{{PANCREATOR_PAN_RUN_COMMAND}} --summary -- {{PANCREATOR_PAN_COMMAND}} conform scan --worktree <name> --issues-only --json`. Omit `--worktree <name>` unless selected, and add the validated `--since <ref>` or `--all` flag. Keep the scan output in the shell log and read `summary.editable_issue_files` from it.
4. If the count is 0, run the checkpoint in step 10 and report the result.
5. When the scan reports more than five editable files with issues, give `pan-librarian` the card and shell log paths. Ask it to read the diagnostics in groups and repair only editable entries. Give the paths without copying the scan output into the delegation prompt.
6. When the scan reports one to five editable files with issues, use the reported line or pointer to repair the Simplified Technical English issues. Read only enough surrounding prose to preserve its meaning. Edit only files the scan marks editable.
7. In a policy file, repair only the text of an `instructions[]` entry. Keep every identifier, requirement, and audience value unchanged. Do not edit rendered HTML or `CHANGELOG.md`. Report their issues only. `CHANGELOG.md` is release metadata a ship stage and `/pan-release` own.
8. After each repaired file, run `{{PANCREATOR_PAN_COMMAND}} requirements run --persona librarian --workflow standalone --stage conform --kind standalone --registry SIMPLIFIED-ENGLISH-VALIDATE-001 --target <absolute scan path> --json` (forward `--worktree <name>` when selected). When validation fails, repair the reported issues and rerun it until it passes.
9. After a repair under `library/cursor/`, run `{{PANCREATOR_PAN_COMMAND}} models --sync` from the selected worktree root to refresh that worktree projection (use its own executable for self-development). A canonical source that a repair changed leaves the projection stale, and `{{PANCREATOR_PAN_COMMAND}} validate` reports that drift as an error.
10. After every repaired file passes validation, run `{{PANCREATOR_PAN_COMMAND}} conform checkpoint --worktree <name> --issues-only --json`. Omit `--worktree <name>` unless selected.
11. Do not push, publish, deploy, or change Git history.
