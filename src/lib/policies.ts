import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import { invariant } from './errors.js'
import {
  isDirectory,
  isRecord,
  readJson,
  readText,
  resolveInside,
  sha256,
} from './io.js'
import type {
  Policy,
  PolicyArtifactAuthority,
  PolicyGuidance,
  PolicyLookupOmission,
  PolicyLookupRow,
  PolicyLookupTable,
  PolicyRequirement,
  RunContract,
} from './types.js'
import { normalizePolicyInstructions } from './policy-instructions.js'
import { isSelfDevelopmentInstallation } from './project-config.js'
import { isValidPolicyRequirement } from './requirements/types.js'
import {
  detectWorkspaceTechnologies as detectTechnologies,
  supportedTechnologyIds,
} from './technologies.js'

/** Run contracts a policy lookup row MAY require. */
export const RUN_CONTRACT_IDS = new Set<RunContract>([
  'technical_director',
  'long_horizon',
])

interface PolicyContext {
  persona: string
  workflow: string
  stage: string
  technologies?: string[]
  /**
   * Contracts the active run abides by. Absent or empty means no
   * contract-scoped row applies, which is the case for every standalone
   * non-workflow invocation.
   */
  contracts?: RunContract[]
  operator_artifacts?: 'requested' | 'suppressed'
  /** The worker reads a lean card, so lean-only omissions apply. */
  lean?: boolean
}

/**
 * Return the ids of the languages detected in the workspace at `root`, the
 * technology set lookup rows with a `technology` field match against.
 */
export function detectWorkspaceTechnologies(root: string): Set<string> {
  return new Set(
    detectTechnologies(root).languages.map((language) => language.id),
  )
}

interface PolicyGuidanceSource {
  path: string
  start_heading?: string
  end_heading?: string
  read_trigger?: string
}

function matches(pattern: string, value: string): boolean {
  return pattern === '*' || pattern === value
}

/**
 * Trigger used when a policy declares no `read_trigger`. A generated
 * target-repository policy has no author to write one, so the fallback keeps the
 * reference readable instead of failing resolution.
 */
function defaultReadTrigger(policyId: string): string {
  return `Read this guidance before work that ${policyId} governs.`
}

/**
 * Identity of one file for memo invalidation: inode, size, and modification
 * time in nanoseconds. An atomic rename replaces the inode, and a rewrite in
 * place changes the size or the timestamp, so an edit inside one process is
 * always observed on the next load without a reset hook to remember.
 */
function fileIdentity(absolutePath: string): string {
  try {
    const stats = statSync(absolutePath, { bigint: true })

    return `${stats.ino}:${stats.size}:${stats.mtimeNs}`
  } catch {
    return 'absent'
  }
}

/** One guidance selection, memoized by the identity of the file it read. */
interface GuidanceSelection {
  content: string
  content_sha256: string
  line_count: number
  byte_length: number
}

const guidanceSelections = new Map<string, GuidanceSelection>()

/**
 * Read, slice, and hash one guidance selection at most once per process for a
 * given file state. Several policies select from one handbook and a single
 * command resolves many contexts, so the same immutable bytes were read and
 * hashed repeatedly.
 */
function guidanceSelection(
  absolutePath: string,
  definition: PolicyGuidanceSource,
  source: string,
): GuidanceSelection {
  const key = JSON.stringify([
    absolutePath,
    fileIdentity(absolutePath),
    definition.start_heading ?? null,
    definition.end_heading ?? null,
  ])
  const memoized = guidanceSelections.get(key)

  if (memoized) {
    return memoized
  }

  const fullContent = readText(absolutePath).trim()
  let startIndex = 0
  let endIndex = fullContent.length

  if (definition.start_heading) {
    startIndex = fullContent.indexOf(definition.start_heading)

    invariant(
      startIndex >= 0,
      `${source}.start_heading was not found in ${definition.path}.`,
      { code: 'INVALID_POLICY' },
    )
  }

  if (definition.end_heading) {
    endIndex = fullContent.indexOf(definition.end_heading, startIndex)

    invariant(
      endIndex >= 0,
      `${source}.end_heading was not found in ${definition.path}.`,
      { code: 'INVALID_POLICY' },
    )
  }

  invariant(
    endIndex > startIndex,
    `${source} MUST select non-empty guidance from ${definition.path}.`,
    { code: 'INVALID_POLICY' },
  )

  const content = fullContent.slice(startIndex, endIndex).trim()
  const selection: GuidanceSelection = {
    content,
    content_sha256: sha256(content),
    line_count: content.split('\n').length,
    byte_length: Buffer.byteLength(content, 'utf8'),
  }

  guidanceSelections.set(key, selection)

  return selection
}

function parseGuidanceSource(
  root: string,
  policyId: string,
  value: unknown,
  source: string,
  readPaths?: string[],
): PolicyGuidance {
  invariant(isRecord(value), `${source} MUST be an object.`, {
    code: 'INVALID_POLICY',
  })
  invariant(
    typeof value.path === 'string' && value.path.length > 0,
    `${source}.path MUST be a non-empty string.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    value.start_heading === undefined ||
      (typeof value.start_heading === 'string' &&
        value.start_heading.length > 0),
    `${source}.start_heading MUST be a non-empty string when present.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    value.end_heading === undefined ||
      (typeof value.end_heading === 'string' && value.end_heading.length > 0),
    `${source}.end_heading MUST be a non-empty string when present.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    value.read_trigger === undefined ||
      (typeof value.read_trigger === 'string' &&
        value.read_trigger.trim().length > 0),
    `${source}.read_trigger MUST be a non-empty string when present.`,
    { code: 'INVALID_POLICY' },
  )

  const definition = value as unknown as PolicyGuidanceSource
  const absolutePath = resolveInside(root, definition.path)
  const selection = guidanceSelection(absolutePath, definition, source)

  readPaths?.push(absolutePath)

  return {
    source_path: definition.path,
    content: selection.content,
    reference: {
      ...(definition.start_heading
        ? { start_heading: definition.start_heading }
        : {}),
      ...(definition.end_heading
        ? { end_heading: definition.end_heading }
        : {}),
      content_sha256: selection.content_sha256,
      line_count: selection.line_count,
      byte_length: selection.byte_length,
      read_trigger: definition.read_trigger ?? defaultReadTrigger(policyId),
    },
  }
}

function validAuthorityPath(value: string): boolean {
  return (
    value.length > 0 &&
    !path.isAbsolute(value) &&
    !value.split(/[\\/]/u).includes('..')
  )
}

function parseArtifactAuthority(
  value: unknown,
  source: string,
): PolicyArtifactAuthority {
  invariant(isRecord(value), `${source} MUST be an object.`, {
    code: 'INVALID_POLICY',
  })

  if (value.pr_description === undefined) {
    return {}
  }

  invariant(
    isRecord(value.pr_description),
    `${source}.pr_description MUST be an object.`,
    { code: 'INVALID_POLICY' },
  )

  const definition = value.pr_description

  invariant(
    definition.template_path === undefined ||
      (typeof definition.template_path === 'string' &&
        validAuthorityPath(definition.template_path)),
    `${source}.pr_description.template_path MUST be a safe workspace-relative path.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    definition.instruction_paths === undefined ||
      (Array.isArray(definition.instruction_paths) &&
        definition.instruction_paths.every(
          (item) => typeof item === 'string' && validAuthorityPath(item),
        )),
    `${source}.pr_description.instruction_paths MUST contain safe workspace-relative paths.`,
    { code: 'INVALID_POLICY' },
  )

  return {
    pr_description: {
      ...(typeof definition.template_path === 'string'
        ? { template_path: definition.template_path }
        : {}),
      ...(Array.isArray(definition.instruction_paths)
        ? { instruction_paths: definition.instruction_paths as string[] }
        : {}),
    },
  }
}

function parsePolicy(
  root: string,
  value: unknown,
  source: string,
  readPaths?: string[],
): Policy {
  invariant(isRecord(value), `${source}: policy MUST be an object.`, {
    code: 'INVALID_POLICY',
  })
  invariant(
    typeof value.id === 'string' && value.id.length > 0,
    `${source}: policy id MUST be a non-empty string.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    typeof value.title === 'string' && value.title.length > 0,
    `${source}: policy title MUST be a non-empty string.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    value.severity === 'hard' || value.severity === 'soft',
    `${source}: policy severity MUST be hard or soft.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    typeof value.summary === 'string' && value.summary.length > 0,
    `${source}: policy summary MUST be a non-empty string.`,
    { code: 'INVALID_POLICY' },
  )

  const instructions = normalizePolicyInstructions(
    value.instructions,
    `${source}: policy instructions`,
    { policyId: value.id, defaultLoad: value.load },
  )

  invariant(
    value.extension_id === undefined ||
      (typeof value.extension_id === 'string' &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.extension_id)),
    `${source}: extension_id MUST use lowercase hyphenated words when present.`,
    { code: 'INVALID_POLICY' },
  )
  invariant(
    value.target_extension === undefined ||
      (typeof value.target_extension === 'string' &&
        value.target_extension.length > 0),
    `${source}: target_extension MUST be a non-empty string when present.`,
    { code: 'INVALID_POLICY' },
  )

  let requirements: PolicyRequirement[] | undefined
  let guidance: PolicyGuidance[] | undefined
  let artifactAuthority: PolicyArtifactAuthority | undefined

  if (value.artifact_authority !== undefined) {
    artifactAuthority = parseArtifactAuthority(
      value.artifact_authority,
      `${source}:artifact_authority`,
    )
  }

  if (value.guidance_sources !== undefined) {
    invariant(
      Array.isArray(value.guidance_sources),
      `${source}: guidance_sources MUST be an array when present.`,
      { code: 'INVALID_POLICY' },
    )

    const policyId = value.id

    guidance = value.guidance_sources.map((item, index) =>
      parseGuidanceSource(
        root,
        policyId,
        item,
        `${source}:guidance_sources[${index}]`,
        readPaths,
      ),
    )
  }

  if (value.requirements !== undefined) {
    invariant(
      Array.isArray(value.requirements),
      `${source}: requirements MUST be an array when present.`,
      { code: 'INVALID_POLICY' },
    )

    requirements = []

    for (const [index, item] of value.requirements.entries()) {
      invariant(
        isValidPolicyRequirement(item),
        `${source}: requirements[${index}] is invalid.`,
        { code: 'INVALID_POLICY' },
      )

      requirements.push(item)
    }
  }

  return {
    id: value.id,
    title: value.title,
    severity: value.severity,
    summary: value.summary,
    instructions,
    ...(typeof value.extension_id === 'string'
      ? { extension_id: value.extension_id }
      : {}),
    ...(typeof value.target_extension === 'string'
      ? { target_extension: value.target_extension }
      : {}),
    ...(artifactAuthority ? { artifact_authority: artifactAuthority } : {}),
    guidance,
    requirements,
  }
}

function parseLookupRow(value: unknown, source: string): PolicyLookupRow {
  invariant(isRecord(value), `${source}: row MUST be an object.`, {
    code: 'INVALID_POLICY_LOOKUP',
  })

  for (const key of ['persona', 'workflow', 'stage'] as const) {
    invariant(
      typeof value[key] === 'string' && value[key].length > 0,
      `${source}: ${key} MUST be a non-empty string.`,
      { code: 'INVALID_POLICY_LOOKUP' },
    )
  }

  invariant(
    value.installation_scope === undefined ||
      value.installation_scope === 'all' ||
      value.installation_scope === 'self_development',
    `${source}: installation_scope MUST be all or self_development when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    value.technology === undefined ||
      (typeof value.technology === 'string' &&
        supportedTechnologyIds().has(value.technology)),
    `${source}: technology MUST name a supported workspace technology when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    value.generated_by === undefined ||
      (typeof value.generated_by === 'string' &&
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.generated_by)),
    `${source}: generated_by MUST use lowercase hyphenated words when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    value.contract === undefined ||
      (typeof value.contract === 'string' &&
        RUN_CONTRACT_IDS.has(value.contract as RunContract)),
    `${source}: contract MUST name a supported run contract when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    value.operator_artifacts === undefined ||
      value.operator_artifacts === 'requested' ||
      value.operator_artifacts === 'suppressed',
    `${source}: operator_artifacts MUST be requested or suppressed when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    value.long_horizon === undefined || typeof value.long_horizon === 'boolean',
    `${source}: long_horizon MUST be a boolean when present.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )
  invariant(
    Array.isArray(value.policies) &&
      value.policies.every((item) => typeof item === 'string'),
    `${source}: policies MUST be a string array.`,
    { code: 'INVALID_POLICY_LOOKUP' },
  )

  return value as unknown as PolicyLookupRow
}

/** Policies no omission may drop: they hold the invariants of every context. */
const UNOMITTABLE_POLICY_IDS: readonly string[] = [
  'PRINCIPLES-001',
  'OPERATOR-001',
  'ACTION-001',
  'SECRET-001',
  'SCOPE-001',
]

function parseLookupOmissions(
  value: unknown,
  source: string,
  catalog: ReadonlyMap<string, Policy>,
): PolicyLookupOmission[] {
  if (value === undefined) {
    return []
  }

  invariant(Array.isArray(value), `${source} MUST be an array when present.`, {
    code: 'INVALID_POLICY_LOOKUP',
  })

  return value.map((entry, index) => {
    const entrySource = `${source}[${index}]`
    const row = parseLookupRow(entry, entrySource)

    invariant(
      isRecord(entry) &&
        typeof entry.reason === 'string' &&
        entry.reason.trim().length > 0,
      `${entrySource}: reason MUST be a non-empty string.`,
      { code: 'INVALID_POLICY_LOOKUP' },
    )

    invariant(
      entry.lean === undefined || typeof entry.lean === 'boolean',
      `${entrySource}: lean MUST be a boolean when present.`,
      { code: 'INVALID_POLICY_LOOKUP' },
    )

    for (const policyId of row.policies) {
      invariant(
        catalog.has(policyId),
        `${entrySource} references missing policy: ${policyId}`,
        { code: 'MISSING_POLICY' },
      )
      invariant(
        !UNOMITTABLE_POLICY_IDS.includes(policyId),
        `${entrySource} MUST NOT omit ${policyId}, which holds invariants.`,
        { code: 'INVALID_POLICY_LOOKUP' },
      )
    }

    return entry as unknown as PolicyLookupOmission
  })
}

function loadLookupTable(root: string): PolicyLookupTable {
  const source = 'governance/registries/policy_lookup_table.json'
  const value = readJson(path.join(root, source))

  invariant(isRecord(value), `${source} MUST contain an object.`, {
    code: 'INVALID_POLICY_LOOKUP',
  })
  invariant(value.schema_version === 1, `${source} schema_version MUST be 1.`, {
    code: 'INVALID_POLICY_LOOKUP',
  })
  invariant(Array.isArray(value.rows), `${source} MUST contain rows[].`, {
    code: 'INVALID_POLICY_LOOKUP',
  })

  const rows = value.rows.map((row, index) =>
    parseLookupRow(row, `${source}:rows[${index}]`),
  )
  const rowSources = value.rows.map((_, index) => `${source}:rows[${index}]`)
  const rowExtensionIds: Array<string | null> = value.rows.map(() => null)
  const catalog = loadPolicyCatalog(root)

  const extensionSources = new Map<string, string>()
  const policyOwners = new Map<
    string,
    { extensionId: string; source: string }
  >()
  const extensionDirectory = path.join(
    root,
    'governance',
    'registries',
    'policy_lookup.d',
  )

  if (isDirectory(extensionDirectory)) {
    for (const name of readdirSync(extensionDirectory)
      .filter((entry) => entry.endsWith('.json'))
      .sort()) {
      const extensionSource = `governance/registries/policy_lookup.d/${name}`
      const extension = readJson(path.join(root, extensionSource))

      invariant(
        isRecord(extension) &&
          extension.schema_version === 1 &&
          Array.isArray(extension.rows),
        `${extensionSource} MUST contain schema_version 1 and rows[].`,
        { code: 'INVALID_POLICY_LOOKUP' },
      )

      const normalized =
        extension.extension_id !== undefined || extension.policies !== undefined
      let extensionId: string | null = null
      let ownedPolicies = new Set<string>()

      if (normalized) {
        invariant(
          typeof extension.extension_id === 'string' &&
            /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(extension.extension_id),
          `${extensionSource}.extension_id MUST use lowercase hyphenated words.`,
          { code: 'INVALID_POLICY_EXTENSION' },
        )
        invariant(
          name === `${extension.extension_id}.json`,
          `${extensionSource} MUST match extension_id ${extension.extension_id}.`,
          { code: 'INVALID_POLICY_EXTENSION' },
        )
        invariant(
          Array.isArray(extension.policies) &&
            extension.policies.every(
              (policy) => typeof policy === 'string' && policy.length > 0,
            ),
          `${extensionSource}.policies MUST be a string array.`,
          { code: 'INVALID_POLICY_EXTENSION' },
        )

        extensionId = extension.extension_id
        ownedPolicies = new Set(extension.policies as string[])

        invariant(
          ownedPolicies.size === extension.policies.length,
          `${extensionSource}.policies MUST NOT contain duplicates.`,
          { code: 'DUPLICATE_POLICY_EXTENSION' },
        )

        const previousExtension = extensionSources.get(extensionId)

        invariant(
          previousExtension === undefined,
          `${extensionSource} duplicates extension ${extensionId} from ${String(previousExtension)}.`,
          { code: 'DUPLICATE_POLICY_EXTENSION' },
        )

        extensionSources.set(extensionId, extensionSource)

        for (const policyId of ownedPolicies) {
          const policy = catalog.get(policyId)

          invariant(
            policy,
            `${extensionSource} references stale policy: ${policyId}`,
            { code: 'STALE_POLICY_EXTENSION' },
          )
          invariant(
            policy.extension_id === undefined ||
              policy.extension_id === extensionId,
            `${extensionSource} claims ${policyId}, but that policy belongs to ${String(policy.extension_id)}.`,
            { code: 'POLICY_EXTENSION_OWNERSHIP_MISMATCH' },
          )

          const previousOwner = policyOwners.get(policyId)

          invariant(
            previousOwner === undefined,
            `${extensionSource} conflicts with ${String(previousOwner?.source)} for policy ${policyId}.`,
            { code: 'CONFLICTING_POLICY_EXTENSION' },
          )

          policyOwners.set(policyId, { extensionId, source: extensionSource })
        }
      }

      const referencedOwnedPolicies = new Set<string>()

      for (const [index, row] of extension.rows.entries()) {
        const rowSource = `${extensionSource}:rows[${index}]`
        const parsed = parseLookupRow(row, rowSource)

        for (const policyId of parsed.policies) {
          if (ownedPolicies.has(policyId)) {
            referencedOwnedPolicies.add(policyId)
          }
        }

        rows.push(parsed)
        rowSources.push(rowSource)
        rowExtensionIds.push(extensionId)
      }

      for (const policyId of ownedPolicies) {
        invariant(
          referencedOwnedPolicies.has(policyId),
          `${extensionSource} declares ${policyId} without a binding row.`,
          { code: 'MISSING_POLICY_EXTENSION_BINDING' },
        )
      }
    }
  }

  for (const policy of catalog.values()) {
    if (!policy.extension_id) {
      continue
    }

    const owner = policyOwners.get(policy.id)

    invariant(
      owner?.extensionId === policy.extension_id,
      `${policy.id} declares extension ${policy.extension_id}, but its binding layer is missing.`,
      { code: 'MISSING_POLICY_EXTENSION_BINDING' },
    )
  }

  const rowIdentities = new Map<string, string>()
  const policyBindingIdentities = new Map<string, string>()

  for (const [index, row] of rows.entries()) {
    const identity = JSON.stringify({
      persona: row.persona,
      workflow: row.workflow,
      stage: row.stage,
      installation_scope: row.installation_scope ?? null,
      technology: row.technology ?? null,
      contract: row.contract ?? null,
      operator_artifacts: row.operator_artifacts ?? null,
      long_horizon: row.long_horizon ?? null,
      policies: [...row.policies].sort(),
    })
    const rowSource = rowSources[index] ?? `row ${index}`
    const previous = rowIdentities.get(identity)

    invariant(
      previous === undefined,
      `${rowSource} duplicates ${String(previous)}.`,
      { code: 'DUPLICATE_POLICY_LOOKUP_ROW' },
    )

    rowIdentities.set(identity, rowSource)

    for (const policyId of row.policies) {
      const policy = catalog.get(policyId)

      invariant(policy, `${rowSource} references missing policy: ${policyId}`, {
        code: 'MISSING_POLICY',
      })

      const extensionId = rowExtensionIds[index]

      if (policy.extension_id) {
        invariant(
          extensionId === policy.extension_id,
          `${rowSource} binds ${policyId} outside extension ${policy.extension_id}.`,
          { code: 'POLICY_EXTENSION_OWNERSHIP_MISMATCH' },
        )
      }

      if (extensionId) {
        const bindingIdentity = JSON.stringify({
          extension_id: extensionId,
          policy: policyId,
          persona: row.persona,
          workflow: row.workflow,
          stage: row.stage,
          installation_scope: row.installation_scope ?? null,
          technology: row.technology ?? null,
          contract: row.contract ?? null,
          operator_artifacts: row.operator_artifacts ?? null,
          long_horizon: row.long_horizon ?? null,
        })
        const previousBinding = policyBindingIdentities.get(bindingIdentity)

        invariant(
          previousBinding === undefined,
          `${rowSource} duplicates policy binding from ${String(previousBinding)}.`,
          { code: 'DUPLICATE_POLICY_EXTENSION_BINDING' },
        )

        policyBindingIdentities.set(bindingIdentity, rowSource)
      }
    }
  }

  return {
    schema_version: 1,
    rows,
    omissions: parseLookupOmissions(
      value.omissions,
      `${source}:omissions`,
      catalog,
    ),
  }
}

interface PolicyCatalogMemo {
  token: string
  catalog: Map<string, Policy>
  guidancePaths: string[]
}

const policyCatalogs = new Map<string, PolicyCatalogMemo>()

/**
 * The state of every file the catalog was built from. Guidance handbooks
 * count: a policy file untouched beside an edited handbook still yields a
 * different catalog, because the guidance content and its digest live in the
 * policy object.
 */
function policyCatalogToken(
  policyPaths: string[],
  guidancePaths: string[],
): string {
  return [...policyPaths, ...guidancePaths]
    .map((filePath) => `${filePath}=${fileIdentity(filePath)}`)
    .join('\n')
}

/**
 * Load every policy JSON under governance/policies, keyed by unique id.
 *
 * The result is memoized per workspace root against the state of the files it
 * was built from. A single command resolves policies many times over, and the
 * catalog does not change underneath it; an authoring edit does change a file
 * identity, so the next load rebuilds.
 */
export function loadPolicyCatalog(root: string): Map<string, Policy> {
  const dir = path.join(root, 'governance', 'policies')
  const policyPaths = readdirSync(dir)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((name) => path.join(dir, name))
  const memoized = policyCatalogs.get(root)

  if (
    memoized &&
    memoized.token === policyCatalogToken(policyPaths, memoized.guidancePaths)
  ) {
    return memoized.catalog
  }

  const catalog = new Map<string, Policy>()
  const guidancePaths: string[] = []

  for (const filePath of policyPaths) {
    const policy = parsePolicy(
      root,
      readJson(filePath),
      path.basename(filePath),
      guidancePaths,
    )

    invariant(!catalog.has(policy.id), `Duplicate policy id: ${policy.id}`, {
      code: 'DUPLICATE_POLICY',
    })

    catalog.set(policy.id, policy)
  }

  const uniqueGuidancePaths = [...new Set(guidancePaths)].sort()

  policyCatalogs.set(root, {
    token: policyCatalogToken(policyPaths, uniqueGuidancePaths),
    catalog,
    guidancePaths: uniqueGuidancePaths,
  })

  return catalog
}

/**
 * Resolve the policies for one invocation context by unioning every matching
 * lookup row and returning the policy objects sorted by id.
 */
export interface LoadedPolicySources {
  lookup: PolicyLookupTable
  catalog: Map<string, Policy>
  selfDevelopment: boolean
  technologies: string[]
}

/**
 * Read the lookup table, the catalog, and the workspace facts once so a caller
 * resolving several contexts (the supervisor card resolves one per stage) does
 * not reload the catalog per context.
 */
export function loadPolicySources(root: string): LoadedPolicySources {
  return {
    lookup: loadLookupTable(root),
    catalog: loadPolicyCatalog(root),
    selfDevelopment: isSelfDevelopmentInstallation(root),
    technologies: [...detectWorkspaceTechnologies(root)],
  }
}

/**
 * The catalog an agent outside any invocation may be told about: a target
 * installation drops the policies that only harness development resolves.
 */
export function loadInstallationPolicies(root: string): Policy[] {
  const policies = [...loadPolicyCatalog(root).values()]

  if (isSelfDevelopmentInstallation(root)) {
    return policies
  }

  const lookup = loadLookupTable(root)

  return policies.filter((policy) => {
    const rows = lookup.rows.filter((row) => row.policies.includes(policy.id))

    return (
      rows.length === 0 ||
      rows.some((row) => row.installation_scope !== 'self_development')
    )
  })
}

/**
 * Resolve the policies for one invocation context: union the policy ids of
 * every lookup row whose persona, workflow, and stage match (with `*` as a
 * wildcard) and whose installation scope, technology, contract,
 * operator-artifact, and long-horizon filters hold, drop the ids a matching
 * omission names, then return the policy objects sorted by id. Rows generated for a target are skipped in
 * self-development. Throws `PanError` `MISSING_POLICY` when a row names a
 * policy the catalog lacks.
 */
export function resolvePolicies(
  root: string,
  context: PolicyContext,
  sources: LoadedPolicySources = loadPolicySources(root),
): Policy[] {
  const { lookup, catalog, selfDevelopment } = sources

  const technologies = new Set(context.technologies ?? sources.technologies)
  const contracts = new Set(context.contracts ?? [])
  const operatorArtifacts = context.operator_artifacts ?? 'requested'
  const longHorizon = contracts.has('long_horizon')

  const policyIds = new Set<string>()

  for (const row of lookup.rows) {
    const applies =
      matches(row.persona, context.persona) &&
      matches(row.workflow, context.workflow) &&
      matches(row.stage, context.stage)

    if (!applies) {
      continue
    }

    if (selfDevelopment && row.generated_by) {
      continue
    }

    if (row.installation_scope === 'self_development' && !selfDevelopment) {
      continue
    }

    if (row.technology && !technologies.has(row.technology)) {
      continue
    }

    if (row.contract && !contracts.has(row.contract)) {
      continue
    }

    if (
      row.operator_artifacts &&
      row.operator_artifacts !== operatorArtifacts
    ) {
      continue
    }

    if (row.long_horizon !== undefined && row.long_horizon !== longHorizon) {
      continue
    }

    for (const policyId of row.policies) {
      policyIds.add(policyId)
    }
  }

  for (const omission of lookup.omissions ?? []) {
    if (
      matches(omission.persona, context.persona) &&
      matches(omission.workflow, context.workflow) &&
      matches(omission.stage, context.stage) &&
      (omission.lean !== true || context.lean === true)
    ) {
      omission.policies.forEach((policyId) => policyIds.delete(policyId))
    }
  }

  return [...policyIds].sort().map((policyId) => {
    const policy = catalog.get(policyId)

    invariant(policy, `Policy lookup references missing policy: ${policyId}`, {
      code: 'MISSING_POLICY',
    })

    return policy
  })
}

/**
 * Read and validate the policy lookup table with its `policy_lookup.d`
 * extensions. Throws `PanError` with an `INVALID_POLICY_LOOKUP`,
 * `INVALID_POLICY_EXTENSION`, `DUPLICATE_*`, `STALE_POLICY_EXTENSION`, or
 * `MISSING_POLICY` code when the table or an extension is malformed or
 * inconsistent with the policy catalog.
 */
export function readPolicyLookupTable(root: string): PolicyLookupTable {
  return loadLookupTable(root)
}
