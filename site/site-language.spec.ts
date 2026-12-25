import { test, expect, type Page } from '@playwright/test'
import { API, PORTAL, RESULTS, SITE, log, newSiteContext, traceCountry } from './site-env'

// Cases SITE-01 and SITE-02 of plan.md: the country branch of the language choice, which only a client Cloudflare
// places in Vietnam can take. Each case: a new context (no ovc-lang), not signed in, the trace read in that browser
// first; loc other than VN ⇒ N/A (plan.md, the line above the site table).

async function storedLanguage(page: Page): Promise<string | null> {
  return page.evaluate(() => window.localStorage.getItem('ovc-lang'))
}

async function pathOf(page: Page): Promise<string> {
  return new URL(page.url()).pathname
}

// Source: titan-ops features/public-site/design.md#site-language · OpenViCloud/titan-landing:site/src/scripts/language.js
// (`decideTarget`: no saved choice and an English page from VN ⇒ vi; a saved choice wins; `fetchCountry`; `goTo`).
test('SITE-01 from Vietnam the landing and the docs open in Vietnamese, a chosen English wins', async ({ browser }) => {
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    const loc = await traceCountry(page, SITE)
    log(`SITE-01 ${SITE}/cdn-cgi/trace loc=${loc}`)
    test.skip(loc !== 'VN', `N/A — the measuring machine is not in Vietnam (loc=${loc})`)

    await page.goto(`${SITE}/`)
    await expect.poll(() => pathOf(page), { timeout: 15_000 }).toBe('/vi/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi')
    expect(await storedLanguage(page), 'a guess is not saved').toBeNull()

    await page.goto(`${SITE}/docs/`)
    await expect.poll(() => pathOf(page), { timeout: 15_000 }).toBe('/vi/docs/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi')
    expect(await storedLanguage(page), 'a guess is not saved').toBeNull()
    await page.screenshot({ path: `${RESULTS}/SITE-01-vi-docs.png` })

    await page.goto(`${SITE}/vi/`)
    await page.locator('header a.lang-switch[data-lang-switch="en"]').click()
    await expect.poll(() => pathOf(page), { timeout: 15_000 }).toBe('/')
    expect(await storedLanguage(page)).toBe('en')
    await page.reload()
    await page.waitForLoadState('load')
    // language.js reads the trace for at most 1.5 s before it moves a page.
    await page.waitForTimeout(3_000)
    expect(await pathOf(page), 'the choice beats the country').toBe('/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await page.screenshot({ path: `${RESULTS}/SITE-01-en-after-choice.png` })
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/cloud-console/design.md#portal-language · titan-ops features/legal/design.md#legal-endpoints
// · OpenViCloud/titan-cloud-console:portal/src/i18n/LanguageProvider.tsx (`LanguageProvider`: trace, the guess not
// saved, `<html lang>`) · OpenViCloud/titan-cloud-console:portal/src/pages/LegalTermsPage.tsx (`LegalTermsPage`: the h1
// is the server's `title`) · OpenViCloud/titan-control-plane:Titan.Application/Services/Platform/Legal/LegalDocumentCatalog.cs
// (`Current`, the Vietnamese title).
test('SITE-02 from Vietnam the portal terms page opens in Vietnamese without signing in', async ({ browser }) => {
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    const loc = await traceCountry(page, PORTAL)
    log(`SITE-02 ${PORTAL}/cdn-cgi/trace loc=${loc}`)
    test.skip(loc !== 'VN', `N/A — the measuring machine is not in Vietnam (loc=${loc})`)

    const res = await fetch(`${API}/v1/legal/document?lang=vi`, { headers: { Accept: 'application/json' } })
    expect(res.status, `GET /v1/legal/document?lang=vi`).toBe(200)
    const document = await res.json() as { title?: string }
    log(`SITE-02 GET /v1/legal/document?lang=vi title=${JSON.stringify(document.title)}`)
    expect(document.title).toBe('Điều khoản dịch vụ')

    await page.goto(`${PORTAL}/legal/terms`)
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi', { timeout: 15_000 })
    await expect(page.locator('h1')).toHaveText('Điều khoản dịch vụ', { timeout: 15_000 })
    expect(await storedLanguage(page), 'a guess is not saved').toBeNull()
    await page.screenshot({ path: `${RESULTS}/SITE-02-terms-vi.png` })
  } finally {
    await context.close()
  }
})
