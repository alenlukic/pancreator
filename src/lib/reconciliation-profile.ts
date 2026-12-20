import {
  loadRepositoryChecks,
  type RepositoryChecksConfig,
} from './repository-checks.js'
import type { RunState } from './types.js'

const FALLBACK_RECONCILIATION_PRIORITY = ['fast', 'full']
/**
 * Determine the supported reconciliation fallback check profile when optional
 * `impacted` and `static` profiles are both unconfigured.
 */
export function resolveReconciliationFallbackProfile(
  root: string,
  workspace: string,
  state?: Pick<RunState, 'preflight'>,
  unavailable: readonly string[] = state?.preflight
    ?.optional_unconfigured_profiles ?? [],
): string | null {
  const recorded = state?.preflight?.reconciliation_fallback_profile

  if (recorded && FALLBACK_RECONCILIATION_PRIORITY.includes(recorded)) {
    return recorded.trim()
  }

  let checks: RepositoryChecksConfig

  try {
    checks = loadRepositoryChecks(root, workspace)
  } catch {
    return null
  }

  const impactedConfigured =
    !unavailable.includes('impacted') &&
    (checks.profiles.impacted?.commands.length ?? 0) > 0
  const staticConfigured =
    !unavailable.includes('static') &&
    (checks.profiles.static?.commands.length ?? 0) > 0

  if (impactedConfigured || staticConfigured) {
    return null
  }

  for (const preferred of FALLBACK_RECONCILIATION_PRIORITY) {
    if ((checks.profiles[preferred]?.commands.length ?? 0) > 0) {
      return preferred
    }
  }

  return null
}
