/**
 * Hook route for deferred policy clauses. A tool hook decides which triggers
 * a call fires, collects the deferred clauses those triggers name that the
 * scope has no receipt for, delivers them once, and records a receipt. The
 * pull route (`pan governance clause`) writes the same receipts.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { governanceHost } from '../../project-config/resolve.js'
import { readJson, sha256, writeJsonAtomic } from '../../io.js'
import {
  normalizeToolPaths,
  policyToolEvidence,
  recordInput,
} from '../../policy-tool-evidence.js'
export { toolClasses } from '../../policy-tool-evidence.js'
import {
  workerDelivery,
  findInvocationWorker,
} from '../../policy-worker-scope.js'
import {
  clauseReceiptPath,
  hasClauseReceipt,
  readClauseReceipts,
  readInvocationClauseReceipts,
  readInvocationClauseFired,
  readClauseFired,
  recordClauseFired,
  recordClauseReceipt,
  SESSION_RECEIPT_SCOPE,
  type ClauseReceipt,
} from '../../policy-clause.js'
import {
  deferredClauseGroups,
  deferredClauseCommand,
  type DeferredClauseGroup,
} from '../../policy-deferred.js'
import { loadInstallationPolicies } from '../../policies.js'
import { asInvocationContext } from '../../policy-delivery.js'
import {
  readInstallationIdentity,
  usesShellWrapper,
} from '../../project-config.js'
import { listRunStatesWhere, runIsLive } from '../../state.js'
import type {
  Policy,
  PolicyCapabilities,
  PolicyLoad,
  RunState,
} from '../../types.js'
import { liveRuns } from './cards.js'
import { loadTurnReminderRegistry } from './registry.js'

/** Tool classes whose first use is held back until its clauses are delivered. */
export const PRE_TOOL_DENY_CLASSES: readonly string[] = [
  'browser',
  'delegation',
  'shell',
  'edit',
  'git-remote',
  'question',
]

/**
 * Classes an advisory host still holds. Context that arrives beside the call
 * is too late for an action that nobody can take back.
 */
const ADVISORY_HOST_DENY_CLASSES: readonly string[] = ['git-remote']

/** Whether a call belongs to a class that no host lets through unread. */
export function holdsOnEveryHost(classes: readonly string[]): boolean {
  return classes.some((entry) => ADVISORY_HOST_DENY_CLASSES.includes(entry))
}

const SAME_REASON_PAUSE =
  /^Stage '[^']+' failed twice consecutively for the same deterministic reason \(.*\)\.$/u

function isSameReasonPause(run: RunState): boolean {
  // Trackers survive ordinary pauses and resumes and are created after the
  // first failure. Only the circuit breaker's pause reason identifies this
  // event; an operator/supervisor pause is not a gate failure.
  return (
    run.status === 'paused' &&
    run.operator_pause == null &&
    typeof run.pause_reason === 'string' &&
    SAME_REASON_PAUSE.test(run.pause_reason)
  )
}

/** What a hook call fires. Triggers derive from it; nothing else reads the payload. */
export interface FiredContext {
  classes: string[]
  events: string[]
  /** Workspace-relative POSIX paths the call touches. */
  paths: string[]
}

/** Convert a `path:` glob to a matcher: `**`, `*`, `?`, and `{a,b}`. */
export function globMatcher(glob: string): RegExp {
  let source = ''
  let braceDepth = 0

  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]

    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1

        if (glob[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else if (char === '{') {
      braceDepth += 1
      source += '(?:'
    } else if (char === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1
      }

      source += ')'
    } else if (char === ',') {
      source += braceDepth > 0 ? '|' : ','
    } else {
      source += char.replaceAll(/[.+^$()|[\]\\]/gu, '\\$&')
    }
  }

  return new RegExp(`^${source}$`, 'u')
}

/** True when the fired context satisfies a deferred clause's trigger. */
export function triggerFires(
  trigger: PolicyLoad,
  fired: FiredContext,
): boolean {
  if (trigger.startsWith('tool:')) {
    return fired.classes.includes(trigger.slice('tool:'.length))
  }

  if (trigger.startsWith('event:')) {
    return fired.events.includes(trigger.slice('event:'.length))
  }

  if (trigger.startsWith('path:')) {
    const matcher = globMatcher(trigger.slice('path:'.length))

    return fired.paths.some(
      (entry) =>
        matcher.test(entry) ||
        (trigger.endsWith('/**') && matcher.test(`${entry}/`)),
    )
  }

  return false
}

export interface DeliveryScope {
  scope: string
  sessionScope?: string
  policies: Policy[]
  capabilities: PolicyCapabilities
  audiences: ('agent' | 'supervisor')[]
  /** Pinned workspace for a registered invocation, independent of host cwd. */
  workspaceRoot?: string
  runId?: string
  invocationId?: string
  workerId?: string
}

const FULL_CAPABILITIES: PolicyCapabilities = { shell: true, delegation: true }

function safeScope(value: string | null): string {
  return value && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
    ? value
    : SESSION_RECEIPT_SCOPE
}

/**
 * The scope a hook call delivers into. A live invocation worker uses its own
 * invocation-and-agent scope and the policies its snapshot pins; any other agent shares a
 * per-conversation ledger and sees the whole catalog.
 */
export function deliveryScope(
  root: string,
  conversationId: string | null,
  parentToolCallId?: string | null,
  host?: string | null,
): DeliveryScope {
  const worker = findInvocationWorker(root, conversationId, parentToolCallId)

  if (worker) {
    const active = liveRuns(root, host).find(
      (run) => run.run_id === worker.run_id,
    )?.current_invocation

    if (active && active.id === worker.invocation_id) {
      const snapshot = asInvocationContext(
        readJson(path.resolve(root, active.json_path)),
      )

      if (snapshot) {
        return workerDelivery(root, snapshot, worker)
      }
    }
  }

  const key = governanceHost(root, host)
  const scope = safeScope(conversationId)
  return {
    scope: key ? `${key}-${scope}` : scope,
    sessionScope: key ? `${key}-session` : SESSION_RECEIPT_SCOPE,
    policies: loadInstallationPolicies(root),
    capabilities: FULL_CAPABILITIES,
    audiences: ['agent', 'supervisor'],
  }
}

/**
 * Receipts that count for this delivery. A conversation hook also reads the
 * session ledger, because `pan governance clause` with no invocation writes
 * there. An invocation scope does not: a session pull must not stand in for
 * a worker who never received the clause.
 */
function receiptsFor(
  root: string,
  delivery: DeliveryScope,
): readonly ClauseReceipt[] {
  const own =
    delivery.runId && delivery.invocationId && delivery.workerId
      ? readInvocationClauseReceipts(
          root,
          delivery.runId,
          delivery.invocationId,
          delivery.workerId,
        )
      : readClauseReceipts(root, delivery.scope)

  const session = delivery.sessionScope ?? SESSION_RECEIPT_SCOPE
  if (
    delivery.scope === session ||
    !delivery.audiences.includes('supervisor')
  ) {
    return own
  }

  return [...own, ...readClauseReceipts(root, session)]
}

function firedFor(
  root: string,
  delivery: DeliveryScope,
): ReturnType<typeof readClauseFired> {
  return delivery.runId && delivery.invocationId && delivery.workerId
    ? readInvocationClauseFired(
        root,
        delivery.runId,
        delivery.invocationId,
        delivery.workerId,
      )
    : readClauseFired(root, delivery.scope)
}

/** Deferred groups the fired context triggers and the scope has no receipt for. */
export function pendingDeferredGroups(
  delivery: DeliveryScope,
  fired: FiredContext,
  receipts: readonly ClauseReceipt[],
  outstanding: ReturnType<typeof readClauseFired> = [],
): { group: DeferredClauseGroup; title: string }[] {
  const pending = new Map<
    string,
    { group: DeferredClauseGroup; title: string }
  >()

  const audience = delivery.audiences.includes('supervisor')
    ? 'supervisor'
    : 'agent'

  for (const policy of delivery.policies) {
    for (const group of deferredClauseGroups(
      policy,
      audience,
      delivery.capabilities,
    )) {
      const key = `${group.policy_id}\u0000${group.trigger}`

      if (
        (triggerFires(group.trigger, fired) ||
          outstanding.some(
            (entry) =>
              entry.policy_id === group.policy_id &&
              entry.trigger === group.trigger &&
              entry.sha256 === group.sha256,
          )) &&
        !hasClauseReceipt(
          receipts,
          group.policy_id,
          group.trigger,
          group.sha256,
        )
      ) {
        pending.set(key, { group, title: policy.title })
      }
    }
  }

  return [...pending.values()]
}

/**
 * The clauses of a group that bind this host. The digest and the receipt stay
 * those of the whole group, so a card, a pull, and a hook on different hosts
 * agree on what was delivered.
 */
function hostTexts(group: DeferredClauseGroup): string[] {
  return usesShellWrapper()
    ? group.texts
    : group.texts.filter((text) => !group.wrapperTexts?.includes(text))
}

/** Render pending groups as one block, in the card's clause text. */
export function renderDeferredDelivery(
  pending: readonly { group: DeferredClauseGroup; title: string }[],
): string {
  return [
    '# Deferred policy clauses',
    '',
    ...pending.flatMap(({ group, title }) => [
      `**${group.policy_id} · ${title}** · \`${group.trigger}\``,
      '',
      ...group.texts.map((text) => `- ${text}`),
      '',
    ]),
  ]
    .join('\n')
    .trimEnd()
}

/** The configured budget applies to the entire host text, not each group. */
export function hookByteBudget(root: string): number {
  try {
    return loadTurnReminderRegistry(root).byte_budget
  } catch {
    // Older installations and minimal fixtures may have no registry.
    return 10240
  }
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')
const REMINDER_FALLBACK =
  'Read the complete active governance card, its pinned reminder, and AGENTS.md operating principles before proceeding.'

/** Never slice a normative reminder or a UTF-8 codepoint to fit the host. */
export function boundedReminder(text: string, budget: number): string {
  if (bytes(text) <= budget) {
    return text
  }

  return bytes(REMINDER_FALLBACK) <= budget ? REMINDER_FALLBACK : ''
}

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`
}

/** Use the actual harness root even when the worker is in another worktree. */
function inlineRecoveryCommand(
  root: string,
  delivery: DeliveryScope,
  group: DeferredClauseGroup,
): string {
  const command = deferredClauseCommand(
    group.policy_id,
    group.trigger,
    shellWord(path.resolve(root, 'bin/pan')),
  )
  const wrapper = usesShellWrapper()
    ? `${shellWord(path.resolve(root, 'bin/pan-run'))} --stream -- `
    : ''

  return `${wrapper}${command}${group.pullArgs ? ` ${group.pullArgs}` : ''}${delivery.invocationId ? ` --invocation ${shellWord(delivery.invocationId)}` : ''}${delivery.workerId ? ` --worker ${shellWord(delivery.workerId)}` : ''}`
}

// Match the shell monitor's UTF-8 display limit. Keep short commands inline;
// for deep worktrees or long worker identities, spool the exact argv instead.
const SHELL_DISPLAY_LIMIT = 400
const PULL_REQUEST_DIR = 'runtime/policy-clauses/pulls'

interface RecoveryPlan {
  command: string
  request?: { path: string; value: object; digest: string }
}

function fitsShellDisplay(command: string): boolean {
  return bytes(command) <= SHELL_DISPLAY_LIMIT && !command.includes('\n')
}

function recoveryPlan(
  root: string,
  delivery: DeliveryScope,
  group: DeferredClauseGroup,
): RecoveryPlan | null {
  const command = inlineRecoveryCommand(root, delivery, group)

  // Only the wrapped hosts limit a command's length.
  if (!usesShellWrapper() || fitsShellDisplay(command)) {
    return { command }
  }

  const value = {
    label: 'deferred-policy-pull',
    cwd: path.resolve(root),
    output: 'stream',
    argv: [
      path.resolve(root, 'bin/pan'),
      'governance',
      'clause',
      '--policy',
      group.policy_id,
      '--trigger',
      group.trigger,
      '--audience',
      delivery.audiences.includes('supervisor') ? 'supervisor' : 'agent',
      '--capabilities',
      (['shell', 'delegation'] as const)
        .filter((capability) => delivery.capabilities[capability])
        .join(','),
      ...(delivery.invocationId ? ['--invocation', delivery.invocationId] : []),
      ...(delivery.workerId ? ['--worker', delivery.workerId] : []),
    ],
  }
  const digest = sha256(`${JSON.stringify(value, null, 2)}\n`)
  const relative = `${PULL_REQUEST_DIR}/${digest}.json`

  // Anchor the request to the wrapper's own checkout, not the host cwd or
  // the common Git directory. This avoids repeating a long absolute path.
  const prepared = `${shellWord(path.resolve(root, 'bin/pan-run'))} --request @harness/${relative}`

  return fitsShellDisplay(prepared)
    ? {
        command: prepared,
        request: { path: path.resolve(root, relative), value, digest },
      }
    : null
}

function requestMatches(plan: RecoveryPlan): boolean {
  if (!plan.request) {
    return true
  }

  try {
    return sha256(readFileSync(plan.request.path)) === plan.request.digest
  } catch {
    return false
  }
}

function materializeRecovery(plan: RecoveryPlan): boolean {
  if (!plan.request || requestMatches(plan)) {
    return true
  }

  try {
    writeJsonAtomic(plan.request.path, plan.request.value)
    return requestMatches(plan)
  } catch {
    return false
  }
}

interface DeliveryOptions {
  base?: string
  suffix?: string
  budget?: number
  includeOutstanding?: boolean
  onActionable?: () => void
}

/**
 * Fit complete groups or their pull commands. Plan the entire text before
 * writing receipts. Keep the eager reminder whenever the recovery notice fits;
 * otherwise explicitly direct the agent to its complete pinned reminder.
 */
export function deliverDeferredClauses(
  root: string,
  conversationId: string | null,
  fired: FiredContext,
  now: Date = new Date(),
  delivery: DeliveryScope = deliveryScope(root, conversationId),
  options: DeliveryOptions = {},
): string | null {
  const pending = pendingDeferredGroups(
    delivery,
    fired,
    receiptsFor(root, delivery),
    options.includeOutstanding ? firedFor(root, delivery) : [],
  ).filter(({ group }) => {
    if (hostTexts(group).length > 0) {
      return true
    }

    // Nothing in the group binds this host, so there is nothing to read.
    recordClauseFired(root, delivery.scope, group, now)
    recordClauseReceipt(root, delivery.scope, group, 'hook', now)
    return false
  })

  if (pending.length === 0) {
    return null
  }

  for (const { group } of pending) {
    recordClauseFired(root, delivery.scope, group, now)
  }

  const budget = options.budget ?? hookByteBudget(root)
  let base = boundedReminder(options.base ?? '', budget)
  const suffix = options.suffix ?? ''
  const pullInstruction = delivery.capabilities.shell
    ? usesShellWrapper()
      ? 'Read the complete pull output (or its full pan-run log if the host truncates it).'
      : 'Read the complete pull output.'
    : 'Ask the supervisor to execute the scoped pull and relay the complete text; you have no shell.'

  const heading = '# Deferred policy clauses'
  const notice =
    'Pending clauses: retrieve the applicable groups from the active card’s Deferred policy index before proceeding. Unresolved groups remain pending.'
  const compose = (parts: string[], pulls = false) =>
    [base, heading, ...parts, pulls ? pullInstruction : '', suffix]
      .filter(Boolean)
      .join('\n\n')
  const full = pending.map(({ group, title }) =>
    [
      `**${group.policy_id} · ${title}** · \`${group.trigger}\``,
      '',
      ...hostTexts(group).map((text) => `- ${text}`),
    ].join('\n'),
  )

  if (bytes(compose(full)) <= budget) {
    pending.forEach(({ group }) =>
      recordClauseReceipt(root, delivery.scope, group, 'hook', now),
    )
    options.onActionable?.()
    return compose(full)
  }

  const plans = pending.map(({ group }) => recoveryPlan(root, delivery, group))
  const unavailable =
    'No usable pull command: ask the supervisor to recover the clause from the owning harness with a shorter path or restore pull request storage.'
  const commands = pending.map(({ group }, index) => {
    const plan = plans[index]
    return `Retrieve ${group.policy_id} (\`${group.trigger}\`):\n${plan ? `\`${plan.command}\`` : unavailable}`
  })

  const materialize = (parts: string[]) =>
    parts.map((part) => {
      const index = commands.indexOf(part)
      const plan = plans[index]

      if (!plan) {
        return part
      }

      if (materializeRecovery(plan)) {
        options.onActionable?.()
        return part
      }

      const group = pending[index].group
      const failure = `Retrieve ${group.policy_id} (\`${group.trigger}\`): pull request unavailable; ask supervisor.`
      return bytes(failure) <= bytes(part)
        ? failure
        : 'Pull request unavailable.'
    })
  let parts = [...commands]

  // Reserve recovery instructions for *every* group before fitting bodies.
  // If even the commands cannot fit, the compact notice plus as many complete
  // commands as fit provides a recovery path. Future hooks re-offer outstanding
  // groups, including one-off events, rather than forgetting them.
  if (bytes(compose(parts, true)) > budget) {
    // Keep the base unless it prevents even one usable pull command.
    if (base && bytes(compose([notice, commands[0]], true)) > budget) {
      base = REMINDER_FALLBACK
    }

    parts = [notice]

    if (bytes(compose(parts, true)) > budget) {
      // Leave obligations pending when even the notice cannot fit.
      return boundedReminder(
        [base, notice].filter(Boolean).join('\n\n'),
        budget,
      )
    }

    for (const command of commands) {
      if (bytes(compose([...parts, command], true)) <= budget) {
        parts.push(command)
      }
    }

    return compose(materialize(parts), true)
  }

  const delivered = []

  // A small group can be delivered alongside a large group's pull fallback.
  for (let index = 0; index < pending.length; index += 1) {
    const candidate = parts.map((part, i) => (i === index ? full[index] : part))

    if (bytes(compose(candidate, true)) <= budget) {
      parts = candidate
      delivered.push(pending[index].group)
    }
  }

  const text = compose(materialize(parts), true)
  delivered.forEach((group) =>
    recordClauseReceipt(root, delivery.scope, group, 'hook', now),
  )

  if (delivered.length) {
    options.onActionable?.()
  }

  return text
}

/**
 * A pull must not be blocked by the very shell clause it retrieves. Exempt
 * only an exact, generated, single wrapped command for an outstanding group
 * in this scope; arbitrary commands, chaining and sibling pulls stay guarded.
 */
export function isDeferredRecoveryPull(
  root: string,
  delivery: DeliveryScope,
  fired: FiredContext,
  input: unknown,
): boolean {
  if (
    !delivery.capabilities.shell ||
    fired.classes.length !== 1 ||
    fired.classes[0] !== 'shell' ||
    fired.paths.length
  ) {
    return false
  }

  const command = recordInput(input).command

  if (typeof command !== 'string') {
    return false
  }

  return pendingDeferredGroups(
    delivery,
    fired,
    receiptsFor(root, delivery),
    firedFor(root, delivery),
  ).some(({ group }) => {
    const plan = recoveryPlan(root, delivery, group)

    if (plan && command.trim() === plan.command) {
      return requestMatches(plan)
    }

    // Accept the exact inline command when a prepared request is preferred.
    const inline = inlineRecoveryCommand(root, delivery, group)
    return fitsShellDisplay(inline) && command.trim() === inline
  })
}

/**
 * True when the operator prompt opens with the slash command or the `pan`
 * command. A mention later in the prompt does not fire the event.
 */
function promptOpens(prompt: string, command: string): boolean {
  return new RegExp(
    `^\\s*(?:\\/pan-${command}\\b|(?:\\.\\/bin\\/)?pan\\s+${command}\\b)`,
    'u',
  ).test(prompt)
}

/**
 * Build the fired context from a tool-hook payload. `away`, `pause`, and
 * `gate_failure` are also state events: `away` fires on every hook call while
 * a live run snapshots away mode as enabled, `pause` while a run is paused,
 * and `gate_failure` while a live run is paused for a repeated hard-failure
 * signature, because operators resume from the CLI and the session sees only
 * `resume`.
 */
export function firedContext(
  root: string,
  input: {
    hookEvent: string | null
    toolName: string | null
    toolInput: unknown
    toolOutput?: unknown
    workspaceRoots?: string[]
    workspaceRoot?: string
    prompt: string
  },
): FiredContext {
  const failed =
    input.hookEvent === 'postToolUseFailure' ||
    input.hookEvent === 'PostToolUseFailure'
  const { classes, events, paths } = policyToolEvidence(
    input.toolName,
    input.toolInput,
    input.toolOutput,
    failed,
  )

  if (promptOpens(input.prompt, 'resume')) {
    events.push('resume')
  }

  const watched = listRunStatesWhere(
    root,
    (run) => run.away_mode?.enabled === true || run.status === 'paused',
  ).filter(runIsLive)

  if (
    promptOpens(input.prompt, 'pause') ||
    watched.some((run) => run.status === 'paused')
  ) {
    events.push('pause')
  }

  if (watched.some((run) => run.away_mode?.enabled === true)) {
    events.push('away')
  }

  if (watched.some(isSameReasonPause)) {
    events.push('gate_failure')
  }

  const pathTool = paths.length > 0
  // The hook's root is the harness, not necessarily the active workspace.
  // Host roots also identify worktrees whose absolute paths lie outside it.
  const workspaceRoots =
    input.workspaceRoots?.filter((entry) => path.isAbsolute(entry)) ?? []
  const workspaces = !pathTool
    ? []
    : input.workspaceRoot
      ? [input.workspaceRoot]
      : workspaceRoots.length > 0
        ? workspaceRoots
        : [
            path.resolve(
              root,
              readInstallationIdentity(root)?.workspace_root ?? '.',
            ),
          ]

  return {
    classes,
    events,
    paths: pathTool
      ? [
          ...new Set(
            workspaces.flatMap((workspace) =>
              normalizeToolPaths(workspace, paths),
            ),
          ),
        ]
      : [],
  }
}

export interface PreToolDecision {
  permission: 'allow' | 'deny'
  user_message?: string
  agent_message?: string
  additional_context?: string
}

export function deferredUnavailable(): PreToolDecision {
  const message =
    'Pancreator could not deliver deferred policy guidance. Check the governance card and repair the installation. Outstanding clauses still require retrieval.'
  return {
    permission: 'allow',
    agent_message: message,
    additional_context: message,
  }
}

/**
 * Deny a first call once so the agent reads the clauses before it acts. The
 * receipt lands only for a complete body; a pull fallback holds the retry
 * until retrieval. Only the classes in
 * `PRE_TOOL_DENY_CLASSES` are held; other classes receive clauses after use.
 *
 * With `advisory`, the host can add context to an allowed call, so the clauses
 * travel beside the call. A denial there replaces the tool result with policy
 * text, which a model reasonably reads as an injected instruction.
 */
export function preToolDecision(
  root: string,
  conversationId: string | null,
  fired: FiredContext,
  now: Date = new Date(),
  suppliedDelivery?: DeliveryScope,
  toolInput?: unknown,
  { advisory = false }: { advisory?: boolean } = {},
): PreToolDecision {
  const holds = !advisory || holdsOnEveryHost(fired.classes)
  const delivery = suppliedDelivery ?? deliveryScope(root, conversationId)

  // Every trigger this call fires is recorded, so a clause that never
  // reaches the agent shows up at submit as fired without a receipt.
  for (const { group } of pendingDeferredGroups(
    delivery,
    { ...fired, events: [] },
    receiptsFor(root, delivery),
  )) {
    recordClauseFired(root, delivery.scope, group, now)
  }

  const held: FiredContext = {
    ...fired,
    classes: fired.classes.filter((entry) =>
      PRE_TOOL_DENY_CLASSES.includes(entry),
    ),
    events: [],
  }

  if (held.classes.length === 0 && held.paths.length === 0) {
    return { permission: 'allow' }
  }

  if (isDeferredRecoveryPull(root, delivery, held, toolInput)) {
    return { permission: 'allow' }
  }

  let actionable = false
  const text = deliverDeferredClauses(
    root,
    conversationId,
    held,
    now,
    delivery,
    {
      onActionable: () => {
        actionable = true
      },
      suffix: holds
        ? 'Read the clauses above, retrieve any listed clauses, then repeat the original call.'
        : '',
    },
  )

  if (text === null) {
    return { permission: 'allow' }
  }

  if (!actionable) {
    return deferredUnavailable()
  }

  if (!holds) {
    return { permission: 'allow', additional_context: text }
  }

  return {
    permission: 'deny',
    user_message:
      'Pancreator requires deferred policy clauses before this call.',
    agent_message: text,
  }
}

export { clauseReceiptPath }
