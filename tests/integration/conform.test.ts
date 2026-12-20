import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { createFixture } from '../fixture-template.js'
import { PanError } from '../../src/lib/errors.js'
import {
  checkpointConformArtifacts,
  CONFORM_CACHE_RELATIVE_PATH,
  scanConformArtifacts,
} from '../../src/lib/conform.js'
import { createTestTempDirectory } from '../temp.js'

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = path.join(root, relativePath)

  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
}

const INSTRUCTION_SURFACES = [
  'AGENTS.md',
  'governance/criteria',
  'governance/policies',
  'library/cursor/commands',
  'library/cursor/rules',
  'library/personas',
  'library/skills',
]

/**
 * Drop the instruction surfaces a fixture inherits from this checkout.
 *
 * A fixture clones the real `governance/` and `library/` trees, so those
 * hundreds of files would dominate every selection the operator-artifact
 * tests assert. The instruction-surface tests below write their own files.
 */
function clearInstructionSurfaces(root: string): void {
  for (const relative of INSTRUCTION_SURFACES) {
    rmSync(path.join(root, relative), { force: true, recursive: true })
  }

  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'remove inherited instruction surfaces'])
}

function policy(instructions: unknown[]): string {
  return `${JSON.stringify({ id: 'EXAMPLE-001', instructions }, null, 2)}\n`
}

test('scan includes runtime artifacts on first run', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md'])
  git(root, ['commit', '-qm', 'pin changelog'])

  write(
    root,
    'runtime/pr-descriptions/example.md',
    '# PR\n\nRun this command.\n',
  )
  write(
    root,
    'runtime/logs/workflows/scan-fixture/operator/brief.html',
    '<html><body><p>Run this command.</p></body></html>\n',
  )
  // A research document is editable; a file nested below the flat directory
  // is not part of the set.
  write(
    root,
    'runtime/research/2026-09-16T00-00-00Z-research-memo-example.md',
    '# Research memo: example\n\nRun this command.\n',
  )
  write(root, 'runtime/research/nested/ignored.md', '# Ignored\n')

  const result = scanConformArtifacts(root, { workspace_root: root })

  assert.equal(result.status, 'passed')
  assert.deepEqual(
    result.files.map((file) => file.relative_path),
    [
      'runtime/logs/workflows/scan-fixture/operator/brief.html',
      'runtime/pr-descriptions/example.md',
      'runtime/research/2026-09-16T00-00-00Z-research-memo-example.md',
      'CHANGELOG.md',
    ],
  )
  assert.equal(result.summary.editable_files, 2)
  assert.equal(result.summary.report_only_files, 2)
  assert.ok(
    result.files.find((file) =>
      file.relative_path.startsWith('runtime/research/'),
    )?.editable,
  )
})

test('the first scan selects the committed eligible set, not only the dirty tree', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  // A repository with no checkpoint has no baseline to diff against. The bare
  // scan must still see this committed file, because `conform checkpoint`
  // inspects it and blocks on what a hidden scan never reported.
  write(root, 'CHANGELOG.md', "# Changelog\n\nDon't do this.\n")
  write(root, 'docs/issues/committed.md', "# Issue\n\nDon't do this.\n")
  git(root, ['add', 'CHANGELOG.md', 'docs/issues/committed.md'])
  git(root, ['commit', '-qm', 'pin operator prose'])

  const bare = scanConformArtifacts(root, { workspace_root: root })
  const all = scanConformArtifacts(root, { workspace_root: root, all: true })

  assert.equal(bare.checkpoint_head, null)
  assert.equal(bare.base, bare.head)
  assert.deepEqual(
    bare.files.map((file) => file.relative_path).sort(),
    all.files.map((file) => file.relative_path).sort(),
    'the first scan and --all agree on their input set',
  )

  const changelog = bare.files.find(
    (file) => file.relative_path === 'CHANGELOG.md',
  )
  const issue = bare.files.find(
    (file) => file.relative_path === 'docs/issues/committed.md',
  )

  assert.ok(changelog, 'the bare scan selects the committed CHANGELOG.md')
  assert.ok(changelog.issues.length > 0)
  assert.ok(issue)
  assert.ok(issue.issues.length > 0)

  // Release history is reported, never repaired, so its issues do not fail the
  // scan and do not block the checkpoint.
  assert.equal(changelog.editable, false)
  assert.equal(issue.editable, true)
  assert.equal(bare.status, 'failed')
  assert.equal(bare.summary.editable_issue_files, 1)
})

test('conform resolves tracked surfaces from selected worktree', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)
  write(root, 'library/personas/coder.md', '# Coder\n\nRun the command.\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'pin conform surfaces'])

  const parent = createTestTempDirectory('conform-worktree-')
  const worktree = path.join(parent, 'candidate')

  git(root, ['worktree', 'add', '-q', '-b', 'conform-candidate', worktree])

  try {
    write(
      worktree,
      'library/personas/coder.md',
      "# Coder\n\nDon't use a contraction.\n",
    )
    write(
      root,
      'runtime/research/60000_Jan-01-1200_runtime.md',
      "# Runtime\n\nDon't use a contraction.\n",
    )

    const selected = scanConformArtifacts(root, {
      workspace_root: worktree,
      all: true,
    })
    const coder = selected.files.find(
      (entry) => entry.relative_path === 'library/personas/coder.md',
    )
    const runtime = selected.files.find((entry) =>
      entry.relative_path.startsWith('runtime/research/'),
    )

    assert.equal(coder?.root, 'workspace')
    assert.equal(
      coder?.absolute_path,
      path.join(worktree, 'library/personas/coder.md'),
    )
    assert.ok((coder?.issues.length ?? 0) > 0)
    assert.equal(runtime, undefined)
    assert.notEqual(
      selected.checkpoint_path,
      scanConformArtifacts(root, { workspace_root: root }).checkpoint_path,
    )

    const main = scanConformArtifacts(root, {
      workspace_root: root,
      all: true,
    })

    assert.equal(
      main.files.find(
        (entry) => entry.relative_path === 'library/personas/coder.md',
      )?.issues.length,
      0,
    )
  } finally {
    git(root, ['worktree', 'remove', '--force', worktree])
    git(root, ['branch', '-D', 'conform-candidate'])
  }
})

test('an embedded install scans harness intake and never target-tracked prose', () => {
  const harness = createFixture()
  const target = createFixture()

  // The target keeps its own instruction surfaces. No target path is editable,
  // so none of them may reach the scan.
  clearInstructionSurfaces(harness)

  const configPath = path.join(harness, 'config.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >

  config.installation_mode = 'embedded'
  config.workspace_root = target
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

  write(harness, 'docs/issues/harness-owned.md', "# Issue\n\nDon't do this.\n")
  write(target, 'docs/issues/target-owned.md', "# Issue\n\nDon't do this.\n")
  write(target, 'CHANGELOG.md', "# Changelog\n\nDon't do this.\n")
  git(target, ['add', '.'])
  git(target, ['commit', '-qm', 'target prose'])

  const result = scanConformArtifacts(harness, { workspace_root: target })

  assert.deepEqual(
    result.files.map((file) => file.relative_path),
    ['docs/issues/harness-owned.md'],
  )
  assert.equal(result.files[0]?.root, 'runtime')
  assert.equal(
    result.files[0]?.absolute_path,
    path.join(harness, 'docs/issues/harness-owned.md'),
  )
  assert.equal(result.summary.editable_files, 1)
  assert.equal(result.summary.report_only_files, 0)
})

test('checkpoint blocks editable issues but permits report-only HTML issues', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md'])
  git(root, ['commit', '-qm', 'pin changelog'])

  write(
    root,
    'runtime/pr-descriptions/example.md',
    '# PR\n\nRun this command.\n',
  )
  write(
    root,
    'runtime/logs/workflows/scan-fixture/operator/brief.html',
    "<html><body><p>Don't do this.</p></body></html>\n",
  )

  const reportOnlyScan = scanConformArtifacts(root, { workspace_root: root })

  assert.equal(reportOnlyScan.status, 'passed')
  assert.equal(reportOnlyScan.summary.editable_issue_files, 0)
  assert.ok(reportOnlyScan.summary.report_only_issue_files > 0)

  const reportOnly = checkpointConformArtifacts(root, { workspace_root: root })

  assert.equal(reportOnly.status, 'passed')
  assert.equal(reportOnly.wrote_checkpoint, true)
  assert.ok(reportOnly.summary.report_only_issue_files > 0)

  write(root, 'runtime/pr-descriptions/example.md', "# PR\n\nDon't do this.\n")

  const blocked = checkpointConformArtifacts(root, { workspace_root: root })

  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.wrote_checkpoint, false)
})

test('--since selects tracked changes and invalid refs are refused', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  write(root, 'docs/issues/one.md', '# Issue\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md', 'docs/issues/one.md'])
  git(root, ['commit', '-qm', 'initial prose'])

  const base = git(root, ['rev-parse', 'HEAD'])

  write(root, 'docs/issues/one.md', '# Issue\n\nRun this command again.\n')
  git(root, ['add', 'docs/issues/one.md'])
  git(root, ['commit', '-qm', 'change issue'])

  const result = scanConformArtifacts(root, {
    workspace_root: root,
    since_ref: base,
  })

  assert.equal(result.status, 'passed')
  assert.deepEqual(
    result.files.map((file) => file.relative_path),
    ['docs/issues/one.md'],
  )

  assert.throws(
    () =>
      scanConformArtifacts(root, {
        workspace_root: root,
        since_ref: 'not-a-real-ref',
      }),
    (error: unknown) =>
      error instanceof PanError && error.code === 'INVALID_ARGUMENT',
  )
})

test('checkpoint accepts lone --since and both verbs reject combined overrides', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md'])
  git(root, ['commit', '-qm', 'initial prose'])

  const base = git(root, ['rev-parse', 'HEAD'])

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command again.\n')
  git(root, ['add', 'CHANGELOG.md'])
  git(root, ['commit', '-qm', 'change prose'])

  const checkpoint = checkpointConformArtifacts(root, {
    workspace_root: root,
    since_ref: base,
  })

  assert.equal(checkpoint.status, 'passed')
  assert.equal(checkpoint.wrote_checkpoint, true)

  for (const operation of [scanConformArtifacts, checkpointConformArtifacts]) {
    assert.throws(
      () =>
        operation(root, {
          workspace_root: root,
          since_ref: base,
          all: true,
        }),
      (error: unknown) =>
        error instanceof PanError &&
        error.code === 'INVALID_ARGUMENT' &&
        error.message === '--since and --all cannot be used together.',
    )
  }
})

test('scan selects dirty, untracked, and deleted files and --all adds unchanged files', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  write(root, 'docs/issues/dirty.md', '# Dirty\n\nRun this command.\n')
  write(root, 'docs/issues/deleted.md', '# Deleted\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md', 'docs/issues'])
  git(root, ['commit', '-qm', 'initial prose'])

  const checkpoint = checkpointConformArtifacts(root, { workspace_root: root })

  assert.ok(
    readFileSync(path.join(root, CONFORM_CACHE_RELATIVE_PATH), 'utf8').includes(
      '"schema_version": 1',
    ),
  )

  // Nothing changed since the checkpoint, so the bare scan selects nothing.
  const clean = scanConformArtifacts(root, { workspace_root: root })

  assert.equal(checkpoint.wrote_checkpoint, true)
  assert.equal(clean.status, 'passed')
  assert.deepEqual(clean.files, [])

  write(root, 'docs/issues/dirty.md', '# Dirty\n\nRun this command again.\n')
  write(root, 'docs/issues/untracked.md', '# Untracked\n\nRun this command.\n')
  git(root, ['rm', '-q', 'docs/issues/deleted.md'])

  const changed = scanConformArtifacts(root, { workspace_root: root })

  assert.deepEqual(
    changed.files.map((file) => [file.relative_path, file.status]),
    [
      ['docs/issues/deleted.md', 'deleted'],
      ['docs/issues/dirty.md', 'changed'],
      ['docs/issues/untracked.md', 'changed'],
    ],
  )

  const all = scanConformArtifacts(root, {
    workspace_root: root,
    all: true,
  })

  assert.deepEqual(
    all.files.map((file) => [file.relative_path, file.status]),
    [
      ['CHANGELOG.md', 'unchanged'],
      ['docs/issues/dirty.md', 'changed'],
      ['docs/issues/untracked.md', 'changed'],
    ],
  )
})

test('--all omits an absent CHANGELOG.md', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  git(root, ['rm', '-q', 'CHANGELOG.md'])
  write(root, 'docs/issues/one.md', '# Issue\n\nRun this command.\n')
  git(root, ['add', 'docs/issues/one.md'])
  git(root, ['commit', '-qm', 'remove changelog'])

  const result = scanConformArtifacts(root, {
    workspace_root: root,
    all: true,
  })

  assert.deepEqual(
    result.files.map((file) => file.relative_path),
    ['docs/issues/one.md'],
  )
  assert.equal(result.summary.deleted_files, 0)
})

test('a workspace-only pass ignores runtime issues and its checkpoint keeps prior runtime entries', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md'])
  git(root, ['commit', '-qm', 'pin changelog'])
  write(root, 'runtime/research/clean.md', '# Memo\n\nRun this command.\n')
  checkpointConformArtifacts(root, { workspace_root: root })
  write(
    root,
    'runtime/research/unclean.md',
    '# Memo\n\nThe job runs daily; it repairs files.\n',
  )

  assert.equal(
    checkpointConformArtifacts(root, { workspace_root: root }).status,
    'blocked',
  )

  const scan = scanConformArtifacts(root, {
    workspace_root: root,
    all: true,
    workspace_only: true,
  })

  assert.equal(scan.status, 'passed')
  assert.deepEqual(
    scan.files.map((file) => file.key),
    ['workspace:CHANGELOG.md'],
  )

  const checkpoint = checkpointConformArtifacts(root, {
    workspace_root: root,
    workspace_only: true,
  })
  const saved = JSON.parse(
    readFileSync(path.join(root, CONFORM_CACHE_RELATIVE_PATH), 'utf8'),
  ) as { files: Record<string, unknown> }

  assert.equal(checkpoint.status, 'passed')
  assert.deepEqual(Object.keys(saved.files).sort(), [
    'runtime:runtime/research/clean.md',
    'workspace:CHANGELOG.md',
  ])
})

test('checkpoint replacement drops entries for deleted files', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'CHANGELOG.md', '# Changelog\n\nRun this command.\n')
  write(root, 'docs/issues/one.md', '# Issue\n\nRun this command.\n')
  git(root, ['add', 'CHANGELOG.md', 'docs/issues/one.md'])
  git(root, ['commit', '-qm', 'initial prose'])

  checkpointConformArtifacts(root, { workspace_root: root })
  git(root, ['rm', '-q', 'docs/issues/one.md'])

  const replacement = checkpointConformArtifacts(root, {
    workspace_root: root,
  })

  assert.equal(replacement.status, 'passed')
  assert.equal(replacement.summary.checkpoint_entries, 1)

  const saved = JSON.parse(
    readFileSync(path.join(root, CONFORM_CACHE_RELATIVE_PATH), 'utf8'),
  ) as { files: Record<string, unknown> }

  assert.deepEqual(Object.keys(saved.files), ['workspace:CHANGELOG.md'])
})

test('scan selects the harness instruction surfaces as editable files', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)

  write(root, 'AGENTS.md', '# Card\n\nRun this command.\n')
  write(root, 'governance/criteria/index.md', '# Criteria\n\nRun this.\n')
  write(root, 'governance/policies/EXAMPLE-001.json', policy(['Run this.']))
  write(root, 'library/personas/coder.md', '# Coder\n\nRun this.\n')
  write(root, 'library/skills/spotfix.md', '# Spotfix\n\nRun this.\n')
  write(root, 'library/cursor/commands/pan-x.md', 'Run this command.\n')
  write(root, 'library/cursor/rules/pan-x.mdc', 'Run this command.\n')
  // A handbook is guidance, a nested file is outside the flat directory, and
  // a registry is not instruction text.
  write(root, 'governance/handbooks/eng/x.md', "# X\n\nDon't do this.\n")
  write(root, 'library/personas/nested/x.md', "# X\n\nDon't do this.\n")
  write(root, 'governance/registries/x.json', policy(["Don't do this."]))

  const result = scanConformArtifacts(root, { workspace_root: root })

  assert.deepEqual(
    result.files
      .filter((file) => file.relative_path !== 'CHANGELOG.md')
      .map((file) => file.relative_path),
    [
      'AGENTS.md',
      'governance/criteria/index.md',
      'governance/policies/EXAMPLE-001.json',
      'library/cursor/commands/pan-x.md',
      'library/cursor/rules/pan-x.mdc',
      'library/personas/coder.md',
      'library/skills/spotfix.md',
    ],
  )

  for (const file of result.files) {
    if (file.relative_path === 'CHANGELOG.md') {
      continue
    }

    assert.equal(file.root, 'workspace', file.relative_path)
    assert.equal(file.editable, true, file.relative_path)
    assert.deepEqual(file.issues, [], file.relative_path)
  }
})

test('an instruction surface fails the scan and blocks the checkpoint', () => {
  const root = createFixture()

  clearInstructionSurfaces(root)
  write(
    root,
    'governance/policies/EXAMPLE-001.json',
    policy(['Run this.', { text: "Don't do this.", audience: ['agent'] }]),
  )

  const scan = scanConformArtifacts(root, { workspace_root: root })
  const file = scan.files.find(
    (entry) => entry.relative_path === 'governance/policies/EXAMPLE-001.json',
  )

  assert.equal(scan.status, 'failed')
  assert.equal(scan.summary.editable_issue_files, 1)
  assert.ok(file)
  assert.deepEqual(
    file.issues.map((issue) => issue.code),
    ['ste.contraction'],
    'the check reads the text of an audience-tagged entry',
  )

  const blocked = checkpointConformArtifacts(root, { workspace_root: root })

  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.wrote_checkpoint, false)

  write(root, 'governance/policies/EXAMPLE-001.json', policy(['Run this.']))

  const repaired = checkpointConformArtifacts(root, { workspace_root: root })

  assert.equal(repaired.status, 'passed')
  assert.equal(repaired.wrote_checkpoint, true)
})
