import path from 'node:path'

import {
  fileExists,
  isRecord,
  readText,
  sha256,
  writeJsonAtomic,
} from '../io.js'
import { resolveRunLayout } from '../run-layout.js'
import { codeStyleLanguage } from '../validators/code-style.js'
import type {
  RequirementValidationResult,
  ResolvedRequirement,
} from '../types.js'
import { getHandler } from './handlers.js'
import { loadRegistry } from './registry.js'
import { isValidHandlerStatus } from './types.js'

export interface RunRequirementOptions {
  root: string
  runId?: string
  requirement: ResolvedRequirement
  targetPath: string
  executor: 'agent' | 'harness'
  workspaceFingerprint?: string
  comparisonBase?: RequirementValidationResult['comparison_base']
  invocation?: Record<string, unknown>
  runState?: Record<string, unknown>
  catalog?: ReturnType<typeof loadRegistry>
  persist?: boolean
  /**
   * Why this target carries nothing this validator judges. Set by a caller
   * that already knows the artifact was never owed, so the run records a
   * stated not-applicable result instead of a failure per absent field.
   */
  notApplicable?: string
}

/** Resolve the on-disk path for a policy-bound requirement target. */
export function resolveRequirementTargetPath(
  requirement: ResolvedRequirement,
  fallbackPath: string,
  context?: Record<string, unknown>,
): string | null {
  if (requirement.resolved_target) {
    return requirement.resolved_target
  } else if (requirement.target === 'invocation.output.path') {
    const output = isRecord(context?.output) ? context.output : null

    return output && typeof output.path === 'string'
      ? output.path
      : fallbackPath
  } else if (requirement.target.startsWith('artifact:')) {
    const selector = requirement.target.slice('artifact:'.length)
    const artifactTargets = isRecord(context?.artifact_targets)
      ? context.artifact_targets
      : null

    if (artifactTargets && typeof artifactTargets[selector] === 'string') {
      return artifactTargets[selector]
    } else if (!/^\d+$/u.test(selector)) {
      return null
    }

    const index = Number(selector)
    const submittedArtifacts = Array.isArray(context?.artifacts)
      ? context.artifacts
      : []
    const invocationArtifacts = Array.isArray(context?.invocation_artifacts)
      ? context.invocation_artifacts
      : []
    const artifact = submittedArtifacts[index] ?? invocationArtifacts[index]

    if (isRecord(artifact) && typeof artifact.path === 'string') {
      return artifact.path
    }

    return null
  } else if (
    requirement.target === 'repository' ||
    requirement.target === '.'
  ) {
    return '.'
  } else {
    return fallbackPath
  }
}

/**
 * Classify a requirement target path by its location and extension, such as
 * `repository`, `stage-output-json`, `assessment-json`, `policy-json`,
 * `invocation-markdown`, `markdown-artifact`, or `source-file`. Returns
 * `unknown` when no rule matches.
 */
export function inferTargetKind(targetPath: string): string {
  if (targetPath === '.' || targetPath === 'repository') {
    return 'repository'
  } else if (targetPath.includes('/outputs/') && targetPath.endsWith('.json')) {
    return 'stage-output-json'
  } else if (
    targetPath.includes('/assessments/') &&
    targetPath.endsWith('.json')
  ) {
    return 'assessment-json'
  } else if (
    targetPath.includes('runtime/tune-harness/records/') &&
    targetPath.endsWith('.json')
  ) {
    return 'tune-record-json'
  } else if (
    targetPath.includes('governance/policies/') &&
    targetPath.endsWith('.json')
  ) {
    return 'policy-json'
  } else if (targetPath.includes('.delegation.md')) {
    return 'delegation-markdown'
  } else if (
    targetPath.includes('/invocations/') &&
    targetPath.endsWith('.md')
  ) {
    return 'invocation-markdown'
  } else if (targetPath.endsWith('.html')) {
    return 'html-artifact'
  } else if (targetPath.endsWith('.md') || targetPath.endsWith('.mdc')) {
    return 'markdown-artifact'
  } else if (codeStyleLanguage(targetPath)) {
    return 'source-file'
  } else {
    return 'unknown'
  }
}

/**
 * Return the stage slugs a stage-specific validator registry id applies to, or
 * an empty list when the registry is stage-neutral.
 */
export function registryStageSlugs(registryId: string): readonly string[] {
  const mapping: Record<string, readonly string[]> = {
    'INTAKE-VALIDATE-001': ['intake'],
    'PLAN-TRACE-VALIDATE-001': ['plan'],
    'COHORT-PLAN-VALIDATE-001': ['plan'],
    'CHILD-SPEC-VALIDATE-001': ['plan'],
    'IMPLEMENTATION-CLAIMS-VALIDATE-001': ['implement', 'remediate'],
    'MARSHAL-VALIDATE-001': ['implement'],
    'REVIEW-VALIDATE-001': ['review'],
    'QA-VALIDATE-001': ['test'],
    'RELEASE-VALIDATE-001': ['ship'],
    'DECOMPOSITION-VALIDATE-001': ['decompose'],
    'TARGET-REPO-PRIMER-VALIDATE-001': ['build-docs'],
    'HARNESS-REPAIR-VALIDATE-001': ['repair'],
    'INVESTIGATION-VALIDATE-001': ['investigate'],
    'SPOTFIX-VALIDATE-001': ['spotfix'],
    'INTERFACE-SCHEMA-VALIDATE-001': ['trace'],
  }

  return mapping[registryId] ?? []
}

/** Whether a registry is stage-neutral or explicitly supports this stage. */
export function registryAppliesToStage(
  registryId: string,
  stageSlug: string,
): boolean {
  const stages = registryStageSlugs(registryId)

  return stages.length === 0 || stages.includes(stageSlug)
}

function validationResultPath(
  root: string,
  runId: string,
  policyId: string,
  requirementId: string,
  executor: string,
): string {
  const safe = `${policyId}-${requirementId}-${executor}`.replaceAll(
    /[^a-zA-Z0-9_.-]/gu,
    '-',
  )

  return resolveRunLayout(root, runId).validation(`${safe}.json`).relative
}

/** Run one policy-bound requirement against an exact target. */
export function runRequirement(
  options: RunRequirementOptions,
): RequirementValidationResult {
  const startedAt = new Date().toISOString()
  const absoluteTarget = path.isAbsolute(options.targetPath)
    ? options.targetPath
    : path.join(options.root, options.targetPath)

  const catalog = options.catalog ?? loadRegistry(options.root)
  const entry = catalog.entries.get(options.requirement.registry_id)
  const handler = entry ? getHandler(entry.handler) : undefined
  const command = `pan requirements run --registry ${options.requirement.registry_id} --target ${options.targetPath}`

  if (!entry) {
    return buildResult(options, startedAt, command, {
      status: 'invalid',
      exit_code: 1,
      issues: [
        {
          code: 'registry.missing',
          message: `Unknown registry id ${options.requirement.registry_id}`,
        },
      ],
    })
  } else if (!handler) {
    return buildResult(options, startedAt, command, {
      status: 'invalid',
      exit_code: 1,
      handler: entry.handler,
      registry_version: entry.version,
      issues: [
        {
          code: 'handler.missing',
          message: `No handler registered for ${entry.handler}`,
        },
      ],
    })
  } else if (options.notApplicable) {
    const result = buildResult(options, startedAt, command, {
      status: 'not_applicable',
      exit_code: 0,
      handler: entry.handler,
      registry_version: entry.version,
      issues: [
        {
          code: 'target.not_applicable',
          message: options.notApplicable,
        },
      ],
    })

    return persistResult(options, result)
  } else if (!fileExists(absoluteTarget) && options.targetPath !== '.') {
    return buildResult(options, startedAt, command, {
      status: 'failed',
      exit_code: 1,
      handler: entry.handler,
      registry_version: entry.version,
      issues: [
        {
          code: 'target.missing',
          message: `Target does not exist: ${options.targetPath}`,
        },
      ],
    })
  }

  const targetChecksum =
    fileExists(absoluteTarget) && options.targetPath !== '.'
      ? sha256(readText(absoluteTarget))
      : undefined

  const handlerResult = handler({
    root: options.root,
    targetPath: options.targetPath,
    requirement: {
      policy_id: options.requirement.policy_id,
      requirement_id: options.requirement.requirement_id,
      registry_id: options.requirement.registry_id,
      arguments: options.requirement.arguments,
    },
    catalog,
    invocation: options.invocation,
    runState: options.runState,
  })

  if (!isValidHandlerStatus(handlerResult.status)) {
    return buildResult(options, startedAt, command, {
      status: 'invalid',
      exit_code: 1,
      handler: entry.handler,
      registry_version: entry.version,
      target_checksum: targetChecksum,
      issues: [
        {
          code: 'handler.malformed',
          message: `Handler returned invalid status: ${String(handlerResult.status)}`,
        },
      ],
    })
  }

  if (fileExists(absoluteTarget) && options.targetPath !== '.') {
    const afterChecksum = sha256(readText(absoluteTarget))

    if (targetChecksum && afterChecksum !== targetChecksum) {
      return buildResult(options, startedAt, command, {
        status: 'failed',
        exit_code: 1,
        handler: entry.handler,
        registry_version: entry.version,
        target_checksum: targetChecksum,
        issues: [
          {
            code: 'target.stale',
            message: `Target changed during validation: ${options.targetPath}`,
          },
        ],
      })
    }
  }

  const result = buildResult(options, startedAt, command, {
    status: handlerResult.status,
    exit_code: satisfiedStatus(handlerResult.status) ? 0 : 1,
    handler: entry.handler,
    registry_version: entry.version,
    target_checksum: targetChecksum,
    issues: handlerResult.issues.slice(0, 50),
    evidence_paths: handlerResult.evidence_paths ?? [],
  })

  return persistResult(options, result)
}

/** Write the result as run evidence and name that evidence in the result. */
function persistResult(
  options: RunRequirementOptions,
  result: RequirementValidationResult,
): RequirementValidationResult {
  if (options.persist === false || !options.runId) {
    return result
  }

  const evidencePath = validationResultPath(
    options.root,
    options.runId,
    options.requirement.policy_id,
    options.requirement.requirement_id,
    options.executor,
  )

  writeJsonAtomic(path.join(options.root, evidencePath), result)

  result.evidence_paths = [evidencePath, ...result.evidence_paths]

  return result
}

function buildResult(
  options: RunRequirementOptions,
  startedAt: string,
  command: string,
  fields: {
    status: RequirementValidationResult['status']
    exit_code: number
    handler?: string
    registry_version?: string
    target_checksum?: string
    issues: RequirementValidationResult['issues']
    evidence_paths?: string[]
  },
): RequirementValidationResult {
  return {
    schema_version: 1,
    requirement_id: options.requirement.requirement_id,
    policy_id: options.requirement.policy_id,
    registry_id: options.requirement.registry_id,
    registry_version: fields.registry_version ?? '0',
    handler: fields.handler ?? 'unknown',
    command,
    target_path: options.targetPath,
    ...(fields.target_checksum
      ? { target_checksum: fields.target_checksum }
      : {}),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    exit_code: fields.exit_code,
    status: fields.status,
    executor: options.executor,
    issues: fields.issues,
    evidence_paths: fields.evidence_paths ?? [],
    ...(options.workspaceFingerprint
      ? { workspace_fingerprint: options.workspaceFingerprint }
      : {}),
    ...(options.comparisonBase
      ? { comparison_base: options.comparisonBase }
      : {}),
  }
}

/**
 * Report whether a requirement target changed during validation: true only when
 * a before checksum exists and differs from the after checksum.
 */
export function isStaleTarget(
  beforeChecksum: string | undefined,
  afterChecksum: string,
): boolean {
  return Boolean(beforeChecksum && beforeChecksum !== afterChecksum)
}

/**
 * A validator that judged nothing satisfies its requirement as much as one
 * that judged everything and passed.
 */
function satisfiedStatus(
  status: RequirementValidationResult['status'],
): boolean {
  return status === 'passed' || status === 'not_applicable'
}

/**
 * Report whether a requirement validation result satisfies its requirement:
 * status `passed` or `not_applicable` with exit code 0.
 */
export function isPassingResult(result: RequirementValidationResult): boolean {
  return satisfiedStatus(result.status) && result.exit_code === 0
}
