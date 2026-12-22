The terms MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY use RFC 2119 meanings.

These instructions map Pancreator's host terms to Claude Code.

- Read `{{PANCREATOR_HARNESS_PATH}}AGENTS.md` before other repository work when its text is not already in your context.
- The host question tool is `AskUserQuestion`. Use it wherever an instruction names `cursor/ask_question`.
- The shell tool is `Bash`. Give each blocking `pan watch` call `timeout: 330000`. You MUST NOT use `TaskOutput`, `Monitor`, or `sleep` as a timer or a wait.
- The subagent tool is `Agent`. Launch a named persona with `subagent_type: pan-<persona>` from the top-level session, and omit `model`. Set `run_in_background: true` when the tool offers it.
- The operator starts commands as `/pan-<command>`.
- Files under `.claude/` named `pan-*` or `pancreator.md`, and the `PAN_HOOK_HOST=claude` handlers in `.claude/settings.local.json`, are generated. Change their canonical sources and run `{{PANCREATOR_PAN_COMMAND}} models --sync`.
