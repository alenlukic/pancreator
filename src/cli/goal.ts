import { readFileSync } from 'node:fs'
import { invariant } from '../lib/errors.js'
import {
  ForegroundGoal,
  type ForegroundRequest,
} from '../lib/goals/foreground.js'
import { validatePanInvocation } from '../lib/pan-command-grammar.js'
import { resolveInside } from '../lib/io.js'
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

export function goalCommand({ root, args }: CliContext): void {
  const validation = validatePanInvocation(['goal', ...args])
  invariant(validation.valid, validation.error ?? 'Invalid goal invocation')
  const [action, rawId] = args
  const id = requiredPositional(rawId, 'goal ID')
  invariant(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(id), 'Invalid goal ID')
  const trees = options(args, '--worktree')
  invariant(trees.length <= 1, 'Specify exactly one worktree')
  const goal = new ForegroundGoal(root, id, trees[0])

  if (action === 'start') {
    const spec = requiredArgument(option(args, '--spec'), '--spec')
    print(
      goal.start(
        JSON.parse(
          readFileSync(resolveInside(root, spec), 'utf8'),
        ) as ForegroundRequest,
      ),
      true,
    )
    return
  }

  if (action === 'status') {
    print(goal.status(), true)
    return
  }
  const expected = integerOption(args, '--revision')
  invariant(
    expected !== null && expected > 0,
    '--revision must be the current positive journal revision',
  )

  if (action === 'verify') {
    const result = goal.verify(expected)
    print(result, true)

    if (!result.assessment.accepted) {
      process.exitCode = 1
    }

    return
  }

  const reason = requiredArgument(
    noteOption(root, args),
    '--note or --note-file',
  )

  if (action === 'accept') {
    print(goal.accept(expected, reason), true)
  } else if (action === 'pause' || action === 'resume' || action === 'cancel') {
    print(
      goal.transition(
        expected,
        action === 'pause'
          ? 'paused'
          : action === 'cancel'
            ? 'canceled'
            : 'active',
        reason,
      ),
      true,
    )
  } else {
    invariant(false, 'Unknown goal action')
  }
}
