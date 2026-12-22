/**
 * The worker card of a lean workflow: the request, the task, the rules in
 * force, and the output shape, with nothing the worker has to look up.
 */

import path from 'node:path'

import { cursorAgentName } from '../projection.js'
import type { Invocation } from '../types.js'
import { fencedJson } from './contract.js'

/** Card sections the full renderer already builds and a lean card reuses. */
export interface LeanCardSections {
  policies: string[]
  retry: string[]
}

/** Resolve a harness-relative path so the card needs no path rules. */
export function harnessAbsolute(
  invocation: Invocation,
  relative: string,
): string {
  return invocation.harness_root
    ? path.resolve(invocation.harness_root, relative)
    : relative
}

/** The complete launch prompt of a lean stage: one file to read, one to write. */
export function renderLeanLaunchPrompt(
  invocation: Invocation,
  cardPath: string,
): string {
  return (
    `Read ${harnessAbsolute(invocation, cardPath)} from start to end, then ` +
    `carry it out. Work in ` +
    `${harnessAbsolute(invocation, invocation.workspace_root)}. ` +
    `Write ${harnessAbsolute(invocation, invocation.output.path)} ` +
    `last.\n`
  )
}

function checkLines(checks: Record<string, string[]>): string[] {
  const configured = Object.entries(checks).filter(
    ([, commands]) => commands.length > 0,
  )

  return configured.length > 0
    ? configured.map(
        ([profile, commands]) =>
          `- ${profile}: ${commands.map((command) => `\`${command}\``).join(', ')}`,
      )
    : [
        '- None are configured. Use the test command the repository documents, such as its package manifest script.',
      ]
}

/** Render the lean card from an invocation that carries `inputs.lean_card`. */
export function renderLeanCard(
  invocation: Invocation,
  context: NonNullable<Invocation['inputs']['lean_card']>,
  sections: LeanCardSections,
): string {
  const references = invocation.inputs.references.filter(
    (item) =>
      (item.retrieval ?? 'required') === 'required' &&
      !item.path.endsWith('/operator/request.md') &&
      !context.handoffs.some((handoff) => handoff.path === item.path),
  )
  const instructions = invocation.inputs.target_instructions?.read_paths ?? []
  const lines = [
    `# ${invocation.stage.title}`,
    '',
    `Attempt ${invocation.attempt} of run \`${invocation.run_id}\` for ` +
      `\`${cursorAgentName(invocation.delegation?.cursor_agent_path) ?? invocation.stage.persona}\`.`,
    '',
    'This file is your whole assignment. You need no other harness document.',
    '',
    `- Workspace: \`${harnessAbsolute(invocation, invocation.workspace_root)}\``,
    `- Output file: \`${harnessAbsolute(invocation, invocation.output.path)}\``,
    '- Search from the workspace with relative paths. Leave its `.pancreator/`, `.claude/`, `.cursor/`, and `node_modules/` out. They are tooling, not the project.',
    '- When the host refuses a command, do not look for another way to run it. Work from the code and say what you could not run.',
    '',
    '## Request',
    '',
    context.request.trim(),
    '',
    ...context.handoffs.flatMap(({ title, content }) => [
      `## ${title}`,
      '',
      fencedJson(content),
      '',
    ]),
    // The worker runs in the workspace, so harness paths need their root.
    ...sections.retry.map((line) =>
      line.replaceAll(
        /`(runtime\/[^`]+)`/gu,
        (_, relative: string) => `\`${harnessAbsolute(invocation, relative)}\``,
      ),
    ),
    '## 📋 Task',
    '',
    invocation.prompt,
    '',
    '## Repository checks',
    '',
    ...checkLines(context.checks),
    '',
    ...(references.length > 0 || instructions.length > 0
      ? [
          '## 📥 Inputs',
          '',
          ...references.map(
            (item) =>
              `- \`${harnessAbsolute(invocation, item.path)}\` — ${item.description}`,
          ),
          ...instructions.map(
            (item) => `- \`${item}\` — instructions for the files it covers`,
          ),
          '',
        ]
      : []),
    '## 📜 Policies in force',
    '',
    ...sections.policies,
    '',
    '## 📤 Output contract',
    '',
    'As your last step, write the output file once with exactly this shape. ' +
      'Do not check or re-read it. The harness validates it.',
    '',
    fencedJson(context.output_example),
    '',
    'When you cannot continue without the operator, write this instead:',
    '',
    fencedJson({
      summary: '<what you found>',
      data: { blocked: { missing_precondition: '<what you need>' } },
      result: 'blocked',
    }),
  ]

  return `${lines.join('\n').trimEnd()}\n`
}
