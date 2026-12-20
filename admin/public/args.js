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

// Shared by the preview and the server. Only the server's catalog can supply flags.
export function build(command, values) {
  const fields = command.fields ?? []

  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Unexpected parameters.')
  }

  const extra = Object.keys(values).filter(
    (key) => !fields.some((field) => field.key === key),
  )

  if (extra.length) {
    throw new Error(`Unexpected parameters: ${extra.join(', ')}.`)
  }

  const argv = [...command.argv]
  const env = {}
  let confirmation = command.confirm

  for (const field of fields) {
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
      const option = field.options.find(
        (entry) => entry.label === (value || field.options[0].label),
      )

      if (!option) {
        throw new Error(`Unknown option for ${field.label}`)
      }

      argv.push(...option.args)
      confirmation ||= option.confirm
    } else if (!value) {
      if (field.required) {
        throw new Error(`Enter a value for ${field.label}.`)
      }
    } else {
      if (value.startsWith('-')) {
        throw new Error(`${field.label} cannot start with a dash.`)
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

  const line = [
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    ...argv.map((arg) =>
      /^[a-zA-Z0-9_./:=+-]+$/.test(arg)
        ? arg
        : `'${arg.replaceAll("'", "'\\''")}'`,
    ),
  ].join(' ')

  return { argv, line, confirmation, env }
}
