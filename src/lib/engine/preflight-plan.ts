import { fileExists, isRecord, readJson, resolveInside } from '../io.js'
import { loadState, statePath } from '../state.js'
import type { RunState } from '../types.js'
interface PlannedQaOperation {
  id: string
  argv: string[]
  cwd: string
  timeout_ms: number
}

export interface PlanHints {
  files: string[]
  qaOperations: PlannedQaOperation[]
}

export function readPlanHints(root: string, state: RunState): PlanHints {
  const files: string[] = []
  const qaOperations: PlannedQaOperation[] = []
  const candidatePaths: string[] = []

  if (state.approved_plan?.output_path) {
    candidatePaths.push(state.approved_plan.output_path)
  } else if (state.approved_plan?.run_id) {
    const planStatePath = statePath(root, state.approved_plan.run_id)

    if (fileExists(planStatePath)) {
      const planState = loadState(root, state.approved_plan.run_id)
      const latestPlan = [...planState.stage_history]
        .reverse()
        .find((item) => item.stage === 'plan' && item.outcome === 'success')

      if (latestPlan) {
        candidatePaths.push(latestPlan.output_path)
      }
    }
  }

  const localPlan = [...state.stage_history]
    .reverse()
    .find((item) => item.stage === 'plan' && item.outcome === 'success')

  if (localPlan) {
    candidatePaths.push(localPlan.output_path)
  }

  for (const relPath of new Set(candidatePaths)) {
    const absolute = resolveInside(root, relPath)

    if (!fileExists(absolute)) {
      continue
    }

    let parsed: unknown

    try {
      parsed = readJson(absolute)
    } catch {
      continue
    }

    if (!isRecord(parsed) || !isRecord(parsed.data)) {
      continue
    }

    const engineeringPlan = isRecord(parsed.data.engineering_plan)
      ? parsed.data.engineering_plan
      : null

    if (engineeringPlan && Array.isArray(engineeringPlan.files)) {
      for (const file of engineeringPlan.files) {
        if (typeof file === 'string' && file.trim().length > 0) {
          files.push(file.trim())
        }
      }
    }

    if (Array.isArray(parsed.data.test_plan)) {
      for (const item of parsed.data.test_plan) {
        if (!isRecord(item) || !isRecord(item.execution)) {
          continue
        }

        const operations = item.execution.operations

        if (!Array.isArray(operations)) {
          continue
        }

        for (const op of operations) {
          if (
            isRecord(op) &&
            typeof op.id === 'string' &&
            Array.isArray(op.argv) &&
            op.argv.length > 0 &&
            op.argv.every((arg) => typeof arg === 'string') &&
            typeof op.cwd === 'string'
          ) {
            qaOperations.push({
              id: op.id,
              argv: op.argv as string[],
              cwd: op.cwd,
              timeout_ms:
                typeof op.timeout_ms === 'number' && op.timeout_ms > 0
                  ? Math.min(op.timeout_ms, 10_000)
                  : 10_000,
            })
          }
        }
      }
    }
  }

  return { files, qaOperations }
}
