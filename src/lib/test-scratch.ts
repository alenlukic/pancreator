/**
 * Where one checkout's test scratch lives.
 *
 * `bin/run-tests` runs this file as a script and every test file imports it
 * through `tests/temp.ts`, so it imports no harness module: anything it
 * imported would join the import closure of every test and widen each
 * impacted selection to the whole suite.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Checkout-relative scratch root used when no scratch root is configured. */
export const DEFAULT_TEST_SCRATCH_PATH = path.join(
  'runtime',
  'tmp',
  'tests.noindex',
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The problem with a `test_scratch` block, or null when it is absent or valid.
 * `root: null` is valid so an override can restore the default.
 */
export function testScratchDeclarationError(value: unknown): string | null {
  if (value === undefined) {
    return null
  }

  if (!isRecord(value)) {
    return 'test_scratch MUST be an object when present.'
  }

  const root = value.root

  if (
    root === undefined ||
    root === null ||
    (typeof root === 'string' && root.trim().length > 0)
  ) {
    return null
  }

  return 'test_scratch.root MUST be a non-empty path or null.'
}

function declaredScratchRoot(checkout: string): string | null {
  let block: unknown
  let source = 'config_overrides.json'
  const configFiles = [
    existsSync(path.join(checkout, 'config.json'))
      ? 'config.json'
      : 'project.json',
    existsSync(path.join(checkout, 'config_overrides.json'))
      ? 'config_overrides.json'
      : 'config.local.json',
  ]

  for (const name of configFiles) {
    const file = path.join(checkout, name)

    if (!existsSync(file)) {
      continue
    }

    const config = JSON.parse(readFileSync(file, 'utf8')) as unknown

    if (!isRecord(config) || !('test_scratch' in config)) {
      continue
    }

    block =
      isRecord(block) && isRecord(config.test_scratch)
        ? { ...block, ...config.test_scratch }
        : config.test_scratch
    source = name
  }

  const error = testScratchDeclarationError(block)

  if (error) {
    throw new Error(`${source}: ${error}`)
  }

  return isRecord(block)
    ? ((block.root as string | null | undefined) ?? null)
    : null
}

function expandHome(value: string, home: string): string {
  if (value === '~') {
    return home
  }

  return value.startsWith('~/') ? path.join(home, value.slice(2)) : value
}

function checkoutIdentity(checkout: string): string {
  let resolved = path.resolve(checkout)

  try {
    resolved = realpathSync(resolved)
  } catch {
    // A checkout that does not exist yet still names one stable directory.
  }

  return createHash('sha256').update(resolved).digest('hex').slice(0, 12)
}

/**
 * The scratch root for `checkout`.
 *
 * Worktrees can inherit `test_scratch.root` from the local overrides.
 * Each checkout gets its own child named by its path, so worktrees never share
 * a run directory, a duration record, or a sweep. The child keeps the
 * `.noindex` suffix that keeps fixtures out of Spotlight.
 */
export function testScratchRoot(checkout: string, home = homedir()): string {
  const declared = declaredScratchRoot(checkout)

  if (declared === null) {
    return path.join(checkout, DEFAULT_TEST_SCRATCH_PATH)
  }

  const base = path.resolve(checkout, expandHome(declared.trim(), home))
  const name = path.basename(path.resolve(checkout))

  return path.join(base, `${name}-${checkoutIdentity(checkout)}.noindex`)
}

function main(): void {
  const checkout = process.argv[2]

  if (!checkout) {
    process.stderr.write('usage: test-scratch.js <checkout-root>\n')
    process.exitCode = 1
    return
  }

  try {
    process.stdout.write(testScratchRoot(checkout))
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exitCode = 1
  }
}

function invokedAsScript(): boolean {
  if (process.env.NODE_TEST_CONTEXT !== undefined && process.argv.length <= 2) {
    return false
  }

  const argvPath = process.argv[1]

  if (argvPath === undefined) {
    return false
  }

  try {
    return realpathSync(argvPath) === fileURLToPath(import.meta.url)
  } catch {
    // A worker eval sets argv[1] to a non-path token such as `[worker eval]`.
    return false
  }
}

if (invokedAsScript()) {
  main()
}
