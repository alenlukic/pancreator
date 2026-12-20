import { receiptCurrent } from '../goals/inputs.js'
import {
  attestedLaunch,
  usageMatchesAttempt,
} from '../supervision/controller.js'
import { readSupervision } from '../supervision/store.js'

/** Usage is cumulative per attempt, not per observation. Missing final usage
 * stays unknown. This is attribution, not budget allocation or enforcement. */
export function delegationUsage(
  stateRoot: string,
  workspace: string,
  goalId: string,
) {
  const attempts = readSupervision(stateRoot, workspace)
    .attempts.filter(
      (a) =>
        a.binding.goalId === goalId &&
        a.binding.delegation &&
        !a.reconciliation?.cancelled,
    )
    .map((a) => {
      const last = a.observations.at(-1)
      const fact = last?.fact
      const usage = fact?.usage
      const packet = a.binding.delegation

      const final =
        !!a.reconciliation &&
        !!last &&
        !last.blocker &&
        !!fact &&
        !!usage &&
        receiptCurrent(fact.receipt) &&
        usageMatchesAttempt(a.binding.attemptId, usage) &&
        attestedLaunch(a.binding, fact.launch)
      return {
        attemptId: a.binding.attemptId,
        parentAttemptId: packet?.parentAttemptId ?? null,
        model: packet?.model ?? '',
        final,
        usage:
          final && usage
            ? {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
              }
            : null,
      }
    })
  return {
    goalId,
    attempts,
    knownInputTokens: attempts.reduce(
      (n, a) => n + (a.usage?.inputTokens ?? 0),
      0,
    ),
    knownOutputTokens: attempts.reduce(
      (n, a) => n + (a.usage?.outputTokens ?? 0),
      0,
    ),
    unknownAttempts: attempts.filter((a) => !a.final).length,
  }
}
