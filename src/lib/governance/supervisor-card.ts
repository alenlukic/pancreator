import path from 'node:path'

import { runSupervisorHost } from '../pipeline-config.js'
import { invariant } from '../errors.js'
import { STANDALONE_MODES } from '../governance-card/modes.js'
import { renderGovernanceCardMarkdown } from '../governance-card/render.js'
import {
  ensureDir,
  fileExists,
  readText,
  resolveInside,
  sha256,
  withOperationMutex,
  writeTextAtomic,
} from '../io.js'
import { policySectionDigest } from '../policy-guidance.js'
import { proceduralExceptionContext } from '../procedural-exceptions.js'
import { loadPolicySources, resolvePolicies } from '../policies.js'
import { readRedlineRecord } from '../watch/redline.js'
import { readWorktreeIndex } from '../worktrees.js'
import type { WorktreeRecord } from '../worktrees.js'
import {
  supervisorSessionHost,
  harnessPathPrefix,
  isTargetInstallation,
  panCommand,
} from '../project-config.js'
import { resolveRequirements } from '../requirements/resolve.js'
import { resolveRunLayout } from '../run-layout.js'
import { loadState, now, operationMutexPath, persist } from '../state.js'
import {
  applyHandoffAccepted,
  checkHandoffFence,
} from '../supervisor-handoff.js'
import { loadWorkflowFile } from '../workflow/load.js'
import type {
  Policy,
  RunContract,
  RunState,
  SupervisorCardPolicyDiff,
  SupervisorCardState,
  WorkflowDefinition,
} from '../types.js'

export const SUPERVISOR_CARD_FILENAME = 'supervisor-card.md'

export interface SupervisorCardRender {
  state: SupervisorCardState
  markdown: string
  policies: Policy[]
  /** True when the run had no card before this render. */
  first: boolean
  /** True when the digest differs from the previously recorded one. */
  changed: boolean
}

/** Harness-relative path of a run's supervisor card. */
export function supervisorCardPath(root: string, runId: string): string {
  return `${resolveRunLayout(root, runId).agent.relative}/${SUPERVISOR_CARD_FILENAME}`
}

/** The command the supervisor runs after reading the card. */
export function supervisorAttestCommand(
  root: string,
  runId: string,
  digest: string,
): string {
  return `${panCommand(root)} governance attest-supervisor ${runId} --sha256 ${digest}`
}

/** The command that renders or refreshes one run's supervisor card. */
export function supervisorCardCommand(root: string, runId: string): string {
  return `${panCommand(root)} governance card --mode supervisor --run ${runId}`
}

/** The command that records this supervisor session's own effective model. */
export function supervisorModelEvidenceCommand(
  root: string,
  runId: string,
): string {
  return (
    `${panCommand(root)} models evidence --run ${runId} --role supervisor ` +
    '--effective-model <model> --source <source>'
  )
}

/**
 * Every policy the lookup table resolves for the orchestrator persona over the
 * whole run: the wildcard stage plus each stage the workflow declares, so a
 * stage-scoped supervisor row (for example `design/intake`) is delivered too.
 */
export function resolveSupervisorPolicies(
  root: string,
  workflow: WorkflowDefinition,
  contracts: RunContract[] = [],
): Policy[] {
  const byId = new Map<string, Policy>()
  // One catalog read serves every stage context.
  const sources = loadPolicySources(root)

  for (const stage of ['*', ...workflow.stages.map((item) => item.slug)]) {
    for (const policy of resolvePolicies(
      root,
      {
        persona: 'orchestrator',
        workflow: workflow.slug,
        stage,
        contracts,
        operator_artifacts: 'suppressed',
      },
      sources,
    )) {
      byId.set(policy.id, policy)
    }
  }

  return [...byId.keys()].sort().map((id) => byId.get(id) as Policy)
}

/**
 * The policy blocks changed, added, or removed since the supervisor last read
 * the card.
 *
 * A mid-run policy edit changes the card digest and so invalidates the
 * attestation. Re-reading the whole card to find the delta cost the
 * supervisor more than the edit did, so the harness states the delta and the
 * supervisor confirms it.
 *
 * `HR3-016`: the delta is measured from the last attested render, not from
 * the last render. Measuring from the previous render made a second edit
 * before any re-attestation report only that second edit, and the first one
 * silently left the supervisor's reading list. A render with no attestation
 * behind it falls back to the previous render, which is all there is.
 */
function policySectionDiff(
  previous: SupervisorCardState | undefined,
  sections: Array<{ policy_id: string; sha256: string }>,
): SupervisorCardPolicyDiff | null {
  const attested = previous?.attested_sha256
    ? previous.attested_policy_sections
    : undefined
  const before = attested ?? previous?.policy_sections

  // A first render has no delta, and a card recorded before per-policy
  // digests existed has nothing to compare against.
  if (!previous || !before) {
    return null
  }

  const beforeById = new Map(
    before.map((section) => [section.policy_id, section.sha256]),
  )
  const afterById = new Map(
    sections.map((section) => [section.policy_id, section.sha256]),
  )

  return {
    // The digest the delta is measured from, which is the attested one
    // whenever the supervisor has attested at all.
    previous_sha256:
      attested && previous.attested_sha256
        ? previous.attested_sha256
        : previous.sha256,
    changed: sections
      .filter(
        (section) =>
          beforeById.has(section.policy_id) &&
          beforeById.get(section.policy_id) !== section.sha256,
      )
      .map((section) => section.policy_id),
    added: sections
      .filter((section) => !beforeById.has(section.policy_id))
      .map((section) => section.policy_id),
    removed: before
      .filter((section) => !afterById.has(section.policy_id))
      .map((section) => section.policy_id),
  }
}

/** One line naming what a re-render changed, or null when nothing is known. */
export function policyDiffSummary(card: SupervisorCardState): string | null {
  const diff = card.policy_section_diff

  if (!diff) {
    return null
  }

  const parts = [
    diff.changed.length > 0 ? `changed ${diff.changed.join(', ')}` : null,
    diff.added.length > 0 ? `added ${diff.added.join(', ')}` : null,
    diff.removed.length > 0 ? `removed ${diff.removed.join(', ')}` : null,
  ].filter((part): part is string => part !== null)

  return parts.length > 0
    ? `Since \`sha256:${diff.previous_sha256}\` this card ${parts.join('; ')}.`
    : `Since \`sha256:${diff.previous_sha256}\` no policy block changed; the ` +
        'card body changed outside the policy sections.'
}

/** The operator worktree whose path is this run's workspace root, if any. */
function runWorktree(root: string, state: RunState): WorktreeRecord | null {
  const workspaceRoot = path.resolve(root, state.workspace_root)

  return (
    readWorktreeIndex(root).worktrees.find(
      (record) => path.resolve(root, record.path) === workspaceRoot,
    ) ?? null
  )
}

/** Check before rendering, attesting or resuming another client's run. */
export function assertSupervisorHost(root: string, state: RunState): void {
  const host = supervisorSessionHost(root)
  if (!host) return
  const expected = runSupervisorHost(root, state)
  invariant(
    !expected || expected === host,
    `This run uses ${expected}. Reopen it in that client instead of ${host}.`,
    { code: 'RUN_HOST_UNAVAILABLE' },
  )
}

/**
 * Render the supervisor card for a run and record it in `state.supervisor_card`.
 * The write is idempotent: an unchanged digest rewrites nothing unless the file
 * is missing. The caller persists the state.
 */
export function renderSupervisorCard(
  root: string,
  state: RunState,
  workflow: WorkflowDefinition,
): SupervisorCardRender {
  assertSupervisorHost(root, state)
  const mode = STANDALONE_MODES.supervisor

  invariant(mode, 'The supervisor mode is not registered.', {
    code: 'UNKNOWN_STANDALONE_MODE',
  })

  const contracts = state.operator_involvement?.contracts ?? []
  const policies = resolveSupervisorPolicies(root, workflow, contracts)
  const requirements = resolveRequirements(root, {
    persona: mode.persona,
    workflow: workflow.slug,
    stage: '*',
    invocation_kind: mode.kind,
    contracts,
    operator_artifacts: 'suppressed',
  })

  const relativePath = supervisorCardPath(root, state.run_id)
  const markdown = renderGovernanceCardMarkdown({
    mode,
    policies,
    requirements,
    requestPath: state.request.stored_path,
    harnessPrefixNote: isTargetInstallation(root)
      ? `Harness-relative paths beginning \`runtime/\`, \`library/\`, or ` +
        `\`governance/\` are rooted at \`${harnessPathPrefix(root)}/\` when ` +
        'accessed from the target repository.'
      : null,
    worktree: runWorktree(root, state),
    baseConduct: null,
    proceduralExceptions: proceduralExceptionContext(root, state.run_id),
    run: {
      run_id: state.run_id,
      workflow_slug: workflow.slug,
      attest_command: supervisorAttestCommand(root, state.run_id, '<sha256>'),
    },
  })
  const digest = sha256(markdown)
  const policySections = policies
    .map((policy) => ({
      policy_id: policy.id,
      sha256: policySectionDigest(policy, 'supervisor'),
    }))
    .sort((a, b) => a.policy_id.localeCompare(b.policy_id))

  const previous = state.supervisor_card
  const absolute = resolveInside(root, relativePath)
  const changed = previous?.sha256 !== digest
  const policyDiff = changed
    ? policySectionDiff(previous, policySections)
    : null

  if (changed || !fileExists(absolute) || readText(absolute) !== markdown) {
    ensureDir(path.dirname(absolute))
    writeTextAtomic(absolute, markdown)
  }

  const next: SupervisorCardState = changed
    ? {
        path: relativePath,
        sha256: digest,
        rendered_at: now(),
        policy_sections: policySections,
        ...(policyDiff ? { policy_section_diff: policyDiff } : {}),
        // A stale attestation stays on record as evidence, but it no longer
        // matches the current digest, so the run is unattested again.
        ...(previous?.attested_sha256
          ? {
              attested_sha256: previous.attested_sha256,
              // The sections the supervisor last read stay on record, so the
              // next delta is still measured from that reading.
              ...(previous.attested_policy_sections
                ? {
                    attested_policy_sections: previous.attested_policy_sections,
                  }
                : {}),
              ...(previous.attested_at
                ? { attested_at: previous.attested_at }
                : {}),
            }
          : {}),
      }
    : {
        ...(previous as SupervisorCardState),
        path: relativePath,
        ...(previous?.policy_sections
          ? {}
          : { policy_sections: policySections }),
      }

  state.supervisor_card = next

  return {
    state: next,
    markdown,
    policies,
    first: previous === undefined,
    changed,
  }
}

/** Whether the run's current supervisor card digest is attested. */
export function supervisorCardAttested(state: RunState): boolean {
  const card = state.supervisor_card

  return card !== undefined && card.attested_sha256 === card.sha256
}

/** The redline command for one occasion. */
export function redlineCommand(
  root: string,
  runId: string,
  occasion = '<pan-start|pan-resume>',
): string {
  return `${panCommand(root)} status ${runId} --redline --occasion ${occasion}`
}

/**
 * `HR3-013`: why the attest command precedes the redline command.
 *
 * Attesting the card opens the supervisor session generation the redline
 * declaration must name, so a redline written first declares the previous
 * generation and the next prepare or submit is refused. The refusal already
 * named the order; a supervisor reading the bootstrap set had to discover it
 * by being refused.
 */
export const REDLINE_FOLLOWS_ATTESTATION =
  'Run redline_command after attest_command: the attestation opens the ' +
  'supervisor session generation the redline declaration must name, so a ' +
  'redline written first is not current for this session.'

/**
 * Every command one supervisor session owes one run before it may prepare or
 * submit, with the run's current attestation facts.
 *
 * A session that supervises several runs pays this set once per run, and the
 * commands differ only in the run id and the card digest. Emitting them from
 * the harness removes the reconstruction a supervisor performs by hand.
 */
export interface SupervisorBootstrap {
  run_id: string
  card_path: string | null
  card_sha256: string | null
  attested: boolean
  /** Whether the current session generation already wrote its redline. */
  redline_current: boolean
  governance_card_command: string
  attest_command: string
  redline_command: string
  /** The ordering dependency between the two commands above, in words. */
  redline_order: string
  model_evidence_command: string
}

/** The bootstrap command set and attestation facts of one run. */
export function supervisorBootstrap(
  root: string,
  state: RunState,
  occasion?: string,
): SupervisorBootstrap {
  const card = state.supervisor_card ?? null

  return {
    run_id: state.run_id,
    card_path: card?.path ?? null,
    card_sha256: card?.sha256 ?? null,
    attested: supervisorCardAttested(state),
    redline_current: redlineCurrent(root, state).current,
    governance_card_command: supervisorCardCommand(root, state.run_id),
    // A run whose card is not rendered yet has no digest to attest, so the
    // command carries the placeholder the card command's output replaces.
    attest_command: supervisorAttestCommand(
      root,
      state.run_id,
      card?.sha256 ?? '<sha256>',
    ),
    redline_command: redlineCommand(root, state.run_id, occasion),
    redline_order: REDLINE_FOLLOWS_ATTESTATION,
    model_evidence_command: supervisorModelEvidenceCommand(root, state.run_id),
  }
}

/**
 * Whether the redline record carries a declaration for the card's current
 * session generation. A run without a card, or with a card attested before
 * generations existed, passes.
 */
export function redlineCurrent(
  root: string,
  state: RunState,
): { current: boolean; generation: number | null; declared: number[] } {
  const generation = state.supervisor_card?.session_generation ?? null

  if (generation === null) {
    return { current: true, generation, declared: [] }
  }

  const record = readRedlineRecord(root, state.run_id)
  const declared = (record?.declarations ?? [])
    .map((declaration) => declaration.session_generation ?? null)
    .filter((value): value is number => value !== null)

  return { current: declared.includes(generation), generation, declared }
}

/**
 * Refuse a lifecycle action while the current supervisor card is unattested.
 * A run without a card (created before the card existed) passes; it gains a
 * card on its next prepare and is bound from then on. A redline record is
 * optional and never refuses prepare or submit.
 */
export function assertSupervisorCardAttested(
  root: string,
  state: RunState,
  action: 'prepare' | 'submit',
): void {
  assertSupervisorHost(root, state)
  // A handoff fences a card-less run too: its generation is 0 until attested.
  checkHandoffFence(state, action)

  const card = state.supervisor_card

  if (!card) {
    return
  }

  assertCardDigestAttested(root, state, action, card)
}

function assertCardDigestAttested(
  root: string,
  state: RunState,
  action: 'prepare' | 'submit',
  card: NonNullable<RunState['supervisor_card']>,
): void {
  // A card the supervisor already attested once, then a policy edit moved:
  // the delta is what it owes a re-read, not the whole card again.
  const diff = card.attested_sha256 ? policyDiffSummary(card) : null

  invariant(
    card.attested_sha256 === card.sha256,
    `pan ${action} refused: the supervisor card for run ` +
      `${state.run_id} is not attested at its current digest. ` +
      (diff
        ? `${diff} Read those policy blocks in ${card.path}, then run `
        : `Read ${card.path} in full, then run `) +
      `${supervisorAttestCommand(root, state.run_id, card.sha256)}.`,
    {
      code: 'SUPERVISOR_CARD_UNATTESTED',
      details: {
        run_id: state.run_id,
        card_path: card.path,
        sha256: card.sha256,
        attested_sha256: card.attested_sha256 ?? null,
        ...(card.policy_section_diff
          ? { policy_section_diff: card.policy_section_diff }
          : {}),
      },
    },
  )
}

export interface SupervisorCardBuild {
  run_id: string
  path: string
  sha256: string
  attested: boolean
  attest_command: string
  policies: string[]
  changed: boolean
  /** What this render changed, by policy block. Null on a first render. */
  policy_section_diff: SupervisorCardPolicyDiff | null
  /** One-line form of that delta, for the operator report. */
  policy_diff_summary: string | null
}

/** `pan governance card --mode supervisor --run <run-id>`: render or refresh. */
export function buildSupervisorCard(
  root: string,
  runId: string,
): SupervisorCardBuild {
  return withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)
    const workflow = loadWorkflowFile(
      root,
      resolveInside(root, state.workflow_snapshot.path),
    )
    const render = renderSupervisorCard(root, state, workflow)

    if (render.changed) {
      persist(root, state, 'supervisor_card_rendered', {
        path: render.state.path,
        sha256: render.state.sha256,
        first: render.first,
        policies: render.policies.map((policy) => policy.id),
        ...(render.state.policy_section_diff
          ? { policy_section_diff: render.state.policy_section_diff }
          : {}),
      })
    }

    return {
      run_id: runId,
      path: render.state.path,
      sha256: render.state.sha256,
      attested: supervisorCardAttested(state),
      attest_command: supervisorAttestCommand(root, runId, render.state.sha256),
      policies: render.policies.map((policy) => policy.id),
      changed: render.changed,
      policy_section_diff: render.state.policy_section_diff ?? null,
      policy_diff_summary: policyDiffSummary(render.state),
    }
  })
}

/** `pan governance attest-supervisor <run-id> --sha256 <digest>`. */
export function attestSupervisorCard(
  root: string,
  runId: string,
  digest: string,
  attestedVia: 'card_read' | 'launch_packet' = 'card_read',
): SupervisorCardState {
  return withOperationMutex(operationMutexPath(root, runId), () => {
    const state = loadState(root, runId)
    assertSupervisorHost(root, state)
    const card = state.supervisor_card

    invariant(
      card,
      `Run ${runId} has no supervisor card yet. Run ` +
        `${panCommand(root)} governance card --mode supervisor --run ${runId} first.`,
      { code: 'SUPERVISOR_CARD_MISSING' },
    )

    const normalized = digest.trim().replace(/^sha256:/u, '')

    invariant(
      normalized === card.sha256,
      `The attested digest does not match the current supervisor card. ` +
        `Current digest: ${card.sha256}. Re-read ${card.path}, then attest ` +
        'that digest.',
      {
        code: 'SUPERVISOR_CARD_DIGEST_MISMATCH',
        details: { expected: card.sha256, received: normalized },
      },
    )

    const absolute = resolveInside(root, card.path)

    invariant(
      fileExists(absolute) && sha256(readText(absolute)) === card.sha256,
      `The supervisor card at ${card.path} is missing or differs from the ` +
        'recorded digest. Re-render it with ' +
        `${panCommand(root)} governance card --mode supervisor --run ${runId}.`,
      { code: 'SUPERVISOR_CARD_STALE' },
    )

    // Every attestation opens a supervisor session generation, including a
    // re-attestation of an unchanged digest on resume.
    card.attested_sha256 = card.sha256

    if (card.policy_sections) {
      card.attested_policy_sections = card.policy_sections
    }

    card.attested_at = now()

    if (attestedVia === 'launch_packet') {
      card.attested_via = attestedVia
    } else {
      delete card.attested_via
    }

    card.session_generation = (card.session_generation ?? 0) + 1

    // When a handoff is pending and the new generation opens, accept it in-place
    // before persisting so the single persist call captures both transitions.
    const acceptedHandoffId = applyHandoffAccepted(
      state,
      card.session_generation,
    )

    persist(root, state, 'supervisor_card_attested', {
      path: card.path,
      sha256: card.sha256,
      session_generation: card.session_generation,
      ...(attestedVia === 'card_read' ? {} : { attested_via: attestedVia }),
      ...(acceptedHandoffId !== null
        ? { accepted_handoff_id: acceptedHandoffId }
        : {}),
    })

    return card
  })
}
