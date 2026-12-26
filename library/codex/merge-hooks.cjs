// Signatures of the direct Cursor handlers imported into Codex before adapters.
const imported = new Set([
  'UserPromptSubmit::governance-reminder',
  'PreToolUse:AwaitShell|Await|Task:deny-await-shell',
  'PreToolUse:.*:agent-index preToolUse',
  'PreToolUse:.*:deferred-clause',
  'PostToolUse:.*:agent-index postToolUse',
  'PostToolUse:.*:governance-reminder',
  'SubagentStart::agent-index subagentStart',
  'SubagentStop::agent-index subagentStop',
])

function importedHandler(event, group, handler) {
  const prefix = '.pancreator/bin/pan-hook-'
  return (
    handler.type === 'command' &&
    handler.timeout === 5 &&
    handler.command?.startsWith(prefix) &&
    imported.has(
      `${event}:${group.matcher ?? ''}:${handler.command.slice(prefix.length)}`,
    )
  )
}

// Both the compiled CLI and the standalone installer merge these host-owned
// files: .codex/hooks.json and Claude Code's .claude/settings.local.json.
function mergeHooks(previous, canonical, host = 'codex') {
  const document = previous === null ? {} : JSON.parse(previous)

  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error(`Invalid ${host} hooks document`)
  }

  const hooks = { ...document.hooks }
  let removed = false

  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      throw new Error(`Invalid ${host} hook groups for ${event}`)
    }

    hooks[event] = groups.flatMap((group) => {
      if (!Array.isArray(group.hooks)) {
        throw new Error(`Invalid ${host} hook group for ${event}`)
      }

      const retained = group.hooks.filter(
        (handler) =>
          !handler.command?.startsWith(`PAN_HOOK_HOST=${host} `) &&
          !(host === 'codex' && importedHandler(event, group, handler)),
      )

      if (retained.length === group.hooks.length) {
        return [group]
      }

      removed = true
      return retained.length ? [{ ...group, hooks: retained }] : []
    })

    if (!hooks[event].length) {
      delete hooks[event]
    }
  }

  if (!canonical && !removed) {
    return previous
  }

  for (const [event, groups] of Object.entries(
    canonical ? JSON.parse(canonical).hooks : {},
  )) {
    hooks[event] = [...(hooks[event] ?? []), ...groups]
  }

  if (
    !canonical &&
    !Object.keys(hooks).length &&
    Object.keys(document).every((key) => key === 'hooks')
  ) {
    return null
  }

  return `${JSON.stringify({ ...document, hooks }, null, 2)}\n`
}

module.exports = mergeHooks
