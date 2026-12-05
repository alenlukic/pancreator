import { invariant } from '../errors.js'
import type { ParsedPersonaMapping } from './mapping.js'

/** Project Cursor's model specification verbatim after grammar validation. */
export function resolveCursorModelSlug(
  mapping: ParsedPersonaMapping,
  source = 'persona mapping',
): string {
  invariant(
    mapping.executor === 'cursor' || mapping.executor === 'cursor-cli',
    `${source} MUST use the cursor or cursor-cli executor before model resolution.`,
    { code: 'INVALID_PIPELINE_CONFIG' },
  )
  return mapping.model_spec
}
