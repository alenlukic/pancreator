import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { invariant } from '../errors.js'
import {
  fileExists,
  readJson,
  readText,
  resolveInside,
  sha256,
  toRepoRelative,
  writeJsonAtomic,
} from '../io.js'
import { isSelfDevelopmentInstallation } from '../project-config/resolve.js'
import {
  classifyIntake,
  SELF_DEVELOPMENT_LAYERS,
  TARGET_LAYERS,
  type IntakeClassification,
  type IntakeEstimate,
  type RouteStep,
} from './classification.js'

export const INTAKE_RECORD_SCHEMA_VERSION = 1

export type IntakeStart =
  | {
      kind: 'workflow'
      workflow: string
      source: 'route' | 'operator'
      reason: string | null
    }
  | { kind: 'decompose'; command: '/pan-decompose' }

export interface IntakeClassificationEntry {
  classified_at: string
  installation: 'self_development' | 'target'
  estimate: {
    sloc: number
    tssrfs: number
    modules: number
    layers: string[]
  }
  size_class: IntakeClassification['sizeClass']
  integration: boolean
  new_integration_points: boolean
  rationale: string
  route: RouteStep[]
  start: IntakeStart
  reclassification_reason: string | null
}

export interface IntakeRecord {
  schema_version: number
  request: string
  request_sha256: string
  augmented_request: { path: string; sha256: string } | null
  current: IntakeClassificationEntry
  history: IntakeClassificationEntry[]
}

export interface RecordIntakeOptions {
  root: string
  request: string
  estimate: IntakeEstimate
  rationale: string
  augmented?: string
  operatorWorkflow?: string
  reason?: string
  now?: Date
}

/** Layer names an estimate may use in this installation. */
export function intakeLayerVocabulary(root: string): readonly string[] {
  return isSelfDevelopmentInstallation(root)
    ? SELF_DEVELOPMENT_LAYERS
    : TARGET_LAYERS
}

/**
 * Record path for a request, keyed by its file stem so the record survives
 * `pan init` moving the request from the queue.
 */
export function intakeRecordPath(root: string, request: string): string {
  const stem = path.basename(request, path.extname(request))

  return path.join(root, 'runtime', 'intake', stem, 'classification.json')
}

/** Locate records left under a legacy inbox stem by older maintenance versions.
 * A renamed filename alone is not authority: match the legacy slug and the
 * preserved request bytes, and refuse ambiguous records. No files are copied.
 */
export function locateIntakeRecord(
  root: string,
  request: string,
  preservedRequest?: string,
): { path: string; record: IntakeRecord } | null {
  const direct = intakeRecordPath(root, request)

  if (fileExists(direct)) {
    return { path: direct, record: readJson(direct) as IntakeRecord }
  }

  const stem = path.basename(request, path.extname(request))
  const temporal = /^\d+_[A-Z][a-z]{2}-\d{2}-\d{4}_(.+)$/u.exec(stem)
  const directory = path.dirname(path.dirname(direct))

  if (!temporal || !existsSync(directory)) {
    return null
  }

  const contentPath = resolveInside(root, preservedRequest ?? request)

  if (!fileExists(contentPath)) {
    return null
  }

  const digest = sha256(readText(contentPath))
  const matches = readdirSync(directory, { withFileTypes: true }).flatMap(
    (entry) => {
      if (!entry.isDirectory()) {
        return []
      }

      const legacySlug = entry.name
        .replace(/^(?:request-)?\d{8}T\d{6}(?:\d{3})?Z-?/u, '')
        .replace(/^\d{4}-\d{2}-\d{2}-?/u, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .replace(/^-+|-+$/gu, '')

      if (
        !legacySlug ||
        (temporal[1] !== legacySlug &&
          !(
            temporal[1].startsWith(`${legacySlug}-`) &&
            /^\d+$/u.test(temporal[1].slice(legacySlug.length + 1))
          ))
      ) {
        return []
      }

      const candidate = path.join(directory, entry.name, 'classification.json')

      if (!fileExists(candidate)) {
        return []
      }

      const record = readJson(candidate) as IntakeRecord
      const recordedStem = path.basename(
        record.request,
        path.extname(record.request),
      )

      if (recordedStem !== entry.name && recordedStem !== stem) {
        return []
      }

      if (recordedStem === stem) {
        return [{ path: candidate, record }]
      }

      const oldName = path.basename(record.request)
      const inbox = path.join(root, 'runtime', 'inbox')

      if (
        ['', 'queue', 'active', 'complete', 'canceled', 'archive'].some(
          (status) => fileExists(path.join(inbox, status, oldName)),
        )
      ) {
        return []
      }

      if (record.request_sha256 === digest) {
        return [{ path: candidate, record }]
      }

      return []
    },
  )
  invariant(
    matches.length <= 1,
    `Ambiguous intake classification for ${request}.`,
    { code: 'INTAKE_RECORD_AMBIGUOUS' },
  )
  return matches[0] ?? null
}

export function readIntakeRecord(
  root: string,
  request: string,
): IntakeRecord | null {
  const located = locateIntakeRecord(root, request)

  if (!located) {
    return null
  }

  return located.path === intakeRecordPath(root, request)
    ? located.record
    : { ...located.record, request: toRepoRelative(root, request) }
}

/**
 * First step the supervisor takes. An operator workflow wins; a route
 * workflow that is not installed is refused.
 */
export function resolveIntakeStart(
  route: readonly RouteStep[],
  isInstalled: (workflow: string) => boolean,
  operatorWorkflow?: string,
): IntakeStart {
  if (operatorWorkflow) {
    invariant(
      isInstalled(operatorWorkflow),
      `Operator workflow ${operatorWorkflow} is not installed.`,
      { code: 'UNKNOWN_WORKFLOW' },
    )

    return {
      kind: 'workflow',
      workflow: operatorWorkflow,
      source: 'operator',
      reason: null,
    }
  }

  const [first] = route

  invariant(first, 'An intake route needs at least one step.')

  for (const step of route) {
    const workflow = step === 'decompose' ? 'planning' : step

    invariant(
      isInstalled(workflow),
      `Route workflow ${workflow} is not installed.`,
      { code: 'UNKNOWN_WORKFLOW' },
    )
  }

  if (first === 'decompose') {
    return { kind: 'decompose', command: '/pan-decompose' }
  }

  return { kind: 'workflow', workflow: first, source: 'route', reason: null }
}

/**
 * Classifies a request and appends the result to its durable record. A
 * request that already holds a record needs a reclassification reason.
 */
export function recordIntakeClassification(
  options: RecordIntakeOptions,
): IntakeRecord {
  const { root } = options
  const request = toRepoRelative(root, options.request)
  const requestPath = resolveInside(root, request)

  invariant(fileExists(requestPath), `Request file not found: ${request}`, {
    code: 'REQUEST_NOT_FOUND',
  })

  const rationale = options.rationale.trim()

  invariant(rationale.length > 0, 'Intake classification needs a rationale.', {
    code: 'INVALID_INTAKE_ESTIMATE',
  })

  const located = locateIntakeRecord(root, request)
  const existing = located?.record ?? null
  const reason = options.reason?.trim() || null

  invariant(
    existing === null || reason !== null,
    `Request ${request} is already classified; pass --reason to reclassify it.`,
    { code: 'RECLASSIFY_REASON_REQUIRED' },
  )

  const classification = classifyIntake(
    options.estimate,
    intakeLayerVocabulary(root),
  )
  const start = resolveIntakeStart(
    classification.route,
    (workflow) =>
      fileExists(
        path.join(root, 'library', 'workflows', workflow, 'workflow.json'),
      ),
    options.operatorWorkflow,
  )
  const entry: IntakeClassificationEntry = {
    classified_at: (options.now ?? new Date()).toISOString(),
    installation: isSelfDevelopmentInstallation(root)
      ? 'self_development'
      : 'target',
    estimate: {
      sloc: options.estimate.sloc,
      tssrfs: options.estimate.tssrfs,
      modules: options.estimate.modules,
      layers: [...new Set(options.estimate.layers)],
    },
    size_class: classification.sizeClass,
    integration: classification.integration,
    new_integration_points: classification.newIntegrationPoints,
    rationale,
    route: classification.route,
    start,
    reclassification_reason: existing === null ? null : reason,
  }
  const record: IntakeRecord = {
    schema_version: INTAKE_RECORD_SCHEMA_VERSION,
    request,
    request_sha256: sha256(readText(requestPath)),
    augmented_request: options.augmented
      ? augmentedReference(root, options.augmented)
      : (existing?.augmented_request ?? null),
    current: entry,
    history: [...(existing?.history ?? []), entry],
  }

  writeJsonAtomic(located?.path ?? intakeRecordPath(root, request), record)

  return record
}

function augmentedReference(
  root: string,
  augmented: string,
): NonNullable<IntakeRecord['augmented_request']> {
  const relative = toRepoRelative(root, augmented)
  const absolute = resolveInside(root, relative)

  invariant(fileExists(absolute), `Augmented request not found: ${relative}`, {
    code: 'REQUEST_NOT_FOUND',
  })

  return { path: relative, sha256: sha256(readText(absolute)) }
}
