import { test, expect, type Locator, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { ADMIN, PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, log, startLog } from './api'

// Cases UI-09..UI-11, UI-15, UI-43 and UI-45 of plan.md: theme, brand, language and the shell of both portals.
// Colours are the token values of OpenViCloud/titan-cloud-console:portal/src/index.css (light in @theme, dark under [data-theme=dark]).
const LIGHT_BACKGROUND = 'rgb(243, 244, 247)'
const DARK_BACKGROUND = 'rgb(13, 14, 18)'

async function background(page: Page): Promise<string> {
  return page.evaluate(() => getComputedStyle(document.body).backgroundColor)
}

async function chooseTheme(page: Page, label: 'System' | 'Light' | 'Dark'): Promise<void> {
  await page.getByRole('button', { name: /account menu for/i }).click()
  await page.getByRole('menuitemradio', { name: label }).click()
}

test.describe.serial('portal-ui shell', () => {
  test.beforeAll(async ({ browser }) => {
    startLog('portal-ui')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    const page = await pageOf('tenant')
    // Leave the account on System so the next run starts from the OS setting.
    await page.evaluate(() => localStorage.removeItem('ovc-theme'))
    // Leave no language picked, so the other specs start from the default (the runner is not in Vietnam).
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
    const admin = await pageOf('admin')
    await admin.evaluate(() => localStorage.removeItem('ovc-lang'))
    await closeSessions()
  })

  // OpenViCloud/titan-cloud-console:portal/src/index.css (@theme, prefers-color-scheme block) · OpenViCloud/titan-cloud-console:portal/src/lib/theme.ts
  test('UI-09 the theme follows the OS, and the account-menu choice wins and survives a reload', async () => {
    const page = await pageOf('tenant')
    await page.evaluate(() => localStorage.removeItem('ovc-theme'))
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-theme'))).toBe(false)
    expect(await background(page)).toBe(LIGHT_BACKGROUND)

    await page.emulateMedia({ colorScheme: 'dark' })
    expect(await background(page)).toBe(DARK_BACKGROUND)
    // Cards animate their colours (transition-colors); a screenshot taken at once shows them half-way.
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => {
      const card = document.querySelector('main .rounded-xl')
      if (card === null) return 'no card'
      return getComputedStyle(card).backgroundColor
    })).not.toBe('rgb(255, 255, 255)')
    await page.screenshot({ path: `${RESULTS}/UI-09-system-dark.png` })

    await chooseTheme(page, 'Light')
    expect(await page.evaluate(() => document.documentElement.getAttribute('data-theme'))).toBe('light')
    expect(await background(page)).toBe(LIGHT_BACKGROUND)
    await page.reload({ waitUntil: 'networkidle' })
    expect(await background(page)).toBe(LIGHT_BACKGROUND)
    await page.screenshot({ path: `${RESULTS}/UI-09-light-after-reload.png` })

    await chooseTheme(page, 'System')
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-theme'))).toBe(false)
    expect(await background(page)).toBe(DARK_BACKGROUND)
    log('UI-09 system→dark, Light kept after reload, System back to OS')
  })

  // OpenViCloud/titan-cloud-console:portal/index.html <title> · OpenViCloud/titan-cloud-console:portal/src/components/MainLayout.tsx
  // OpenViCloud/titan-admin-console:portal/admin.html <title> · OpenViCloud/titan-admin-console:portal/src/admin/layout/AdminLayout.tsx
  test('UI-10 both portals carry the OpenViCloud brand', async () => {
    const tenant = await pageOf('tenant')
    await tenant.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    await expect(tenant).toHaveTitle('OpenViCloud')
    await expect(tenant.getByRole('banner')).toContainText('OpenViCloud')
    expect(await tenant.content()).not.toContain('Titan Cloud')

    const admin = await pageOf('admin')
    await admin.goto(ADMIN + '/', { waitUntil: 'networkidle' })
    await expect(admin).toHaveTitle('OpenViCloud Admin')
    await expect(admin.getByRole('banner')).toContainText('OpenViCloud')
    await expect(admin.getByRole('banner')).toContainText('Admin')
    await admin.screenshot({ path: `${RESULTS}/UI-10-admin.png` })
    log('UI-10 titles OpenViCloud / OpenViCloud Admin')
  })

  // OpenViCloud/titan-cloud-console:portal/src/components/shell/AppShell.tsx (drawer under 900px)
  test('UI-11 at 375px the menu is a drawer and nothing scrolls sideways', async () => {
    const page = await pageOf('tenant')
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto(PORTAL + '/vms', { waitUntil: 'networkidle' })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
    const sidebar = page.locator('#app-sidebar')
    await expect(sidebar).toHaveAttribute('data-open', 'false')
    await page.getByRole('button', { name: 'Open navigation' }).click()
    await expect(sidebar).toHaveAttribute('data-open', 'true')
    await page.screenshot({ path: `${RESULTS}/UI-11-drawer.png` })
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Networks' }).click()
    await expect(page).toHaveURL(/\/networks$/)
    await expect(sidebar).toHaveAttribute('data-open', 'false')
    await page.setViewportSize({ width: 1400, height: 900 })
    log('UI-11 scrollWidth 375, drawer opens and closes on navigation')
  })

  // OpenViCloud/titan-cloud-console:portal/src/i18n/LanguageProvider.tsx · OpenViCloud/titan-cloud-console:portal/src/i18n/lang.ts
  // OpenViCloud/titan-cloud-console:portal/src/components/shell/AppShell.tsx
  // (titan-ops features/cloud-console/design.md#portal-language)
  test('UI-15 the language starts from the IP country, the account-menu choice wins and survives a reload', async () => {
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
    await page.reload({ waitUntil: 'networkidle' })
    // The same trace the portal reads; without Cloudflare in front (dev) it is not a trace and the portal stays English.
    const country = await page.evaluate(async () => {
      try {
        const response = await fetch('/cdn-cgi/trace')
        const line = (await response.text()).split('\n').find(l => l.startsWith('loc='))
        if (line === undefined) return null
        return line.slice(4).trim()
      } catch {
        return null
      }
    })
    const expected = country === 'VN' ? 'vi' : 'en'
    // English is also the language before the trace answers: wait past the portal's 1.5 s trace timeout.
    await page.waitForTimeout(2_000)
    expect(await page.evaluate(() => document.documentElement.lang)).toBe(expected)
    expect(await page.evaluate(() => localStorage.getItem('ovc-lang'))).toBeNull()
    log(`UI-15 trace loc=${country} ⇒ first visit in ${expected}, guess not saved`)

    await page.getByRole('button', { name: /account menu for|menu tài khoản của/i }).click()
    await page.getByRole('menuitemradio', { name: 'Tiếng Việt' }).click()
    const nav = page.getByRole('navigation', { name: 'Điều hướng chính' })
    await expect(nav.getByRole('link', { name: 'Máy ảo' })).toBeVisible()
    await expect(nav.getByRole('link', { name: 'Hoá đơn' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('vi')
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByRole('navigation', { name: 'Điều hướng chính' }).getByRole('link', { name: 'Tổng quan' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('ovc-lang'))).toBe('vi')
    await page.screenshot({ path: `${RESULTS}/UI-15-customer-vi.png` })

    await page.getByRole('button', { name: /menu tài khoản của/i }).click()
    await page.getByRole('menuitemradio', { name: 'English' }).click()
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Virtual Machines' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.lang)).toBe('en')

    // The admin portal has the same switch, and remembers the choice across a reload.
    const admin = await pageOf('admin')
    await admin.goto(ADMIN + '/', { waitUntil: 'networkidle' })
    await admin.getByRole('button', { name: /account menu for|menu tài khoản của/i }).click()
    await admin.getByRole('menuitemradio', { name: 'Tiếng Việt' }).click()
    await expect(admin.getByRole('navigation', { name: 'Điều hướng chính' }).getByRole('link', { name: 'Tenant' })).toBeVisible()
    await admin.reload({ waitUntil: 'networkidle' })
    await expect(admin.getByRole('heading', { level: 1 })).toHaveText('Tổng quan')
    expect(await admin.evaluate(() => document.documentElement.lang)).toBe('vi')
    await admin.screenshot({ path: `${RESULTS}/UI-15-admin-vi.png` })
    log('UI-15 vi picked and kept after reload; English back; admin vi kept after reload')
  })

  // titan-ops features/cloud-console/design.md#portal-language (a top-bar button names the other language in itself; the account
  // menu keeps both) · titan-ops features/cloud-console/design.md#portal-shell (nothing scrolls sideways at 375px) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/shell/AppShell.tsx (languageOptions filtered to the other language),
  // the same file in OpenViCloud/titan-admin-console
  test('UI-43 the top bar has a button naming the other language: at 375px it fits, switches the portal to Vietnamese and back, and is remembered; the admin portal has it too', async () => {
    const page = await pageOf('tenant')
    await page.setViewportSize({ width: 375, height: 812 })
    try {
      await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
      await page.evaluate(() => localStorage.setItem('ovc-lang', 'en'))
      await page.reload({ waitUntil: 'networkidle' })
      const banner = page.getByRole('banner')
      const toVietnamese = banner.getByRole('button', { name: 'Tiếng Việt', exact: true })
      await expect(toVietnamese).toBeInViewport({ ratio: 1 })
      await expect(toVietnamese).toHaveAttribute('lang', 'vi')
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
      await page.screenshot({ path: `${RESULTS}/UI-43-customer-375-en.png` })

      await toVietnamese.click()
      await expect(page.getByRole('navigation', { name: 'Điều hướng chính' })).toBeAttached()
      expect(await page.evaluate(() => document.documentElement.lang)).toBe('vi')
      const toEnglish = banner.getByRole('button', { name: 'English', exact: true })
      await expect(toEnglish).toBeInViewport({ ratio: 1 })
      await expect(banner.getByRole('button', { name: 'Tiếng Việt', exact: true })).toHaveCount(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
      await page.reload({ waitUntil: 'networkidle' })
      expect(await page.evaluate(() => localStorage.getItem('ovc-lang'))).toBe('vi')
      await page.screenshot({ path: `${RESULTS}/UI-43-customer-375-vi.png` })
      await banner.getByRole('button', { name: 'English', exact: true }).click()
      expect(await page.evaluate(() => document.documentElement.lang)).toBe('en')
    } finally {
      await page.setViewportSize({ width: 1400, height: 900 })
    }

    const admin = await pageOf('admin')
    await admin.goto(ADMIN + '/', { waitUntil: 'networkidle' })
    await admin.evaluate(() => localStorage.setItem('ovc-lang', 'en'))
    await admin.reload({ waitUntil: 'networkidle' })
    await admin.getByRole('banner').getByRole('button', { name: 'Tiếng Việt', exact: true }).click()
    await expect(admin.getByRole('navigation', { name: 'Điều hướng chính' })).toBeVisible()
    await admin.screenshot({ path: `${RESULTS}/UI-43-admin-vi.png` })
    await admin.getByRole('banner').getByRole('button', { name: 'English', exact: true }).click()
    await expect(admin.getByRole('navigation', { name: 'Main' })).toBeVisible()
    log('UI-43 customer at 375px: Tiếng Việt fits, switches to vi and back, kept after reload; admin switches too')
  })

  // titan-ops features/public-site/design.md#brand-icon · titan-ops features/cloud-console/design.md#portal-shell ·
  // OpenViCloud/titan-cloud-console:portal/src/components/shell/AppShell.tsx (BrandMark: <img src={BRAND_MARK_SRC} width 28
  // height 28 class h-7 w-7>, first in the top bar's brand link before brand and brandSuffix, and in the drawer's header before
  // brand; the old mark, an svg circle, is gone) · OpenViCloud/titan-admin-console:portal/src/components/shell/AppShell.tsx
  // (BrandMark, the same) · OpenViCloud/titan-admin-console:portal/src/admin/layout/AdminLayout.tsx (brand OpenViCloud,
  // brandSuffix Admin) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (shell.openNavigation).
  // The hashed names are written by hand, no build step or vite plugin makes them (the portals' vite.config.ts has none):
  // OpenViCloud/titan-cloud-console@61a1dc9a585da65ca7911fd7f592136fdfa1a218:portal/src/lib/brandIcon.ts (BRAND_MARK_SRC '/brand-mark-bb71e0a73a3e.png') ·
  // OpenViCloud/titan-admin-console@a97aaf2947167999146759f5c84529be2e06954d:portal/src/lib/brandIcon.ts (BRAND_MARK_SRC, the same) ·
  // OpenViCloud/titan-cloud-console@61a1dc9a585da65ca7911fd7f592136fdfa1a218:portal/index.html · OpenViCloud/titan-admin-console@a97aaf2947167999146759f5c84529be2e06954d:portal/admin.html (both: link rel=icon type
  // image/png href /favicon-3b0f24a296ec.png, link rel=apple-touch-icon href /apple-touch-icon-97a59327a2d3.png) ·
  // OpenViCloud/titan-cloud-console@61a1dc9a585da65ca7911fd7f592136fdfa1a218:portal/src/test/pageIcons.test.ts · OpenViCloud/titan-admin-console@a97aaf2947167999146759f5c84529be2e06954d:portal/src/test/pageIcons.test.ts
  // (iconFile, 'each icon file is a PNG whose name carries the first 12 hex of its sha256': each name held to the bytes in public/)
  // · OpenViCloud/titan-cloud-console@61a1dc9a585da65ca7911fd7f592136fdfa1a218:portal/nginx.conf · OpenViCloud/titan-admin-console@a97aaf2947167999146759f5c84529be2e06954d:portal/nginx.admin.conf (a .png kept a year, so new bytes
  // need a new name). The spec reads the names from the pages, so a new icon needs no edit here, and hashes the bytes each portal serves.
  test('UI-45 both portals show the /brand-mark-<12 hex>.png mark before the brand in the top bar (and the customer drawer at 375px), and declare /favicon-<12 hex>.png and /apple-touch-icon-<12 hex>.png, each name the sha256 of the PNG served', async () => {
    const PNG_SIGNATURE = '89504e470d0a1a0a'
    const MARK = /^\/brand-mark-([0-9a-f]{12})\.png$/
    const FAVICON = /^\/favicon-([0-9a-f]{12})\.png$/
    const TOUCH_ICON = /^\/apple-touch-icon-([0-9a-f]{12})\.png$/
    const MARK_IMG = 'img[src^="/brand-mark-"]'

    // The children of a brand element in order: the image by its src, then each non-empty text.
    const partsOf = (scope: Locator) => scope.evaluate((el) => Array.from(el.childNodes).map((node) => {
      if (node instanceof HTMLImageElement) return `img ${node.getAttribute('src')}`
      return (node.textContent ?? '').trim()
    }).filter((part) => part !== ''))

    // Checks the mark, then the words, and gives back the mark's src.
    const expectMark = async (scope: Locator, words: string[], at: string): Promise<string> => {
      const parts = await partsOf(scope)
      const src = (parts[0] ?? '').replace(/^img /, '')
      expect(parts[0] ?? '', `${at}: the image mark comes first, ${JSON.stringify(parts)}`).toMatch(/^img /)
      expect(src, `${at}: the mark is /brand-mark-<12 hex>.png`).toMatch(MARK)
      expect(parts.slice(1), `${at}: the mark, then ${words.join(' ')}`).toEqual(words)
      const mark = scope.locator(`img[src="${src}"]`)
      await expect(mark).toBeVisible()
      const box = await mark.boundingBox()
      expect(box !== null && Math.round(box.width) === 28 && Math.round(box.height) === 28, `${at}: mark ${JSON.stringify(box)} is 28×28`).toBe(true)
      expect(await mark.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0), `${at}: ${src} loaded`).toBe(true)
      await expect(scope.locator('svg'), `${at}: no drawn circle mark`).toHaveCount(0)
      return src
    }

    // The two head links and the mark: each name matches its pattern, and its 12 hex are the first 12 of the sha256 of the bytes
    // the portal serves under it, a 200 image/png.
    const expectIcons = async (page: Page, origin: string, mark: string, at: string) => {
      const favicon = page.locator('head link[rel="icon"]')
      const touchIcon = page.locator('head link[rel="apple-touch-icon"]')
      await expect(favicon).toHaveCount(1)
      await expect(touchIcon).toHaveCount(1)
      await expect(favicon).toHaveAttribute('type', 'image/png')
      const files: Array<{ path: string, pattern: RegExp }> = [
        { path: (await favicon.getAttribute('href')) ?? '', pattern: FAVICON },
        { path: (await touchIcon.getAttribute('href')) ?? '', pattern: TOUCH_ICON },
        { path: mark, pattern: MARK },
      ]
      for (const { path, pattern } of files) {
        const named = pattern.exec(path)
        expect(named, `${at}: ${path} matches ${pattern}`).not.toBeNull()
        const reply = await page.request.get(origin + path)
        expect(reply.status(), `${at} ${path}`).toBe(200)
        expect(reply.headers()['content-type'] ?? '', `${at} ${path} content-type`).toMatch(/^image\/png\b/)
        const bytes = await reply.body()
        expect(bytes.subarray(0, 8).toString('hex'), `${at} ${path} is a PNG, not the SPA's HTML`).toBe(PNG_SIGNATURE)
        const sha = createHash('sha256').update(bytes).digest('hex')
        expect(named?.[1], `${at} ${path}: the name carries the first 12 hex of sha256 ${sha} of the bytes served`).toBe(sha.slice(0, 12))
      }
      log(`UI-45 ${at}: ${files.map((f) => f.path).join(', ')} 200 image/png, each name the first 12 hex of the sha256 of its bytes`)
    }

    const page = await pageOf('tenant')
    try {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
      await page.evaluate(() => localStorage.setItem('ovc-lang', 'en'))
      await page.reload({ waitUntil: 'networkidle' })
      const brandOf = (p: Page) => p.getByRole('banner').locator('a[href="/"]').filter({ hasText: 'OpenViCloud' })
      const customerMark = await expectMark(brandOf(page), ['OpenViCloud'], 'customer 1440')
      await page.screenshot({ path: `${RESULTS}/UI-45-customer-1440.png` })
      await expectIcons(page, PORTAL, customerMark, 'customer')

      await page.setViewportSize({ width: 375, height: 812 })
      await page.reload({ waitUntil: 'networkidle' })
      expect(await expectMark(brandOf(page), ['OpenViCloud'], 'customer 375'), 'customer 375: the same mark as at 1440').toBe(customerMark)
      await page.getByRole('button', { name: 'Open navigation' }).click()
      const sidebar = page.locator('#app-sidebar')
      await expect(sidebar).toHaveAttribute('data-open', 'true')
      const drawerBrand = sidebar.locator('span').filter({ has: page.locator(MARK_IMG) })
      expect(await expectMark(drawerBrand, ['OpenViCloud'], 'customer 375 menu'), 'customer 375 menu: the same mark as the top bar').toBe(customerMark)
      await page.screenshot({ path: `${RESULTS}/UI-45-customer-375-menu.png` })
    } finally {
      await page.setViewportSize({ width: 1400, height: 900 })
    }

    const admin = await pageOf('admin')
    await admin.goto(ADMIN + '/', { waitUntil: 'networkidle' })
    const adminMark = await expectMark(admin.getByRole('banner').locator('a[href="/"]').filter({ hasText: 'OpenViCloud' }), ['OpenViCloud', 'Admin'], 'admin 1400')
    await admin.screenshot({ path: `${RESULTS}/UI-45-admin.png` })
    await expectIcons(admin, ADMIN, adminMark, 'admin')
    log('UI-45 the hashed image mark before OpenViCloud in both top bars and the customer drawer, no svg mark left')
  })
})
