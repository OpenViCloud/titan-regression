import { test, expect, type Locator, type Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { crc32 } from 'node:zlib'
import { PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, call, get, log, pollUntil, startLog } from './api'
import { RUN } from './fixtures'
import { hold } from './host-hold'

// Cases FUNC-30..FUNC-33 and UI-51 of plan.md: the portal's function pages in a browser signed in as beta-user, on an
// environment with a function cluster. One function rg-fn-<run>-ui and one secret RG_<RUN>_UI go through every case;
// afterAll deletes both. The runner pod has no route to a dev function URL (http://fn<26>.fn.localhost is the Kourier of
// the function cluster), so the calls to it are made by the agent at HOLD fn30 and HOLD fn31 (`phase4.py fn-url`); an
// https URL is public and called from here.

const NAME = `rg-fn-${RUN}-ui`
const SECRET = `RG_${RUN.toUpperCase()}_UI`
const MARKER = `m-${RUN}`
const DEPLOYED_WITHIN_MS = 15 * 60_000
// `phase4.py fn-url` runs beside the job, so an answer comes within seconds of the hold.
const URL_HOLD_MS = 10 * 60_000

// titan-ops features/ovc-function/design.md#function-url: status, headers and body are the handler's.
const HANDLER = `import os
import sys


def handler(event, context):
    print("OUT ${MARKER} " + event["path"], flush=True)
    print("ERR ${MARKER} " + event["path"], file=sys.stderr, flush=True)
    body = f"path={event['path']} version={context.version_id} level={os.environ.get('LOG_LEVEL')}"
    return {"statusCode": 201, "headers": {"x-a": "b"}, "body": body}
`

type Fn = { id: string, name: string, status: string, url: string | null, runningVersionId: string | null }
type Version = { id: string, number: number, memoryMiB: number, timeoutSeconds: number }
type Size = { memoryMiB: number, cpuMillicores: number, pricePerHour: number }
type Answer = { status: number, headers: Record<string, string>, body: string }
type SentPart = { name: string, text: string | null }

// A zip of one stored (not compressed) file, readable by everyone.
function zipOf(name: string, text: string): Buffer {
  const data = Buffer.from(text)
  const file = Buffer.from(name)
  const shared = Buffer.alloc(26)
  shared.writeUInt16LE(20, 0)
  shared.writeUInt16LE(0x5a21, 8) // 2025-01-01
  shared.writeUInt32LE(crc32(data), 10)
  shared.writeUInt32LE(data.length, 14)
  shared.writeUInt32LE(data.length, 18)
  shared.writeUInt16LE(file.length, 22)
  const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), shared, file, data])
  const tail = Buffer.alloc(14)
  tail.writeUInt32LE((0o100644 << 16) >>> 0, 6)
  const central = Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), shared, tail, file])
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(local.length, 16)
  return Buffer.concat([local, central, end])
}

// Chromium gives no body for a request that carries a file, so the page itself notes the parts of each FormData it sends.
const noted = new WeakSet<Page>()

async function open(page: Page, path: string, lang: 'en' | 'vi'): Promise<Page> {
  if (!noted.has(page)) {
    noted.add(page)
    await page.addInitScript(() => {
      const w = window as unknown as { sentForms: { name: string, text: string | null }[][] }
      w.sentForms = []
      const send = XMLHttpRequest.prototype.send
      XMLHttpRequest.prototype.send = function (body) {
        if (body instanceof FormData) {
          const parts: { name: string, text: string | null }[] = []
          w.sentForms.push(parts)
          for (const [name, value] of body.entries()) {
            const part = { name, text: typeof value === 'string' ? value : null }
            parts.push(part)
            if (name === 'config' && typeof value !== 'string') {
              void value.text().then((text) => { part.text = text })
            }
          }
        }
        return send.call(this, body)
      }
    })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(PORTAL + '/', { waitUntil: 'domcontentloaded' })
  await page.evaluate((l) => localStorage.setItem('ovc-lang', l), lang)
  await page.goto(PORTAL + path, { waitUntil: 'networkidle' })
  return page
}

async function lastForm(page: Page): Promise<SentPart[]> {
  await page.waitForFunction(() => {
    const forms = (window as unknown as { sentForms: { name: string, text: string | null }[][] }).sentForms
    return forms.length > 0 && forms[forms.length - 1].every((part) => part.name !== 'config' || part.text !== null)
  })
  return page.evaluate(() => {
    const forms = (window as unknown as { sentForms: { name: string, text: string | null }[][] }).sentForms
    return forms[forms.length - 1]
  })
}

async function fnOf(): Promise<Fn> {
  const found = (await get('tenant', '/v1/tenant/functions') as Fn[]).find((fn) => fn.name === NAME)
  if (found === undefined) {
    throw new Error(`${NAME} is not in GET /v1/tenant/functions`)
  }
  return found
}

async function versionId(number: number): Promise<string> {
  const { id } = await fnOf()
  const found = (await get('tenant', `/v1/tenant/functions/${id}/versions`) as Version[]).find((v) => v.number === number)
  if (found === undefined) {
    throw new Error(`${NAME} has no version ${number}`)
  }
  return found.id
}

async function waitRunning(number: number): Promise<Fn> {
  const id = await versionId(number)
  return pollUntil(`${NAME} runs version ${number}`, fnOf, (fn) => {
    if (fn.status === 'Failed') {
      throw new Error(`${NAME} is Failed`)
    }
    return fn.status === 'Active' && fn.runningVersionId === id
  }, (fn) => `status=${fn.status} running=${fn.runningVersionId}`, DEPLOYED_WITHIN_MS)
}

async function callUrl(step: string, url: string, path: string): Promise<Answer> {
  if (url.startsWith('https://')) {
    const res = await fetch(url + path, { signal: AbortSignal.timeout(90_000) })
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() }
  }
  const file = `${RESULTS}/${step}.json`
  if (!await hold(step, { url, path, file }, URL_HOLD_MS)) {
    throw new Error(`HOLD ${step} was skipped: the function URL was not called`)
  }
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Answer
}

function expectAnswer(answer: Answer, version: string, path: string, level: string): void {
  log(`answer status=${answer.status} x-a=${answer.headers['x-a']} body=${answer.body.slice(0, 200)}`)
  expect(answer.status).toBe(201)
  expect(answer.headers['x-a']).toBe('b')
  expect(answer.body.trim()).toBe(`path=${path} version=${version} level=${level}`)
}

// The width a text needs in the control that shows it, against the room the control has (a select also draws its arrow).
async function fits(control: Locator, texts: string[]): Promise<{ need: number, room: number }> {
  return control.evaluate((el, shown) => {
    const style = getComputedStyle(el)
    const canvas = document.createElement('canvas').getContext('2d')!
    canvas.font = style.font
    const need = Math.ceil(Math.max(...shown.map((text) => canvas.measureText(text).width)))
    const arrow = el instanceof HTMLSelectElement ? 20 : 0
    return { need, room: Math.floor(el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - arrow) }
  }, texts)
}

async function screenshot(page: Page, path: string): Promise<void> {
  await page.screenshot({ path, fullPage: true })
}

// The dialog scrolls inside itself: one picture of its top and one of its end.
async function dialogScreenshots(dialog: Locator, path: string): Promise<void> {
  await dialog.evaluate((el) => el.scrollTo(0, 0))
  await dialog.screenshot({ path: `${path}-top.png` })
  await dialog.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await dialog.screenshot({ path: `${path}-end.png` })
}

test.describe.serial('function: the portal', () => {
  test.describe.configure({ timeout: 2 * DEPLOYED_WITHIN_MS + URL_HOLD_MS + 5 * 60_000 })

  test.beforeAll(async ({ browser }) => {
    startLog('function-portal')
    useBrowser(browser)
    const clusters = await get('tenant', '/v1/function-clusters') as unknown[]
    test.skip(clusters.length === 0, 'N/A: the environment lists no function cluster')
  })

  test.afterAll(async () => {
    const page = await pageOf('tenant')
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
    for (const fn of (await get('tenant', '/v1/tenant/functions') as Fn[]).filter((f) => f.name === NAME)) {
      const reply = await call('tenant', 'DELETE', `/v1/tenant/functions/${fn.id}`)
      log(`cleanup DELETE ${NAME} ${reply.status}`)
      await pollUntil(`${NAME} gone`, () => get('tenant', '/v1/tenant/functions') as Promise<Fn[]>,
        (rows) => rows.every((row) => row.id !== fn.id), (rows) => rows.find((row) => row.id === fn.id)?.status ?? 'gone')
    }
    const secrets = await get('tenant', '/v1/tenant/function-secrets') as { name: string }[]
    if (secrets.some((secret) => secret.name === SECRET)) {
      const reply = await call('tenant', 'DELETE', `/v1/tenant/function-secrets/${SECRET}`)
      log(`cleanup DELETE secret ${reply.status}`)
      expect(reply.status).toBeLessThan(300)
    }
    await closeSessions()
  })

  // titan-ops features/ovc-function/design.md#function-surfaces · OpenViCloud/titan-cloud-console:portal/src/components/function/FunctionUploadModal.tsx
  // (FunctionUploadModal: localProblem, the file field) · OpenViCloud/titan-cloud-console:portal/src/hooks/useFunctions.ts (useUploadFunctionVersion)
  test('FUNC-30 Create function in the portal uploads a zip as multipart, deploys it, and its URL answers', async () => {
    const page = await open(await pageOf('tenant'), '/', 'en')
    await expect(page.getByRole('link', { name: 'Function secrets', exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'Functions', exact: true }).click()
    await page.getByRole('button', { name: 'Create function', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Choose file', { exact: true })).toBeVisible()
    await expect(dialog.getByText('No file chosen', { exact: true })).toBeVisible()

    const submit = dialog.getByRole('button', { name: 'Create and deploy', exact: true })
    await submit.click()
    await expect(dialog.getByRole('alert')).toHaveText('Name is required')
    await dialogScreenshots(dialog, `${RESULTS}/FUNC-30-refused`)
    await dialog.getByLabel('Name', { exact: true }).fill(NAME)
    await expect(dialog.getByRole('alert'), 'the sentence leaves once the name is there').toHaveCount(0)

    const runtime = dialog.getByLabel('Runtime', { exact: true })
    await runtime.selectOption('python3.15')
    await expect(dialog.getByText(/^Supported until [A-Z][a-z]{2} \d{1,2}, \d{4}\.$/)).toBeVisible()
    const runtimes = await fits(runtime, (await runtime.locator('option').allTextContents()).map((text) => text.trim()))
    log(`FUNC-30 runtime text=${runtimes.need}px room=${runtimes.room}px`)
    expect(runtimes.need, 'the longest runtime').toBeLessThanOrEqual(runtimes.room)
    await dialog.getByLabel('Handler', { exact: true }).fill('main.handler')
    const timeout = dialog.getByLabel('Timeout (seconds)', { exact: true })
    await timeout.fill('90')
    await submit.click()
    await expect(dialog.getByRole('alert')).toHaveText('Timeout is 15 to 60 seconds')
    await timeout.fill('30')
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Add variable' }).click()
    await dialog.getByLabel('Name of variable 1').fill('LOG_LEVEL')
    await dialog.getByLabel('Value of variable 1').fill('info')
    const [form, value, remove] = await Promise.all([dialog.locator('form'), dialog.getByLabel('Value of variable 1'), dialog.getByLabel('Remove row 1')]
      .map((part) => part.boundingBox()))
    log(`FUNC-30 variable row: form ends at ${form!.x + form!.width}, value ${value!.width}px, remove ends at ${remove!.x + remove!.width}`)
    expect(Math.abs(form!.x + form!.width - remove!.x - remove!.width), 'the variable row fills the form').toBeLessThanOrEqual(1)
    await dialog.getByLabel('Code (zip)').setInputFiles({ name: 'code.zip', mimeType: 'application/zip', buffer: zipOf('main.py', HANDLER) })
    await expect(dialog.getByText('code.zip', { exact: true })).toBeVisible()
    await dialogScreenshots(dialog, `${RESULTS}/FUNC-30-form`)

    const upload = page.waitForRequest((req) => req.method() === 'POST' && /\/v1\/tenant\/functions\/[^/]+\/versions$/.test(req.url()))
    await submit.click()
    const sent = await upload
    expect((await sent.allHeaders())['content-type']).toMatch(/^multipart\/form-data; boundary=/)
    const parts = await lastForm(page)
    log(`FUNC-30 POST …/versions parts=${parts.map((part) => part.name).join(',')} config=${parts[0].text}`)
    expect(parts.map((part) => part.name)).toEqual(['config', 'code'])
    expect(JSON.parse(parts[0].text!)).toMatchObject({ runtime: 'python3.15', handler: 'main.handler', env: { LOG_LEVEL: 'info' } })

    await expect(dialog).toHaveCount(0, { timeout: 60_000 })
    await expect(page.getByRole('heading', { name: NAME, exact: true })).toBeVisible()
    await expect(page.getByText('Deploying', { exact: true }).first()).toBeVisible()
    await screenshot(page, `${RESULTS}/FUNC-30-deploying.png`)
    await expect(page.getByText('Active', { exact: true }).first(), 'the page follows the deploy by itself').toBeVisible({ timeout: DEPLOYED_WITHIN_MS })
    const fn = await waitRunning(1)
    await expect(page.getByRole('link', { name: fn.url!, exact: true })).toBeVisible()
    await screenshot(page, `${RESULTS}/FUNC-30-active.png`)

    await page.getByRole('tab', { name: 'Versions' }).click()
    const row = page.getByTestId('version-1')
    await expect(row).toContainText('Version 1')
    await expect(row.getByText('Running', { exact: true })).toBeVisible()
    await expect(row).toContainText('LOG_LEVEL=info')
    await screenshot(page, `${RESULTS}/FUNC-30-versions.png`)

    expectAnswer(await callUrl('fn30', fn.url!, '/hello'), await versionId(1), '/hello', 'info')
  })

  // titan-ops features/ovc-function/design.md#function-billing · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts and vi.ts
  // (functionForm.sizeOption, sizeHint, minInstances, maxInstances, instancesHint; functionVersions.instances)
  test('UI-51 the form lists the four sizes with their price and nothing cut off, the instance fields and the version line, in both languages', async () => {
    const sizes = (await get('tenant', '/v1/function-sizes') as Size[]).sort((a, b) => a.memoryMiB - b.memoryMiB)
    log(`UI-51 sizes ${JSON.stringify(sizes)}`)
    expect(sizes).toHaveLength(4)
    const { id } = await fnOf()
    const version = (await get('tenant', `/v1/tenant/functions/${id}/versions`) as Version[]).find((v) => v.number === 1)!
    const words = {
      en: {
        locale: 'en-US', create: 'Create function', memory: 'Memory', per: '/hour', free: 'a function with no instance costs nothing',
        min: 'Minimum instances', max: 'Maximum instances', total: 'The minimums of all your functions together are at most 10.',
        tab: 'Versions', line: `${version.memoryMiB} MiB · ${version.timeoutSeconds} s timeout · instances min 0 · max 10`,
      },
      vi: {
        locale: 'vi-VN', create: 'Tạo function', memory: 'Bộ nhớ', per: '/giờ', free: 'function không có instance nào thì không tốn gì',
        min: 'Số instance tối thiểu', max: 'Số instance tối đa', total: 'Số instance tối thiểu của tất cả function của bạn cộng lại không quá 10',
        tab: 'Phiên bản', line: `${version.memoryMiB} MiB · timeout ${version.timeoutSeconds} giây · instance tối thiểu 0 · tối đa 10`,
      },
    }
    for (const lang of ['en', 'vi'] as const) {
      const w = words[lang]
      const page = await open(await pageOf('tenant'), '/functions', lang)
      await page.getByRole('button', { name: w.create, exact: true }).first().click()
      const dialog = page.getByRole('dialog')
      const memory = dialog.getByLabel(w.memory, { exact: true })
      const number = (value: number) => value.toLocaleString(w.locale, { maximumFractionDigits: 6 })
      const expected = sizes.map((size) =>
        `${size.memoryMiB} MiB · ${number(size.cpuMillicores / 1000)} vCPU · ${number(size.pricePerHour)} ₫${w.per}`)
      await expect.poll(async () => (await memory.locator('option').allTextContents()).map((text) => text.trim())).toEqual(expected)
      await expect(dialog.getByText(w.free)).toBeVisible()
      await expect(dialog.getByText(w.total)).toBeVisible()
      for (const [label, value, min, max] of [[w.min, '0', '0', '9'], [w.max, '10', '1', '10']]) {
        const field = dialog.getByLabel(label, { exact: true })
        await expect(field).toHaveValue(value)
        await expect(field).toHaveAttribute('min', min)
        await expect(field).toHaveAttribute('max', max)
      }
      for (const width of [1440, 375]) {
        await page.setViewportSize({ width, height: 900 })
        const { need, room } = await fits(memory, expected)
        log(`UI-51 ${lang} ${width}px memory text=${need}px room=${room}px`)
        expect(need, `${w.memory} at ${width}px`).toBeLessThanOrEqual(room)
        await dialogScreenshots(dialog, `${RESULTS}/UI-51-${lang}-${width}`)
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`${PORTAL}/functions/${id}`, { waitUntil: 'networkidle' })
      await page.getByRole('tab', { name: w.tab, exact: true }).click()
      await expect(page.getByTestId('version-1')).toContainText(w.line)
      await screenshot(page, `${RESULTS}/UI-51-${lang}-version.png`)
    }
  })

  // titan-ops features/ovc-function/design.md#function-versions · titan-ops features/ovc-function/user-stories.md#fn-17 ·
  // OpenViCloud/titan-cloud-console:portal/src/pages/FunctionDetailPage.tsx (VersionsPanel, LogsPanel)
  test('FUNC-31 a version made from the code of version 1, a rollback to version 1, and the lines of a call in Logs', async () => {
    const first = await versionId(1)
    const { id } = await fnOf()
    const page = await open(await pageOf('tenant'), `/functions/${id}`, 'en')
    await page.getByRole('button', { name: 'Upload new version', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('Runtime', { exact: true })).toHaveValue('python3.15')
    await expect(dialog.getByLabel('Handler', { exact: true })).toHaveValue('main.handler')
    await expect(dialog.getByLabel('Name of variable 1')).toHaveValue('LOG_LEVEL')
    await expect(dialog.getByLabel('Value of variable 1')).toHaveValue('info')
    await expect(dialog.getByLabel('Keep the code of version 1')).toBeChecked()
    await expect(dialog.locator('input[type="file"]')).toHaveCount(0)
    await dialog.getByLabel('Value of variable 1').fill('debug')
    await dialogScreenshots(dialog, `${RESULTS}/FUNC-31-form`)
    await dialog.getByRole('button', { name: 'Create version and deploy', exact: true }).click()
    await expect(dialog).toHaveCount(0, { timeout: 60_000 })
    const parts = await lastForm(page)
    log(`FUNC-31 POST …/versions parts=${parts.map((part) => part.name).join(',')} config=${parts[0].text}`)
    expect(parts.map((part) => part.name)).toEqual(['config'])
    expect(JSON.parse(parts[0].text!)).toMatchObject({ fromVersionId: first, env: { LOG_LEVEL: 'debug' } })

    await waitRunning(2)
    await page.getByRole('tab', { name: 'Versions' }).click()
    const second = page.getByTestId('version-2')
    await expect(second.getByText('Running', { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect(second).toContainText('LOG_LEVEL=debug')
    await expect(second.getByRole('button', { name: 'Deploy version 2' })).toHaveCount(0)
    await screenshot(page, `${RESULTS}/FUNC-31-version-2.png`)

    await page.getByRole('button', { name: 'Deploy version 1', exact: true }).click()
    const fn = await waitRunning(1)
    await expect(page.getByTestId('version-1').getByText('Running', { exact: true })).toBeVisible({ timeout: 30_000 })
    await screenshot(page, `${RESULTS}/FUNC-31-rollback.png`)
    expectAnswer(await callUrl('fn31', fn.url!, '/again'), first, '/again', 'info')

    await page.getByRole('tab', { name: 'Logs' }).click()
    await page.getByLabel('Time range').selectOption({ label: 'Last hour' })
    const rows = page.locator('table tbody tr')
    const lineOf = (stream: string, text: string) =>
      rows.filter({ has: page.getByRole('cell', { name: stream, exact: true }) }).filter({ hasText: `${text} ${MARKER} /again` })
    let shownTimes: string[] = []
    await expect(async () => {
      const answered = page.waitForResponse((res) => res.request().method() === 'GET' && res.url().includes(`/functions/${id}/logs`))
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      shownTimes = (await (await answered).json() as { time: string }[]).map((line) => line.time)
      await expect(lineOf('stdout', 'OUT')).toHaveCount(1, { timeout: 2_000 })
      await expect(lineOf('stderr', 'ERR')).toHaveCount(1, { timeout: 2_000 })
    }).toPass({ timeout: 120_000, intervals: [3_000] })
    await expect(lineOf('stdout', 'OUT')).toContainText('Version 1')
    await expect(lineOf('stderr', 'ERR')).toContainText('Version 1')
    const at = shownTimes.map((time) => Date.parse(time))
    expect(at, 'newest first').toEqual([...at].sort((a, b) => b - a))
    await expect(rows).toHaveCount(at.length)
    // The call to /hello came first, so its line is below the one of /again.
    const messages = await rows.allTextContents()
    const again = messages.findIndex((text) => text.includes(`OUT ${MARKER} /again`))
    const hello = messages.findIndex((text) => text.includes(`OUT ${MARKER} /hello`))
    log(`FUNC-31 logs rows=${messages.length} /again at ${again}, /hello at ${hello}`)
    expect(hello).toBeGreaterThan(again)
    await screenshot(page, `${RESULTS}/FUNC-31-logs.png`)
  })

  // titan-ops features/ovc-function/design.md#function-secrets · OpenViCloud/titan-cloud-console:portal/src/pages/FunctionSecretsPage.tsx
  test('FUNC-32 a secret made and rotated in the portal, read by a version, never shown, and not deletable while in use', async () => {
    const values = [randomBytes(18).toString('hex'), randomBytes(18).toString('hex')]
    const leaks: string[] = []
    const reads: Promise<void>[] = []
    const { id } = await fnOf()
    const page = await open(await pageOf('tenant'), '/function-secrets', 'en')
    page.on('response', (res) => {
      reads.push(res.text().then((text) => {
        if (values.some((value) => text.includes(value))) {
          leaks.push(res.url())
        }
      }, () => { /* no body: a redirect or a preflight */ }))
    })
    const notShown = async (where: string) => {
      const html = await page.content()
      expect(values.some((value) => html.includes(value)), `no value of the secret in the page, ${where}`).toBe(false)
    }

    await page.getByRole('button', { name: 'Create secret', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name', { exact: true }).fill(SECRET)
    await dialog.getByLabel('Value', { exact: true }).fill(values[0])
    await dialog.getByRole('button', { name: 'Create secret', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: SECRET, exact: true }) })
    await expect(row.getByRole('cell').nth(1)).toHaveText('1')
    await notShown('after the create')
    await row.getByRole('button', { name: `New value for ${SECRET}`, exact: true }).click()
    await dialog.getByLabel('New value', { exact: true }).fill(values[1])
    await dialog.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(row.getByRole('cell').nth(1)).toHaveText('2')
    await notShown('after the new value')

    await page.goto(`${PORTAL}/functions/${id}`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: 'Upload new version', exact: true }).click()
    await expect(dialog.getByLabel(/^Keep the code of version \d+$/)).toBeChecked()
    await dialog.getByRole('button', { name: 'Add secret', exact: true }).click()
    const variable = dialog.getByLabel('Variable of secret 1', { exact: true })
    await variable.fill('DB_PASSWORD')
    await dialog.getByLabel('Secret 1', { exact: true }).selectOption(SECRET)
    await expect(dialog.getByLabel('Version of secret 1', { exact: true })).toHaveValue('latest')
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      const { need, room } = await fits(variable, ['DB_PASSWORD'])
      log(`FUNC-32 ${width}px variable text=${need}px room=${room}px`)
      expect(need, `the variable's name at ${width}px`).toBeLessThanOrEqual(room)
      const picked = await fits(dialog.getByLabel('Version of secret 1', { exact: true }), ['Version 12', 'Phiên bản 12'])
      log(`FUNC-32 ${width}px version text=${picked.need}px room=${picked.room}px`)
      expect(picked.need, `a two-digit version at ${width}px`).toBeLessThanOrEqual(picked.room)
      await variable.scrollIntoViewIfNeeded()
      await dialog.screenshot({ path: `${RESULTS}/FUNC-32-form-${width}.png` })
    }
    await dialog.getByRole('button', { name: 'Create version and deploy', exact: true }).click()
    await expect(dialog).toHaveCount(0, { timeout: 60_000 })
    await waitRunning(3)
    await notShown('on the function')

    await page.goto(`${PORTAL}/function-secrets`, { waitUntil: 'networkidle' })
    await expect(row.getByRole('cell').nth(2)).toContainText(`${NAME} (version 3) reads version 2`)
    await expect(row.getByRole('cell').nth(2)).toContainText('running')
    await screenshot(page, `${RESULTS}/FUNC-32-used-by.png`)
    const removeSecret = async () => {
      const answered = page.waitForResponse((res) => res.request().method() === 'DELETE' && res.url().endsWith(`/function-secrets/${SECRET}`))
      await row.getByRole('button', { name: `Delete secret ${SECRET}`, exact: true }).click()
      await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      return answered
    }
    const refused = await removeSecret()
    expect(refused.status()).toBe(409)
    expect((await refused.json()).code).toBe('FUNCTION_SECRET_IN_USE')
    const toast = page.getByText(/^A running or deploying function still reads this secret/)
    await expect(toast).toContainText(NAME)
    // The toast fades in; a full-page picture resizes the window and can miss it.
    await expect.poll(() => toast.evaluate((el) => getComputedStyle(el.closest('[data-sonner-toast]') ?? el).opacity)).toBe('1')
    await page.waitForTimeout(500)
    await page.screenshot({ path: `${RESULTS}/FUNC-32-in-use.png` })
    await notShown('after the refused delete')

    await page.goto(`${PORTAL}/functions/${id}`, { waitUntil: 'networkidle' })
    await page.getByRole('tab', { name: 'Versions' }).click()
    await page.getByRole('button', { name: 'Deploy version 1', exact: true }).click()
    await waitRunning(1)
    await page.goto(`${PORTAL}/function-secrets`, { waitUntil: 'networkidle' })
    const deleted = await removeSecret()
    expect(deleted.status()).toBeLessThan(300)
    await expect(row).toHaveCount(0)
    await Promise.all(reads)
    log(`FUNC-32 responses read=${reads.length} with a value of the secret=${leaks.length}`)
    expect(leaks, 'no response carries a value of the secret').toEqual([])
  })

  // titan-ops features/cloud-console/design.md#portal-language · OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts
  test('FUNC-33 the function pages in Vietnamese, status words in English', async () => {
    const { id } = await fnOf()
    let page = await open(await pageOf('tenant'), '/functions', 'vi')
    await expect(page.getByRole('row').filter({ hasText: NAME }).getByText('Active', { exact: true })).toBeVisible()
    await screenshot(page, `${RESULTS}/FUNC-33-list.png`)
    await page.getByRole('button', { name: 'Tạo function', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Chọn file', { exact: true })).toBeVisible()
    await expect(dialog.getByText('Chưa chọn file nào', { exact: true })).toBeVisible()
    await dialogScreenshots(dialog, `${RESULTS}/FUNC-33-create`)

    page = await open(await pageOf('tenant'), `/functions/${id}`, 'vi')
    for (const tab of ['Tổng quan', 'Phiên bản', 'Log']) {
      await expect(page.getByRole('tab', { name: tab, exact: true })).toBeVisible()
    }
    await expect(page.getByText('Active', { exact: true }).first()).toBeVisible()
    await screenshot(page, `${RESULTS}/FUNC-33-detail.png`)
    await page.getByRole('button', { name: 'Tải lên phiên bản mới', exact: true }).click()
    await expect(dialog.getByLabel(/^Giữ code của phiên bản \d+$/)).toBeChecked()
    await expect(dialog.getByLabel('Tải lên zip mới', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Tạo phiên bản và deploy', exact: true })).toBeVisible()
    await dialogScreenshots(dialog, `${RESULTS}/FUNC-33-new-version`)

    page = await open(await pageOf('tenant'), '/function-secrets', 'vi')
    await expect(page.getByRole('columnheader', { name: 'Được dùng bởi', exact: true })).toBeVisible()
    await screenshot(page, `${RESULTS}/FUNC-33-secrets.png`)
  })
})
