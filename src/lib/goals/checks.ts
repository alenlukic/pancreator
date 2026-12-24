import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { parseFailingTests } from '../check-output.js'
import { invariant } from '../errors.js'
import { sha256 } from '../io.js'
import {
  loadRepositoryChecks,
  type RepositoryCheckResult,
} from '../repository-checks/config.js'
import {
  assertRepositoryCheckWorkspace,
  repositoryChecksSourcePath,
} from '../repository-checks/paths.js'
import { goalReceipt, classifyCheckReceipt } from './inputs.js'
import type { GoalEvidence, GoalObligation, GoalSnapshot } from './types.js'

/** Obligation selection takes authoritative rules and observed triggers, not a
 * route name. Prescribed steps are an additional input, never a substitute.
 * The journal retains previously triggered obligations even if a trigger clears. */
export function resolveGoalObligations(
  rules: { obligation: GoalObligation; trigger?: string }[],
  observedTriggers: readonly string[],
  prescribed: GoalObligation[] = [],
): GoalObligation[] {
  const byId = new Map<string, GoalObligation>()

  for (const obligation of [
    ...rules
      .filter(
        (rule) =>
          rule.trigger === undefined || observedTriggers.includes(rule.trigger),
      )
      .map((rule) => rule.obligation),
    ...prescribed,
  ]) {
    const old = byId.get(obligation.id)
    invariant(
      !old || sha256(old) === sha256(obligation),
      `Conflicting obligation ${obligation.id}`,
      { code: 'INVALID_GOAL_FACT' },
    )
    byId.set(obligation.id, obligation)
  }
  return [...byId.values()]
}

/** Interpret an immutable full RepositoryCheckResult from the existing runner.
 * The adapter supplies resolved profile definitions and pre/post snapshots from
 * the actual execution (not agent declarations). No execution authority here.
 * Domain-specific structured errors beyond the common TAP formats must be
 * supplied by the responsible evaluator, not silently discarded. */
export function goalCheckEvidence(
  identity: Pick<
    GoalEvidence,
    | 'id'
    | 'criterionId'
    | 'assignmentId'
    | 'attemptId'
    | 'producer'
    | 'criterionDigest'
    | 'corrects'
  >,
  obligation: GoalObligation,
  installationRoot: string,
  before: GoalSnapshot,
  after: GoalSnapshot | null,
  resultPath: string,
  inspectedErrors: string[],
): GoalEvidence {
  invariant(
    obligation.kind === 'check' &&
      obligation.criterionId === identity.criterionId,
    'Check obligation mismatch',
    { code: 'INVALID_GOAL_FACT' },
  )
  const receipt = goalReceipt(resultPath)
  const bytes = readFileSync(receipt.path)
  invariant(
    sha256(bytes) === receipt.digest,
    'Check receipt changed while reading',
    { code: 'GOAL_INPUT_MOVED' },
  )
  const result = JSON.parse(bytes.toString('utf8')) as RepositoryCheckResult
  assertRepositoryCheckWorkspace(installationRoot, before.workspaceRoot)
  let profile:
    | ReturnType<typeof loadRepositoryChecks>['profiles'][string]
    | undefined

  try {
    profile = loadRepositoryChecks(installationRoot, before.workspaceRoot)
      .profiles[obligation.requirement]
  } catch {
    // A deleted or invalid definition cannot prove coverage of the original check.
  }
  const expected = profile
    ? [
        ...(profile.environment_probes ?? []).map((command) => ({
          kind: 'probe',
          command,
        })),
        ...profile.probes.map((command) => ({ kind: 'probe', command })),
        ...profile.commands.map((command) => ({ kind: 'command', command })),
      ]
    : []
  const actual = result.results.map(({ kind, command }) => ({ kind, command }))
  let configMatches = false

  try {
    const config = realpathSync(
      repositoryChecksSourcePath(installationRoot, before.workspaceRoot),
    )
    configMatches =
      realpathSync(path.resolve(installationRoot, result.config_path)) ===
        config &&
      sha256(readFileSync(config)) === before.inputs.repositoryChecks
  } catch {
    /* missing config is a gap */
  }
  const current = classifyCheckReceipt(before, after, receipt)
  const gaps: string[] = []

  if (current !== 'current') {
    gaps.push(current)
  }
  if (!configMatches) {
    gaps.push('check configuration changed or missing')
  }
  if (result.workspace_root !== before.workspaceRoot) {
    gaps.push('wrong workspace')
  }
  if (result.profile !== obligation.requirement) {
    gaps.push('wrong profile')
  }
  if (!profile?.commands.length || sha256(expected) !== sha256(actual)) {
    gaps.push('recorded commands do not match the configured profile')
  }

  for (const entry of result.results) {
    if (entry.process_group_unsettled) {
      const group = entry.process_group_id ? ` ${entry.process_group_id}` : ''
      gaps.push(`process group${group} did not settle after ${entry.command}`)
    }
    if (
      entry.stdout.includes('[output truncated by Pancreator]') ||
      entry.stderr.includes('[output truncated by Pancreator]')
    ) {
      gaps.push(`truncated output from ${entry.command}`)
    }
  }

  const coverageComplete = gaps.length === 0
  const structuredErrors = [
    ...new Set([
      ...inspectedErrors,
      ...result.results.flatMap((entry) =>
        parseFailingTests(
          `${entry.stdout}\n${entry.stderr}`,
          before.workspaceRoot,
        ).map((failure) => failure.name),
      ),
      ...result.results.flatMap((entry) => (entry.error ? [entry.error] : [])),
    ]),
  ]
  const allPassed =
    result.status === 'passed' &&
    result.results.every(
      (entry) =>
        entry.passed &&
        entry.exit_code === 0 &&
        !entry.timed_out &&
        !entry.signal,
    ) &&
    structuredErrors.length === 0
  // Incomplete coverage or missing currency never diagnoses a product defect.
  // Even a complete failed check requires a separate causal finding before repair.
  return {
    ...identity,
    obligationId: obligation.id,
    snapshot: before,
    receipt,
    kind: 'check',
    requirement: obligation.requirement,
    coverageComplete,
    result: !coverageComplete ? 'gap' : allPassed ? 'pass' : 'fail',
    exitCode:
      result.results.length > 0 &&
      result.results.every((entry) => entry.exit_code === 0)
        ? 0
        : (result.results.find((entry) => entry.exit_code !== 0)?.exit_code ??
          undefined),
    structuredErrors,
    explanation: !coverageComplete
      ? `Check proof incomplete: ${gaps.join('; ')}`
      : allPassed
        ? 'Matching profile commands and inspected output passed'
        : 'Matching profile has a failing or contradictory result; diagnose before repair',
  }
}
