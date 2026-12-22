/**
 * Open-scope foreground goals: the request alone starts one, the session may
 * edit whatever the work needs, and the harness reports what changed instead
 * of refusing it.
 */

import { gitWorkspaceSnapshot } from '../git.js'
import { workspaceChangedPathsFromSnapshots } from '../git/workspace.js'
import { potentialTestPath } from './change-scope.js'
import type { ForegroundRequest } from './foreground.js'
import type { GoalView } from './model.js'
import type { GoalCriterion, OpenGoalBaseline } from './types.js'

/** Requirement label of proof that rests on the session's own report. */
export const SESSION_REPORT = 'session-report'

const CHECK_DEFINITION =
  /(?:^|\/)(?:package\.json|pyproject\.toml|\.github\/workflows\/[^/]+)$/u

/** Build the complete goal request from the operator's words. */
export function openGoalRequest(
  request: string,
  descriptions: readonly string[],
): ForegroundRequest {
  const criteria: GoalCriterion[] = (
    descriptions.length > 0
      ? descriptions
      : ['The workspace delivers the request.']
  ).map((description, index) => ({
    id: `C${index + 1}`,
    description,
    source: 'operator request',
    inferred: true,
    rationale: 'Restated from the request at goal start.',
  }))

  return {
    request,
    constraints: [],
    criteria,
    paths: [],
    proof: criteria.map(({ id }) => ({ criterionId: id, profiles: [] })),
    open: true,
  }
}

/** The workspace state a later change report is measured against. */
export function openGoalBaseline(workspace: string): OpenGoalBaseline {
  const { head, fingerprint, entries, dirty_content } =
    gitWorkspaceSnapshot(workspace)

  return {
    head: head ?? null,
    fingerprint,
    entries,
    dirty_content: dirty_content ?? {},
  }
}

/** What the goal changed, and which of it deserves a second look. */
export function openGoalChanges(
  workspace: string,
  baseline: OpenGoalBaseline,
): { changed_paths: string[]; review_notes: string[] } {
  const changed = workspaceChangedPathsFromSnapshots(
    { kind: 'git', ...baseline },
    gitWorkspaceSnapshot(workspace, { commitBase: baseline.head }),
  ).sort()
  const notes = [
    ['Changed test files', changed.filter(potentialTestPath)],
    [
      'Changed check or package definitions',
      changed.filter((entry) => CHECK_DEFINITION.test(entry)),
    ],
    [
      'Also changed before this goal started',
      changed.filter((entry) => Object.hasOwn(baseline.dirty_content, entry)),
    ],
    // Work done before the goal started belongs to nobody the journal can name.
    [
      'Nothing changed since this goal started. Changed before it started',
      changed.length === 0 ? Object.keys(baseline.dirty_content).sort() : [],
    ],
  ] as const

  return {
    changed_paths: changed,
    review_notes: notes
      .filter(([, paths]) => paths.length > 0)
      .map(([label, paths]) => `${label}: ${paths.join(', ')}`),
  }
}

export interface OpenGoalCheck {
  requirement: string
  result: string
  errors?: string[]
  receipt?: string
  /** Earlier runs of this check that did not pass. */
  earlier_failures?: number
}

/** The latest result of each check, with the failures it named. */
export function openGoalChecks(view: GoalView): OpenGoalCheck[] {
  const latest = new Map<string, OpenGoalCheck>()

  for (const { fact } of view.evidence.values()) {
    if (fact.kind !== 'check') {
      continue
    }

    const prior = latest.get(fact.requirement)
    const earlier =
      (prior?.earlier_failures ?? 0) +
      (prior && prior.result !== 'pass' ? 1 : 0)

    latest.set(fact.requirement, {
      requirement: fact.requirement,
      result: fact.result,
      ...(fact.structuredErrors?.length
        ? { errors: fact.structuredErrors.slice(0, 20) }
        : {}),
      ...(fact.result === 'pass' ? {} : { receipt: fact.receipt.path }),
      ...(earlier > 0 ? { earlier_failures: earlier } : {}),
    })
  }

  return [...latest.values()]
}
