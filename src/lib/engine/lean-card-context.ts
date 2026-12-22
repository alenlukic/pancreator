/** Decides which stages get a lean card and gathers the facts it states. */

import { isRecord, readJson, readText, resolveInside } from '../io.js'
import { loadRepositoryChecks } from '../repository-checks.js'
import type {
  Invocation,
  RunState,
  StageDefinition,
  StageHistoryItem,
  WorkflowDefinition,
} from '../types.js'
import { workspaceDirectory } from './core.js'

const HANDOFF_TITLES: Record<string, string> = {
  plan: 'Approved plan',
  implement: 'What the implementer reported',
  verify: 'Findings to fix',
  remediate: 'Remediation to check',
}

/** Whether a stage of this run gets the short card instead of the full one. */
export function usesLeanCard(
  workflow: Pick<WorkflowDefinition, 'lean'>,
  stage: StageDefinition,
  artifactsRequested: boolean,
): boolean {
  return (
    workflow.lean === true &&
    stage.output_example !== undefined &&
    !artifactsRequested
  )
}

/**
 * Whether a stage launches the read-only variant of its agent. Claude's variant
 * has no shell, and a lean reviewer works alone, so it needs one to read the
 * diff and try the behavior. The submission reports any file it changes.
 */
export function launchesReadOnlyAgent(stage: StageDefinition): boolean {
  return (
    stage.workspace_policy === 'read_only' && stage.output_example === undefined
  )
}

/** The part of a stage output that carries meaning for the next worker. */
export function handoffContent(
  root: string,
  item: StageHistoryItem,
): Record<string, unknown> {
  const output = readJson(resolveInside(root, item.output_path))

  if (!isRecord(output)) {
    return {}
  }

  return Object.fromEntries(
    Object.entries({
      summary: output.summary,
      ...(isRecord(output.data) ? output.data : {}),
      risks: output.risks,
    }).filter(
      ([, value]) =>
        value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  )
}

/** Drops the evidence for criteria a review passed; the next worker fixes the rest. */
function withoutPassedCriteria(
  content: Record<string, unknown>,
): Record<string, unknown> {
  const { verify } = content

  if (!isRecord(verify) || !Array.isArray(verify.acceptance_results)) {
    return content
  }

  return {
    ...content,
    verify: {
      ...verify,
      acceptance_results: verify.acceptance_results.filter(
        (result) => !isRecord(result) || result.result !== 'pass',
      ),
    },
  }
}

/**
 * The stage outputs a lean card states inline. A return visit after a
 * remediation also carries the findings that sent the run there.
 */
function leanHandoffs(
  state: RunState,
  stage: StageDefinition,
): Array<{ title: string; item: StageHistoryItem }> {
  const latest = (
    slug: string,
    successOnly: boolean,
  ): StageHistoryItem | undefined =>
    [...state.stage_history]
      .reverse()
      .find(
        (item) =>
          item.stage === slug && (!successOnly || item.outcome === 'success'),
      )
  const selected = [
    ...(stage.context.required_stage_outputs ?? []),
    ...(stage.context.conditional_stage_outputs ?? []),
  ].flatMap((selector) => {
    const item = latest(selector.stage, selector.selection !== 'latest')

    return item
      ? [{ title: HANDOFF_TITLES[item.stage] ?? item.stage, item }]
      : []
  })
  const earlierPlan = stage.slug === 'plan' ? latest('plan', false) : undefined

  if (earlierPlan) {
    return [{ title: 'Your earlier plan', item: earlierPlan }]
  }

  const returning = selected.some(({ item }) => item.stage === 'remediate')
  const routing =
    returning && stage.slug === 'verify' ? latest('verify', false) : undefined

  if (!routing) {
    return selected
  }

  // The first review judged the implementation; this visit judges the repair.
  return [
    ...selected.filter(({ item }) => item.stage !== 'implement'),
    { title: 'Findings the remediation answers', item: routing },
  ]
}

/** Gather what a lean card states inline, so its worker looks nothing up. */
export function leanCardContext(
  root: string,
  state: RunState,
  stage: StageDefinition,
): NonNullable<Invocation['inputs']['lean_card']> {
  const { profiles } = loadRepositoryChecks(
    root,
    workspaceDirectory(root, state),
  )
  const handoffs = leanHandoffs(state, stage)

  return {
    request: readText(resolveInside(root, state.request.stored_path)),
    checks: Object.fromEntries(
      ['static', 'fast', 'impacted'].map((name) => [
        name,
        profiles[name]?.commands ?? [],
      ]),
    ),
    handoffs: handoffs.map(({ title, item }) => ({
      title,
      content: withoutPassedCriteria(handoffContent(root, item)),
      path: item.output_path,
    })),
    output_example: stage.output_example ?? {},
  }
}
