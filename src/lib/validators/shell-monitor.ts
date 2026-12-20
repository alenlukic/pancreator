import { spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import path from 'node:path'

import { fileExists, isRecord, readJson } from '../io.js'
import { HOST_TOOLS_PATH, loadHostToolRegistry } from '../host-tools.js'
import { errorMessage } from '../errors.js'
import type { HandlerInput, HandlerResult } from '../requirements/types.js'
import { readBlockingReceipts } from '../watch/blocking.js'
import { launchRecordPath, readLaunchRecord } from '../watch/launch.js'
import { watchRecordPath } from '../watch/paths.js'
import { readWatchRecord } from '../watch/record.js'

const HOOKS_SOURCE = 'library/cursor/hooks.json'
const HOOK_COMMAND_SUFFIX = 'bin/pan-hook-shell-monitor'
const PAN_RUN_RELATIVE = 'bin/pan-run'
const POLICY_SOURCE = 'governance/policies/DELEGATE-001.json'
const POLICY_ALLOWLIST_LEAD = 'The allowlist contains:'

type Issue = HandlerResult['issues'][number]

function isExecutable(absolute: string): boolean {
  try {
    accessSync(absolute, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Read the `ALLOWLIST = [...]` literal the hook's evaluator derives every
 * allowed command from. Returns null when the literal is absent or malformed.
 */
function readHookAllowlist(hookPath: string): string[] | null {
  let text: string

  try {
    text = readFileSync(hookPath, 'utf8')
  } catch {
    return null
  }

  const match = /^ALLOWLIST = (\[.*\])$/mu.exec(text)

  if (match === null) {
    return null
  }

  try {
    const parsed: unknown = JSON.parse(match[1])

    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((entry) => typeof entry === 'string')
      ? parsed
      : null
  } catch {
    return null
  }
}

/**
 * Read the backticked entries of the DELEGATE-001 instruction sentence that
 * opens with `The allowlist contains:`. Returns null when no instruction
 * states the allowlist.
 */
function readPolicyAllowlist(policyPath: string): string[] | null {
  let policy: unknown

  try {
    policy = readJson(policyPath)
  } catch {
    return null
  }

  if (!isRecord(policy) || !Array.isArray(policy.instructions)) {
    return null
  }

  for (const instruction of policy.instructions) {
    const text =
      typeof instruction === 'string'
        ? instruction
        : isRecord(instruction) && typeof instruction.text === 'string'
          ? instruction.text
          : ''
    const lead = text.indexOf(POLICY_ALLOWLIST_LEAD)

    if (lead === -1) {
      continue
    }

    const sentence = text
      .slice(lead + POLICY_ALLOWLIST_LEAD.length)
      .split(/\.(?:\s|$)/u)[0]
    const entries = [...sentence.matchAll(/`([^`]+)`/gu)].map(
      (entry) => entry[1],
    )

    return entries.length > 0 ? entries : null
  }

  return null
}

function sameEntries(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const leftSet = new Set(left)
  const rightSet = new Set(right)

  return (
    leftSet.size === rightSet.size &&
    [...leftSet].every((entry) => rightSet.has(entry))
  )
}

/** The launch guard must deny before invoking the optional monitor. */
function hasIndependentLaunchGuard(command: string): boolean {
  // Validate the restricted command shape without executing arbitrary hook
  // configuration. A comment or an echo mentioning the policy is not a guard.
  const match =
    /^case "\$\{PANCREATOR_CURSOR_SHELL_POLICY-allow\}" in allow\) \{\{PANCREATOR_HARNESS_PATH\}\}bin\/pan-hook-shell-monitor ;; \*\) printf '%s\\n' '([^'\n]+)' ;; esac$/u.exec(
      command,
    )

  if (!match) {
    return false
  }

  try {
    const denial: unknown = JSON.parse(match[1])
    return isRecord(denial) && denial.permission === 'deny'
  } catch {
    return false
  }
}

/**
 * Collect every shell-monitor validation issue under `root`:
 *  - `library/cursor/hooks.json` declares a fail-open `beforeShellExecution`
 *    entry whose command checks `PANCREATOR_CURSOR_SHELL_POLICY` before running `pan-hook-shell-monitor`.
 *  - `bin/pan-hook-shell-monitor` exists and is executable.
 *  - `bin/pan-run` exists and is executable.
 *  - The hook's embedded allowlist equals the DELEGATE-001 allowlist.
 *  - The hook accepts embedded `.pancreator/bin/pan-run` wrappers and still
 *    denies chained, traversal, oversized, and unwrapped non-allowlisted
 *    commands.
 */
export function collectShellMonitorIssues(
  root: string,
  invocation?: { run_id: string; invocation_id: string },
): Issue[] {
  const issues: Issue[] = []

  if (invocation) {
    const { run_id: runId, invocation_id: invocationId } = invocation
    const launch = launchRecordPath(root, runId, invocationId)

    if (
      fileExists(path.join(root, launch)) &&
      !readLaunchRecord(root, runId, invocationId)
    ) {
      issues.push({
        code: 'shell_monitor.launch_identity_invalid',
        message: 'The launch receipt has invalid identity or clock metadata.',
        pointer: launch,
      })
    }

    const ledger = watchRecordPath(root, runId, invocationId)

    try {
      const entries = readWatchRecord(root, runId, invocationId)

      for (const receipt of readBlockingReceipts(path.join(root, ledger))) {
        if (
          receipt.ledger !== ledger ||
          !entries.some(
            (entry) =>
              entry.watch_session_id === receipt.watch_session_id &&
              entry.watcher_pid === receipt.watcher_pid &&
              entry.watcher_process_identity ===
                receipt.watcher_process_identity,
          )
        ) {
          issues.push({
            code: 'shell_monitor.blocking_identity_invalid',
            message:
              'The blocking receipt does not match its ledger session and watcher.',
            pointer: `${ledger}.blocking.jsonl`,
          })
        }
      }
    } catch (error) {
      issues.push({
        code: 'shell_monitor.blocking_receipt_invalid',
        message: errorMessage(error),
        pointer: `${ledger}.blocking.jsonl`,
      })
    }
  }

  if (fileExists(path.join(root, HOST_TOOLS_PATH))) {
    try {
      loadHostToolRegistry(root)
    } catch (error) {
      issues.push({
        code: 'shell_monitor.host_bounds_invalid',
        message: errorMessage(error),
        pointer: HOST_TOOLS_PATH,
      })
    }
  }
  const hooksAbsolute = path.join(root, HOOKS_SOURCE)
  const hookScriptAbsolute = path.join(root, HOOK_COMMAND_SUFFIX)
  const panRunAbsolute = path.join(root, PAN_RUN_RELATIVE)

  // Check bin/pan-hook-shell-monitor exists and is executable
  if (!fileExists(hookScriptAbsolute)) {
    issues.push({
      code: 'shell_monitor.hook_script_missing',
      message: `${HOOK_COMMAND_SUFFIX} is missing.`,
      pointer: HOOK_COMMAND_SUFFIX,
    })
  } else if (!isExecutable(hookScriptAbsolute)) {
    issues.push({
      code: 'shell_monitor.hook_script_not_executable',
      message: `${HOOK_COMMAND_SUFFIX} is not executable.`,
      pointer: HOOK_COMMAND_SUFFIX,
    })
  }

  // Check bin/pan-run exists and is executable
  if (!fileExists(panRunAbsolute)) {
    issues.push({
      code: 'shell_monitor.pan_run_missing',
      message: `${PAN_RUN_RELATIVE} is missing.`,
      pointer: PAN_RUN_RELATIVE,
    })
  } else if (!isExecutable(panRunAbsolute)) {
    issues.push({
      code: 'shell_monitor.pan_run_not_executable',
      message: `${PAN_RUN_RELATIVE} is not executable.`,
      pointer: PAN_RUN_RELATIVE,
    })
  }

  // Check hooks.json declares the fail-open beforeShellExecution entry
  if (!fileExists(hooksAbsolute)) {
    issues.push({
      code: 'shell_monitor.hooks_source_missing',
      message: `${HOOKS_SOURCE} is missing.`,
      pointer: HOOKS_SOURCE,
    })
    return issues
  }

  let hooks: unknown

  try {
    hooks = readJson(hooksAbsolute)
  } catch {
    issues.push({
      code: 'shell_monitor.hooks_source_unreadable',
      message: `${HOOKS_SOURCE}: could not be read or parsed.`,
      pointer: HOOKS_SOURCE,
    })
    return issues
  }

  if (!isRecord(hooks) || !isRecord(hooks.hooks)) {
    issues.push({
      code: 'shell_monitor.hooks_object_missing',
      message: `${HOOKS_SOURCE}: missing or non-object 'hooks' field.`,
      pointer: HOOKS_SOURCE,
    })
    return issues
  }

  const beforeShellExecution = hooks.hooks.beforeShellExecution

  const monitorEntry =
    Array.isArray(beforeShellExecution) &&
    beforeShellExecution.find(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) &&
        typeof entry.command === 'string' &&
        entry.command.includes(HOOK_COMMAND_SUFFIX),
    )

  if (!monitorEntry) {
    issues.push({
      code: 'shell_monitor.before_shell_execution_hook_missing',
      message:
        `${HOOKS_SOURCE}: no beforeShellExecution entry whose command ` +
        `contains '${HOOK_COMMAND_SUFFIX}'.`,
      pointer: HOOKS_SOURCE,
    })
    return issues
  }

  if (
    !hasIndependentLaunchGuard(String(monitorEntry.command)) ||
    monitorEntry.matcher !== '.*'
  ) {
    issues.push({
      code: 'shell_monitor.launch_policy_missing',
      message: `${HOOKS_SOURCE}: enforce read-only worker restrictions before starting the monitor.`,
      pointer: HOOKS_SOURCE,
    })
  }

  if (monitorEntry.failClosed !== false) {
    issues.push({
      code: 'shell_monitor.hook_not_fail_open',
      message: `${HOOKS_SOURCE}: the shell-monitor hook entry must have failClosed: false.`,
      pointer: HOOKS_SOURCE,
    })
  }

  if (!fileExists(hookScriptAbsolute)) {
    return issues
  }

  const hookAllowlist = readHookAllowlist(hookScriptAbsolute)
  const policyAllowlist = readPolicyAllowlist(path.join(root, POLICY_SOURCE))

  if (hookAllowlist === null) {
    issues.push({
      code: 'shell_monitor.allowlist_unreadable',
      message: `${HOOK_COMMAND_SUFFIX}: could not read the ALLOWLIST literal from the hook script.`,
      pointer: HOOK_COMMAND_SUFFIX,
    })
  }

  if (policyAllowlist === null) {
    issues.push({
      code: 'shell_monitor.policy_allowlist_unreadable',
      message: `${POLICY_SOURCE}: no instruction states '${POLICY_ALLOWLIST_LEAD}' with backticked entries.`,
      pointer: POLICY_SOURCE,
    })
  }

  if (
    hookAllowlist !== null &&
    policyAllowlist !== null &&
    !sameEntries(hookAllowlist, policyAllowlist)
  ) {
    issues.push({
      code: 'shell_monitor.allowlist_drift',
      message:
        `${HOOK_COMMAND_SUFFIX}: the hook's embedded allowlist does not match ` +
        `the ${POLICY_SOURCE} allowlist. Hook has: [${[...hookAllowlist].sort().join(', ')}]. ` +
        `Policy states: [${[...policyAllowlist].sort().join(', ')}].`,
      pointer: HOOK_COMMAND_SUFFIX,
    })
  }

  issues.push(...collectEmbeddedWrapperIssues(hookScriptAbsolute))

  return issues
}

function probeShellMonitorPermission(
  hookPath: string,
  command: string,
  policy?: string,
): string | null {
  const probeEnv = { ...process.env }

  if (policy === undefined) {
    delete probeEnv.PANCREATOR_CURSOR_SHELL_POLICY
  } else {
    probeEnv.PANCREATOR_CURSOR_SHELL_POLICY = policy
  }

  const result = spawnSync(hookPath, [], {
    input: JSON.stringify({ command }),
    env: probeEnv,
    encoding: 'utf8',
    timeout: 8000,
    maxBuffer: 1024 * 1024,
  })

  if (result.status !== 0 || result.error) {
    return null
  }

  const line = (result.stdout ?? '').trim()

  try {
    const parsed: unknown = JSON.parse(line)
    return isRecord(parsed) && typeof parsed.permission === 'string'
      ? parsed.permission
      : null
  } catch {
    return null
  }
}

function collectEmbeddedWrapperIssues(hookPath: string): Issue[] {
  const oversized = `./.pancreator/bin/pan-run --summary -- ${'x'.repeat(380)}`
  const cases: Array<{
    command: string
    expect: 'allow' | 'deny'
    code: string
    policy?: string
  }> = [
    {
      command: 'git status',
      policy: 'deny',
      expect: 'deny',
      code: 'shell_monitor.readonly_policy',
    },
    {
      command: 'git status',
      policy: 'invalid',
      expect: 'deny',
      code: 'shell_monitor.invalid_policy',
    },
    {
      command: './.pancreator/bin/pan-run --summary -- true',
      expect: 'allow',
      code: 'shell_monitor.embedded_wrapper_summary',
    },
    {
      command: 'rel/.pancreator/bin/pan-run --request runtime/commands/x.json',
      expect: 'allow',
      code: 'shell_monitor.embedded_wrapper_request',
    },
    {
      command: 'cd /tmp && ./.pancreator/bin/pan-run --summary -- true',
      expect: 'allow',
      code: 'shell_monitor.embedded_wrapper_host_cd',
    },
    {
      command: 'PAN_SMOKE=1 ./.pancreator/bin/pan-run --summary -- true',
      expect: 'allow',
      code: 'shell_monitor.embedded_wrapper_env',
    },
    {
      command: './.pancreator/bin/pan-run --summary -- true && echo x',
      expect: 'deny',
      code: 'shell_monitor.embedded_wrapper_chain',
    },
    {
      command: 'foo/../.pancreator/bin/pan-run --summary -- true',
      expect: 'deny',
      code: 'shell_monitor.embedded_wrapper_traversal',
    },
    {
      command: oversized,
      expect: 'deny',
      code: 'shell_monitor.embedded_wrapper_oversized',
    },
    {
      command: 'npm test',
      expect: 'deny',
      code: 'shell_monitor.unwrapped_non_allowlisted',
    },
  ]
  const issues: Issue[] = []

  for (const probe of cases) {
    const permission = probeShellMonitorPermission(
      hookPath,
      probe.command,
      probe.policy,
    )

    if (permission !== probe.expect) {
      issues.push({
        code: probe.code,
        message:
          `${HOOK_COMMAND_SUFFIX}: expected permission '${probe.expect}' for ` +
          `\`${probe.command.slice(0, 80)}\`, received '${permission ?? 'invalid'}'.`,
        pointer: HOOK_COMMAND_SUFFIX,
      })
    }
  }

  return issues
}

/** Registry handler for `SHELL-MONITOR-VALIDATE-001`; `targetPath` is unused. */
export function shellMonitorValidateHandler(
  input: HandlerInput,
): HandlerResult {
  const invocation = input.invocation
  const issues = collectShellMonitorIssues(
    input.root,
    invocation &&
      typeof invocation.run_id === 'string' &&
      typeof invocation.invocation_id === 'string'
      ? { run_id: invocation.run_id, invocation_id: invocation.invocation_id }
      : undefined,
  )

  return { status: issues.length === 0 ? 'passed' : 'failed', issues }
}
