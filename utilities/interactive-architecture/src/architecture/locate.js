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
