import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  checkpointConformArtifacts,
  scanConformArtifacts,
  type ConformCheckpointResult,
  type ConformScanFile,
  type ConformScanOptions,
} from './conform.js'
import {
  checkpointStyleArtifacts,
  scanStyleArtifacts,
  type StyleCheckpointResult,
  type StyleScanFile,
  type StyleScanOptions,
  type StyleScanResult,
} from './code-style.js'
import { PanError } from './errors.js'
import {
  runCursorAgentSession,
  type CursorAgentResult,
} from './executors/cursor-agent.js'
import { writeJsonAtomic } from './io.js'
import { loadPipelineConfig, resolvePersonaModel } from './pipeline-config.js'

const REPAIR_PERSONA = 'librarian'

export interface UtilityAgentLaunch {
  /** Installation root that owns the executor configuration. */
  installationRoot: string
  /** Working directory granted to the agent. */
  cwd: string
  prompt: string
  liveOutput?: boolean
  addDirs?: string[]
  /** Directories the agent may write. Defaults to `cwd`. */
  writeRoots?: string[]
}

export interface ArtifactRepairResult {
  launched_agent: boolean
  checkpoint: StyleCheckpointResult | ConformCheckpointResult
}

type StyleRepairResult =
  | { launched_agent: false; scan: StyleScanResult }
  | { launched_agent: true; checkpoint: StyleCheckpointResult }

/**
 * Run a single utility task. Its caller owns scanning and verification.
 */
export function runUtilityCursorAgent(
  request: UtilityAgentLaunch,
): CursorAgentResult {
  const model = resolvePersonaModel(
    loadPipelineConfig(request.installationRoot).config,
    REPAIR_PERSONA,
  )

  return runCursorAgentSession({
    prompt: request.prompt,
    cwd: request.cwd,
    workspaceRoot: request.cwd,
    installationRoot: request.installationRoot,
    requireTrust: true,
    liveOutput: request.liveOutput === true,
    outputFormat: request.liveOutput ? 'stream-json' : 'text',
    ...(request.addDirs ? { addDirs: request.addDirs } : {}),
    model,
    writeRoots: request.writeRoots ?? [request.cwd],
  })
}

export function requireUtilityAgentOk(
  agent: CursorAgentResult,
  label: string,
): void {
  if (agent.ok) {
    return
  }

  throw new PanError(
    `${label} agent failed: ${agent.error ?? `exit ${String(agent.exit_code)}`}`,
    { code: 'CURSOR_AGENT_FAILED' },
  )
}

type RepairFile = Pick<
  StyleScanFile | ConformScanFile,
  'absolute_path' | 'editable' | 'issues'
>

function repairReportedIssues(
  root: string,
  workspace: string,
  files: RepairFile[],
  kind: 'style' | 'conform',
  liveOutput: boolean,
): boolean {
  const issues = files
    .filter((file) => file.editable && file.issues.length > 0)
    .map(({ absolute_path, issues }) => ({ absolute_path, issues }))

  if (issues.length === 0) {
    return false
  }

  const directory = mkdtempSync(path.join(tmpdir(), 'pan-repair-'))

  try {
    const report = path.join(directory, 'issues.json')
    writeJsonAtomic(report, issues)
    const prompt = [
      `Repair the reported ${kind} issues in ${workspace}. Read the applicable AGENTS.md first.`,
      `The issue list is at ${report}. Read it in groups and use the reported code, line or pointer to locate each edit.`,
      'Edit only the listed files and read only the context needed for those fixes.',
      kind === 'style'
        ? 'Preserve behavior. Use a documented style exception only when the handbook permits it.'
        : 'Preserve meaning. In policy JSON, edit only the prose of the reported instructions entries. If you change a canonical Cursor command or rule, refresh its projection with pan models --sync in that installation.',
      'Perform the edits in this session. The parent command owns scan and checkpoint. Do not rescan, delegate, run a slash command, or commit.',
      'Report remaining issues briefly.',
    ].join('\n')
    const outsideWorkspace = issues.some(({ absolute_path }) => {
      const relative = path.relative(workspace, absolute_path)
      return (
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      )
    })
    const agent = runUtilityCursorAgent({
      installationRoot: root,
      cwd: workspace,
      prompt,
      liveOutput,
      addDirs: outsideWorkspace ? [directory, root] : [directory],
      writeRoots: outsideWorkspace
        ? issues.map((file) => file.absolute_path)
        : [workspace],
    })
    requireUtilityAgentOk(
      agent,
      `${kind === 'style' ? 'Style' : 'Prose'} repair`,
    )
    return true
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Checkpoint after the agent repairs findings and the workspace verifies clean.
 */
export function repairStyleArtifacts(
  root: string,
  options: StyleScanOptions,
  liveOutput = false,
): StyleRepairResult {
  const scan = scanStyleArtifacts(root, options)
  const launchedAgent = repairReportedIssues(
    root,
    scan.workspace_root,
    scan.files,
    'style',
    liveOutput,
  )

  if (!launchedAgent) {
    return { launched_agent: false, scan }
  }

  return {
    launched_agent: true,
    checkpoint: checkpointStyleArtifacts(root, options),
  }
}

/**
 * Scan, launch the conform repair agent when editable issues remain, then
 * checkpoint. Skips the agent when the tree is already clean.
 */
export function repairConformArtifacts(
  root: string,
  options: ConformScanOptions,
  liveOutput = false,
): ArtifactRepairResult {
  const scan = scanConformArtifacts(root, options)
  return {
    launched_agent: repairReportedIssues(
      root,
      scan.workspace_root,
      scan.files,
      'conform',
      liveOutput,
    ),
    checkpoint: checkpointConformArtifacts(root, options),
  }
}
