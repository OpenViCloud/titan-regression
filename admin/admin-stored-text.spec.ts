import { test, expect, type Page, type Request } from '@playwright/test'
import { ADMIN, closeSessions, pageOf, useBrowser } from './auth'
import { call, get, log, RESULTS, startLog } from './api'
import { cleanUp } from './clean-up'

// Cases ADM-21 and ADM-22 of plan.md: the admin portal's page of the findings of the stored text scan. It names the rule a
// value breaks and never shows the value (titan-ops architecture/background-jobs.md#stored-text-scan). ADM-21 changes nothing.
// ADM-22 marks one finding harmless, and only one of a VM that hostile-input made for the test tenant: any other finding is
// for an operator to read first.

const ROUTE = '/v1/admin/stored-text-findings'

type Finding = { id: string, table: string, column: string, rowKey: string, kind: string, rule: string | null, firstSeenAt: string, acceptedAt: string | null }
type Findings = { openCount: number, acceptedCount: number, findings: Finding[] }

const FIELDS = ['acceptedAt', 'column', 'firstSeenAt', 'id', 'kind', 'rowKey', 'rule', 'table']

async function openPage(page: Page): Promise<void> {
  await page.goto(ADMIN + '/', { waitUntil: 'networkidle' })
  await page.evaluate(() => localStorage.setItem('ovc-lang', 'en'))
  await page.goto(ADMIN + '/stored-text', { waitUntil: 'networkidle' })
  await expect(page.getByRole('heading', { name: 'Suspicious text' })).toBeVisible()
}

function rowButton(page: Page, finding: Finding) {
  return page.getByRole('button', { name: `Mark harmless: ${finding.table}.${finding.column}, ${finding.rowKey}`, exact: true })
}

// A finding of the VM that SEC-08 made and deleted: the test tenant can read the row, and its name says which case made it.
async function isOfSec08(finding: Finding): Promise<boolean> {
  if (finding.table !== 'vms' || finding.column !== 'user_data') {
    return false
  }
  const vm = await call('tenant', 'GET', `/v1/tenant/vms/${finding.rowKey}`)
  return vm.status === 200 && /^rg-.*hostile/.test(JSON.parse(vm.text).name)
}

test.describe.serial('admin-stored-text', () => {
  test.describe.configure({ timeout: 5 * 60_000 })

  test.beforeAll(async ({ browser }) => {
    startLog('admin-stored-text')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    await cleanUp([
      ['forget the language pick', async () => {
        const page = await pageOf('admin')
        await page.goto(ADMIN + '/', { waitUntil: 'networkidle' })
        await page.evaluate(() => localStorage.removeItem('ovc-lang'))
      }],
      ['close sessions', closeSessions],
    ])
  })

  // titan-ops architecture/background-jobs.md#stored-text-scan ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Admin/StoredText/ListStoredTextFindingsQueryHandler.cs (MaxLimit = 200) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Abstractions/IStoredTextFindingStore.cs (StoredTextFindingRow) ·
  // OpenViCloud/titan-admin-console:portal/src/admin/pages/AdminStoredTextPage.tsx (AdminStoredTextPage) ·
  // OpenViCloud/titan-admin-console:portal/src/i18n/en.ts (adminStoredText) · OpenViCloud/titan-admin-console:portal/src/i18n/vi.ts (adminStoredText)
  test('ADM-21 the page lists the findings of the API with the rule and never the value, in both languages; Cancel accepts nothing', async () => {
    const open = await get('admin', ROUTE) as Findings
    const accepted = await get('admin', `${ROUTE}?accepted=true`) as Findings
    log(`ADM-21 open ${open.openCount}, accepted ${open.acceptedCount}`)
    for (const list of [open, accepted]) {
      expect(list.findings.length).toBeLessThanOrEqual(200)
      for (const finding of list.findings) {
        expect(Object.keys(finding).sort()).toEqual(FIELDS)
      }
    }
    expect(open.findings.every((f) => f.acceptedAt === null)).toBe(true)
    expect(accepted.findings.every((f) => f.acceptedAt !== null)).toBe(true)

    const page = await pageOf('admin')
    const accepts: string[] = []
    const onRequest = (request: Request) => {
      if (request.method() === 'POST' && request.url().includes(ROUTE)) {
        accepts.push(request.url())
      }
    }
    page.on('request', onRequest)
    try {
      await openPage(page)
      await expect(page.getByRole('note')).toContainText('never shown here')
      await expect(page.getByRole('button', { name: `Open (${open.openCount})`, exact: true })).toBeVisible()
      if (open.findings.length === 0) {
        await expect(page.getByText('No open findings.')).toBeVisible()
      } else {
        await expect(page.locator('tbody tr')).toHaveCount(open.findings.length)
        const first = open.findings[0]
        const row = page.locator('tbody tr').first()
        await expect(row).toContainText(`${first.table}.${first.column}`)
        await expect(row).toContainText(first.rowKey)
        await expect(row).toContainText(first.rule ?? first.kind)
        await rowButton(page, first).click()
        const dialog = page.getByRole('dialog')
        await expect(dialog).toContainText('only after the operations team has read the value')
        await page.screenshot({ path: `${RESULTS}/ADM-21-en-confirm.png` })
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
        await expect(dialog).toBeHidden()
      }
      await page.screenshot({ path: `${RESULTS}/ADM-21-en-open.png`, fullPage: true })

      await page.getByRole('button', { name: `Marked harmless (${open.acceptedCount})`, exact: true }).click()
      if (accepted.findings.length === 0) {
        await expect(page.getByText('No finding has been marked harmless.')).toBeVisible()
      } else {
        await expect(page.locator('tbody tr')).toHaveCount(accepted.findings.length)
        await expect(page.locator('tbody').getByRole('button')).toHaveCount(0)
      }

      await page.evaluate(() => localStorage.setItem('ovc-lang', 'vi'))
      await page.reload({ waitUntil: 'networkidle' })
      await expect(page.getByRole('heading', { name: 'Chữ đáng ngờ' })).toBeVisible()
      await expect(page.getByRole('button', { name: `Chưa xử lý (${open.openCount})`, exact: true })).toBeVisible()
      await page.screenshot({ path: `${RESULTS}/ADM-21-vi-open.png`, fullPage: true })
      expect(accepts).toEqual([])
    } finally {
      page.off('request', onRequest)
    }
  })

  // titan-ops architecture/tenancy-and-admin.md#admin-audit ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Admin/StoredText/AcceptStoredTextFindingCommandHandler.cs (HandleAsync)
  test('ADM-22 marking a finding harmless on the page moves it to the other list and writes one audit row, and a repeat writes none', async () => {
    // A run of the whole module would use up the finding that SEC-10 waits for.
    test.skip(!(process.env.REGRESSION_GREP ?? '').includes('ADM-22'), 'N/A: runs only by name, within SEC-10')
    let finding: Finding | undefined
    for (const candidate of (await get('admin', ROUTE) as Findings).findings) {
      if (await isOfSec08(candidate)) {
        finding = candidate
        break
      }
    }
    test.skip(finding === undefined, 'N/A: no open finding of a SEC-08 VM; run it after hostile-input and one pass of the scan')
    const target = finding!

    const page = await pageOf('admin')
    await openPage(page)
    await expect(page.locator('body')).not.toContainText('DROP TABLE')
    await rowButton(page, target).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Mark harmless', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(rowButton(page, target)).toHaveCount(0)
    await page.getByRole('button', { name: /^Marked harmless \(/ }).click()
    await expect(page.locator('tbody tr', { hasText: target.rowKey }).filter({ hasText: 'vms.user_data' })).toHaveCount(1)
    await page.screenshot({ path: `${RESULTS}/ADM-22-accepted.png`, fullPage: true })

    const after = (await get('admin', `${ROUTE}?accepted=true`) as Findings).findings.find((f) => f.id === target.id)
    expect(after?.acceptedAt).toBeTruthy()
    const repeat = await call('admin', 'POST', `${ROUTE}/${target.id}/accept`)
    expect(repeat.status).toBe(204)
    const audit = (await get('admin', '/v1/admin/audit-log?limit=50') as any[]).filter((r) => r.resourceKey === target.id)
    log(`ADM-22 finding ${target.id}: ${audit.map((r) => `${r.action} ${r.detail}`).join(' | ')}`)
    expect(audit.map((r) => r.action)).toEqual(['stored_text.accept'])
    expect(audit[0].detail).toBe(`vms.user_data row=${target.rowKey} rule=${target.rule ?? target.kind}`)
    const unknown = await call('admin', 'POST', `${ROUTE}/00000000-0000-4000-8000-000000000001/accept`)
    expect(unknown.status).toBe(404)
    expect(JSON.parse(unknown.text).code).toBe('STORED_TEXT_FINDING_NOT_FOUND')
  })
})
