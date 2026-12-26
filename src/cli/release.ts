/**
 * Harness maintenance commands: `release`, `tune`, and `debloat`.
 */

import { PanError } from '../lib/errors.js'
import {
  allocateReleaseVersion,
  isReleaseBump,
} from '../lib/release-allocation.js'
import { landRelease } from '../lib/release-landing.js'
import {
  continueLocalRelease,
  finalizeLocalRelease,
  syncLocalRelease,
} from '../lib/release-preparation.js'
import { validateAudit } from '../lib/test-tuning/audit.js'
import { finalizePreparedTuneSession } from '../lib/test-tuning/finalize.js'
import { prepareTuneSession } from '../lib/test-tuning/inventory.js'
import {
  applyDebloat,
  previewDebloatApply,
  computeDebloatImpact,
  recordDebloatAdjudication,
  scanDebloat,
  selectDebloatFacilities,
  verifyDebloat,
  writeDebloatProgress,
} from '../lib/debloat.js'

import type { CliContext } from './context.js'
import { hasFlag, option, options, print, requiredArgument } from './args.js'

/** `pan release`. */
export function releaseCommand({ root, args }: CliContext): void {
  const sub = requiredArgument(args[0], 'release subcommand')
  const worktreeName = requiredArgument(
    option(args, '--worktree'),
    '--worktree',
  )

  if (sub === 'evidence') {
    print(
      {
        status: 'not_required',
        owner: 'verifier',
        message:
          'Release does not collect or inspect evidence. Verification maintains its cumulative packet before the final fast check.',
      },
      hasFlag(args, '--json'),
    )
    return
  }

  if (sub === 'sync') {
    const onto = option(args, '--onto')
    const result = syncLocalRelease(
      root,
      worktreeName,
      requiredArgument(option(args, '--message'), '--message'),
      option(args, '--run') ?? undefined,
      {
        ...(onto === null ? {} : { onto }),
        ...(hasFlag(args, '--no-rebase') ? { noRebase: true } : {}),
      },
    )

    print(result, hasFlag(args, '--json'))

    if (result.status === 'conflict') {
      process.exitCode = 1
    }

    return
  }

  if (sub === 'continue') {
    const result = continueLocalRelease(
      root,
      worktreeName,
      option(args, '--run') ?? undefined,
    )

    print(result, hasFlag(args, '--json'))

    if (result.status === 'conflict') {
      process.exitCode = 1
    }

    return
  }

  if (sub === 'finalize') {
    print(
      finalizeLocalRelease(
        root,
        worktreeName,
        requiredArgument(option(args, '--fetched-main'), '--fetched-main'),
        option(args, '--run') ?? undefined,
      ),
      hasFlag(args, '--json'),
    )
    return
  }

  if (sub === 'allocate') {
    print(
      allocateReleaseVersion(
        root,
        worktreeName,
        requiredArgument(option(args, '--bump'), '--bump'),
        { runId: option(args, '--run') },
      ),
      hasFlag(args, '--json'),
    )
    return
  }

  if (sub === 'land') {
    const bumpArg = option(args, '--bump')
    const bump = bumpArg !== null ? bumpArg : undefined

    const waitSecondsArg = option(args, '--wait-seconds')
    const verifyProfileArgs = options(args, '--verify-profile')
    const repairNote = option(args, '--repair')

    if (bump !== undefined && !isReleaseBump(bump)) {
      throw new PanError(
        `--bump must be major, minor, or patch, not '${bump}'.`,
        { code: 'INVALID_RELEASE_BUMP' },
      )
    }

    if (waitSecondsArg !== null && !/^\d+$/u.test(waitSecondsArg)) {
      throw new PanError(
        `--wait-seconds must be a non-negative whole number, not '${waitSecondsArg}'.`,
        { code: 'INVALID_WAIT_SECONDS' },
      )
    }

    const result = landRelease(root, {
      worktree: worktreeName,
      ...(bump !== undefined ? { bump } : {}),
      runId: option(args, '--run'),
      ...(verifyProfileArgs.length > 0
        ? { verifyProfiles: verifyProfileArgs }
        : {}),
      ...(repairNote !== null ? { repairNote } : {}),
      ...(waitSecondsArg !== null
        ? { waitSeconds: Number(waitSecondsArg) }
        : {}),
    })

    print(result, hasFlag(args, '--json'))

    if (result.status !== 'landed') {
      process.exitCode = 1
    }

    return
  }

  throw new PanError(`Unknown release subcommand: ${sub}`, {
    code: 'UNKNOWN_COMMAND',
  })
}

/** `pan tune`. */
export function tuneCommand({ root, args }: CliContext): void {
  const sub = args[0]
  const asJson = hasFlag(args, '--json')

  if (sub === 'prepare') {
    const baselineRef = option(args, '--baseline')
    const prepared = prepareTuneSession(root, {
      ...(baselineRef ? { baselineRef } : {}),
    })

    print({ status: 'prepared', ...prepared }, asJson)
    return
  }

  if (sub === 'finalize') {
    const sessionId = requiredArgument(option(args, '--session'), '--session')
    const result = finalizePreparedTuneSession(root, sessionId)

    print({ status: 'finalized', ...result }, asJson)
    return
  }

  if (sub === 'validate-audit') {
    const result = validateAudit(root, {
      recordPath: requiredArgument(option(args, '--record'), '--record'),
      baselineRef: requiredArgument(option(args, '--baseline'), '--baseline'),
      targetRef: requiredArgument(option(args, '--target'), '--target'),
      json: asJson,
    })

    print({ status: result.complete ? 'valid' : 'invalid', ...result }, asJson)

    if (!result.complete) {
      process.exitCode = 1
    }

    return
  }

  throw new PanError(`Unknown tune subcommand: ${sub ?? '(missing)'}`, {
    code: 'UNKNOWN_COMMAND',
  })
}

/** `pan debloat`. */
export async function debloatCommand({
  root,
  args,
}: CliContext): Promise<void> {
  const sub = args[0]
  const asJson = hasFlag(args, '--json')
  const dryRun = hasFlag(args, '--dry-run')
  const previewMarker = dryRun ? { dry_run: true } : {}

  if (sub === 'scan') {
    const days = option(args, '--days')
    const transcripts = option(args, '--transcripts')

    print(
      {
        status: 'scanned',
        ...previewMarker,
        ...(await scanDebloat(root, {
          dryRun,
          onProgress: writeDebloatProgress,
          ...(days === null ? {} : { windowDays: Number(days) }),
          worktreeName: option(args, '--worktree'),
          ...(transcripts === null ? {} : { transcriptsRoot: transcripts }),
        })),
      },
      asJson,
    )
    return
  }

  if (sub === 'adjudicate') {
    print(
      {
        status: 'adjudicated',
        ...previewMarker,
        ...recordDebloatAdjudication(
          root,
          requiredArgument(option(args, '--session'), '--session'),
          requiredArgument(option(args, '--facility'), '--facility'),
          requiredArgument(option(args, '--verdict'), '--verdict') as
            | 'remove'
            | 'keep',
          requiredArgument(option(args, '--reason'), '--reason'),
          options(args, '--evidence'),
          new Date(),
          dryRun,
          writeDebloatProgress,
        ),
      },
      asJson,
    )
    return
  }

  if (sub === 'select') {
    print(
      {
        status: 'selected',
        ...previewMarker,
        ...selectDebloatFacilities(
          root,
          requiredArgument(option(args, '--session'), '--session'),
          options(args, '--facility'),
          new Date(),
          {
            replace: hasFlag(args, '--replace'),
            dryRun,
            onProgress: writeDebloatProgress,
          },
        ),
      },
      asJson,
    )
    return
  }

  if (sub === 'impact') {
    print(
      {
        status: 'computed',
        ...previewMarker,
        ...(await computeDebloatImpact(
          root,
          requiredArgument(option(args, '--session'), '--session'),
          new Date(),
          dryRun,
          writeDebloatProgress,
        )),
      },
      asJson,
    )
    return
  }

  if (sub === 'verify') {
    const result = await verifyDebloat(
      root,
      requiredArgument(option(args, '--session'), '--session'),
      new Date(),
      dryRun,
      writeDebloatProgress,
    )

    print({ ...result, ...previewMarker }, asJson)

    // A surviving path or a dangling reference means the removal is not
    // finished, so the exit code has to fail the step that ran it.
    if (result.status !== 'clean') {
      process.exitCode = 1
    }

    return
  }

  if (sub === 'apply') {
    const session = requiredArgument(option(args, '--session'), '--session')
    const worktreeName = option(args, '--worktree')
    if (dryRun) {
      print(
        {
          dry_run: true,
          ...(await previewDebloatApply(
            root,
            session,
            worktreeName,
            writeDebloatProgress,
          )),
        },
        asJson,
      )
      return
    }

    const result = await applyDebloat(root, session, {
      worktreeName,
      liveOutput: !asJson && process.stdout.isTTY === true,
      onProgress: writeDebloatProgress,
    })

    print(
      asJson
        ? result
        : [
            `Debloat apply: ${result.verification.status}`,
            `Session: ${result.session_id}`,
            `Planned removals: ${result.impact.remove_count}`,
            `Planned edits: ${result.impact.edit_count}`,
            `Remaining paths: ${result.verification.surviving_path_count}`,
            `Remaining freed entries: ${result.verification.surviving_freed_count}`,
            `Dangling references: ${result.verification.dangling_reference_count}`,
            `Verification: ${result.verification.status}`,
          ].join('\n'),
      asJson,
    )

    if (result.verification.status !== 'clean') {
      process.exitCode = 1
    }

    return
  }

  throw new PanError(`Unknown debloat subcommand: ${sub ?? '(missing)'}`, {
    code: 'UNKNOWN_COMMAND',
  })
}
