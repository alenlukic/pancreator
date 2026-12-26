/**
 * Renderers for VS Code, Copilot CLI, Codex, and Claude Code projection targets. Each one
 * converts a canonical source that Cursor also projects, so every host keeps
 * one source.
 *
 * Kept in sync with the equivalent renderers in `bin/install-support`, which
 * cannot import this module during an embedded install.
 */

import { invariant } from '../errors.js'

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/u

/** VS Code and Copilot CLI ignore a skill or agent description past this. */
const DESCRIPTION_LIMIT = 1024

interface FrontmatterDocument {
  description: string | null
  body: string
}

function splitFrontmatter(content: string): FrontmatterDocument {
  const match = FRONTMATTER.exec(content)

  if (!match) {
    return { description: null, body: content }
  }

  const description = /^description:\s*(.+)$/mu.exec(match[1] ?? '')?.[1]

  return {
    description: description === undefined ? null : unquote(description),
    body: content.slice(match[0].length),
  }
}

function unquote(value: string): string {
  const trimmed = value.trim()

  if (trimmed.startsWith('"')) {
    return JSON.parse(trimmed) as string
  } else if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  } else {
    return trimmed
  }
}

/** A YAML double-quoted scalar; JSON string syntax is valid YAML. */
function yamlString(value: string): string {
  return JSON.stringify(value)
}

function limitDescription(value: string): string {
  return value.length <= DESCRIPTION_LIMIT
    ? value
    : `${value.slice(0, DESCRIPTION_LIMIT - 1)}…`
}

/** The first sentence of the first paragraph, on one line. */
function firstSentence(body: string): string {
  const paragraph = (body.trim().split(/\n\s*\n/u)[0] ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
  const sentence = /^(.+?[.!?])(?:\s|$)/u.exec(paragraph)?.[1]

  return sentence ?? paragraph
}

/**
 * Render a Cursor `.mdc` rule as a VS Code instruction file that applies to
 * every request.
 */
export function renderVscodeInstructions(content: string): string {
  const { description, body } = splitFrontmatter(content)

  return [
    '---',
    ...(description === null
      ? []
      : [`description: ${yamlString(limitDescription(description))}`]),
    "applyTo: '**'",
    '---',
    body,
  ].join('\n')
}

/**
 * Render an operator command as a skill. Claude can also invoke an explicit pan-goal request. The skill `name` MUST
 * equal its folder name, or VS Code and Copilot CLI skip it without an error.
 * A host that substitutes `$ARGUMENTS` itself needs no note explaining it.
 */
export function renderCommandSkill(
  name: string,
  content: string,
  substitutesArguments = false,
): string {
  invariant(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name),
    `skill name '${name}' MUST be lowercase alphanumeric with single hyphens`,
    { code: 'INVALID_PROJECTION_MANIFEST' },
  )

  const claudeGoal = substitutesArguments && name === 'pan-goal'
  const arguments_ =
    !substitutesArguments && content.includes('$ARGUMENTS')
      ? [
          `\`$ARGUMENTS\` in these instructions stands for the text the operator typed after \`/${name}\`.`,
          '',
        ]
      : []

  return [
    '---',
    `name: ${name}`,
    `description: ${yamlString(claudeGoal ? 'Follow the Pancreator goal instructions when the operator explicitly requests /pan-goal.' : limitDescription(firstSentence(content)))}`,
    ...(claudeGoal ? [] : ['disable-model-invocation: true']),
    '---',
    '',
    ...arguments_,
    content,
  ].join('\n')
}

/**
 * Render a persona as a Codex project agent in TOML. Read-only workers turn
 * off shell, apps, and plugins; the supervisor launches by `name`.
 */
export function renderCodexAgent(
  persona: string,
  content: string,
  readOnly = false,
  model?: string,
): string {
  const { description, body } = splitFrontmatter(content)

  invariant(
    description !== null,
    `persona ${persona} agent source MUST carry a description`,
    { code: 'INVALID_CURSOR_AGENT' },
  )

  return [
    `name = ${JSON.stringify('pan-' + persona)}`,
    `description = ${JSON.stringify(description)}`,
    ...(model ? [`model = ${JSON.stringify(model)}`] : []),
    ...(readOnly
      ? [
          'features.shell_tool = false',
          'features.apps = false',
          'features.plugins = false',
        ]
      : []),
    `developer_instructions = ${JSON.stringify(body)}`,
    '',
  ].join('\n')
}

/**
 * Render a persona as a Claude Code project agent. Read-only workers receive
 * file tools only; every other worker inherits the session's tools.
 */
export function renderClaudeAgent(
  persona: string,
  content: string,
  readOnly = false,
  model?: string,
  effort?: string,
): string {
  const { description, body } = splitFrontmatter(content)

  invariant(
    description !== null,
    `persona ${persona} agent source MUST carry a description`,
    { code: 'INVALID_CURSOR_AGENT' },
  )

  return [
    '---',
    `name: pan-${persona}`,
    `description: ${yamlString(limitDescription(description))}`,
    ...(model ? [`model: ${yamlString(model)}`] : []),
    ...(effort ? [`effort: ${effort}`] : []),
    ...(readOnly ? ['tools: Read, Grep, Glob, Write, Edit'] : []),
    '---',
    body,
  ].join('\n')
}

/**
 * Render a persona as a VS Code and Copilot CLI custom agent. Native workers
 * can pin a model here. Harness-dispatched Copilot workers take their model
 * from the command line. `user-invocable: false` hides workers from the picker.
 */
export function renderVscodeAgent(
  persona: string,
  content: string,
  readOnly = false,
  model?: string,
): string {
  const { description, body } = splitFrontmatter(content)

  invariant(
    description !== null,
    `persona ${persona} agent source MUST carry a description`,
    { code: 'INVALID_CURSOR_AGENT' },
  )

  return [
    '---',
    `name: pan-${persona}`,
    `description: ${yamlString(limitDescription(description))}`,
    'user-invocable: false',
    ...(model ? [`model: ${yamlString(model)}`] : []),
    ...(readOnly ? ['tools: [read, search, edit]'] : []),
    '---',
    body,
  ].join('\n')
}

/**
 * Replace each backticked Cursor tool name with the same host tool term's name
 * on another host. A term the other host lacks keeps its Cursor name.
 */
export function translateHostToolNames(
  content: string,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  return replacements.reduce(
    (text, [cursorName, hostName]) =>
      text.replaceAll(`\`${cursorName}\``, `\`${hostName}\``),
    content,
  )
}
