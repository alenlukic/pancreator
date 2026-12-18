// Both the compiled CLI and the standalone installer merge this host-owned file.
module.exports = function mergeHooks(previous, canonical) {
  const document = previous === null ? {} : JSON.parse(previous)
  if (!document || typeof document !== 'object' || Array.isArray(document))
    throw Error('Invalid Codex hooks document')
  const hooks = { ...document.hooks }
  let removed = false
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups))
      throw Error('Invalid Codex hook groups for ' + event)
    hooks[event] = groups.flatMap((group) => {
      if (!Array.isArray(group.hooks))
        throw Error('Invalid Codex hook group for ' + event)
      const retained = group.hooks.filter(
        (handler) => !handler.command?.startsWith('PAN_HOOK_HOST=codex '),
      )
      if (retained.length === group.hooks.length) return [group]
      removed = true
      return retained.length ? [{ ...group, hooks: retained }] : []
    })
    if (!hooks[event].length) delete hooks[event]
  }
  if (!canonical && !removed) return previous
  for (const [event, groups] of Object.entries(
    canonical ? JSON.parse(canonical).hooks : {},
  )) {
    hooks[event] = [...(hooks[event] ?? []), ...groups]
  }
  if (
    !canonical &&
    !Object.keys(hooks).length &&
    Object.keys(document).every((key) => key === 'hooks')
  )
    return null
  return JSON.stringify({ ...document, hooks }, null, 2) + '\n'
}
