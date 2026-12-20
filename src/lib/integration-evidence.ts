/** Evidence limits for individual integration behaviors in a ratified plan. */
import { isRecord } from './io.js'
import { isEvidenceGapResult } from './evidence-gaps.js'
import type { StageHistoryItem } from './types.js'

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

/** Absent on legacy criteria and on work with no integration boundary. */
export function boundaryError(value: unknown, proof: unknown): string | null {
  if (value === undefined) {
    return null
  }

  if (
    !isRecord(value) ||
    !text(value.behavior) ||
    !text(value.prerequisites) ||
    !text(value.procedure)
  ) {
    return 'Supply behavior, prerequisites and an isolated procedure for the integration boundary.'
  }

  if (
    value.requires !== undefined &&
    value.requires !== 'password' &&
    value.requires !== 'primary_configuration'
  ) {
    return 'Use password or primary_configuration for requires, or omit it.'
  }

  if (value.mode === 'deferred') {
    return text(value.approval) && text(value.limit)
      ? null
      : 'Deferred proof needs an operator approval reference and a claim limit.'
  }

  if (value.mode === 'emulated') {
    return proof === 'test' && !value.requires && text(value.limit)
      ? null
      : 'Emulated proof needs a test and an explicit limit. Plan real effects separately.'
  }

  return value.mode === 'live' && proof === 'live'
    ? null
    : 'Use live mode with live proof and a test-plan case.'
}

export interface IntegrationEvidence {
  id: string
  behavior: string
  mode: 'live' | 'emulated' | 'deferred' | 'unavailable'
  verified: boolean
  detail: string
}

/** Only structured observations count. Never infer credential use from a successful query. */
export function assessBoundaries(plan: unknown, results: unknown) {
  const evidence: IntegrationEvidence[] = []
  const errors: string[] = []
  const rows = Array.isArray(results) ? results.filter(isRecord) : []

  for (const criterion of isRecord(plan) &&
  Array.isArray(plan.acceptance_criteria)
    ? plan.acceptance_criteria
    : []) {
    if (
      !isRecord(criterion) ||
      !isRecord(criterion.verification) ||
      criterion.verification.boundary === undefined
    ) {
      continue
    }

    const { id } = criterion
    const boundary = criterion.verification.boundary

    if (
      !isRecord(boundary) ||
      !text(id) ||
      !text(boundary.behavior) ||
      boundaryError(boundary, criterion.proof)
    ) {
      errors.push('Invalid integration boundary in the ratified plan.')
      continue
    }

    const row = rows.find((item) => item.id === id)
    const observed = isRecord(row?.observed) ? row.observed : {}
    const mode =
      boundary.mode === 'deferred'
        ? 'deferred'
        : observed.mode === 'live' || observed.mode === 'emulated'
          ? observed.mode
          : 'unavailable'
    const cited = Array.isArray(row?.evidence) && row.evidence.some(text)

    let reason = ''

    if (mode === 'deferred') {
      reason = String(boundary.limit)
    } else if (mode === 'emulated' && boundary.mode === 'live') {
      reason = 'Only a simulated handoff was observed.'
    } else if (mode !== boundary.mode) {
      reason = 'No matching observation.'
    } else if (
      boundary.requires === 'password' &&
      (observed.used_password !== true || observed.connected !== true)
    ) {
      reason =
        observed.connected === true
          ? 'Connection succeeded. Password use was not proved.'
          : 'Password authentication was not proved.'
    } else if (
      boundary.requires === 'primary_configuration' &&
      observed.configuration !== 'primary'
    ) {
      reason =
        observed.configuration === 'override'
          ? 'Only the overridden configuration was exercised.'
          : 'Primary configuration was not established.'
    } else if (!cited) {
      reason = 'No evidence citation.'
    }

    const verified = row?.result === 'pass' && !reason

    if (
      !verified &&
      row?.result !== 'fail' &&
      row?.result !== 'observe' &&
      !isEvidenceGapResult(row?.result)
    ) {
      errors.push(
        `${id} cannot claim a pass. ${reason} Cite matching evidence or record evidence_unavailable with the reason.`,
      )
    }

    const detail = verified
      ? mode === 'emulated'
        ? String(boundary.limit)
        : 'Live observation cited.'
      : row?.result === 'fail'
        ? 'Failed.'
        : reason || (text(row?.gap_reason) ? row.gap_reason : 'No live proof.')
    evidence.push({ id, behavior: boundary.behavior, mode, verified, detail })
  }
  return { evidence, errors }
}

export function evidenceLines(evidence: IntegrationEvidence[]): string[] {
  return evidence.map((item) => {
    const status = !item.verified
      ? `unverified (${item.mode})`
      : item.mode === 'emulated'
        ? 'emulated only'
        : 'verified live'
    return `${item.id} · ${item.behavior} — ${status}. ${item.detail}`
  })
}

/** A fresh plan, implementation, remediation or failed verification invalidates prior proof. */
export function currentIntegrationEvidence(
  history: StageHistoryItem[],
): IntegrationEvidence[] {
  const last = [...history]
    .reverse()
    .find((item) =>
      ['plan', 'implement', 'remediate', 'verify'].includes(item.stage),
    )
  return last?.stage === 'verify' && last.outcome === 'success'
    ? (last.integration_evidence ?? [])
    : []
}
