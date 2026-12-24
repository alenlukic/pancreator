<!-- pancreator-target-language-handbook: javascript -->

# Target JavaScript conventions

The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** in this document indicate requirement levels as defined by RFC 2119 and RFC 8174.

This handbook records conventions verified in this repository. It is not a general JavaScript manual. Where a convention below conflicts with an explicit operator directive or an invocation card, those take precedence.

## Detection evidence

`./bin/pan technologies detect --json` reported `javascript` from `package.json`, `prettier.config.js`, `evals/fixtures/toy-node/src/greet.mjs`, `evals/fixtures/toy-node/tests/greet.test.mjs`, `library/templates/host-command-fixture.mjs`, `library/vscode/relay-extension.cjs` and the four `services/spend-sync/` modules listed below.

## Where JavaScript lives

JavaScript is a small, deliberate part of this repository. The harness and its tests are TypeScript.

- `prettier.config.js` is the only tracked `.js` file at the repository root. It declares `const config = { ... }` and ends with `export default config`, and it carries the annotation `/** @type {import('prettier').Config} */` so editors type-check the object without a build step.
- `bin/install-support` is the substantive installer JavaScript: a `#!/usr/bin/env node` ESM script with no file extension, invoked by `bin/install` and `bin/update`. Because it has no extension, the language detector does not list it and `pan style` does not scan it; it is still JavaScript and this handbook still governs it.
- `services/spend-sync/` is the deployed Vercel service behind `pan spend sync` and `pan spend report`. `api/snapshots/upload.js` and `api/snapshots/index.js` are route modules that export `POST` and `GET`; `lib/handlers.js` holds the request logic and `lib/blob-deps.js` wires it to `@vercel/blob`.
- `utilities/` holds standalone tools that are started by hand. Installations include them without their tests. `utilities/interactive-architecture/` is a local server (`serve.js`), a reference checker (`check.js`), a change report (`changes.js`) and a browser app under `src/` made of native ES modules. `utilities/README.md` states what belongs there.
- `library/vscode/relay-extension.cjs` is the entry module of the VS Code reminder relay extension, beside its manifest `library/vscode/relay-extension.json`. `bin/package-vscode-relay` runs `dist/src/vscode-relay-package.js` to stage it as `extension.cjs` with the compiled relay under `runtime/`. The relay logic lives in TypeScript at `src/vscode-relay.ts`.
- `evals/fixtures/toy-node/` holds `src/greet.mjs` and `tests/greet.test.mjs`. That tree is a toy target repository the harness evals copy and drive. It is fixture content governed by its own `AGENTS.fixture.md`, not harness code.

Agents SHOULD keep new harness logic in TypeScript under `src/`. JavaScript is appropriate where a script MUST run before the TypeScript payload is built, which is the reason `bin/install-support` exists, where a deployed runtime consumes the files directly, which is the reason `services/spend-sync/` exists, and in a utility, whose browser modules load without a build step.

## Module and runtime rules

- `package.json` declares `"type": "module"`, so JavaScript here is ESM. Agents MUST NOT introduce `require`, with one verified carve-out below.
- `library/vscode/relay-extension.cjs` is CommonJS because the VS Code extension host loads the manifest's `"main": "./extension.cjs"` through `require`. It calls `require('vscode')`, assigns `exports.activate` and `exports.deactivate`, and reaches the ESM relay through `import('./runtime/vscode-relay.js')` and `activateRelayExtension(vscode, context)`. The shim MUST stay that thin: new relay behavior belongs in `src/vscode-relay.ts`, and the `.cjs` extension marks the only place `require` is allowed.
- Node built-ins MUST use the `node:` prefix, as in `import path from 'node:path'` and `import { fileURLToPath } from 'node:url'`.
- Local imports MUST carry the `.js` extension, as in `import { handleUpload } from '../../lib/handlers.js'`.
- `engines.node` is `>=22.0.0` for the harness and `22.x` for the service, and top-level `await` is already used in `bin/install-support`.
- The harness itself declares no runtime dependencies, so installer-time JavaScript MUST rely on Node built-ins only. `services/spend-sync/package.json` is the one exception: it is a separately installed workspace that depends on `@vercel/blob` and dev-depends on `vercel`. Agents MUST NOT add a dependency to the root `package.json` to serve the service.

## Installer script idioms

`bin/install-support` sets the pattern for installer-time JavaScript and SHOULD be followed rather than restyled:

- Small top-level `function` declarations rather than classes or nested factories.
- `fail(message)` writes to `process.stderr` and calls `process.exit(1)`; `option(name)` and `requiredOption(name)` read `--flag value` pairs from `process.argv`.
- `readJson(filePath)` parses UTF-8 JSON; `writeJson(filePath, value)` creates the parent directory and writes `JSON.stringify(value, null, 2)` plus a trailing newline; `writeJsonAtomic(filePath, value)` writes through a temporary file and renames. Generated JSON in this repository MUST keep that two-space, newline-terminated shape.
- Module-level constants are UPPER_SNAKE, as in `EMBEDDED_HARNESS_PREFIX`, `UNRESOLVED_PROJECTION_TOKEN`, `LANGUAGE_BUNDLE_MARKER`, `LANGUAGE_POLICY_ID`, and `LANGUAGE_STYLE_POLICY_ID`.
- The file ends with an `if` / `else if` dispatch on `process.argv[2]` that calls one named subcommand function and fails on an unknown command. A new installer step is added as one named function plus one dispatch branch, as `strip-harness-test-scripts` is.

Some installer functions deliberately mirror compiled TypeScript, because the installer runs before the staged payload is built. Those mirrors carry a comment naming the compiled module and the tests that pin both sides. An agent changing one side MUST change the other and MUST keep that comment accurate. `governance/registries/context_bloat_dispositions.json` records that mirroring as reviewed, intentional duplication.

`preserveLanguageGovernance` is the current example: it carries its own copy of the generated language-bundle contract, including the split between the generated toolchain policy and the generated style policy, and must stay consistent with `src/lib/validators/target-language-handbooks.ts`.

## Service idioms

`services/spend-sync/` is small and SHOULD stay that way:

- A route module holds no logic. It imports the vendor module, builds its dependencies, and returns one call, as `POST(request)` in `api/snapshots/upload.js` does.
- Request logic takes injected dependencies rather than importing the vendor module, so a unit test exercises the wiring without `@vercel/blob` installed. `createBlobDeps(blob, env)` is the one seam.
- Module-level constants are UPPER_SNAKE with their units in the name, as in `SIGNED_URL_TTL_MS` and `MAX_SNAPSHOT_BYTES`.
- Exported functions carry a JSDoc block that names the route or the returned shape. A non-obvious decision carries a one-line comment, as the CDN-cache note on `presignGet` does.
- The service never proxies snapshot bytes. It returns short-lived Signed URLs the CLI transfers through. Agents MUST keep that boundary.

## Formatting

`prettier.config.js` governs JavaScript as well: 80-column print width, two-space indentation, no semicolons, single quotes, `trailingComma: 'all'`, bracket spacing, always-parenthesized arrow parameters, and LF line endings. `npm run format` and `npm run format:check` cover `services` and `utilities` among their explicit top-level paths. Run `npm run format:check` or `npm run lint` before completion and treat Prettier output as authoritative.

`./bin/pan style scan|checkpoint` also covers `.js`, `.cjs`, `.mjs`, and `.jsx` paths for judgment-level issues. It is a batch pass, not a gate.

## Type checking gap

`tsconfig.json` includes only `src/**/*.ts` and `tests/**/*.ts`. JavaScript is therefore **not** covered by `npm run typecheck`, and neither `bin/install-support`, `services/spend-sync/`, `utilities/`, nor `library/vscode/relay-extension.cjs` reaches it. Correctness rests on review and on tests written in TypeScript: the installer suites under `tests/secondary/` pin the installer behavior, `tests/integration/install-language-bundle.test.ts` pins the language-bundle preservation, and `tests/unit/spend-sync-service.test.ts` pins the service handlers. `tests/integration/utilities.test.ts` runs each utility's own `node --test` suite. Agents changing either surface MUST run those suites through `npm run test:secondary`, `npm run test:integration` or the profiles in `runtime/repository-checks.json`, which is the command authority.

## No target-specific convention found

Bounded inspection found no target-specific convention for these areas, so agents MUST NOT invent one:

- Outside `utilities/*/test/`, no separate JavaScript harness test convention was found. `evals/fixtures/toy-node/tests/greet.test.mjs` belongs to the toy target. The shared `runHostFixture` helper in `library/templates/host-command-fixture.mjs` uses named exports and `node:` imports.
- No ESLint or other JavaScript lint-rule configuration exists.
- No JSDoc coverage requirement applies beyond the single editor-typing annotation in `prettier.config.js` and the descriptive blocks in `services/spend-sync/`.
- No `.jsx` file exists, and no convention exists for bundled JavaScript, because this repository ships none. The browser modules in `utilities/interactive-architecture/src/` use the module and formatting rules above.
