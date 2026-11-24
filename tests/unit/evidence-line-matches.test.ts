import assert from 'node:assert/strict'
import test from 'node:test'

import { evidenceLineMatches, lastEvidenceLine } from '../../src/lib/io.js'

test('evidenceLineMatches accepts verbatim lines and list-item bodies without leading markers', () => {
  const markdown = [
    '# Handbook',
    '',
    '- A reviewer MUST route structural remediation to implementation.',
    '',
    '---',
    '',
  ].join('\n')
  const expected = lastEvidenceLine(markdown)

  assert.equal(
    expected,
    '- A reviewer MUST route structural remediation to implementation.',
  )
  assert.equal(
    evidenceLineMatches(
      '- A reviewer MUST route structural remediation to implementation.',
      expected,
    ),
    true,
  )
  assert.equal(
    evidenceLineMatches(
      'A reviewer MUST route structural remediation to implementation.',
      expected,
    ),
    true,
  )
  assert.equal(
    evidenceLineMatches('Ordered item body.', '12. Ordered item body.'),
    true,
  )
})

test('evidenceLineMatches rejects empty, marker-only, or mismatched evidence lines', () => {
  assert.equal(evidenceLineMatches('', '- Final rule.'), false)
  assert.equal(evidenceLineMatches('- ', '- Final rule.'), false)
  assert.equal(
    evidenceLineMatches('Different final rule.', '- Final rule.'),
    false,
  )
})
