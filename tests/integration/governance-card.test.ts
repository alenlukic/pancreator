import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { PanError } from '../../src/lib/errors.js'
import {
  STANDALONE_MODES,
  buildGovernanceCard,
} from '../../src/lib/governance-card.js'
import {
  policyInstructionAppliesToCard,
  policyInstructionLoad,
} from '../../src/lib/policy-instructions.js'
import {
  HARNESS_SQUAD_SKILL_PATH,
  REVIEW_DIMENSIONS,
  conditionalReviewDimensions,
  defaultReviewLineup,
} from '../../src/lib/review-dimensions.js'
import {
  buildReviewClosure,
  reviewMachineryConflicts,
} from '../../src/lib/review-scope.js'
import { createWorktree } from '../../src/lib/worktrees.js'
import { createFixture, sharedFixture } from '../fixture-template.js'
import { createTestTempDirectory } from '../temp.js'

test('release card instructs agents to land a squashed release and index', () => {
  const boundaries = STANDALONE_MODES.release?.boundaries.join('\n') ?? ''

  assert.match(boundaries, /use `pan release land` to squash the candidate/u)
  assert.doesNotMatch(boundaries, /MUST use `pan release finalize`/u)
})

test('cleanup card resolves librarian runtime governance', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'cleanup',
    outputPath: 'runtime/inbox/cleanup-card.md',
  })
  const ids = card.policies.map((policy) => policy.id)

  assert.equal(STANDALONE_MODES.cleanup?.persona, 'librarian')
  assert.ok(ids.includes('RUNTIME-001'))
  assert.ok(ids.includes('ACTION-001'))
  assert.match(card.markdown, /pan cleanup/u)
})

test('spend card resolves librarian secret and reporting boundaries', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'spend',
    outputPath: 'runtime/inbox/spend-card.md',
  })
  const ids = card.policies.map((policy) => policy.id)

  assert.equal(STANDALONE_MODES.spend?.persona, 'librarian')
  assert.ok(ids.includes('ASK-001'))
  assert.match(card.markdown, /pan spend/u)
  assert.match(card.markdown, /raw usage events/u)
})

test('the pair card resolves coder governance without workflow structure', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'pair',
    outputPath: 'runtime/inbox/pair-card.md',
  })
  const ids = card.policies.map((policy) => policy.id)

  // Pair programming relaxes workflow structure, not code quality: the coder's
  // engineering and language governance must still be present.
  assert.ok(ids.includes('PAIR-001'))
  assert.ok(ids.includes('ENG-001'))
  assert.ok(ids.includes('OPERATOR-001'))
  assert.ok(ids.includes('ACTION-001'))

  // No workflow-stage artifact contract applies, so nothing should demand one.
  const agentRequirements = [
    ...card.requirements.automation_requirements,
    ...card.requirements.validation_requirements,
  ].filter((requirement) => requirement.executor !== 'harness')

  assert.deepEqual(agentRequirements, [])

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /# 🤝 Pair programming/u)
  assert.match(
    written,
    /\*\*PAIR-001 · Operator-directed pair programming\*\*/u,
  )
  assert.match(written, /## 🚧 Boundaries/u)
  assert.match(written, /no gate, no declared stage output, and no transition/u)
})

test('the goal card permits auxiliary ad-hoc subagents without workflow workers', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'goal',
    outputPath: 'runtime/inbox/goal-card.md',
  })
  const ids = card.policies.map((policy) => policy.id)

  assert.equal(STANDALONE_MODES.goal?.persona, 'unbound')
  assert.ok(ids.includes('GOAL-001'))
  assert.ok(ids.includes('DELEGATE-001'))
  assert.equal(ids.includes('PAIR-001'), false)

  const unbound = buildGovernanceCard(root, {
    mode: 'unbound',
    outputPath: 'runtime/inbox/unbound-card.md',
  })

  assert.equal(
    unbound.policies.some((policy) => policy.id === 'GOAL-001'),
    false,
  )

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /# 🤝 Foreground goal/u)
  assert.match(
    written,
    /\*\*GOAL-001 · Foreground goal auxiliary subagents\*\*/u,
  )
  assert.match(written, /to-do list/u)
  assert.match(written, /does not return a status/u)
  assert.match(written, /apply the goal card's observation rules/u)
  assert.doesNotMatch(written, /without background workers/u)
})

test('every standalone mode renders a card with its policies inlined', () => {
  const root = createFixture()

  for (const name of Object.keys(STANDALONE_MODES)) {
    if (name === 'supervisor' || name === 'target') {
      // These cards require a run or target-extension binding.
      continue
    }

    const card = buildGovernanceCard(root, {
      mode: name,
      outputPath: `runtime/inbox/${name}-card.md`,
    })

    assert.ok(card.policies.length > 0, `${name} resolved no policies`)

    const written = readFileSync(path.join(root, card.path), 'utf8')

    if (name === 'review') {
      assert.ok(
        card.policies.some((policy) =>
          policy.guidance?.some(
            (guidance) =>
              guidance.source_path === 'library/skills/review-squad.md',
          ),
        ),
      )
    }

    for (const policy of card.policies) {
      assert.ok(
        written.includes(`**${policy.id} · ${policy.title}**`),
        `${name} card omits ${policy.id}`,
      )

      for (const instruction of policy.instructions) {
        const bullet = `- ${instruction.text}`

        if (
          policyInstructionAppliesToCard(instruction, 'agent') &&
          policyInstructionLoad(instruction) !== 'invocation'
        ) {
          // A deferred clause stays off the card; its trigger group is indexed.
          assert.ok(
            written.includes(
              `- \`${policy.id}\` · \`${policyInstructionLoad(instruction)}\` · `,
            ),
            `${name} card omits the deferred index line of ${policy.id}`,
          )
        } else if (policyInstructionAppliesToCard(instruction, 'agent')) {
          assert.ok(
            written.includes(bullet),
            `${name} card omits an instruction of ${policy.id}`,
          )
        } else {
          assert.equal(
            written.includes(bullet),
            false,
            `${name} card must not render hidden instructions of ${policy.id}`,
          )
        }
      }

      for (const guidance of policy.guidance ?? []) {
        if (!guidance.reference) {
          continue
        }

        assert.ok(
          written.includes(
            `### Guidance reference · \`${guidance.source_path}\``,
          ),
          `${name} card omits the ${policy.id} guidance reference heading`,
        )
        assert.ok(
          written.includes(`Read when: ${guidance.reference.read_trigger}`),
          `${name} card omits the ${policy.id} read trigger`,
        )
        assert.ok(
          written.includes(`sha256:${guidance.reference.content_sha256}`),
          `${name} card omits the ${policy.id} guidance digest`,
        )
        assert.ok(
          !written.includes(guidance.content),
          `${name} card inlines the ${policy.id} guidance body`,
        )
      }
    }
  }

  for (const [name, policyId, sourcePath] of [
    ['spotfix', 'SPOT-001', 'library/skills/spotfix.md'],
    ['shepherd', 'SHEPHERD-001', 'library/skills/shepherd-pr.md'],
  ]) {
    const card = buildGovernanceCard(root, {
      mode: name,
      outputPath: `runtime/inbox/${name}-procedure-card.md`,
    })
    const policy = card.policies.find((item) => item.id === policyId)

    assert.ok(policy, `${name} must resolve ${policyId}`)

    const guidance = (policy.guidance ?? [])[0]

    assert.ok(guidance, `${policyId} must carry its procedure reference`)
    assert.ok(guidance.reference)
    assert.equal(guidance.source_path, sourcePath)
    assert.ok(
      readFileSync(path.join(root, card.path), 'utf8').includes(
        `### Guidance reference · \`${sourcePath}\``,
      ),
    )
  }
})

test('a standalone card omits non-agent instructions from a mixed fixture', () => {
  const root = createFixture()
  const policyPath = path.join(root, 'governance/policies/ACTION-001.json')
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    instructions: unknown[]
  }

  policy.instructions.push(
    { text: 'Agents MUST see fixture agent content.', audience: ['agent'] },
    {
      text: 'Supervisors MUST see fixture supervisor content.',
      audience: ['supervisor'],
    },
    {
      text: 'The harness MUST retain fixture harness content.',
      audience: ['harness'],
    },
    {
      text: 'Operators MUST see fixture operator content.',
      audience: ['operator'],
    },
  )
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`)

  const card = buildGovernanceCard(root, {
    mode: 'pair',
    outputPath: 'runtime/inbox/mixed-audience-card.md',
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /- Agents MUST see fixture agent content\./u)
  assert.doesNotMatch(written, /fixture supervisor content/u)
  assert.doesNotMatch(written, /fixture harness content/u)
  assert.doesNotMatch(written, /fixture operator content/u)
})

test('the shared worktree option resolves or creates the card workspace', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'spotfix',
    outputPath: 'runtime/inbox/spotfix-worktree-card.md',
    worktreeName: 'fix-it',
  })

  assert.ok(card.worktree)
  assert.equal(card.worktree.name, 'fix-it')
  assert.equal(card.worktree.path, 'worktrees/operator/fix-it')

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /## 🌳 Workspace worktree/u)
  assert.ok(written.includes('`worktrees/operator/fix-it`'))
  assert.match(written, /Do not change the main checkout/u)

  const again = buildGovernanceCard(root, {
    mode: 'pair',
    outputPath: 'runtime/inbox/pair-worktree-card.md',
    worktreeName: 'fix-it',
  })

  assert.equal(again.worktree?.path, card.worktree.path)

  const plain = buildGovernanceCard(root, {
    mode: 'pair',
    outputPath: 'runtime/inbox/pair-plain-card.md',
  })

  assert.equal(plain.worktree, undefined)
  assert.doesNotMatch(plain.markdown, /Workspace worktree/u)
})

test('a missing operator input is reported rather than silently omitted', () => {
  const root = sharedFixture()

  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'pair',
        requestPath: 'runtime/inbox/does-not-exist.md',
      }),
    /Operator input does not exist/u,
  )

  assert.throws(
    () => buildGovernanceCard(root, { mode: 'nonsense' }),
    /Available: author, best-of-n, build-briefs, build-docs, cleanup, conform, debloat, decomposition, goal, harden, pair, polish, qa-workflow, release, repair, research, review, shepherd, spend, spotfix, style, supervisor, target, trace, tune-harness, unbound, write-pr/u,
  )
})

test('the repair mode partitions intakes by category and keeps the operator override', () => {
  const mode = STANDALONE_MODES.repair

  assert.ok(mode)
  assert.equal(mode.persona, 'harness-technician')
  assert.equal(mode.kind, 'repair')

  // The boundary must still fence writes to the declared intakes. A singular
  // "the declared intake artifact" silently re-forbids the second intake the
  // partition produces, so the plural form is the contract.
  const writeFence = mode.boundaries.find((boundary) =>
    /intake artifacts/u.test(boundary),
  )

  assert.ok(writeFence, 'the repair card must fence writes to the intakes')

  // Located by shape rather than by sentence: the partition boundary is the one
  // that caps intakes per category and names the operator escape hatch.
  const partition = mode.boundaries.find(
    (boundary) => /category/u.test(boundary) && /operator/u.test(boundary),
  )

  assert.ok(partition, 'the category partition is the repair default')
  assert.match(partition, /at most one intake/u)
  assert.match(partition, /unless the operator/u)

  // The superseded default capped the whole card at one intake. Counting the
  // boundaries that cap an intake count keeps that default out without pinning
  // the wording it used.
  assert.deepEqual(
    mode.boundaries.filter((boundary) => /\bone intake\b/u.test(boundary)),
    [partition],
    'the per-category cap MUST be the only intake-count boundary',
  )
})

test('the review card renders base conduct for a card policy the target changes', () => {
  const root = createFixture()
  const policyPath = path.join(root, 'governance/policies/GLOBAL-002.json')
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    instructions: string[]
  }
  const baseInstructionCount = policy.instructions.length

  policy.instructions.push(
    'Agents MUST record a fixture-only clause added by the reviewed change.',
  )
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`)

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })

  git(['add', 'governance/policies/GLOBAL-002.json'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-card.md',
    baseRef: 'HEAD~1',
    targetRef: 'HEAD',
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /## 🧭 Conduct under the base revision/u)
  assert.match(written, /\*\*GLOBAL-002 · base text\*\*/u)

  const section =
    written.split('## 🧭 Conduct under the base revision')[1] ?? ''

  // The marker sits directly under the heading, before the first instruction.
  const inline = written.split('## 🧭 Conduct under the base revision')[0] ?? ''
  const globalBlock = inline.split('**GLOBAL-002 · ')[1] ?? ''

  assert.match(globalBlock.split('\n\n')[1] ?? '', /^> Under review\./u)
  assert.ok(section.length > 0)
  assert.ok(
    !section.includes('fixture-only clause added by the reviewed change'),
  )
  assert.ok(
    written.includes('fixture-only clause added by the reviewed change'),
  )
  const baseBullets = section
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('- Agents MUST') ||
        line.startsWith('- Agents SHOULD') ||
        line.startsWith('- Source-changing'),
    )

  assert.equal(baseBullets.length, baseInstructionCount)
  // One digest sentence for the whole section, not one per base policy.
  assert.equal(
    section.match(/Guidance digests are not rendered for a base text/gu)
      ?.length,
    1,
  )
})

test('--base without --target is refused with the option error code', () => {
  const root = sharedFixture()

  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'review',
        baseRef: 'HEAD~1',
        worktreeName: 'never-created',
      }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'INVALID_GOVERNANCE_CARD_OPTION' &&
      /--base requires --target/u.test(error.message),
  )
  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'review',
        targetRef: 'HEAD',
        worktreeName: 'never-created',
      }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'INVALID_GOVERNANCE_CARD_OPTION' &&
      /--target requires --base/u.test(error.message),
  )

  // The option belongs to the review mode, and that check sits one invariant
  // above the pair rule.
  assert.throws(
    () => buildGovernanceCard(root, { mode: 'pair', baseRef: 'HEAD' }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'INVALID_GOVERNANCE_CARD_OPTION' &&
      /--base applies to the review mode only/u.test(error.message),
  )
  assert.equal(existsSync(path.join(root, 'worktrees')), false)
})

test('an instrument-only policy change renders no base conduct block', () => {
  const root = createFixture()
  const policyPath = path.join(root, 'governance/policies/REVIEW-001.json')
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    instructions: string[]
  }

  policy.instructions.push('The session MUST record a fixture-only clause.')
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`)

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })

  git(['add', 'governance/policies/REVIEW-001.json'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-card.md',
    baseRef: 'HEAD~1',
    targetRef: 'HEAD',
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.doesNotMatch(written, /\*\*REVIEW-001 · base text\*\*/u)
  assert.match(written, /No conduct conflict exists between base and head/u)
  assert.match(written, /governance\/policies\/REVIEW-001\.json/u)

  // The instrument marker differs from the conduct marker and renders once.
  const instrumentMarkers = written.match(
    /> Under review by an independent reviewer\./gu,
  )

  assert.equal(instrumentMarkers?.length, 1)
  assert.doesNotMatch(written, /> Under review\. The text below/u)

  const reviewBlock = written.split('**REVIEW-001 · ')[1] ?? ''

  assert.match(
    reviewBlock.split('\n\n')[1] ?? '',
    /^> Under review by an independent reviewer\./u,
  )
})

test('a guidance-only conduct conflict names the base text command', () => {
  const root = createFixture()
  const closure = buildReviewClosure(root)
  const instrument = new Set(
    reviewMachineryConflicts(Object.keys(closure.guidance)),
  )
  const guidancePath = Object.keys(closure.guidance).find(
    (candidate) =>
      !instrument.has(candidate) && existsSync(path.join(root, candidate)),
  )

  assert.ok(
    guidancePath,
    'the reviewer card delivers at least one guidance file',
  )
  writeFileSync(
    path.join(root, guidancePath),
    `${readFileSync(path.join(root, guidancePath), 'utf8')}\nFixture-only guidance line.\n`,
  )

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })

  git(['add', guidancePath])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-card.md',
    baseRef: 'HEAD~1',
    targetRef: 'HEAD',
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.doesNotMatch(written, /No conduct conflict exists/u)
  assert.match(written, /base text not inlined/u)
  assert.match(written, /git show [0-9a-f]{12}:/u)
  assert.ok(written.includes(guidancePath))
})

/** Slugs a card line lists after its label, in order. */
function cardSlugs(written: string, label: string): string[] | null {
  const line = written
    .split('\n')
    .find((candidate) => candidate.startsWith(`- ${label}: `))

  if (line === undefined) {
    return null
  }

  return [...line.matchAll(/`([^`]+)`/gu)].map((match) => match[1])
}

test('the review card records an operator dimension selection and what it leaves out', () => {
  const root = sharedFixture()
  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-subset-card.md',
    dimensions: ['performance', 'security', 'performance'],
  })
  const defaults = defaultReviewLineup(root).map((dimension) => dimension.slug)

  assert.deepEqual(card.review_dimensions, {
    default: false,
    selected: ['security', 'performance'],
    not_run: defaults.filter((slug) => slug !== 'performance'),
    // A selected set leaves nothing to the coordinator.
    conditional: [],
    available: REVIEW_DIMENSIONS.map((dimension) => dimension.slug),
  })

  const written = readFileSync(path.join(root, card.path), 'utf8')

  // The card is the session record, so a later reader must see that the
  // review was partial and which lenses it never applied.
  assert.match(written, /^## 🎯 Review dimensions$/mu)
  assert.deepEqual(cardSlugs(written, 'Selected'), ['security', 'performance'])
  assert.deepEqual(
    cardSlugs(written, 'Not run'),
    card.review_dimensions?.not_run,
  )
  assert.equal(
    cardSlugs(written, 'Conditional, resolved by the coordinator'),
    null,
  )
})

test('a review card without a selection records the full default lineup', () => {
  const root = sharedFixture()
  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-default-card.md',
  })
  const defaults = defaultReviewLineup(root).map((dimension) => dimension.slug)

  assert.equal(card.review_dimensions?.default, true)
  assert.deepEqual(card.review_dimensions?.selected, defaults)
  assert.deepEqual(card.review_dimensions?.not_run, [])

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /^## 🎯 Review dimensions$/mu)
  assert.deepEqual(cardSlugs(written, 'Default lineup'), defaults)
  assert.deepEqual(
    cardSlugs(written, 'Conditional, resolved by the coordinator'),
    card.review_dimensions?.conditional,
  )
  assert.equal(cardSlugs(written, 'Selected'), null)
  assert.equal(cardSlugs(written, 'Not run'), null)
})

test('a target-installation review card lists an unselected conditional dimension as not run', () => {
  const root = createFixture()

  // bin/install drops the harness lineup from the staged payload, which
  // leaves `frontend` as the one dimension the coordinator resolves per run.
  rmSync(path.join(root, HARNESS_SQUAD_SKILL_PATH))
  assert.deepEqual(
    conditionalReviewDimensions(root).map((dimension) => dimension.slug),
    ['frontend'],
  )

  // Without a selection the coordinator still resolves it against the diff.
  const defaultCard = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-target-default-card.md',
  })
  const defaultWritten = readFileSync(path.join(root, defaultCard.path), 'utf8')

  assert.deepEqual(defaultCard.review_dimensions?.conditional, ['frontend'])
  assert.deepEqual(
    cardSlugs(defaultWritten, 'Conditional, resolved by the coordinator'),
    ['frontend'],
  )

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-target-card.md',
    dimensions: ['correctness'],
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  // A selected set is exact: the activation rules do not apply, so the
  // conditional dimension the operator did not name is not run, and the card
  // leaves nothing to the coordinator.
  assert.deepEqual(card.review_dimensions?.selected, ['correctness'])
  assert.deepEqual(card.review_dimensions?.conditional, [])
  assert.deepEqual(card.review_dimensions?.not_run, [
    'security',
    'architecture',
    'simplification',
    'operations',
    'frontend',
  ])
  assert.deepEqual(cardSlugs(written, 'Selected'), ['correctness'])
  assert.deepEqual(
    cardSlugs(written, 'Not run'),
    card.review_dimensions?.not_run,
  )
  assert.equal(
    cardSlugs(written, 'Conditional, resolved by the coordinator'),
    null,
  )
  assert.doesNotMatch(written, /^- Conditional/mu)
})

test('a conduct-conflict rebuild keeps the dimension selection on the card', () => {
  const root = createFixture()
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' })

  writeFileSync(path.join(root, 'src', 'feature.ts'), 'export const f = 1\n')
  git(['add', 'src/feature.ts'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  // The rebuild path resolves the review scope against --base/--target and
  // must still carry the selection it was given, or the second card would
  // silently report a full review.
  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-rebuild-card.md',
    baseRef: 'HEAD~1',
    targetRef: 'HEAD',
    dimensions: ['security'],
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.deepEqual(card.review_dimensions?.selected, ['security'])
  assert.deepEqual(cardSlugs(written, 'Selected'), ['security'])
  assert.match(written, /^## 🎯 Review dimensions$/mu)
})

test('an unknown dimension fails the review card before any side effect', () => {
  const root = createFixture()

  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'review',
        outputPath: 'runtime/inbox/review-unknown-card.md',
        dimensions: ['security', 'maintainability'],
        worktreeName: 'never-created',
      }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'UNKNOWN_REVIEW_DIMENSION' &&
      /maintainability/u.test(error.message) &&
      /Accepted dimensions:/u.test(error.message),
  )
  assert.equal(
    existsSync(path.join(root, 'runtime/inbox/review-unknown-card.md')),
    false,
  )
  assert.equal(existsSync(path.join(root, 'worktrees')), false)
})

test('a shepherd card records an operator dimension selection for every batch', () => {
  const root = sharedFixture()
  const card = buildGovernanceCard(root, {
    mode: 'shepherd',
    outputPath: 'runtime/inbox/shepherd-subset-card.md',
    dimensions: ['security'],
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.deepEqual(card.review_dimensions?.selected, ['security'])
  assert.match(written, /^## 🎯 Review dimensions$/mu)
  assert.match(written, /Every batch review runs exactly these dimensions/u)
  assert.deepEqual(cardSlugs(written, 'Selected'), ['security'])
  assert.deepEqual(
    cardSlugs(written, 'Not run'),
    card.review_dimensions?.not_run,
  )
})

test('a shepherd card without a selection leaves the per-batch scoping to the shepherd', () => {
  const root = sharedFixture()
  const card = buildGovernanceCard(root, {
    mode: 'shepherd',
    outputPath: 'runtime/inbox/shepherd-default-card.md',
  })
  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.equal(card.review_dimensions?.default, true)
  assert.match(written, /For each batch the shepherd selects/u)
  assert.doesNotMatch(written, /runs the full default lineup/u)
  assert.deepEqual(
    cardSlugs(written, 'Default lineup'),
    defaultReviewLineup(root).map((dimension) => dimension.slug),
  )
})

test('--dimensions is refused outside the review and shepherd modes', () => {
  const root = sharedFixture()

  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'pair',
        outputPath: 'runtime/inbox/pair-dimensions-card.md',
        dimensions: ['security'],
      }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'INVALID_GOVERNANCE_CARD_OPTION' &&
      /--dimensions applies to the review and shepherd modes only/u.test(
        error.message,
      ),
  )

  // An empty selection is the default and binds nothing, so it passes through.
  const card = buildGovernanceCard(root, {
    mode: 'pair',
    outputPath: 'runtime/inbox/pair-no-dimensions-card.md',
    dimensions: [],
  })

  assert.equal(card.review_dimensions, undefined)
})

test('the supervisor mode refuses a run-less card', () => {
  const root = sharedFixture()

  assert.throws(
    () => buildGovernanceCard(root, { mode: 'supervisor' }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'SUPERVISOR_CARD_REQUIRES_RUN',
  )
})

test('the trace card resolves runtime rules and binds a named worktree', () => {
  const root = createFixture()
  const card = buildGovernanceCard(root, {
    mode: 'trace',
    outputPath: 'runtime/inbox/trace-card.md',
    worktreeName: 'trace-target',
  })
  const ids = card.policies.map((policy) => policy.id)

  assert.ok(ids.includes('DELEGATE-001'))
  assert.ok(ids.includes('RUNTIME-001'))
  assert.equal(card.worktree?.name, 'trace-target')
  assert.equal(card.worktree?.path, 'worktrees/operator/trace-target')

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /Harness feature trace/u)
  assert.match(written, /\*\*DELEGATE-001 ·/u)
  assert.match(written, /\*\*RUNTIME-001 ·/u)
  assert.match(written, /MUST NOT hand-rename/u)
  assert.match(written, /## 🚧 Boundaries/u)
  assert.match(written, /## 🌳 Workspace worktree/u)
  assert.ok(written.includes('`worktrees/operator/trace-target`'))
})

test('the card-less command modes resolve their persona governance', () => {
  const root = createFixture()
  const expectations: Record<string, string[]> = {
    release: ['REPO-001', 'OPERATOR-001'],
    'write-pr': ['PR-001', 'REPO-001', 'STE-001'],
    'build-docs': ['LIBRARIAN-001', 'PRIMER-001', 'REPO-001'],
    'build-briefs': ['BRIEF-001', 'REPO-001'],
    'qa-workflow': ['DELEGATE-001'],
    'tune-harness': ['TUNE-001'],
    harden: ['DEV-001', 'BROWSER-001', 'DESIGN-001', 'DELEGATE-001'],
    polish: ['BRIEF-001', 'REPO-001', 'ENG-001'],
    research: ['STE-001', 'GLOBAL-001', 'GLOBAL-002'],
  }

  for (const [mode, expected] of Object.entries(expectations)) {
    const card = buildGovernanceCard(root, {
      mode,
      outputPath: `runtime/inbox/${mode}-card.md`,
    })
    const ids = card.policies.map((policy) => policy.id)

    for (const id of expected) {
      assert.ok(ids.includes(id), `${mode} card omits ${id}: ${ids.join(', ')}`)
    }
  }
})

test('the review card scopes the closure from the bound worktree when the main checkout sits at the base', () => {
  const root = createFixture()
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const base = git(['rev-parse', 'HEAD'])

  const policyPath = path.join(root, 'governance/policies/GLOBAL-002.json')
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    instructions: string[]
  }

  policy.instructions.push('Agents MUST record a worktree-scoped clause.')
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`)
  git(['add', 'governance/policies/GLOBAL-002.json'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  const head = git(['rev-parse', 'HEAD'])

  // The reviewing checkout stays at the base, as it does when an operator
  // reviews a branch from main. The worktree sits at the target head.
  git(['checkout', '-q', base])
  createWorktree(root, 'review-target', { from: head })

  // Without the worktree, the scope check reads the closure from the main
  // checkout, which is not the target head.
  assert.throws(
    () =>
      buildGovernanceCard(root, {
        mode: 'review',
        outputPath: 'runtime/inbox/review-card-unbound.md',
        baseRef: base,
        targetRef: head,
      }),
    (error: unknown) =>
      error instanceof PanError &&
      error.code === 'REVIEW_CLOSURE_REVISION_MISMATCH',
  )

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-card.md',
    worktreeName: 'review-target',
    baseRef: base,
    targetRef: head,
  })

  assert.equal(card.worktree?.name, 'review-target')

  const written = readFileSync(path.join(root, card.path), 'utf8')

  assert.match(written, /## 🧭 Conduct under the base revision/u)
  assert.match(written, /\*\*GLOBAL-002 · base text\*\*/u)
  assert.match(written, /## 🌳 Workspace worktree/u)

  // An explicit closure revision also unblocks the unbound form.
  const explicit = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/review-card-explicit.md',
    baseRef: base,
    targetRef: head,
    closureRevision: base,
  })

  assert.match(
    readFileSync(path.join(root, explicit.path), 'utf8'),
    /## 🧭 Conduct under the base revision/u,
  )
})

test('a target review card keeps its closure at the installation root', () => {
  const root = createFixture()
  const target = createTestTempDirectory('review-target-')
  const configPath = path.join(root, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    installation_mode?: string
    workspace_root?: string
  }

  config.installation_mode = 'detached'
  config.workspace_root = target
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

  const policyPath = path.join(target, 'governance/policies/GLOBAL-002.json')

  mkdirSync(path.dirname(policyPath), { recursive: true })
  writeFileSync(
    policyPath,
    readFileSync(
      path.join(root, 'governance/policies/GLOBAL-002.json'),
      'utf8',
    ),
  )

  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: target, encoding: 'utf8' }).trim()

  git(['init', '-q'])
  git(['add', 'governance/policies/GLOBAL-002.json'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'fixture'])

  const base = git(['rev-parse', 'HEAD'])
  const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as {
    instructions: string[]
  }

  policy.instructions.push('Agents MUST record a target-only clause.')
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`)
  git(['add', 'governance/policies/GLOBAL-002.json'])
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'change'])

  const head = git(['rev-parse', 'HEAD'])

  createWorktree(root, 'target-review', { from: head })

  const card = buildGovernanceCard(root, {
    mode: 'review',
    outputPath: 'runtime/inbox/target-review-card.md',
    worktreeName: 'target-review',
    baseRef: base,
    targetRef: head,
  })

  assert.equal(card.worktree?.name, 'target-review')
  assert.match(
    readFileSync(path.join(root, card.path), 'utf8'),
    /\*\*GLOBAL-002 · base text\*\*/u,
  )
})

test('pair and unbound card recovery reuses the exact resolved content', () => {
  const root = createFixture()

  for (const mode of ['pair', 'unbound']) {
    const first = buildGovernanceCard(root, { mode })
    const second = buildGovernanceCard(root, { mode })

    assert.equal(second.path, first.path)
    assert.match(first.path, /sessions\/\d+_[A-Z][a-z]{2}-\d{2}-\d{4}_/u)
    assert.equal(
      readFileSync(path.join(root, second.path), 'utf8'),
      first.markdown,
    )
  }
})
