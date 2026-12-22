/**
 * The `start` command: the one-step launch of a lean workflow. It creates or
 * continues the run, prepares the current stage, and prints the two actions
 * the operator session still owes.
 */

import { readFileSync } from 'node:fs'

import { createRun } from '../lib/engine/create-run.js'
import { prepareInvocation } from '../lib/engine/prepare.js'
import { getRunState } from '../lib/engine/run-status.js'
import { PanError } from '../lib/errors.js'
import { attestSupervisorCard } from '../lib/governance/supervisor-card.js'
import { recordCodexStartRoute } from '../lib/governance/prompt-context/routing.js'
import { queueInboxRelativePath } from '../lib/inbox.js'
import { resolveInside, writeTextAtomic } from '../lib/io.js'
import { wrapPanCommand } from '../lib/project-config.js'
import { cursorAgentName } from '../lib/projection.js'
import { renderLeanLaunchPrompt } from '../lib/render/lean-card.js'
import { loadRunWorkflow } from '../lib/engine/core.js'
import { loadWorkflow, workflowStartsLean } from '../lib/workflow.js'
import type { Invocation, RunState } from '../lib/types.js'

import type { CliContext } from './context.js'
import { leanAnswers, reviewFindings } from './lean-report.js'
import {
  assertRunWorktreeBinding,
  hasFlag,
  option,
  print,
  sharedWorktreeWorkspace,
} from './args.js'

const DEFAULT_LEAN_WORKFLOW = 'one-shot'

/** What the operator session does next, in the order it does it. */
export interface LaunchPacket {
  run_id: string
  stage: string
  attempt: number
  agent: string | null
  prompt: string | null
  launch: string
  finish: string
}

function assertLean(lean: boolean, slug: string, pan: string) {
  if (!lean) {
    throw new PanError(
      `pan start launches lean runs only, and '${slug}' has none here. ` +
        `Use ${pan} init and ${pan} prepare for it.`,
      { code: 'WORKFLOW_NOT_LEAN', details: { workflow: slug } },
    )
  }
}

/**
 * Store a request read from standard input as an inbox item, so the run keeps
 * the operator's words the same way a request file does.
 */
function requestFromStdin(root: string, title: string | null): string {
  const text = readFileSync(0, 'utf8').trim()

  if (text.length === 0) {
    throw new PanError('--request - read an empty request.', {
      code: 'REQUEST_REQUIRED',
    })
  }

  const slug =
    (title ?? text.split('\n', 1)[0] ?? '')
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/gu, '-')
      .replaceAll(/^-+|-+$/gu, '')
      .slice(0, 48)
      .replace(/-+$/u, '') || 'request'
  const relative = queueInboxRelativePath(
    `${slug}-${Date.now().toString(36)}.md`,
  )

  writeTextAtomic(resolveInside(root, relative), `${text}\n`)
  return relative
}

/** Build the packet for a prepared lean invocation. */
export function launchPacket(
  pan: string,
  state: RunState,
  invocation: Invocation,
): LaunchPacket {
  const { delegation } = invocation
  const card = state.current_invocation?.markdown_path ?? ''
  const agent = cursorAgentName(delegation?.cursor_agent_path)
  const executor = invocation.stage.persona_executor ?? 'cursor'
  const wrapped = wrapPanCommand(pan)
  const worktree = state.managed_worktree
    ? ` --worktree ${state.managed_worktree.name}`
    : ''

  return {
    run_id: state.run_id,
    stage: invocation.stage.slug,
    attempt: invocation.attempt,
    agent,
    prompt: agent ? renderLeanLaunchPrompt(invocation, card).trim() : null,
    launch: !agent
      ? `Run: ${wrapped} delegate ${state.run_id}`
      : executor === 'claude'
        ? `Launch the \`${agent}\` agent with run_in_background: false and the prompt below.`
        : `Launch the \`${agent}\` agent with the prompt below. ` +
          `If the host runs it in the background, wait with: ${wrapped} watch ${state.run_id}`,
    finish: `${wrapped} submit ${state.run_id}${worktree}`,
  }
}

function renderPacket(packet: LaunchPacket, advisories: string[]): string {
  return [
    `Run ${packet.run_id} is ready: stage ${packet.stage}, attempt ${packet.attempt}.`,
    '',
    `1. ${packet.launch}`,
    ...(packet.prompt ? ['', packet.prompt, ''] : []),
    `2. When it returns, run: ${packet.finish}`,
    ...advisories.map((message) => `Note: ${message}`),
    '',
  ].join('\n')
}

/** `pan start`. */
export function startCommand({ root, pan, args }: CliContext): void {
  const existing = option(args, '--run')
  let runId: string

  if (existing) {
    assertRunWorktreeBinding(root, existing, args)
    const current = getRunState(root, existing)

    assertLean(
      loadRunWorkflow(root, current).lean === true,
      current.workflow_slug,
      pan,
    )

    const waiting = leanAnswers(root, pan, current)

    if (Object.keys(waiting).length > 0) {
      const paused = current.status === 'paused'
      const findings = reviewFindings(root, current)

      throw new PanError(
        `Run ${existing} waits on the operator: ` +
          (paused
            ? (current.pause_reason ?? 'paused.')
            : `approval of its ${current.current_stage ?? 'current'} stage.`) +
          ' Show the details, then run the command that matches the answer.',
        {
          code: paused ? 'RUN_PAUSED' : 'RUN_AWAITS_APPROVAL',
          details: {
            lean: true,
            run_id: existing,
            ...(findings.length > 0 ? { failures: findings } : {}),
            ...waiting,
          },
        },
      )
    }

    runId = existing
  } else {
    const slug =
      option(args, '--workflow', DEFAULT_LEAN_WORKFLOW) ?? DEFAULT_LEAN_WORKFLOW

    assertLean(workflowStartsLean(loadWorkflow(root, slug)), slug, pan)

    const title = option(args, '--title')
    const request = option(args, '--request')
    const worktree = sharedWorktreeWorkspace(root, args, title)

    runId = createRun(root, {
      workflowSlug: slug,
      lean: true,
      requestPath: request === '-' ? requestFromStdin(root, title) : request,
      title,
      workspace: worktree ? worktree.path : option(args, '--workspace'),
      worktree,
    }).run_id
  }

  const card = getRunState(root, runId).supervisor_card

  // The packet replaces the supervisor card as the document this session acts
  // on, so the attestation names the packet instead of claiming a card read.
  if (card && card.attested_sha256 !== card.sha256) {
    attestSupervisorCard(root, runId, card.sha256, 'launch_packet')
  }

  const result = prepareInvocation(root, runId, {
    prepareDelegation: false,
    onProgress: (message) =>
      process.stderr.write(`[pan start:${runId}] ${message}\n`),
  })

  if (!result.invocation) {
    print({
      status: result.state.status,
      run_id: runId,
      reason: result.state.pause_reason,
      decision_path: result.state.last_decision_path,
      advisories: result.advisories,
    })
    return
  }

  const packet = launchPacket(pan, result.state, result.invocation)
  recordCodexStartRoute(root, result.state, true)

  if (hasFlag(args, '--json')) {
    print({ status: 'ready', ...packet, advisories: result.advisories }, true)
    return
  }

  process.stdout.write(renderPacket(packet, result.advisories.map(String)))
}
