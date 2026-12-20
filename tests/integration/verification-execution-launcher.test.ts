import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import {
  collectVerificationExecutionEvidence,
  verificationExecutionGaps,
} from '../../src/lib/engine/verification-execution.js'
import { resolveVerificationExecutionLauncher } from '../../src/lib/engine/verification-execution-launcher.js'
import { createTestTempDirectory } from '../fixture-template.js'
import { prepared } from './verification-execution-fixtures.js'
import { operation } from './verification-execution-helpers.js'

function findRealPython3(): string | null {
  const candidates = [
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
    ...(process.platform === 'darwin' ? [] : ['/usr/bin/python3']),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const check = spawnSync(candidate, ['-c', 'print("ok")'], {
        encoding: 'utf8',
      })

      if (check.status === 0 && check.stdout.trim() === 'ok') {
        return realpathSync(candidate)
      }
    }
  }
  return null
}

function createFakePyenvShim(dir: string, name = 'python3'): string {
  const shimDir = path.join(dir, '.pyenv', 'shims')
  mkdirSync(shimDir, { recursive: true })
  const shimPath = path.join(shimDir, name)
  writeFileSync(
    shimPath,
    '#!/usr/bin/env bash\n# pyenv shim that forks outside single-process sandbox\nexec /usr/bin/false "$@"\n',
    'utf8',
  )
  chmodSync(shimPath, 0o755)
  return shimPath
}

test('launcher resolver bypasses shims via workspace venv, pyenv version pin, or trusted bindings and fails closed on ambiguity', () => {
  const realPython = findRealPython3()

  if (!realPython) {
    return
  }

  const workspace = createTestTempDirectory('launcher-res-')
  const shimRoot = createTestTempDirectory('launcher-shim-')
  const shimPath = createFakePyenvShim(shimRoot, 'python3')
  const shimDir = path.join(shimRoot, '.pyenv', 'shims')

  // 1. Only a shim on PATH and no venv/pin/binding -> fail closed
  const unresolved = resolveVerificationExecutionLauncher({
    argv0: 'python3',
    cwd: workspace,
    workspace,
    env: { PATH: shimDir },
  })
  assert.equal(unresolved.ok, false)
  assert.equal(unresolved.launcher.source, 'unresolved')
  assert.equal(unresolved.launcher.shim_bypassed, shimPath)
  assert.match(unresolved.launcher.reason ?? '', /pyenv|shim|direct/iu)

  // 2. Workspace .venv/bin/python3 resolves directly without executing shim
  const venvBin = path.join(workspace, '.venv', 'bin')
  mkdirSync(venvBin, { recursive: true })
  const venvPython = path.join(venvBin, 'python3')
  symlinkSync(realPython, venvPython)

  const viaVenv = resolveVerificationExecutionLauncher({
    argv0: 'python3',
    cwd: workspace,
    workspace,
    env: { PATH: shimDir },
  })
  assert.equal(viaVenv.ok, true)
  assert.equal(viaVenv.launcher.source, 'workspace_venv')
  assert.equal(viaVenv.launcher.realpath, realPython)
  assert.equal(viaVenv.launcher.shim_bypassed, shimPath)

  // 3. Pinned .python-version + PYENV_ROOT/versions/<ver>/bin/python3 resolves directly
  const pinWorkspace = createTestTempDirectory('launcher-pin-')
  const pyenvRoot = createTestTempDirectory('launcher-pyenv-')
  writeFileSync(path.join(pinWorkspace, '.python-version'), '3.12.7\n', 'utf8')
  const versionBin = path.join(pyenvRoot, 'versions', '3.12.7', 'bin')
  mkdirSync(versionBin, { recursive: true })
  symlinkSync(realPython, path.join(versionBin, 'python3'))

  const viaPin = resolveVerificationExecutionLauncher({
    argv0: 'python3',
    cwd: pinWorkspace,
    workspace: pinWorkspace,
    env: { PATH: shimDir, PYENV_ROOT: pyenvRoot },
  })
  assert.equal(viaPin.ok, true)
  assert.equal(viaPin.launcher.source, 'pinned_version')
  assert.equal(viaPin.launcher.realpath, realPython)

  // 4. Trusted binding pointing to disallowed shell fails closed
  const badShell = resolveVerificationExecutionLauncher({
    argv0: 'python3',
    cwd: pinWorkspace,
    workspace: pinWorkspace,
    env: { PATH: shimDir },
    trustedBindings: { python3: '/bin/sh' },
  })
  assert.equal(badShell.ok, false)

  // 5. Ambiguous multiple distinct direct executables behind a shim fail closed
  const ambigWorkspace = createTestTempDirectory('launcher-ambig-')
  const dirA = createTestTempDirectory('launcher-bin-a-')
  const dirB = createTestTempDirectory('launcher-bin-b-')

  const copyA = path.join(dirA, 'python3')
  const copyB = path.join(dirB, 'python3')
  copyFileSync('/usr/bin/true', copyA)
  copyFileSync('/usr/bin/false', copyB)
  chmodSync(copyA, 0o755)
  chmodSync(copyB, 0o755)
  const ambiguous = resolveVerificationExecutionLauncher({
    argv0: 'python3',
    cwd: ambigWorkspace,
    workspace: ambigWorkspace,
    env: { PATH: `${shimDir}:${dirA}:${dirB}` },
  })
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.launcher.reason ?? '', /ambiguous|multiple/iu)
})

test('shim launcher failure is separated from application exit and targeted recollection reuses unaffected operations', () => {
  const realPython = findRealPython3()

  if (!realPython) {
    return
  }

  const shimRoot = createTestTempDirectory('ve-shim-')
  // Preparation collects once using the host PATH. Use a private command
  // name so an installed python3 cannot satisfy this operation beforehand.
  const shimPath = createFakePyenvShim(shimRoot, 'qa-python')
  const shimDir = path.join(shimRoot, '.pyenv', 'shims')

  const { root, state, invocation } = prepared([
    operation('unaffected-node', 'console.log("steady-node-evidence")'),
    operation('py-via-shim', '', {
      argv: ['qa-python', '-c', 'print("direct-python-ok")'],
    }),
    operation(
      'real-app-failure',
      'console.error("product bug: Permission denied"); process.exit(3)',
    ),
  ])

  const first = collectVerificationExecutionEvidence(
    root,
    state,
    invocation,
    [],
    {
      env: { ...process.env, PATH: shimDir },
    },
  )

  const unaffectedFirst = first.manifest.records.find(
    (record) => record.operation_id === 'unaffected-node',
  )
  const shimFailure = first.manifest.records.find(
    (record) => record.operation_id === 'py-via-shim',
  )
  const appFailure = first.manifest.records.find(
    (record) => record.operation_id === 'real-app-failure',
  )

  assert.equal(unaffectedFirst?.status, 'collected')
  assert.equal(shimFailure?.status, 'launcher_failed')
  assert.equal(shimFailure?.failure_kind, 'launcher')
  assert.equal(shimFailure?.launcher?.shim_bypassed, shimPath)
  assert.equal(appFailure?.status, 'failed')
  assert.equal(appFailure?.failure_kind, 'application')
  assert.equal(appFailure?.exit_code, 3)

  // Gaps explicitly call out the executor launcher failure (preventing false pass)
  assert.ok(
    verificationExecutionGaps(root, invocation).some((gap) =>
      /Executor launcher failure for py-via-shim/u.test(gap),
    ),
  )

  // Recover by supplying verified direct interpreter binding on the exact same
  // source_fingerprint and invocation under strict sandbox-exec.
  const recovered = collectVerificationExecutionEvidence(
    root,
    state,
    invocation,
    [],
    {
      env: { ...process.env, PATH: shimDir },
      trustedBindings: { 'qa-python': realPython },
    },
  )

  const unaffectedSecond = recovered.manifest.records.find(
    (record) => record.operation_id === 'unaffected-node',
  )
  const pyRecovered = recovered.manifest.records.find(
    (record) => record.operation_id === 'py-via-shim',
  )
  const appSecond = recovered.manifest.records.find(
    (record) => record.operation_id === 'real-app-failure',
  )

  // Unaffected operation reused verbatim (same started_at timestamp)
  assert.equal(unaffectedSecond?.started_at, unaffectedFirst?.started_at)
  assert.equal(
    recovered.manifest.source_fingerprint,
    first.manifest.source_fingerprint,
  )

  // Affected operation recollected under strict single-process sandbox-exec
  assert.equal(pyRecovered?.status, 'collected')
  assert.equal(pyRecovered?.exit_code, 0)
  assert.equal(pyRecovered?.launcher?.realpath, realPython)
  assert.equal(pyRecovered?.launcher?.source, 'trusted_config')
  assert.equal(pyRecovered?.enforcement.processes, 'single-process')
  assert.match(pyRecovered?.stdout ?? '', /direct-python-ok/u)

  // Prior launcher failure archived in manifest.history
  assert.ok(
    recovered.manifest.history.some(
      (entry) =>
        entry.operation_id === 'py-via-shim' &&
        entry.status === 'launcher_failed' &&
        entry.failure_kind === 'launcher',
    ),
  )

  // Real product failure remains a product failure, never reclassified as launcher
  assert.equal(appSecond?.status, 'failed')
  assert.equal(appSecond?.failure_kind, 'application')
})
