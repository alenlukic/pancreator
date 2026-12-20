import path from 'node:path'

import {
  fileExists,
  isRecord,
  readJson,
  readText,
  resolveInside,
  sha256,
} from './io.js'

/**
 * How one acceptance criterion is proven (`PLAN-002`, `VERIFY-001`).
 *
 * - `test`: a gate lane proves it.
 * - `review`: reading the code proves it.
 * - `live`: it needs a browser or app check, which QA runs.
 * - `observe`: it needs a signal after ship, so verify defers it.
 */
export const ACCEPTANCE_PROOF_TYPES = [
  'test',
  'review',
  'live',
  'observe',
] as const

export type AcceptanceProof = (typeof ACCEPTANCE_PROOF_TYPES)[number]

/** Type guard: true when the value is one of `ACCEPTANCE_PROOF_TYPES`. */
export function isAcceptanceProof(value: unknown): value is AcceptanceProof {
  return (
    typeof value === 'string' &&
    (ACCEPTANCE_PROOF_TYPES as readonly string[]).includes(value)
  )
}

const MILLISECONDS_PER_WINDOW_UNIT: Readonly<Record<string, number>> = {
  h: 60 * 60 * 1_000,
  d: 24 * 60 * 60 * 1_000,
  w: 7 * 24 * 60 * 60 * 1_000,
}

/** The window forms an `observe` criterion's ship observation accepts. */
export const OBSERVATION_WINDOW_FORMS = '<n>h, <n>d, or <n>w'

/**
 * Milliseconds a `<n>h`, `<n>d`, or `<n>w` observation window spans, or null.
 * It lives here rather than in `observations.ts` so the ship validator can
 * refuse an unparseable window without importing run-state loading.
 */
export function observationWindowMs(window: string): number | null {
  const match = /^\s*(\d+)\s*(h|hours?|d|days?|w|weeks?)\s*$/iu.exec(window)

  if (!match) {
    return null
  }

  const amount = Number(match[1])
  const unitKey = match[2]?.[0]?.toLowerCase()
  const unit = unitKey ? MILLISECONDS_PER_WINDOW_UNIT[unitKey] : undefined

  return unit === undefined || amount <= 0 ? null : amount * unit
}

/**
 * Proof of each criterion a run carries, keyed by criterion id. `null` marks
 * a criterion that declares no valid proof, such as one from a plan written
 * before the field existed.
 */
export type AcceptanceProofs = Map<string, AcceptanceProof | null>

/** Criterion proofs of a plan output's `data.acceptance_criteria`. */
export function acceptanceProofsFromPlanData(data: unknown): AcceptanceProofs {
  const criteria =
    isRecord(data) && Array.isArray(data.acceptance_criteria)
      ? data.acceptance_criteria
      : []
  const proofs: AcceptanceProofs = new Map()

  for (const item of criteria) {
    if (isRecord(item) && typeof item.id === 'string') {
      proofs.set(item.id, isAcceptanceProof(item.proof) ? item.proof : null)
    }
  }

  return proofs
}

/**
 * One criterion line of a specification's `Acceptance criteria` section, in
 * the form `1. AC-001 [proof: live] <statement>`. The raw tag is kept so a
 * validator can name an unknown value rather than report it as absent.
 */
export interface AcceptanceCriterionLine {
  id: string
  /** Tag value as written, lowercased; null when the line carries no tag. */
  tag: string | null
}

const CRITERION_LINE =
  /^\s*(?:[-*+]|\d+[.)])\s+[*_`]*(AC-[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*)[*_`]*(.*)$/u
const PROOF_TAG = /\[proof:\s*([A-Za-z_-]+)\s*\]/iu

function acceptanceSections(content: string): string[] {
  const sections: string[] = []
  let body: string[] | null = null

  for (const line of content.split('\n')) {
    if (/^#{1,6}\s+Acceptance criteria\s*$/iu.test(line.trim())) {
      if (body !== null) {
        sections.push(body.join('\n'))
      }

      body = []
    } else if (/^#{1,6}\s+\S/u.test(line.trim())) {
      if (body !== null) {
        sections.push(body.join('\n'))
      }

      body = null
    } else {
      body?.push(line)
    }
  }

  if (body !== null) {
    sections.push(body.join('\n'))
  }

  return sections
}

export interface AcceptanceCriterionStatement extends AcceptanceCriterionLine {
  statement: string
}

function criterionStatements(section: string): AcceptanceCriterionStatement[] {
  const criteria: AcceptanceCriterionStatement[] = []

  for (const line of section.split('\n')) {
    const match = CRITERION_LINE.exec(line)

    if (match) {
      criteria.push({
        id: match[1],
        tag: PROOF_TAG.exec(match[2])?.[1]?.toLowerCase() ?? null,
        statement: match[2].replace(PROOF_TAG, '').trim(),
      })
    } else {
      const previous = criteria.at(-1)

      if (previous) {
        previous.statement += `\n${line}`
      }
    }
  }

  return criteria
}

/** Criteria and wrapped statements from every authored acceptance section. */
export function acceptanceCriterionStatements(
  content: string,
): AcceptanceCriterionStatement[] {
  return acceptanceSections(content).flatMap(criterionStatements)
}

/** Every criterion line of a Markdown specification's acceptance section. */
export function acceptanceCriterionLines(
  content: string,
): AcceptanceCriterionLine[] {
  const section = acceptanceSections(content)[0]
  return section === undefined
    ? []
    : criterionStatements(section).map(({ id, tag }) => ({ id, tag }))
}

/** Criterion proofs a Markdown specification's criterion lines declare. */
export function acceptanceProofsFromMarkdown(
  content: string,
): AcceptanceProofs {
  const proofs: AcceptanceProofs = new Map()

  for (const line of acceptanceCriterionLines(content)) {
    proofs.set(line.id, isAcceptanceProof(line.tag) ? line.tag : null)
  }

  return proofs
}

function readRelativeText(root: string, relativePath: string): string | null {
  try {
    const absolute = resolveInside(root, relativePath)

    return fileExists(absolute) ? readText(absolute) : null
  } catch {
    return null
  }
}

function readRelativeJson(root: string, relativePath: string): unknown {
  try {
    const absolute = resolveInside(root, relativePath)

    return fileExists(absolute) ? readJson(absolute) : null
  } catch {
    return null
  }
}

/**
 * Child specifications a cohort session lists, for a release run whose
 * acceptance criteria live in them rather than in a plan of its own.
 */
function cohortChildSpecPaths(root: string, cohortId: string): string[] {
  const session = readRelativeJson(
    root,
    path.join('runtime', 'logs', 'cohorts', cohortId, 'state.json'),
  )

  if (!isRecord(session) || !Array.isArray(session.chunks)) {
    return []
  }

  return session.chunks.flatMap((chunk) =>
    isRecord(chunk) &&
    typeof chunk.child_spec_path === 'string' &&
    chunk.abandoned === undefined
      ? [chunk.child_spec_path]
      : [],
  )
}

/** Structured criteria from the latest successful plan, without rewriting the ratified output. */
function latestPlanData(
  root: string,
  state: Record<string, unknown> | undefined,
): unknown {
  if (!state) {
    return null
  }

  const history = Array.isArray(state.stage_history) ? state.stage_history : []
  const plan = [...history]
    .reverse()
    .find(
      (item) =>
        isRecord(item) &&
        item.stage === 'plan' &&
        item.outcome === 'success' &&
        typeof item.output_path === 'string',
    ) as Record<string, unknown> | undefined

  const value = plan ? readRelativeJson(root, plan.output_path as string) : null
  return isRecord(value) ? value.data : null
}

/**
 * A routed delivery may inherit a parent plan covering several chunks.
 * Keep the proof scope of the current specification, and never use a changed parent.
 */
export function integrationPlanData(
  root: string,
  state: Record<string, unknown> | undefined,
): unknown {
  const own = latestPlanData(root, state)

  if (own || !isRecord(state?.approved_plan)) {
    return own
  }

  const parent = state.approved_plan

  if (typeof parent.output_path !== 'string') {
    return null
  }

  const content = readRelativeText(root, parent.output_path)

  if (!content || sha256(content) !== parent.sha256) {
    return null
  }

  const value: unknown = JSON.parse(content)

  if (
    !isRecord(value) ||
    !isRecord(value.data) ||
    !Array.isArray(value.data.acceptance_criteria)
  ) {
    return null
  }

  const scope = runAcceptanceProofs(root, state)
  return {
    acceptance_criteria: value.data.acceptance_criteria.filter(
      (item) =>
        isRecord(item) && typeof item.id === 'string' && scope.has(item.id),
    ),
  }
}

/**
 * The criterion proofs of a run, from the most authoritative source it has:
 * its own latest successful plan output, then the child specifications a
 * release run lists, then the request specification. An empty map means no
 * source names a criterion, which a caller treats as unknown.
 *
 * The state is read loosely because the stage validators receive it as an
 * untyped record.
 */
export function runAcceptanceProofs(
  root: string,
  state: Record<string, unknown> | undefined,
): AcceptanceProofs {
  if (!state) {
    return new Map()
  }

  const proofs = acceptanceProofsFromPlanData(latestPlanData(root, state))

  if (proofs.size > 0) {
    return proofs
  }

  const cohort = isRecord(state.cohort) ? state.cohort : null

  if (cohort?.role === 'release' && typeof cohort.cohort_id === 'string') {
    const proofs: AcceptanceProofs = new Map()

    for (const specPath of cohortChildSpecPaths(root, cohort.cohort_id)) {
      const content = readRelativeText(root, specPath)

      for (const [id, proof] of acceptanceProofsFromMarkdown(content ?? '')) {
        proofs.set(id, proof)
      }
    }

    return proofs
  }

  const request = isRecord(state.request) ? state.request : null
  const requestPath =
    typeof request?.stored_path === 'string' ? request.stored_path : null
  const content = requestPath ? readRelativeText(root, requestPath) : null

  return content ? acceptanceProofsFromMarkdown(content) : new Map()
}

/**
 * File extensions of a user-facing surface: markup, styles, and the component
 * formats of the common web frameworks. A change that touches one launches QA
 * even when no criterion is `live`, so a rendered surface never ships without
 * a browser check (`VERIFY-001`, `BROWSER-001`).
 */
export const USER_FACING_EXTENSIONS = [
  '.tsx',
  '.jsx',
  '.vue',
  '.svelte',
  '.html',
  '.css',
  '.scss',
] as const

/** Whether a workspace path names a user-facing surface file. */
export function isUserFacingPath(relativePath: string): boolean {
  const extension = path.extname(relativePath).toLowerCase()

  return (USER_FACING_EXTENSIONS as readonly string[]).includes(extension)
}

/** Stages whose output records the paths an implementation changed. */
const IMPLEMENTATION_STAGES = new Set(['implement', 'consolidate', 'remediate'])

/** The paths one plan or implementation output declares. */
function declaredOutputPaths(stage: string, value: unknown): unknown[] {
  const data = isRecord(value) && isRecord(value.data) ? value.data : null

  if (stage === 'plan') {
    const plan = isRecord(data?.engineering_plan) ? data.engineering_plan : null

    return plan && Array.isArray(plan.files)
      ? plan.files.map((file) => (isRecord(file) ? file.path : null))
      : []
  }

  const implementation = isRecord(data?.implementation)
    ? data.implementation
    : null

  return implementation && Array.isArray(implementation.changed_files)
    ? implementation.changed_files
    : []
}

/**
 * The paths a run's change touches, as its records declare them: the files of
 * the latest successful plan's `engineering_plan`, and the `changed_files` of
 * the latest successful output of each implementing stage. A stage without a
 * readable output contributes nothing.
 *
 * The state is read loosely because the stage validators receive it as an
 * untyped record.
 */
export function runDeclaredChangePaths(
  root: string,
  state: Record<string, unknown> | undefined,
): string[] {
  const history = Array.isArray(state?.stage_history) ? state.stage_history : []
  const latest = new Map<string, string>()

  for (const item of history) {
    if (
      isRecord(item) &&
      typeof item.stage === 'string' &&
      (item.stage === 'plan' || IMPLEMENTATION_STAGES.has(item.stage)) &&
      item.outcome === 'success' &&
      typeof item.output_path === 'string'
    ) {
      latest.set(item.stage, item.output_path)
    }
  }

  const paths = new Set<string>()

  for (const [stage, outputPath] of latest) {
    for (const entry of declaredOutputPaths(
      stage,
      readRelativeJson(root, outputPath),
    )) {
      if (typeof entry === 'string' && entry.length > 0) {
        paths.add(entry)
      }
    }
  }

  return [...paths]
}

/** Why QA runs or not on this visit, from the run's criterion proofs. */
export type LiveCriteriaDecision =
  | { run: true; reason: string }
  | { run: false; reason: string }

/** At most this many paths are named in a decision reason. */
const REASON_PATH_LIMIT = 5

/**
 * Whether the run needs QA on this visit (`VERIFY-001`).
 *
 * QA runs for any `live` criterion, and for a change whose declared paths
 * touch a user-facing surface. It also runs when the proofs are unknown: no
 * criterion found, or one without a valid proof. That keeps a legacy or
 * unplanned request on the full topology rather than silently dropping QA.
 */
export function liveCriteriaDecision(
  proofs: AcceptanceProofs,
  changePaths: readonly string[] = [],
): LiveCriteriaDecision {
  if (proofs.size === 0) {
    return {
      run: true,
      reason: 'no acceptance criterion with a proof type was found',
    }
  }

  const untagged = [...proofs].filter(([, proof]) => proof === null)

  if (untagged.length > 0) {
    return {
      run: true,
      reason:
        'acceptance criteria carry no proof type: ' +
        untagged.map(([id]) => id).join(', '),
    }
  }

  const live = [...proofs].filter(([, proof]) => proof === 'live')

  if (live.length > 0) {
    return {
      run: true,
      reason:
        'acceptance criteria need a live check: ' +
        live.map(([id]) => id).join(', '),
    }
  }

  const surfaces = changePaths.filter(isUserFacingPath)

  if (surfaces.length > 0) {
    const named = surfaces.slice(0, REASON_PATH_LIMIT).join(', ')
    const more =
      surfaces.length > REASON_PATH_LIMIT
        ? ` and ${surfaces.length - REASON_PATH_LIMIT} more`
        : ''

    return {
      run: true,
      reason: `the change touches a user-facing surface: ${named}${more}`,
    }
  }

  const counts = ACCEPTANCE_PROOF_TYPES.flatMap((type) => {
    const count = [...proofs.values()].filter((proof) => proof === type).length

    return count > 0 ? [`${count} ${type}`] : []
  })

  return {
    run: false,
    reason:
      `no acceptance criterion has proof \`live\` (${counts.join(', ')}) ` +
      'and the change touches no user-facing surface. The test each `test` ' +
      'criterion names and the gate evidence prove it, the reviewer proves ' +
      '`review` criteria, and `observe` criteria wait for a signal after ship',
  }
}
