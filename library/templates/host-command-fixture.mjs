/**
 * POSIX reference for target-owned tests. Adapt in the target's test language.
 * This controls executable lookup for trusted test subjects. Intercept absolute
 * paths, shell startup files and service APIs separately before using it.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

/**
 * scratch is a test-owned directory cleaned by the caller. Each invocation
 * gets a new tree so a previous build cannot supply a missing output.
 * doubles maps bare executable names to POSIX shell bodies. The command
 * inventory comes from the interface under test, independently of the doubles.
 */
export function runHostFixture({
  scratch,
  commands,
  doubles,
  script,
  outputs,
}) {
  const root = mkdtempSync(path.join(realpathSync(scratch), 'fixture-'))
  const bin = path.join(root, 'bin')
  const work = path.join(root, 'work')
  assert.ok(!bin.includes(path.delimiter), 'Fixture PATH must be one directory')
  mkdirSync(bin)
  mkdirSync(work)

  for (const name of commands) {
    assert.match(name, /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/u)
    assert.ok(
      Object.hasOwn(doubles, name) &&
        typeof doubles[name] === 'string' &&
        doubles[name].trim(),
      `Missing double for ${name}`,
    )
    writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\nset -eu\n${doubles[name]}\n`,
      {
        flag: 'wx',
        mode: 0o700,
      },
    )
  }

  const result = spawnSync('/bin/sh', ['-eu', '-c', script], {
    cwd: work,
    env: { PATH: bin, HOME: root, TMPDIR: root },
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  if (result.error) {
    throw result.error
  }

  assert.equal(result.status, 0, result.stderr)

  for (const [file, expected] of Object.entries(outputs)) {
    const actual = realpathSync(path.resolve(work, file))
    assert.ok(actual.startsWith(work + path.sep), 'Output outside fixture')
    assert.equal(readFileSync(actual, 'utf8'), expected, file)
  }
  return result.stdout
}
