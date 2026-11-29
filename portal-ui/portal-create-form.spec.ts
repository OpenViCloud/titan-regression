import { test, expect, type Locator, type Page } from '@playwright/test'
import { generateKeyPairSync } from 'node:crypto'
import { PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, call, expectStatus, get, log, newKey, startLog } from './api'
import { envOf, nameOf, networkUsable, runNetwork } from './fixtures'
import { VM_FORM_EN, VM_FORM_VI, chooseLocation, chooseTemplate } from './vm-form'

// Cases UI-46..UI-49 of plan.md: the Create VM form's location line, template picker, size picker and SSH key list
// (titan-ops features/vm/design.md#vm-create-form). Nothing is created: every case closes the form, and UI-49 holds its
// create request in the browser. A part of a row the environment has no scene for is logged NOT COVERED. UI-46 and UI-49
// may create the run network (runNetwork) for the two-network scene; UI-49 measures "a tenant with no key" on beta-user
// once the two keys it made are deleted, and logs NOT COVERED when beta-user still holds keys of its own.

type Cluster = { id: string, name: string }
type Network = { id: string, name: string, clusterId: string, status: string }
type Template = { id: string, name: string, description?: string | null, os: string }
type Offering = { id: string, name: string, vcpu: number, memoryMb: number, pricePerHour: number }

// Mirrors OpenViCloud/titan-cloud-console:portal/src/lib/money.ts formatRate for VND: the rate with up to six decimals in
// the page language's number format, then ' ₫' (NUMBER_LOCALE: en-US, vi-VN).
function rateOf(price: number, locale: string): string {
  return `${price.toLocaleString(locale, { maximumFractionDigits: 6 })} ₫`
}

// Mirrors OpenViCloud/titan-cloud-console:portal/src/lib/templateFamily.ts templateFamily: the part of os before '/'.
function familyOf(os: string): string {
  return os.split('/')[0]
}

// A fresh OpenSSH ed25519 public key: POST /v1/tenant/ssh-keys parses the key. The same construction as
// portal-ui/portal-vm-console.spec.ts ed25519PublicKey.
function ed25519PublicKey(comment: string): string {
  const { publicKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const raw = der.subarray(der.length - 32)
  const chunk = (buf: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(buf.length, 0)
    return Buffer.concat([len, buf])
  }
  const blob = Buffer.concat([chunk(Buffer.from('ssh-ed25519')), chunk(raw)])
  return `ssh-ed25519 ${blob.toString('base64')} ${comment}`
}

async function openForm(page: Page, lang: 'en' | 'vi'): Promise<Locator> {
  await page.goto(PORTAL + '/vms', { waitUntil: 'networkidle' })
  await page.evaluate((l) => localStorage.setItem('ovc-lang', l), lang)
  await page.reload({ waitUntil: 'networkidle' })
  const words = lang === 'en' ? VM_FORM_EN : VM_FORM_VI
  await page.getByRole('button', { name: words.submit, exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: lang === 'en' ? 'Create Virtual Machine' : 'Tạo máy ảo' })).toBeVisible()
  return dialog
}

async function closeForm(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

async function usableNetworksOf(clusterId: string): Promise<Network[]> {
  const rows = await get('tenant', '/v1/tenant/networks') as Network[]
  return rows.filter((n) => networkUsable(n) && n.clusterId === clusterId)
}

test.describe.serial('portal-ui: the Create VM form', () => {
  test.describe.configure({ timeout: 15 * 60_000 })

  let posted = 0

  test.beforeAll(async ({ browser }) => {
    startLog('portal-create-form')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    const page = await pageOf('tenant')
    await page.evaluate(() => localStorage.removeItem('ovc-lang'))
    await closeSessions()
  })

  // titan-ops features/vm/design.md#vm-create-form · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx
  // (locationKnown, showLocationSelects, locationOpen: the line stands for both selects once both are chosen; a tenant with one
  // cluster has it chosen, a cluster with one usable network has it chosen; picking in a select keeps them open) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vmCreate.changeLocation) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/networkState.ts (isUsableNetwork: status Created)
  test('UI-46 one cluster and one network show as a line with Change; two networks open the selects, and picking one shows the line', async () => {
    const clusters = await get('tenant', '/v1/clusters') as Cluster[]
    log(`UI-46 clusters ${clusters.map((c) => `${c.id}:${c.name}`).join(' ')}`)
    const page = await pageOf('tenant')
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/v1/tenant/vms')) posted += 1
    })
    if (clusters.length !== 1) {
      await openForm(page, 'en')
      await page.screenshot({ path: `${RESULTS}/UI-46-not-one-cluster.png` })
      await closeForm(page)
      log(`UI-46 NOT COVERED (both parts): the tenant sees ${clusters.length} clusters, not one`)
      return
    }
    const cluster = clusters[0]
    const cbCluster = (d: Locator) => d.getByRole('combobox', { name: VM_FORM_EN.cluster, exact: true })
    const cbNetwork = (d: Locator) => d.getByRole('combobox', { name: VM_FORM_EN.network, exact: true })
    const change = (d: Locator) => d.getByRole('button', { name: VM_FORM_EN.change, exact: true })

    let usable = await usableNetworksOf(cluster.id)
    log(`UI-46 usable networks before: ${usable.map((n) => n.name).join(', ')}`)
    if (usable.length === 1) {
      const dialog = await openForm(page, 'en')
      await expect(dialog.getByText(`${cluster.name} · ${usable[0].name}`, { exact: true })).toBeVisible()
      await expect(change(dialog)).toHaveAttribute('aria-expanded', 'false')
      await expect(cbCluster(dialog)).toHaveCount(0)
      await expect(cbNetwork(dialog)).toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-46-one-network-line.png` })
      await change(dialog).click()
      await expect(change(dialog)).toHaveAttribute('aria-expanded', 'true')
      await expect(cbCluster(dialog)).toHaveValue(cluster.id)
      await expect(cbNetwork(dialog)).toHaveValue(usable[0].id)
      await page.screenshot({ path: `${RESULTS}/UI-46-change-open.png` })
      await change(dialog).click()
      await expect(change(dialog)).toHaveAttribute('aria-expanded', 'false')
      await expect(cbCluster(dialog)).toHaveCount(0)
      await expect(cbNetwork(dialog)).toHaveCount(0)
      await closeForm(page)
      log(`UI-46 one network: line "${cluster.name} · ${usable[0].name}", Change false → true (selects ${cluster.id}, ${usable[0].id}) → false`)
    } else {
      log(`UI-46 one-network part NOT COVERED: the cluster has ${usable.length} usable networks`)
    }

    if (usable.length < 2) {
      await runNetwork()
      usable = await usableNetworksOf(cluster.id)
    }
    log(`UI-46 usable networks for the two-network part: ${usable.map((n) => n.name).join(', ')}`)
    if (usable.length < 2) {
      log(`UI-46 two-network part NOT COVERED: the cluster has ${usable.length} usable networks`)
    } else {
      const dialog = await openForm(page, 'en')
      await expect(cbCluster(dialog)).toBeVisible()
      await expect(cbNetwork(dialog)).toBeVisible()
      await expect(change(dialog)).toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-46-two-networks-open.png` })
      const picked = usable[usable.length - 1]
      await cbNetwork(dialog).selectOption(picked.id)
      await expect(dialog.getByText(`${cluster.name} · ${picked.name}`, { exact: true })).toBeVisible()
      await expect(change(dialog)).toHaveAttribute('aria-expanded', 'true')
      await expect(cbCluster(dialog)).toBeVisible()
      await expect(cbNetwork(dialog)).toHaveValue(picked.id)
      await page.screenshot({ path: `${RESULTS}/UI-46-two-networks-picked.png` })
      await closeForm(page)
      log(`UI-46 two networks: selects open, no line; picked ${picked.name} → line, Change true, selects still open`)
    }
    expect(posted, 'no POST /v1/tenant/vms').toBe(0)
  })

  // titan-ops features/vm/design.md#vm-create-form · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmTemplatePicker.tsx
  // (groupByFamily, SEARCH_ABOVE = 6, the family with the most templates opened first, matches: name or description) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/templateFamily.ts (templateFamily) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (a cluster's only template is chosen)
  test('UI-47 the template picker: one radio per template with name and description; families and search only when there is something to narrow', async () => {
    const { clusterId } = await envOf()
    const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Template[]
    log(`UI-47 templates of ${clusterId}: ${templates.map((t) => `${t.name}(${t.os})`).join(', ')}`)
    const page = await pageOf('tenant')
    const dialog = await openForm(page, 'en')
    const group = dialog.getByRole('radiogroup', { name: VM_FORM_EN.template, exact: true })
    await expect(group).toBeVisible()
    const families = [...new Set(templates.map((t) => familyOf(t.os)))]
    const familyButtons = dialog.locator('button[aria-pressed]')
    if (families.length >= 2) {
      await expect(familyButtons).toHaveCount(families.length)
      const counts = families.map((f) => ({ f, n: templates.filter((t) => familyOf(t.os) === f).length }))
      const biggest = Math.max(...counts.map((c) => c.n))
      const pressed = dialog.locator('button[aria-pressed="true"]')
      await expect(pressed).toHaveCount(1)
      const pressedText = (await pressed.textContent()) ?? ''
      log(`UI-47 families ${counts.map((c) => `${c.f}:${c.n}`).join(' ')}; open first: "${pressedText}"`)
      // The button reads "<label> <count>": its last number is the family's count.
      const countOf = (text: string) => Number((text.trim().match(/(\d+)$/) || [])[1])
      expect(countOf(pressedText), 'the family with the most templates opens first').toBe(biggest)
      const shownIdsNow = () => group.locator('input[type="radio"]').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))
      const openFamily = templates.filter((t) => counts.find((c) => c.n === biggest)!.f === familyOf(t.os))
      const openIds = await shownIdsNow()
      for (const template of templates.filter((t) => openIds.includes(t.id))) {
        const row = group.locator(`label:has(input[type="radio"][value="${template.id}"])`)
        await expect(row).toContainText(template.name)
        if (template.description) {
          await expect(row).toContainText(template.description)
        }
      }
      expect(openIds.length, 'the open family shows all its templates').toBe(openFamily.length)
      const other = dialog.locator('button[aria-pressed="false"]').first()
      const otherText = (await other.textContent()) ?? ''
      await other.click()
      await expect(other).toHaveAttribute('aria-pressed', 'true')
      const shownIds = await shownIdsNow()
      const shownFamilies = new Set(templates.filter((t) => shownIds.includes(t.id)).map((t) => familyOf(t.os)))
      expect(shownFamilies.size, 'only the picked family shows').toBe(1)
      const picked = [...shownFamilies][0]
      expect(shownIds.sort(), 'exactly the picked family').toEqual(templates.filter((t) => familyOf(t.os) === picked).map((t) => t.id).sort())
      expect(countOf(otherText), 'the family button counts its templates').toBe(shownIds.length)
      await page.screenshot({ path: `${RESULTS}/UI-47-families.png` })
    } else {
      await expect(familyButtons).toHaveCount(0)
      log(`UI-47 family column part NOT COVERED: the cluster lists ${families.length} family (${families.join(', ')})`)
      for (const template of templates) {
        const radio = group.locator(`input[type="radio"][value="${template.id}"]`)
        await expect(radio).toHaveCount(1)
        const row = group.locator(`label:has(input[type="radio"][value="${template.id}"])`)
        await expect(row).toContainText(template.name)
        if (template.description) {
          await expect(row).toContainText(template.description)
        }
      }
    }
    if (templates.length === 1) {
      await expect(group.locator(`input[type="radio"][value="${templates[0].id}"]`)).toBeChecked()
      log(`UI-47 one template: ${templates[0].name} checked`)
    }
    const search = dialog.getByRole('searchbox', { name: 'Search templates' })
    if (templates.length > 6) {
      await expect(search).toBeVisible()
      const needle = templates[0].name.slice(0, Math.min(5, templates[0].name.length))
      await search.fill(needle)
      const want = templates.filter((t) => t.name.toLowerCase().includes(needle.toLowerCase()) || (t.description ?? '').toLowerCase().includes(needle.toLowerCase()))
      await expect(group.locator('input[type="radio"]')).toHaveCount(want.length)
      log(`UI-47 search "${needle}": ${want.length} of ${templates.length}`)
    } else {
      await expect(search).toHaveCount(0)
      log(`UI-47 search part NOT COVERED: ${templates.length} templates (≤ 6), and no search box, as the row says`)
    }
    await page.screenshot({ path: `${RESULTS}/UI-47-templates.png` })
    await closeForm(page)
  })

  // titan-ops features/vm/design.md#vm-create-form · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmSizePicker.tsx
  // (one row per offering, none picked) · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (summary:
  // template, size, rate per hour, joined by ' · ', in the footer role=status outside the scrolling body) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts, vi.ts (vmCreate.size, sizeVcpu, sizeMemory, perHour)
  test('UI-48 the size picker: one row per offering with vCPU, RAM and hourly price in English and Vietnamese; the footer shows the choice', async () => {
    const { clusterId, templateId } = await envOf()
    const offerings = await get('anonymous', '/v1/vm-offerings') as Offering[]
    const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Template[]
    log(`UI-48 offerings ${offerings.map((o) => `${o.id}:${o.name}:${o.vcpu}:${o.memoryMb}:${o.pricePerHour}`).join(' ')}`)
    const page = await pageOf('tenant')
    for (const view of [{ lang: 'en' as const, words: VM_FORM_EN, locale: 'en-US', hour: '/hour' }, { lang: 'vi' as const, words: VM_FORM_VI, locale: 'vi-VN', hour: '/giờ' }]) {
      const dialog = await openForm(page, view.lang)
      const group = dialog.getByRole('radiogroup', { name: view.words.size, exact: true })
      await expect(group.locator('input[type="radio"]')).toHaveCount(offerings.length)
      for (const offering of offerings) {
        const radio = group.locator(`input[type="radio"][value="${offering.id}"]`)
        const row = group.locator(`label:has(input[type="radio"][value="${offering.id}"])`)
        await expect(row).toContainText(offering.name)
        await expect(row).toContainText(`${offering.vcpu} vCPU`)
        await expect(row).toContainText(`${offering.memoryMb / 1024} GB RAM`)
        await expect(row).toContainText(`${rateOf(offering.pricePerHour, view.locale)}${view.hour}`)
        await expect(radio).not.toBeChecked()
      }
      const status = dialog.getByRole('status')
      expect((await status.textContent()) ?? '', 'no price in the footer before a size').not.toContain(view.hour)
      if (view.lang === 'en') {
        await page.screenshot({ path: `${RESULTS}/UI-48-sizes-en.png` })
        let template = templates.find((t) => t.id === templateId)!
        if (templates.length === 1) {
          template = templates[0]
        } else {
          await chooseTemplate(dialog, view.words, templateId)
        }
        const first = offerings[0]
        await group.locator(`input[type="radio"][value="${first.id}"]`).check()
        await expect(status).toHaveText(`${template.name} · ${first.name} · ${rateOf(first.pricePerHour, view.locale)}${view.hour}`)
        // The body scrolls inside the dialog; the footer stays where it is.
        await dialog.locator('form > div.overflow-y-auto').evaluate((el) => { el.scrollTop = el.scrollHeight })
        const box = await status.boundingBox()
        const viewport = page.viewportSize()!
        expect(box, 'footer box').not.toBeNull()
        expect(box!.y >= 0 && box!.y + box!.height <= viewport.height, `footer in view (${JSON.stringify(box)}, viewport ${viewport.height})`).toBe(true)
        await page.screenshot({ path: `${RESULTS}/UI-48-footer-en.png` })
        log(`UI-48 en: footer "${await status.textContent()}" at y=${Math.round(box!.y)} of ${viewport.height}`)
      } else {
        await page.screenshot({ path: `${RESULTS}/UI-48-sizes-vi.png` })
        log('UI-48 vi: every row in vi-VN with /giờ, none picked')
      }
      await closeForm(page)
    }
    expect(posted, 'no POST /v1/tenant/vms').toBe(0)
  })

  // titan-ops features/vm/design.md#vm-create-form · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx
  // (sshListOpen: the list renders only while open; sshKeysPicked; with no key, the noSshKeys sentence and a Link to /ssh-keys) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vmCreate.sshKeysNonePicked, sshKeysPicked, sshKeysHint, noSshKeysBefore,
  // noSshKeysLink, noSshKeysAfter) · titan-ops features/vm/design.md#vm-create-flow (body sshKeyIds)
  test('UI-49 the SSH key list: closed with "None picked", open lists the keys, two picked go in sshKeyIds; no key shows the link to SSH keys', async () => {
    const { clusterId, templateId } = await envOf()
    const offerings = await get('anonymous', '/v1/vm-offerings') as Offering[]
    const network = await runNetwork()
    const mine: string[] = []
    const page = await pageOf('tenant')
    let held: any = null
    try {
    for (const n of [1, 2]) {
      const name = nameOf(`uikey${n}`)
      const reply = await call('tenant', 'POST', '/v1/tenant/ssh-keys', { name, publicKey: ed25519PublicKey(name) }, newKey())
      expectStatus(reply, 201)
      const keys = await get('tenant', '/v1/tenant/ssh-keys') as Array<{ id: string, name: string }>
      mine.push(keys.find((k) => k.name === name)!.id)
    }
    await page.route('**/v1/tenant/vms', async (route) => {
      if (route.request().method() === 'POST') {
        held = route.request().postDataJSON()
        await route.abort()
        return
      }
      await route.continue()
    })
      const keys = await get('tenant', '/v1/tenant/ssh-keys') as Array<{ id: string, name: string, fingerprint: string }>
      log(`UI-49 beta-user keys: ${keys.length} (${mine.length} made by this case)`)
      const dialog = await openForm(page, 'en')
      await dialog.getByPlaceholder('e.g. web-server-01').fill(nameOf('vmui49'))
      await chooseLocation(dialog, VM_FORM_EN, clusterId, network.id)
      await chooseTemplate(dialog, VM_FORM_EN, templateId)
      await dialog.getByRole('radiogroup', { name: VM_FORM_EN.size, exact: true }).locator(`input[type="radio"][value="${offerings[0].id}"]`).check()
      const button = dialog.locator('#vm-ssh-keys-button')
      await expect(button).toHaveText('None picked')
      await expect(button).toHaveAttribute('aria-expanded', 'false')
      await expect(dialog.locator('#vm-ssh-keys-list input[type="checkbox"]')).toHaveCount(0)
      await button.click()
      await expect(button).toHaveAttribute('aria-expanded', 'true')
      const list = dialog.locator('#vm-ssh-keys-list')
      await expect(list.locator('input[type="checkbox"]')).toHaveCount(keys.length)
      for (const key of keys) {
        await expect(list.locator(`label[for="ssh-key-${key.id}"]`)).toContainText(key.name)
        await expect(list.locator(`label[for="ssh-key-${key.id}"]`)).toContainText(key.fingerprint)
      }
      await expect(list).toContainText('Picked keys are added for the user ubuntu.')
      for (const id of mine) {
        await list.locator(`#ssh-key-${id}`).check()
      }
      await expect(button).toHaveText('2 picked')
      await page.screenshot({ path: `${RESULTS}/UI-49-two-picked.png` })
      await dialog.getByRole('button', { name: 'Create VM', exact: true }).click()
      await expect.poll(() => held, { timeout: 10_000 }).not.toBeNull()
      expect([...held.sshKeyIds].sort(), 'sshKeyIds of the held body').toEqual([...mine].sort())
      log(`UI-49 held body sshKeyIds ${JSON.stringify(held.sshKeyIds)}`)
      await closeForm(page)
    } finally {
      await page.unroute('**/v1/tenant/vms')
      for (const id of mine) {
        expectStatus(await call('tenant', 'DELETE', `/v1/tenant/ssh-keys/${id}`), 204)
      }
    }
    const left = await get('tenant', '/v1/tenant/ssh-keys') as unknown[]
    if (left.length === 0) {
      const dialog = await openForm(page, 'en')
      await expect(dialog.getByText('No SSH keys saved. Add one if you want to log in with SSH.')).toBeVisible()
      await expect(dialog.getByRole('link', { name: 'Add one' })).toHaveAttribute('href', '/ssh-keys')
      await expect(dialog.locator('#vm-ssh-keys-button')).toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-49-no-keys.png` })
      await closeForm(page)
      log('UI-49 no key: the sentence and the Add one link to /ssh-keys, no button')
    } else {
      log(`UI-49 no-key part NOT COVERED: beta-user still holds ${left.length} key(s) it did not make here`)
    }
    const vms = await get('tenant', '/v1/tenant/vms') as Array<{ name: string }>
    expect(vms.some((v) => v.name === nameOf('vmui49')), 'the held create made no VM').toBe(false)
  })
})
