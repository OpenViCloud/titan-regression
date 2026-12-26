import { test, expect } from '@playwright/test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as path from 'node:path'
import { dataCodes, decodeEntities, htmlTableRows, sidebarEntries, textOf } from './site-codes'
import {
  API, AUTH, CLI_RELEASE, PORTAL, SITE, curl, curlCode, curlInto, log, parseHeaders, removeDir, run, runOk, sha256,
  tempDir, type Fetched,
} from './site-env'

// Cases SITE-03, SITE-05, SITE-09, SITE-11, SITE-23, SITE-28 and SITE-30 of plan.md: what the site, the portal and
// Keycloak serve, read with curl (and one POST to the chat service) from the agent's machine, no browser.
// SITE-17 is NOT COVERED (plan.md: only dev can measure it, and the release's dev run does not run `site`).

const LANGS = [{ lang: 'en', prefix: '' }, { lang: 'vi', prefix: '/vi' }] as const

function landingSha(): string {
  const sha = (process.env.SITE_LANDING_SHA ?? '').trim()
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new Error('SITE_LANDING_SHA is not set to a commit of OpenViCloud/titan-landing: give the commit of the site image the environment runs (full or short sha)')
  }
  return sha
}

function htmlLang(html: string): string | undefined {
  return /<html\b[^>]*\slang="([^"]+)"/.exec(html)?.[1]
}

function hasRobotsMeta(html: string): boolean {
  return /<meta\b[^>]*\bname=["']?robots\b/i.test(html)
}

// Every attribute of each `<link …>` of a page.
function links(html: string): Record<string, string>[] {
  return [...html.matchAll(/<link\b([^>]*)>/gi)].map((tag) => {
    const attributes: Record<string, string> = {}
    for (const attribute of tag[1].matchAll(/([a-z-]+)\s*=\s*"([^"]*)"/gi)) {
      attributes[attribute[1].toLowerCase()] = decodeEntities(attribute[2])
    }
    return attributes
  })
}

function linkHref(html: string, rel: string): string | undefined {
  return links(html).find((link) => (link.rel ?? '').split(/\s+/).includes(rel))?.href
}

function cacheFacts(name: string, fetched: Fetched): string {
  return `${name} status=${fetched.status} cf-cache-status=${fetched.headers['cf-cache-status'] ?? '-'} age=${fetched.headers.age ?? '-'} last-modified=${fetched.headers['last-modified'] ?? '-'}`
}

// Source: public-site US-SITE-13 (titan-ops features/public-site/user-stories.md#us-site-13) AC-1 · titan-ops
// features/cli/design.md#cli-download · titan-ops features/public-site/user-stories.md#us-site-02 AC-6 ·
// OpenViCloud/titan-landing:site/nginx.conf (`location = /404.html`) · titan-ops features/public-site/design.md#site-deploy
// · titan-ops architecture/platform-infra.md#edge-cache · titan-ops features/public-site/user-stories.md#us-site-14 ·
// titan-ops features/public-site/design.md#chat-assistant · titan-ops features/public-site/design.md#brand-icon ·
// OpenViCloud/titan-landing:site/scripts/probe.py (at SITE_LANDING_SHA, the check names).
test('SITE-03 probe.py of the site image passes, and the edge keeps no-cache on the script, the icon and a 404', async () => {
  test.setTimeout(300_000)
  const sha = landingSha()
  const dir = tempDir('site-03')
  try {
    // The probe comes from the commit the environment's site image was built from, as a checkout at that commit would hold it.
    await runOk('curl', ['-fsSL', '-o', path.join(dir, 'probe.py'),
      `https://raw.githubusercontent.com/OpenViCloud/titan-landing/${sha}/site/scripts/probe.py`])
    const probe = await run('python3', ['-I', path.join(dir, 'probe.py'), SITE], { cwd: dir, timeoutMs: 240_000 })
    log(`SITE-03 probe.py @${sha} ${SITE} exit=${probe.code}\n${probe.stdout.trim()}`)
    const lines = probe.stdout.split('\n')
    expect(lines.some((line) => /^PROBE_RESULT=PASS\b/.test(line)), 'PROBE_RESULT=PASS').toBe(true)
    for (const name of ['install.sh 200', 'install.sh downloads from the CLI release', 'install.sh not cached',
      'site serves no CLI download', '404 not cached', '/ brand carries the Beta label', '/vi/ brand carries the Beta label',
      '/favicon.png is a PNG', '/apple-touch-icon.png is a PNG']) {
      expect(lines.some((line) => line.startsWith(`PASS  ${name}  (`)), `PASS  ${name}`).toBe(true)
    }
    const chat = lines.filter((line) => line.includes('has the chat box, notice before the input'))
    expect(chat.filter((line) => line.startsWith('PASS ')), 'nine chat box lines, all PASS').toHaveLength(9)
    expect(chat).toHaveLength(9)
    const icons = lines.filter((line) => line.includes(' links both icons '))
    expect(icons.filter((line) => line.startsWith('PASS ')), 'seven icon lines, all PASS').toHaveLength(7)
    expect(icons).toHaveLength(7)

    const missing = `/site-03-missing-${randomBytes(4).toString('hex')}`
    for (const pathname of ['/install.sh', '/favicon.png', missing]) {
      for (const round of [1, 2]) {
        const head = await run('curl', ['-s', '-D', '-', '-o', '/dev/null', SITE + pathname])
        const { status, headers } = parseHeaders(head.stdout)
        log(`SITE-03 ${pathname} #${round} status=${status} cache-control=${headers['cache-control']} cf-cache-status=${headers['cf-cache-status'] ?? '-'}`)
        expect(headers['cache-control'], `${pathname} #${round}`).toBe('no-cache')
        if (pathname === missing) {
          expect(status, `${pathname} #${round}`).toBe(404)
        }
      }
    }
  } finally {
    removeDir(dir)
  }
})

// Source: OpenViCloud/titan-landing:site/astro.config.mjs (sidebar) · titan-ops features/public-site/design.md#site-language.
test('SITE-05 the guides answer 200 in English and in Vietnamese', async () => {
  for (const guide of ['ssh-keys', 'public-ipv6', 'load-balancer', 'firewall', 'account', 'cli']) {
    for (const { lang, prefix } of LANGS) {
      const page = await curl(`${SITE}${prefix}/docs/guides/${guide}/`)
      log(`SITE-05 ${prefix}/docs/guides/${guide}/ status=${page.status} lang=${htmlLang(page.text)}`)
      expect(page.status, `${prefix}/docs/guides/${guide}/`).toBe(200)
      expect(htmlLang(page.text), `${prefix}/docs/guides/${guide}/`).toBe(lang)
    }
  }
})

// Source: titan-ops features/cli/design.md#cli-download · OpenViCloud/titan-landing:site/src/content/docs/docs/guides/cli.md
// (+ the vi/ copy).
test('SITE-09 every CLI download URL of the CLI guide resolves, an unknown file does not', async () => {
  test.setTimeout(300_000)
  const urlPattern = /https:\/\/github\.com\/OpenViCloud\/titan-cli\/releases\/latest\/download\/[A-Za-z0-9._-]+/g
  for (const { prefix } of LANGS) {
    const page = await curl(`${SITE}${prefix}/docs/guides/cli/`)
    expect(page.status).toBe(200)
    const hrefs = new Set([...page.text.matchAll(/\bhref="([^"]+)"/g)].map((match) => decodeEntities(match[1]))
      .filter((href) => href.startsWith(`${CLI_RELEASE}/`)))
    const inBlocks = new Set(dataCodes(page.text).flatMap((block) => block.match(urlPattern) ?? []))
    const all = new Set([...hrefs, ...inBlocks])
    log(`SITE-09 ${prefix}/docs/guides/cli/ ${all.size} URL(s), ${hrefs.size} href(s): ${[...all].join(' ')}`)
    const names = [...all].map((url) => url.slice(CLI_RELEASE.length + 1))
    expect(names.filter((name) => name.startsWith('openvicloud-')), 'six binaries').toHaveLength(6)
    expect(names).toContain('SHA256SUMS')
    expect(names).toContain('SHA256SUMS.sig')
    expect(all.size).toBe(8)
    expect(hrefs.size).toBe(7)
    expect(hrefs.has(`${CLI_RELEASE}/SHA256SUMS.sig`), '.sig only in a command block').toBe(false)
    expect(inBlocks.has(`${CLI_RELEASE}/SHA256SUMS.sig`)).toBe(true)
    for (const url of all) {
      const code = await curlCode(url, ['-IL'])
      log(`SITE-09 ${url} ${code}`)
      expect(code, url).toBe(200)
    }
  }
  const control = `${CLI_RELEASE}/openvicloud-linux-arm7`
  const code = await curlCode(control, ['-IL'])
  log(`SITE-09 control ${control} ${code}`)
  expect(code).toBe(404)
})

// Source: titan-ops features/public-site/design.md#site-deploy · OpenViCloud/titan-landing:site/scripts/probe.py
// (`home indexable`, `robots allows all`).
test('SITE-11 the site can be indexed: no X-Robots-Tag, robots.txt allows all, no robots meta', async () => {
  for (const pathname of ['/', '/docs/', '/install.sh']) {
    const head = await run('curl', ['-sI', SITE + pathname])
    const { status, headers } = parseHeaders(head.stdout)
    log(`SITE-11 HEAD ${pathname} status=${status} x-robots-tag=${headers['x-robots-tag'] ?? '-'}`)
    expect(headers['x-robots-tag'], pathname).toBeUndefined()
  }
  const robots = await curl(`${SITE}/robots.txt`)
  log(`SITE-11 robots.txt status=${robots.status}:\n${robots.text.trim()}`)
  expect(robots.text).toMatch(/^Allow:\s*\/\s*$/m)
  expect(robots.text).not.toMatch(/^Disallow:\s*\/\s*$/m)
  for (const pathname of ['/', '/docs/']) {
    const page = await curl(SITE + pathname)
    expect(hasRobotsMeta(page.text), `${pathname} has <meta name="robots">`).toBe(false)
  }
})

// Source: titan-ops features/public-site/design.md#chat-assistant · OpenViCloud/titan-landing:chat/src/prompt.js (`RULES`).
// One question: it uses one of the 10 a day of this machine's address and one call to the real :free model.
test('SITE-23 the assistant sends a trial credit question to titan-support with the Tenant ID', async () => {
  test.setTimeout(180_000)
  const res = await fetch(`${SITE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ conversationId: randomUUID(), lang: 'en', message: 'How do I get trial credit?', history: [] }),
    signal: AbortSignal.timeout(150_000),
  })
  const body = await res.json() as { kind?: string, answer?: string }
  log(`SITE-23 POST /api/chat status=${res.status} kind=${body.kind}\n${body.answer}`)
  expect(res.status).toBe(200)
  test.skip(body.kind !== 'answer', `INCONCLUSIVE — kind=${body.kind} (limit reached or model busy), not a FAIL`)
  expect(body.answer).toContain('titan-support')
  expect(body.answer).toContain('Tenant ID')
  expect(body.answer).not.toMatch(/https?:\/\//)
})

// Source: titan-ops features/public-api/user-stories.md#us-pa11 · titan-ops features/public-api/design.md#openapi-generation
// · titan-ops features/public-api/design.md#creates · titan-ops architecture/http-contract.md#idempotency-key · titan-ops
// architecture/http-contract.md#tenant-scoping · titan-ops features/public-site/design.md#site-language ·
// OpenViCloud/titan-landing:site/astro.config.mjs (sidebar, `docs/guides/api`) ·
// OpenViCloud/titan-landing:site/src/content/docs/docs/guides/api.md (+ the vi/ copy).
test('SITE-28 the Use the API guide: sidebar, links, the create blocks, the error table, live answers', async () => {
  test.setTimeout(180_000)
  const spec = `${API}/swagger/v1/swagger.json`
  const live: Record<string, string> = {}
  for (const route of ['/v1/clusters', '/v1/vm-offerings']) {
    const answer = await curl(API + route)
    expect(answer.status, route).toBe(200)
    live[route] = answer.text
    log(`SITE-28 GET ${route} ${answer.text}`)
  }
  const specCode = await curlCode(spec)
  log(`SITE-28 ${spec} ${specCode}`)
  expect(specCode).toBe(200)

  for (const { lang, prefix } of LANGS) {
    const page = await curl(`${SITE}${prefix}/docs/guides/api/`)
    const where = `${prefix}/docs/guides/api/`
    expect(page.status, where).toBe(200)
    expect(htmlLang(page.text), where).toBe(lang)
    const html = page.text

    const labels = sidebarEntries(html).map((entry) => entry.label)
    const [tokens, useApi] = lang === 'en' ? ['API tokens', 'Use the API'] : ['Token API', 'Dùng API']
    const at = labels.indexOf(tokens)
    log(`SITE-28 ${where} sidebar: ${labels.join(' | ')}`)
    expect(at, `${tokens} in the sidebar`).toBeGreaterThanOrEqual(0)
    expect(labels[at + 1], `the entry after ${tokens}`).toBe(useApi)

    expect(textOf(html)).toContain(API)
    const hrefs = [...html.matchAll(/\bhref="([^"]+)"/g)].map((match) => decodeEntities(match[1]))
    expect(hrefs).toContain(`${prefix}/docs/guides/api-tokens/`)
    expect(hrefs).toContain(spec)
    expect(hrefs).toContain(`${prefix}/docs/concepts/error-codes/`)

    const blocks = dataCodes(html)
    const networkAt = blocks.findIndex((block) => block.includes('-X POST "$API/v1/tenant/networks"'))
    expect(networkAt, 'a block that creates a network').toBeGreaterThanOrEqual(0)
    expect(blocks[networkAt]).toContain('Idempotency-Key')
    expect(blocks[networkAt + 1]).toMatch(/"networkId"/)
    expect(blocks[networkAt + 1]).toMatch(/^HTTP 202$/m)
    const vmCreates = blocks.map((block, index) => ({ block, index })).filter(({ block }) => block.includes('-X POST "$API/v1/tenant/vms"'))
    expect(vmCreates.length, 'a VM create block and the same create sent again').toBeGreaterThanOrEqual(2)
    const vmIds = vmCreates.map(({ block, index }) => {
      expect(block).toContain('Idempotency-Key')
      expect(blocks[index + 1]).toMatch(/^HTTP 202$/m)
      return /"vmId":"([^"]+)"/.exec(blocks[index + 1])?.[1]
    })
    expect(vmIds[0], 'a vmId in the answer').toBeTruthy()
    expect(new Set(vmIds).size, 'the same key gives back the same vmId').toBe(1)

    const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((match) => match[1])
    expect(paragraphs.some((p) => p.includes('Creating') && p.includes('requestFailureReason')
      && p.includes(`href="${prefix}/docs/concepts/vm-states/"`)), 'the wait paragraph').toBe(true)
    expect(paragraphs.some((p) => p.includes('/v1/tenant/volumes') && p.includes('/snapshots') && p.includes('/firewall-rules')),
      'volumes, snapshots and firewall rules read through their lists').toBe(true)

    const table = [...html.matchAll(/<table\b[\s\S]*?<\/table>/g)].map((match) => match[0])
      .find((candidate) => candidate.includes('IDEMPOTENCY_KEY_REQUIRED'))
    expect(table, 'the error table').toBeTruthy()
    const rows = htmlTableRows(table as string).slice(1).map((cells) => `${cells[0]} ${cells[1]}`)
    log(`SITE-28 ${where} errors: ${rows.join(' | ')}`)
    expect([...rows].sort()).toEqual(['401 —', '400 IDEMPOTENCY_KEY_REQUIRED', '422 IDEMPOTENCY_KEY_REUSED',
      '409 IDEMPOTENCY_IN_PROGRESS', '403 TENANT_PENDING_APPROVAL', '403 TENANT_SUSPENDED'].sort())

    for (const route of ['/v1/clusters', '/v1/vm-offerings']) {
      const commandAt = blocks.findIndex((block) => block.trim() === `curl -s "$API${route}"`)
      expect(commandAt, `the block curl -s "$API${route}"`).toBeGreaterThanOrEqual(0)
      const shown = blocks[commandAt + 1] ?? ''
      // A code block cannot end in a new line: only trailing white space is set aside.
      expect(shown.trimEnd(), `${where} output of ${route} (the page copied an old answer)`).toBe(live[route].trimEnd())
    }
  }
})

// Source: titan-ops features/public-site/design.md#brand-icon ·
// OpenViCloud/titan-local-cluster:base/keycloak/realm-import/theme/openvicloud/login/template.ftl (`rel="icon"`) ·
// OpenViCloud/titan-cloud-console:portal/index.html · OpenViCloud/titan-cloud-console:portal/src/lib/brandIcon.ts
// (`BRAND_MARK_SRC`). The admin portal is NOT COVERED on prd: its host is behind Cloudflare Access.
test('SITE-30 the site, the customer portal and the sign-in page serve one icon', async () => {
  test.setTimeout(180_000)
  const dir = tempDir('site-30')
  try {
    const siteFavicon = await curlInto(dir, 'site-favicon.png', `${SITE}/favicon.png`)
    const siteApple = await curlInto(dir, 'site-apple-touch-icon.png', `${SITE}/apple-touch-icon.png`)
    const home = await curlInto(dir, 'site-home.html', `${SITE}/`)
    const markSrc = /<img\b[^>]*\bsrc="(\/_astro\/brand-mark[^"]*)"/.exec(home.text)?.[1]
    expect(markSrc, 'the header image of the site').toBeTruthy()
    const siteMark = await curlInto(dir, 'site-brand-mark.png', SITE + decodeEntities(markSrc as string))
    for (const [name, fetched] of [['site favicon', siteFavicon], ['site apple-touch-icon', siteApple], ['site header image', siteMark]] as const) {
      log(`SITE-30 ${name} status=${fetched.status} sha256=${sha256(fetched.body)}`)
      expect(fetched.status, name).toBe(200)
    }

    const portalHome = await curlInto(dir, 'portal-home.html', `${PORTAL}/`)
    expect(portalHome.status).toBe(200)
    const iconHref = linkHref(portalHome.text, 'icon') ?? ''
    log(`SITE-30 portal <link rel="icon"> ${iconHref}`)
    expect(iconHref, 'the new portal has not reached the environment: stop here. If Deployment cloud-console is still rolling, '
      + 'wait for the roll to finish and run again; if it has finished, this is a FAIL').toMatch(/^\/favicon-[0-9a-f]{12}\.png$/)
    const appleHref = linkHref(portalHome.text, 'apple-touch-icon') ?? ''
    log(`SITE-30 portal <link rel="apple-touch-icon"> ${appleHref}`)
    expect(appleHref).toMatch(/^\/apple-touch-icon-[0-9a-f]{12}\.png$/)
    const scripts = [
      ...[...portalHome.text.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/g)].map((match) => match[1]),
      ...links(portalHome.text).filter((link) => link.rel === 'modulepreload' && (link.href ?? '').startsWith('/assets/')).map((link) => link.href),
    ]
    const marks = new Set<string>()
    for (const script of scripts) {
      const bundle = await curl(PORTAL + script)
      for (const match of bundle.text.matchAll(/\/brand-mark-[0-9a-f]{12}\.png/g)) {
        marks.add(match[0])
      }
    }
    log(`SITE-30 portal bundle(s) ${scripts.join(' ')} name ${[...marks].join(' ')}`)
    expect(marks.size, 'one /brand-mark-<12 hex>.png in the bundle the portal loads').toBe(1)
    const markHref = [...marks][0]

    const portalFiles: Record<string, Fetched> = {}
    for (const href of [iconHref, appleHref, markHref]) {
      const fetched = await curlInto(dir, `portal${href.replace(/\//g, '-')}`, PORTAL + href)
      portalFiles[href] = fetched
      log(`SITE-30 ${cacheFacts(`portal ${href}`, fetched)} sha256=${sha256(fetched.body)}`)
      expect(fetched.status, `${href}: a 404 is a call to the old pod while it rolled (MISS) or that miss still cached (HIT): `
        + 'wait for the roll, wait 4 minutes, run again; do not purge the Cloudflare cache').toBe(200)
      const hex = /-([0-9a-f]{12})\.png$/.exec(href)?.[1]
      expect(hex, `${href}: the 12 hex of its name are the first 12 of its sha256`).toBe(sha256(fetched.body).slice(0, 12))
    }

    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const authorize = new URL(`${AUTH}/realms/titan/protocol/openid-connect/auth`)
    authorize.search = new URLSearchParams({
      client_id: 'titan-portal', scope: 'openid', redirect_uri: `${PORTAL}/`, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256',
    }).toString()
    const login = await curlInto(dir, 'login.html', authorize.toString())
    log(`SITE-30 sign-in page status=${login.status}`)
    expect(login.status).toBe(200)
    expect(login.text).toContain('id="username"')
    const loginIconHref = linkHref(login.text, 'icon') ?? ''
    log(`SITE-30 sign-in <link rel="icon"> ${loginIconHref}`)
    expect(loginIconHref).toMatch(/\/resources\/[^/]+\//)
    const loginIcon = await curlInto(dir, 'login-icon.png', new URL(loginIconHref, authorize).toString())
    log(`SITE-30 sign-in icon status=${loginIcon.status} sha256=${sha256(loginIcon.body)}`)
    expect(loginIcon.status).toBe(200)

    const favicon = sha256(siteFavicon.body)
    expect(sha256(portalFiles[iconHref].body), 'portal favicon = site favicon').toBe(favicon)
    expect(sha256(loginIcon.body), 'sign-in icon = site favicon').toBe(favicon)
    expect(sha256(portalFiles[appleHref].body), 'portal apple-touch-icon = site apple-touch-icon.png').toBe(sha256(siteApple.body))
    expect(sha256(portalFiles[markHref].body), 'portal brand-mark = site header image').toBe(sha256(siteMark.body))
  } finally {
    removeDir(dir)
  }
})
