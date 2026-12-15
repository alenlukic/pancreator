import path from 'node:path'
import { evidenceWorkerAttempts } from '../render.js'
import { invariant } from '../errors.js'
import { cursorAgentName } from '../projection.js'
import { startDetachedWorkerModelProbe } from './model-evidence.js'
import {
  writeLabeledDelegationArtifact,
  type PrepareInvocationResult,
  type PrepareInvocationOptions,
} from './prepare-helpers.js'
export function finishDelegation(
  root: string,
  runId: string,
  result: PrepareInvocationResult,
  options: PrepareInvocationOptions,
) {
  // The delegation artifact and the probe belong to the delivery the
  // supervisor is about to perform, and both need the mutex this block no
  // longer holds: the probe records its marker through its own transaction.
  // A Cursor stage already names its projected agent on the invocation, so a
  // bare prepare can produce the complete delivery packet. `--agent` remains
  // the explicit label override, and for an evidence-role agent it answers
  // that role's allocation as well.
  if (
    result.invocation &&
    (options.prepareDelegation === true || options.agent !== undefined)
  ) {
    const invocation = result.invocation
    const evidenceWorker =
      options.agent === undefined
        ? undefined
        : (invocation.evidence_workers ?? []).find(
            (worker) => worker.agent === options.agent,
          )
    // One agent name can serve an evidence role and the stage worker at
    // once, because both names come from the same persona projection.
    // Answering only the evidence question then dropped the stage's own
    // delegation artifact, so each question is answered on its own.
    const stageAgentPath = invocation.delegation?.cursor_agent_path
    const delegatesStage =
      options.agent === undefined ||
      (stageAgentPath !== undefined &&
        path.basename(stageAgentPath, path.extname(stageAgentPath)) ===
          options.agent)

    let prepared: PrepareInvocationResult = result

    if (evidenceWorker) {
      const evidenceAttempt = evidenceWorkerAttempts(evidenceWorker).at(-1)

      invariant(evidenceAttempt, 'Prepared evidence worker has no attempt.', {
        code: 'EVIDENCE_ATTEMPT_MISSING',
      })

      prepared = {
        ...prepared,
        prepared_evidence: {
          role: evidenceWorker.role,
          agent: evidenceWorker.agent,
          prompt_path: evidenceAttempt.brief_path,
          evidence_path: evidenceAttempt.evidence_path,
          attempt: evidenceAttempt.attempt,
        },
      }
    }

    if (!evidenceWorker || delegatesStage) {
      // Only a referenced-mode delegation writes an artifact, and every such
      // delegation names its projected agent, so the label is never derived
      // from a persona: a persona slug is not an agent a supervisor can launch.
      const written = writeLabeledDelegationArtifact(
        root,
        invocation,
        options.agent ?? cursorAgentName(stageAgentPath),
      )
      const probe =
        written.artifact_path === null
          ? null
          : startDetachedWorkerModelProbe(root, runId, invocation.invocation_id)

      prepared = {
        ...prepared,
        prepared_delegation: {
          ...written,
          model_evidence: probe?.evidence ?? null,
          probe_pid: probe?.probe_pid ?? null,
        },
      }
    }

    return prepared
  }

  return result
}
