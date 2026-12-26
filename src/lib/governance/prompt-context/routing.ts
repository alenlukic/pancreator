/**
 * The prompt hook: command and role routing, the conversation store, and the
 * hook response.
 */

import { readdirSync } from 'node:fs'
import path from 'node:path'

import { sessionHost } from '../../project-config/resolve.js'
import { sameWorkspaceRepository } from '../../repository-checks/paths.js'
import { STANDALONE_MODES } from '../../governance-card/modes.js'
import {
  findAgent,
  findAgentHarnessRoot,
  readIndex,
  resolveCanonicalId,
} from '../../agent-index/store.js'
import { findInvocationWorker } from '../../policy-worker-scope.js'
import {
  readInstallationIdentity,
  registeredInstallations,
} from '../../project-config.js'
import {
  isRecord,
  fileExists,
  readText,
  readJson,
  writeJsonAtomic,
} from '../../io.js'
import type { RunState } from '../../types.js'
import {
  ROLE_SET,
  conversationPath,
  conversationReadPath,
  loadTurnReminderRegistry,
  type TurnReminderRegistry,
  type TurnReminderRole,
} from './registry.js'
import { liveRuns } from './cards.js'
import {
  deliverDeferredClauses,
  boundedReminder,
  hookByteBudget,
  deliveryScope,
  deferredUnavailable,
  firedContext,
  holdsOnEveryHost,
  preToolDecision,
  type PreToolDecision,
} from './deferred.js'
import { principlesReminder, renderTurnReminder } from './reminders.js'
import type { CanonicalReminderOptions } from './canonical.js'
import {
  initialPolicyReminder,
  isInvocationContext,
} from '../../policy-delivery.js'
import {
  inferredSupervisorRole,
  launchedLean,
  PENDING_START,
  startedSupervisedRun,
  supervisionEnded,
} from './run-roles.js'

interface ConversationRecord {
  role: Exclude<TurnReminderRole, 'none'>
  mode: string | null
  updated_at: string
  run_id?: string
}

interface ConversationStore {
  schema_version: 1
  conversations: Record<string, ConversationRecord>
}

interface PromptPayload {
  host: string | null
  conversation_id: string | null
  parent_conversation_id: string | null
  parent_tool_call_id: string | null
  hook_event_name: string | null
  prompt: string
  tool_name: string | null
  tool_input: unknown
  tool_output: unknown
  workspace_roots: string[]
}

/** Stored mode of a conversation that carries a one-shot run or a goal. */
const LEAN_MODE = 'lean'

interface RoleResolution {
  role: TurnReminderRole
  mode: string | null
  run_id?: string
}

export interface PromptContextResponse {
  continue: true
  additional_context?: string
}
// The Copilot runtime in VS Code replaces a project hook's context on the
// first prompt with its own, so session start carries the reminder too.
const TOOL_HOOK_EVENTS = new Set([
  'postToolUse',
  'PostToolUse',
  'postToolUseFailure',
  'PostToolUseFailure',
])
const HOOK_EVENTS = new Set([
  'beforeSubmitPrompt',
  'UserPromptSubmit',
  'sessionStart',
  'SessionStart',
  ...TOOL_HOOK_EVENTS,
])

const SUPERVISOR_COMMAND_ROLES: Record<string, TurnReminderRole> = {
  'pan-start': 'regular-supervisor',
  'pan-resume': 'regular-supervisor',
  'pan-qa-workflow': 'regular-supervisor',
  'pan-cohort': 'cohort-supervisor',
  'pan-horizon': 'long-horizon-supervisor',
}

const STANDALONE_COMMAND_ROLES: Record<string, TurnReminderRole> = {
  'pan-pair': 'pair',
  'pan-shepherd': 'shepherd',
  'pan-debloat': 'debloat',
  'pan-cleanup': 'cleanup',
}

/** Bounded read-only commands that do not select a persistent reminder role. */
const EXCLUDED_COMMANDS = new Set([
  'pan-augment',
  'pan-status',
  'pan-summarize-context',
  'pan-validate',
])

function parsePayload(value: unknown): PromptPayload {
  if (!isRecord(value)) {
    throw new Error('hook payload MUST be an object')
  }

  return {
    host: typeof value.host === 'string' ? value.host : null,
    conversation_id:
      typeof value.conversation_id === 'string' &&
      value.conversation_id.length > 0
        ? value.conversation_id
        : null,
    parent_conversation_id:
      typeof value.parent_conversation_id === 'string'
        ? value.parent_conversation_id
        : null,
    parent_tool_call_id:
      typeof value.parent_tool_call_id === 'string'
        ? value.parent_tool_call_id
        : null,
    hook_event_name:
      typeof value.hook_event_name === 'string'
        ? value.hook_event_name
        : typeof value.hookEventName === 'string'
          ? value.hookEventName
          : null,
    prompt: typeof value.prompt === 'string' ? value.prompt : '',
    tool_name:
      typeof value.tool_name === 'string'
        ? value.tool_name
        : typeof value.toolName === 'string'
          ? value.toolName
          : null,
    tool_input: value.tool_input ?? value.toolInput ?? null,
    tool_output:
      value.tool_output ?? value.tool_response ?? value.toolResult ?? null,
    workspace_roots: Array.isArray(value.workspace_roots)
      ? value.workspace_roots.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : [],
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Match the opening line of a canonical command source against the body Cursor
 * expands. Projection substitutes `{{…}}` placeholders and Cursor substitutes
 * `$ARGUMENTS`, so both spans match any single-line text.
 */
function commandSourceMarker(root: string, command: string): RegExp | null {
  const source = path.join(
    root,
    'library',
    'cursor',
    'commands',
    `${command}.md`,
  )

  if (!fileExists(source)) {
    return null
  }

  const marker = readText(source)
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)

  if (!marker) {
    return null
  }

  return new RegExp(
    marker
      .split(/\{\{[A-Z0-9_]+\}\}|\$ARGUMENTS/u)
      .map((fragment) => escapeRegExp(fragment))
      .join('[^\\n]*'),
    'u',
  )
}

function knownCommands(root: string): string[] {
  const directory = path.join(root, 'library', 'cursor', 'commands')

  try {
    return readdirSync(directory)
      .filter((name) => name.startsWith('pan-') && name.endsWith('.md'))
      .map((name) => name.slice(0, -3))
      .sort()
  } catch {
    return []
  }
}

/**
 * The command a turn invokes, or null for an ordinary message. A token is an
 * invocation only in command position at the head of the prompt, and only when
 * it names a projected command. Prose that mentions `pan watch` names a command
 * without invoking one, and classifying it would persist the wrong role.
 */
function explicitCommand(
  root: string,
  { host, prompt }: PromptPayload,
): string | null {
  const commands = new Set(knownCommands(root))
  const head = prompt.trimStart()
  const literal = /^\/(pan-[a-z0-9-]+)\b/u.exec(head)?.[1]

  if (literal && commands.has(literal)) {
    return literal
  }

  if (host === 'codex') {
    const skill =
      /^\$(pan-[a-z0-9-]+)(?=\s|$)/u.exec(head)?.[1] ??
      /^\[\$(pan-[a-z0-9-]+)\]\(/u.exec(head)?.[1]

    if (skill && commands.has(skill)) {
      return skill
    }
  }

  const shell = /^(?:\.\/bin\/)?pan\s+([a-z][a-z0-9-]*)\b/u.exec(head)?.[1]

  if (shell && commands.has(`pan-${shell}`)) {
    return `pan-${shell}`
  }

  for (const command of commands) {
    const marker = commandSourceMarker(root, command)

    if (marker?.test(prompt)) {
      return command
    }
  }

  return null
}

function modeForCommand(command: string): string | null {
  const direct = command.slice('pan-'.length)

  if (STANDALONE_MODES[direct]) {
    return direct
  }

  const aliases: Record<string, string> = {
    decompose: 'decomposition',
    'summarize-context': 'unbound',
  }

  return aliases[direct] ?? null
}

function roleForCommand(command: string): RoleResolution {
  const supervisorRole = SUPERVISOR_COMMAND_ROLES[command]

  if (supervisorRole) {
    return { role: supervisorRole, mode: 'supervisor' }
  }

  const standaloneRole = STANDALONE_COMMAND_ROLES[command]

  if (standaloneRole) {
    return {
      role: standaloneRole,
      mode: modeForCommand(command),
    }
  }

  if (command === 'pan-meta-orchestrator' || EXCLUDED_COMMANDS.has(command)) {
    return { role: 'none', mode: null }
  }

  return { role: 'standalone-other', mode: modeForCommand(command) }
}

function readConversationStore(
  root: string,
  registry: TurnReminderRegistry,
  now: Date,
  host: string | null,
): ConversationStore {
  const readPath = conversationReadPath(root, host)

  if (!fileExists(readPath)) {
    return { schema_version: 1, conversations: {} }
  }

  // The store is a cache the resolver owns, so unreadable content, an unusable
  // shape, or a single corrupt record is dropped and rewritten on the next
  // turn. Throwing here would leave every conversation without a reminder
  // until the file is deleted by hand, because the caller answers permissively
  // and never writes.
  let value: unknown

  try {
    value = readJson(readPath)
  } catch {
    return { schema_version: 1, conversations: {} }
  }

  if (
    !isRecord(value) ||
    value.schema_version !== 1 ||
    !isRecord(value.conversations)
  ) {
    return { schema_version: 1, conversations: {} }
  }

  const cutoff =
    now.getTime() - registry.state.max_age_days * 24 * 60 * 60 * 1000
  const conversations: Record<string, ConversationRecord> = {}

  for (const [conversationId, candidate] of Object.entries(
    value.conversations,
  )) {
    if (
      !isRecord(candidate) ||
      typeof candidate.role !== 'string' ||
      !ROLE_SET.has(candidate.role) ||
      candidate.role === 'none' ||
      (candidate.mode !== null && typeof candidate.mode !== 'string') ||
      typeof candidate.updated_at !== 'string'
    ) {
      continue
    }

    const updatedAt = Date.parse(candidate.updated_at)

    if (!Number.isFinite(updatedAt) || updatedAt < cutoff) {
      continue
    }

    conversations[conversationId] = {
      role: candidate.role as Exclude<TurnReminderRole, 'none'>,
      mode: candidate.mode,
      updated_at: candidate.updated_at,
      ...(typeof candidate.run_id === 'string'
        ? { run_id: candidate.run_id }
        : {}),
    }
  }

  return { schema_version: 1, conversations }
}

function writeConversationStore(
  root: string,
  registry: TurnReminderRegistry,
  store: ConversationStore,
  host: string | null,
): void {
  const entries = Object.entries(store.conversations)
    .sort(
      ([, left], [, right]) =>
        Date.parse(right.updated_at) - Date.parse(left.updated_at),
    )
    .slice(0, registry.state.max_entries)

  writeJsonAtomic(conversationPath(root, host), {
    schema_version: 1,
    conversations: Object.fromEntries(entries),
  })
}

/** A Codex shell inherits the thread ID that its prompt hook reports. Record
 * the route only after the CLI has created or resumed the actual run. */
export function recordCodexStartRoute(
  root: string,
  run: RunState,
  lean: boolean,
): void {
  const session = process.env.CODEX_THREAD_ID

  if (
    sessionHost() !== 'codex' ||
    !session ||
    !/^[A-Za-z0-9_-]+$/u.test(session)
  ) {
    return
  }

  try {
    const now = new Date()
    const registry = loadTurnReminderRegistry(root)
    const store = readConversationStore(root, registry, now, 'codex')
    store.conversations[session] = {
      role: lean ? 'unbound' : 'regular-supervisor',
      mode: lean ? LEAN_MODE : 'supervisor',
      run_id: run.run_id,
      updated_at: now.toISOString(),
    }
    writeConversationStore(root, registry, store, 'codex')
  } catch {
    process.stderr.write(
      'Pancreator could not record the Codex reminder route. Use the prepared workflow contract.\n',
    )
  }
}

function resolveRole(
  root: string,
  payload: PromptPayload,
  store: ConversationStore,
  runs: RunState[],
): RoleResolution {
  if (
    /\b(?:\.\/bin\/)?pan\s+horizon\s+start\b[^\n]*\s--headless\b/u.test(
      payload.prompt,
    )
  ) {
    return { role: 'none', mode: null }
  }

  const command = explicitCommand(root, payload)

  // The session picks the workflow, so its prompt cannot show which contract
  // applies. The run it creates does.
  if (command === 'pan-start') {
    return { role: 'unbound', mode: PENDING_START }
  }

  // A lean launch and a goal follow their own command file. The reminders for
  // other roles describe a watch loop and a card that neither one has.
  if (
    command === 'pan-goal' ||
    (command === 'pan-resume' &&
      runs.length > 0 &&
      runs.every((run) => launchedLean(run)))
  ) {
    return { role: 'unbound', mode: LEAN_MODE }
  }

  if (command) {
    return roleForCommand(command)
  }

  if (/\bpan-meta-orchestrator\b/u.test(payload.prompt)) {
    return { role: 'none', mode: null }
  }

  const stored = payload.conversation_id
    ? store.conversations[payload.conversation_id]
    : undefined
  const inferred = inferredSupervisorRole(runs)

  if (stored) {
    if (
      stored.role === 'regular-supervisor' ||
      stored.role === 'cohort-supervisor'
    ) {
      if (!inferred) {
        // An approved plan can route into a lean run, which needs no supervisor.
        return {
          role: 'unbound',
          mode: runs.some(launchedLean) ? LEAN_MODE : 'unbound',
        }
      }

      return { role: inferred, mode: 'supervisor' }
    }

    if (startedSupervisedRun(payload, stored, runs)) {
      return { role: inferred ?? 'regular-supervisor', mode: 'supervisor' }
    }

    // The next operator prompt ends the lean turn, unless it answers a lean
    // run that still waits, such as the approval of its plan. The CLI records
    // the Codex route, so a pending Codex start owns no run.
    if (
      payload.prompt.length > 0 &&
      (stored.mode === PENDING_START || stored.mode === LEAN_MODE)
    ) {
      const waits =
        runs.some(launchedLean) &&
        !(stored.mode === PENDING_START && payload.host === 'codex')

      return waits
        ? { ...stored, mode: LEAN_MODE }
        : { role: 'unbound', mode: 'unbound' }
    }

    return stored
  }

  return inferred && !payload.conversation_id
    ? { role: inferred, mode: 'supervisor' }
    : { role: 'unbound', mode: 'unbound' }
}

/**
 * Defer policy text while the calling session chooses a start route. Once
 * chosen, only the lean session and its worker use the short contract.
 */
function defersPolicyText(
  root: string,
  payload: PromptPayload,
  now: Date,
): boolean {
  const { conversations } = readConversationStore(
    root,
    loadTurnReminderRegistry(root),
    now,
    payload.host,
  )

  const worker = findInvocationWorker(
    root,
    payload.conversation_id,
    payload.parent_tool_call_id,
  )
  const stored =
    payload.conversation_id === null
      ? undefined
      : conversations[payload.conversation_id]

  if (!worker && stored?.mode === PENDING_START) {
    return !startedSupervisedRun(payload, stored, liveRuns(root, payload.host))
  }

  // The card of a lean run is its worker's whole contract on every host.
  if (
    worker &&
    liveRuns(root, payload.host).some(
      (run) => run.run_id === worker.run_id && launchedLean(run),
    )
  ) {
    return true
  }

  let parent = payload.parent_conversation_id
  if (payload.host === 'codex' && parent === null && payload.conversation_id) {
    const index = readIndex(root)
    const childId = resolveCanonicalId(index, payload.conversation_id)
    parent = childId
      ? (findAgent(index, childId)?.parent_agent_id ?? null)
      : null
  }

  return [payload.conversation_id, parent].some((id) => {
    const record = id === null ? undefined : conversations[id]

    if (record?.mode === PENDING_START) {
      return (
        !worker &&
        payload.host !== 'codex' &&
        !startedSupervisedRun(payload, record, liveRuns(root, payload.host))
      )
    }

    if (
      record &&
      !worker &&
      supervisionEnded(record, liveRuns(root, payload.host))
    ) {
      return true
    }

    return (
      record?.mode === LEAN_MODE && (!worker || worker.run_id === record.run_id)
    )
  })
}

function rootGovernsWorkspace(
  root: string,
  workspaceRoots: readonly string[],
): boolean {
  const identity = readInstallationIdentity(root)

  if (!identity?.installation_mode) {
    return false
  }

  const workspace = path.resolve(root, identity.workspace_root ?? '.')
  return workspaceRoots.some(
    (entry) =>
      path.resolve(entry) === workspace ||
      sameWorkspaceRepository(workspace, entry),
  )
}

/**
 * Return an external Pancreator root for the payload workspace, or null once
 * the current root already governs it so hook routing stops in one hop.
 */
export function resolveTargetHarnessRoot(
  root: string,
  payload: {
    conversation_id?: string | null
    parent_tool_call_id?: string | null
    workspace_roots?: readonly string[]
  },
): string | null {
  const indexed = findAgentHarnessRoot(
    root,
    payload.conversation_id,
    payload.parent_tool_call_id,
  )

  if (indexed) {
    return indexed
  }

  const workspaceRoots = payload.workspace_roots ?? []

  if (
    workspaceRoots.length === 0 ||
    rootGovernsWorkspace(root, workspaceRoots)
  ) {
    return null
  }

  const resolvedRoot = path.resolve(root)
  // A registered binding takes precedence over the conventional embedded path.
  // The conventional path is only eligible when its own identity agrees.
  const registered = new Set<string>()

  for (const installation of registeredInstallations(root)) {
    const candidate = path.resolve(installation.path)

    if (
      candidate !== resolvedRoot &&
      rootGovernsWorkspace(candidate, workspaceRoots)
    ) {
      registered.add(candidate)
    }
  }

  if (registered.size > 1) {
    throw new Error(
      'Ambiguous registered Pancreator installations for this workspace.',
    )
  }

  if (registered.size === 1) {
    const [onlyRegistered] = registered
    return onlyRegistered ?? null
  }

  const embedded = new Set(
    workspaceRoots
      .map((workspace) => path.resolve(workspace, '.pancreator'))
      .filter(
        (candidate) =>
          candidate !== resolvedRoot &&
          rootGovernsWorkspace(candidate, workspaceRoots),
      ),
  )

  if (embedded.size > 1) {
    throw new Error(
      'Ambiguous embedded Pancreator installations for this workspace.',
    )
  }

  if (embedded.size === 1) {
    const [onlyEmbedded] = embedded
    return onlyEmbedded ?? null
  }

  return null
}

/**
 * Render the same governance reminder for prompt, session, and tool hooks,
 * ending with the current operating principles from AGENTS.md. Prompts select
 * the role; tool cycles reuse the stored role without transcript inspection.
 * Excluded roles receive the common reminder without persisting a role.
 * Other events return only `{ continue: true }`. Errors disclose unavailable
 * delivery without blocking the session.
 */
export function resolvePromptContext(
  root: string,
  payloadText: string,
  now = new Date(),
  onReminderScope?: (scope: CanonicalReminderOptions) => void,
): PromptContextResponse {
  try {
    const parsed = parsePayload(JSON.parse(payloadText))
    const externalRoot = resolveTargetHarnessRoot(root, parsed)

    if (externalRoot) {
      return resolvePromptContext(
        externalRoot,
        payloadText,
        now,
        onReminderScope,
      )
    }
  } catch (error) {
    return {
      continue: true,
      additional_context: `Pancreator reminder delivery unavailable: ${error instanceof Error ? error.message : String(error)}; no recurring delivery is verified. Resolve the installation before acting.`,
    }
  }

  const budget = hookByteBudget(root)
  const original = resolveBaseContext(root, payloadText, now, onReminderScope)
  const base =
    original.additional_context === undefined
      ? original
      : {
          ...original,
          additional_context: boundedReminder(
            original.additional_context,
            budget,
          ),
        }

  try {
    const payload = parsePayload(JSON.parse(payloadText))

    if (
      payload.hook_event_name !== null &&
      !HOOK_EVENTS.has(payload.hook_event_name)
    ) {
      return base
    }

    if (defersPolicyText(root, payload, now)) {
      return { continue: true }
    }

    const delivery = deliveryScope(
      root,
      payload.conversation_id,
      payload.parent_tool_call_id,
      payload.host,
    )
    const deferred = deliverDeferredClauses(
      root,
      payload.conversation_id,
      firedContext(root, {
        hookEvent: payload.hook_event_name,
        toolName: payload.tool_name,
        toolInput: payload.tool_input,
        toolOutput: payload.tool_output,
        workspaceRoots: payload.workspace_roots,
        workspaceRoot: delivery.workspaceRoot,
        prompt: payload.prompt,
      }),
      now,
      delivery,
      { base: base.additional_context, budget, includeOutstanding: true },
    )

    return deferred === null
      ? base
      : {
          continue: true,
          additional_context: deferred,
        }
  } catch {
    // Delivery is best effort: the card index and `pan governance clause`
    // still reach every deferred clause when a hook fails here.
    return base
  }
}

/**
 * `preToolUse` hook response: hold a first call of a clause-bearing class
 * once, so the agent reads the deferred clauses before it acts.
 */
export function resolvePreToolDecision(
  root: string,
  payloadText: string,
  now = new Date(),
): PreToolDecision {
  try {
    const payload = parsePayload(JSON.parse(payloadText))
    const externalRoot = resolveTargetHarnessRoot(root, payload)

    if (externalRoot) {
      return resolvePreToolDecision(externalRoot, payloadText, now)
    }

    const delivery = deliveryScope(
      root,
      payload.conversation_id,
      payload.parent_tool_call_id,
      payload.host,
    )

    // The unified exec alias can carry the native argument name. The
    // deferred pull exemption needs the same command as tool classification.
    const input = payload.tool_input
    const toolInput =
      payload.tool_name === 'exec_command' &&
      isRecord(input) &&
      typeof input.command !== 'string' &&
      typeof input.cmd === 'string'
        ? { ...input, command: input.cmd }
        : input

    const fired = firedContext(root, {
      hookEvent: payload.hook_event_name,
      toolName: payload.tool_name,
      toolInput,
      workspaceRoots: payload.workspace_roots,
      workspaceRoot: delivery.workspaceRoot,
      prompt: '',
    })

    if (
      defersPolicyText(root, payload, now) &&
      !holdsOnEveryHost(fired.classes)
    ) {
      return { permission: 'allow' }
    }

    return preToolDecision(
      root,
      payload.conversation_id,
      fired,
      now,
      delivery,
      toolInput,
      { advisory: payload.host === 'claude' },
    )
  } catch {
    // A wildcard hook cannot turn a failure of its own dependencies into
    // authority over every tool. Keep errors and payload data out of stdout.
    return deferredUnavailable()
  }
}

function resolveBaseContext(
  root: string,
  payloadText: string,
  now: Date,
  onReminderScope?: (scope: CanonicalReminderOptions) => void,
): PromptContextResponse {
  try {
    const registry = loadTurnReminderRegistry(root)
    const payload = parsePayload(JSON.parse(payloadText))

    if (
      payload.hook_event_name !== null &&
      !HOOK_EVENTS.has(payload.hook_event_name)
    ) {
      return { continue: true }
    }

    const principles = principlesReminder(root)
    const indexPath = path.join(root, 'runtime/logs/agents/index.json')

    if (payload.conversation_id && fileExists(indexPath)) {
      const index = readJson(indexPath)

      if (isRecord(index) && Array.isArray(index.agents)) {
        const aliases = isRecord(index.aliases) ? index.aliases : {}
        const identity =
          aliases[payload.conversation_id] ?? payload.conversation_id
        const worker = index.agents.find(
          (entry: unknown) =>
            isRecord(entry) &&
            entry.agent_id === identity &&
            typeof entry.run_id === 'string' &&
            typeof entry.invocation_id === 'string',
        )

        if (isRecord(worker) && typeof worker.run_id === 'string') {
          const run = liveRuns(root, payload.host).find(
            (entry) => entry.run_id === worker.run_id,
          )
          const active = run?.current_invocation

          if (active && active.id === worker.invocation_id) {
            const snapshot = readJson(path.resolve(root, active.json_path))

            if (
              isInvocationContext(snapshot) &&
              snapshot.context_contract_version === 1
            ) {
              const reminder = initialPolicyReminder(snapshot, active.json_path)
              onReminderScope?.({
                host: 'vscode',
                provider: 'openai',
                session: payload.conversation_id,
                role: 'worker',
                invocation: active.json_path,
              })
              return {
                continue: true,
                additional_context: `${reminder.reminder.content}\n\n${principles}`,
              }
            }
          }
          return {
            continue: true,
            additional_context: `Invocation-bound worker reminder unavailable. Read the complete invocation and its pinned initial reminder; recurring delivery is unverified.\n\n${principles}`,
          }
        }
      }
    }

    const store = readConversationStore(root, registry, now, payload.host)
    const runs = liveRuns(root, payload.host)
    const rolePayload =
      payload.hook_event_name !== null &&
      TOOL_HOOK_EVENTS.has(payload.hook_event_name)
        ? { ...payload, prompt: '' }
        : payload
    const resolution = resolveRole(root, rolePayload, store, runs)

    if (payload.conversation_id && resolution.role !== 'none') {
      store.conversations[payload.conversation_id] = {
        role: resolution.role,
        mode: resolution.mode,
        updated_at: now.toISOString(),
        ...(resolution.run_id === undefined
          ? {}
          : { run_id: resolution.run_id }),
      }
      writeConversationStore(root, registry, store, payload.host)
    }

    const reminder = renderTurnReminder(
      root,
      resolution.role === 'none' ? 'unbound' : resolution.role,
      {
        mode: resolution.mode,
        registry,
        liveRuns: runs,
      },
    )

    if (payload.conversation_id) {
      onReminderScope?.({
        host: 'vscode',
        provider: 'openai',
        session: payload.conversation_id,
        role: resolution.role === 'none' ? 'unbound' : resolution.role,
      })
    }

    return {
      continue: true,
      additional_context: `${reminder.content}\n\n${principles}`,
    }
  } catch (error) {
    return {
      continue: true,
      additional_context: `Pancreator reminder delivery unavailable (${error instanceof Error ? error.name : 'unknown error'}). Read the active governance contract and its pinned reminder; no recurring delivery is verified.`,
    }
  }
}
