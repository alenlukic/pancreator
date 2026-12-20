/**
 * Thin entry point for the agent-index Cursor hook.
 *
 * Imported by `bin/pan-hook-agent-index`. Imports only the hook handlers and
 * store of `src/lib/agent-index/`, and `src/lib/io`, for fast hook startup.
 *
 * Reads the Cursor hook payload from stdin and writes the event-appropriate
 * JSON response to stdout. Fails open on any error (C-002).
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveLaunchHarnessRoot } from './lib/agent-index/launch-root.js'
import { recordHookHealth } from './lib/agent-index/health.js'
import {
  handlePostToolUse,
  handlePreToolUse,
  handleSubagentStart,
  handleSubagentStop,
  resolveStoppedChildHarnessRoot,
  subagentLaunchTools,
} from './lib/agent-index/hooks.js'
import {
  AGENTS_DIR,
  findAgentHarnessRoot,
  parseToolInput,
  readIndex,
  resolveCanonicalId,
  type HookPayload,
  type PostToolUsePayload,
  type PreToolUsePayload,
  type SubagentStartPayload,
  type SubagentStopPayload,
} from './lib/agent-index/store.js'
import { findProjectRoot, isPancreatorRoot } from './lib/io.js'

type EventName =
  | 'preToolUse'
  | 'postToolUse'
  | 'postToolUseFailure'
  | 'subagentStart'
  | 'subagentStop'

const PERMISSION_ALLOW = '{"permission":"allow"}'
const EMPTY_RESPONSE = '{}'

function eventDefaultResponse(event: EventName): string {
  // preToolUse and subagentStart return allow; all others return {}
  return event === 'preToolUse' || event === 'subagentStart'
    ? PERMISSION_ALLOW
    : EMPTY_RESPONSE
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Payload fields whose values the identity probe needs to compare. */
const PROBE_ID_FIELD = /(^|_)(id|ids|path)$/u

/**
 * While `runtime/logs/agents/probe.enabled` exists, append each payload's
 * field names, `tool_input` field names, and identifier or path values, so the
 * subagent identity probe sees fields the index does not read. No other value
 * is written.
 */
function captureProbe(
  root: string,
  event: EventName,
  payload: Record<string, unknown>,
): void {
  const directory = path.join(root, AGENTS_DIR)

  if (!existsSync(path.join(directory, 'probe.enabled'))) {
    return
  }

  const toolInput = isRecord(payload.tool_input) ? payload.tool_input : null
  const ids = Object.fromEntries(
    Object.entries(payload).filter(
      ([key, value]) => PROBE_ID_FIELD.test(key) && typeof value === 'string',
    ),
  )

  appendFileSync(
    path.join(directory, 'probe-payloads.jsonl'),
    `${JSON.stringify({
      recorded_at: new Date().toISOString(),
      event,
      fields: Object.keys(payload).sort(),
      tool_input_fields: toolInput ? Object.keys(toolInput).sort() : null,
      ids,
    })}\n`,
  )
}

function run(event: EventName, payloadText: string): void {
  const defaultResponse = eventDefaultResponse(event)

  let diagnosticRoot = fileURLToPath(new URL('../../', import.meta.url))

  try {
    const root = findProjectRoot()
    diagnosticRoot = root
    recordHookHealth(root, event, 'arrived')
    const payload = JSON.parse(payloadText) as unknown

    if (!isRecord(payload)) {
      recordHookHealth(root, event, 'invalid_payload')
      process.stdout.write(`${defaultResponse}\n`)
      return
    }

    const identifiers = Object.fromEntries(
      [
        'conversation_id',
        'subagent_id',
        'tool_use_id',
        'tool_call_id',
        'parent_tool_call_id',
        'tool_name',
      ].flatMap((key) => {
        const value = payload[key]
        return typeof value === 'string' &&
          /^[A-Za-z0-9._:-]{1,128}$/u.test(value)
          ? [[key, value]]
          : []
      }),
    )
    const hasIdentity =
      typeof payload.conversation_id === 'string' ||
      typeof payload.subagent_id === 'string'
    recordHookHealth(
      root,
      event,
      hasIdentity ? 'recognized' : 'identity_missing',
      {
        ...identifiers,
        fields: Object.keys(payload)
          .filter((key) => /^[A-Za-z0-9_]{1,64}$/u.test(key))
          .sort()
          .slice(0, 40),
      },
    )

    try {
      captureProbe(root, event, payload)
    } catch {
      // The probe never blocks the index update.
    }

    const hookPayload = { ...payload, event } as HookPayload
    const dispatchToRoot = (targetRoot: string): void => {
      switch (event) {
        case 'preToolUse':
          handlePreToolUse(targetRoot, hookPayload as PreToolUsePayload)
          break
        case 'postToolUse':
        case 'postToolUseFailure':
          handlePostToolUse(targetRoot, hookPayload as PostToolUsePayload)
          break
        case 'subagentStart':
          handleSubagentStart(targetRoot, hookPayload as SubagentStartPayload)
          break
        case 'subagentStop':
          handleSubagentStop(targetRoot, hookPayload as SubagentStopPayload)
          break
        default:
          break
      }
    }

    dispatchToRoot(root)
    recordHookHealth(root, event, 'dispatched', identifiers)

    try {
      const startTask =
        typeof payload.task === 'string'
          ? payload.task
          : typeof payload.task_text === 'string'
            ? payload.task_text
            : ''
      const startChildId =
        typeof payload.subagent_id === 'string'
          ? payload.subagent_id
          : typeof payload.conversation_id === 'string'
            ? payload.conversation_id
            : null
      // The parent Task return carries the platform handle, not the child
      // conversation id. Mirror both sides of the launch to the same index so
      // the worktree can link the handle to the child it is actually watching.
      const launchRoot = (() => {
        if (
          !['preToolUse', 'postToolUse', 'postToolUseFailure'].includes(
            event,
          ) ||
          typeof payload.tool_name !== 'string' ||
          !subagentLaunchTools(root).has(payload.tool_name)
        ) {
          return null
        }

        const input = parseToolInput(payload.tool_input)
        const explicit =
          typeof input?.prompt === 'string'
            ? resolveLaunchHarnessRoot(root, input.prompt)
            : null

        if (explicit) {
          return explicit
        }

        const index = readIndex(root)
        const parent =
          typeof payload.conversation_id === 'string'
            ? (resolveCanonicalId(index, payload.conversation_id) ??
              payload.conversation_id)
            : null
        return (
          index.pending_launches.find(
            (launch) =>
              launch.parent_agent_id === parent &&
              launch.tool_use_id === payload.tool_use_id,
          )?.harness_root ?? null
        )
      })()
      const externalRoot =
        launchRoot ??
        (event === 'subagentStart'
          ? (resolveLaunchHarnessRoot(root, startTask) ??
            (() => {
              if (typeof payload.tool_call_id !== 'string') {
                return null
              }

              const launches = readIndex(root).pending_launches.filter(
                (item) =>
                  item.tool_use_id === payload.tool_call_id &&
                  item.harness_root,
              )
              const [launch] = launches
              return launches.length === 1
                ? (launch?.harness_root ?? null)
                : null
            })() ??
            findAgentHarnessRoot(
              root,
              startChildId,
              typeof payload.tool_call_id === 'string'
                ? payload.tool_call_id
                : null,
            ))
          : event === 'subagentStop'
            ? resolveStoppedChildHarnessRoot(
                root,
                hookPayload as SubagentStopPayload,
              )
            : findAgentHarnessRoot(
                root,
                typeof payload.conversation_id === 'string'
                  ? payload.conversation_id
                  : null,
                typeof payload.parent_tool_call_id === 'string'
                  ? payload.parent_tool_call_id
                  : null,
              ))

      if (externalRoot && path.resolve(externalRoot) !== path.resolve(root)) {
        dispatchToRoot(externalRoot)
        recordHookHealth(externalRoot, event, 'mirrored', identifiers)
        recordHookHealth(root, event, 'mirror_dispatched', {
          ...identifiers,
          target_root: externalRoot,
        })
      }
    } catch {
      recordHookHealth(root, event, 'mirror_failed')
    }
  } catch {
    if (isPancreatorRoot(diagnosticRoot)) {
      recordHookHealth(diagnosticRoot, event, 'dispatch_failed')
    }
  }

  process.stdout.write(`${defaultResponse}\n`)
}

const event = process.argv[2] as EventName | undefined
const validEvents: EventName[] = [
  'preToolUse',
  'postToolUse',
  'postToolUseFailure',
  'subagentStart',
  'subagentStop',
]

if (!event || !validEvents.includes(event)) {
  process.stderr.write(
    `agent-index-hook: unknown event '${event ?? '(none)'}'\n`,
  )
  process.stdout.write(`${EMPTY_RESPONSE}\n`)
  process.exit(0)
}

const payloadText = readFileSync(0, 'utf8').trim()

run(event, payloadText)
