import path from 'node:path'

import { PanError } from '../errors.js'
import { planningCorrectionBundle } from '../render/contract.js'
import { isHarnessShellCriterion } from '../validation/stage-output.js'
import {
  fileExists,
  isRecord,
  readJson,
  readText,
  resolveInside,
  writeJsonAtomic,
} from '../io.js'
import type {
  Invocation,
  InvocationAttestation,
  InvocationContractGuidance,
  JsonTypeName,
  StageOutput,
} from '../types.js'

/**
 * One filled-in item per array of records, so a worker sees the shape it has
 * to write rather than a bare `[]`.
 *
 * `verify.gate_evidence_citations` is deliberately absent. Its validator
 * requires that every current gate-evidence reference on the card is cited
 * and accepts any further entry, so an exemplar a worker forgot to clear
 * would read as a citation of evidence that does not exist. That array
 * scaffolds empty, and the card's field contract carries its item shape.
 */
const ARRAY_RECORD_EXEMPLARS: Readonly<Record<string, readonly unknown[]>> = {
  'product_spec.user_stories': [{ id: 'US-1', story: '<user story>' }],
  'product_spec.constraints': [{ id: 'C-1', statement: '<constraint>' }],
  'product_spec.out_of_scope': [
    { id: 'OOS-1', statement: '<excluded behavior>' },
  ],
  'product_spec.open_questions': [{ id: 'Q-1', statement: '<question>' }],
  acceptance_results: [
    {
      id: '<criterion-id>',
      result: '<pass|fail|not_applicable>',
      evidence: ['<path, command, or observation>'],
    },
  ],
  'verify.findings': [
    {
      id: '<finding-id>',
      severity: '<blocker|high|medium|low>',
      source: '<review|qa>',
      statement: '<one sentence stating the finding>',
      evidence: ['<path, command, or observation>'],
    },
  ],
  'verify.qa_cases': [
    {
      id: '<case-id>',
      steps: '<focused scenario steps>',
      expected: '<expected outcome>',
      actual: '<observed outcome>',
      result: '<pass|fail|blocked>',
    },
  ],
  'verify.acceptance_results': [
    {
      id: '<criterion-id>',
      result: '<pass|fail|not_applicable>',
      evidence: ['<path, command, or observation>'],
    },
  ],
}

function defaultValueForType(type: JsonTypeName, dottedPath: string): unknown {
  if (type === 'array' && ARRAY_RECORD_EXEMPLARS[dottedPath]) {
    return structuredClone(ARRAY_RECORD_EXEMPLARS[dottedPath])
  }

  switch (type) {
    case 'string':
      return ''
    case 'array':
      return []
    case 'object':
      return {}
    case 'number':
      return 0
    case 'boolean':
      return false
    default:
      return null
  }
}

/** Build nested data objects from dotted required_data paths. */
export function scaffoldDataFromRequiredData(
  requiredData: Record<string, JsonTypeName>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {}
  const paths = Object.keys(requiredData).sort(
    (left, right) => left.split('.').length - right.split('.').length,
  )

  for (const dottedPath of paths) {
    const type = requiredData[dottedPath]
    const keys = dottedPath.split('.')

    if (keys.length === 1) {
      if (!(dottedPath in data)) {
        data[dottedPath] = defaultValueForType(type, dottedPath)
      } else if (type === 'object' && !isRecord(data[dottedPath])) {
        data[dottedPath] = {}
      }

      continue
    }

    let current = data

    for (let index = 0; index < keys.length - 1; index += 1) {
      const key = keys[index]

      if (!isRecord(current[key])) {
        current[key] = {}
      }

      current = current[key] as Record<string, unknown>
    }

    const leafKey = keys[keys.length - 1]
    current[leafKey] = defaultValueForType(type, dottedPath)
  }

  return data
}

/**
 * Whether an existing output is still an untouched scaffold: every criterion
 * unevaluated and no summary written. Re-scaffolding one of these is a no-op, so
 * it must not be an error — a required automation whose ordinary second
 * invocation throws forces the agent to argue that a failure was really success.
 *
 * The watch reads this too. `AUTO-001` requires the worker to scaffold its
 * output `before_operation`, so the output file exists, parses, and names the
 * invocation from the first seconds of every scaffolded stage. Presence alone
 * therefore cannot mean the worker finished — it means the worker started.
 * The scaffold is what the harness itself wrote, so it is exactly knowable
 * rather than something an observer has to infer.
 */
export function isUntouchedScaffold(value: unknown): boolean {
  if (!isRecord(value)) {
    return false
  }

  // The schema calls `pending` the scaffold value and rejects it at
  // submission; an output still carrying it has not been written yet.
  if (
    isRecord(value.invocation_attestation) &&
    value.invocation_attestation.status === 'pending'
  ) {
    return true
  }

  const summary = typeof value.summary === 'string' ? value.summary.trim() : ''

  if (summary.length > 0) {
    return false
  }

  if (!Array.isArray(value.criteria)) {
    return false
  }

  return value.criteria.every((item) => {
    if (!isRecord(item)) {
      return false
    }

    const result = item.result
    const untouched =
      result === 'unevaluated' ||
      result === 'pending_harness' ||
      (result === 'not_applicable' &&
        (typeof item.explanation !== 'string' ||
          item.explanation.trim().length === 0))

    return untouched
  })
}

export interface StageOutputScaffoldResult {
  status: 'scaffolded' | 'already_scaffolded'
  output: StageOutput
}

/**
 * Write a stage output scaffold for an invocation to `outputPath`: empty
 * summary, declared artifacts, pending harness shells and unevaluated judgments,
 * required data slots, and a `pending` contract attestation, and return it.
 * Returns `already_scaffolded` without writing when the file holds an untouched
 * scaffold. Throws when the file already holds work and `force` is false.
 */
export function scaffoldStageOutput(
  root: string,
  invocation: Invocation,
  outputPath: string,
  force = false,
): StageOutputScaffoldResult {
  const absolute = path.join(root, outputPath)

  if (fileExists(absolute) && !force) {
    const existing = readText(absolute).trim()

    if (existing.length > 0) {
      let parsed: unknown = null

      try {
        parsed = JSON.parse(existing)
      } catch {
        parsed = null
      }

      if (isUntouchedScaffold(parsed)) {
        return {
          status: 'already_scaffolded',
          output: parsed as StageOutput,
        }
      }

      throw new Error(
        `Output already exists at ${outputPath} and contains work; pass --force to overwrite.`,
      )
    }
  }

  const operatorBrief = invocation.output.operator_brief
  const transientBriefSource =
    operatorBrief?.source_lifecycle === 'transient' ||
    operatorBrief?.source_transient === true
  // A lean stage carries no read receipt, so its worker has none to fill in.
  const manifest = invocation.workflow?.lean
    ? undefined
    : invocation.contract_manifest

  // The attestation is one whole-contract digest plus a status flip. The
  // per-section digest echoes the scaffold used to prefill proved nothing
  // beyond the contract digest and cost every attempt kilobytes of
  // transcription, so they are no longer emitted or required. The status
  // stays `pending` because only the worker can say that it read the contract,
  // and submission rejects the prefilled value. Guidance entries return as
  // read evidence, not digest transcription: the scaffold prefills every
  // identity field mechanically, and the worker owes only the status flip and
  // the evidence its decision produces. Both prose slots are prefilled empty,
  // because a worker that sees one slot writes into it whatever it decided:
  // `final_line` alone drew the skip reason into the read-evidence field.
  const guidanceEntry = (entry: InvocationContractGuidance) => ({
    policy_id: entry.policy_id,
    source_path: entry.source_path,
    content_sha256: entry.content_sha256,
    status: 'pending' as const,
    final_line: '',
    reason: '',
  })
  const attestation: InvocationAttestation | undefined = manifest
    ? {
        invocation_id: invocation.invocation_id,
        model: invocation.stage.model,
        contract_path: manifest.contract_path,
        contract_sha256: manifest.contract_sha256,
        status: 'pending',
        ...(manifest.guidance?.length
          ? { guidance: manifest.guidance.map(guidanceEntry) }
          : {}),
        ...(invocation.inputs?.context_reference
          ? {
              context_references: [
                {
                  source_path: invocation.inputs.context_reference.source_path,
                  content_sha256:
                    invocation.inputs.context_reference.content_sha256,
                  status: 'pending' as const,
                },
              ],
            }
          : {}),
      }
    : undefined

  // `result` is emitted after every other key. A worker fills the scaffold in
  // place, so wherever the scaffold puts a key is where that worker's output
  // carries it; emitting `result` third is what the "write `result` last"
  // guidance existed to undo, and one worker wrote a 44 KB helper script to
  // obey prose the scaffold was contradicting.
  const scaffold: StageOutput = {
    schema_version: 1,
    invocation_id: invocation.invocation_id,
    summary: '',
    artifacts:
      invocation.output.artifacts ??
      (operatorBrief
        ? [
            {
              path: operatorBrief.rendered_path,
              description:
                'Primary self-contained HTML brief for the operator.',
            },
            ...(!transientBriefSource
              ? [
                  {
                    path: operatorBrief.source_path,
                    description:
                      'Schema-valid JSON source for the operator brief.',
                  },
                ]
              : []),
          ]
        : []),
    criteria: invocation.rubric.map((criterion) => ({
      id: criterion.id,
      result: isHarnessShellCriterion(invocation, criterion.id)
        ? 'pending_harness'
        : 'unevaluated',
      evidence: [],
      explanation: '',
    })),
    risks: [],
    unknowns: [],
    data: scaffoldDataFromRequiredData(invocation.output.required_data),
    ...(invocation.inputs?.target_instructions && !invocation.workflow?.lean
      ? { target_instruction_evidence: { read_paths: [], reads: [] } }
      : {}),
    ...(attestation ? { invocation_attestation: attestation } : {}),
    result: 'success',
  }

  if (invocation.stage?.slug === 'plan' && invocation.prior_failure) {
    const bundle = planningCorrectionBundle(root, invocation)
    writeJsonAtomic(resolvePlanningBundlePath(root, outputPath), bundle)

    if (bundle.mode === 'mechanical') {
      const prior = readJson(
        resolveInside(root, invocation.prior_failure.output_path),
      )

      if (isRecord(prior) && isRecord(prior.data)) {
        scaffold.data = {
          ...prior.data,
          planning_correction: { mode: 'mechanical' },
        }
      }
    }
  }

  writeJsonAtomic(absolute, scaffold)

  return { status: 'scaffolded', output: scaffold }
}

function resolvePlanningBundlePath(root: string, outputPath: string): string {
  return resolveInside(root, `${outputPath}.planning-correction.json`)
}

/**
 * Write an assessment scaffold for an invocation to `assessmentPath` with a
 * `pass` verdict and one `not_applicable` entry per judgment criterion, and
 * return it. Throws when a non-empty file exists and `force` is false.
 */
export function scaffoldAssessment(
  root: string,
  invocationId: string,
  assessmentPath: string,
  judgmentCriteria: string[],
  force = false,
): Record<string, unknown> {
  const absolute = path.join(root, assessmentPath)

  if (fileExists(absolute) && !force) {
    const existing = readText(absolute).trim()

    if (existing.length > 0) {
      throw new Error(
        `Assessment already exists at ${assessmentPath}; pass --force to overwrite.`,
      )
    }
  }

  const scaffold = {
    schema_version: 1,
    assessment_id: `assessment-${invocationId}`,
    invocation_id: invocationId,
    verdict: 'pass',
    summary: '',
    criteria: judgmentCriteria.map((id) => ({
      id,
      result: 'not_applicable',
      evidence: [],
      explanation: '',
    })),
    action_items: [],
  }

  writeJsonAtomic(absolute, scaffold)

  return scaffold
}

/**
 * Read the invocation JSON snapshot at a root-relative path. Throws `PanError`
 * `INVOCATION_ARTIFACT_TYPE`, naming the sibling snapshot when one exists, for
 * a path that does not end in `.json`, and an `Error` when the file is not a
 * JSON object.
 */
export function readInvocationFromPath(
  root: string,
  invocationPath: string,
): Invocation {
  // The scaffold interface accepts exactly one artifact: the invocation JSON
  // snapshot. The Markdown contract sits beside it with the same stem, so a
  // wrong pick must fail by artifact type — before any parse attempt — and
  // name the sibling snapshot instead of surfacing a generic JSON error.
  if (!invocationPath.endsWith('.json')) {
    const sibling = invocationPath.replace(/\.[^./]+$/u, '.json')
    const siblingExists =
      sibling !== invocationPath && fileExists(path.join(root, sibling))

    throw new PanError(
      `--invocation accepts only the invocation JSON snapshot, not ` +
        `'${invocationPath}'.` +
        (siblingExists
          ? ` Use the sibling snapshot: ${sibling}`
          : ' Use the <invocation-id>.json snapshot beside the Markdown contract.'),
      { code: 'INVOCATION_ARTIFACT_TYPE' },
    )
  }

  const value = readJson(path.join(root, invocationPath))

  if (!isRecord(value)) {
    throw new Error(`Invalid invocation at ${invocationPath}`)
  }

  return value as unknown as Invocation
}
