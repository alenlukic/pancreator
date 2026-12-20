import assert from 'node:assert/strict'
import test from 'node:test'

import { checkLiveCursorModels } from '../../src/lib/executors/cursor-live-models.js'
import { createTestTempDirectory } from '../temp.js'

test('live model checks report absent models and variants as unverified', async () => {
  const old = process.env.CURSOR_API_KEY
  process.env.CURSOR_API_KEY = 'test-secret'

  try {
    let requests = 0
    const fetchModels: typeof fetch = async (_url, init) => {
      requests++
      assert.equal(
        (init?.headers as Record<string, string>).Authorization,
        'Bearer test-secret',
      )
      return Response.json({
        items: [
          {
            id: 'example',
            aliases: ['alias'],
            parameters: [
              { id: 'effort', values: [{ value: 'high' }, { value: 'low' }] },
            ],
            variants: [{ params: [{ id: 'effort', value: 'high' }] }],
          },
        ],
      })
    }
    const report = await checkLiveCursorModels(
      createTestTempDirectory('live-models-'),
      {
        planner: 'cursor:alias[effort=high]',
        coder: 'cursor:missing',
        reviewer: 'cursor:example[effort=low]',
        inherited: 'cursor:inherit',
        external: 'openai:other',
      },
      fetchModels,
    )
    assert.equal(requests, 1)
    assert.equal(report.status, 'unverified')
    assert.deepEqual(
      report.unverified.map((entry) => entry.spec),
      ['missing', 'example[effort=low]'],
    )
    assert.doesNotMatch(JSON.stringify(report), /test-secret/u)
  } finally {
    if (old === undefined) {
      delete process.env.CURSOR_API_KEY
    } else {
      process.env.CURSOR_API_KEY = old
    }
  }
})

test('live model checks report lookup errors without exposing credentials', async () => {
  const old = process.env.CURSOR_API_KEY
  process.env.CURSOR_API_KEY = 'test-secret'

  try {
    const report = await checkLiveCursorModels(
      createTestTempDirectory('live-models-error-'),
      { coder: 'cursor:example' },
      async () => new Response('denied', { status: 401 }),
    )
    assert.equal(report.status, 'unverified')
    assert.match(report.reason ?? '', /HTTP 401/u)
    assert.doesNotMatch(JSON.stringify(report), /test-secret/u)
  } finally {
    if (old === undefined) {
      delete process.env.CURSOR_API_KEY
    } else {
      process.env.CURSOR_API_KEY = old
    }
  }
})

test('model variants are unverified when Cursor supplies no variant list', async () => {
  const old = process.env.CURSOR_API_KEY
  process.env.CURSOR_API_KEY = 'test-secret'

  try {
    const report = await checkLiveCursorModels(
      createTestTempDirectory('live-models-no-variants-'),
      { coder: 'cursor:example[effort=high]' },
      async () =>
        Response.json({
          items: [
            {
              id: 'example',
              parameters: [{ id: 'effort', values: [{ value: 'high' }] }],
            },
          ],
        }),
    )
    assert.equal(report.status, 'unverified')
    assert.match(report.unverified[0]?.reason ?? '', /does not provide/u)
  } finally {
    if (old === undefined) {
      delete process.env.CURSOR_API_KEY
    } else {
      process.env.CURSOR_API_KEY = old
    }
  }
})

test('a malformed model response remains unverified', async () => {
  const old = process.env.CURSOR_API_KEY
  process.env.CURSOR_API_KEY = 'test-secret'

  try {
    const report = await checkLiveCursorModels(
      createTestTempDirectory('live-models-malformed-'),
      { coder: 'cursor:example' },
      async () => Response.json({ items: null }),
    )
    assert.equal(report.status, 'unverified')
    assert.match(report.reason ?? '', /invalid response/u)
  } finally {
    if (old === undefined) {
      delete process.env.CURSOR_API_KEY
    } else {
      process.env.CURSOR_API_KEY = old
    }
  }
})
