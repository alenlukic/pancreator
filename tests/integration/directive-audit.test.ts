import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { auditDirectives } from '../../src/lib/governance/audit-directives.js'
import { createFixture } from '../fixture-template.js'

function dispositionRecord(root: string): {
  entries: Array<Record<string, unknown>>
} {
  const filePath = path.join(
    root,
    'governance',
    'registries',
    'context_bloat_dispositions.json',
  )

  return JSON.parse(readFileSync(filePath, 'utf8')) as {
    entries: Array<Record<string, unknown>>
  }
}

function writeDispositionRecord(
  root: string,
  record: { entries: Array<Record<string, unknown>> },
): void {
  writeFileSync(
    path.join(
      root,
      'governance',
      'registries',
      'context_bloat_dispositions.json',
    ),
    `${JSON.stringify({ schema_version: 1, ...record }, null, 2)}\n`,
  )
}

test('directive audit rejects registry defects in one pass', () => {
  const root = createFixture()
  const record = dispositionRecord(root)

  record.entries = record.entries.filter(
    (entry) => entry.id !== 'reviewer-hard-evidence-boundary',
  )
  record.entries.push({
    id: 'stale-retain',
    category: 'duplicate',
    sources: ['library/personas/missing.md'],
    disposition: 'retain',
    rationale: 'A stale fixture.',
    evidence: ['tests/unit/directive-audit.test.ts'],
  })

  const retained = record.entries.find(
    (entry) => entry.id === 'language-appendix-boundaries',
  )

  assert.ok(retained)

  retained.evidence = []
  // The fixture needs a `tests/` tree to make the cited evidence path checkable.
  mkdirSync(path.join(root, 'tests', 'unit'), { recursive: true })
  record.entries.push({
    id: 'dangling-evidence',
    category: 'duplicate',
    sources: ['library/personas/coder.md', 'library/personas/planner.md'],
    disposition: 'retain',
    rationale: 'Evidence names a deleted test.',
    evidence: ['tests/unit/deleted-contract.test.ts: pins the invariant'],
  })
  writeDispositionRecord(root, record)

  const result = auditDirectives(root)

  assert.ok(
    result.errors.some((item) =>
      item.includes(
        'stale disposition evidence in dangling-evidence: tests/unit/deleted-contract.test.ts',
      ),
    ),
  )

  assert.ok(
    result.errors.some((item) =>
      item.includes('duplicate group lacks a disposition'),
    ),
  )
  assert.ok(result.errors.some((item) => item.includes('is invalid')))
  assert.ok(
    result.errors.some((item) => item.includes('stale disposition source')),
  )
})

function writeDispositionExtension(
  root: string,
  extensionId: string,
  entries: Array<Record<string, unknown>>,
): void {
  const directory = path.join(
    root,
    'governance',
    'registries',
    'context_bloat_dispositions.d',
  )

  mkdirSync(directory, { recursive: true })
  writeFileSync(
    path.join(directory, `${extensionId}.json`),
    `${JSON.stringify(
      { schema_version: 1, extension_id: extensionId, entries },
      null,
      2,
    )}\n`,
  )
}

test('tolerated directive collisions raise no disposition demand', () => {
  const root = createFixture()
  const harnessSkill = path.join(root, 'library', 'skills', 'write-pr.md')
  const directive =
    '- A rejected alternative MAY be named only when an artifact records it.\n'

  mkdirSync(path.dirname(harnessSkill), { recursive: true })
  writeFileSync(harnessSkill, `# Write a PR\n\n${directive}`)

  const preambleDirectory = path.join(
    root,
    'governance',
    'handbooks',
    'target-owned',
  )
  const preamble =
    '# Guidance\n\nThe terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** in this document indicate\nrequirement levels as defined by RFC 2119 and RFC 8174.\n'

  mkdirSync(preambleDirectory, { recursive: true })
  writeFileSync(path.join(preambleDirectory, 'first.md'), preamble)
  writeFileSync(path.join(preambleDirectory, 'second.md'), preamble)

  // A target extension declares its own policy and handbook, the way an
  // installed target does, and restates the harness rule in its own wording.
  const handbook = 'governance/handbooks/acme/pull-requests.md'

  mkdirSync(path.join(root, path.dirname(handbook)), { recursive: true })
  writeFileSync(path.join(root, handbook), `# Acme PRs\n\n${directive}`)
  writeFileSync(
    path.join(root, 'governance', 'policies', 'ACME-001.json'),
    `${JSON.stringify(
      {
        id: 'ACME-001',
        title: 'Acme pull requests',
        target_extension: 'acme',
        severity: 'soft',
        summary: 'Target-owned pull-request guidance.',
        instructions: ['Follow the Acme handbook.'],
        guidance_sources: [
          {
            path: handbook,
            read_trigger: 'Read before writing an Acme pull request.',
          },
        ],
      },
      null,
      2,
    )}\n`,
  )

  const result = auditDirectives(root)
  const group = result.duplicate_groups.find((item) =>
    item.sources.some((entry) => entry.path === handbook),
  )

  // The collision is still reported, so it stays visible.
  assert.ok(group)
  assert.deepEqual(
    new Set(group.sources.map((entry) => entry.owner)),
    new Set(['harness', 'target']),
  )

  // It just MUST NOT demand a disposition from the target.
  assert.equal(
    result.errors.some((item) => item.includes(handbook)),
    false,
  )

  // The wrapped preamble is boilerplate, not a duplicate directive.
  assert.equal(
    result.errors.some(
      (item) =>
        item.includes('duplicate group lacks a disposition') &&
        item.includes('target-owned'),
    ),
    false,
  )
})

test('the RFC 2119 keyword definition is not an unowned directive', () => {
  const root = createFixture()
  const directory = path.join(root, 'governance', 'handbooks', 'unowned')

  const definition =
    'The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** in this document indicate requirement levels as defined by RFC 2119 and RFC 8174.\n'
  const shortDefinition =
    'The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** use RFC 2119 and RFC 8174 meanings.\n'
  const directive = 'Agents MUST record every observation before they act.\n'

  // Two unowned handbooks open with the definition in its two repository
  // shapes, so the exemption has to rest on the sentence, not on a path.
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    path.join(directory, 'first.md'),
    `# First\n\n${definition}\n${directive}`,
  )
  writeFileSync(
    path.join(directory, 'second.md'),
    `# Second\n\n${shortDefinition}`,
  )

  const result = auditDirectives(root)

  assert.deepEqual(
    result.warnings.filter((item) => item.includes('handbooks/unowned/')),
    ['unowned advisory directive in governance/handbooks/unowned/first.md:5'],
  )
  assert.equal(
    result.directives.some(
      (item) => item.source.includes('handbooks/unowned/') && item.line === 3,
    ),
    false,
  )
})

test('disposition layers cover groups, bind filenames, and reject id reuse', () => {
  const root = createFixture()
  const record = dispositionRecord(root)
  const moved = record.entries.find(
    (entry) => entry.id === 'reviewer-hard-evidence-boundary',
  )

  assert.ok(moved)

  // An installation replaces the harness registry wholesale, so the same entry
  // must satisfy the audit from a target-owned layer.
  record.entries = record.entries.filter((entry) => entry !== moved)
  writeDispositionRecord(root, record)
  writeDispositionExtension(root, 'target-layer', [moved])

  const reused = record.entries[0]

  assert.ok(reused)
  writeDispositionExtension(root, 'reuse-layer', [reused])

  const directory = path.join(
    root,
    'governance',
    'registries',
    'context_bloat_dispositions.d',
  )

  writeFileSync(
    path.join(directory, 'mismatched.json'),
    `${JSON.stringify({
      schema_version: 1,
      extension_id: 'other-layer',
      entries: [],
    })}\n`,
  )

  const result = auditDirectives(root)

  assert.equal(
    result.errors.some((item) =>
      item.includes('duplicate group lacks a disposition'),
    ),
    false,
  )
  assert.ok(
    result.errors.some((item) =>
      item.includes('MUST match extension_id other-layer'),
    ),
  )
  assert.ok(
    result.errors.some((item) =>
      item.includes(`duplicates disposition id ${String(reused.id)}`),
    ),
  )
})
