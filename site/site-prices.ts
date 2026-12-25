// The oracle of SITE-13: what the landing must print for a price the API sends, written apart from the landing's
// own pricing.js. No imports: selftest runs this file without Playwright.

export type Lang = 'en' | 'vi'

const LOCALE: Record<Lang, string> = { en: 'en-US', vi: 'vi-VN' }

// Every decimal the API sent, kept as JSON wrote it: the shortest text of the number, grouped by the language's
// rule (en 1,280.5 · vi 1.280,5). An exponent (1e-7) is no price the row describes.
export function decimalText(value: number, lang: Lang): string {
  const text = String(value)
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`not a plain positive decimal: ${text}`)
  }
  const [whole, fraction] = text.split('.')
  const grouped = new Intl.NumberFormat(LOCALE[lang], { maximumFractionDigits: 0 }).format(Number(whole))
  if (fraction === undefined) {
    return grouped
  }
  const separator = new Intl.NumberFormat(LOCALE[lang]).formatToParts(1.5).find((part) => part.type === 'decimal')?.value
  return `${grouped}${separator}${fraction}`
}

// m = Math.round(Number((p*730).toFixed(6))), as plan.md SITE-13 writes it.
export function monthlyAmount(pricePerHour: number): number {
  return Math.round(Number((pricePerHour * 730).toFixed(6)))
}

// A whole amount with the language's grouping and no decimals (en 124,100 · vi 124.100).
export function wholeText(amount: number, lang: Lang): string {
  return new Intl.NumberFormat(LOCALE[lang], { maximumFractionDigits: 0 }).format(amount)
}
