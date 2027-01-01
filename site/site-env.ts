import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BrowserContext, Locator, Page } from '@playwright/test'

// The `site` module runs on the agent's machine (run-site.sh), not in the runner pod: SITE-01 and SITE-02 need a
// client Cloudflare places in Vietnam. Every address has the release environment's (prd) value by default.
function url(name: string, fallback: string): string {
  return (process.env[name] || fallback).replace(/\/+$/, '')
}

export const SITE = url('SITE_URL', 'https://openvicloud.com')
export const PORTAL = url('PORTAL_URL', 'https://portal.openvicloud.com')
export const API = url('API_URL', 'https://api.openvicloud.com')
export const AUTH = url('AUTH_URL', 'https://auth.openvicloud.com/auth')
export const RESULTS = process.env.RESULTS_DIR || 'results'

export const CLI_RELEASE = 'https://github.com/OpenViCloud/titan-cli/releases/latest/download'
export const RELEASE_KEY_URL = 'https://raw.githubusercontent.com/OpenViCloud/titan-cli/main/openvicloud-release.asc'
export const RELEASE_FINGERPRINT = 'BB74B8ECF2BAA2321296E3BA62009A5A7C779F46'
export const SUPPORT_ISSUE = 'https://github.com/OpenViCloud/titan-support/issues/new/choose'

export function log(line: string): void {
  const stamped = `${new Date().toISOString()} ${line}`
  console.log(stamped)
  fs.mkdirSync(RESULTS, { recursive: true })
  fs.appendFileSync(`${RESULTS}/site.txt`, stamped + '\n')
}

// --- commands on the agent's machine: argument arrays (only SITE-06 pipes install.sh into sh, as the docs do) -----

export type Ran = { code: number, stdout: string, stderr: string }

export function run(command: string, args: string[], options: { cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number } = {}): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      let code = 0
      if (error !== null) {
        const raw = (error as { code?: unknown }).code
        code = typeof raw === 'number' ? raw : -1
        if (code === -1) {
          stderr = `${stderr}${error.message}`
        }
      }
      resolve({ code, stdout: String(stdout), stderr: String(stderr) })
    })
  })
}

export async function runOk(command: string, args: string[], options: Parameters<typeof run>[2] = {}): Promise<Ran> {
  const ran = await run(command, args, options)
  if (ran.code !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${ran.code}: ${ran.stderr.trim() || ran.stdout.trim()}`)
  }
  return ran
}

export function onPath(command: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') {
      continue
    }
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK)
      return true
    } catch {
      // not in this directory
    }
  }
  return false
}

export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true })
}

export function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

// --- curl -----------------------------------------------------------------------------------------------------------

export type Fetched = { status: number, headers: Record<string, string>, body: Buffer, text: string }

// The headers of the last response curl wrote with -D (a redirect followed with -L writes one block per hop).
export function parseHeaders(raw: string): { status: number, headers: Record<string, string> } {
  const blocks = raw.split(/\r?\n\r?\n/).filter((block) => /^HTTP\//.test(block.trim()))
  const last = blocks.length === 0 ? '' : blocks[blocks.length - 1].trim()
  const lines = last.split(/\r?\n/)
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(lines[0] ?? '')?.[1] ?? 0)
  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const at = line.indexOf(':')
    if (at > 0) {
      headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
    }
  }
  return { status, headers }
}

// `curl -s -D <headers> -o <body> <url>` into `dir` (files `<name>.headers` and `<name>`), the files kept for the
// caller; extra arguments go before the URL.
export async function curlInto(dir: string, name: string, target: string, extra: string[] = []): Promise<Fetched> {
  const headerFile = path.join(dir, `${name}.headers`)
  const bodyFile = path.join(dir, name)
  const ran = await run('curl', ['-s', '-D', headerFile, '-o', bodyFile, ...extra, target])
  if (ran.code !== 0) {
    throw new Error(`curl ${target} exited ${ran.code}: ${ran.stderr.trim()}`)
  }
  const { status, headers } = parseHeaders(fs.readFileSync(headerFile, 'utf8'))
  const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile) : Buffer.alloc(0)
  return { status, headers, body, text: body.toString('utf8') }
}

// One curl read whose files are not kept.
export async function curl(target: string, extra: string[] = []): Promise<Fetched> {
  const dir = tempDir('site-curl')
  try {
    return await curlInto(dir, 'body', target, extra)
  } finally {
    removeDir(dir)
  }
}

// `curl -s -o /dev/null -w '%{http_code}'` (with -IL for a release asset behind redirects).
export async function curlCode(target: string, extra: string[] = []): Promise<number> {
  const ran = await run('curl', ['-s', ...extra, '-o', '/dev/null', '-w', '%{http_code}', target])
  return Number(ran.stdout.trim())
}

// --- the machine ----------------------------------------------------------------------------------------------------

// os and arch as GoReleaser names the CLI and the provider files.
export function goOs(): string {
  if (process.platform === 'darwin' || process.platform === 'linux') {
    return process.platform
  }
  throw new Error(`no CLI file for platform ${process.platform}`)
}

export function goArch(): string {
  if (process.arch === 'x64') {
    return 'amd64'
  }
  if (process.arch === 'arm64') {
    return 'arm64'
  }
  throw new Error(`no CLI file for arch ${process.arch}`)
}

// `gh api … --jq .tag_name` of a repository's latest release.
export async function latestTag(repo: string): Promise<string> {
  const ran = await runOk('gh', ['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name'])
  const tag = ran.stdout.trim()
  if (!/^v\d/.test(tag)) {
    throw new Error(`latest release of ${repo} has tag ${JSON.stringify(tag)}`)
  }
  return tag
}

// The `Version:`, `API` and `Login server` lines of `openvicloud version`.
export function versionFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const match = /^(Version|API|Login server):\s+(\S+)\s*$/.exec(line)
    if (match !== null) {
      fields[match[1]] = match[2]
    }
  }
  return fields
}

// --- the browser ----------------------------------------------------------------------------------------------------

// Cloudflare's country for this browser, read in the browser itself (plan.md, the line above the site table).
export async function traceCountry(page: Page, origin: string): Promise<string> {
  await page.goto(`${origin}/cdn-cgi/trace`, { waitUntil: 'domcontentloaded' })
  const text = await page.locator('body').innerText()
  return /^loc=(.*)$/m.exec(text)?.[1]?.trim() ?? ''
}

// The agent measures from Vietnam (SITE-01): with no saved choice an English page moves such a visitor to /vi/
// (titan-ops features/public-site/design.md#site-language). Saving the page's own language first keeps every other
// case off the country branch. Saved once from a page of the site, never by an init script: an init script would
// write it again on every navigation and hide a switch the case makes (plan.md SITE-29).
export async function saveLanguage(page: Page, lang: 'en' | 'vi'): Promise<void> {
  if (!page.url().startsWith(SITE + '/')) {
    await page.goto(`${SITE}/robots.txt`, { waitUntil: 'domcontentloaded' })
  }
  await page.evaluate((value) => window.localStorage.setItem('ovc-lang', value), lang)
}

// A page of the site in the language its path says, from a context that has not saved the other one.
export async function openAs(page: Page, pathname: string, lang: 'en' | 'vi'): Promise<void> {
  await saveLanguage(page, lang)
  await page.goto(SITE + pathname, { waitUntil: 'load' })
  const at = new URL(page.url()).pathname
  if (at !== new URL(SITE + pathname).pathname) {
    throw new Error(`${pathname} moved to ${at}`)
  }
}

// Clicks a link of the site and returns once the page at pathname has loaded. A case that waited for the URL alone and then
// read the page failed once with "Execution context was destroyed, most likely because of a navigation".
export async function followTo(page: Page, link: Locator, pathname: string): Promise<void> {
  await Promise.all([page.waitForURL(SITE + pathname, { waitUntil: 'load' }), link.click()])
}

export function langOfPath(pathname: string): 'en' | 'vi' {
  return pathname === '/vi' || pathname.startsWith('/vi/') ? 'vi' : 'en'
}

export async function scrollWidth(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth)
}

export async function newSiteContext(browser: { newContext: (options?: object) => Promise<BrowserContext> }, width: number, height: number, extra: object = {}): Promise<{ context: BrowserContext, page: Page }> {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'en-US', ...extra })
  const page = await context.newPage()
  return { context, page }
}
