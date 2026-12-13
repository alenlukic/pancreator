# Test scenario handbook

The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** use RFC 2119 meanings.

This handbook defines which test scenarios agents plan and write, in self-development and in target installations. Test effort follows likelihood times impact. A scenario earns a test when its failure is likely or costly; it does not earn one because it exists.

## Categories

Every planned scenario and every added test MUST carry exactly one category. The `data.test_scenarios[].category` value names it.

| Category                          | Value                   | Meaning                                                                                               |
| --------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------- |
| (a) Happy path                    | `happy_path`            | The intended behavior under normal input.                                                             |
| (b) Mission-critical unhappy path | `critical_unhappy_path` | A failure the operator or a gate must see, such as refused input, a lost write, or a broken contract. |
| (c) Highly probable edge case     | `probable_edge_case`    | A boundary, empty, missing, or invalid state that ordinary use reaches.                               |
| (d) Hard-to-detect edge case      | `hidden_edge_case`      | A low-probability state, not vanishingly rare, whose failure would go unnoticed without a test.       |

## Exclusions

Agents MUST NOT plan or write a test for:

- **TX-1:** a low-probability, low-impact case;
- **TX-2:** a vanishingly improbable case, such as an act of god;
- **TX-3:** a provably unreachable case, such as one that a compile-time check or the type system excludes.

Agents MUST NOT pursue a coverage percentage for its own sake, and MUST NOT try to cover every edge case exhaustively, in planning or in test writing.

## Where scenarios live

- **Planned work:** the plan stage lists every scenario in `data.test_scenarios`. Each entry states `id`, the `criterion` it proves, its `category`, and the `scenario` in one sentence. A `live` criterion still needs its executable `data.test_plan` case.
- **One-shot work:** the single agent lists its scenarios, with categories, before it writes code, and records them in its output.
- **Added tests:** each `tests_added` entry names the scenario id or category it proves.

## Review

- The reviewer MUST report a planned scenario or an added test that fits no category, or that an exclusion covers, as excess.
- The reviewer MUST report a missing category (a) or (b) scenario for a criterion that has one as a defect.
- Category (c) and (d) gaps are judgment calls. The reviewer reports them only with a concrete reachable state.

## Independent test authoring

These rules bind when a workflow runs a test author beside the implementer.

- The test author works from the plan, the acceptance criteria, the scenarios, and the interface schema when one exists. It MUST NOT read the implementer's work in progress.
- For standard plans with a shared interface contract, both workers MUST use the same minimum test-facing interfaces, including any approved interface schema. The test author independently derives assertions from the operator request and acceptance criteria. A contradiction or inadequate interface must be reported, not guessed. Legacy plans without a contract retain reasonable interface assumptions.

## Mocked commands with host effects

When a test exercises a service restart, package install, rebuild or similar
mutation, include these checks in the planned scenario. Apply them before
running the test, including when an ordinary repository profile selects it.

- Inventory each mutating command, including recovery and fallback branches.
  Derive this list from the interface independently of the available doubles.
  Use a fresh working directory, temporary home and an explicit environment.
  Set `PATH` to fixture tools only. Prepending a stub directory to inherited
  search paths can reach a real service manager. Use explicit interpreters.
- Replace every mutator or stop before dispatch. For a missing-tool scenario,
  assert that the isolated lookup fails. Intercept absolute paths, shell
  initialization, package scripts, sockets and direct service calls at their
  own seams. A closed `PATH` alone cannot isolate them.
- Put a harmless executable that records unexpected calls on the synthetic
  parent path. Exercise a missing double and assert the marker stays absent.
  Never use a developer service as the sentinel.
- Have each successful double create the minimum fresh state its consumer
  reads. For a build, emit both the entry document and its referenced assets.
  Exercise the consumer and show that a zero exit with missing output fails.

The test author names the doubles, sentinel and output assertions in the
report. The join checks the files against the implementation before running
any affected profile. If isolation is incomplete, preserve the evidence and
return the fixture to the author for correction without running the unsafe
check. Preserve the independent-test editing rules below.

`library/templates/host-command-fixture.mjs` is a POSIX reference for
command lookup and fresh file checks. Adapt the pattern in target-owned
tests. Do not import the harness into the target or add a runtime dependency.

## Marshaling

Marshaling is an exception, not a mandatory phase, for standard runs with a shared interface contract. The source-allowed join runs configured checks first. A passing check requires no test reconciliation. A demonstrated interface mismatch permits only the smallest correction against the ratified contract. Production code that violates the contract must be corrected in production code; a materially inadequate contract requires replanning and approval.

- Marshaling MAY change call sites, imports, names, and fixture shapes.
- Marshaling MUST NOT delete a scenario, loosen an assertion, or change an expected outcome.
- A behavioral mismatch between a test and the implementation is a defect for remediation, never a marshaling edit.
- Marshaling edits source, so it MUST run in a source-allowed step before the read-only verdict. The verify stage stays read-only.
