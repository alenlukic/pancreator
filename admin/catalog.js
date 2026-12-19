export const project = 'Pancreator'

const run = { key: 'run', label: 'Run ID', required: true, example: 'run-001' }
const worktree = {
  key: 'worktree',
  label: 'Worktree',
  flag: '--worktree',
  placeholder: 'name',
}

function scanFields() {
  return [
    {
      key: 'action',
      label: 'Action',
      options: [
        { label: 'Scan', args: ['scan'] },
        { label: 'Checkpoint', args: ['checkpoint'] },
      ],
    },
    {
      key: 'scope',
      label: 'Scope',
      options: [
        { label: 'Since last checkpoint', args: [] },
        { label: 'All files', args: ['--all'] },
      ],
    },
    {
      key: 'since',
      label: 'Since ref',
      flag: '--since',
      placeholder: 'HEAD~1',
    },
    worktree,
  ]
}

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
    'debloat',
    'Utilities',
    'Debloat',
    'scissors',
    'Inventory unused harness facilities. Scan removes nothing.',
    ['debloat'],
    [
      {
        key: 'action',
        label: 'Action',
        options: [
          { label: 'Scan', args: ['scan'] },
          { label: 'Impact', args: ['impact'] },
          { label: 'Verify', args: ['verify'] },
          { label: 'Select', args: ['select'] },
          { label: 'Adjudicate', args: ['adjudicate'] },
        ],
      },
      {
        key: 'days',
        label: 'Days',
        flag: '--days',
        example: '30',
        placeholder: '1-365',
      },
      worktree,
      { key: 'session', label: 'Session ID', flag: '--session' },
      { key: 'facility', label: 'Facility ID', flag: '--facility' },
      {
        key: 'verdict',
        label: 'Verdict',
        options: [
          { label: 'None', args: [] },
          { label: 'Remove', args: ['--verdict', 'remove'] },
          { label: 'Keep', args: ['--verdict', 'keep'] },
        ],
      },
      { key: 'reason', label: 'Reason', flag: '--reason' },
      { key: 'evidence', label: 'Evidence', flag: '--evidence' },
    ],
  ),
  command(
    'style',
    'Utilities',
    'Code style',
    'sparkles',
    'Scan or checkpoint code style, including asynchronous code rules.',
    ['style'],
    scanFields(),
  ),
  command(
    'conform',
    'Utilities',
    'Prose cleanup',
    'type',
    'Scan or checkpoint Simplified Technical English on operator artifacts.',
    ['conform'],
    scanFields(),
  ),
  command(
    'cleanup',
    'Utilities',
    'Runtime cleanup',
    'eraser',
    'Report the retention plan, or apply it after confirmation.',
    ['cleanup'],
    [
      {
        key: 'action',
        label: 'Action',
        options: [
          { label: 'Report plan', args: [] },
          {
            label: 'Apply the plan',
            args: ['--apply'],
            confirm: 'Apply this cleanup plan?',
          },
        ],
      },
      {
        key: 'days',
        label: 'Days',
        flag: '--days',
        placeholder: 'positive integer',
      },
      {
        key: 'className',
        label: 'Class',
        flag: '--class',
        placeholder: 'workflow-runs',
      },
    ],
  ),
  command(
    'spend',
    'Utilities',
    'Spend report',
    'coins',
    'Report Cursor usage for this instance, a combined ledger, or a sync.',
    ['spend'],
    [
      {
        key: 'action',
        label: 'Action',
        options: [
          { label: 'This instance', args: [] },
          { label: 'Combined report', args: ['report'] },
          { label: 'Sync ledger', args: ['sync'] },
        ],
      },
      {
        key: 'days',
        label: 'Days',
        flag: '--days',
        example: '14',
        placeholder: '1-365',
      },
    ],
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
