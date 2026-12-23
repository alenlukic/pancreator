/**
 * The plan's record of each open question the ratified specification carries.
 */

import { isRecord } from '../../io.js'
import type { HandlerInput, HandlerResult } from '../../requirements/types.js'
import { originatingRegistryIds } from '../cohort-plan.js'
import { issue } from './evidence.js'
import { sharedEnum } from './field-contract.js'

/** Leading identifier of an inherited open question, e.g. `Q2` in `Q2: ...`. */
function openQuestionIds(spec: Record<string, unknown> | null): string[] {
  return originatingRegistryIds(spec?.open_questions)
}

function openQuestionCount(spec: Record<string, unknown> | null): number {
  const questions = spec?.open_questions

  return Array.isArray(questions)
    ? questions.length
    : isRecord(questions)
      ? Object.keys(questions).length
      : 0
}

/**
 * An open question the plan cannot settle from evidence must be carried forward
 * as deferred or escalated, never answered by assumption and never hardened
 * into an acceptance criterion. Prose appended to the inherited specification
 * text is invisible to every downstream stage, so the disposition record is
 * what makes the unmade decision auditable.
 */
export function openQuestionDispositionIssues(
  input: HandlerInput,
  data: Record<string, unknown>,
  criteria: unknown[],
  productSpec: Record<string, unknown> | null,
): HandlerResult['issues'] {
  const issues: HandlerResult['issues'] = []
  const questionCount = openQuestionCount(productSpec)

  if (questionCount === 0) {
    return issues
  }

  const dispositions = Array.isArray(data.open_question_dispositions)
    ? data.open_question_dispositions
    : []

  if (dispositions.length === 0) {
    return [
      issue(
        'plan.disposition_missing',
        'data.open_question_dispositions is required when the ratified ' +
          'specification carries open questions',
      ),
    ]
  }

  const allowed = sharedEnum(
    input.root,
    'plan',
    'data.open_question_dispositions[].disposition',
  )
  const questionIds = openQuestionIds(productSpec)
  const reported = new Set<string>()
  const unsettled = new Set<string>()

  for (const [index, entry] of dispositions.entries()) {
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      issues.push(
        issue(
          'plan.disposition_shape',
          `open_question_dispositions[${index + 1}] MUST name the question id`,
        ),
      )
      continue
    }

    if (reported.has(entry.id)) {
      issues.push(
        issue(
          'plan.disposition_duplicate',
          `Duplicate disposition for question ${entry.id}`,
        ),
      )
    }

    reported.add(entry.id)

    const disposition =
      typeof entry.disposition === 'string' ? entry.disposition : ''

    if (!allowed.has(disposition)) {
      issues.push(
        issue(
          'plan.disposition_value',
          `Disposition for ${entry.id} MUST be one of ${[...allowed].join(', ')}`,
        ),
      )
    }

    if (disposition === 'deferred' || disposition === 'escalated') {
      unsettled.add(entry.id)
    }

    if (typeof entry.answer !== 'string' || entry.answer.trim().length === 0) {
      issues.push(
        issue(
          'plan.disposition_answer',
          `Disposition for ${entry.id} MUST state the answer or the decision ` +
            `still required`,
        ),
      )
    }

    const evidence = Array.isArray(entry.evidence) ? entry.evidence : []
    const validEvidence =
      evidence.length > 0 &&
      evidence.every(
        (item) => typeof item === 'string' && item.trim().length > 0,
      )

    if (disposition === 'resolved' && !validEvidence) {
      issues.push(
        issue(
          'plan.disposition_evidence',
          `Question ${entry.id} resolved by the plan MUST cite non-empty ` +
            `evidence`,
        ),
      )
    }
  }

  for (const id of questionIds) {
    if (!reported.has(id)) {
      issues.push(
        issue(
          'plan.disposition_missing',
          `Open question ${id} MUST have a recorded disposition`,
        ),
      )
    }
  }

  if (questionIds.length > 0) {
    const known = new Set(questionIds)

    for (const id of reported) {
      if (!known.has(id)) {
        issues.push(
          issue(
            'plan.disposition_unknown',
            `Disposition names unknown open question: ${id}`,
          ),
        )
      }
    }
  } else if (dispositions.length < questionCount) {
    // The intake wrote unlabeled questions, so coverage is countable only.
    issues.push(
      issue(
        'plan.disposition_missing',
        `The specification carries ${questionCount} open questions and the ` +
          `plan records ${dispositions.length} dispositions`,
      ),
    )
  }

  // A criterion that cites an unsettled question asserts the answer the plan
  // just said it does not have.
  for (const item of criteria) {
    if (!isRecord(item) || typeof item.id !== 'string') {
      continue
    }

    const mapsTo = Array.isArray(item.maps_to) ? item.maps_to : []

    for (const mapped of mapsTo) {
      if (typeof mapped === 'string' && unsettled.has(mapped)) {
        issues.push(
          issue(
            'plan.criterion_assumes_answer',
            `Criterion ${item.id} maps to ${mapped}, which the plan recorded ` +
              `as unresolved`,
          ),
        )
      }
    }
  }

  return issues
}
