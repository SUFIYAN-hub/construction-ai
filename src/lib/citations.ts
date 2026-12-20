type Code = { source: string; content?: string }

// Clause numbers written in a text, like "Cl.12.2.2", "Cl. 8.2.1.3" or "Clause 12.2.2".
export function clauseNumbers(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\bCl(?:ause)?s?\.?\s*(\d+(?:\.\d+)+)/gi)) out.push(m[1])
  return out
}

// Only list a source if the answer actually cites its clause number.
export function citedSources(reply: string, codes: Code[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const c of codes) {
    const m = c.source.match(/Cl\.\s*(\d+(?:\.\d+)*)/)
    if (!m || seen.has(c.source)) continue
    const num = m[1].replace(/\./g, "\\.")
    if (new RegExp(`(?<!\\d|\\d\\.)${num}(?!\\.?\\d)`).test(reply)) {
      seen.add(c.source)
      out.push(c.source)
    }
  }
  return out
}

// Clause numbers the answer mentions that are not in the passages we gave the model.
// These may have come from the model's memory, so the reader should check them.
export function unverifiedClauses(reply: string, codes: Code[]): string[] {
  const known = new Set<string>()
  for (const c of codes) for (const n of clauseNumbers(`${c.source} ${c.content ?? ""}`)) known.add(n)
  return [...new Set(clauseNumbers(reply))].filter((n) => !known.has(n))
}

// The search adds a category tag like " [planning]" to each source. Readers do not need it.
export function displaySource(source: string): string {
  return source.replace(/\s*\[[^\]]+\]\s*$/, "")
}