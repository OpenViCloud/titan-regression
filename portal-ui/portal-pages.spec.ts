import { test, expect } from '@playwright/test'
import { PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, get, log, pollUntil, startLog } from './api'
import { cleanUp } from './clean-up'
import { createVm, deleteVmAndWait, envOf, nameOf, runNetwork, runs, waitVm } from './fixtures'

// Cases UI-12..UI-14, UI-29 and UI-33 of plan.md: the VM page, the top-bar search, the quota card, the run network's
// row while the VM lives on it, and the VM page's Monitoring tab. One small VM, created through the API, is the subject of all five; the page reads
// what the API reads.
test.describe.serial('portal-ui pages', () => {

  let vmId = ''
  let networkId = ''
  const vmName = nameOf('vmui')

  // The hooks wait for a network and a VM on Incus: minutes, not the default 2. describe.configure does not
  // reach the hooks; setTimeout inside each hook does.
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(10 * 60_000)
    startLog('portal-ui-pages')
    useBrowser(browser)
    const { smallTier } = await envOf()
    const network = await runNetwork()
    networkId = network.id
    vmId = await createVm(vmName, smallTier, network.id)
    await waitVm('ui vm running', vmId, runs)
  })

  test.afterAll(async () => {
    test.setTimeout(10 * 60_000)
    await cleanUp([
      ['vm', async () => {
        if (vmId !== '') {
          await deleteVmAndWait(vmId)
        }
      }],
      // UI-29 and UI-33 switch the language; leave none picked, so the next spec starts from the default.
      ['language', async () => {
        const page = await pageOf('tenant')
        await page.evaluate(() => localStorage.removeItem('ovc-lang'))
      }],
      ['sessions', closeSessions],
    ])
  })

  // titan-ops features/vm/design.md#vm-page · OpenViCloud/titan-cloud-console:portal/src/pages/VmDetailPage.tsx
  test('UI-12 Manage opens the VM page with the facts the API holds, and its snapshots tab', async () => {
    const vm = await get('tenant', `/v1/tenant/vms/${vmId}`)
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/vms', { waitUntil: 'networkidle' })
    const row = page.getByRole('listitem').filter({ hasText: vmName })
    await row.getByRole('link', { name: 'Manage' }).click()
    await expect(page).toHaveURL(new RegExp(`/vms/${vmId}$`))
    await expect(page.getByRole('heading', { name: vmName })).toBeVisible()
    await expect(page.getByText(vm.ipAddress as string)).toBeVisible()
    await expect(page.getByTestId('vm-cost')).toContainText('₫')
    await page.getByRole('tab', { name: 'Snapshots' }).click()
    await expect(page.getByText(/no snapshots/i)).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-12-vm-page.png` })
    log(`UI-12 ${vmName} ip=${vm.ipAddress}`)
  })

  // titan-ops features/cloud-console/design.md#global-search · OpenViCloud/titan-cloud-console:portal/src/components/shell/GlobalSearch.tsx
  test('UI-13 the top-bar search finds the VM by name and opens its page', async () => {
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    const box = page.getByRole('combobox', { name: /search vms, networks and volumes/i })
    await box.fill(vmName)
    await page.getByRole('option', { name: new RegExp(vmName) }).click()
    await expect(page).toHaveURL(new RegExp(`/vms/${vmId}$`))
    await page.screenshot({ path: `${RESULTS}/UI-13-search.png` })
    log('UI-13 search → VM page')
  })

  // titan-ops features/vm/design.md#vm-page · titan-ops features/vm/user-stories.md#us-vm-connect ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConnectPanel.tsx (VmConnectPanel: a section named vmConnect.title; the CLI
  // row `openvicloud vm ssh <name>` with a Copy button named vmConnect.copyCli; the IPv6 row `ssh ubuntu@<address>` or, on a
  // network without a public /64, vmDetail.notEnabled with no Copy button) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmConnect). The run network has no public IPv6: the IPv6 row of a VM that has an
  // address is measured under the same ID in portal-ipv6.spec.ts, on UI-16's VM.
  test('UI-52 the Connect panel of the VM page shows the CLI command, copies it, and says Not enabled for public IPv6, in English then Vietnamese', async () => {
    const vm = await get('tenant', `/v1/tenant/vms/${vmId}`)
    const page = await pageOf('tenant')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: PORTAL })
    const words = {
      en: { title: 'Connect', cli: 'OpenViCloud CLI', ipv6: 'SSH over public IPv6', none: 'Not enabled', copyCli: 'Copy the CLI command', copied: 'Command copied', failed: 'Could not copy. Select the command and copy it yourself.' },
      vi: { title: 'Kết nối', cli: 'OpenViCloud CLI', ipv6: 'SSH qua IPv6 công khai', none: 'Chưa bật', copyCli: 'Sao chép câu lệnh CLI', copied: 'Đã sao chép câu lệnh', failed: 'Không sao chép được. Hãy chọn câu lệnh và tự sao chép.' },
    }
    for (const lang of ['en', 'vi'] as const) {
      const w = words[lang]
      await page.goto(PORTAL + `/vms/${vmId}`, { waitUntil: 'networkidle' })
      await page.evaluate((l) => localStorage.setItem('ovc-lang', l), lang)
      await page.reload({ waitUntil: 'networkidle' })
      const panel = page.getByRole('region', { name: w.title, exact: true })
      await expect(panel.getByText(w.cli, { exact: true })).toBeVisible()
      await expect(panel.getByText(`openvicloud vm ssh ${vmName}`, { exact: true })).toBeVisible()
      await expect(panel.getByText(w.ipv6, { exact: true })).toBeVisible()
      if (typeof vm.publicIpv6Address === 'string') {
        throw new Error(`UI-52 expects the run network without a public IPv6 address, the VM has ${vm.publicIpv6Address}`)
      }
      await expect(panel.getByText(w.none, { exact: true })).toBeVisible()
      await expect(panel.getByRole('button'), 'only the CLI row has a button').toHaveCount(1)
      await panel.getByRole('button', { name: w.copyCli, exact: true }).click()
      const toasts = page.locator('[data-sonner-toast]')
      const result = await Promise.race([
        toasts.filter({ hasText: w.copied }).first().waitFor({ timeout: 10_000 }).then(() => 'copied'),
        toasts.filter({ hasText: w.failed }).first().waitFor({ timeout: 10_000 }).then(() => 'failed'),
      ])
      if (result === 'copied') {
        const clip = await page.evaluate(() => navigator.clipboard.readText())
        expect(clip, 'the clipboard holds the CLI command').toBe(`openvicloud vm ssh ${vmName}`)
      }
      await page.screenshot({ path: `${RESULTS}/UI-52-${lang}-connect.png` })
      log(`UI-52 ${lang}: CLI row "openvicloud vm ssh ${vmName}", IPv6 row "${w.none}", copy ⇒ ${result}`)
      expect(result, 'Copy shows "Command copied" and the clipboard holds the command').toBe('copied')
    }
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
  })

  // titan-ops features/cloud-console/design.md#quota-card · OpenViCloud/titan-cloud-console:portal/src/lib/quota.ts (vmOccupiesQuota,
  // networkOccupiesQuota, volumeOccupiesQuota: every status but Deleting, Deleted, NotFound and Failed, so Attaching and
  // Detaching count; a VM or volume with restoredFromBackup never counts, titan-ops features/backup/design.md#restore-as-new-resource)
  // · OpenViCloud/titan-cloud-console:portal/src/components/QuotaCard.tsx (QuotaRow: `${used} / ${cap}`) ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs (OccupiesQuota: !RestoredFromBackup and the four statuses) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/Contracts/VmQueryResult.cs,
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Volume/Contracts/VolumeQueryResult.cs (RestoredFromBackup)
  test('UI-14 the quota card shows the caps the API returns and counts VMs, networks and volumes by status, leaving restored-from-backup VMs and volumes out', async () => {
    const tenant = await get('tenant', '/v1/tenant')
    const outside = new Set(['Deleting', 'Deleted', 'NotFound', 'Failed'])
    type Row = { status: string, restoredFromBackup?: boolean }
    const rowsOf = async (path: string) => await get('tenant', path) as Row[]
    const [vmRows, networkRows, volumeRows] = await Promise.all([rowsOf('/v1/tenant/vms'), rowsOf('/v1/tenant/networks'), rowsOf('/v1/tenant/volumes')])
    // A VM and a volume carry restoredFromBackup; one restored from a backup never counts, in any status.
    for (const [kind, rows] of [['vm', vmRows], ['volume', volumeRows]] as const) {
      expect(rows.every((r) => typeof r.restoredFromBackup === 'boolean'), `every ${kind} row carries restoredFromBackup`).toBe(true)
    }
    const occupies = (r: Row) => r.restoredFromBackup !== true && !outside.has(r.status)
    const vms = vmRows.filter(occupies).length
    const networks = networkRows.filter((r) => !outside.has(r.status)).length
    const volumes = volumeRows.filter(occupies).length
    const restoredVms = vmRows.filter((r) => r.restoredFromBackup === true && !outside.has(r.status)).length
    const restoredVolumes = volumeRows.filter((r) => r.restoredFromBackup === true && !outside.has(r.status)).length
    if (restoredVms + restoredVolumes === 0) {
      log('UI-14 no live restored-from-backup VM or volume on the tenant: the count leaving them out equals the count by status alone (BAK-35 shows the card with them)')
    }
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    const card = page.getByRole('region', { name: 'Quota' })
    const rowOf = (label: string) => card.locator('[data-quota-row]').filter({ hasText: label })
    await expect(rowOf('VMs')).toContainText(`${vms} / ${tenant.maxVms}`)
    await expect(rowOf('Networks')).toContainText(`${networks} / ${tenant.maxNetworks}`)
    await expect(rowOf('Volumes')).toContainText(`${volumes} / ${tenant.maxVolumes}`)
    await card.screenshot({ path: `${RESULTS}/UI-14-quota.png` })
    log(`UI-14 vms ${vms}/${tenant.maxVms} networks ${networks}/${tenant.maxNetworks} volumes ${volumes}/${tenant.maxVolumes} ipv6 cap ${tenant.maxPublicIpv6}; left out as restored: ${restoredVms} vm(s), ${restoredVolumes} volume(s)`)
  })

  // titan-ops features/vm/design.md#vm-page (tab Monitoring: 1h · 24h · 7d, 1h by default with aria-pressed; three cards CPU,
  // Memory, Disk; header the latest value) · titan-ops features/vm/design.md#vm-metrics ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/VmMetricsPanel.tsx (VmMetricsPanel, MetricCard: section aria-label = title) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/vmMetrics.ts (formatBytes, formatPercent: one decimal, locale) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts, OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts
  // (vmDetail.tabMonitoring, vmMetrics.cpu, memory, disk, usedOf, noData). CPU has a number once two samples follow
  // each other, so the case waits for a 1h point with CPU and memory first.
  test('UI-33 the Monitoring tab shows CPU, Memory and Disk with numbers, 24h asks for range=24h, and Vietnamese reads Giám sát', async () => {
    test.setTimeout(12 * 60_000)
    await pollUntil('UI-33 a 1h point with CPU and memory', () => get('tenant', `/v1/tenant/vms/${vmId}/metrics`),
      (m: any) => Array.isArray(m.points) && m.points.some((p: any) => p.cpuPercent !== null && p.memoryTotalBytes !== null),
      (m: any) => `points ${Array.isArray(m.points) ? m.points.length : '?'}`, 10 * 60_000, 20_000)
    const page = await pageOf('tenant')
    const asked: string[] = []
    page.on('request', (req) => {
      if (req.url().includes(`/v1/tenant/vms/${vmId}/metrics`)) asked.push(req.url())
    })
    const views = [
      { lang: 'en', tab: 'Monitoring', cpu: 'CPU', memory: 'Memory', disk: 'Disk', range1h: '1h', range24h: '24h', of: ' of ', decimal: '.' },
      { lang: 'vi', tab: 'Giám sát', cpu: 'CPU', memory: 'Bộ nhớ', disk: 'Ổ đĩa', range1h: '1 giờ', range24h: '24 giờ', of: ' trên ', decimal: ',' },
    ]
    for (const view of views) {
      await page.goto(PORTAL + `/vms/${vmId}`, { waitUntil: 'networkidle' })
      await page.evaluate((lang) => localStorage.setItem('ovc-lang', lang), view.lang)
      await page.reload({ waitUntil: 'networkidle' })
      await page.getByRole('tab', { name: view.tab }).click()
      await expect(page.getByText(/No data yet|Chưa có số liệu/)).toHaveCount(0)
      const card = (title: string) => page.getByRole('region', { name: title, exact: true })
      // The header value (MetricCard's first <p>), not the chart's axis ticks, which also read <n>%.
      const cpu = card(view.cpu).locator('p').first()
      await expect(cpu).toHaveText(/^\d+([.,]\d)?%$/)
      const cpuText = (await cpu.textContent()) ?? ''
      log(`UI-33 ${view.lang} ${view.cpu}: ${cpuText}`)
      if (/\d[.,]\d/.test(cpuText)) {
        expect(cpuText, `${view.lang} CPU decimal mark`).toMatch(view.lang === 'vi' ? /^\d+,\d%$/ : /^\d+\.\d%$/)
      } else {
        // formatPercent keeps at most one decimal (OpenViCloud/titan-cloud-console:portal/src/lib/vmMetrics.ts): a whole
        // percent has no mark to check, and the report names the case's mark as not seen.
        log(`UI-33 ${view.lang} CPU decimal mark not seen: ${cpuText} is a whole percent`)
      }
      for (const title of [view.memory, view.disk]) {
        const header = card(title).locator('p').first()
        await expect(header).toContainText(view.of)
        const text = (await header.textContent()) ?? ''
        log(`UI-33 ${view.lang} ${title}: ${text}`)
        if (/\d[.,]\d/.test(text)) {
          expect(text, `${view.lang} decimal mark`).toMatch(view.lang === 'vi' ? /\d,\d/ : /\d\.\d/)
        }
      }
      await expect(page.getByRole('button', { name: view.range1h, exact: true })).toHaveAttribute('aria-pressed', 'true')
      if (view.lang === 'en') {
        await page.getByRole('button', { name: view.range24h, exact: true }).click()
        await expect(page.getByRole('button', { name: view.range24h, exact: true })).toHaveAttribute('aria-pressed', 'true')
        await expect.poll(() => asked.some((u) => u.includes('range=24h'))).toBe(true)
      }
      await page.screenshot({ path: `${RESULTS}/UI-33-monitoring-${view.lang}.png` })
      log(`UI-33 ${view.lang}: tab ${view.tab}, three cards with numbers`)
    }
    expect(asked.some((u) => u.includes('range=24h')), 'a request with range=24h').toBe(true)
  })

  // titan-ops features/network/user-stories.md#us-p07 · titan-ops features/network/user-stories.md#us-p09
  // OpenViCloud/titan-cloud-console:portal/src/pages/NetworkListPage.tsx (NetworkListPage: row name, incusLabel badge, `cidr ?? '—'`,
  // `gateway ?? '—'`, clusterMap name · networks.createdOn(f.date(createdAt)); Delete disabled while attachedNetworkIds holds the
  // network, title deleteBlockedTitle) · OpenViCloud/titan-cloud-console:portal/src/lib/networkState.ts (incusLabel: status verbatim,
  // "Not found" for NotFound) · OpenViCloud/titan-cloud-console:portal/src/lib/vmState.ts (holdsItsNetwork: every status but Deleted,
  // NotFound, Failed) · OpenViCloud/titan-cloud-console:portal/src/lib/money.ts (formatDate) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (networks.removeVmsFirst, networks.createdOn, networks.listLabel, common.delete)
  test('UI-29 the run network row shows the API facts and holds Delete back while its VM lives, in English then Vietnamese', async () => {
    const network = await get('tenant', `/v1/tenant/networks/${networkId}`)
    // NetworkStatus: Creating, Deleting are in flight; the run network, long in use, must rest in one of the others.
    expect(['Creating', 'Deleting'], 'the run network rests, so its badge is the Incus word').not.toContain(network.status)
    // The plan row expects Created (OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Network/Enums/NetworkStatus.cs: one of the five Incus statuses).
    expect(network.status, 'the run network is Created').toBe('Created')
    const clusters = await get('anonymous', '/v1/clusters') as Array<{ id: string, name: string }>
    const clusterName = clusters.find((c) => c.id === network.clusterId)?.name
    expect(clusterName, `GET /v1/clusters lists ${network.clusterId}`).toBeTruthy()
    log(`UI-29 ${network.name} status=${network.status} cidr=${network.cidr} gateway=${network.gateway} cluster=${clusterName}`)

    const page = await pageOf('tenant')
    const deletes: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/v1/tenant/networks/')) deletes.push(req.url())
    })
    const views = [
      { lang: 'en', list: 'Networks', created: 'created', remove: 'Delete', blocked: 'Remove all VMs first' },
      { lang: 'vi', list: 'Mạng', created: 'tạo ngày', remove: 'Xoá', blocked: 'Xoá hết máy ảo trong mạng trước' },
    ]
    for (const view of views) {
      await page.goto(PORTAL + '/networks', { waitUntil: 'networkidle' })
      await page.evaluate((lang) => localStorage.setItem('ovc-lang', lang), view.lang)
      await page.reload({ waitUntil: 'networkidle' })
      // The date the portal prints, computed in the page so the browser's time zone applies to both sides.
      const date = await page.evaluate(([iso, lang]) => {
        const d = new Date(iso)
        if (lang === 'vi') {
          const two = (n: number) => String(n).padStart(2, '0')
          return `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}`
        }
        return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      }, [network.createdAt as string, view.lang])
      const row = page.getByRole('list', { name: view.list }).getByRole('listitem')
        .filter({ has: page.getByText(network.name, { exact: true }) })
      await expect(row).toHaveCount(1)
      // incusLabel: the status verbatim, "Not found" (space) only for NotFound.
      await expect(row.getByText(network.status === 'NotFound' ? 'Not found' : network.status, { exact: true })).toBeVisible()
      await expect(row.getByText('CIDR', { exact: true }).locator('xpath=following-sibling::p[1]')).toHaveText(network.cidr ?? '—')
      await expect(row.getByText('Gateway', { exact: true }).locator('xpath=following-sibling::p[1]')).toHaveText(network.gateway ?? '—')
      await expect(row.getByText(`${clusterName} · ${view.created} ${date}`, { exact: true })).toBeVisible()
      const deleteButton = row.getByRole('button', { name: view.remove, exact: true })
      await expect(deleteButton).toBeDisabled()
      await expect(deleteButton).toHaveAttribute('title', view.blocked)
      // A disabled button fires no click: forcing one proves nothing is sent and no confirm dialog opens.
      await deleteButton.click({ force: true })
      await page.waitForTimeout(500)
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-29-networks-${view.lang}.png` })
      log(`UI-29 ${view.lang}: row matches the API, Delete disabled with "${view.blocked}"`)
    }
    expect(deletes, 'no DELETE /v1/tenant/networks/… from the page').toEqual([])
  })
})
