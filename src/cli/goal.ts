import { readFileSync } from 'node:fs'
import { invariant, PanError } from '../lib/errors.js'
import {
  ForegroundGoal,
  type ForegroundRequest,
} from '../lib/goals/foreground.js'
import { openGoalRequest } from '../lib/goals/open.js'
import { goalWorkspaceSetup } from '../lib/goals/workspace-setup.js'
import { validatePanInvocation } from '../lib/pan-command-grammar.js'
import { isFile, resolveInside } from '../lib/io.js'
import { wrapPanCommand } from '../lib/project-config.js'
import {
  integerOption,
  option,
  options,
  print,
  requiredArgument,
  requiredPositional,
  noteOption,
} from './args.js'
import type { CliContext } from './context.js'

/** Read the operator's request from a harness-relative file or `-`. */
function readRequest(root: string, source: string): string {
  const file = source === '-' ? 0 : resolveInside(root, source)

  if (typeof file === 'string' && !isFile(file)) {
    throw new PanError(
      `--request names no file: ${file}. Paths resolve inside ${root}. ` +
        `To pass the text itself, use --request - with a quoted heredoc.`,
      { code: 'REQUEST_NOT_FOUND' },
    )
  }

  const text = readFileSync(file, 'utf8').trim()

  if (text.length === 0) {
    throw new PanError(`--request ${source} holds an empty request.`, {
      code: 'REQUEST_REQUIRED',
    })
  }

  return text
}

/** Print a goal view. An open goal states its results without the model. */
function printGoal(view: ReturnType<ForegroundGoal['status']>): void {
  const { assessment, ...summary } = view

  print(
    'changed_paths' in view && !('error' in assessment) ? summary : view,
    true,
  )
}

export function goalCommand({ root, pan, args }: CliContext): void {
  const validation = validatePanInvocation(['goal', ...args])
  invariant(validation.valid, validation.error ?? 'Invalid goal invocation')
  const [action, rawId] = args
  const id = requiredPositional(rawId, 'goal ID')
  invariant(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(id), 'Invalid goal ID')
  const trees = options(args, '--worktree')
  invariant(trees.length <= 1, 'Specify exactly one worktree')
  const goal = new ForegroundGoal(root, id, trees[0])

  if (action === 'start') {
    const request = option(args, '--request')
    const { assessment, ...started } = goal.start(
      request === null
        ? (JSON.parse(
            readFileSync(
              resolveInside(
                root,
                requiredArgument(option(args, '--spec'), '--request or --spec'),
              ),
              'utf8',
            ),
          ) as ForegroundRequest)
        : openGoalRequest(
            readRequest(root, request),
            options(args, '--criterion'),
          ),
    )
    const setup = trees[0] ? goalWorkspaceSetup(root, started.workspace) : null
    const report = {
      ...started,
      ...(setup ? { workspace_setup: setup } : {}),
    }

    print(
      request === null
        ? { ...report, assessment }
        : {
            ...report,
            finish:
              `${wrapPanCommand(pan)} goal finish ${id}` +
              (trees[0] ? ` --worktree ${trees[0]}` : '') +
              ' --note-file runtime/inbox/queue/<report>.md',
          },
      true,
    )
    return
  }

  if (action === 'status') {
    printGoal(goal.status())
    return
  }
  const expected = integerOption(args, '--revision') ?? goal.revision()
  invariant(
    expected > 0,
    '--revision must be the current positive journal revision',
  )

  if (action === 'verify') {
    const result = goal.verify(expected)
    printGoal(result)

    if (!result.assessment.accepted) {
      process.exitCode = 1
    }

    return
  }

  const reason = requiredArgument(
    noteOption(root, args),
    '--note or --note-file',
  )

  if (action === 'finish') {
    const result = goal.finish(expected, reason)

    printGoal(result)

    if (result.state !== 'accepted') {
      process.exitCode = 1
    }
  } else if (action === 'accept') {
    printGoal(goal.accept(expected, reason))
  } else if (action === 'pause' || action === 'resume' || action === 'cancel') {
    printGoal(
      goal.transition(
        expected,
        action === 'pause'
          ? 'paused'
          : action === 'cancel'
            ? 'canceled'
            : 'active',
        reason,
      ),
    )
  } else {
    invariant(false, 'Unknown goal action')
  }
}
