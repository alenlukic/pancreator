import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { errorMessage, PanError } from './errors.js'
import { readText, writeTextAtomic } from './io.js'

export function formatReleaseChangelog(worktreePath: string): void {
  const changelogPath = path.join(worktreePath, 'CHANGELOG.md')
  const original = readText(changelogPath)
  let formatted: string

  try {
    // Resolve the checkout's dev tool without requiring it at CLI startup.
    const prettier = fileURLToPath(
      import.meta.resolve('prettier/bin/prettier.cjs'),
    )

    formatted = execFileSync(
      process.execPath,
      [prettier, '--stdin-filepath', 'CHANGELOG.md'],
      {
        cwd: worktreePath,
        encoding: 'utf8',
        input: original,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
  } catch (error) {
    throw new PanError(
      `Could not format ${changelogPath}: ${errorMessage(error)} ` +
        'Fix the reported error before retrying. If Prettier is missing, run npm ci in the source checkout.',
      { code: 'RELEASE_CHANGELOG_FORMAT_FAILED' },
    )
  }

  if (formatted !== original) {
    writeTextAtomic(changelogPath, formatted)
  }
}
