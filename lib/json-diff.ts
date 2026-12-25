// The JSON a CLI read command prints against the answer of its route (CLI-43). The CLI decodes the answer into its
// generated types and encodes them again (OpenViCloud/titan-cli:output/printer.go Printer.Object, Printer.Table): a null
// field comes back absent, a time comes back in Go's RFC 3339 form (`Z` for +00:00, trailing zeros of the fraction
// dropped), a decimal keeps its digits as json.Number. So absent equals null, two times are equal at the same instant to
// the nanosecond, and numbers compare by value. The API promises no order for a list, so an array is a multiset: each
// item of one side must equal an item of the other. A path in `skip` is not compared; `[*]` in it stands for any item of
// an array (`$.perVm[*].totalCost`), so a field that moves within the minute is left out and the rest of each item is not.
// No imports: selftest runs this file without Playwright.
const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/

function instantOf(text: string): string | null {
  const match = INSTANT.exec(text)
  if (match === null) {
    return null
  }
  const seconds = Date.parse(`${match[1]}${match[3]}`)
  if (Number.isNaN(seconds)) {
    return null
  }
  return `${seconds / 1000}.${(match[2] ?? '').padEnd(9, '0')}`
}

// The paths where the two differ, `$`-rooted, `[*]` for an array item.
export function jsonDifferences(cli: unknown, api: unknown, skip: Set<string>, path = '$'): string[] {
  if (skip.has(path)) {
    return []
  }
  const absent = (value: unknown) => value === null || value === undefined
  if (absent(cli) && absent(api)) {
    return []
  }
  const shown = (value: unknown) => (JSON.stringify(value) ?? 'absent').slice(0, 160)
  const differ = [`${path}: cli ${shown(cli)}, api ${shown(api)}`]
  if (Array.isArray(api) || Array.isArray(cli)) {
    if (!Array.isArray(api) || !Array.isArray(cli)) {
      return differ
    }
    const item = `${path}[*]`
    const unmatched = [...cli]
    const missing: string[] = []
    for (const wanted of api) {
      const at = unmatched.findIndex((candidate) => jsonDifferences(candidate, wanted, skip, item).length === 0)
      if (at === -1) {
        missing.push(`${item}: api item not in cli ${shown(wanted)}`)
      } else {
        unmatched.splice(at, 1)
      }
    }
    return [...missing, ...unmatched.map((extra) => `${item}: cli item not in api ${shown(extra)}`)]
  }
  if (typeof api === 'object' && api !== null && typeof cli === 'object' && cli !== null) {
    const keys = new Set([...Object.keys(api), ...Object.keys(cli)])
    return [...keys].flatMap((key) => jsonDifferences((cli as any)[key], (api as any)[key], skip, `${path}.${key}`))
  }
  if (typeof api === 'string' && typeof cli === 'string') {
    const apiInstant = instantOf(api)
    const cliInstant = instantOf(cli)
    if (apiInstant !== null && cliInstant !== null) {
      return apiInstant === cliInstant ? [] : differ
    }
  }
  return cli === api ? [] : differ
}
