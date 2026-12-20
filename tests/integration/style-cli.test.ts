import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { STYLE_CACHE_RELATIVE_PATH } from '../../src/lib/code-style.js'
import { createWorktree } from '../../src/lib/worktrees.js'
import { createStyleFixture as createFixture } from './style-fixture.js'

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function write(root: string, relativePath: string, content: string): void {
  const absolute = path.join(root, relativePath)

  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
}

function runStyle(root: string, args: string[], env = process.env) {
  return spawnSync(
    process.execPath,
    [
      '--no-warnings',
      path.join(process.cwd(), 'dist', 'src', 'cli.js'),
      'style',
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env,
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  )
}

test('CLI prints --json scan output and exits non-zero on issues', () => {
  const root = createFixture()

  write(root, 'src/module.ts', 'export const total: any = 1\n')
  git(root, ['add', 'src/module.ts'])
  git(root, ['commit', '-qm', 'add dirty source'])

  const result = runStyle(root, ['scan', '--json'])

  assert.equal(result.status, 1)

  const parsed = JSON.parse(result.stdout) as {
    schema_version: number
    status: string
    languages: string[]
    summary: { editable_issue_files: number }
  }

  assert.equal(parsed.schema_version, 1)
  assert.equal(parsed.status, 'failed')
  assert.ok(parsed.languages.includes('typescript'))
  assert.ok(parsed.summary.editable_issue_files > 0)

  // Scan writes nothing, so the checkpoint branch runs on the same clone.
  const checkpoint = runStyle(root, ['checkpoint', '--json'])

  assert.equal(checkpoint.status, 1)

  const blocked = JSON.parse(checkpoint.stdout) as {
    schema_version: number
    status: string
    wrote_checkpoint: boolean
  }

  assert.equal(blocked.schema_version, 1)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.wrote_checkpoint, false)
})

test('CLI text output labels the selected file count and passes when clean', () => {
  const root = createFixture()

  write(root, 'src/module.ts', 'export const total = 1\n')
  git(root, ['add', 'src/module.ts'])
  git(root, ['commit', '-qm', 'add clean source'])

  const result = runStyle(root, ['scan', '--all'])

  assert.equal(result.status, 0)
  assert.match(result.stdout, /^Style scan: passed$/mu)
  assert.match(result.stdout, /^Languages: .+$/mu)
  assert.match(result.stdout, /^Files: 1$/mu)
  assert.match(result.stdout, /^- editable: src\/module\.ts — 0 issues$/mu)
})

test('CLI forwards a selected worktree to the scanned workspace', () => {
  const root = createFixture()

  write(root, 'src/module.ts', 'export const total = 1\n')
  git(root, ['add', 'src/module.ts'])
  git(root, ['commit', '-qm', 'add clean source'])

  const missing = runStyle(root, [
    'scan',
    '--worktree',
    'style-probe',
    '--json',
  ])

  assert.notEqual(missing.status, 0)
  createWorktree(root, 'style-probe')

  const result = runStyle(root, ['scan', '--worktree', 'style-probe', '--json'])

  assert.equal(result.status, 0, result.stderr)

  const parsed = JSON.parse(result.stdout) as { workspace_root: string }

  assert.match(parsed.workspace_root, /style-probe$/u)

  const repair = runStyle(root, ['repair', '--worktree', 'style-probe'])
  assert.equal(repair.status, 0, repair.stderr)
  assert.match(repair.stdout, /No checkpoint written/u)
})

test('CLI repair on a clean tree skips the agent and leaves no checkpoint', () => {
  const root = createFixture()

  write(root, 'src/module.ts', 'export const total = 1\n')
  git(root, ['add', 'src/module.ts'])
  git(root, ['commit', '-qm', 'add clean source'])

  const result = runStyle(root, ['repair', '--json'])

  assert.equal(result.status, 0, result.stderr)

  const parsed = JSON.parse(result.stdout) as {
    launched_agent: boolean
    status: string
    checkpoint: unknown
  }

  assert.equal(parsed.launched_agent, false)
  assert.equal(parsed.status, 'passed')
  assert.equal(parsed.checkpoint, null)
  assert.equal(existsSync(path.join(root, STYLE_CACHE_RELATIVE_PATH)), false)
})

test('a preview scan leaves issues for repair and only verified repairs advance the checkpoint', () => {
  const root = createFixture()
  write(root, 'src/clean.ts', 'export const clean = 1\n')
  write(root, 'src/needs-repair.ts', 'export const total = 1\n')
  git(root, ['add', 'src'])
  git(root, ['commit', '-qm', 'add source samples'])

  const checkpoint = runStyle(root, ['checkpoint', '--json'])
  assert.equal(checkpoint.status, 0, checkpoint.stderr)
  const checkpointPath = path.join(root, STYLE_CACHE_RELATIVE_PATH)
  const previousCheckpoint = readFileSync(checkpointPath, 'utf8')
  write(root, 'src/needs-repair.ts', 'export const total: any = 2\n')

  const scan = runStyle(root, ['scan', '--issues-only', '--json'])
  assert.equal(scan.status, 1, scan.stderr)
  const findings = JSON.parse(scan.stdout)
  assert.equal(findings.summary.files, 1)
  assert.deepEqual(
    findings.files.map((file: { relative_path: string }) => file.relative_path),
    ['src/needs-repair.ts'],
  )
  assert.equal(readFileSync(checkpointPath, 'utf8'), previousCheckpoint)

  const agent = path.join(root, 'runtime', 'fake-cursor.cjs')
  writeFileSync(
    agent,
    `#!${process.execPath}
const fs = require('node:fs')
const prompt = fs.readFileSync(0, 'utf8')
const report = /The issue list is at (.+?)\\. Read it/.exec(prompt)[1]
const [file, ...extra] = JSON.parse(fs.readFileSync(report, 'utf8'))
if (extra.length || !file.absolute_path.endsWith('/src/needs-repair.ts') || !file.issues.some(issue => issue.line === 1)) {
  process.exit(2)
}
fs.writeFileSync('agent-request.json', JSON.stringify({ prompt, report }))
if (!process.env.PAN_TEST_CURSOR_SKIP_EDIT) {
  fs.writeFileSync(file.absolute_path, 'export const total = 2\\n')
}
process.stdout.write('Cursor summary must stay outside the CLI JSON')
`,
    { mode: 0o700 },
  )

  const env = {
    ...process.env,
    PANCREATOR_CURSOR_AGENT_BIN: agent,
    CURSOR_API_KEY: 'test-key',
  }
  const incomplete = runStyle(root, ['repair', '--json'], {
    ...env,
    PAN_TEST_CURSOR_SKIP_EDIT: '1',
  })
  assert.equal(incomplete.status, 1, incomplete.stderr)
  assert.equal(JSON.parse(incomplete.stdout).checkpoint.status, 'blocked')
  assert.equal(readFileSync(checkpointPath, 'utf8'), previousCheckpoint)

  const repair = runStyle(root, ['repair', '--json'], env)
  assert.equal(repair.status, 0, repair.stderr)
  const result = JSON.parse(repair.stdout)
  assert.equal(result.launched_agent, true)
  assert.equal(result.checkpoint.wrote_checkpoint, true)
  assert.deepEqual(result.checkpoint.files, [])
  const request = JSON.parse(
    readFileSync(path.join(root, 'agent-request.json'), 'utf8'),
  )
  assert.doesNotMatch(
    request.prompt,
    /clean\.ts|needs-repair\.ts|style scan|style checkpoint/u,
  )
  assert.equal(existsSync(request.report), false)
  const repairedCheckpoint = readFileSync(checkpointPath, 'utf8')
  assert.notEqual(repairedCheckpoint, previousCheckpoint)

  const noOp = runStyle(root, ['repair', '--json'], {
    ...env,
    PAN_TEST_CURSOR_SKIP_EDIT: '1',
  })
  assert.equal(noOp.status, 0, noOp.stderr)
  assert.equal(JSON.parse(noOp.stdout).checkpoint, null)
  assert.equal(JSON.parse(noOp.stdout).launched_agent, false)
  assert.equal(readFileSync(checkpointPath, 'utf8'), repairedCheckpoint)
})

test('CLI refuses a combined selection and an unknown subcommand', () => {
  const root = createFixture()
  const combined = runStyle(root, ['scan', '--all', '--since', 'HEAD'])
  const unknown = runStyle(root, ['inspect'])

  assert.equal(combined.status, 1)
  assert.match(combined.stderr, /--since and --all cannot be used together/u)
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /Unknown style subcommand: inspect/u)
})
