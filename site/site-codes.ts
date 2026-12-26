// Pure parsing of the site's docs for the `site` specs: a markdown or a served HTML section into its table rows and
// error codes, code blocks and sidebar entries of a served page. No imports: selftest runs this file without Playwright.

// The lines under `## <heading>` up to the next `## ` heading, or null when the file has no such heading.
export function markdownSection(markdown: string, heading: string): string | null {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start === -1) {
    return null
  }
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^##\s/.test(line))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

// The code in the first cell of each table row: `| `CODE` | … |`.
export function markdownFirstCellCodes(section: string): string[] {
  const codes: string[] = []
  for (const line of section.split('\n')) {
    const match = /^\|\s*`([^`]+)`\s*\|/.exec(line.trim())
    if (match !== null) {
      codes.push(match[1])
    }
  }
  return codes
}

// Only codes that start with FUNCTION_ (INVALID_FUNCTION_HOSTNAME sits in the same table and is not one), once each, sorted.
export function functionCodes(codes: string[]): string[] {
  return [...new Set(codes.filter((code) => code.startsWith('FUNCTION_')))].sort()
}

// The FUNCTION_* codes that the Functions section of error-codes.md lists.
export function markdownFunctionCodes(markdown: string): string[] {
  const section = markdownSection(markdown, 'Functions')
  if (section === null) {
    throw new Error('error-codes.md has no `## Functions` section')
  }
  return functionCodes(markdownFirstCellCodes(section))
}

// The HTML from `<h2 id="<id>"` to the next `<h2`, or null when the page has no such heading.
export function htmlSection(html: string, id: string): string | null {
  const start = html.search(new RegExp(`<h2\\b[^>]*\\sid="${escapeRegExp(id)}"`))
  if (start === -1) {
    return null
  }
  const end = html.indexOf('<h2', start + 3)
  return end === -1 ? html.slice(start) : html.slice(start, end)
}

// Each table row of a fragment as its cells' raw inner HTML (header rows included: they hold <th>).
export function htmlTableRowsRaw(fragment: string): string[][] {
  const rows: string[][] = []
  for (const row of fragment.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
    rows.push([...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map((cell) => cell[1]))
  }
  return rows
}

// Each table row of a fragment as its cells' text.
export function htmlTableRows(fragment: string): string[][] {
  return htmlTableRowsRaw(fragment).map((cells) => cells.map(textOf))
}

// The code in the first cell of each body row: `<td><code>CODE</code></td>`.
export function htmlFirstCellCodes(fragment: string): string[] {
  const codes: string[] = []
  for (const cells of htmlTableRowsRaw(fragment)) {
    const match = cells.length === 0 ? null : /^\s*<code\b[^>]*>([^<]+)<\/code>\s*$/.exec(cells[0])
    if (match !== null) {
      codes.push(decodeEntities(match[1]))
    }
  }
  return codes
}

// The FUNCTION_* codes of the section under `<h2 id="<id>">` of a served error-codes page.
export function htmlFunctionCodes(html: string, id: string): string[] {
  const section = htmlSection(html, id)
  if (section === null) {
    throw new Error(`the page has no <h2 id="${id}">`)
  }
  return functionCodes(htmlFirstCellCodes(section))
}

// What one set has that the other has not.
export function setDifference(expected: string[], shown: string[]): { missing: string[], extra: string[] } {
  return {
    missing: expected.filter((code) => !shown.includes(code)).sort(),
    extra: shown.filter((code) => !expected.includes(code)).sort(),
  }
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (_, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x')) {
      return String.fromCodePoint(parseInt(lower.slice(2), 16))
    }
    if (lower.startsWith('#')) {
      return String.fromCodePoint(parseInt(lower.slice(1), 10))
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[lower]
  })
}

// Tags dropped, entities decoded, white space folded.
// One pass of this pattern leaves no tag; the loop is the form CodeQL (js/incomplete-multi-character-sanitization) accepts.
export function textOf(html: string): string {
  let text = html
  let before = ''
  while (text !== before) {
    before = text
    text = text.replace(/<[^>]*>/g, '')
  }
  return decodeEntities(text).replace(/\s+/g, ' ').trim()
}

// The text of every code block of a Starlight page, in page order: the copy button's data-code attribute, where the
// block's lines are joined by U+007F.
export function dataCodes(html: string): string[] {
  return [...html.matchAll(/\bdata-code="([^"]*)"/g)].map((match) => decodeEntities(match[1]).replace(/\u007f/g, '\n'))
}

// The sidebar's links of a Starlight page in order: `<li><a href="…"><span>label</span></a></li>`.
export function sidebarEntries(html: string): { href: string, label: string }[] {
  return [...html.matchAll(/<li\b[^>]*>\s*<a href="([^"]+)"[^>]*>\s*<span\b[^>]*>([^<]+)<\/span>/g)]
    .map((match) => ({ href: decodeEntities(match[1]), label: textOf(match[2]) }))
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
