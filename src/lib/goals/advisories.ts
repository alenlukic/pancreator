import { existsSync, readFileSync } from 'node:fs'
import { parseFailingTests } from '../check-output.js'
import { sha256 } from '../io.js'
import { compareRepositoryCheckToBaseline } from '../repository-checks/baselines.js'
import type { RepositoryCheckResult } from '../repository-checks/config.js'
import type { GoalView } from './facts.js'
import type { GoalEvidence } from './types.js'

// Only presentation rules. A static profile can also type-check, run security
// checks or fail to start, so neither the profile nor the exit code suffices.
function cosmetic(output: string): boolean {
  const lines = output
    .trim()
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return false
  const prettier =
    /^\[warn\] Code style issues found in (?:the above file|\d+ files?)\. Run Prettier with --write to fix\.$/u
  if (lines.some((line) => prettier.test(line))) {
    return lines.every(
      (line) =>
        line === 'Checking formatting...' ||
        /^check-shell: \d+ Bash script\(s\) parse under bash [\d.]+\(\d+\)-release \(shellcheck -S error clean\)$/u.test(
          line,
        ) ||
        prettier.test(line) ||
        /^\[warn\] [^\s]+\.[a-z0-9]+$/iu.test(line),
    )
  }
  const rule =
    /^\d+:\d+\s+(?:error|warning)\s+.+\s+(?:@stylistic\/)?(?:indent|quotes|semi|comma-dangle|no-trailing-spaces|eol-last|prettier\/prettier)$/u
  return (
    lines.some((line) => rule.test(line)) &&
    lines.every(
      (line) =>
        rule.test(line) ||
        /^\S+\.[cm]?[jt]sx?$/u.test(line) ||
        /^✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)$/u.test(line),
    )
  )
}

function presentationPolicy(output: string, root: string): boolean {
  const failures = parseFailingTests(output, root)
  if (
    !failures.length ||
    !/^# cancelled 0$/mu.test(output) ||
    /^(?:Bail out!|Error:|npm error|FAILED |ERROR )/mu.test(output) ||
    !output.split(/\r?\n/u).includes('# fail ' + failures.length)
  )
    return false
  return failures.every(
    ({ name, location }) =>
      (name === 'no source or test file exceeds the line limit' &&
        location?.startsWith(
          'dist/tests/regression/file-size-limit.test.js:',
        )) ||
      (name ===
        'existing COMMS-001 brevity and outcome-first rules remain intact' &&
        location?.startsWith(
          'dist/tests/regression/comms-heartbeat-transparency.test.js:',
        )),
  )
}

function completed(result: RepositoryCheckResult) {
  return (
    result.status === 'failed' &&
    result.results.some((entry) => !entry.passed) &&
    result.results.every(
      (entry) =>
        !entry.timed_out &&
        !entry.signal &&
        !entry.error &&
        !entry.process_group_unsettled &&
        (entry.passed
          ? entry.exit_code === 0 &&
            !parseFailingTests(entry.stdout + '\n' + entry.stderr).length
          : entry.kind === 'command' && entry.exit_code === 1),
    )
  )
}

// A failed retry is never its own baseline. Only an exercised check from
// the exact opening tree with the same profile and configuration qualifies.
export function openGoalAdvisory(
  view: GoalView,
  fact: GoalEvidence,
  current: RepositoryCheckResult,
): string | undefined {
  const start = view.foreground?.baseline
  if (
    !start ||
    fact.result !== 'fail' ||
    !fact.coverageComplete ||
    !completed(current)
  )
    return
  const failed = current.results.filter((entry) => !entry.passed)
  if (
    failed.every((entry) => {
      const output = entry.stdout + '\n' + entry.stderr
      return (
        (current.profile === 'static' && cosmetic(output)) ||
        (current.profile === 'fast' &&
          presentationPolicy(output, current.workspace_root))
      )
    })
  )
    return 'Only formatting, stylistic lint or presentation policy diagnostics remain.'

  if (
    start.head === fact.snapshot.revision &&
    start.fingerprint === fact.snapshot.fingerprint
  )
    return
  const baseline = [...view.evidence.values()]
    .map((entry) => entry.fact)
    .reverse()
    .find(
      (prior) =>
        prior.obligationId === fact.obligationId &&
        prior.snapshot.revision === start.head &&
        prior.snapshot.fingerprint === start.fingerprint &&
        sha256(prior.snapshot.inputs) === sha256(fact.snapshot.inputs),
    )
  if (!baseline || baseline.result !== 'fail' || !baseline.coverageComplete)
    return
  if (!existsSync(baseline.receipt.path)) return
  const bytes = readFileSync(baseline.receipt.path)
  if (sha256(bytes) !== baseline.receipt.digest) return
  const before = JSON.parse(bytes.toString('utf8')) as RepositoryCheckResult
  if (
    !completed(before) ||
    !failed.every((entry) => {
      const output = entry.stdout + '\n' + entry.stderr
      return (
        parseFailingTests(output, current.workspace_root).length > 0 ||
        /^FAILED [\w./-]+\.py::/mu.test(output)
      )
    })
  )
    return
  const comparison = compareRepositoryCheckToBaseline(before, current)
  if (comparison.passed && comparison.delta.carried.length)
    return comparison.explanation
}
