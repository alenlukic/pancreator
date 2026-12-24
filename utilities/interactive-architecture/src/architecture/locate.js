// Finds the line a source reference points at. References are anchored by a
// symbol or a piece of text, so they survive unrelated edits to the file.

const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const definition = (name) => {
  const n = quote(name)
  const keyword =
    '(?:def|class|function\\*?|const|let|interface|type|enum|struct|func|fn)'
  return new RegExp(
    `^\\s*(?:` +
      `(?:export\\s+|default\\s+|async\\s+|pub\\s+|abstract\\s+)*${keyword}\\s+${n}\\b|` +
      `${n}\\s*(?::[^=]+)?=(?!=)|` +
      `CREATE TABLE (?:IF NOT EXISTS )?(?:\\w+\\.)?${n}\\b)`,
  )
}

/**
 * The 1-based line of a reference, or null when the anchor is gone. A dotted
 * symbol is searched part by part. `text` is searched from the symbol onwards.
 */
export function locate(source, { symbol, text }) {
  const lines = source.split('\n')
  let at = 0
  for (const name of symbol ? symbol.split('.') : []) {
    const pattern = definition(name)
    const next = lines.findIndex((line, i) => i >= at && pattern.test(line))
    if (next < 0) return null
    at = next
  }
  if (text) {
    const next = lines.findIndex((line, i) => i >= at && line.includes(text))
    if (next < 0) return null
    at = next
  }
  return at + 1
}

const ENCLOSING =
  /^\s*(?:(?:export|default|async|pub|abstract|public|private|static)\s+)*(?:def|class|function\*?|func|fn)\s|=>\s*[{(]?\s*$/

const indent = (line) => line.search(/\S/)

/**
 * The code a reference stands for, or null when the anchor is gone. A symbol
 * stands for its whole definition. A line of text stands for the function or
 * class around it, or for itself at the top level. Blocks are read from
 * indentation, so this needs no parser and works for any indented language.
 */
export function citedCode(source, ref) {
  const line = locate(source, ref)
  if (!line) return null
  const lines = source.split('\n')
  let start = line - 1
  if (ref.text) {
    let depth = indent(lines[start])
    for (let i = start - 1; i >= 0 && depth > 0; i--) {
      const at = indent(lines[i])
      if (at < 0 || at >= depth) continue
      depth = at
      if (ENCLOSING.test(lines[i])) {
        start = i
        break
      }
    }
  }
  const depth = indent(lines[start])
  let end = start + 1
  // A closing bracket at the same depth still belongs to the definition.
  const inside = (text) => {
    const at = indent(text)
    return at < 0 || at > depth || (at === depth && /^\s*[)\]}]/.test(text))
  }
  while (end < lines.length && inside(lines[end])) end++
  return lines.slice(start, end).join('\n').trimEnd()
}
