# Utilities

Tools for the people who work on Pancreator and the repositories it serves. A utility helps you understand, draw or inspect something. It takes no part in running a workflow.

| Utility                                                        | Use it to                                                        |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Interactive Architecture](interactive-architecture/README.md) | Explore software as one zoomable diagram, or draw a quick sketch |

## What belongs here

A tool belongs in `utilities/` when all of these are true:

- **It is general.** It works on any repository. Knowledge about one project lives in a data file, not in code.
- **It stands alone.** It imports nothing from `src/`, and nothing in `src/`, `bin/` or `library/` imports it.
- **It is started by hand**, directly or with a command such as `/pan-map`. No workflow, hook or gate runs it.

Other tools have other homes:

| Kind of tool                                      | Home              |
| ------------------------------------------------- | ----------------- |
| Part of running, checking or releasing a workflow | `src/` and `bin/` |
| The console that manages runs and installations   | `admin/`          |
| A deployed service                                | `services/`       |

## Rules for a utility

- Give each utility its own folder with a `README.md` and a `package.json`.
- Use Node built-ins and browser APIs. Add a dependency only when the operator approves it, and never to the root `package.json`.
- Put tests in `test/`. They run with `node --test`, and `npm run test:integration` at the repository root runs them too.
- Follow the [JavaScript conventions](../governance/handbooks/target/javascript/style-guide.md).

Installations include `utilities/`, without the tests and the map of Pancreator itself. When you add a folder that only Pancreator needs, list it under `SELF_DEVELOPMENT_ONLY_PAYLOAD_PATHS` in `bin/install`.
