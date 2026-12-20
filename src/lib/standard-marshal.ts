/** Capture the independently authored tests before the source-allowed join. */
import path from 'node:path'
import { resolveReconciliationFallbackProfile } from './reconciliation-profile.js'
import { invariant } from './errors.js'
import { gitWorkspaceSnapshot } from './git.js'
import { loadRepositoryChecks } from './repository-checks/config.js'
import { AGENT_REPOSITORY_CHECK_RUNS_FILE } from './repository-checks/ledger.js'
import { resolveRunLayout } from './run-layout.js'
import { loadState } from './state.js'
import {
  fileExists,
  isRecord,
  readJson,
  readText,
  resolveInside,
  writeJsonAtomic,
} from './io.js'
import {
  evidenceWorkerAttempts,
  readEvidenceReportState,
} from './render/delivery-prompt.js'
import type { Invocation } from './types.js'

export function marshalBaselinePath(
  root: string,
  invocation: Invocation,
): string {
  return resolveInside(root, `${invocation.output.path}.marshal-baseline.json`)
}

export function captureMarshalBaseline(
  root: string,
  invocation: Invocation,
): void {
  if (
    invocation.workflow.slug !== 'standard' ||
    invocation.stage.slug !== 'implement'
  ) {
    return
  }

  const destination = marshalBaselinePath(root, invocation)

  if (fileExists(destination)) {
    return
  }

  const worker = invocation.evidence_workers?.find(
    (item) => item.role === 'test-author',
  )
  const reportPath = worker
    ? evidenceWorkerAttempts(worker).at(-1)?.evidence_path
    : invocation.evidence_worker_skips?.find(
        (skip) =>
          skip.role === 'test-author' && skip.run_when === 'reused_artifact',
      )?.evidence_path

  invariant(reportPath, 'Standard implement requires the test author.')

  const report = readText(resolveInside(root, reportPath))
  const state = readEvidenceReportState(report)

  invariant(
    state.complete && state.verdict === 'pass',
    'Test-author report must be complete and pass before marshaling.',
  )

  const paths = [
    ...new Set(
      [...report.matchAll(/^<!-- marshal-test: (.+) -->$/gmu)].flatMap(
        (match) => {
          const captured = match[1]
          return captured === undefined ? [] : [captured.trim()]
        },
      ),
    ),
  ]
  const noChanges = /^<!-- marshal-tests: none -->$/mu.test(report)

  invariant(
    (paths.length > 0 && !noChanges) || (paths.length === 0 && noChanges),
    'Test-author report must declare changed test and fixture paths or explicitly declare no changes.',
  )
  const workspace = path.resolve(root, invocation.workspace_root)
  const files = paths.map((relative) => {
    invariant(
      !path.isAbsolute(relative),
      'Marshaling baseline requires relative test paths.',
    )
    return {
      path: relative,
      content: readText(resolveInside(workspace, relative)),
    }
  })
  writeJsonAtomic(destination, {
    files,
    fingerprint: gitWorkspaceSnapshot(workspace).fingerprint,
  })
}

/** A narrow, dependency-free proof of a shape-only edit. The entire test body,
 * including assertion operands, control flow, comments and fixtures, must stay
 * identical. Only static named imports of the implementation may be rebound
 * while preserving every local binding. An unrecognized edit is not proof of
 * semantic equivalence: restore the authored tests or return to planning. */
function namedImport(
  line: string,
): { bindings: { imported: string; local: string }[]; module: string } | null {
  const match = line.match(
    /^\s*import\s*\{([^{}]+)\}\s*from\s*(['"])(\.{1,2}\/[a-zA-Z0-9_./-]+)\2\s*;?\s*$/u,
  )

  if (!match) {
    return null
  }

  const group = match[1]
  const moduleName = match[3]

  if (group === undefined || moduleName === undefined) {
    return null
  }

  const entries = group
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  if (!entries.length) {
    return null
  }

  const bindings: { imported: string; local: string }[] = []

  for (const entry of entries) {
    const binding = entry.match(
      /^([a-zA-Z_$][\w$]*)(?:\s+as\s+([a-zA-Z_$][\w$]*))?$/u,
    )

    if (!binding) {
      return null
    }

    const imported = binding[1]

    if (imported === undefined) {
      return null
    }

    bindings.push({ imported, local: binding[2] ?? imported })
  }

  if (
    new Set(bindings.map((binding) => binding.local)).size !== bindings.length
  ) {
    return null
  }

  return { bindings, module: moduleName }
}

/** Restrict edits to a real initial import header for JS/TS, or narrow
 * verified subject-import / fixture-shape reconciliation for Python. A body
 * line that happens to look like an import (inside a string, comment or nested
 * scope) is not eligible. */
export function isShapeOnlyMarshal(
  before: string,
  after: string,
  relative: string,
): boolean {
  if (before === after) {
    return true
  }

  if (relative.endsWith('.py')) {
    return isPythonShapeOnlyMarshal(before, after, relative)
  }

  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(relative)) {
    return false
  }

  const original = before.split(/\r?\n/u)
  const current = after.split(/\r?\n/u)

  if (original.length !== current.length) {
    return false
  }

  let header = true

  for (const [index, line] of original.entries()) {
    const next = current[index] ?? ''

    if (
      header &&
      !/^\s*(?:$|\/\/)/u.test(line) &&
      !/^\s*import\s+(?:[a-zA-Z_$][\w$]*|\*\s+as\s+[a-zA-Z_$][\w$]*|\{[a-zA-Z0-9_$,\s]+\})\s+from\s+(['"])[^'"\\]+\1\s*;?\s*$/u.test(
        line,
      )
    ) {
      header = false
    }

    if (line === next) {
      continue
    }

    if (!header) {
      return false
    }

    const oldImport = namedImport(line)
    const newImport = namedImport(next)

    if (
      !oldImport ||
      !newImport ||
      oldImport.module !== newImport.module ||
      JSON.stringify(oldImport.bindings.map((binding) => binding.local)) !==
        JSON.stringify(newImport.bindings.map((binding) => binding.local))
    ) {
      return false
    }

    // Rebinding an assertion helper or a test registration function would
    // preserve the text of the body while changing its meaning. Only direct
    // subject calls assigned to a local value are recognized automatically.
    const subject = path.posix.normalize(
      path.posix.join(path.posix.dirname(relative), oldImport.module),
    )

    if (
      subject.startsWith('../') ||
      subject
        .split('/')
        .some((part) =>
          /^(?:tests?|__tests__|fixtures?|__mocks__)$/iu.test(part),
        )
    ) {
      return false
    }

    for (const [position, binding] of oldImport.bindings.entries()) {
      const rebound = newImport.bindings[position]

      if (rebound === undefined) {
        return false
      }

      if (binding.imported === rebound.imported) {
        continue
      }

      const escaped = binding.local.replace(/\$/gu, '\\$')
      const occurrence = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, 'gu')
      const assignment = new RegExp(
        `^\\s*const\\s+[a-zA-Z_$][\\w$]*\\s*=\\s*${escaped}\\s*\\(`,
        'u',
      )
      const uses = original
        .slice(index + 1)
        .filter((bodyLine) => [...bodyLine.matchAll(occurrence)].length > 0)

      if (
        !uses.length ||
        uses.some(
          (bodyLine) =>
            !assignment.test(bodyLine) ||
            [...bodyLine.matchAll(occurrence)].length !== 1,
        )
      ) {
        return false
      }
    }
  }

  return true
}

type PythonUnit =
  | {
      kind: 'line'
      lineIndex: number
      rawLines: string[]
    }
  | {
      kind: 'def' | 'class'
      name: string
      decorators: string[]
      headerLine: string
      bodyLines: string[]
      rawLines: string[]
    }

const PYTHON_ASSERTION_OR_ESCAPE_PATTERNS: readonly RegExp[] = [
  /\bassert\b/u,
  /\.assert\w*\s*\(/u,
  /\bpytest\.(?:raises|fail|skip|xfail|approx|warns|deprecated_call)\b/u,
  /\braise\s+AssertionError\b/u,
  /\b(?:eval|exec|__import__|setattr|delattr)\s*\(/u,
  /\bmonkeypatch\./u,
  /^\s*(?:global|nonlocal)\b/u,
]

const PYTHON_DISALLOWED_IMPORT_SEGMENTS =
  /^(?:pytest|unittest|mock|tests?|test_.*|conftest|fixtures?|helpers?|assert.*|assertions?)$/iu

const PYTHON_FORBIDDEN_LOCAL_REBIND =
  /^(?:pytest|raises|approx|test_.*|assert.*|check_.*|verify_.*|expect_.*)$/iu

function advanceTripleQuoteState(
  line: string,
  state: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let current = state
  let index = 0

  while (index < line.length) {
    if (current === null && line[index] === '#') {
      break
    }

    const triple = line.slice(index, index + 3)

    if (triple === '"""' || triple === "'''") {
      if (current === null) {
        current = triple
      } else if (current === triple) {
        current = null
      }

      index += 3
      continue
    }

    if (line[index] === '\\') {
      index += 2
      continue
    }

    index += 1
  }
  return current
}

function parsePythonTopLevelUnits(lines: string[]): PythonUnit[] | null {
  const units: PythonUnit[] = []
  let tripleQuote: '"""' | "'''" | null = null
  let index = 0

  while (index < lines.length) {
    const line = lines[index]

    if (line === undefined) {
      break
    }

    if (tripleQuote !== null) {
      return null
    }

    if (/^@[a-zA-Z_]/u.test(line)) {
      const decorators: string[] = []

      while (index < lines.length) {
        const decoratorLine = lines[index]

        if (
          decoratorLine === undefined ||
          !/^@[a-zA-Z_]/u.test(decoratorLine)
        ) {
          break
        }

        decorators.push(decoratorLine)
        tripleQuote = advanceTripleQuoteState(decoratorLine, tripleQuote)
        index += 1
      }

      if (index >= lines.length) {
        return null
      }

      const header = lines[index]

      if (header === undefined) {
        return null
      }

      const defMatch = header.match(/^(?:async\s+)?def\s+([a-zA-Z_]\w*)\s*\(/u)
      const classMatch = header.match(/^class\s+([a-zA-Z_]\w*)\b/u)

      if (!defMatch && !classMatch) {
        return null
      }

      const kind: 'def' | 'class' = defMatch ? 'def' : 'class'
      const name = defMatch?.[1] ?? classMatch?.[1]

      if (name === undefined) {
        return null
      }

      tripleQuote = advanceTripleQuoteState(header, tripleQuote)
      index += 1
      const bodyLines: string[] = []

      while (index < lines.length) {
        const nextLine = lines[index]

        if (nextLine === undefined) {
          break
        }

        if (
          tripleQuote === null &&
          nextLine.trim().length > 0 &&
          !/^\s/u.test(nextLine)
        ) {
          break
        }

        bodyLines.push(nextLine)
        tripleQuote = advanceTripleQuoteState(nextLine, tripleQuote)
        index += 1
      }

      units.push({
        kind,
        name,
        decorators,
        headerLine: header,
        bodyLines,
        rawLines: [...decorators, header, ...bodyLines],
      })
      continue
    }

    const defMatch = line.match(/^(?:async\s+)?def\s+([a-zA-Z_]\w*)\s*\(/u)
    const classMatch = line.match(/^class\s+([a-zA-Z_]\w*)\b/u)

    if (defMatch || classMatch) {
      const kind: 'def' | 'class' = defMatch ? 'def' : 'class'
      const name = defMatch?.[1] ?? classMatch?.[1]

      if (name === undefined) {
        return null
      }

      tripleQuote = advanceTripleQuoteState(line, tripleQuote)
      index += 1
      const bodyLines: string[] = []

      while (index < lines.length) {
        const nextLine = lines[index]

        if (nextLine === undefined) {
          break
        }

        if (
          tripleQuote === null &&
          nextLine.trim().length > 0 &&
          !/^\s/u.test(nextLine)
        ) {
          break
        }

        bodyLines.push(nextLine)
        tripleQuote = advanceTripleQuoteState(nextLine, tripleQuote)
        index += 1
      }

      units.push({
        kind,
        name,
        decorators: [],
        headerLine: line,
        bodyLines,
        rawLines: [line, ...bodyLines],
      })
      continue
    }

    units.push({
      kind: 'line',
      lineIndex: index,
      rawLines: [line],
    })
    tripleQuote = advanceTripleQuoteState(line, tripleQuote)
    index += 1
  }

  return tripleQuote === null ? units : null
}

function pythonFromImport(
  line: string,
): { module: string; bindings: { imported: string; local: string }[] } | null {
  const match = line.match(
    /^\s*from\s+(\.{0,2}[a-zA-Z_][\w.]*)\s+import\s+([^()#\\]+?)\s*$/u,
  )

  if (!match) {
    return null
  }

  const moduleName = match[1]
  const importedList = match[2]

  if (moduleName === undefined || importedList === undefined) {
    return null
  }

  const segments = moduleName.replace(/^\.+/u, '').split('.').filter(Boolean)

  if (
    segments.length === 0 ||
    segments.some((segment) => PYTHON_DISALLOWED_IMPORT_SEGMENTS.test(segment))
  ) {
    return null
  }

  const entries = importedList
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  if (entries.length === 0) {
    return null
  }

  const bindings: { imported: string; local: string }[] = []

  for (const entry of entries) {
    const binding = entry.match(/^([a-zA-Z_]\w*)(?:\s+as\s+([a-zA-Z_]\w*))?$/u)

    if (!binding) {
      return null
    }

    const imported = binding[1]

    if (imported === undefined) {
      return null
    }

    bindings.push({ imported, local: binding[2] ?? imported })
  }

  if (new Set(bindings.map((item) => item.local)).size !== bindings.length) {
    return null
  }
  return { module: moduleName, bindings }
}

function isDedicatedPythonFixtureModule(
  relative: string,
  units: PythonUnit[],
  lines: string[],
): boolean {
  const normalized = relative.replaceAll('\\', '/')
  const base = path.posix.basename(normalized)
  const fixturePath =
    base === 'conftest.py' ||
    /(?:^|\/)fixtures?\//iu.test(normalized) ||
    /(?:^|_)fixtures?\.py$/iu.test(base)

  if (!fixturePath) {
    return false
  }

  if (
    units.some(
      (unit) =>
        (unit.kind === 'def' && unit.name.startsWith('test_')) ||
        (unit.kind === 'class' && unit.name.startsWith('Test')),
    )
  ) {
    return false
  }
  return !lines.some((line) =>
    PYTHON_ASSERTION_OR_ESCAPE_PATTERNS.some((pattern) => pattern.test(line)),
  )
}

function isAllowedPythonFixtureEdit(
  beforeBlock: Extract<PythonUnit, { kind: 'def' | 'class' }>,
  afterBlock: Extract<PythonUnit, { kind: 'def' | 'class' }>,
  dedicatedFixtureModule: boolean,
): boolean {
  if (beforeBlock.kind !== 'def' || afterBlock.kind !== 'def') {
    return false
  }

  if (
    beforeBlock.name.startsWith('test_') ||
    /^(?:assert|check|verify|expect|should)/iu.test(beforeBlock.name)
  ) {
    return false
  }

  const hasFixtureDecorator = beforeBlock.decorators.some((decorator) =>
    /^@(?:pytest\.)?fixture(?:\s*\(.*\))?\s*$/u.test(decorator.trim()),
  )

  if (!hasFixtureDecorator && !dedicatedFixtureModule) {
    return false
  }

  if (
    JSON.stringify(beforeBlock.decorators) !==
      JSON.stringify(afterBlock.decorators) ||
    beforeBlock.headerLine !== afterBlock.headerLine
  ) {
    return false
  }

  for (const line of [...beforeBlock.bodyLines, ...afterBlock.bodyLines]) {
    if (
      PYTHON_ASSERTION_OR_ESCAPE_PATTERNS.some((pattern) => pattern.test(line))
    ) {
      return false
    }
  }

  // Only rename literal dictionary keys. Preserve values, calls, and every
  // other token, including indentation. Reject collisions and key swaps.
  const keys = (body: string[]) => {
    const names: string[] = []
    const normalized = body.map((line) =>
      line.replace(
        /([,{]\s*)(["'])([a-zA-Z_]\w*)\2(\s*:)/gu,
        (_, prefix, quote, name, suffix) => {
          names.push(name)
          return prefix + quote + quote + suffix
        },
      ),
    )
    return { names, normalized }
  }

  const before = keys(beforeBlock.bodyLines)
  const after = keys(afterBlock.bodyLines)
  return (
    JSON.stringify(before.normalized) === JSON.stringify(after.normalized) &&
    before.names.length === after.names.length &&
    new Set(after.names).size === after.names.length &&
    after.names.every(
      (name, i) => name === before.names[i] || !before.names.includes(name),
    )
  )
}

/**
 * Narrow Python shape-only proof:
 * 1. Every `test_*` function, `Test*` class, assertion, and non-fixture helper
 *    MUST remain line-for-line identical.
 * 2. Top-level subject `from <impl> import new_name as old_name` rebindings are
 *    allowed only when the local name is preserved and used solely in direct
 *    subject calls assigned to a local variable.
 * 3. Narrow fixture-shape/adapter edits are allowed only inside `@pytest.fixture`
 *    functions (or dedicated fixture-only modules with zero tests/assertions)
 *    with identical decorators/signatures, zero assertions/monkeypatching, and
 *    unchanged control flow.
 */
function isPythonShapeOnlyMarshal(
  before: string,
  after: string,
  relative: string,
): boolean {
  const beforeLines = before.split(/\r?\n/u)
  const afterLines = after.split(/\r?\n/u)
  const beforeUnits = parsePythonTopLevelUnits(beforeLines)
  const afterUnits = parsePythonTopLevelUnits(afterLines)

  if (!beforeUnits || !afterUnits || beforeUnits.length !== afterUnits.length) {
    return false
  }

  const dedicatedFixtureModule =
    isDedicatedPythonFixtureModule(relative, beforeUnits, beforeLines) &&
    isDedicatedPythonFixtureModule(relative, afterUnits, afterLines)

  for (const [index, beforeUnit] of beforeUnits.entries()) {
    const afterUnit = afterUnits[index]

    if (afterUnit === undefined) {
      return false
    }

    if (beforeUnit.kind !== afterUnit.kind) {
      return false
    }

    if (
      beforeUnit.rawLines.length === afterUnit.rawLines.length &&
      beforeUnit.rawLines.every((line, i) => line === afterUnit.rawLines[i])
    ) {
      continue
    }

    if (beforeUnit.kind === 'line' && afterUnit.kind === 'line') {
      const beforeLine = beforeUnit.rawLines[0] ?? ''
      const afterLine = afterUnit.rawLines[0] ?? ''
      const oldImport = pythonFromImport(beforeLine)
      const newImport = pythonFromImport(afterLine)

      if (
        !oldImport ||
        !newImport ||
        oldImport.module !== newImport.module ||
        JSON.stringify(oldImport.bindings.map((b) => b.local)) !==
          JSON.stringify(newImport.bindings.map((b) => b.local))
      ) {
        return false
      }

      for (const [position, binding] of oldImport.bindings.entries()) {
        const rebound = newImport.bindings[position]

        if (rebound === undefined) {
          return false
        }

        if (binding.imported === rebound.imported) {
          continue
        }

        if (
          [binding.local, binding.imported, rebound.imported].some((name) =>
            PYTHON_FORBIDDEN_LOCAL_REBIND.test(name),
          )
        ) {
          return false
        }

        const occurrence = new RegExp(
          `(?<![\\w])${binding.local}(?![\\w])`,
          'gu',
        )
        const assignment = new RegExp(
          `^\\s*[a-zA-Z_]\\w*\\s*=\\s*${binding.local}\\s*\\(`,
          'u',
        )
        const uses = beforeLines
          .slice(beforeUnit.lineIndex + 1)
          .filter((bodyLine) => [...bodyLine.matchAll(occurrence)].length > 0)

        if (
          uses.length === 0 ||
          uses.some(
            (bodyLine) =>
              !assignment.test(bodyLine) ||
              [...bodyLine.matchAll(occurrence)].length !== 1,
          )
        ) {
          return false
        }
      }
      continue
    }

    if (beforeUnit.kind !== 'line' && afterUnit.kind !== 'line') {
      if (beforeUnit.name !== afterUnit.name) {
        return false
      }

      if (
        !isAllowedPythonFixtureEdit(
          beforeUnit,
          afterUnit,
          dedicatedFixtureModule,
        )
      ) {
        return false
      }
      continue
    }

    return false
  }

  return true
}

export function marshalBaselineViolations(
  root: string,
  invocation: Invocation,
): string[] {
  const baseline = marshalBaselinePath(root, invocation)

  if (!fileExists(baseline)) {
    return [
      'Missing pre-join test baseline. Complete the evidence watch before launching the join.',
    ]
  }

  const value = readJson(baseline) as {
    files: Array<{ path: string; content: string }>
  }
  const workspace = path.resolve(root, invocation.workspace_root)

  return value.files.flatMap((file) => {
    const current = resolveInside(workspace, file.path)

    if (!fileExists(current)) {
      return [`Deleted authored test or fixture: ${file.path}`]
    }

    return isShapeOnlyMarshal(file.content, readText(current), file.path)
      ? []
      : [
          `Cannot prove shape-only reconciliation in ${file.path}; preserve the complete authored test body and assertions. Restore the authored test and fix implementation, or preserve both authored outputs and route the discrepancy to independent review (data.marshaling.review_discrepancy) without restarting planning.`,
        ]
  })
}

function allowedReconciliationCheckProfiles(
  root: string,
  workspace: string,
  runId: string,
): { allowed: string[]; configuredChecked: boolean } {
  const stateFile = resolveRunLayout(root, runId).state.absolute
  const state = fileExists(stateFile) ? loadState(root, runId) : undefined

  try {
    const checks = loadRepositoryChecks(root, workspace)
    const configuredPrimary = ['impacted', 'static'].filter(
      (name) =>
        !state?.preflight?.optional_unconfigured_profiles?.includes(name) &&
        (checks.profiles[name]?.commands.length ?? 0) > 0,
    )

    if (configuredPrimary.length > 0) {
      return { allowed: configuredPrimary, configuredChecked: true }
    }

    const fallback = resolveReconciliationFallbackProfile(
      root,
      workspace,
      state,
    )

    if (fallback && (checks.profiles[fallback]?.commands.length ?? 0) > 0) {
      return { allowed: [fallback], configuredChecked: true }
    }
    return { allowed: [], configuredChecked: true }
  } catch {
    return { allowed: ['impacted', 'static'], configuredChecked: false }
  }
}

/** New runs permit test changes only after a failed check on the untouched pair. */
export function contractReconciliationViolations(
  root: string,
  invocation: Invocation,
  marshaling: unknown,
): string[] {
  const baseline = marshalBaselinePath(root, invocation)

  if (!fileExists(baseline)) {
    return ['Missing pre-join test baseline.']
  }

  const value = readJson(baseline) as {
    files: Array<{ path: string; content: string }>
    fingerprint?: string
  }
  const workspace = path.resolve(root, invocation.workspace_root)
  const changed = value.files
    .filter((file) => {
      const current = resolveInside(workspace, file.path)
      return !fileExists(current) || readText(current) !== file.content
    })
    .map((file) => file.path)
  const edits =
    isRecord(marshaling) && Array.isArray(marshaling.edits)
      ? marshaling.edits
      : []

  if (!changed.length && !edits.length) {
    return []
  }

  const violations: string[] = []
  const paths = new Set(
    edits.flatMap((edit) =>
      isRecord(edit) && typeof edit.path === 'string' ? [edit.path] : [],
    ),
  )

  if (
    changed.some((file) => !paths.has(file)) ||
    [...paths].some((file) => !changed.includes(file))
  ) {
    violations.push(
      'Reconciliation edits MUST identify exactly the changed authored test and fixture paths.',
    )
  }
  const { allowed, configuredChecked } = allowedReconciliationCheckProfiles(
    root,
    workspace,
    invocation.run_id,
  )

  if (
    !isRecord(marshaling) ||
    typeof marshaling.mismatch !== 'string' ||
    !marshaling.mismatch.trim() ||
    typeof marshaling.check_profile !== 'string' ||
    !allowed.includes(marshaling.check_profile)
  ) {
    const expectedList =
      allowed.length > 0
        ? allowed.join(', ')
        : 'none configured (surface environment gap via preflight or route to independent review)'
    violations.push(
      `Test reconciliation requires a concrete interface mismatch and its failed configured check profile (allowed: ${expectedList}).`,
    )
    return violations
  }

  const ledger = resolveRunLayout(root, invocation.run_id).evidence(
    AGENT_REPOSITORY_CHECK_RUNS_FILE,
  ).absolute
  const failed =
    fileExists(ledger) &&
    readText(ledger)
      .split('\n')
      .some((line) => {
        try {
          const record: unknown = JSON.parse(line)
          return (
            isRecord(record) &&
            record.invocation_id === invocation.invocation_id &&
            record.profile === marshaling.check_profile &&
            record.status === 'failed' &&
            (record.invoked_by === 'agent' ||
              record.invoked_by === 'harness') &&
            typeof record.started_at === 'string' &&
            Number.isFinite(Date.parse(record.started_at)) &&
            typeof record.duration_ms === 'number' &&
            record.duration_ms >= 0 &&
            typeof value.fingerprint === 'string' &&
            record.workspace_fingerprint === value.fingerprint
          )
        } catch {
          return false
        }
      })

  if (!failed) {
    violations.push(
      `No failed configured check (${marshaling.check_profile}${configuredChecked ? ', verified in repository-checks.json' : ''}) is recorded at the pre-join workspace fingerprint for this invocation.`,
    )
  }

  return violations
}
