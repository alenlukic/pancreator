import { invariant } from '../errors.js'
import { isEvidenceGapResult } from '../evidence-gaps.js'
import { isRecord, sha256 } from '../io.js'

export interface ReportCriterion {
  id: string
  result: 'pass' | 'fail' | 'gap'
  source: Record<string, unknown>
}

/** Decode both output layouts without converting a proof gap into a pass.
 * The original report is retained by the caller as a digest-bound receipt.
 * An inconsistent pair must be reconciled rather than picked by precedence. */
export function decodeGoalAcceptance(report: unknown): ReportCriterion[] {
  invariant(isRecord(report) && isRecord(report.data), 'Missing report data', {
    code: 'INVALID_GOAL_REPORT',
  })
  const data = report.data
  const flat = data.acceptance_results
  const nested = isRecord(data.verify)
    ? data.verify.acceptance_results
    : undefined
  const decode = (value: unknown): ReportCriterion[] => {
    invariant(Array.isArray(value), 'Acceptance results must be an array', {
      code: 'INVALID_GOAL_REPORT',
    })
    const ids = new Set<string>()
    return value.map((item) => {
      invariant(
        isRecord(item) &&
          typeof item.id === 'string' &&
          item.id.trim() &&
          !ids.has(item.id) &&
          (item.result === 'pass' ||
            item.result === 'fail' ||
            isEvidenceGapResult(item.result)),
        'Invalid or duplicate criterion result',
        { code: 'INVALID_GOAL_REPORT' },
      )
      ids.add(item.id)
      return {
        id: item.id,
        result: isEvidenceGapResult(item.result)
          ? 'gap'
          : (item.result as 'pass' | 'fail'),
        source: item,
      }
    })
  }
  invariant(
    flat !== undefined || nested !== undefined,
    'Missing acceptance results',
    { code: 'INVALID_GOAL_REPORT' },
  )
  const result = decode(flat !== undefined ? flat : nested)

  if (flat !== undefined && nested !== undefined) {
    const other = decode(nested)
    const normalized = (items: ReportCriterion[]) =>
      [...items]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(({ id, result, source }) => ({
          id,
          result,
          source: { ...source, result },
        }))
    invariant(
      sha256(normalized(result)) === sha256(normalized(other)),
      'Conflicting acceptance result layouts',
      { code: 'CONTRADICTORY_GOAL_REPORT' },
    )
  }
  return result
}
