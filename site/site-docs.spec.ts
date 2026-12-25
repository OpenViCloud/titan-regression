import { test, expect, type Page } from '@playwright/test'
import { htmlFunctionCodes, htmlFirstCellCodes, htmlSection, htmlTableRows, markdownFunctionCodes, setDifference } from './site-codes'
import { API, PORTAL, RESULTS, SITE, SUPPORT_ISSUE, log, newSiteContext, openAs, runOk, scrollWidth } from './site-env'

// Cases SITE-15, SITE-21, SITE-24, SITE-27 and SITE-29 of plan.md: the docs, the API reference and the chat box on
// them, in a browser on the agent's machine, not signed in. A case opens one new context (SITE-29 the contexts its row
// names); each page is opened in its own language saved first (site-env.ts `openAs`), so the country of the machine
// plays no part.

const LANGS = [{ lang: 'en', prefix: '' }, { lang: 'vi', prefix: '/vi' }] as const

function landingSha(): string {
  const sha = (process.env.SITE_LANDING_SHA ?? '').trim()
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new Error('SITE_LANDING_SHA is not set to a commit of OpenViCloud/titan-landing: give the commit of the site image the environment runs (full or short sha)')
  }
  return sha
}

// Every `<a>` href (path and hash, decoded) of the section that a level-2 heading with this text opens.
async function sectionOf(page: Page, heading: string): Promise<{ found: boolean, text: string, hrefs: string[] }> {
  return page.evaluate((title) => {
    const h2 = [...document.querySelectorAll('h2')].find((element) => (element.textContent ?? '').trim() === title)
    if (h2 === undefined) {
      return { found: false, text: '', hrefs: [] }
    }
    const start = h2.closest('.sl-heading-wrapper') ?? h2
    const parts: Element[] = []
    for (let next = start.nextElementSibling; next !== null; next = next.nextElementSibling) {
      if (next.matches('h2, .sl-heading-wrapper.level-h2') || next.querySelector('h2') !== null) {
        break
      }
      parts.push(next)
    }
    const hrefs = parts.flatMap((part) => [...part.querySelectorAll('a[href]')]).map((a) => {
      const url = new URL((a as HTMLAnchorElement).href)
      return url.origin === window.location.origin ? decodeURIComponent(url.pathname + url.hash) : url.href
    })
    return { found: true, text: parts.map((part) => part.textContent ?? '').join(' ').replace(/\s+/g, ' '), hrefs }
  }, heading)
}

async function storageKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    ...Object.keys(window.localStorage).map((key) => `local:${key}`),
    ...Object.keys(window.sessionStorage).map((key) => `session:${key}`),
  ].sort())
}

function overlaps(a: { x: number, y: number, width: number, height: number }, b: { x: number, y: number, width: number, height: number }): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

// `walletInsufficientNoTopUp: <string>` of the customer portal the environment serves: the module scripts its index
// loads. Each literal once, whatever the quote.
async function portalWalletTexts(): Promise<string[]> {
  const index = await (await fetch(`${PORTAL}/`)).text()
  const scripts = new Set([
    ...[...index.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/g)].map((match) => match[1]),
    ...[...index.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="(\/assets\/[^"]+\.js)"/g)].map((match) => match[1]),
  ])
  const texts = new Set<string>()
  for (const script of scripts) {
    const bundle = await (await fetch(PORTAL + script)).text()
    for (const match of bundle.matchAll(/walletInsufficientNoTopUp:\s*(?:`([^`]*)`|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g)) {
      texts.add(match[1] ?? JSON.parse(`"${match[2] ?? match[3]}"`))
    }
  }
  return [...texts]
}

function vietnamese(text: string): boolean {
  return /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(text)
}

// Source: titan-ops features/public-site/user-stories.md#us-site-08 · titan-ops features/public-site/design.md#landing-spec
// · OpenViCloud/titan-landing:site/astro.config.mjs (`customCss`: @fontsource/be-vietnam-pro) ·
// OpenViCloud/titan-landing:site/src/styles/starlight.css (`--sl-font`).
test('SITE-15 the docs use Be Vietnam Pro served by the site itself, no third-party host', async ({ browser }) => {
  const pages = [{ path: '/docs/', lang: 'en' }, { path: '/vi/docs/guides/vm/', lang: 'vi' }, { path: '/docs/khong-co/', lang: 'en' }] as const
  const siteHost = new URL(SITE).host
  for (const scheme of ['light', 'dark'] as const) {
    const { context, page } = await newSiteContext(browser, 1440, 900, { colorScheme: scheme })
    const requests: { url: string, type: string }[] = []
    page.on('request', (request) => requests.push({ url: request.url(), type: request.resourceType() }))
    try {
      for (const target of pages) {
        await openAs(page, target.path, target.lang)
        const fonts = await page.evaluate(async () => {
          await document.fonts.ready
          return { family: getComputedStyle(document.body).fontFamily, loaded: document.fonts.check('16px "Be Vietnam Pro"') }
        })
        log(`SITE-15 ${scheme} ${target.path} font-family=${fonts.family} check=${fonts.loaded}`)
        expect(fonts.family.startsWith('"Be Vietnam Pro"'), `${target.path} font-family`).toBe(true)
        expect(fonts.loaded, `${target.path} document.fonts.check`).toBe(true)
        await page.screenshot({ path: `${RESULTS}/SITE-15-${scheme}-${target.path.replace(/\W+/g, '-').replace(/^-|-$/g, '') || 'root'}.png` })
      }
      const web = requests.filter((request) => /^https?:/.test(request.url))
      const fontRequests = web.filter((request) => request.type === 'font')
      log(`SITE-15 ${scheme} font requests: ${fontRequests.map((request) => request.url).join(' ')}`)
      expect(fontRequests.length, 'font requests').toBeGreaterThan(0)
      for (const request of fontRequests) {
        const url = new URL(request.url)
        expect(url.host === siteHost && url.pathname.startsWith('/_astro/') && url.pathname.includes('be-vietnam-pro'), request.url).toBe(true)
      }
      const foreign = [...new Set(web.map((request) => new URL(request.url).host))]
        .filter((host) => host !== siteHost && host !== 'static.cloudflareinsights.com')
      expect(foreign, 'requests to other hosts').toEqual([])
    } finally {
      await context.close()
    }
  }
})

// Source: titan-ops features/support/design.md#two-channels · OpenViCloud/titan-landing:site/src/content/docs/docs/known-limitations.md
// · OpenViCloud/titan-landing:site/src/content/docs/docs/guides/billing.md ·
// OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (`walletInsufficientNoTopUp`; the served portal's bundle is read).
test('SITE-21 the docs send credit requests to a public GitHub issue with the Tenant ID, never "contact OpenViCloud"', async ({ browser }) => {
  const words = {
    en: { credit: 'You cannot buy credit in the portal yet', tenant: 'Tenant ID', profile: 'Profile', public: /\bpublic\b/, personal: /personal data/ },
    vi: { credit: 'Chưa nạp tiền được trên portal', tenant: 'Mã tenant', profile: 'Hồ sơ', public: /công khai/, personal: /dữ liệu cá nhân/ },
  }
  const walletTexts = await portalWalletTexts()
  log(`SITE-21 portal walletInsufficientNoTopUp: ${JSON.stringify(walletTexts)}`)
  const portalText = { en: walletTexts.filter((text) => !vietnamese(text)), vi: walletTexts.filter(vietnamese) }
  expect(portalText.en, 'one English walletInsufficientNoTopUp in the portal bundle').toHaveLength(1)
  expect(portalText.vi, 'one Vietnamese walletInsufficientNoTopUp in the portal bundle').toHaveLength(1)

  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const { lang, prefix } of LANGS) {
      const w = words[lang]
      for (const doc of ['/docs/known-limitations/', '/docs/guides/billing/']) {
        await openAs(page, prefix + doc, lang)
        const text = await page.locator('body').innerText()
        for (const phrase of ['Contact OpenViCloud', 'ask OpenViCloud', 'Liên hệ OpenViCloud', 'nhờ OpenViCloud']) {
          expect(text, `${prefix}${doc}`).not.toContain(phrase)
        }
        const github = await page.locator('a[href*="github.com"]').evaluateAll((links) => links.map((a) => a.getAttribute('href')))
        log(`SITE-21 ${prefix}${doc} links to github.com: ${github.join(' ')}`)
        await page.screenshot({ path: `${RESULTS}/SITE-21-${lang}-${doc.split('/').filter(Boolean).pop()}.png`, fullPage: true })
      }

      await openAs(page, `${prefix}/docs/known-limitations/`, lang)
      const credit = await sectionOf(page, w.credit)
      expect(credit.found, `${prefix} known-limitations: section ${w.credit}`).toBe(true)
      expect(credit.text).toContain(w.tenant)
      expect(credit.text).toContain(w.profile)
      expect(credit.hrefs).toContain(SUPPORT_ISSUE)
      expect(credit.text, 'the issue is public').toMatch(w.public)
      expect(credit.text, 'no personal data in it').toMatch(w.personal)

      await openAs(page, `${prefix}/docs/guides/billing/`, lang)
      const paymentFailed = await page.locator('.sl-markdown-content tr').filter({ has: page.locator('td:first-child', { hasText: 'Payment failed' }) })
        .evaluateAll((rows) => rows.map((row) => ({ text: (row.textContent ?? '').replace(/\s+/g, ' '), hrefs: [...row.querySelectorAll('a')].map((a) => a.getAttribute('href')) })))
      expect(paymentFailed, `${prefix} billing: the Payment failed row`).toHaveLength(1)
      const short = await page.locator('.sl-markdown-content p').filter({ hasText: 'INVOICE_WALLET_INSUFFICIENT' })
        .evaluateAll((ps) => ps.map((p) => ({
          text: (p.textContent ?? '').replace(/\s+/g, ' '),
          hrefs: [...p.querySelectorAll('a')].map((a) => a.getAttribute('href')),
          quotes: [...p.querySelectorAll('strong')].map((strong) => (strong.textContent ?? '').replace(/\s+/g, ' ').trim()),
        })))
      expect(short, `${prefix} billing: the paragraph about a short wallet`).toHaveLength(1)
      for (const place of [paymentFailed[0], short[0]]) {
        expect(place.text).toContain(w.tenant)
        expect(place.text).toContain(w.profile)
        expect(place.hrefs).toContain(SUPPORT_ISSUE)
      }
      // The portal's sentence is the long bold text of that paragraph; the others are button and field names.
      const quote = [...short[0].quotes].sort((a, b) => b.length - a.length)[0]
      log(`SITE-21 ${prefix} billing quotes the portal: "${quote}"`)
      expect(quote).toBe(portalText[lang][0])
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-14 · titan-ops features/public-site/design.md#chat-assistant
// · OpenViCloud/titan-landing:site/src/components/Chat.astro (`data-chat-open`, `data-chat-understand`, `setOpen`, Escape) ·
// OpenViCloud/titan-landing:site/src/components/PageFrame.astro (`.main-frame`: the box sits outside <main>, room under the
// pagination) · OpenViCloud/titan-landing:site/src/i18n/landing.js (`chat`). No question is sent: each one uses the
// OpenRouter quota of the whole account.
test('SITE-24 the chat box on a docs page: opener, notice first, locked input, focus, Esc, no storage, not searchable', async ({ browser }) => {
  const words = {
    en: { open: 'Ask the assistant', title: 'OpenViCloud assistant', send: 'Send', understand: 'I understand' },
    vi: { open: 'Hỏi trợ lý', title: 'Trợ lý OpenViCloud', send: 'Gửi', understand: 'Tôi đã hiểu' },
  }
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const [width, height] of [[1440, 900], [375, 812]]) {
      await page.setViewportSize({ width, height })
      for (const { lang, prefix } of LANGS) {
        const where = `${prefix}/docs/guides/vm/ ${width}px`
        const w = words[lang]
        await openAs(page, `${prefix}/docs/guides/vm/`, lang)
        const before = await storageKeys(page)

        const opener = page.locator('[data-chat-open]')
        await expect(opener).toBeVisible()
        await expect(opener).toHaveText(w.open)
        const place = await opener.evaluate((button) => {
          const box = button.getBoundingClientRect()
          return { position: getComputedStyle(button).position, x: box.left + box.width / 2, y: box.top + box.height / 2, vw: window.innerWidth, vh: window.innerHeight }
        })
        expect(place.position, `${where}: the opener is fixed`).toBe('fixed')
        expect(place.x > place.vw / 2 && place.y > place.vh / 2, `${where}: bottom right ${JSON.stringify(place)}`).toBe(true)

        await opener.click()
        const panel = page.locator('[data-chat-panel]')
        await expect(panel).toBeVisible()
        await expect(panel.locator('#chat-title')).toHaveText(w.title)
        const input = panel.locator('[data-chat-input]')
        const send = panel.locator('[data-chat-send]')
        const notice = panel.locator('.chat-notice p')
        await expect(input).toBeDisabled()
        await expect(send).toBeDisabled()
        await expect(send).toHaveText(w.send)
        const noticeBox = await notice.boundingBox()
        const inputBox = await input.boundingBox()
        expect(noticeBox !== null && inputBox !== null && noticeBox.y + noticeBox.height <= inputBox.y, `${where}: the notice stands above the input`).toBe(true)
        await page.screenshot({ path: `${RESULTS}/SITE-24-${lang}-${width}-open.png` })

        const understand = panel.locator('[data-chat-understand]')
        await expect(understand).toHaveText(w.understand)
        await understand.click()
        await expect(understand).toBeHidden()
        await expect(input).toBeEnabled()
        await expect(input).toBeFocused()

        await page.keyboard.press('Escape')
        await expect(panel).toBeHidden()
        await expect(opener).toBeFocused()
        expect(await storageKeys(page), `${where}: the chat box writes no storage`).toEqual(before)

        if (width === 375) {
          await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
          await page.waitForTimeout(300)
          expect(await scrollWidth(page), `${where}`).toBe(375)
          const next = page.locator('.pagination-links a[rel="next"]')
          await expect(next, `${where}: the next page card`).toBeVisible()
          const nextBox = await next.boundingBox()
          const openerBox = await opener.boundingBox()
          expect(nextBox !== null && openerBox !== null && !overlaps(nextBox, openerBox),
            `${where}: the opener ${JSON.stringify(openerBox)} does not cover the next card ${JSON.stringify(nextBox)}`).toBe(true)
          await page.screenshot({ path: `${RESULTS}/SITE-24-${lang}-${width}-end.png` })

          const search = page.locator('site-search button[data-open-modal]').first()
          await expect(search).toBeEnabled({ timeout: 15_000 })
          await search.click()
          const box = page.locator('dialog[open] .pagefind-ui__search-input').first()
          await box.fill('Your questions are stored')
          const message = page.locator('dialog[open] .pagefind-ui__message')
          await expect(message).toContainText('Your questions are stored', { timeout: 15_000 })
          const results = await page.locator('dialog[open] .pagefind-ui__result').count()
          log(`SITE-24 ${where} search: "${await message.textContent()}" results=${results}`)
          expect(results, `${where}: search finds nothing from the chat box`).toBe(0)
          await page.screenshot({ path: `${RESULTS}/SITE-24-${lang}-${width}-search.png` })
          await page.keyboard.press('Escape')
        }
      }
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/design.md#docs-scope · OpenViCloud/titan-landing:site/src/content/docs/docs/known-limitations.md
// (section Functions are not available yet) · OpenViCloud/titan-landing:site/src/content/docs/docs/concepts/error-codes.md
// (section Functions) · OpenViCloud/titan-landing:site/src/content/docs/docs/concepts/quotas.md (section Fixed limits).
// The FUNCTION_* codes the served page must list are those of error-codes.md at SITE_LANDING_SHA, the commit of the site
// image the environment runs, not a fixed count: a landing commit that adds a code adds it to both.
test('SITE-27 functions in the docs: the limitation, the error codes of the landing commit, the fixed limits', async ({ browser }) => {
  const sha = landingSha()
  const sourceUrl = `https://raw.githubusercontent.com/OpenViCloud/titan-landing/${sha}/site/src/content/docs/docs/concepts/error-codes.md`
  const source = await runOk('curl', ['-fsSL', sourceUrl])
  const expected = markdownFunctionCodes(source.stdout)
  log(`SITE-27 error-codes.md @${sha}: ${expected.length} FUNCTION_* codes ${expected.join(' ')}`)
  expect(expected.length, 'the Functions section of error-codes.md lists codes').toBeGreaterThan(0)

  const words = {
    en: {
      limitation: 'Functions are not available yet', errors: '/docs/concepts/error-codes/#functions', errorsId: 'functions',
      errorsHeading: 'Functions', quotas: '/docs/concepts/quotas/#fixed-limits', quotasId: 'fixed-limits', quotasHeading: 'Fixed limits',
    },
    vi: {
      limitation: 'Function chưa có', errors: '/vi/docs/concepts/error-codes/#function', errorsId: 'function',
      errorsHeading: 'Function', quotas: '/vi/docs/concepts/quotas/#giới-hạn-cố-định', quotasId: 'giới-hạn-cố-định', quotasHeading: 'Giới hạn cố định',
    },
  }
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const { lang, prefix } of LANGS) {
      const w = words[lang]
      await openAs(page, `${prefix}/docs/known-limitations/`, lang)
      const limitation = await sectionOf(page, w.limitation)
      log(`SITE-27 ${prefix}/docs/known-limitations/ ${w.limitation}: ${JSON.stringify(limitation.hrefs)}`)
      expect(limitation.found, `${prefix} known-limitations: section ${w.limitation}`).toBe(true)
      expect(limitation.hrefs).toContain(w.errors)
      expect(limitation.hrefs).toContain(w.quotas)
      expect(await page.content()).not.toContain('/docs/guides/functions/')
      await page.screenshot({ path: `${RESULTS}/SITE-27-${lang}-known-limitations.png` })

      await openAs(page, w.errors, lang)
      const errorsHtml = await page.content()
      await expect(page.locator(`h2[id="${w.errorsId}"]`)).toHaveText(w.errorsHeading)
      const shown = htmlFunctionCodes(errorsHtml, w.errorsId)
      const difference = setDifference(expected, shown)
      log(`SITE-27 ${w.errors}: ${shown.length} FUNCTION_* codes; missing ${difference.missing.join(' ') || '-'}; extra ${difference.extra.join(' ') || '-'}`)
      expect(difference, `${w.errors}: the FUNCTION_* codes of error-codes.md @${sha}`).toEqual({ missing: [], extra: [] })
      if (lang === 'en') {
        const vmSection = htmlSection(errorsHtml, 'vms-vm-snapshots-ssh-and-console-sessions')
        expect(vmSection, 'the section VMs, VM snapshots, SSH and console sessions').not.toBeNull()
        expect(htmlFirstCellCodes(vmSection as string)).toContain('WEBSOCKET_REQUIRED')
      }
      expect(errorsHtml).not.toContain('/docs/guides/functions/')
      await page.screenshot({ path: `${RESULTS}/SITE-27-${lang}-error-codes.png` })

      await openAs(page, w.quotas, lang)
      const quotasHtml = await page.content()
      await expect(page.locator(`h2[id="${w.quotasId}"]`)).toHaveText(w.quotasHeading)
      if (lang === 'en') {
        const fixed = htmlSection(quotasHtml, w.quotasId)
        expect(fixed, 'the section Fixed limits').not.toBeNull()
        const rows = htmlTableRows(fixed as string)
        log(`SITE-27 Fixed limits: ${JSON.stringify(rows)}`)
        const value = (limit: RegExp): string | undefined => rows.find((cells) => limit.test(cells[0]))?.[1]
        expect(value(/^SSH and console sessions\b/), 'SSH and console sessions').toMatch(/^5\b/)
        expect(value(/^Functions$/), 'functions').toMatch(/^20\b/)
        expect(value(/^Function secrets$/), 'function secrets').toMatch(/^50\b/)
      }
      expect(quotasHtml).not.toContain('/docs/guides/functions/')
      await page.screenshot({ path: `${RESULTS}/SITE-27-${lang}-quotas.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-18 · titan-ops features/public-site/design.md#api-reference
// · OpenViCloud/titan-landing:site/src/api-reference/coverage.js (`excluded`: functions and top-ups) ·
// OpenViCloud/titan-landing:site/src/components/ApiReference.astro (`section` per operation, `p.route`, `boxesOf`) ·
// OpenViCloud/titan-landing:site/astro.config.mjs (sidebar).
test('SITE-29 the API reference: header and language links, every operation of the spec, a curl and an answer each', async ({ browser }) => {
  const methods = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options']
  const swagger = await (await fetch(`${API}/swagger/v1/swagger.json`)).json() as { paths: Record<string, Record<string, unknown>> }
  const outOfScope = /\/(functions|function-secrets|function-clusters|function-runtimes|function-sizes|topups)\b/
  const expected = Object.entries(swagger.paths).flatMap(([route, operations]) => Object.keys(operations)
    .filter((method) => methods.includes(method)).map((method) => `${method.toUpperCase()} ${route}`))
    .filter((key) => !outOfScope.test(key)).sort()
  log(`SITE-29 swagger.json: ${expected.length} operations in scope`)

  const operationsOf = (page: Page) => page.locator('main section').evaluateAll((sections) => sections
    .filter((section) => section.querySelector('p.route') !== null)
    .map((section) => {
      const spans = section.querySelectorAll('p.route > span')
      const tabs = [...section.querySelectorAll('[data-box]')].map((box) => ({
        title: (box.querySelector('.dots em')?.textContent ?? '').trim(),
        tabs: [...box.querySelectorAll('button[data-tab]')].map((tab) => (tab.textContent ?? '').trim()),
        panes: [...box.querySelectorAll('[data-pane]')].map((pane) => pane.textContent ?? ''),
      }))
      return { key: `${(spans[0]?.textContent ?? '').trim()} ${(spans[1]?.textContent ?? '').trim()}`, boxes: tabs }
    }))

  const pages: Record<string, { key: string, boxes: { title: string, tabs: string[], panes: string[] }[] }[]> = {}
  const desktop = await newSiteContext(browser, 1440, 900)
  try {
    const page = desktop.page
    await openAs(page, '/', 'en')
    await page.locator('header nav').getByRole('link', { name: 'API', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/api-reference/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    pages.en = await operationsOf(page)
    await page.screenshot({ path: `${RESULTS}/SITE-29-en-1440.png` })
    await page.locator('header a.lang-switch').click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/vi/api-reference/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi')
    pages.vi = await operationsOf(page)
    await page.goto(`${SITE}/vi/docs/`)
    await expect(page.locator('html')).toHaveAttribute('lang', 'vi')
    const sidebarHref = await page.locator('nav.sidebar a, #starlight__sidebar a').filter({ hasText: /^\s*Tài liệu API\s*$/ }).first().getAttribute('href')
    log(`SITE-29 /vi/docs/ sidebar Tài liệu API → ${sidebarHref}`)
    expect(new URL(sidebarHref ?? '', SITE).pathname).toBe('/vi/api-reference/')
  } finally {
    await desktop.context.close()
  }

  for (const { lang, prefix } of LANGS) {
    const narrow = await newSiteContext(browser, 375, 812)
    try {
      if (lang === 'en') {
        await openAs(narrow.page, '/api-reference/', 'en')
      } else {
        // A new context with nothing saved: a Vietnamese page stays Vietnamese.
        await narrow.page.goto(`${SITE}${prefix}/api-reference/`)
      }
      await expect(narrow.page.locator('html')).toHaveAttribute('lang', lang)
      expect(await scrollWidth(narrow.page), `${prefix}/api-reference/ at 375px`).toBe(375)
      if (lang === 'vi') {
        await narrow.page.screenshot({ path: `${RESULTS}/SITE-29-vi-375.png` })
      }
    } finally {
      await narrow.context.close()
    }
  }

  const response = { en: 'response', vi: 'câu trả lời' }
  for (const { lang } of LANGS) {
    const shown = pages[lang]
    const keys = shown.map((op) => op.key).sort()
    const difference = setDifference(expected, keys)
    log(`SITE-29 /${lang}/ api-reference: ${keys.length} operations; missing ${difference.missing.join(', ') || '-'}; extra ${difference.extra.join(', ') || '-'}`)
    expect(difference, `${lang}: the operations of the spec, functions and top-ups left out`).toEqual({ missing: [], extra: [] })
    expect(keys.length, `${lang}: each operation once`).toBe(new Set(keys).size)
    for (const op of shown) {
      const curlBox = op.boxes.find((box) => box.tabs.includes('curl'))
      expect(curlBox?.panes.some((pane) => pane.includes('curl ')), `${lang} ${op.key}: a curl command`).toBe(true)
      expect(op.boxes.some((box) => box.title === response[lang] && box.panes.length > 0), `${lang} ${op.key}: a sample answer`).toBe(true)
    }
  }

  for (const { lang, prefix } of LANGS) {
    const reader = await newSiteContext(browser, 1440, 900)
    try {
      for (const doc of ['/docs/concepts/vm-states/', '/docs/guides/vm/']) {
        if (lang === 'en') {
          await openAs(reader.page, doc, 'en')
        } else {
          await reader.page.goto(`${SITE}${prefix}${doc}`)
          await expect(reader.page.locator('html')).toHaveAttribute('lang', 'vi')
        }
        const lines = await reader.page.locator('.sl-markdown-content').locator('tr, li, p').allTextContents()
        const refused = lines.filter((line) => line.includes('Starting') && line.includes('Stopping') && /delet|xoá/i.test(line))
        log(`SITE-29 ${prefix}${doc} states that cannot be deleted: ${JSON.stringify(refused)}`)
        expect(refused.length, `${prefix}${doc} names Starting and Stopping among the states a VM cannot be deleted in`).toBeGreaterThan(0)
      }
    } finally {
      await reader.context.close()
    }
  }
})
