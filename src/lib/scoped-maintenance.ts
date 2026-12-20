/** Explicit maintenance scopes never advance the legacy global checkpoint. */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { invariant } from './errors.js'
import { assertRepositoryCheckWorkspace } from './repository-checks/paths.js'
import { isSelfDevelopmentInstallation } from './project-config.js'
import { isEligibleWorkspacePath } from './conform.js'
import { isProtectedWorkspacePath } from './workspace/protected-paths.js'
import { sha256, writeJsonAtomic } from './io.js'
import {
  selectChanges,
  selectedText,
  type ChangeSelection,
  type ResolvedChangeSelection,
} from './goals/change-scope.js'
import {
  analyzeSimplifiedEnglish,
  extractMarkdownProse,
  extractPolicyInstructionProse,
} from './validators/simplified-english.js'
import { analyzeCodeStyle, codeStyleLanguage } from './validators/code-style.js'

/** A commit/range is immutable and report-only. Dirty selection is bound to
 * the exact worktree, base, index and content. The result gives eligibility,
 * not authorization to edit. Existing policy and custody checks still apply. */
export function scanScopedMaintenance(
  installation: string,
  workspace: string,
  kind: 'conform' | 'style',
  selection: ChangeSelection,
  checkpoint = false,
  repairOf?: string,
) {
  assertRepositoryCheckWorkspace(installation, workspace)
  const scope = selectChanges(workspace, selection)
  const self = isSelfDevelopmentInstallation(installation)
  const nested = path.relative(scope.root, path.resolve(installation))
  const harnessPrefix =
    nested && !nested.startsWith('..') && !path.isAbsolute(nested)
      ? `${nested}/`
      : null

  const files = scope.changes
    .filter(
      ({ path: relative }) =>
        !isProtectedWorkspacePath(relative) &&
        !relative.startsWith('runtime/') &&
        (kind === 'conform'
          ? isEligibleWorkspacePath(relative, self)
          : codeStyleLanguage(relative) !== null),
    )
    .map((change) => {
      const editable =
        scope.kind === 'dirty' &&
        change.path !== 'CHANGELOG.md' &&
        (!harnessPrefix || !change.path.startsWith(harnessPrefix))
      const exists = change.after !== null
      const content = exists ? selectedText(scope, change) : ''
      const issues = !exists
        ? []
        : kind === 'style'
          ? analyzeCodeStyle(change.path, content)
          : analyzeSimplifiedEnglish(
              change.path.endsWith('.json')
                ? extractPolicyInstructionProse(content)
                : extractMarkdownProse(content),
            )
      return {
        relative_path: change.path,
        exists,
        editable,
        sha256: exists ? sha256(content) : null,
        issues,
      }
    })

  // Re-resolve by immutable commit IDs rather than a moving branch name.
  const resolved: ChangeSelection =
    scope.kind === 'dirty'
      ? { kind: 'dirty', base: scope.base }
      : { kind: scope.kind, base: scope.base, head: scope.head }
  invariant(
    sha256(selectChanges(scope.root, resolved)) === sha256(scope),
    'Maintenance selection changed while scanning',
  )
  const scopeDigest = sha256({ kind, scope })
  const scanPath = `runtime/cache/scoped-maintenance/${kind}/scans/${scopeDigest}.json`

  if (repairOf !== undefined) {
    invariant(
      checkpoint && scope.kind === 'dirty' && /^[a-f0-9]{64}$/u.test(repairOf),
      'Repair checkpoint requires a prior dirty scan digest',
    )
    const prior = JSON.parse(
      readFileSync(
        path.join(
          installation,
          `runtime/cache/scoped-maintenance/${kind}/scans/${repairOf}.json`,
        ),
        'utf8',
      ),
    ) as {
      scope: ResolvedChangeSelection
      scope_digest: string
      files: {
        relative_path: string
        exists: boolean
        editable: boolean
        issues: unknown[]
      }[]
    }
    invariant(
      prior.scope_digest === repairOf &&
        sha256({ kind, scope: prior.scope }) === repairOf &&
        prior.scope.kind === 'dirty' &&
        prior.scope.root === scope.root &&
        prior.scope.base === scope.base &&
        prior.scope.head === scope.head &&
        prior.scope.indexDigest === scope.indexDigest,
      'Repair checkpoint scope or index mismatch',
    )
    const permitted = new Set(
      prior.files
        .filter(
          (file) => file.editable && file.exists && file.issues.length > 0,
        )
        .map((file) => file.relative_path),
    )
    const old = new Map(
      prior.scope.changes.map((change) => [change.path, change]),
    )
    const next = new Map(scope.changes.map((change) => [change.path, change]))

    for (const relative of new Set([...old.keys(), ...next.keys()])) {
      const before = old.get(relative)
      const after = next.get(relative)

      if (sha256(before ?? null) === sha256(after ?? null)) {
        continue
      }

      invariant(
        permitted.has(relative) &&
          before &&
          after &&
          after.after !== null &&
          before.afterMode === after.afterMode,
        `Repair changed an unselected path or file identity: ${relative}`,
      )
    }
  }
  const checkpointPath = `runtime/cache/scoped-maintenance/${kind}/${scopeDigest}.json`
  // Report-only historical issues are still failures of this scoped scan.
  const failed = files.some((file) => file.issues.length > 0)
  const result = {
    schema_version: 1,
    status: failed ? (checkpoint ? 'blocked' : 'failed') : 'passed',
    scope,
    scope_digest: scopeDigest,
    scan_path: scanPath,
    repair_of: repairOf ?? null,
    files,
    checkpoint_path: checkpointPath,
    wrote_checkpoint: checkpoint && !failed,
    checked_at: new Date().toISOString(),
  }

  if (!checkpoint) {
    writeJsonAtomic(path.join(installation, scanPath), result)
  }

  if (result.wrote_checkpoint) {
    writeJsonAtomic(path.join(installation, checkpointPath), result)
  }

  return result
}
