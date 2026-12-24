import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { STANDALONE_MODES } from '../../src/lib/governance-card.js'
import { resolvePolicies } from '../../src/lib/policies.js'

const REPO_ROOT = process.cwd()

/**
 * The universal bootstrap an agent reads before it has any card. An agent that
 * followed only the orientation list here announced it had checked governance,
 * read `config.json`, the primer, and the repository-check profile, and never
 * ran `pan governance card`. No policy body reached it.
 */
const BOOTSTRAP_SURFACES = [
  'AGENTS.md',
  'library/cursor/rules/pancreator-self-development.mdc',
  'library/cursor/rules/pancreator-embedded.mdc',
] as const

function readSurface(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
}

test('every bootstrap surface orders the governance card before orientation reading', () => {
  for (const surface of BOOTSTRAP_SURFACES) {
    const content = readSurface(surface)

    assert.ok(
      content.includes('governance card --mode unbound'),
      `${surface} MUST name the command that resolves an unbound agent's card`,
    )

    // Ordering is the contract. The orientation list is reachable and concrete,
    // so a card requirement stated after it is the one an agent skips.
    const cardAt = content.indexOf('governance card --mode unbound')
    const primerAt = content.indexOf('docs/target-repo-primer.md')

    assert.ok(primerAt !== -1, `${surface} MUST name the primer`)
    assert.ok(
      cardAt < primerAt,
      `${surface} MUST require the governance card before the primer`,
    )

    // Reading the orientation files is the specific substitution the agent
    // made. The surface must reject it by name rather than merely omit it.
    assert.match(
      content,
      /do not satisfy (?:that|this) step/u,
      `${surface} MUST deny that the orientation files satisfy the card step`,
    )
  }
})

test('every bootstrap surface binds chat output to COMMS-001 without a card', () => {
  for (const surface of BOOTSTRAP_SURFACES) {
    const content = readSurface(surface)

    assert.ok(
      content.includes('COMMS-001'),
      `${surface} MUST name the policy that governs operator chat output`,
    )
    assert.match(
      content,
      /before you resolve any card/u,
      `${surface} MUST bind COMMS-001 to a response written before any card`,
    )
  }
})

test('startup distinguishes bounded reads from work that requires a card', () => {
  for (const surface of BOOTSTRAP_SURFACES) {
    const content = readSurface(surface)

    assert.match(
      content,
      /ordinary questions? (?:and|or).*bounded local reads?/iu,
    )
    assert.match(content, /governance card --mode <mode>/u)
    assert.match(
      content,
      /(?:invocation card first|invocation card before any other repository context)/u,
    )
    assert.match(
      content,
      /repository-checks\.json` before setup or verification/u,
    )
  }

  assert.match(
    readSurface('AGENTS.md'),
    /MUST resolve and read the applicable card before work outside that scope/u,
  )
})

test('goal startup and workspace custody agree across operating cards and host rules', () => {
  for (const surface of [
    ...BOOTSTRAP_SURFACES,
    'library/templates/embedded-AGENTS.md',
    'library/templates/detached-AGENTS.md',
  ]) {
    const content = readSurface(surface)
    assert.match(content, /ordinary `\/pan-goal` .*without a governance card/u)
    assert.match(content, /fixed-scope goal requires the goal card/u)
    assert.match(content, /open goal reserves its workspace/iu)
    assert.doesNotMatch(content, /does not create persistent workspace locks/u)
  }
})

test('the unbound mode resolves COMMS-001', () => {
  const mode = STANDALONE_MODES.unbound

  assert.ok(mode)

  const policies = resolvePolicies(REPO_ROOT, {
    persona: mode.persona,
    workflow: mode.workflow,
    stage: mode.stage,
  })

  assert.ok(
    policies.some((policy) => policy.id === 'COMMS-001'),
    'the unbound card MUST carry COMMS-001 once an agent resolves it',
  )
})
