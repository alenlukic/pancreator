/** Builds the shorter graph a `pan start` run follows. */

import path from 'node:path'

import { fileExists, readJson, resolveInside } from '../io.js'
import type {
  StageContextStageSelector,
  StageDefinition,
  WorkflowDefinition,
} from '../types.js'
import { stageBySlug } from './lookup.js'
import { parseStage } from './stage.js'
import { validateWorkflow } from './validate.js'

const LEAN_STAGE_DIR = path.join('library', 'workflows', 'lean', 'stages')

function leanStage(
  root: string,
  workflow: WorkflowDefinition,
  slug: string,
): StageDefinition {
  const relative = path.join(LEAN_STAGE_DIR, `${slug}.json`)
  const absolute = resolveInside(root, relative)

  return fileExists(absolute)
    ? parseStage(readJson(absolute), relative)
    : structuredClone(stageBySlug(workflow, slug))
}

/** Whether `pan start` can launch this workflow. */
export function workflowStartsLean(workflow: WorkflowDefinition): boolean {
  return workflow.lean === true || workflow.lean_variant !== undefined
}

/**
 * Apply a workflow's `lean_variant`: the shared lean stage where one exists and
 * the workflow's own stage otherwise. The shared stages serve graphs that hold
 * no plan, so a selector for a stage the variant leaves out is dropped. Returns
 * a workflow that is already lean unchanged.
 */
export function composeLeanWorkflow(
  root: string,
  workflow: WorkflowDefinition,
): WorkflowDefinition {
  const { lean_variant: variant, ...base } = workflow

  if (!variant) {
    return workflow
  }

  const known = new Set(variant.stages)
  const present = (
    selectors: StageContextStageSelector[] | undefined,
  ): StageContextStageSelector[] =>
    (selectors ?? []).filter((selector) => known.has(selector.stage))
  const stages = variant.stages.map((slug) => {
    const stage = leanStage(root, workflow, slug)
    const required = present(stage.context.required_stage_outputs)
    const conditional = present(stage.context.conditional_stage_outputs)
    const {
      required_stage_outputs: _required,
      conditional_stage_outputs: _conditional,
      ...context
    } = stage.context

    return {
      ...stage,
      context: {
        ...context,
        ...(required.length > 0 ? { required_stage_outputs: required } : {}),
        ...(conditional.length > 0
          ? { conditional_stage_outputs: conditional }
          : {}),
      },
    }
  })

  return validateWorkflow(
    root,
    {
      ...base,
      lean: true,
      start_stage: variant.stages[0] ?? workflow.start_stage,
      stages,
    },
    `lean variant of '${workflow.slug}'`,
  )
}
