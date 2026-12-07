import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { renderPolicyCursorRule } from '../../src/lib/cursor-content.js'

function readSource(file: string): string {
  return readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8')
}

test('supervisor and language guidance stays out of universal Cursor templates', () => {
  for (const mode of ['self-development', 'embedded']) {
    const rule = readSource(`library/cursor/rules/pancreator-${mode}.mdc`)

    assert.doesNotMatch(
      rule,
      /workflow supervisor MUST|TS-001|Node\.js guidance/u,
    )
  }

  const supervisor = readSource('governance/policies/ORCH-001.json')

  assert.match(supervisor, /supervisor in the operator's own session/u)
  assert.match(supervisor, /MUST NOT relay supervision to a child agent/u)
})

test('supervision projection groups capability conditions and permits bounded recovery', () => {
  const policy = JSON.parse(readSource('governance/policies/DELEGATE-001.json'))
  const rule = renderPolicyCursorRule(policy)

  assert.equal(
    rule.match(/^## When delegation capability authorized$/gmu)?.length,
    1,
  )
  assert.match(
    rule,
    /^## When delegation capability absent and shell capability authorized$/mu,
  )
  assert.doesNotMatch(rule, /^- When delegation capability is authorized:/mu)
  assert.match(rule, /A crash or confirmed exit ends observation/u)
  assert.match(
    rule,
    /If no safe recovery remains, report the evidence and blocker without another watch cycle/u,
  )
})
