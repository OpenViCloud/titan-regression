import { test, expect, type Page } from '@playwright/test'
import { fetchOnceMoreOnEdgeFailure } from './edge-retry'
import { API, RESULTS, SITE, log, newSiteContext, openAs, scrollWidth } from './site-env'
import { decimalText, monthlyAmount, wholeText, type Lang } from './site-prices'

// Cases SITE-07, SITE-10, SITE-13, SITE-14, SITE-18, SITE-19, SITE-20, SITE-25 and SITE-26 of plan.md: the landing page
// (and the docs header and chat opener the same cases name), in a browser on the agent's machine, not signed in.
// A case opens one new context; each page is opened in its own language saved first (site-env.ts `openAs`), so the
// country of the machine plays no part.

const LANGS = [{ lang: 'en', prefix: '' }, { lang: 'vi', prefix: '/vi' }] as const

type VmOffering = { id: string, name: string, vcpu: number, memoryMb: number, pricePerHour: number }
type VolumeOffering = { name: string, pricePerGbPerHour: number }

const UNIT: Record<Lang, { hour: string, month: string }> = { en: { hour: 'hour', month: 'month' }, vi: { hour: 'giờ', month: 'tháng' } }

async function apiJson<T>(route: string): Promise<T> {
  const res = await fetchOnceMoreOnEdgeFailure(API + route, { headers: { Accept: 'application/json' } })
  expect(res.status, `GET ${route}`).toBe(200)
  return await res.json() as T
}

async function portalUrlOfConfig(): Promise<string> {
  const res = await fetch(`${SITE}/config.json`, { headers: { Accept: 'application/json' } })
  expect(res.status, 'GET /config.json').toBe(200)
  const config = await res.json() as { portalUrl?: string }
  expect(typeof config.portalUrl, 'config.json portalUrl').toBe('string')
  return config.portalUrl as string
}

async function signupHrefs(page: Page): Promise<(string | null)[]> {
  return page.locator('[data-signup]').evaluateAll((links) => links.map((link) => link.getAttribute('href')))
}

function normalized(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

// The rectangle of the brand name's own text (not of its element) and of the Beta label, in the landing header.
async function brandBoxes(page: Page): Promise<{ name: DOMRect | null, beta: DOMRect | null, betaText: string, inLogoLink: boolean }> {
  return page.evaluate(() => {
    const link = document.querySelector('header a.brand')
    const beta = link?.querySelector('.brand-beta') ?? null
    const nameNode = [...(link?.querySelector('.brand-name')?.childNodes ?? [])]
      .find((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes('OpenViCloud'))
    let name: DOMRect | null = null
    if (nameNode !== undefined) {
      const range = document.createRange()
      range.selectNodeContents(nameNode)
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0)
      name = rects.length === 0 ? null : rects[0].toJSON() as DOMRect
    }
    return {
      name,
      beta: beta === null ? null : beta.getBoundingClientRect().toJSON() as DOMRect,
      betaText: (beta?.textContent ?? '').trim(),
      inLogoLink: link !== null && link.querySelector('img') !== null,
    }
  })
}

// The terminal panel under `selector`: its steps (command lines, outputs, their colours and order) and its overflow.
async function terminal(page: Page, selector: string) {
  return page.locator(selector).evaluate((pre) => ({
    steps: [...pre.querySelectorAll('.step')].map((step) => ({
      order: [...step.children].map((child) => child.classList.contains('term-out') ? 'out' : 'line'),
      lines: [...step.querySelectorAll('.line')].map((line) => ({
        text: line.textContent ?? '',
        cont: line.classList.contains('cont'),
        before: getComputedStyle(line, '::before').content,
        color: getComputedStyle(line).color,
      })),
      outs: [...step.querySelectorAll('.term-out')].map((out) => ({ text: out.textContent ?? '', color: getComputedStyle(out).color })),
    })),
    scrollWidth: pre.scrollWidth,
    clientWidth: pre.clientWidth,
    overflowX: getComputedStyle(pre).overflowX,
  }))
}

// The x where each labelled value of the vm create output starts (ID:, Name:, … Public IPv6:).
async function valueColumns(page: Page, selector: string): Promise<number[]> {
  return page.locator(selector).evaluate((pre) => {
    const outs = [...pre.querySelectorAll('.step')][1]?.querySelectorAll('.term-out') ?? []
    return [...outs].slice(1, 7).map((out) => {
      const node = out.firstChild
      const text = node?.textContent ?? ''
      const at = text.search(/:\s+\S/)
      const start = at === -1 ? -1 : at + 1 + (/^\s+/.exec(text.slice(at + 1))?.[0].length ?? 0)
      if (node === null || start < 0) {
        return Number.NaN
      }
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + 1)
      return range.getBoundingClientRect().left
    })
  })
}

// Every visible text node (its own glyph boxes, not its element's) under the chat opener, the opener and the box excluded.
async function textUnderOpener(page: Page, within?: string): Promise<string[]> {
  return page.evaluate((root) => {
    const opener = document.querySelector('[data-chat-open]')
    if (opener === null) {
      return ['(no chat opener)']
    }
    const box = opener.getBoundingClientRect()
    const scope = root === undefined ? document.body : document.querySelector(root)
    if (scope === null) {
      return [`(no ${root})`]
    }
    const hits: string[] = []
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      const parent = node.parentElement
      if ((node.textContent ?? '').trim() === '' || parent === null) {
        continue
      }
      if (parent.closest('[data-chat-open], [data-chat-panel], script, style, noscript, template') !== null) {
        continue
      }
      if (getComputedStyle(parent).visibility === 'hidden') {
        continue
      }
      const range = document.createRange()
      range.selectNodeContents(node)
      // Screen-reader-only text is clipped to a 1px box.
      const under = [...range.getClientRects()].some((rect) => rect.width > 2 && rect.height > 2
        && rect.left < box.right && rect.right > box.left && rect.top < box.bottom && rect.bottom > box.top)
      if (under) {
        hits.push((node.textContent ?? '').trim().slice(0, 80))
      }
    }
    return hits
  }, within)
}

async function scrollToEnd(page: Page): Promise<void> {
  // The landing sets scroll-behavior: smooth, so a default scroll is still on its way when the page is read.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  await page.waitForTimeout(300)
}

// WCAG relative luminance and contrast of two computed rgb() colours.
function luminance(colour: string): number {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(colour)
  if (match === null) {
    throw new Error(`not an rgb() colour: ${colour}`)
  }
  const [r, g, b] = [match[1], match[2], match[3]].map((value) => {
    const c = Number(value) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light + 0.05) / (dark + 0.05)
}

// Source: titan-ops features/public-site/design.md#landing-spec · OpenViCloud/titan-landing:site/src/components/Landing.astro
// (the #cli section, `showInstallCommand`: the install line names the page's own origin, the copy button) ·
// OpenViCloud/titan-landing:site/src/i18n/landing.js (`cli`, `subnav.cli`).
test('SITE-07 the CLI block of the landing: heading, link, install line, copy, caption, no overflow at 375px', async ({ browser }) => {
  const words = {
    en: { heading: 'Manage VMs from your terminal', subnav: 'Command line', copied: 'Copied', caption: 'Illustration' },
    vi: { heading: 'Quản lý VM từ terminal', subnav: 'Dòng lệnh', copied: 'Đã chép', caption: 'Minh hoạ' },
  }
  const command = `curl -fsSL ${SITE}/install.sh | sh`
  const { context, page } = await newSiteContext(browser, 375, 812)
  try {
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      for (const { lang, prefix } of LANGS) {
        await openAs(page, `${prefix}/#cli`, lang)
        await expect(page.locator('h2#cli')).toHaveText(words[lang].heading)
        await expect(page.locator('nav.subnav a[href="#cli"]')).toHaveText(words[lang].subnav)
        await expect(page.locator('[data-install-command]')).toHaveText(command)
        await expect(page.locator('section[aria-labelledby="cli"] figcaption')).toHaveText(words[lang].caption)
        if (width === 375) {
          expect(await scrollWidth(page), `${prefix}/ at 375px`).toBe(375)
        }
        await page.locator('[data-copy]').click()
        // A headless browser may refuse the clipboard; the page then selects the line instead (Landing.astro).
        await expect.poll(async () => {
          const label = normalized(await page.locator('[data-copy]').textContent())
          const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
          return label === words[lang].copied || selected.trim() === command
        }, { timeout: 10_000 }).toBe(true)
        await page.screenshot({ path: `${RESULTS}/SITE-07-${lang}-${width}.png` })
      }
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/design.md#landing-spec · public-site US-SITE-13 (titan-ops
// features/public-site/user-stories.md#us-site-13) · OpenViCloud/titan-landing:site/src/components/Landing.astro
// (`brand-beta`; `.brand-name` turns to a column at a narrow width).
test('SITE-10 the Beta label in the landing logo link, beside the name on desktop, under it at 375px; none on the docs', async ({ browser }) => {
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      for (const { lang, prefix } of LANGS) {
        await openAs(page, `${prefix}/`, lang)
        const boxes = await brandBoxes(page)
        log(`SITE-10 ${prefix}/ ${width}px name=${JSON.stringify(boxes.name)} beta=${JSON.stringify(boxes.beta)}`)
        expect(boxes.betaText).toBe('Beta')
        expect(boxes.inLogoLink, 'the label sits in the logo link').toBe(true)
        expect(boxes.name).not.toBeNull()
        expect(boxes.beta).not.toBeNull()
        const name = boxes.name as DOMRect
        const beta = boxes.beta as DOMRect
        if (width === 1440) {
          expect(beta.left, 'beside the name').toBeGreaterThanOrEqual(name.right - 1)
          expect(beta.top < name.bottom && beta.bottom > name.top, 'on the name\'s line').toBe(true)
        } else {
          expect(beta.top, 'under the name').toBeGreaterThanOrEqual(name.bottom - 1)
          expect(await scrollWidth(page), `${prefix}/ at 375px`).toBe(375)
        }
        await page.screenshot({ path: `${RESULTS}/SITE-10-${lang}-${width}.png` })
      }
      await openAs(page, '/docs/', 'en')
      await expect(page.locator('header').first()).toBeVisible()
      expect(await page.locator('header .brand-beta').count(), '/docs/ has no Beta label').toBe(0)
      expect(await page.locator('header').first().innerText()).not.toMatch(/\bBeta\b/)
      if (width === 375) {
        expect(await scrollWidth(page), '/docs/ at 375px').toBe(375)
      }
      await page.screenshot({ path: `${RESULTS}/SITE-10-docs-${width}.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-03 · titan-ops features/public-site/user-stories.md#us-site-07
// · titan-ops features/public-site/design.md#live-pricing · OpenViCloud/titan-landing:site/src/scripts/pricing.js (`vmRows`,
// `monthlyEstimate`, `volumeRows`, `startingPrice`) · OpenViCloud/titan-landing:site/src/components/Landing.astro
// (`planCard`, `pointSignupAt`). The expected text is built by site-prices.ts, not by the landing's own code.
test('SITE-13 the landing prices are the API offerings, in order, in the page language', async ({ browser }) => {
  const vms = await apiJson<VmOffering[]>('/v1/vm-offerings')
  const volumes = await apiJson<VolumeOffering[]>('/v1/volume-offerings')
  const portalUrl = await portalUrlOfConfig()
  log(`SITE-13 vm-offerings ${JSON.stringify(vms)} volume-offerings ${JSON.stringify(volumes)} portalUrl ${portalUrl}`)
  const words = {
    en: { badge: 'A good place to start', from: 'From', anHour: 'an hour.' },
    vi: { badge: 'Gợi ý để bắt đầu', from: 'Từ', anHour: 'mỗi giờ.' },
  }

  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    const pages: { lang: Lang, prefix: string, width: number }[] = [
      { lang: 'en', prefix: '', width: 1440 }, { lang: 'vi', prefix: '/vi', width: 1440 }, { lang: 'en', prefix: '', width: 375 }]
    for (const { lang, prefix, width } of pages) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      await openAs(page, `${prefix}/`, lang)
      await expect(page.locator('article.plan').first()).toBeVisible({ timeout: 15_000 })
      const unit = UNIT[lang]

      const cards = await page.locator('article.plan').evaluateAll((articles) => articles.map((card) => ({
        featured: card.classList.contains('plan-featured'),
        name: card.querySelector('h3')?.textContent ?? null,
        tier: card.querySelector('.tier')?.textContent ?? null,
        hour: card.querySelector('.price-hour')?.textContent ?? null,
        month: card.querySelector('.price-month')?.textContent ?? null,
        specs: [...card.querySelectorAll('.specs li')].map((li) => (li.textContent ?? '').replace(/^\s*✓/, '').trim()),
        text: card.textContent ?? '',
      })))
      expect(cards.map((card) => card.name), `${prefix}/ one card per offering, in API order`).toEqual(vms.map((vm) => vm.name))
      vms.forEach((vm, index) => {
        const card = cards[index]
        const m = monthlyAmount(vm.pricePerHour)
        expect(card.tier).toBe(`tier ${vm.id}`)
        expect(card.hour).toBe(`${decimalText(vm.pricePerHour, lang)} ₫/${unit.hour}`)
        expect(card.month).toBe(m === 0 ? null : `≈ ${wholeText(m, lang)} ₫/${unit.month}`)
        expect(card.specs).toContain(`${vm.vcpu} vCPU`)
        expect(card.specs).toContain(`${decimalText(vm.memoryMb / 1024, lang)} GB RAM`)
        expect(card.featured, `${vm.id} featured`).toBe(vm.id === 'm')
        expect(card.text.includes(words[lang].badge), `${vm.id} badge`).toBe(vm.id === 'm')
      })

      const volumeLine = await page.locator('.volume-line span').allTextContents()
      const expectedVolumes = volumes.flatMap((volume) => [
        `Volume ${volume.name}: ${decimalText(volume.pricePerGbPerHour, lang)} ₫/GB/${unit.hour}`,
        `≈ ${wholeText(monthlyAmount(volume.pricePerGbPerHour), lang)} ₫/GB/${unit.month}`,
      ])
      expect(volumeLine).toEqual(expectedVolumes)

      const cheapest = Math.min(...vms.map((vm) => vm.pricePerHour))
      await expect(page.locator('[data-starting]')).toBeVisible()
      expect(normalized(await page.locator('[data-starting]').textContent()))
        .toBe(`${words[lang].from} ${decimalText(cheapest, lang)} ₫ ${words[lang].anHour}`)

      await expect.poll(async () => (await signupHrefs(page)).every((href) => href === portalUrl)).toBe(true)
      expect((await signupHrefs(page)).length).toBeGreaterThan(0)

      if (width === 375) {
        expect(await scrollWidth(page), `${prefix}/ at 375px`).toBe(375)
        const box = await page.locator('header [data-signup]').boundingBox()
        expect(box, 'the header Sign up button').not.toBeNull()
        const b = box as { x: number, y: number, width: number, height: number }
        expect(b.x >= 0 && b.y >= 0 && b.x + b.width <= 375 && b.y + b.height <= 812, `Sign up in the viewport: ${JSON.stringify(b)}`).toBe(true)
      }
      await page.locator('#pricing').scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${RESULTS}/SITE-13-${lang}-${width}.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-03 · titan-ops features/public-site/design.md#live-pricing
// · OpenViCloud/titan-landing:site/src/components/Landing.astro (`getJson`, `renderFallback`).
test('SITE-14 with the API blocked the landing shows the fallback sentence and no price', async ({ browser }) => {
  const portalUrl = await portalUrlOfConfig()
  const fallback = {
    en: 'Could not load the prices. You can see them in the portal after you sign in.',
    vi: 'Không tải được bảng giá. Bạn xem giá trong portal sau khi đăng nhập.',
  }
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    await context.route(`${new URL(API).origin}/**`, (route) => route.abort())
    for (const { lang, prefix } of LANGS) {
      await openAs(page, `${prefix}/`, lang)
      await expect(page.locator('[data-pricing]')).toHaveText(fallback[lang], { timeout: 10_000 })
      expect(await page.locator('article.plan').count()).toBe(0)
      expect(await page.locator('.volume-line').count()).toBe(0)
      const block = await page.locator('[data-pricing]').innerText()
      expect(block).not.toContain('₫')
      expect(block).not.toContain('NaN')
      expect(block).not.toContain('0 ₫')
      await expect(page.locator('[data-starting]')).toBeHidden()
      expect(await page.locator('[data-starting]').getAttribute('hidden')).not.toBeNull()
      await expect.poll(async () => (await signupHrefs(page)).every((href) => href === portalUrl)).toBe(true)
      await page.locator('#pricing').scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${RESULTS}/SITE-14-${lang}.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/design.md#landing-spec · public-site US-SITE-15 (titan-ops
// features/public-site/user-stories.md#us-site-15) · OpenViCloud/titan-landing:site/src/i18n/landing.js (`cli.session`) ·
// OpenViCloud/titan-landing:site/src/components/Landing.astro (`term-out`, `line cont`) ·
// OpenViCloud/titan-cli:command/vm/lifecycle.go (`printVm`) · OpenViCloud/titan-cli:command/auth/auth.go (`newLogin`).
test('SITE-18 the hero CLI tab and the #cli panel show the same three commands and their output', async ({ browser }) => {
  const panels = { hero: '.tab-panel[data-tab="cli"] pre', cli: 'section[aria-labelledby="cli"] figure pre' }
  const labels = ['ID:', 'Name:', 'Cluster:', 'Status:', 'IPv4:', 'Public IPv6:']
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const width of [1440, 375]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 })
      for (const { lang, prefix } of LANGS) {
        await openAs(page, `${prefix}/`, lang)
        await page.locator('label[for="tab-cli"]').click()
        await expect(page.locator(panels.hero)).toBeVisible()
        await page.screenshot({ path: `${RESULTS}/SITE-18-${lang}-${width}-hero.png` })
        await page.locator('h2#cli').scrollIntoViewIfNeeded()
        for (const [panel, selector] of Object.entries(panels)) {
          const where = `${prefix}/ ${panel} ${width}px`
          const shown = await terminal(page, selector)
          expect(shown.steps, `${where}: three commands`).toHaveLength(3)
          const [login, create, ssh] = shown.steps
          expect(login.lines.map((line) => line.text)).toEqual(['openvicloud auth login'])
          expect(create.lines[0].text.startsWith('openvicloud vm create web-1 '), `${where}: ${create.lines[0].text}`).toBe(true)
          expect(create.lines.length, `${where}: vm create runs over lines`).toBeGreaterThan(1)
          create.lines.forEach((line, index) => {
            expect(line.cont, `${where}: line ${index} is a continuation`).toBe(index > 0)
            if (index < create.lines.length - 1) {
              expect(line.text.trimEnd().endsWith('\\'), `${where}: line ${index} ends with \\`).toBe(true)
            }
            if (line.cont) {
              expect(line.before, `${where}: no $ prompt on a continuation line`).not.toContain('$')
            }
          })
          expect(ssh.lines.map((line) => line.text)).toEqual(['openvicloud vm ssh web-1 -- uptime'])
          for (const step of shown.steps) {
            const firstOut = step.order.indexOf('out')
            expect(firstOut, `${where}: output right after the command`).toBe(step.lines.length)
            expect(step.order.slice(firstOut).every((kind) => kind === 'out')).toBe(true)
            for (const out of step.outs) {
              expect(out.color, `${where}: output colour differs from the command's`).not.toBe(step.lines[0].color)
            }
          }
          expect(login.outs[login.outs.length - 1].text).toMatch(/^Logged in to https:\/\/api\.openvicloud\.com as \S+$/)
          const createOuts = create.outs.map((out) => out.text)
          expect(createOuts[0]).toBe('Creating VM web-1, waiting until it is Running or Ready...')
          expect(createOuts.slice(1, 7).map((text) => labels.find((label) => text.startsWith(label)) ?? text)).toEqual(labels)
          expect(createOuts.slice(7)).toEqual(['…'])
          if (width === 1440) {
            expect(shown.scrollWidth - shown.clientWidth, `${where}: no horizontal scroll`).toBe(0)
            const columns = await valueColumns(page, selector)
            expect(Math.max(...columns) - Math.min(...columns), `${where}: values start in one column ${columns.join(',')}`).toBeLessThanOrEqual(0.5)
          } else if (shown.scrollWidth > shown.clientWidth) {
            expect(['auto', 'scroll'], `${where}: a long command scrolls in its own frame`).toContain(shown.overflowX)
          }
        }
        if (width === 375) {
          expect(await scrollWidth(page), `${prefix}/ at 375px`).toBe(375)
        }
        await page.screenshot({ path: `${RESULTS}/SITE-18-${lang}-${width}-cli.png` })
      }
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-16 · OpenViCloud/titan-landing:site/src/i18n/landing.js
// (`eyebrow`, `description`, `faq`) · OpenViCloud/titan-landing:site/src/content/docs/docs/index.md ·
// OpenViCloud/titan-landing:site/src/content/docs/vi/docs/index.md.
test('SITE-19 billed by the hour, never "in VND", on the landing and the docs home', async ({ browser }) => {
  const words = {
    en: { eyebrow: 'Infrastructure as code · Billed by the hour', end: 'billed by the hour.', question: 'How does OpenViCloud bill?', answer: 'By the hour.' },
    vi: { eyebrow: 'Hạ tầng dưới dạng code · Tính theo giờ', end: 'tính tiền theo giờ.', question: 'OpenViCloud tính tiền thế nào?', answer: 'Theo giờ.' },
  }
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const { lang, prefix } of LANGS) {
      const w = words[lang]
      await openAs(page, `${prefix}/`, lang)
      const eyebrow = normalized(await page.locator('.hero .eyebrow').textContent())
      const description = (await page.locator('meta[name="description"]').getAttribute('content')) ?? ''
      const faq = page.locator('.faq details').filter({ has: page.locator('summary', { hasText: w.question }) })
      await expect(faq).toHaveCount(1)
      const answer = normalized(await faq.locator('p').textContent())
      log(`SITE-19 ${prefix}/ eyebrow="${eyebrow}" description="${description}" answer="${answer}"`)
      expect(eyebrow).toBe(w.eyebrow)
      expect(description.endsWith(w.end), 'meta description').toBe(true)
      expect(answer.startsWith(w.answer), 'FAQ answer').toBe(true)
      await page.screenshot({ path: `${RESULTS}/SITE-19-${lang}-landing.png` })

      await openAs(page, `${prefix}/docs/`, lang)
      const first = normalized(await page.locator('.sl-markdown-content p').first().textContent())
      const sentence = first.split(/(?<=\.)\s+/)[0]
      log(`SITE-19 ${prefix}/docs/ first sentence="${sentence}"`)
      expect(sentence.endsWith(w.end), 'first sentence of the docs').toBe(true)
      for (const text of [eyebrow, description, answer, sentence]) {
        expect(text).not.toContain('in VND')
        expect(text).not.toContain('bằng VND')
      }
      await page.screenshot({ path: `${RESULTS}/SITE-19-${lang}-docs.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/design.md#docs-scope · titan-ops features/network/design.md#firewall-default-policy
// · titan-ops features/support/design.md#two-channels · OpenViCloud/titan-landing:site/src/i18n/landing.js (`limitsHeading`,
// `limitsLink`, `limits`) · OpenViCloud/titan-landing:site/src/components/Landing.astro (`limitations`).
test('SITE-20 the limitations block of the landing: two items, the credit item points at GitHub', async ({ browser }) => {
  const words = {
    en: {
      heading: 'What we cannot do yet', link: 'Read the current limitations', page: '/docs/known-limitations/',
      items: ['VMs cannot use the Internet over IPv4', 'You cannot buy credit in the portal yet'],
      contact: 'Contact OpenViCloud', tenant: 'Tenant ID', profile: 'Profile', issue: 'Open an issue on GitHub',
    },
    vi: {
      heading: 'Điều chúng tôi chưa làm được', link: 'Đọc trang giới hạn hiện tại', page: '/vi/docs/known-limitations/',
      items: ['VM chưa dùng được Internet qua IPv4', 'Chưa nạp tiền được trên portal'],
      contact: 'Liên hệ OpenViCloud', tenant: 'Mã tenant', profile: 'Hồ sơ', issue: 'Mở issue trên GitHub',
    },
  }
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const { lang, prefix } of LANGS) {
      const w = words[lang]
      await openAs(page, `${prefix}/#limitations`, lang)
      const block = page.locator('.limits')
      await expect(block.locator('h2#limitations')).toHaveText(w.heading)
      const pageLink = block.getByRole('link', { name: w.link, exact: true })
      await expect(pageLink).toHaveAttribute('href', w.page)
      const items = await block.locator('ul > li').evaluateAll((lis) => lis.map((li) => ({
        title: (li.querySelector('b')?.textContent ?? '').trim(),
        body: (li.querySelector('span')?.textContent ?? '').replace(/\s+/g, ' ').trim(),
        links: [...li.querySelectorAll('a')].map((a) => ({ text: (a.textContent ?? '').trim(), href: a.getAttribute('href') })),
      })))
      log(`SITE-20 ${prefix}/ items ${JSON.stringify(items)}`)
      expect(items.map((item) => item.title)).toEqual(w.items)
      for (const item of items) {
        const text = `${item.title} ${item.body}`
        expect(text, 'no item about firewall').not.toMatch(/firewall/i)
        expect(text, 'no item about SSH, cloud-init or keys').not.toMatch(/\bSSH\b|cloud-init|\bkeys?\b/i)
      }
      expect(await block.locator('a[href*="/docs/guides/cli/"]').count(), 'no link to the CLI guide in the block').toBe(0)
      const credit = items[1]
      expect(credit.body).not.toContain(w.contact)
      expect(credit.body).toContain(w.tenant)
      expect(credit.body).toContain(w.profile)
      expect(credit.links).toContainEqual({ text: w.issue, href: 'https://github.com/OpenViCloud/titan-support/issues/new/choose' })
      await block.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${RESULTS}/SITE-20-${lang}.png` })
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/design.md#brand-icon · titan-ops features/public-site/user-stories.md#us-site-17 ·
// titan-ops features/public-site/design.md#landing-spec (contrast in every mode) ·
// OpenViCloud/titan-landing:site/src/components/Landing.astro (`.brand-mark`) · OpenViCloud/titan-landing:site/astro.config.mjs
// (`logo`) · OpenViCloud/titan-landing:site/src/styles/starlight.css (`:root:not([data-theme='light'])`).
test('SITE-25 one icon before the name in every header; the docs readable in light and dark', async ({ browser }) => {
  const pages = [{ path: '/', lang: 'en', landing: true }, { path: '/vi/', lang: 'vi', landing: true },
    { path: '/docs/', lang: 'en', landing: false }, { path: '/vi/docs/', lang: 'vi', landing: false }] as const
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const [width, height] of [[1440, 900], [375, 812]]) {
      await page.setViewportSize({ width, height })
      for (const target of pages) {
        await openAs(page, target.path, target.lang)
        const icon = page.locator('header a img').first()
        await expect.poll(() => icon.evaluate((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth), { timeout: 15_000 }).toBe(56)
        const facts = await icon.evaluate((img) => {
          const link = img.closest('a') as HTMLAnchorElement
          const walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT)
          let nameLeft = Number.NaN
          while (walker.nextNode()) {
            if ((walker.currentNode.textContent ?? '').includes('OpenViCloud')) {
              const range = document.createRange()
              range.selectNodeContents(walker.currentNode)
              const rects = [...range.getClientRects()].filter((rect) => rect.width > 0)
              nameLeft = rects.length > 0 ? rects[0].left : Number.NaN
              break
            }
          }
          const box = img.getBoundingClientRect()
          return {
            width: box.width, height: box.height, right: box.right, nameLeft,
            svgInLink: link.querySelectorAll('svg').length, oldMark: document.querySelectorAll('header span.brand-mark').length,
          }
        })
        log(`SITE-25 ${target.path} ${width}px ${JSON.stringify(facts)}`)
        expect(facts.width, `${target.path} icon width`).toBeCloseTo(28, 0)
        expect(facts.height, `${target.path} icon height`).toBeCloseTo(28, 0)
        expect(facts.right, `${target.path} icon before the name`).toBeLessThanOrEqual(facts.nameLeft)
        if (target.landing) {
          expect(facts.svgInLink + facts.oldMark, `${target.path}: no server box of the old icon`).toBe(0)
        }
        if (width === 375) {
          expect(await scrollWidth(page), `${target.path} at 375px`).toBe(375)
        }
        if (width === 375 && target.path === '/') {
          await page.screenshot({ path: `${RESULTS}/SITE-25-landing-375.png` })
        }
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await openAs(page, '/docs/', 'en')
    const select = page.locator('starlight-theme-select select').first()
    for (const theme of ['light', 'dark'] as const) {
      await select.selectOption(theme)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const colours = await page.evaluate(() => ({
        background: getComputedStyle(document.body).backgroundColor,
        text: getComputedStyle(document.querySelector('.sl-markdown-content p') as Element).color,
      }))
      const ratio = contrast(colours.text, colours.background)
      log(`SITE-25 /docs/ ${theme} background=${colours.background} text=${colours.text} contrast=${ratio.toFixed(2)}`)
      expect(ratio, `${theme}: contrast of paragraph text`).toBeGreaterThanOrEqual(4.5)
      if (theme === 'light') {
        expect(colours.background).toBe('rgb(255, 255, 255)')
        await page.screenshot({ path: `${RESULTS}/SITE-25-docs-light.png` })
      } else {
        expect(luminance(colours.background), 'dark: the background is darker than the text').toBeLessThan(luminance(colours.text))
        await page.screenshot({ path: `${RESULTS}/SITE-25-docs-dark.png` })
      }
    }
  } finally {
    await context.close()
  }
})

// Source: titan-ops features/public-site/user-stories.md#us-site-14 · titan-ops features/public-site/design.md#chat-assistant
// · OpenViCloud/titan-landing:site/src/components/Landing.astro (`.site-footer`, `.panel figcaption`) ·
// OpenViCloud/titan-landing:site/src/components/PageFrame.astro (`.main-frame`) ·
// OpenViCloud/titan-landing:site/src/components/Chat.astro (`.chat-open`) ·
// OpenViCloud/titan-landing:site/src/components/ApiReference.astro (`padding-bottom`) ·
// OpenViCloud/titan-landing:site/src/i18n/landing.js (`footer`, `panel.caption`).
test('SITE-26 no text under the chat opener at the end of any page, nor the hero caption at the top', async ({ browser }) => {
  const pages = [
    { path: '/', lang: 'en' }, { path: '/vi/', lang: 'vi' }, { path: '/docs/guides/vm/', lang: 'en' },
    { path: '/vi/docs/guides/vm/', lang: 'vi' }, { path: '/api-reference/', lang: 'en' }, { path: '/vi/api-reference/', lang: 'vi' },
    { path: '/docs/khong-co/', lang: 'en' },
  ] as const
  const { context, page } = await newSiteContext(browser, 1440, 900)
  try {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height })
      for (const target of pages) {
        await openAs(page, target.path, target.lang)
        await expect(page.locator('[data-chat-open]')).toBeVisible()
        if (width === 1440 && (target.path === '/' || target.path === '/vi/')) {
          await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
          await page.waitForTimeout(300)
          const caption = await textUnderOpener(page, 'figure.hero-code > figcaption')
          log(`SITE-26 ${target.path} ${width}px top: caption under the opener ${JSON.stringify(caption)}`)
          expect(caption, `${target.path} ${width}px top`).toEqual([])
          if (target.path === '/') {
            await page.screenshot({ path: `${RESULTS}/SITE-26-en-1440-top.png` })
          }
        }
        await scrollToEnd(page)
        const hits = await textUnderOpener(page)
        log(`SITE-26 ${target.path} ${width}px end: ${JSON.stringify(hits)}`)
        expect(hits, `${target.path} ${width}px end`).toEqual([])
        if (width === 390 && target.path === '/') {
          await page.screenshot({ path: `${RESULTS}/SITE-26-en-390-end.png` })
        }
      }
    }
  } finally {
    await context.close()
  }
})
