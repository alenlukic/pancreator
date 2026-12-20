import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  cursorAuthenticationReadiness,
  probeCursorModels,
  probeCursorModelSpec,
  probeCursorModelSpecAsync,
  probeEnvironment,
  resetCursorAgentCapabilities,
} from '../../src/lib/executors/cursor-probe.js'
import { createTestTempDirectory } from '../fixture-template.js'

const SECRET = 'sk-cursor-super-secret-value'

function makeRoot(): string {
  return createTestTempDirectory('probe-env-')
}

/** Make an embedded harness at `<target>/.pancreator`, below the target. */
function makeEmbeddedInstallation(): { target: string; harness: string } {
  const target = makeRoot()

  const harness = path.join(target, '.pancreator')

  mkdirSync(harness, { recursive: true })
  writeFileSync(
    path.join(harness, 'config.json'),
    `${JSON.stringify({
      schema_version: 1,
      workspace_root: '..',
      state_root: 'runtime',
      installation_mode: 'embedded',
    })}\n`,
  )

  return { target, harness }
}

function countNumbers(value: unknown): number {
  if (typeof value === 'number') {
    return 1
  }

  if (Array.isArray(value)) {
    return value.reduce<number>((total, item) => total + countNumbers(item), 0)
  }

  if (value !== null && typeof value === 'object') {
    return Object.values(value).reduce<number>(
      (total, item) => total + countNumbers(item),
      0,
    )
  }

  return 0
}

function withCursorApiKey<T>(value: string | undefined, run: () => T): T {
  const original = process.env.CURSOR_API_KEY

  if (value === undefined) {
    delete process.env.CURSOR_API_KEY
  } else {
    process.env.CURSOR_API_KEY = value
  }

  try {
    return run()
  } finally {
    if (original === undefined) {
      delete process.env.CURSOR_API_KEY
    } else {
      process.env.CURSOR_API_KEY = original
    }
  }
}

test('the repository .env supplies the probe credential when the process lacks it', () => {
  const root = makeRoot()

  writeFileSync(
    path.join(root, '.env'),
    'CURSOR_API_KEY=key-from-dotenv\nOTHER_SECRET=must-not-leak\n',
  )

  withCursorApiKey(undefined, () => {
    const env = probeEnvironment(root)

    assert.ok(env)
    assert.equal(env.CURSOR_API_KEY, 'key-from-dotenv')
    // The loader must not mutate the parent process environment.
    assert.equal(process.env.CURSOR_API_KEY, undefined)
  })
})

/**
 * Put a fake `cursor-agent` on PATH for the duration of `run`. The probe
 * spawns the command by name, so PATH is the whole seam.
 */
async function withFakeCursorAgent<T>(
  delaySeconds: string,
  run: (root: string) => Promise<T>,
): Promise<T> {
  const root = makeRoot()

  const binary = path.join(root, 'cursor-agent')
  const previousPath = process.env.PATH

  writeFileSync(
    binary,
    '#!/bin/sh\n' +
      'cat >/dev/null\n' +
      // Each invocation brackets its own delay in a shared log, so a caller
      // can read the interleaving instead of timing the wall clock.
      'log="$(dirname "$0")/probe-log.txt"\n' +
      'printf \'start\\n\' >>"$log"\n' +
      `sleep ${delaySeconds}\n` +
      'printf \'end\\n\' >>"$log"\n' +
      'model=""\n' +
      'while [ $# -gt 0 ]; do\n' +
      '  [ "$1" = "--model" ] && model="$2"\n' +
      '  shift\n' +
      'done\n' +
      'printf \'{"type":"system","subtype":"init","model":"%s"}\\n\' "$model"\n',
  )

  chmodSync(binary, 0o755)

  process.env.PATH = `${root}:${previousPath ?? ''}`

  try {
    return await run(root)
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }
  }
}

test('the asynchronous probe reads the variant the init event echoes', async () => {
  // The synchronous probe blocks its thread for a full model round trip. The
  // asynchronous one has to read the same event from the same command.
  await withFakeCursorAgent('0', async () => {
    assert.deepEqual(await probeCursorModelSpecAsync('gpt-5.4-high', 5_000), {
      resolved: 'gpt-5.4-high',
    })
  })
})

test('every distinct model spec is probed together and reported in sorted order', async () => {
  // One round trip per spec, paid one after another, is the operator waiting
  // on `pan models --probe`. The report is read by a human, so the order it
  // prints in must not become whichever spec answered first.
  const probes = await withFakeCursorAgent('1', async (root) => {
    const result = await probeCursorModels(root, {
      reviewer: 'model-c',
      coder: 'model-a',
      planner: 'model-b',
      // Two personas share one spec, which stays one probe naming both.
      verifier: 'model-a',
      // A non-cursor executor is not Cursor's to resolve.
      qa: 'claude-code:some-claude-model',
    })

    // TP-10: the suite runs concurrently, so an elapsed-time ceiling
    // measures the machine. Three probes overlap when every one of them
    // started before the first one finished.
    const brackets = readFileSync(path.join(root, 'probe-log.txt'), 'utf8')
      .split('\n')
      .filter(Boolean)

    assert.deepEqual(brackets.slice(0, 3), ['start', 'start', 'start'])
    assert.equal(brackets.length, 6)

    return result
  })

  assert.deepEqual(
    probes.map((probe) => probe.spec),
    ['model-a', 'model-b', 'model-c'],
  )
  assert.deepEqual(probes[0]?.personas, ['coder', 'verifier'])
  assert.deepEqual(
    probes.map((probe) => probe.resolved),
    ['model-a', 'model-b', 'model-c'],
  )
})

test('an existing process credential outranks the repository .env', () => {
  const root = makeRoot()

  writeFileSync(path.join(root, '.env'), 'CURSOR_API_KEY=key-from-dotenv\n')

  withCursorApiKey('key-from-process', () => {
    // No override environment is needed: the inherited one already works.
    assert.equal(probeEnvironment(root), undefined)
  })
})

test('a missing or keyless .env yields no override environment', () => {
  const bare = makeRoot()
  const keyless = makeRoot()

  writeFileSync(path.join(keyless, '.env'), 'UNRELATED=value\n')

  withCursorApiKey(undefined, () => {
    assert.equal(probeEnvironment(bare), undefined)
    assert.equal(probeEnvironment(keyless), undefined)
  })
})

test('an embedded probe reads the target workspace root .env', () => {
  const { target, harness } = makeEmbeddedInstallation()

  writeFileSync(path.join(target, '.env'), 'CURSOR_API_KEY=key-from-target\n')

  withCursorApiKey(undefined, () => {
    const env = probeEnvironment(harness)

    assert.ok(env)
    assert.equal(env.CURSOR_API_KEY, 'key-from-target')
  })
})

test('an installation .env outranks the target workspace root .env', () => {
  const { target, harness } = makeEmbeddedInstallation()

  writeFileSync(path.join(harness, '.env'), 'CURSOR_API_KEY=key-from-harness\n')
  writeFileSync(path.join(target, '.env'), 'CURSOR_API_KEY=key-from-target\n')

  withCursorApiKey(undefined, () => {
    assert.equal(probeEnvironment(harness)?.CURSOR_API_KEY, 'key-from-harness')
  })
})

test('readiness reports the process environment as the resolved source', () => {
  const root = makeRoot()

  withCursorApiKey(SECRET, () => {
    const readiness = cursorAuthenticationReadiness(root)

    assert.equal(readiness.key_available, true)
    assert.equal(readiness.source, 'process_environment')
    assert.equal(readiness.source_path, null)
    assert.deepEqual(readiness.advisories, [])
  })
})

test('readiness names the .env that supplies the credential', () => {
  const { target, harness } = makeEmbeddedInstallation()

  writeFileSync(path.join(target, '.env'), `CURSOR_API_KEY=${SECRET}\n`)

  withCursorApiKey(undefined, () => {
    const readiness = cursorAuthenticationReadiness(harness)

    assert.equal(readiness.key_available, true)
    assert.equal(readiness.source, 'dotenv')
    assert.equal(readiness.source_path, path.join(target, '.env'))
    assert.deepEqual(readiness.advisories, [])
    assert.deepEqual(
      readiness.dotenv_files.map((file) => file.path),
      [path.join(harness, '.env'), path.join(target, '.env')],
    )
  })
})

test('readiness advises both remedies when no .env exists at all', () => {
  const root = makeRoot()

  withCursorApiKey(undefined, () => {
    const readiness = cursorAuthenticationReadiness(root)

    assert.equal(readiness.key_available, false)
    assert.equal(readiness.source, null)
    assert.deepEqual(readiness.dotenv_files, [
      {
        path: path.join(root, '.env'),
        exists: false,
        parsable: null,
        declares_key: null,
      },
    ])
    assert.ok(
      readiness.advisories.some((advisory) =>
        advisory.includes('No .env file exists at'),
      ),
    )
    assert.ok(
      readiness.advisories.some(
        (advisory) =>
          advisory.includes(`CURSOR_API_KEY=<key> to ${root}`) &&
          advisory.includes('cursor-agent login'),
      ),
    )
  })
})

test('readiness distinguishes a .env that declares no credential', () => {
  const root = makeRoot()

  writeFileSync(path.join(root, '.env'), 'UNRELATED=value\nCURSOR_API_KEY=\n')

  withCursorApiKey(undefined, () => {
    const readiness = cursorAuthenticationReadiness(root)

    assert.equal(readiness.key_available, false)
    assert.equal(readiness.dotenv_files[0]?.exists, true)
    assert.equal(readiness.dotenv_files[0]?.parsable, true)
    assert.equal(readiness.dotenv_files[0]?.declares_key, false)
    assert.ok(
      readiness.advisories.some((advisory) =>
        advisory.includes('declares no non-empty CURSOR_API_KEY'),
      ),
    )
  })
})

test('readiness reports an unreadable .env instead of throwing', () => {
  const root = makeRoot()

  // A directory at the `.env` path fails the same read step that malformed
  // content fails.
  mkdirSync(path.join(root, '.env'))

  withCursorApiKey(undefined, () => {
    const readiness = cursorAuthenticationReadiness(root)

    assert.equal(readiness.key_available, false)
    assert.equal(readiness.dotenv_files[0]?.exists, true)
    assert.equal(readiness.dotenv_files[0]?.parsable, false)
    assert.equal(readiness.dotenv_files[0]?.declares_key, null)
    assert.ok(
      readiness.advisories.some((advisory) =>
        advisory.includes('could not be read as an environment file'),
      ),
    )
    assert.equal(probeEnvironment(root), undefined)
  })
})

test('readiness never discloses the credential or its length', () => {
  const root = makeRoot()

  writeFileSync(path.join(root, '.env'), `CURSOR_API_KEY=${SECRET}\n`)

  withCursorApiKey(undefined, () => {
    const readiness = cursorAuthenticationReadiness(root)
    const serialized = JSON.stringify(readiness)

    assert.doesNotMatch(serialized, new RegExp(SECRET, 'u'))
    assert.doesNotMatch(serialized, /sk-cursor/u)
    assert.doesNotMatch(serialized, new RegExp(SECRET.slice(0, 8), 'u'))
    assert.doesNotMatch(serialized, new RegExp(SECRET.slice(-8), 'u'))
    // The length can only surface as a number, and the report carries none.
    assert.equal(countNumbers(readiness), 0)
  })
})

test('TS-10: sync and async model probes fast-fail cleanly without uncaught stdin errors when cursor-agent is absent from PATH', async () => {
  const emptyPathDir = makeRoot()

  const previousPath = process.env.PATH
  const previousBinary = process.env.PANCREATOR_CURSOR_AGENT_BIN

  const uncaughtErrors: unknown[] = []
  const onUncaught = (error: unknown): void => {
    uncaughtErrors.push(error)
  }

  process.on('uncaughtException', onUncaught)

  try {
    process.env.PATH = emptyPathDir
    delete process.env.PANCREATOR_CURSOR_AGENT_BIN
    resetCursorAgentCapabilities()

    const missingEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: emptyPathDir,
    }
    delete missingEnv.PANCREATOR_CURSOR_AGENT_BIN

    const syncResult = probeCursorModelSpec('gpt-5.4-high', 5_000, missingEnv)

    assert.equal(syncResult.resolved, null)
    assert.match(syncResult.error ?? '', /cursor-agent could not run/u)

    const asyncResult = await probeCursorModelSpecAsync(
      'gpt-5.4-high',
      5_000,
      missingEnv,
    )

    assert.equal(asyncResult.resolved, null)
    assert.match(asyncResult.error ?? '', /cursor-agent could not run/u)

    const modelReport = await probeCursorModels(emptyPathDir, {
      coder: 'gpt-5.4-high',
    })

    assert.equal(modelReport[0]?.resolved, null)
    assert.match(modelReport[0]?.error ?? '', /cursor-agent could not run/u)
    assert.deepEqual(uncaughtErrors, [])
  } finally {
    process.off('uncaughtException', onUncaught)

    if (previousPath === undefined) {
      delete process.env.PATH
    } else {
      process.env.PATH = previousPath
    }

    if (previousBinary === undefined) {
      delete process.env.PANCREATOR_CURSOR_AGENT_BIN
    } else {
      process.env.PANCREATOR_CURSOR_AGENT_BIN = previousBinary
    }

    resetCursorAgentCapabilities()
  }
})
