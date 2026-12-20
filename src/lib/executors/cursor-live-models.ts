import { isRecord } from '../io.js'
import { probeEnvironment } from './cursor-auth.js'
import { parsePersonaMapping } from './mapping.js'

const MODEL_ENDPOINT = 'https://api.cursor.com/v1/models'

export interface LiveModelCheck {
  status: 'verified' | 'unverified'
  source: string
  unverified: Array<{ spec: string; personas: string[]; reason: string }>
  reason?: string
}

/**
 * Compare the active Cursor mappings against Cursor's current account list.
 * The endpoint covers recommended cloud models, so absence is inconclusive
 * for IDE subagents. Never persist the response or report credentials.
 */
export async function checkLiveCursorModels(
  root: string,
  personas: Record<string, string>,
  fetchModels: typeof fetch = fetch,
): Promise<LiveModelCheck> {
  const grouped = new Map<string, string[]>()

  for (const [persona, raw] of Object.entries(personas)) {
    const mapping = parsePersonaMapping(raw, persona)

    if (
      (mapping.executor !== 'cursor' && mapping.executor !== 'cursor-cli') ||
      (mapping.executor === 'cursor' && mapping.model_spec === 'inherit')
    ) {
      continue
    }

    const names = grouped.get(mapping.model_spec) ?? []
    names.push(persona)
    grouped.set(mapping.model_spec, names)
  }

  if (grouped.size === 0) {
    return { status: 'verified', source: MODEL_ENDPOINT, unverified: [] }
  }

  const key = (probeEnvironment(root) ?? process.env).CURSOR_API_KEY

  if (!key) {
    return {
      status: 'unverified',
      source: MODEL_ENDPOINT,
      unverified: [],
      reason:
        'CURSOR_API_KEY is unavailable; live model verification was not performed.',
    }
  }

  let entries: unknown

  try {
    const response = await fetchModels(MODEL_ENDPOINT, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })

    if (!response.ok) {
      return {
        status: 'unverified',
        source: MODEL_ENDPOINT,
        unverified: [],
        reason: `Cursor model lookup returned HTTP ${response.status}.`,
      }
    }
    const payload: unknown = await response.json()
    entries = isRecord(payload) ? payload.items : undefined

    if (!Array.isArray(entries)) {
      throw new Error('Invalid model list response')
    }
  } catch {
    return {
      status: 'unverified',
      source: MODEL_ENDPOINT,
      unverified: [],
      reason: 'Cursor model lookup failed or returned an invalid response.',
    }
  }

  const models = (entries as unknown[]).filter(isRecord)
  const unverified: LiveModelCheck['unverified'] = []

  for (const [spec, names] of grouped) {
    const mapping = parsePersonaMapping(spec)
    const direct = models.find((entry) => entry.id === mapping.model)
    const aliases = models.filter(
      (entry) =>
        Array.isArray(entry.aliases) && entry.aliases.includes(mapping.model),
    )

    const model = direct ?? (aliases.length === 1 ? aliases[0] : undefined)
    let reason: string | undefined

    if (!model) {
      reason =
        aliases.length > 1
          ? 'Model alias is ambiguous in the account list.'
          : 'Model is absent from the account list; IDE availability is unknown.'
    } else if (mapping.model_spec.includes('[')) {
      const parameters = Array.isArray(model.parameters)
        ? model.parameters.filter(isRecord)
        : []

      for (const [name, value] of Object.entries(mapping.options)) {
        const parameter = parameters.find((item) => item.id === name)

        if (
          !parameter ||
          !Array.isArray(parameter.values) ||
          !parameter.values.some(
            (item) => isRecord(item) && item.value === value,
          )
        ) {
          reason = `Parameter ${name}=${value} is absent from the account list.`
          break
        }
      }

      if (
        !reason &&
        parameters.some(
          (parameter) =>
            typeof parameter.id === 'string' &&
            !(parameter.id in mapping.options),
        )
      ) {
        reason =
          'The bracketed specification omits parameters in the account list.'
      }
      const variants = Array.isArray(model.variants)
        ? model.variants.filter(isRecord)
        : []

      if (!reason && variants.length === 0) {
        reason = 'The account list does not provide model variants.'
      }

      if (
        !reason &&
        !variants.some((variant) => {
          const params = Array.isArray(variant.params)
            ? variant.params.filter(isRecord)
            : []
          return Object.entries(mapping.options).every(([name, value]) =>
            params.some((param) => param.id === name && param.value === value),
          )
        })
      ) {
        reason = 'The parameter combination is absent from the account list.'
      }
    }

    if (reason) {
      unverified.push({ spec, personas: names.sort(), reason })
    }
  }

  return {
    status: unverified.length === 0 ? 'verified' : 'unverified',
    source: MODEL_ENDPOINT,
    unverified,
  }
}
