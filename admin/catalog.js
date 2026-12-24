export const project = 'Pancreator'

const run = { key: 'run', label: 'Run ID', required: true, example: 'run-001' }
const worktree = {
  key: 'worktree',
  label: 'Worktree',
  flag: '--worktree',
  placeholder: 'name',
}
const dryRun = (...steps) => ({ add: ['--dry-run'], steps })
const readOnly = { readOnly: true }
const runPreview = {
  replace: ['status'],
  omit: ['note', 'worktree'],
  steps: ['Show the current run status without changing it.'],
}
const inspect = (
  id,
  category,
  name,
  icon,
  args,
  steps,
  fields = [],
  installation = 'any',
) => ({
  id,
  category,
  name,
  icon,
  description: typeof steps[0] === 'string' ? steps[0] : steps[0].text,
  argv: ['./bin/pan', ...args],
  fields,
  steps,
  preview: readOnly,
  installation,
})
const action = (label, args, steps, options = {}) => ({
  label,
  args,
  steps,
  ...options,
})
const actions = (options) => ({ key: 'action', label: 'Action', options })

function maintenance(name, prose) {
  const scan = prose
    ? 'Scan eligible operator prose in the workspace and runtime.'
    : 'Detect languages and scan eligible workspace source files.'
  return {
    id: name,
    category: 'Utilities',
    name: prose ? 'Prose cleanup' : 'Code style',
    icon: prose ? 'type' : 'sparkles',
    description: scan,
    argv: ['./bin/pan', name],
    installation: prose ? 'self' : 'any',
    fields: [
      actions([
        action(
          'Repair',
          ['repair'],
          [
            'Resolve the workspace and scan the requested scope for editable findings.',
            'If editable findings exist, run cursor-agent using the librarian model mapping and allow it to edit the scoped files.',
            prose
              ? 'After repair, or when no agent is needed, inspect the full scope and record a checkpoint if it passes.'
              : 'After a successful agent repair, inspect the full scope and record a checkpoint if it passes.',
          ],
          {
            confirm: 'Allow cursor-agent to edit files in this workspace?',
            preview: {
              replace: ['scan'],
              steps: [scan, 'Report findings in the requested scope.'],
            },
          },
        ),
        action(
          'Scan',
          ['scan'],
          [scan, 'Report findings in the requested scope.'],
          { preview: readOnly },
        ),
        action(
          'Checkpoint',
          ['checkpoint'],
          [
            'Resolve the selected workspace and scan the full eligible set.',
            'Refuse the checkpoint if editable findings remain. Otherwise save file digests and HEAD in the runtime checkpoint.',
          ],
          {
            confirm: 'Record the checkpoint if the full scan passes?',
            preview: dryRun(
              'Scan the full checkpoint scope and report whether and where a checkpoint would be written.',
            ),
          },
        ),
      ]),
      {
        key: 'scope',
        label: 'Scope',
        when: ['Repair', 'Scan'],
        options: [
          { label: 'Since last checkpoint', args: [] },
          { label: 'All files', args: ['--all'] },
          { label: 'Since a Git ref', args: [] },
        ],
      },
      {
        key: 'since',
        label: 'Since ref',
        flag: '--since',
        placeholder: 'HEAD~1',
        when: ['Repair', 'Scan'],
        requires: { scope: 'Since a Git ref' },
        required: true,
        example: 'HEAD',
      },
      worktree,
    ],
  }
}

const debloat = {
  id: 'debloat',
  category: 'Utilities',
  name: 'Debloat',
  icon: 'scissors',
  description:
    'Inventory facilities, record the operator’s selection, and verify its removal.',
  argv: ['./bin/pan', 'debloat'],
  installation: 'self',
  fields: [
    actions([
      action(
        'Scan',
        ['scan'],
        [
          'Build the facility and reference graph, collect usage evidence for the selected window, and assess candidates.',
          'Write candidates.json and report.md in a new runtime session.',
        ],
        {
          confirm: 'Create a Debloat scan session?',
          preview: dryRun(
            'Compute the candidate list and show the proposed session paths.',
          ),
        },
      ),
      action(
        'Apply selection',
        ['apply'],
        [
          'Validate the recorded selection and its workspace. Rebuild the reference graph and write closure.json.',
          'Launch cursor-agent using the librarian model mapping to remove the listed facilities and repair references.',
          'If the agent succeeds, check for surviving paths and references and write verification.json.',
        ],
        {
          confirm:
            'Remove the selected facilities and repair their references?',
          preview: dryRun(
            'Validate the recorded selection and compute the closure, including proposed removals and edits.',
          ),
        },
      ),
      action(
        'Impact',
        ['impact'],
        [
          'Read the recorded scan and selection and rebuild the reference graph in the session workspace.',
          'Compute the removal closure and write closure.json.',
        ],
        {
          confirm: 'Record the computed removal closure?',
          preview: dryRun(
            'Compute and display the closure for the recorded selection.',
          ),
        },
      ),
      action(
        'Verify',
        ['verify'],
        [
          'Read the recorded scan and closure. Check for surviving paths, symbols and references in the session workspace.',
          'Write verification.json and return failure if the removal is incomplete.',
        ],
        {
          confirm: 'Record the removal verification?',
          preview: dryRun(
            'Check surviving paths, symbols and references and report the proposed verification.',
          ),
        },
      ),
      action(
        'Select',
        ['select'],
        [
          'Check that each facility is a candidate and that its assessment or adjudication permits selection.',
          'Add the approved facilities to selection.json.',
        ],
        {
          confirm: 'Record these facilities as selected?',
          preview: dryRun(
            'Validate candidates and show the resulting selection and record path.',
          ),
        },
      ),
      action(
        'Adjudicate',
        ['adjudicate'],
        [
          'Validate the unclear candidate, verdict, reason and evidence against the scan record.',
          'Create or replace the candidate’s entry in adjudication.json.',
        ],
        {
          confirm: 'Record this adjudication?',
          preview: dryRun(
            'Validate the adjudication and show the resulting record and path.',
          ),
        },
      ),
    ]),
    {
      key: 'days',
      label: 'Days',
      flag: '--days',
      placeholder: '1–365',
      when: ['Scan'],
      integer: [1, 365],
    },
    { ...worktree, when: ['Scan', 'Apply selection'] },
    {
      key: 'session',
      label: 'Session ID',
      flag: '--session',
      required: true,
      when: ['Apply selection', 'Impact', 'Verify', 'Select', 'Adjudicate'],
    },
    {
      key: 'facility',
      label: 'Facility ID',
      flag: '--facility',
      required: true,
      when: ['Select', 'Adjudicate'],
    },
    {
      key: 'verdict',
      label: 'Verdict',
      when: ['Adjudicate'],
      options: [
        { label: 'Remove', args: ['--verdict', 'remove'] },
        { label: 'Keep', args: ['--verdict', 'keep'] },
      ],
    },
    {
      key: 'reason',
      label: 'Reason',
      flag: '--reason',
      required: true,
      when: ['Adjudicate'],
    },
    {
      key: 'evidence',
      label: 'Evidence',
      flag: '--evidence',
      required: true,
      when: ['Adjudicate'],
    },
  ],
}

export const installationUpdate = {
  id: 'installation-update',
  category: 'Installation',
  name: 'Manage installations',
  icon: 'hard-drive',
  description:
    'Inspect the source checkout and registered embedded installations.',
  argv: ['./bin/update', '--skip-shell-alias'],
  installation: 'embedded',
  targetFlag: '--target',
  fields: [],
  confirm: 'Apply the indexed update to this embedded installation?',
  steps: [
    'Check the selected installation marker against the source checkout’s VERSION and release index. Refuse an ineligible or changed update.',
    'Archive the indexed release commit and run its bin/install --update. Stage and build its payload before installing it.',
    'Reconcile the harness payload and host projections, back up local payload edits, maintain runtime records and write the new installation marker.',
    'Refresh version, worktrees, diagnostics and update eligibility after the attempt.',
  ],
  preview: dryRun(
    'Check the marker, indexed commits and fast-forward ancestry. Report eligibility and the intended release.',
  ),
}

export const commands = [
  inspect(
    'runs',
    'Workflows',
    'List runs',
    'list',
    ['list'],
    [
      'Read the run records for the selected installation and print their status.',
    ],
  ),
  inspect(
    'status',
    'Workflows',
    'Run status',
    'activity',
    ['status'],
    [
      'Read the named run and summarize its stage, gate, worker and outstanding actions.',
    ],
    [run],
  ),
  inspect(
    'goal-status',
    'Workflows',
    'Goal status',
    'target',
    ['goal', 'status'],
    [
      'Read the foreground goal for the selected workspace and assess the current snapshot against its recorded proof.',
    ],
    [
      { key: 'goal', label: 'Goal ID', required: true, example: 'goal-001' },
      worktree,
    ],
  ),
  inspect(
    'inbox',
    'Workflows',
    'Operator inbox',
    'inbox',
    ['inbox'],
    [
      'Read queued and archived operator requests and render the inbox listing.',
    ],
  ),
  inspect(
    'context',
    'Workflows',
    'Invocation card',
    'file-text',
    ['context', 'card'],
    [
      'Read a recorded invocation contract from the run snapshot.',
      {
        field: 'invocation',
        present: true,
        text: 'Render the card for the requested invocation ID.',
      },
      {
        field: 'invocation',
        present: false,
        text: 'Resolve the active invocation and render its card.',
      },
    ],
    [run, { key: 'invocation', label: 'Invocation ID', flag: '--invocation' }],
  ),
  inspect(
    'observations',
    'Workflows',
    'Review observations',
    'eye',
    ['observations'],
    [
      'Read test observations and their dispositions across runs and report unresolved observations by default.',
    ],
    [
      {
        key: 'scope',
        label: 'Scope',
        options: [
          { label: 'Unresolved', args: [] },
          { label: 'All', args: ['--all'] },
        ],
      },
    ],
  ),
  inspect(
    'involvement',
    'Workflows',
    'Operator involvement',
    'user-round',
    ['involvement'],
    [
      'Read the installation’s involvement settings and list the active profile and available policies.',
    ],
  ),
  inspect(
    'verification',
    'Checks',
    'Verification profile',
    'clipboard-check',
    ['verification'],
    [
      'Inspect verification settings.',
      {
        field: 'run',
        present: true,
        text: 'Read the run and report its verification level and gates.',
      },
      {
        field: 'run',
        present: false,
        text: 'List the available verification levels and the active default.',
      },
    ],
    [{ ...run, required: false }],
  ),
  inspect(
    'repository-checks',
    'Checks',
    'Repository check configuration',
    'file-check',
    ['repository-check', 'validate'],
    [
      'Load and validate the selected installation’s repository check profiles.',
    ],
  ),
  inspect(
    'validate',
    'Checks',
    'Validate harness',
    'list-checks',
    ['validate'],
    [
      'Validate configuration, workflow definitions, governance and host projection drift. Report errors and warnings.',
    ],
  ),
  {
    id: 'docs-index',
    category: 'Checks',
    name: 'Function index',
    icon: 'book-text',
    description:
      'Check or regenerate the index of Pancreator source functions.',
    argv: ['./bin/pan', 'docs', 'index'],
    installation: 'self',
    fields: [
      actions([
        action(
          'Check',
          ['--check'],
          [
            'Render the expected function index from src/ and compare it with the existing files.',
          ],
          { preview: readOnly },
        ),
        action(
          'Regenerate',
          ['--write'],
          [
            'Render the function index from src/, write changed pages and remove obsolete pages, then check the result.',
          ],
          {
            confirm: 'Regenerate the function index?',
            preview: {
              replace: ['--check'],
              steps: [
                'Render the expected index and report files that differ or are missing.',
              ],
            },
          },
        ),
      ]),
    ],
  },
  {
    id: 'host',
    category: 'Installation',
    name: 'Execution environment',
    icon: 'monitor',
    description:
      'Show enabled hosts or switch the selected installation to another client. Existing runs keep their original executor.',
    argv: ['./bin/pan', 'host'],
    installation: 'any',
    fields: [
      actions([
        action(
          'Show current',
          [],
          [
            'Resolve and print the hosts enabled in the installation configuration.',
          ],
          { preview: readOnly },
        ),
        ...['Codex', 'Cursor', 'VS Code', 'Claude Code'].map((label, index) =>
          action(
            label,
            [['codex', 'cursor', 'vscode', 'claude'][index]],
            [
              'Resolve the requested host and its pipeline. Check changed projection paths and local configuration for tracked files or invalid targets.',
              'Regenerate the host projections and write the host and execution host to local overrides. Restore projection files if the write fails.',
            ],
            {
              confirm: `Switch this installation to ${label}?`,
              preview: dryRun(
                'Resolve the requested host and report the local override and projection files the switch would change.',
              ),
            },
          ),
        ),
      ]),
    ],
  },
  inspect(
    'worktrees',
    'Installation',
    'Worktrees',
    'git-branch',
    ['worktree', 'list'],
    [
      'Read the managed worktree index and report Git registration, current commit and dirty state for each entry.',
    ],
  ),
  inspect(
    'models',
    'Installation',
    'Persona models',
    'users',
    ['models'],
    [
      'Load the active pipeline and report effective persona model mappings and local projection status.',
    ],
  ),
  inspect(
    'doctor',
    'Installation',
    'Doctor',
    'stethoscope',
    ['doctor'],
    [
      'Validate the installation and resolve its pipeline, then probe the tools and advisory checks relevant to the configured host and executors.',
    ],
  ),
  {
    id: 'schedule',
    category: 'Installation',
    name: 'Schedules',
    icon: 'calendar-clock',
    description: 'Inspect configured jobs and schedule alerts.',
    argv: ['./bin/pan', 'schedule'],
    installation: 'any',
    fields: [
      actions([
        action(
          'List jobs',
          ['list'],
          [
            'Resolve local and shared schedule settings and list the configured jobs.',
          ],
          { preview: readOnly },
        ),
        action(
          'Status',
          ['status'],
          ['Read the schedule alert records and report outstanding alerts.'],
          { preview: readOnly },
        ),
      ]),
    ],
  },
  debloat,
  maintenance('style', false),
  maintenance('conform', true),
  {
    id: 'cleanup',
    category: 'Utilities',
    name: 'Runtime cleanup',
    icon: 'eraser',
    description: 'Plan or apply retention rules to local runtime artifacts.',
    argv: ['./bin/pan', 'cleanup'],
    installation: 'self',
    fields: [
      actions([
        action(
          'Report plan',
          [],
          [
            'Resolve the retention rules and list eligible deletions, compactions, worktree removals and runtime migrations.',
          ],
          { preview: readOnly },
        ),
        action(
          'Apply the plan',
          ['--apply'],
          [
            'Resolve the retention rules and recompute the plan for the selected classes.',
            'Delete expired paths, compact eligible shell logs and remove eligible worktrees.',
            'If inbox history was selected, reconcile and migrate surviving inbox items. Standardize runtime filenames and update references where the selected classes call for it.',
          ],
          {
            confirm: 'Apply this cleanup plan?',
            preview: {
              replace: [],
              steps: [
                'Resolve the retention rules and list eligible deletions, compactions, worktree removals and runtime migrations.',
              ],
            },
          },
        ),
      ]),
      {
        key: 'days',
        label: 'Days',
        flag: '--days',
        integer: [1, Number.MAX_SAFE_INTEGER],
      },
      {
        key: 'className',
        label: 'Class',
        flag: '--class',
        placeholder: 'workflow-runs',
      },
    ],
  },
  inspect(
    'help',
    'Reference',
    'Command reference',
    'book-open',
    ['help'],
    ['Print the CLI’s usage and option reference.'],
  ),
  {
    id: 'lint',
    category: 'Harness',
    name: 'Lint checks',
    icon: 'list-checks',
    description:
      'Run the target’s static profile for lint, formatting and type checks. Use Code style to repair style findings.',
    argv: ['./bin/pan', 'repository-check'],
    installation: 'embedded',
    fields: [
      actions([
        action(
          'Validate configuration',
          ['validate'],
          ['Check the installation’s repository check profiles.'],
          { preview: readOnly },
        ),
        action(
          'Run static checks',
          ['static'],
          [
            'Run the probes and commands configured by this repository and report failures with the log path.',
          ],
          {
            confirm: 'Run the repository’s configured static commands?',
            preview: {
              replace: ['validate'],
              omit: ['worktree'],
              steps: [
                'Validate the installation’s check configuration without running repository commands.',
              ],
            },
          },
        ),
      ]),
      { ...worktree, when: ['Run static checks'] },
    ],
  },
  {
    id: 'manage-run',
    category: 'Harness',
    name: 'Manage run',
    icon: 'circle-pause',
    description:
      'Inspect, pause or resume a workflow. Use List runs to find the run ID.',
    argv: ['./bin/pan'],
    installation: 'embedded',
    fields: [
      actions([
        action(
          'Status',
          ['status'],
          ['Show the stage and outstanding actions for this run.'],
          { preview: readOnly },
        ),
        action(
          'Pause',
          ['pause'],
          ['Record an operator pause and preserve the pending action.'],
          {
            confirm: 'Pause this run as the operator?',
            preview: runPreview,
          },
        ),
        action(
          'Resume',
          ['resume'],
          [
            'Resume the paused run. This can accept workspace changes made during the pause.',
            'Continue supervision in the original client using the reported next command.',
          ],
          {
            confirm:
              'Resume this run and accept any workspace changes made during the pause?',
            preview: runPreview,
          },
        ),
      ]),
      run,
      { key: 'note', label: 'Pause reason', flag: '--note', when: ['Pause'] },
      { ...worktree, when: ['Resume'] },
    ],
  },
]

const harnessIds = [
  'host',
  'style',
  'lint',
  'runs',
  'manage-run',
  'goal-status',
]

export function navigationFor(installation) {
  if (installation.kind !== 'embedded') {
    return [
      installationUpdate,
      ...commands.filter((entry) => entry.installation !== 'embedded'),
    ]
  }

  // Manage run and Lint checks include the standalone inspections.
  const harness = harnessIds.map((id) => ({
    ...commands.find((entry) => entry.id === id),
    category: 'Harness',
    defaultAction: id === 'style' ? 'Scan' : undefined,
  }))
  const remaining = commands.filter(
    ({ id, installation }) =>
      installation === 'any' &&
      !harnessIds.includes(id) &&
      id !== 'status' &&
      id !== 'repository-checks',
  )
  return [...harness, installationUpdate, ...remaining]
}
