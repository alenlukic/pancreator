import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { generateTokenSpendReport } from '../../src/lib/token-spend.js'
import { createFixture } from '../fixture-template.js'

function writeJson(absolute: string, value: unknown): void {
  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`)
}

function projectSlug(absolute: string): string {
  return path.resolve(absolute).split(path.sep).filter(Boolean).join('-')
}

test('token spend attributes embedded-installation conversations to workflow identity', async () => {
  const root = createFixture()
  const target = path.join(root, 'embedded-target')
  const embedded = path.join(target, '.pancreator')
  const projectsRoot = path.join(root, 'cursor-projects')

  const runId = '63287_Sep-22-0251_embedded'
  const conversationId = 'conversation-embedded'

  const now = new Date('2026-09-22T16:00:00.000Z')
  const eventTime = now.getTime() - 60_000

  const sourceConfig = JSON.parse(
    readFileSync(path.join(root, 'config.json'), 'utf8'),
  ) as Record<string, unknown>
  const embeddedConfig = {
    ...sourceConfig,
    workspace_id: 'embedded-target',
    workspace_root: '..',
    installation_mode: 'embedded',
    installations: [],
  }

  // A second registered installation whose config.json is not valid JSON:
  // attributionRoots must skip it with a named warning rather than throw or
  // silently drop it from attribution_sources.
  const brokenEmbedded = path.join(root, 'broken-target', '.pancreator')

  mkdirSync(brokenEmbedded, { recursive: true })
  writeFileSync(path.join(brokenEmbedded, 'config.json'), '{not-json\n')

  sourceConfig.installations = [
    { id: 'embedded-target', path: embedded },
    { id: 'broken-target', path: brokenEmbedded },
  ]
  writeJson(path.join(root, 'config.json'), sourceConfig)
  writeJson(path.join(embedded, 'config.json'), embeddedConfig)

  writeJson(
    path.join(embedded, 'runtime/logs/workflows', runId, 'agent/state.json'),
    {
      run_id: runId,
      current_stage: 'implement',
      delegated_workers: [
        {
          invocation_id: '1_implement-1_abcdef12',
          role: 'worker',
          handle: conversationId,
        },
      ],
    },
  )
  writeJson(
    path.join(
      embedded,
      'runtime/logs/workflows',
      runId,
      'agent/invocations/1_implement-1_abcdef12.json',
    ),
    {
      stage: {
        slug: 'implement',
        persona: 'coder',
        model: 'gpt-5.6-sol[reasoning=high,fast=true]',
      },
      inputs: {},
    },
  )

  const transcript = [
    JSON.stringify({
      role: 'user',
      message: {
        content: [
          {
            type: 'text',
            text:
              '--- Cursor Command: pan-start ---\n' +
              '<timestamp>Tuesday, Sep 22, 2026, 11:59 AM (UTC-4)</timestamp>\n' +
              '<user_query>Implement the feature.</user_query>',
          },
        ],
      },
    }),
    JSON.stringify({
      role: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'ReadFile',
            input: { path: 'src/index.ts' },
          },
        ],
      },
    }),
  ].join('\n')
  const transcriptPath = path.join(
    projectsRoot,
    projectSlug(target),
    'agent-transcripts',
    `${conversationId}.jsonl`,
  )

  mkdirSync(path.dirname(transcriptPath), { recursive: true })
  writeFileSync(transcriptPath, transcript)

  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        pagination: { hasNextPage: false },
        usageEvents: [
          {
            timestamp: String(eventTime),
            userEmail: 'private@example.com',
            conversationId,
            model: 'gpt-5.6-sol',
            kind: 'Usage-based',
            maxMode: false,
            requestsCosts: 1,
            isTokenBasedCall: true,
            isChargeable: true,
            isHeadless: false,
            tokenUsage: {
              inputTokens: 100,
              outputTokens: 20,
              cacheWriteTokens: 30,
              cacheReadTokens: 50,
              totalCents: 2,
            },
            chargedCents: 2.25,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  const report = await generateTokenSpendReport(root, {
    days: 14,
    apiKey: 'test-key',
    now,
    fetchImpl,
    cursorProjectsRoot: projectsRoot,
  })

  assert.deepEqual(report.attribution_sources, {
    workspaces_scanned: 2,
    embedded_installations_scanned: 1,
  })
  assert.ok(
    report.warnings.some(
      (warning) =>
        warning.includes('broken-target') &&
        warning.includes('skipped for spend attribution'),
    ),
    `expected a skip warning naming broken-target, got: ${JSON.stringify(report.warnings)}`,
  )
  assert.equal(report.totals.total_tokens, 200)
  assert.equal(report.totals.cost_cents, 2.25)
  assert.equal(report.slices.commands[0]?.key, 'pan-start')
  assert.equal(report.slices.persona_models[0]?.key, 'coder · gpt-5.6-sol')
  assert.equal(report.slices.fast_mode[0]?.key, 'fast')
  assert.equal(report.slices.workflow_role[0]?.key, 'stage')
  assert.equal(report.slices.stages[0]?.key, 'implement')
  assert.equal(report.slices.remediation[0]?.key, 'non-remedial')
  assert.equal(report.slices.tools[0]?.key, 'ReadFile')
  assert.equal(report.slices.tools[0]?.call_count, 1)
  assert.equal(report.coverage.stage.known_token_percent, 100)

  const serialized = JSON.stringify(report)

  assert.ok(!serialized.includes('private@example.com'))
  assert.ok(!serialized.includes(conversationId))
  assert.ok(!serialized.includes('test-key'))
})

test('token spend keeps tool totals non-additive and unmatched usage visible', async () => {
  const root = createFixture()
  const transcripts = path.join(root, 'transcripts')
  const now = new Date('2026-09-22T16:00:00.000Z')

  mkdirSync(transcripts, { recursive: true })
  writeFileSync(
    path.join(transcripts, 'known-conversation.jsonl'),
    [
      JSON.stringify({
        role: 'user',
        message: {
          content: [
            {
              type: 'text',
              text:
                '--- Cursor Command: pan-status ---\n' +
                '<timestamp>Tuesday, Sep 22, 2026, 11:59 AM (UTC-4)</timestamp>',
            },
          ],
        },
      }),
      JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'ReadFile', input: {} },
            { type: 'tool_use', name: 'Shell', input: {} },
          ],
        },
      }),
    ].join('\n'),
  )

  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        pagination: { hasNextPage: false },
        usageEvents: [
          {
            timestamp: String(now.getTime() - 1_000),
            conversationId: 'known-conversation',
            model: 'composer',
            kind: 'Usage-based',
            maxMode: false,
            requestsCosts: 1,
            isTokenBasedCall: true,
            isChargeable: true,
            isHeadless: false,
            tokenUsage: {
              inputTokens: 10,
              outputTokens: 10,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              totalCents: 1,
            },
            chargedCents: 1,
          },
          {
            timestamp: String(now.getTime() - 500),
            conversationId: 'missing-conversation',
            model: 'composer',
            kind: 'Usage-based',
            maxMode: false,
            requestsCosts: 1,
            isTokenBasedCall: true,
            isChargeable: true,
            isHeadless: false,
            tokenUsage: {
              inputTokens: 5,
              outputTokens: 5,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              totalCents: 0.5,
            },
            chargedCents: 0.5,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  const report = await generateTokenSpendReport(root, {
    apiKey: 'test-key',
    now,
    fetchImpl,
    transcriptsRoot: transcripts,
  })

  assert.equal(report.totals.total_tokens, 30)
  assert.equal(report.slices.tools.length, 2)
  assert.ok(report.slices.tools.every((row) => row.metrics.total_tokens === 20))
  assert.equal(report.coverage.command.known_tokens, 20)
  assert.equal(report.coverage.command.total_tokens, 30)
  assert.ok(report.slices.commands.some((row) => row.key === 'Unattributed'))
})

test('token spend files review workers and review sessions under the review stage', async () => {
  const root = createFixture()
  const transcripts = path.join(root, 'transcripts')
  const now = new Date('2026-09-22T16:00:00.000Z')

  const runId = '63287_Sep-22-0300_review-spend'
  const planRunId = '63287_Sep-22-0200_review-plan'
  const invocationId = '4_verify-1_0123abcd'
  const runs = path.join(root, 'runtime/logs/workflows')

  writeJson(path.join(runs, runId, 'agent/state.json'), {
    run_id: runId,
    current_stage: 'verify',
    delegated_workers: [],
  })
  writeJson(path.join(runs, runId, `agent/invocations/${invocationId}.json`), {
    stage: { slug: 'verify', persona: 'verifier', model: 'verifier-model' },
    evidence_workers: [
      { role: 'review', persona: 'reviewer', model: 'reviewer-model' },
      { role: 'qa', persona: 'qa-tester', model: 'qa-model' },
    ],
    inputs: {},
  })
  writeJson(path.join(runs, planRunId, 'agent/state.json'), {
    run_id: planRunId,
    current_stage: 'plan',
  })

  const opening = (text: string): string =>
    JSON.stringify({
      role: 'user',
      message: { content: [{ type: 'text', text }] },
    })
  const conversations: Record<string, string> = {
    'supervisor/subagents/review-worker':
      `Role \`review\` for run \`${runId}\`, invocation \`${invocationId}\`.\n` +
      `Plan context: \`${planRunId}\`.`,
    'supervisor/subagents/qa-worker':
      `# Evidence brief: qa for stage \`verify\`\n\n` +
      `**Run** \`${runId}\` · **Invocation** \`${invocationId}\``,
    'shepherd-session': '--- Cursor Command: pan-shepherd ---\nShepherd PR 12.',
    'cleanup-session': `--- Cursor Command: pan-cleanup ---\nRetained ${runId}.`,
  }

  for (const [relative, text] of Object.entries(conversations)) {
    const absolute = path.join(transcripts, `${relative}.jsonl`)

    mkdirSync(path.dirname(absolute), { recursive: true })
    writeFileSync(absolute, opening(text))
  }

  const usageEvent = (conversationId: string, inputTokens: number) => ({
    timestamp: String(now.getTime() - 1_000),
    conversationId,
    model: 'composer',
    kind: 'Usage-based',
    maxMode: false,
    requestsCosts: 1,
    isTokenBasedCall: true,
    isChargeable: true,
    isHeadless: false,
    tokenUsage: {
      inputTokens,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      totalCents: 1,
    },
    chargedCents: 1,
  })
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        pagination: { hasNextPage: false },
        usageEvents: [
          usageEvent('review-worker', 40),
          usageEvent('qa-worker', 30),
          usageEvent('shepherd-session', 20),
          usageEvent('cleanup-session', 10),
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  const report = await generateTokenSpendReport(root, {
    apiKey: 'test-key',
    now,
    fetchImpl,
    transcriptsRoot: transcripts,
  })
  const stageTokens = Object.fromEntries(
    report.slices.stages.map((row) => [row.key, row.metrics.total_tokens]),
  )

  assert.deepEqual(stageTokens, { review: 60, verify: 30, Unattributed: 10 })
  assert.ok(
    report.slices.persona_models.some(
      (row) =>
        row.key === 'reviewer · composer' && row.metrics.total_tokens === 40,
    ),
  )
  assert.ok(
    report.slices.persona_models.some(
      (row) =>
        row.key === 'qa-tester · composer' && row.metrics.total_tokens === 30,
    ),
  )
})

test('personal spend reports each event charged cost, including the Cursor fee', async () => {
  const root = createFixture()
  const transcripts = path.join(root, 'transcripts')
  const now = new Date('2026-09-22T16:00:00.000Z')

  mkdirSync(transcripts, { recursive: true })
  writeFileSync(
    path.join(transcripts, 'known-conversation.jsonl'),
    [
      JSON.stringify({
        role: 'user',
        message: {
          content: [
            {
              type: 'text',
              text: '--- Cursor Command: pan-spend ---',
            },
          ],
        },
      }),
    ].join('\n'),
  )

  const fetchImpl: typeof fetch = async () => {
    return new Response(
      JSON.stringify({
        totalUsageEventsCount: 1,
        usageEventsDisplay: [
          {
            timestamp: String(now.getTime() - 1_000),
            conversationId: 'known-conversation',
            model: 'composer',
            kind: 'Usage-based',
            tokenUsage: {
              inputTokens: 10,
              outputTokens: 5,
              cacheWriteTokens: 3,
              cacheReadTokens: 12,
              totalCents: 1,
            },
            cursorTokenFee: 0.3,
            chargedCents: 1.3,
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  const report = await generateTokenSpendReport(root, {
    sessionToken: 'session-secret',
    now,
    fetchImpl,
    endpoint: 'https://example.test/events',
    transcriptsRoot: transcripts,
  })

  assert.equal(report.period.source, 'Cursor dashboard personal usage')
  assert.equal(report.totals.total_tokens, 30)
  assert.equal(report.totals.cache_read_tokens, 12)
  assert.equal(report.totals.cost_cents, 1.3)
  assert.equal(report.totals.cursor_fee_cents, 0.3)
  assert.equal(report.period.cost_basis, 'charged')
  assert.equal(report.slices.commands[0]?.metrics.total_tokens, 30)
  assert.equal(report.slices.commands[0]?.metrics.cost_cents, 1.3)
  assert.equal(report.slices.commands[0]?.metrics.cursor_fee_cents, 0.3)
  assert.equal(report.coverage.command.total_tokens, 30)
})
