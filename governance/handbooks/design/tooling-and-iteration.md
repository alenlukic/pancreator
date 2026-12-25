# Design tooling and iteration handbook

The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** in this
document indicate requirement levels as defined by RFC 2119 and RFC 8174.

This handbook covers how design stages capture, score, and refine a surface, and which
design tools are installed. [`ux-guide.md`](ux-guide.md) owns what a good interface looks
like, including the heuristic checklist that this loop scores against. `DESIGN-001`
references both.

## Visual iteration loop

1. Capture screenshots and/or accessibility snapshots per landmark section.
2. Score against the heuristic checklist in [`ux-guide.md`](ux-guide.md).
3. Fix the highest-severity issues.
4. Repeat until acceptance criteria stabilize.
   Prefer accessibility-tree snapshots for structure and screenshots for visual judgment.
   `BROWSER-001` governs capture tooling and the fallback it permits for iteration.

## Design tooling (MCP)

### Installed in this self-development checkout

Canonical config: `library/cursor/mcp.json`, projected to `.cursor/mcp.json` in
`self_development` only via `./bin/pan models --sync`.

`BROWSER-001` owns how these servers are used, including isolation, Chrome for
Testing, fallback ordering, and blocked-case handling. The table records only what
is installed.

| Server              | Transport                                                           | Role                                                                 | Setup                                   |
| ------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| **chrome-devtools** | `npx chrome-devtools-mcp@latest --browserUrl=http://127.0.0.1:9222` | Primary Visual QA and browser inspection through Chrome DevTools MCP | Requires network for first `npx` fetch. |
| **playwright**      | `npx @playwright/mcp@latest`                                        | Explicit fallback only when chrome-devtools is unavailable           | Requires network for first `npx` fetch. |

### Documented for target repositories (not installed here)

- **shadcn/ui MCP** — Useful when the target already uses shadcn/ui component generation.
- **21st.dev Magic** — Optional component/inspiration tooling for targets that adopt it.

Embedded targets own their `.cursor/mcp.json`. Pancreator documents these servers but
MUST NOT overwrite target MCP config during embedded install.
