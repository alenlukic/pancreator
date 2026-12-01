/**
 * Unit tests for target-installation delivery prompt and evidence-worker brief
 * workspace and harness-root path rendering.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { parseHarnessRoot } from '../../src/lib/agent-index/store.js'
import {
  buildInvocationContractManifest,
  renderEvidenceWorkerBrief,
  renderInvocationDeliveryPrompt,
  renderInvocationMarkdown,
} from '../../src/lib/render.js'
import { sharedFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'
import { baseInvocation } from './render-helpers.js'

test('delivery prompt and evidence worker briefs emit resolved Workspace and Harness root', () => {
  const root = sharedFixture()
  const invocation = baseInvocation(root, 'standard', 'implement')

  const contractPath =
    'runtime/logs/workflows/run-fixture/invocations/implement-1-fixture.md'
  const markdown = renderInvocationMarkdown(invocation)
  const manifest = buildInvocationContractManifest(
    contractPath,
    markdown,
    invocation.policies,
  )

  const selfPrompt = renderInvocationDeliveryPrompt(invocation, manifest)
  assert.doesNotMatch(selfPrompt, /\*\*Harness root\*\*/u)

  const targetDir = createTestTempDirectory('target-render-paths-')
  const embeddedHarness = path.join(targetDir, '.pancreator')
  mkdirSync(embeddedHarness, { recursive: true })
  writeFileSync(path.join(embeddedHarness, 'config.json'), '{}\n')
  writeFileSync(
    path.join(embeddedHarness, 'package.json'),
    JSON.stringify({ name: 'pancreator-v2-prototype' }),
  )

  const targetInvocation = {
    ...invocation,
    workspace_root: '..',
    harness_root: embeddedHarness,
    workflow: { ...invocation.workflow, slug: 'standard' },
    stage: {
      ...invocation.stage,
      slug: 'implement',
      workspace_policy: 'source_allowed' as const,
    },
    evidence_workers: [
      {
        persona: 'test-author',
        role: 'test-author',
        scope: 'Write tests from the plan.',
        agent: 'pan-test-author',
        model: 'test-author-model',
        brief_path: 'runtime/logs/workflows/run-fixture/briefs/test-author.md',
        evidence_path:
          'runtime/logs/workflows/run-fixture/evidence/test-author.md',
      },
    ],
  }

  const targetPrompt = renderInvocationDeliveryPrompt(
    targetInvocation,
    manifest,
  )
  assert.ok(
    targetPrompt.includes(`**Workspace** \`${path.resolve(targetDir)}\``),
  )
  assert.ok(targetPrompt.includes(`**Harness root** \`${embeddedHarness}\``))
  assert.ok(
    targetPrompt.includes(path.join(embeddedHarness, manifest.contract_path)),
  )
  assert.equal(parseHarnessRoot(targetPrompt), path.resolve(embeddedHarness))

  const firstWorker = targetInvocation.evidence_workers[0]
  assert.ok(firstWorker)
  const workerBrief = renderEvidenceWorkerBrief(targetInvocation, firstWorker)
  assert.ok(
    workerBrief.includes(`**Workspace** \`${path.resolve(targetDir)}\``),
  )
  assert.ok(workerBrief.includes(`**Harness root** \`${embeddedHarness}\``))
  assert.equal(parseHarnessRoot(workerBrief), path.resolve(embeddedHarness))

  const verifyInvocation = {
    ...targetInvocation,
    stage: {
      ...invocation.stage,
      slug: 'verify',
      workspace_policy: 'read_only' as const,
    },
  }
  const reviewBrief = renderEvidenceWorkerBrief(verifyInvocation, {
    persona: 'reviewer',
    role: 'review',
    scope: 'Independently review the diff.',
    agent: 'pan-reviewer',
    model: 'reviewer-model',
    brief_path: 'runtime/logs/workflows/run-fixture/briefs/review.md',
    evidence_path: 'runtime/logs/workflows/run-fixture/evidence/review.md',
  })
  assert.ok(
    reviewBrief.includes(`**Workspace** \`${path.resolve(targetDir)}\``),
  )
  assert.ok(
    reviewBrief.includes(
      path.join(
        embeddedHarness,
        'runtime/logs/workflows/run-fixture/evidence/review.md',
      ),
    ),
  )
  assert.equal(parseHarnessRoot(reviewBrief), path.resolve(embeddedHarness))
})
