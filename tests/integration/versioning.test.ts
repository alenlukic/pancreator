import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { regenerateMetadata } from '../../src/lib/release-landing/steps.js'
import {
  isSemanticVersion,
  nextSemanticVersion,
  validateReleaseMetadata,
} from '../../src/lib/versioning.js'
import { createFixture, fixtureGit } from '../fixture-template.js'

test('Semantic Versioning bump calculation returns exact next stable versions', () => {
  assert.equal(isSemanticVersion('2.0.0'), true)
  assert.equal(isSemanticVersion('2.1.0-rc.1+build.4'), true)
  assert.equal(isSemanticVersion('2.0'), false)
  assert.equal(isSemanticVersion('02.0.0'), false)

  assert.equal(nextSemanticVersion('2.7.4', 'major'), '3.0.0')
  assert.equal(nextSemanticVersion('2.7.4', 'minor'), '2.8.0')
  assert.equal(nextSemanticVersion('2.7.4', 'patch'), '2.7.5')
  assert.equal(nextSemanticVersion('invalid', 'patch'), null)
})

test('release metadata validation requires synchronized version files', () => {
  const root = createFixture()
  const version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim()

  const packagePath = path.join(root, 'package.json')
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as {
    version: string
  }

  packageJson.version = '2.0.1'
  writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`)

  const changelogPath = path.join(root, 'CHANGELOG.md')
  const changelog = readFileSync(changelogPath, 'utf8').replace(
    /^## \[[^\]]+\] - \d{4}-\d{2}-\d{2}$/mu,
    '## [999.0.0] - 2099-01-01',
  )

  writeFileSync(changelogPath, changelog)

  const embeddedPath = path.join(root, 'docs', 'embedded-installation.md')
  const embedded = readFileSync(embeddedPath, 'utf8').replace(
    /currently agree on `[^`]+`/u,
    'currently agree on `999.0.0`',
  )

  writeFileSync(embeddedPath, embedded)

  const errors = validateReleaseMetadata(root).errors.join('\n')

  assert.match(errors, /package\.json\.version MUST match VERSION/u)
  assert.match(
    errors,
    new RegExp(
      `CHANGELOG\\.md latest release MUST match VERSION \\(${version.replaceAll('.', '\\.')}\\)`,
      'u',
    ),
  )
  assert.match(
    errors,
    /docs\/embedded-installation\.md current release version MUST match VERSION/u,
  )

  writeFileSync(
    changelogPath,
    [
      '# Changelog',
      '',
      '## [999.0.0] - 2099-01-01',
      '',
      '### Changed',
      '',
      '## [1.0.0] - 2020-01-01',
      '',
      '### Changed',
      '',
      '- Seed the only populated release section.',
      '',
    ].join('\n'),
  )

  const emptyReleaseErrors = validateReleaseMetadata(root).errors.join('\n')

  assert.match(
    emptyReleaseErrors,
    /CHANGELOG\.md release '999\.0\.0' MUST contain at least one entry/u,
  )
  assert.doesNotMatch(
    emptyReleaseErrors,
    /CHANGELOG\.md release '1\.0\.0' MUST contain at least one entry/u,
  )
})

test('release metadata regeneration consolidates malformed historical groups without losing notes', () => {
  const root = createFixture()
  const version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim()
  const next = nextSemanticVersion(version, 'patch')
  assert.ok(next)
  const tip = fixtureGit(['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()

  const changelogPath = path.join(root, 'CHANGELOG.md')

  const clean = `## [${version}] - 2026-09-26\n\n### Fixed\n\n- Existing release stays intact.\n\n`
  const malformed = `## [0.0.1] - 2020-01-01\n\nHistorical introduction.\n\n### Added\n\n- First addition.\n  - Nested detail.\n\n### Changed\n\n- Change.\n\n### Added\n\n- Second addition.\n\n`
  const expected = `## [0.0.1] - 2020-01-01\n\nHistorical introduction.\n\n### Changed\n\n- Change.\n\n### Added\n\n- First addition.\n  - Nested detail.\n\n- Second addition.\n\n`
  const historical = `# Changelog\n\n${clean}${malformed}`
  writeFileSync(changelogPath, historical)
  assert.match(
    validateReleaseMetadata(root).errors.join('\n'),
    /0\.0\.1.*groups MUST follow/u,
  )

  const candidateNotes = '### Fixed\n\n- Current release.'
  regenerateMetadata(root, root, tip, next, candidateNotes, historical)
  const result = readFileSync(changelogPath, 'utf8')
  assert.ok(result.endsWith(clean + expected), result)
  assert.ok(result.includes(candidateNotes))
  assert.deepEqual(validateReleaseMetadata(root).errors, [])

  // A malformed new entry and unknown historical groups remain invalid.
  regenerateMetadata(
    root,
    root,
    tip,
    next,
    '### Added\n\n- A.\n\n### Added\n\n- B.',
    historical.replace('### Changed', '### Unsupported'),
  )
  const errors = validateReleaseMetadata(root).errors.join('\n')
  assert.ok(errors.includes(`release '${next}' groups MUST follow`))
  assert.match(errors, /0\.0\.1.*unsupported group 'Unsupported'/u)
})
