// Bound the expanded argument list before sending it to the operating system.
const MAX_TRACK_IDS = 10_000

function expandTrackIds(value) {
  const ids = []

  for (const token of value.split(/[ ,]+/)) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token)

    if (!match) {
      throw new Error(
        'Use track IDs or ranges like 9780-9800, separated by commas or spaces.',
      )
    }

    const start = Number(match[1])
    const end = Number(match[2] ?? match[1])

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new Error('Track ID is too large.')
    }

    if (end < start) {
      throw new Error(`Range end must be at least its start: ${token}`)
    }

    if (end - start + 1 > MAX_TRACK_IDS - ids.length) {
      throw new Error('Enter at most 10,000 track IDs per run.')
    }

    for (let id = start; id <= end; id++) {
      ids.push(String(id))
    }
  }

  return ids
}

function selectedOption(field, value) {
  return field?.options?.find(
    (entry) => entry.label === (value || field.options[0].label),
  )
}

export function flow(command, values, dryRun = false) {
  const fields = command.fields ?? []
  const selector = fields.find((field) => field.key === 'action')
  const selected = selectedOption(selector, values.action)

  if (selector && !selected) {
    throw new Error('Unknown action.')
  }

  const preview = selected?.preview ?? command.preview
  const visible = fields.filter(
    (field) =>
      (!field.when || field.when.includes(selected?.label)) &&
      (!field.requires ||
        Object.entries(field.requires).every(([key, required]) => {
          const dependency = fields.find((entry) => entry.key === key)
          return selectedOption(dependency, values[key])?.label === required
        })),
  )
  const summary =
    (dryRun && preview?.steps) || selected?.steps || command.steps || []
  const steps = summary.flatMap((step) => {
    if (typeof step === 'string') {
      return [step]
    }
    const present =
      typeof values[step.field] === 'string' &&
      Boolean(values[step.field].trim())
    return present === step.present ? [step.text] : []
  })
  return { fields: visible, selected, preview, steps }
}

// Shared by the browser and the server. Only trusted context supplies target paths.
export function build(command, values, { dryRun = false, target } = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Unexpected parameters.')
  }

  const { fields, selected, preview, steps } = flow(command, values, dryRun)
  if (typeof dryRun !== 'boolean' || (dryRun && !preview)) {
    throw new Error('This action has no dry run.')
  }

  const extra = Object.keys(values).filter(
    (key) => !fields.some((field) => field.key === key),
  )

  if (extra.length) {
    throw new Error(`Unexpected parameters: ${extra.join(', ')}.`)
  }

  const argv = [...command.argv]
  const env = {}
  let confirmation = dryRun ? undefined : (selected?.confirm ?? command.confirm)

  if (command.targetFlag) {
    if (!target) {
      throw new Error('Select a registered embedded installation.')
    }

    argv.push(command.targetFlag, target)
  }

  for (const field of fields) {
    if (dryRun && preview.omit?.includes(field.key)) {
      continue
    }
    if (
      command.id === 'debloat' &&
      values.action === 'Select' &&
      field.key === 'facility' &&
      Array.isArray(values.facility)
    ) {
      const ids = [...new Set(values.facility)]
      if (
        !ids.length ||
        ids.length > 2000 ||
        ids.some(
          (id) =>
            typeof id !== 'string' ||
            !/^[a-z][a-z0-9-]*:[^\x00-\x1f\x7f]{1,2048}$/u.test(id),
        )
      )
        throw new Error('Choose between 1 and 2000 valid facilities.')
      for (const id of ids) argv.push('--facility', id)
      argv.push('--replace')
      continue
    }
    const raw = values[field.key] ?? ''

    if (
      typeof raw !== 'string' ||
      raw.length > 2048 ||
      /[\x00-\x1f\x7f]/.test(raw)
    ) {
      throw new Error(`Invalid value for ${field.label}`)
    }

    const value = raw.trim()

    if (field.options) {
      const option = selectedOption(field, value)

      if (!option) {
        throw new Error(`Unknown option for ${field.label}`)
      }

      argv.push(
        ...((dryRun && field.key === 'action' && preview.replace) ||
          option.args),
      )
      if (!dryRun) {
        confirmation ||= option.confirm
      }
    } else if (!value) {
      if (field.required) {
        throw new Error(`Enter a value for ${field.label}.`)
      }
    } else {
      if (value.startsWith('-')) {
        throw new Error(`${field.label} cannot start with a dash.`)
      }

      if (field.integer) {
        const [min, max] = field.integer
        if (
          !/^\d+$/.test(value) ||
          !Number.isSafeInteger(Number(value)) ||
          Number(value) < min ||
          Number(value) > max
        ) {
          throw new Error(
            `${field.label} must be a whole number between ${min} and ${max}.`,
          )
        }
      }

      if (field.env) {
        if (!/^[1-9]\d{0,2}$/.test(value)) {
          throw new Error(
            `${field.label} must be a whole number from 1 to 999.`,
          )
        }

        env[field.env] = value
      } else {
        if (field.flag) {
          argv.push(field.flag)
        }

        if (field.type === 'ids') {
          argv.push(...expandTrackIds(value))
        } else {
          argv.push(value)
        }
      }
    }
  }

  if (dryRun && preview.add) {
    argv.push(...preview.add)
  }

  if (command.id === 'debloat' && values.action === 'Scan' && !dryRun)
    argv.push('--json')
  const line = [
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ...argv.map((arg) =>
      /^[a-zA-Z0-9_./:=+-]+$/.test(arg)
        ? arg
        : `'${arg.replaceAll("'", "'\\''")}'`,
    ),
  ].join(' ')

  return { argv, line, confirmation, env, steps }
}
