The terms MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY use RFC 2119 meanings.

These instructions map Pancreator's host terms to Claude Code.

- For an explicit `/pan-goal` request, load the `pan-goal` skill if its instructions are missing and follow it first. Otherwise read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md` before other repository work when its text is not already in your context. A worker whose card says it is the whole assignment MUST skip this step.
- The host question tool is `AskUserQuestion`. Use it wherever an instruction names `cursor/ask_question`.
- The shell tool is `Bash`. Give each blocking `pan watch` call `timeout: 330000`. You MUST NOT use `TaskOutput`, `Monitor`, or `sleep` to wait for a workflow worker.
- Run every command directly with `Bash`, including its background mode. You MUST NOT use `bin/pan-run`, which exists for Cursor and Visual Studio Code. Omit it, its options, and its trailing `--` wherever an instruction shows them.
- The subagent tool is `Agent`. Launch a named persona with `subagent_type: pan-<persona>` from the top-level session, and omit `model`. Set `run_in_background: true` for a systematic workflow stage. Set `run_in_background: false` for an agent `pan start` names, which needs no `pan watch`.
- The operator starts commands as `/pan-<command>`.
- Files under `.claude/` named `pan-*` or `pancreator.md`, and the `PAN_HOOK_HOST=claude` handlers in `.claude/settings.local.json`, are generated. Change their canonical sources and run `{{PANCREATOR_PAN_COMMAND}} models --sync`.
