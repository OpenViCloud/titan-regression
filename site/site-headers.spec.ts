import { test, expect, type Page } from '@playwright/test'
import { API, PORTAL, RESULTS, SITE, curl, log, newSiteContext, saveLanguage } from './site-env'

// Case SITE-31 of plan.md: the security headers of the customer portal and the site, and the CSP in a browser. The admin
// portal is not covered (plan.md).

type Violation = { directive: string, blocked: string }
type Watched = Window & { cspViolations: Violation[], inlineRan?: boolean }

function directive(csp: string, name: string): string[] {
  const found = csp.split(';').map((part) => part.trim().split(/\s+/)).find((words) => words[0] === name)
  return found === undefined ? [] : found.slice(1)
}

async function violations(page: Page): Promise<Violation[]> {
  return page.evaluate(() => (window as unknown as Watched).cspViolations)
}

// titan-ops architecture/security-headers.md#security-headers · OpenViCloud/titan-cloud-console:portal/security-headers.conf.template
// · OpenViCloud/titan-landing:site/security-headers.conf.template
test('SITE-31 the portal and the site send the security headers, their pages break no CSP rule, and an inline script is blocked', async ({ browser }) => {
  const api = new URL(API).origin
  for (const [name, url, frame] of [['portal /', `${PORTAL}/`, 'SAMEORIGIN'], ['site /', `${SITE}/`, 'DENY'], ['site /docs/', `${SITE}/docs/`, 'DENY']]) {
    const { status, headers } = await curl(url, ['-I'])
    const csp = headers['content-security-policy'] ?? ''
    log(`SITE-31 ${name} status=${status} hsts=${headers['strict-transport-security']} nosniff=${headers['x-content-type-options']} referrer=${headers['referrer-policy']} frame=${headers['x-frame-options']} csp=${csp}`)
    expect(status, name).toBe(200)
    expect(headers['strict-transport-security'], name).toBe('max-age=31536000')
    expect(headers['x-content-type-options'], name).toBe('nosniff')
    expect(headers['referrer-policy'], name).toBe('strict-origin-when-cross-origin')
    expect(headers['x-frame-options'], name).toBe(frame)
    expect(directive(csp, 'connect-src'), name).toContain(api)
    expect(directive(csp, 'script-src'), name).toContain("'self'")
    expect(directive(csp, 'script-src'), name).not.toContain("'unsafe-inline'")
  }

  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    await saveLanguage(page, 'en')
    await context.addInitScript(() => {
      const w = window as unknown as Watched
      w.cspViolations = []
      document.addEventListener('securitypolicyviolation', (e) => w.cspViolations.push({ directive: e.effectiveDirective, blocked: e.blockedURI }))
    })
    const beacons: Record<string, string> = {}
    page.on('response', (res) => { if (new URL(res.url()).host === 'static.cloudflareinsights.com') beacons[res.url()] = String(res.status()) })
    page.on('requestfailed', (req) => { if (new URL(req.url()).host === 'static.cloudflareinsights.com') beacons[req.url()] = req.failure()?.errorText ?? 'failed' })
    for (const [name, url] of [['portal-terms', `${PORTAL}/legal/terms`], ['site-home', `${SITE}/`], ['site-docs', `${SITE}/docs/`]]) {
      await page.goto(url, { waitUntil: 'networkidle' })
      await expect(page.locator('h1').first()).toBeVisible()
      const before = await violations(page)
      const analytics = await page.locator('script[src^="https://static.cloudflareinsights.com/"]').count()
      log(`SITE-31 ${name} violations=${JSON.stringify(before)} analytics scripts=${analytics} beacons=${JSON.stringify(beacons)}`)
      expect(before, name).toEqual([])
      if (analytics > 0) {
        expect(Object.values(beacons), `${name}: the Web Analytics script loads`).toContain('200')
      }
      await page.screenshot({ path: `${RESULTS}/SITE-31-${name}.png` })

      await page.evaluate(() => {
        const script = document.createElement('script')
        script.textContent = 'window.inlineRan = true'
        document.head.append(script)
      })
      await expect.poll(async () => (await violations(page)).length, { message: `${name}: the inserted script breaks one rule` }).toBe(1)
      const [blocked] = await violations(page)
      log(`SITE-31 ${name} inserted script: ${JSON.stringify(blocked)}`)
      expect(blocked).toEqual({ directive: 'script-src-elem', blocked: 'inline' })
      expect(await page.evaluate(() => (window as unknown as Watched).inlineRan), `${name}: the inserted script did not run`).toBeUndefined()
    }
  } finally {
    await context.close()
  }
})
