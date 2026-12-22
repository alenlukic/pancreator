import { invariant } from '../errors.js'
import type { PersonaExecutorKind } from '../types.js'

import { COPILOT_PROVIDERS } from './copilot-cli.js'

/**
 * Closed set of persona executors. The seam is generic — one interface, one
 * registry. The Cursor CLI entry is distinct from an in-host projected Cursor
 * agent so a VS Code worker can invoke Cursor models explicitly.
 */
export const PERSONA_EXECUTOR_KINDS: readonly PersonaExecutorKind[] = [
  'cursor',
  'cursor-cli',
  'codex',
  'vscode',
  'claude',
  'claude-code',
  'openai',
  'copilot',
]

export const DEFAULT_PERSONA_EXECUTOR: PersonaExecutorKind = 'cursor'

export function isNativeExecutor(
  executor: string,
): executor is 'cursor' | 'vscode' | 'codex' | 'claude' {
  return (
    executor === 'cursor' ||
    executor === 'vscode' ||
    executor === 'codex' ||
    executor === 'claude'
  )
}

export interface ParsedPersonaMapping {
  /** The mapping string exactly as configured, executor prefix included. */
  raw: string
  executor: PersonaExecutorKind
  /** Model string without the executor prefix, bracket options included. */
  model_spec: string
  /** Model identifier without bracket options, e.g. `claude-opus-5`. */
  model: string
  /** Parsed bracket options, e.g. `{ 'permission-mode': 'default' }`. */
  options: Record<string, string>
}

const EXECUTOR_PREFIX_PATTERN = /^([a-z][a-z0-9-]*):(.*)$/u
const MODEL_SPEC_PATTERN = /^(?<model>[^[\]]+)(?:\[(?<options>[^\]]*)\])?$/u

const CLAUDE_CODE_PERMISSION_MODES = new Set([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
])
const CLAUDE_CODE_OPTION_KEYS = new Set([
  'permission-mode',
  'session-resume',
  'timeout-ms',
])

/**
 * Reasoning-effort levels the Responses API accepts. The enum is the same for
 * every model id; an unsupported model/effort pair surfaces as the API's own
 * error rather than a harness-side catalog the repository would have to track.
 */
export const OPENAI_REASONING_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

/** Execution modes the Responses API accepts beside the effort level. */
export const OPENAI_REASONING_MODES = new Set(['standard', 'pro'])

/**
 * Whether the model may reuse reasoning items from earlier turns. The harness
 * disables server-side retention, and its local transcript replays only
 * messages and tool calls, so a value other than `current_turn` has nothing
 * earlier to reuse until encrypted reasoning items are replayed too.
 */
export const OPENAI_REASONING_CONTEXTS = new Set([
  'auto',
  'current_turn',
  'all_turns',
])

/** Reasoning-summary detail levels. Omitting the option requests no summary. */
export const OPENAI_REASONING_SUMMARIES = new Set([
  'auto',
  'concise',
  'detailed',
])

/** Answer-detail levels. Not a token bound; `max-output-tokens` is that. */
export const OPENAI_TEXT_VERBOSITIES = new Set(['low', 'medium', 'high'])

/** Sorted so the rejection message always lists the set the same way. */
export const OPENAI_OPTION_KEYS = [
  'context',
  'effort',
  'max-output-tokens',
  'max-tool-rounds',
  'mode',
  'session-resume',
  'summary',
  'timeout-ms',
  'verbosity',
] as const

/**
 * Enum-valued options share one rejection shape, so each new Responses
 * parameter is a table row rather than another branch in the validator.
 */
/** Sorted so the rejection message always lists the set the same way. */
export const COPILOT_OPTION_KEYS = [
  'effort',
  'provider',
  'session-resume',
  'timeout-ms',
] as const
const OPENAI_ENUM_OPTIONS: Record<string, Set<string>> = {
  context: OPENAI_REASONING_CONTEXTS,
  effort: OPENAI_REASONING_EFFORTS,
  mode: OPENAI_REASONING_MODES,
  summary: OPENAI_REASONING_SUMMARIES,
  verbosity: OPENAI_TEXT_VERBOSITIES,
}

function parseBracketOptions(
  optionsText: string | undefined,
  source: string,
): Record<string, string> {
  const options: Record<string, string> = {}

  if (!optionsText || optionsText.trim().length === 0) {
    return options
  }

  for (const entry of optionsText.split(',')) {
    const separator = entry.indexOf('=')

    invariant(
      separator > 0,
      `${source} option '${entry}' MUST use key=value syntax.`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    const key = entry.slice(0, separator).trim()
    const value = entry.slice(separator + 1).trim()

    invariant(
      key.length > 0 && value.length > 0,
      `${source} option '${entry}' MUST use key=value syntax.`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    // A repeated key has no defined winner: rejecting it keeps parse and
    // canonicalization from resolving the same spec to different models.
    invariant(!(key in options), `${source} option '${key}' MUST NOT repeat.`, {
      code: 'INVALID_PIPELINE_CONFIG',
    })

    options[key] = value
  }

  return options
}

/** Effort levels a Claude Code agent definition accepts in frontmatter. */
const CLAUDE_AGENT_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

function validateClaudeAgentOptions(
  options: Record<string, string>,
  source: string,
): void {
  for (const [key, value] of Object.entries(options)) {
    invariant(
      key === 'effort' && CLAUDE_AGENT_EFFORTS.has(value),
      `${source} uses unsupported claude option '${key}=${value}'. ` +
        `Supported: effort=${[...CLAUDE_AGENT_EFFORTS].join('|')}.`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )
  }
}

function validateClaudeCodeOptions(
  options: Record<string, string>,
  source: string,
): void {
  for (const [key, value] of Object.entries(options)) {
    invariant(
      CLAUDE_CODE_OPTION_KEYS.has(key),
      `${source} uses unknown claude-code option '${key}'. ` +
        `Supported options: ${[...CLAUDE_CODE_OPTION_KEYS].join(', ')}.`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    if (key === 'permission-mode') {
      invariant(
        CLAUDE_CODE_PERMISSION_MODES.has(value),
        `${source} permission-mode '${value}' is not supported. ` +
          `Supported modes: ${[...CLAUDE_CODE_PERMISSION_MODES].join(', ')}.`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'session-resume') {
      invariant(
        value === 'true' || value === 'false',
        `${source} session-resume MUST be true or false.`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'timeout-ms') {
      const parsed = Number(value)

      invariant(
        Number.isInteger(parsed) && parsed >= 1_000,
        `${source} timeout-ms MUST be an integer of at least 1000.`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }
  }
}

/**
 * Every rejection names the whole supported set, because an operator editing a
 * mapping by hand needs the alternatives rather than only the rejected key.
 */
function validateOpenAiOptions(
  options: Record<string, string>,
  source: string,
): void {
  const supported = `Supported options: ${OPENAI_OPTION_KEYS.join(', ')}.`

  for (const [key, value] of Object.entries(options)) {
    invariant(
      (OPENAI_OPTION_KEYS as readonly string[]).includes(key),
      `${source} uses unknown openai option '${key}'. ${supported}`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    const allowedValues = OPENAI_ENUM_OPTIONS[key]

    if (allowedValues !== undefined) {
      invariant(
        allowedValues.has(value),
        `${source} ${key} '${value}' is not supported. Supported values: ` +
          `${[...allowedValues].join(', ')}. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'max-output-tokens' || key === 'max-tool-rounds') {
      const parsed = Number(value)

      invariant(
        Number.isInteger(parsed) && parsed > 0,
        `${source} ${key} MUST be a positive integer. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'session-resume') {
      invariant(
        value === 'true' || value === 'false',
        `${source} session-resume MUST be true or false. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'timeout-ms') {
      const parsed = Number(value)

      invariant(
        Number.isInteger(parsed) && parsed >= 1_000,
        `${source} timeout-ms MUST be an integer of at least 1000. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }
  }
}

function validateCopilotOptions(
  options: Record<string, string>,
  source: string,
): void {
  const supported = `Supported options: ${COPILOT_OPTION_KEYS.join(', ')}.`

  for (const [key, value] of Object.entries(options)) {
    invariant(
      (COPILOT_OPTION_KEYS as readonly string[]).includes(key),
      `${source} uses unknown copilot option '${key}'. ${supported}`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    const allowedValues =
      key === 'provider'
        ? new Set<string>(COPILOT_PROVIDERS)
        : key === 'effort'
          ? OPENAI_REASONING_EFFORTS
          : key === 'session-resume'
            ? new Set(['true', 'false'])
            : undefined

    if (allowedValues !== undefined) {
      invariant(
        allowedValues.has(value),
        `${source} ${key} '${value}' is not supported. Supported values: ` +
          `${[...allowedValues].join(', ')}. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }

    if (key === 'timeout-ms') {
      const parsed = Number(value)

      invariant(
        Number.isInteger(parsed) && parsed >= 1_000,
        `${source} timeout-ms MUST be an integer of at least 1000. ${supported}`,
        { code: 'INVALID_PIPELINE_CONFIG' },
      )
    }
  }
}

// Cursor option names and values stay grammar-only here. Which parameters
// exist, and with which values, is per-model data owned by Cursor. Live
// confirmation runs on projection via `pan models --sync`. Hardcoded per-key
// checks in this file twice rejected or mangled specs Cursor itself generates
// (the v3.5.0 `reasoning` rejection, and a `context` pattern that predated
// the 1m window).

/**
 * Parse one persona mapping string into its executor, model, and options.
 *
 * The executor prefix is optional and defaults to `cursor`, so every existing
 * configuration parses unchanged. The harness validates Cursor options before
 * projection and validates each external executor's options here, because it
 * consumes them itself rather than passing them through.
 */
export function parsePersonaMapping(
  raw: string,
  source = 'persona mapping',
): ParsedPersonaMapping {
  invariant(raw.length > 0, `${source} MUST be a non-empty model string.`, {
    code: 'INVALID_PIPELINE_CONFIG',
  })

  const prefixMatch = EXECUTOR_PREFIX_PATTERN.exec(raw)
  let executor: PersonaExecutorKind = DEFAULT_PERSONA_EXECUTOR
  let modelSpec = raw

  if (prefixMatch) {
    const prefix = prefixMatch[1]

    invariant(
      PERSONA_EXECUTOR_KINDS.includes(prefix as PersonaExecutorKind),
      `${source} names unknown executor '${prefix}'. ` +
        `Supported executors: ${PERSONA_EXECUTOR_KINDS.join(', ')}.`,
      { code: 'INVALID_PIPELINE_CONFIG' },
    )

    executor = prefix as PersonaExecutorKind
    modelSpec = prefixMatch[2]
  }

  const specMatch = MODEL_SPEC_PATTERN.exec(modelSpec)

  invariant(
    specMatch?.groups?.model !== undefined &&
      specMatch.groups.model.trim().length > 0,
    `${source} MUST name a model, optionally followed by [key=value,...] options.`,
    { code: 'INVALID_PIPELINE_CONFIG' },
  )

  const model = specMatch.groups.model.trim()
  const options = parseBracketOptions(specMatch.groups.options, source)

  if (executor === 'claude') {
    validateClaudeAgentOptions(options, source)
  }

  if (executor === 'claude-code') {
    validateClaudeCodeOptions(options, source)
  }

  if (executor === 'openai') {
    validateOpenAiOptions(options, source)
  }

  if (executor === 'copilot') {
    validateCopilotOptions(options, source)
  }

  return {
    raw,
    executor,
    model_spec: modelSpec,
    model,
    options,
  }
}

/**
 * Comparable form of a mapping string: explicit executor prefix and sorted
 * options, so option order never registers as drift. No key is renamed or
 * dropped — `reasoning` and `effort` are distinct real parameters on distinct
 * models — and empty brackets are preserved, because Cursor documents
 * `model[]` (standard variant) and `model` (default variant) as different
 * selections.
 */
export function canonicalPersonaMapping(raw: string): string {
  const trimmed = raw.trim()
  const prefixMatch = EXECUTOR_PREFIX_PATTERN.exec(trimmed)
  let executor: PersonaExecutorKind = DEFAULT_PERSONA_EXECUTOR
  let modelSpec = trimmed

  if (
    prefixMatch &&
    PERSONA_EXECUTOR_KINDS.includes(prefixMatch[1] as PersonaExecutorKind)
  ) {
    executor = prefixMatch[1] as PersonaExecutorKind
    modelSpec = prefixMatch[2]
  }

  const specMatch = MODEL_SPEC_PATTERN.exec(modelSpec)

  if (
    specMatch?.groups?.model === undefined ||
    specMatch.groups.model.trim().length === 0
  ) {
    return `${executor}:${modelSpec.trim()}`
  }

  const model = specMatch.groups.model.trim()
  const options = new Map<string, string>()
  const optionsText = specMatch.groups.options

  if (optionsText !== undefined && optionsText.trim().length > 0) {
    for (const entry of optionsText.split(',')) {
      const separator = entry.indexOf('=')

      if (separator <= 0) {
        continue
      }

      const key = entry.slice(0, separator).trim()
      const value = entry.slice(separator + 1).trim()

      if (key.length > 0 && value.length > 0 && !options.has(key)) {
        options.set(key, value)
      }
    }
  }

  const rendered = [...options.keys()]
    .sort()
    .map((key) => `${key}=${options.get(key)}`)
    .join(',')
  const hadBrackets = optionsText !== undefined

  return hadBrackets
    ? `${executor}:${model}[${rendered}]`
    : `${executor}:${model}`
}

/** Executor a raw mapping string resolves to, without full validation. */
export function personaExecutorOf(raw: string): PersonaExecutorKind {
  const prefixMatch = EXECUTOR_PREFIX_PATTERN.exec(raw)

  if (
    prefixMatch &&
    PERSONA_EXECUTOR_KINDS.includes(prefixMatch[1] as PersonaExecutorKind)
  ) {
    return prefixMatch[1] as PersonaExecutorKind
  }

  return DEFAULT_PERSONA_EXECUTOR
}
