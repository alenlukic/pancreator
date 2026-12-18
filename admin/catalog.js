export const project = 'Pancreator'

const run = { key: 'run', label: 'Run ID', required: true, example: 'run-001' }

function command(id, category, name, icon, description, args, fields = []) {
  return {
    id,
    category,
    name,
    icon,
    description,
    argv: ['./bin/pan', ...args],
    fields,
  }
}

export const commands = [
  command(
    'runs',
    'Workflows',
    'List runs',
    'list',
    'List workflow runs in this installation.',
    ['list'],
  ),
  command(
    'status',
    'Workflows',
    'Run status',
    'activity',
    'Inspect the stage and outstanding actions for a run.',
    ['status'],
    [run],
  ),
  command(
    'inbox',
    'Workflows',
    'Operator inbox',
    'inbox',
    'List queued and archived operator requests.',
    ['inbox'],
  ),
  command(
    'host',
    'Installation',
    'Execution environment',
    'monitor',
    'View the enabled hosts or switch this installation.',
    ['host'],
    [
      {
        key: 'host',
        label: 'Environment',
        options: [
          { label: 'Show current', args: [] },
          ...['Codex', 'Cursor', 'VS Code'].map((label, index) => ({
            label,
            args: [['codex', 'cursor', 'vscode'][index]],
            confirm: 'Switch this installation to ' + label + '?',
          })),
        ],
      },
    ],
  ),
  command(
    'worktrees',
    'Installation',
    'Worktrees',
    'git-branch',
    'List managed worktrees and branches.',
    ['worktree', 'list'],
  ),
  command(
    'context',
    'Workflows',
    'Invocation card',
    'file-text',
    'Read the active invocation contract.',
    ['context', 'card'],
    [run],
  ),
  command(
    'verification',
    'Checks',
    'Verification profile',
    'clipboard-check',
    'Inspect the verification level for a run.',
    ['verification'],
    [run],
  ),
  command(
    'models',
    'Installation',
    'Persona models',
    'users',
    'Inspect the effective persona mappings.',
    ['models'],
  ),
  command(
    'doctor',
    'Installation',
    'Doctor',
    'stethoscope',
    'Check this installation and its tools.',
    ['doctor'],
  ),
  command(
    'validate',
    'Checks',
    'Validate harness',
    'list-checks',
    'Validate workflow definitions, governance and projections.',
    ['validate'],
  ),
  command(
    'help',
    'Reference',
    'Command reference',
    'book-open',
    'Show the available Pancreator commands.',
    ['help'],
  ),
]
