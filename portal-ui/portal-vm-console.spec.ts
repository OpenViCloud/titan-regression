import { test, expect, type Locator, type Page, type Route } from '@playwright/test'
import { generateKeyPairSync } from 'node:crypto'
import { PORTAL, closeSessions, pageOf, useBrowser } from './auth'
import { RESULTS, bodyOf, call, expectStatus, get, log, newKey, sleep, startLog } from './api'
import { cleanUp } from './clean-up'
import { RUN, envOf, nameOf, runNetwork, runs, waitVm } from './fixtures'
import { untilSshAnswers } from './ssh'
import { chooseLocation, chooseTemplateAndSize } from './vm-form'

// Cases UI-35..UI-40, UI-42, UI-44 and UI-53..UI-57 of plan.md: the console password, stop timeout and cloud-init user data fields of the Create VM
// form and its three sections at 375px and 1440px, the network the form chooses by itself, the Console tab of the VM page, its Stop timeout panel and its Add SSH key dialog. One VM, made through the form by
// UI-35, is the subject of UI-36, UI-38, UI-39 (its user data read back) and UI-40; UI-37 sends no create; UI-44 makes and deletes one of its own. UI-36 opens console sessions of the tenant: they count toward its five SSH and console
// sessions, so this file does not run beside a job that counts them (CLAUDE.md, shared data between lanes).

// The words of the form in each language (OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
// OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts: vms.create, vmCreate.title, namePlaceholder, cluster, network, template,
// size, changeLocation, consolePassword, stopTimeout, userData, submit, stopTimeoutRange, userDataTooLarge, access,
// accessHint, advanced). Stop timeout and user data sit under Advanced, closed until opened (titan-ops features/vm/design.md#vm-create-form).
type FormWords = {
  lang: 'en' | 'vi'
  open: string
  title: string
  namePlaceholder: string
  cluster: string
  network: string
  template: string
  size: string
  change: string
  consolePassword: string
  stopTimeout: string
  userData: string
  submit: string
  stopTimeoutRange: string
  userDataTooLarge32770: string
  access: string
  accessHint: string
  advanced: string
}

const FORM: Record<'en' | 'vi', FormWords> = {
  en: {
    lang: 'en',
    open: 'Create VM',
    title: 'Create Virtual Machine',
    namePlaceholder: 'e.g. web-server-01',
    cluster: 'Cluster',
    network: 'Network',
    template: 'Template',
    size: 'Size',
    change: 'Change',
    consolePassword: 'Console password',
    stopTimeout: 'Stop timeout (seconds)',
    userData: 'Cloud-init user data',
    submit: 'Create VM',
    stopTimeoutRange: 'The stop timeout must be a whole number of seconds from 30 to 1800.',
    userDataTooLarge32770: 'Cloud-init user data is 32770 bytes; the limit is 32768.',
    access: 'Access (optional)',
    accessHint: 'Without an SSH key, use the Console tab, which opens a shell on the running VM, or add a key later on the VM page.',
    advanced: 'Advanced',
  },
  vi: {
    lang: 'vi',
    open: 'Tạo VM',
    title: 'Tạo máy ảo',
    namePlaceholder: 'ví dụ: web-server-01',
    cluster: 'Cluster',
    network: 'Mạng',
    template: 'Template',
    size: 'Cấu hình',
    change: 'Đổi',
    consolePassword: 'Mật khẩu console',
    stopTimeout: 'Thời gian dừng (giây)',
    userData: 'Cloud-init user data',
    submit: 'Tạo VM',
    stopTimeoutRange: 'Thời gian dừng phải là số giây nguyên, từ 30 đến 1800.',
    userDataTooLarge32770: 'Cloud-init user data dài 32770 byte, vượt giới hạn 32768.',
    access: 'Truy cập (không bắt buộc)',
    accessHint: 'Không có SSH key thì dùng tab Console, nơi mở shell trên VM đang chạy, hoặc thêm key sau ở trang VM.',
    advanced: 'Nâng cao',
  },
}

// The choices every form below makes. The template is an Ubuntu one: UI-36 logs in as ubuntu, the user the console
// password is set for (titan-ops features/vm/design.md#console-password), and the first template of the cluster is not
// always Ubuntu (the list is sorted by name, titan-ops features/catalog/design.md#template-customer-read).
type Choices = { clusterId: string, networkId: string, templateId: string, tier: string }

async function choicesOf(): Promise<Choices> {
  const { clusterId, smallTier } = await envOf()
  const network = await runNetwork()
  const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Array<{ id: string, name: string, os: string }>
  const ubuntu = templates.find((t) => /ubuntu/i.test(t.name) || /ubuntu/i.test(t.os))
  expect(ubuntu, `cluster ${clusterId} lists an Ubuntu template: ${templates.map((t) => t.name).join(', ')}`).toBeDefined()
  log(`form choices cluster=${clusterId} network=${network.id} template=${ubuntu!.id} (${ubuntu!.name}) tier=${smallTier}`)
  return { clusterId, networkId: network.id, templateId: ubuntu!.id, tier: smallTier }
}

async function useLanguage(page: Page, path: string, lang: 'en' | 'vi'): Promise<void> {
  await page.goto(PORTAL + path, { waitUntil: 'networkidle' })
  await page.evaluate((l) => localStorage.setItem('ovc-lang', l), lang)
  await page.reload({ waitUntil: 'networkidle' })
}

// Opens the form on /vms and makes every choice; the console password and stop timeout are left to the case.
async function openFilledForm(page: Page, words: FormWords, name: string, choices: Choices) {
  await useLanguage(page, '/vms', words.lang)
  await page.getByRole('button', { name: words.open, exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: words.title })).toBeVisible()
  await dialog.getByPlaceholder(words.namePlaceholder).fill(name)
  await chooseLocation(dialog, words, choices.clusterId, choices.networkId)
  await chooseTemplateAndSize(dialog, words, choices.templateId, choices.tier)
  return dialog
}

// The Advanced button: its name starts with words.advanced and goes on with the summary of what it holds.
function advancedOf(dialog: Locator, words: FormWords): Locator {
  return dialog.getByRole('button', { name: new RegExp(`^${words.advanced}`) })
}

// Opens Advanced, closed when the form opens; its fields are not on the page until then.
async function openAdvanced(dialog: Locator, words: FormWords): Promise<void> {
  const advanced = advancedOf(dialog, words)
  await expect(advanced).toHaveAttribute('aria-expanded', 'false')
  await expect(dialog.getByLabel(words.stopTimeout, { exact: true })).toHaveCount(0)
  await advanced.click()
  await expect(advanced).toHaveAttribute('aria-expanded', 'true')
}

// Every POST /v1/tenant/vms of the page while held: counted, then aborted, so a form that wrongly sends one makes no VM.
// GET of the same path (the list) goes through.
async function holdCreates(page: Page): Promise<{ posted: string[], release: () => Promise<void> }> {
  const posted: string[] = []
  const isCreate = (url: URL) => url.pathname === '/v1/tenant/vms'
  const handler = async (route: Route) => {
    if (route.request().method() === 'POST') {
      posted.push(route.request().url())
      await route.abort()
      return
    }
    await route.continue()
  }
  await page.route(isCreate, handler)
  return { posted, release: () => page.unroute(isCreate, handler) }
}

// A fresh OpenSSH ed25519 public key: POST /v1/tenant/ssh-keys parses the key, so random bytes would be refused.
// The same construction as contract/contract-spec.spec.ts ed25519PublicKey.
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

// The words of the Add SSH key dialog and of the feed rows it leads to (OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
// OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts: vmKeyAddition.addKey, dialogTitle, dialogDescription, submit, adding,
// added, restartNeeded; activityActions.vmAddKeysRequested, vmKeysAdded). The badge shows the API's status, English in both.
const ADD_KEY = {
  en: {
    lang: 'en' as const,
    addKey: 'Add SSH key',
    title: 'Add an SSH key',
    description: 'Pick 1 to 10 saved SSH keys to add to this running VM.',
    submit: 'Add',
    adding: 'Adding the key to the VM…',
    added: 'Key added',
    restartNeeded: 'The key takes effect once you stop the VM and start it again.',
    feedRequested: 'Requested SSH key addition',
    feedAdded: 'Added SSH key',
  },
  vi: {
    lang: 'vi' as const,
    addKey: 'Thêm SSH key',
    title: 'Thêm SSH key',
    description: 'Chọn 1 đến 10 SSH key đã lưu để thêm vào VM đang chạy này.',
    submit: 'Thêm',
    adding: 'Đang thêm key vào VM…',
    added: 'Đã thêm key',
    restartNeeded: 'Key có hiệu lực sau khi bạn Tắt VM rồi Bật lại.',
    feedRequested: 'Yêu cầu thêm SSH key vào VM',
    feedAdded: 'Đã thêm SSH key',
  },
}

// A delete while the create still waits is refused (VM_INVALID_STATUS, titan-ops features/vm/design.md#requests-follow-incus),
// so wait past Creating first.
async function deleteVmAndWait(id: string): Promise<void> {
  const vm = await waitVm(`cleanup: vm ${id} out of Creating`, id, (v) => v.status !== 'Creating')
  if (vm.status === 'Deleted') {
    return
  }
  expectStatus(await call('tenant', 'DELETE', `/v1/tenant/vms/${id}`), 202)
  await waitVm('cleanup: vm deleted', id, (v) => v.status === 'Deleted')
}

// A VM of this run by one of these names that a case did not record (a create the form sent unexpectedly).
async function deleteStrays(names: string[], known: string[]): Promise<void> {
  const rows = await get('tenant', '/v1/tenant/vms') as Array<{ id: string, name: string, status: string }>
  for (const row of rows) {
    if (names.includes(row.name) && !known.includes(row.id) && row.status !== 'Deleted') {
      log(`cleanup: stray ${row.name} ${row.id}`)
      await deleteVmAndWait(row.id)
    }
  }
}

async function until(seen: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (seen()) {
      return true
    }
    await sleep(500)
  }
  return seen()
}

// ---------------------------------------------------------------------------------------------------------------
// UI-37: the stop timeout field of the form. No VM: every create the form sends is aborted and counted.
// ---------------------------------------------------------------------------------------------------------------

test.describe.serial('portal-ui vm form: stop timeout and sections', () => {
  test.describe.configure({ timeout: 10 * 60_000 })

  const nameSt = nameOf('vmuist')

  test.beforeAll(async ({ browser }) => {
    startLog('portal-ui-vm-form')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    test.setTimeout(10 * 60_000)
    await cleanUp([
      ['stray vm', () => deleteStrays([nameSt], [])],
      ['language', async () => {
        const page = await pageOf('tenant')
        await page.evaluate(() => localStorage.removeItem('ovc-lang'))
      }],
      ['sessions', closeSessions],
    ])
  })

  // titan-ops features/vm/design.md#vm-stop-timeout · titan-ops features/vm/design.md#vm-portal (VmCreateModal: the field filled
  // with 120; not a whole number of seconds 30–1800 ⇒ the message, nothing sent) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (validate: parseStopTimeout(stopTimeout) === null ⇒
  // vmCreate.stopTimeoutRange, before the four choices) · OpenViCloud/titan-cloud-console:portal/src/lib/vmStopTimeout.ts
  // (STOP_TIMEOUT_DEFAULT 120, parseStopTimeout: /^\d+$/ and 30..1800) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmCreate.stopTimeout, vmCreate.stopTimeoutRange)
  test('UI-37 the Stop timeout field, under Advanced, starts at 120; 29 and abc show the 30 to 1800 message and send no create, in English then Vietnamese', async () => {
    const choices = await choicesOf()
    const page = await pageOf('tenant')
    const held = await holdCreates(page)
    try {
      for (const words of [FORM.en, FORM.vi]) {
        const dialog = await openFilledForm(page, words, nameSt, choices)
        await openAdvanced(dialog, words)
        const field = dialog.getByLabel(words.stopTimeout, { exact: true })
        await expect(field).toHaveValue('120')
        for (const typed of ['29', 'abc']) {
          await field.fill(typed)
          await dialog.getByRole('button', { name: words.submit, exact: true }).click()
          await expect(dialog.getByText(words.stopTimeoutRange, { exact: true })).toBeVisible()
          await page.waitForTimeout(500) // a wrongly-sent request gets a moment to show before its absence is asserted
          expect(held.posted, `${words.lang} ${typed}: no POST /v1/tenant/vms`).toEqual([])
          await expect(dialog).toBeVisible()
          await page.screenshot({ path: `${RESULTS}/UI-37-${words.lang}-${typed}.png` })
          log(`UI-37 ${words.lang} ${typed}: "${words.stopTimeoutRange}", no POST`)
        }
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
      }
    } finally {
      await held.release()
    }
  })

  // titan-ops features/vm/design.md#vm-create-form (the choices, then Access (optional) open with its hint, then Advanced
  // closed; only the form body scrolls when the dialog is taller than the screen) · titan-ops features/cloud-console/design.md#portal-shell
  // (nothing scrolls sideways at 375px) · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (advancedOpen,
  // max-h on DialogContent, overflow-y-auto on the form body) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmCreate.access, accessHint, advanced). Nothing is sent: no create.
  test('UI-42 the Create VM form at 375px and 1440px: the choices, then Access (optional) with its hint, then Advanced closed; the Create VM in view without scrolling, nothing scrolls sideways; Vietnamese at 375px', async () => {
    const page = await pageOf('tenant')
    const held = await holdCreates(page)
    try {
      for (const { words, width, height } of [
        { words: FORM.en, width: 375, height: 812 },
        { words: FORM.en, width: 1440, height: 900 },
        { words: FORM.vi, width: 375, height: 812 },
      ]) {
        const at = `${width}-${words.lang}`
        await page.setViewportSize({ width, height })
        await useLanguage(page, '/vms', words.lang)
        await page.getByRole('button', { name: words.open, exact: true }).click()
        const dialog = page.getByRole('dialog')
        await expect(dialog.getByRole('heading', { name: words.title })).toBeVisible()

        const access = dialog.getByRole('group', { name: words.access })
        await expect(access).toBeVisible()
        await expect(access.getByText(words.accessHint, { exact: true })).toBeVisible()
        await expect(dialog.locator('input[type=password]'), `${at}: no password field`).toHaveCount(0)
        await expect(dialog.getByText(words.consolePassword), `${at}: no console password label`).toHaveCount(0)
        const size = await dialog.getByRole('radiogroup', { name: words.size, exact: true }).boundingBox()
        const group = await access.boundingBox()
        expect(size !== null && group !== null && size.y < group.y, `${at}: Size above Access`).toBe(true)
        await expect(advancedOf(dialog, words)).toHaveAttribute('aria-expanded', 'false')
        await expect(dialog.getByLabel(words.stopTimeout, { exact: true })).toHaveCount(0)
        await expect(dialog.getByLabel(words.userData, { exact: true })).toHaveCount(0)

        // The dialog stays inside the screen; only the form body scrolls, the footer with Create VM stays in view.
        const box = await dialog.boundingBox()
        expect(box !== null && box.y >= 0 && box.y + box.height <= height + 1, `${at}: dialog ${JSON.stringify(box)} inside ${height}px`).toBe(true)
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${at}: no sideways scroll`).toBe(width)
        await page.screenshot({ path: `${RESULTS}/UI-42-${at}-closed.png` })

        await openAdvanced(dialog, words)
        await expect(dialog.getByLabel(words.stopTimeout, { exact: true })).toHaveValue('120')
        const submit = dialog.getByRole('button', { name: words.submit, exact: true })
        await expect(submit).toBeInViewport({ ratio: 1 })
        expect(await page.evaluate(() => document.documentElement.scrollWidth), `${at} open: no sideways scroll`).toBe(width)
        await page.screenshot({ path: `${RESULTS}/UI-42-${at}-advanced.png` })
        log(`UI-42 ${at}: Access (optional) after Size, Advanced closed then open, dialog inside the screen, scrollWidth ${width}`)
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
      }
      expect(held.posted, 'UI-42 sends no create').toEqual([])
    } finally {
      await page.setViewportSize({ width: 1400, height: 900 })
      await held.release()
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------
// UI-44: the Network field of the form picks a cluster's only usable network by itself, and picks none where there are
// two. One VM (rg-vm-<run>), sent by the form without the Network field touched, deleted in afterAll.
// ---------------------------------------------------------------------------------------------------------------

test.describe.serial('portal-ui vm form: network chosen for the cluster', () => {
  test.describe.configure({ timeout: 15 * 60_000 })

  let vmId = ''
  const nameNet = nameOf('vm')

  test.beforeAll(async ({ browser }) => {
    startLog('portal-ui-vm-network')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    test.setTimeout(10 * 60_000)
    await cleanUp([
      ['vm', async () => {
        if (vmId !== '') {
          await deleteVmAndWait(vmId)
        }
      }],
      ['stray vm', () => deleteStrays([nameNet], vmId === '' ? [] : [vmId])],
      ['language', async () => {
        const page = await pageOf('tenant')
        await page.evaluate(() => localStorage.removeItem('ovc-lang'))
      }],
      ['sessions', closeSessions],
    ])
  })

  // titan-ops features/network/design.md#default-network (a tenant's one network is its cluster's only usable one) ·
  // titan-ops features/vm/design.md#vm-create-form (the chosen cluster has exactly one usable network ⇒ it is chosen) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (chosenNetworkId: networkId, or the cluster's one
  // network of clusterNetworks when none is picked; handleSubmit sends networkId: chosenNetworkId) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/networkState.ts (isUsableNetwork: status Created) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/idempotency.ts (createIdempotencyKeeper: a new Idempotency-Key per submission) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Networking/Network/Contracts/NetworkQueryResult.cs (ClusterId, Status) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vms.create, vmCreate.title, namePlaceholder, cluster, network, template, size, submit)
  test('UI-44 the Network field takes the cluster\'s only usable network by itself and the form creates the VM on it; a cluster with two usable networks leaves the field empty', async () => {
    const words = FORM.en
    const run = await runNetwork()
    const networks = await get('tenant', '/v1/tenant/networks') as Array<{ id: string, name: string, clusterId: string, status: string }>
    const usableOn = (clusterId: string) => networks.filter((n) => n.clusterId === clusterId && n.status === 'Created')
    const runRow = networks.find((n) => n.id === run.id)
    expect(runRow, `the run network ${run.id} is in GET /v1/tenant/networks`).toBeDefined()
    const runCluster = runRow!.clusterId
    const onRunCluster = usableOn(runCluster)
    log(`UI-44 cluster ${runCluster} usable networks: ${onRunCluster.map((n) => `${n.name} ${n.id}`).join(', ')}`)
    test.skip(onRunCluster.length !== 1,
      `NOT COVERED: cluster ${runCluster} has ${onRunCluster.length} usable networks, not only the run network ${run.name}`)
    const templates = await get('tenant', `/v1/templates?clusterId=${runCluster}`) as Array<{ id: string }>
    test.skip(templates.length === 0, `NOT COVERED: cluster ${runCluster} of the run network lists no template`)
    const { smallTier } = await envOf()

    const page = await pageOf('tenant')
    await useLanguage(page, '/vms', words.lang)
    await page.getByRole('button', { name: words.open, exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: words.title })).toBeVisible()
    await dialog.getByPlaceholder(words.namePlaceholder).fill(nameNet)
    await chooseLocation(dialog, words, runCluster)
    // The Network field is never touched: the cluster's one usable network shows as chosen.
    await expect(dialog.getByRole('combobox', { name: words.network, exact: true })).toHaveValue(run.id)
    await chooseTemplateAndSize(dialog, words, templates[0].id, smallTier)
    await page.screenshot({ path: `${RESULTS}/UI-44-network-chosen.png` })

    const sent = page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/v1/tenant/vms')
    await dialog.getByRole('button', { name: words.submit, exact: true }).click()
    const response = await sent
    expect(response.status(), 'POST /v1/tenant/vms').toBe(202)
    vmId = (await response.json()).vmId as string
    const request = response.request()
    const key = await request.headerValue('idempotency-key')
    expect(key, 'the form sends an Idempotency-Key').toBeTruthy()
    const body = request.postDataJSON()
    expect(body.networkId, 'the body carries the network chosen by itself').toBe(run.id)
    expect(body.clusterId).toBe(runCluster)
    expect(body.name).toBe(nameNet)
    await expect(dialog).toHaveCount(0)
    const vm = await get('tenant', `/v1/tenant/vms/${vmId}`)
    expect(vm.name).toBe(nameNet)
    expect(vm.networkId, `${nameNet} is on the run network`).toBe(run.id)
    await page.goto(PORTAL + '/vms', { waitUntil: 'networkidle' })
    await expect(page.getByRole('listitem').filter({ hasText: nameNet })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-44-vm-created.png` })
    log(`UI-44 ${nameNet} ${vmId}: POST 202 with networkId ${run.id} the form chose by itself (Idempotency-Key ${key}), GET networkId ${vm.networkId}`)

    // A cluster with two usable networks, if this environment has one: nothing is chosen until the customer picks.
    const clusters = await get('anonymous', '/v1/clusters') as Array<{ id: string }>
    const twoNetworks = clusters.find((c) => usableOn(c.id).length >= 2)
    if (twoNetworks === undefined) {
      log(`UI-44 NOT COVERED for the two-network part: no cluster has two usable networks of this tenant (${clusters.map((c) => `${c.id}: ${usableOn(c.id).length}`).join(', ')})`)
      return
    }
    const picks = usableOn(twoNetworks.id)
    await page.getByRole('button', { name: words.open, exact: true }).click()
    await expect(dialog.getByRole('heading', { name: words.title })).toBeVisible()
    await chooseLocation(dialog, words, twoNetworks.id)
    const field = dialog.getByRole('combobox', { name: words.network, exact: true })
    await expect(field).toHaveValue('')
    await page.screenshot({ path: `${RESULTS}/UI-44-two-networks.png` })
    await field.selectOption(picks[1].id)
    await expect(field).toHaveValue(picks[1].id)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    log(`UI-44 cluster ${twoNetworks.id} with ${picks.length} usable networks: the Network field empty until one is picked`)
  })
})

// ---------------------------------------------------------------------------------------------------------------
// UI-35, UI-39, UI-38, UI-36, UI-40: one VM made through the form with a console password, a stop timeout of 300 and
// cloud-init user data. UI-39 and UI-38 before UI-36: a console that never shows a prompt must not skip them. UI-40
// after UI-36: by then cloud-init has run its last stage on the VM.
// ---------------------------------------------------------------------------------------------------------------

test.describe.serial('portal-ui vm: console password, stop timeout panel and Console tab', () => {
  test.describe.configure({ timeout: 20 * 60_000 })

  let vmId = ''
  // What UI-35 pasted into the user data field and what its POST body carried (undefined: no such field), read by UI-39.
  let userDataPasted = ''
  let userDataPosted: unknown = undefined
  const namePw = nameOf('vmuipw')
  const nameUd = nameOf('vmuiud')

  test.beforeAll(async ({ browser }) => {
    startLog('portal-ui-vm-console')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    test.setTimeout(10 * 60_000)
    await cleanUp([
      ['vm', async () => {
        if (vmId !== '') {
          await deleteVmAndWait(vmId)
        }
      }],
      ['stray vm', () => deleteStrays([namePw, nameUd], vmId === '' ? [] : [vmId])],
      // The cases switch the language; leave none picked, so the next spec starts from the default.
      ['language', async () => {
        const page = await pageOf('tenant')
        await page.evaluate(() => localStorage.removeItem('ovc-lang'))
      }],
      ['sessions', closeSessions],
    ])
  })

  // titan-ops features/vm/design.md#vm-create-form (Access (optional): no console password field, a hint to the Console tab) ·
  // titan-ops features/vm/design.md#vm-stop-timeout · titan-ops features/vm/design.md#console-password (the field left the form; the API
  // still accepts and ignores consolePassword) · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (handleSubmit:
  // stopTimeoutSeconds when it differs from STOP_TIMEOUT_DEFAULT; no consolePassword in the body) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts, OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmCreate.accessHint)
  test('UI-35 the Access group has no password field and hints the Console tab; Stop timeout 300 is sent with no consolePassword and the VM runs; the hint again in Vietnamese', async () => {
    const choices = await choicesOf()
    const page = await pageOf('tenant')

    const dialog = await openFilledForm(page, FORM.en, namePw, choices)
    const access = dialog.getByRole('group', { name: FORM.en.access })
    await expect(access.getByText(FORM.en.accessHint, { exact: true })).toBeVisible()
    await expect(dialog.locator('input[type=password]'), 'no password field').toHaveCount(0)
    await expect(dialog.getByText(FORM.en.consolePassword), 'no console password label').toHaveCount(0)
    await page.screenshot({ path: `${RESULTS}/UI-35-en-access.png` })
    log(`UI-35 en: Access has no password field, hint "${FORM.en.accessHint}"`)

    await openAdvanced(dialog, FORM.en)
    await dialog.getByLabel(FORM.en.stopTimeout, { exact: true }).fill('300')
    userDataPasted = `#cloud-config\n# rg-${RUN} ✓ tiếng Việt\n`
    await dialog.getByLabel(FORM.en.userData, { exact: true }).fill(userDataPasted)
    const isCreate = (method: string, url: string) => method === 'POST' && new URL(url).pathname === '/v1/tenant/vms'
    const sent = page.waitForResponse((res) => isCreate(res.request().method(), res.url()))
    await dialog.getByRole('button', { name: FORM.en.submit, exact: true }).click()
    const response = await sent
    expect(response.status(), 'POST /v1/tenant/vms').toBe(202)
    vmId = (await response.json()).vmId as string
    const body = response.request().postDataJSON()
    userDataPosted = body.userData
    expect('consolePassword' in body, 'the body has no consolePassword').toBe(false)
    expect(body.stopTimeoutSeconds).toBe(300)
    expect(body.name).toBe(namePw)
    await expect(dialog).toHaveCount(0)
    log(`UI-35 ${namePw} ${vmId}: POST 202, no consolePassword, stopTimeoutSeconds ${body.stopTimeoutSeconds}`)

    const vm = await waitVm('UI-35 vm runs', vmId, runs)
    expect(vm.stopTimeoutSeconds).toBe(300)
    await page.goto(PORTAL + '/vms', { waitUntil: 'networkidle' })
    await expect(page.getByRole('listitem').filter({ hasText: namePw })).toContainText(vm.status)
    await page.screenshot({ path: `${RESULTS}/UI-35-vm-runs.png` })

    const heldVi = await holdCreates(page)
    try {
      const dialogVi = await openFilledForm(page, FORM.vi, namePw, choices)
      await expect(dialogVi.getByRole('group', { name: FORM.vi.access }).getByText(FORM.vi.accessHint, { exact: true })).toBeVisible()
      await expect(dialogVi.locator('input[type=password]'), 'vi: no password field').toHaveCount(0)
      await expect(dialogVi.getByText(FORM.vi.consolePassword), 'vi: no console password label').toHaveCount(0)
      await page.screenshot({ path: `${RESULTS}/UI-35-vi-access.png` })
      log(`UI-35 vi: Access has no password field, hint "${FORM.vi.accessHint}"`)
      await page.keyboard.press('Escape')
      expect(heldVi.posted, 'vi sends no create').toEqual([])
    } finally {
      await heldVi.release()
    }
  })

  // titan-ops features/vm/user-stories.md#us-vm-userdata · titan-ops features/vm/design.md#vm-create-flow (user data: at most
  // 32768 bytes of UTF-8) · OpenViCloud/titan-cloud-console:portal/src/components/VmCreateModal.tsx (validate: userDataByteLength over
  // USER_DATA_MAX_BYTES ⇒ vmCreate.userDataTooLarge, after the console password and stop timeout, before the choices; handleSubmit:
  // userData only when not empty; the textarea #vm-user-data with placeholder vmCreate.userDataPlaceholder and vmCreate.userDataHint) ·
  // OpenViCloud/titan-cloud-console:portal/src/lib/vmUserData.ts (USER_DATA_MAX_BYTES 32768, userDataByteLength: TextEncoder bytes) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts, OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmCreate.userData,
  // userDataPlaceholder, userDataHint, userDataTooLarge) · OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/Contracts/VmQueryResult.cs
  // (VmQueryResult: UserData). UI-02's create, which leaves the field empty, is checked in portal-flows.spec.ts under this ID.
  test('UI-39 the Cloud-init user data field hints its 32768-byte limit; 32770 bytes are refused with no create, in English then Vietnamese; UI-35 sent its user data as pasted and the VM reads it back byte for byte', async () => {
    const choices = await choicesOf()
    const page = await pageOf('tenant')
    // 16 385 two-byte characters: 16 385 UTF-16 units, under the limit if the form counted characters, 32 770 bytes of UTF-8.
    const oversize = 'á'.repeat(16_385)
    expect(Buffer.byteLength(oversize, 'utf8')).toBe(32_770)

    const held = await holdCreates(page)
    try {
      for (const words of [FORM.en, FORM.vi]) {
        const dialog = await openFilledForm(page, words, nameUd, choices)
        await openAdvanced(dialog, words)
        const field = dialog.getByLabel(words.userData, { exact: true })
        if (words.lang === 'en') {
          await expect(field).toHaveAttribute('placeholder', '#cloud-config')
          await expect(dialog.getByText('Optional. Cloud-init user data, such as #cloud-config, run on first boot. Up to 32768 bytes.', { exact: true })).toBeVisible()
          await page.screenshot({ path: `${RESULTS}/UI-39-en-field.png` })
        }
        await field.fill(oversize)
        await dialog.getByRole('button', { name: words.submit, exact: true }).click()
        await expect(dialog.getByText(words.userDataTooLarge32770, { exact: true })).toBeVisible()
        await page.waitForTimeout(500) // a wrongly-sent request gets a moment to show before its absence is asserted
        expect(held.posted, `${words.lang} 32770 bytes: no POST /v1/tenant/vms`).toEqual([])
        await expect(dialog).toBeVisible()
        await page.screenshot({ path: `${RESULTS}/UI-39-${words.lang}-too-large.png` })
        log(`UI-39 ${words.lang} 32770 bytes: "${words.userDataTooLarge32770}", no POST`)
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
      }
    } finally {
      await held.release()
    }

    expect(vmId, 'UI-35 made a VM').not.toBe('')
    expect(userDataPosted === userDataPasted, `UI-35's POST body carries userData as pasted (${JSON.stringify(userDataPosted)})`).toBe(true)
    const vm = await get('tenant', `/v1/tenant/vms/${vmId}`)
    expect(typeof vm.userData, 'GET /v1/tenant/vms/{vmId} returns userData').toBe('string')
    const read = Buffer.from(vm.userData as string, 'utf8')
    const pasted = Buffer.from(userDataPasted, 'utf8')
    expect(read.equals(pasted), `userData read back ${read.toString('hex')} against pasted ${pasted.toString('hex')}`).toBe(true)
    log(`UI-39 ${namePw} ${vmId}: POST userData as pasted, GET returns the same ${pasted.length} bytes`)
  })

  // titan-ops features/vm/design.md#vm-page (panel Stop timeout: `<n> s (<m> min)`; Save disabled while the field is unchanged;
  // out of range ⇒ the form's message, no PATCH; save ⇒ PATCH {stopTimeoutSeconds}, "Stop timeout saved") ·
  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmStopTimeoutPanel.tsx
  // (VmStopTimeoutPanel: changed, handleSave) · OpenViCloud/titan-cloud-console:portal/src/hooks/useVms.ts (useUpdateVm: PATCH
  // /v1/tenant/vms/{vmId} with the body less vmId, then the list is read again) ·
  // OpenViCloud/titan-cloud-console:portal/src/pages/VmDetailPage.tsx (`key` of VmStopTimeoutPanel: the saved value remounts it) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vmDetail.stopTimeout, stopTimeoutValue, stopTimeoutInput, stopTimeoutRange,
  // stopTimeoutSaved, common.save) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/UpdateVmEndpoint.cs
  // (UpdateVmEndpoint: SendNoContentAsync)
  test('UI-38 the Stop timeout panel shows 300 s (5 min); Save waits for a change; 29 is refused with no PATCH; 600 is saved, shown without a reload and after one', async () => {
    test.skip(vmId === '', 'UI-35 made no VM')
    await waitVm('UI-38 vm runs', vmId, runs)
    const page = await pageOf('tenant')
    await useLanguage(page, `/vms/${vmId}`, 'en')
    const patches: string[] = []
    page.on('request', (req) => {
      if (req.method() === 'PATCH' && new URL(req.url()).pathname === `/v1/tenant/vms/${vmId}`) patches.push(req.url())
    })
    await page.getByRole('tab', { name: 'Overview', exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute('aria-selected', 'true')
    // A marker a reload would wipe: the saved value must show without one.
    await page.evaluate(() => { (window as any).__rgNoReload = true })
    const panel = page.getByRole('region', { name: 'Stop timeout', exact: true })
    const value = panel.getByTestId('vm-stop-timeout')
    const field = panel.getByLabel('New stop timeout in seconds', { exact: true })
    const save = panel.getByRole('button', { name: 'Save', exact: true })
    await expect(value).toHaveText('300 s (5 min)')
    await expect(field).toHaveValue('300')
    await expect(save).toBeDisabled()
    await page.screenshot({ path: `${RESULTS}/UI-38-panel-300.png` })

    await field.fill('29')
    await expect(save).toBeEnabled()
    await save.click()
    await expect(panel.getByText('The stop timeout must be a whole number of seconds from 30 to 1800.', { exact: true })).toBeVisible()
    await page.waitForTimeout(500)
    expect(patches, '29: no PATCH').toEqual([])
    await expect(value).toHaveText('300 s (5 min)')
    await page.screenshot({ path: `${RESULTS}/UI-38-refused-29.png` })
    log('UI-38 29: the range message, no PATCH')

    await field.fill('600')
    const patched = page.waitForResponse((res) => res.request().method() === 'PATCH'
      && new URL(res.url()).pathname === `/v1/tenant/vms/${vmId}`)
    await save.click()
    const response = await patched
    expect(response.request().postDataJSON()).toEqual({ stopTimeoutSeconds: 600 })
    expect(response.status()).toBe(204)
    expect(patches.length, 'one PATCH for one Save').toBe(1)
    await expect(page.getByText('Stop timeout saved', { exact: true })).toBeVisible()
    await expect(value).toHaveText('600 s (10 min)')
    expect(await page.evaluate(() => (window as any).__rgNoReload === true), 'the page was not reloaded').toBe(true)
    await page.screenshot({ path: `${RESULTS}/UI-38-saved-600.png` })
    expect((await get('tenant', `/v1/tenant/vms/${vmId}`)).stopTimeoutSeconds).toBe(600)

    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.getByRole('region', { name: 'Stop timeout', exact: true }).getByTestId('vm-stop-timeout')).toHaveText('600 s (10 min)')
    await page.screenshot({ path: `${RESULTS}/UI-38-after-reload.png` })
    log('UI-38 600: PATCH {stopTimeoutSeconds: 600} 204, toast, 600 s (10 min) before and after a reload')
  })

  // titan-ops features/vm/design.md#console-tab (the panel loads only when the tab opens; not connected: the shell sentence and
  // Connect; Disconnect ⇒ "the session ended", Reconnect) · titan-ops features/vm/design.md#vm-console (a shell as ubuntu through the
  // guest agent, no password; a guest that is not ready closes 4422 VM_AGENT_NOT_READY) ·
  // OpenViCloud/titan-cloud-console:portal/src/pages/VmDetailPage.tsx (VmConsolePanel through lazy(import())) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (VmConsolePanel: connect, disconnect; after
  // Disconnect the message is `ended` whatever the close code) · OpenViCloud/titan-cloud-console:portal/src/lib/consoleSession.ts
  // (closeMessage: VM_AGENT_NOT_READY ⇒ agentNotReady) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmConsole.shellHint, connect, disconnect, ended, reconnect,
  // agentNotReady). The terminal is read in the page (xterm's rows); the bytes the console sends are read from the page's
  // websocket frames, which only decide when to type.
  test('UI-36 the Console tab loads its panel only when opened and opens a shell as ubuntu with no password; Disconnect ends the session, in English then Vietnamese', async () => {
    test.skip(vmId === '', 'UI-35 made no VM')
    test.setTimeout(20 * 60_000)
    await waitVm('UI-36 vm runs', vmId, runs)
    const page = await pageOf('tenant')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    await page.evaluate(() => localStorage.setItem('ovc-lang', 'en'))

    const chunks: string[] = []
    page.on('request', (req) => {
      if (/\/VmConsolePanel-[^/]*$/.test(new URL(req.url()).pathname)) chunks.push(new URL(req.url()).pathname)
    })
    // The console's bytes, appended in order; the ticket in the address is never logged.
    let received = ''
    let socketClosed = false
    page.on('websocket', (ws) => {
      if (!new URL(ws.url()).pathname.endsWith(`/v1/tenant/vms/${vmId}/console`)) {
        return
      }
      socketClosed = false
      ws.on('framereceived', (frame) => {
        received += typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8')
      })
      ws.on('close', () => { socketClosed = true })
    })

    const WORDS = {
      en: { connect: 'Connect', reconnect: 'Reconnect', disconnect: 'Disconnect', hint: 'Opens a shell as the user ubuntu, who can use sudo, through the guest agent in the VM. No password is asked.', notReady: 'The VM is still starting, or its guest agent is not running. Try again in a minute.', ended: 'The session ended.' },
      vi: { connect: 'Kết nối', reconnect: 'Kết nối lại', disconnect: 'Ngắt kết nối', hint: 'Mở shell của user ubuntu (dùng được sudo) qua guest agent trong VM. Không hỏi mật khẩu.', notReady: 'VM còn đang khởi động, hoặc guest agent trong VM không chạy. Hãy thử lại sau một phút.', ended: 'Phiên đã kết thúc.' },
    }

    // Connect, and Reconnect every 15 s while the guest agent is not ready, until a shell prompt shows (10 minutes at most).
    // The panel has one button at a time: while it reads Connecting… or Disconnect there is nothing to press.
    async function shellOf(lang: 'en' | 'vi'): Promise<void> {
      const w = WORDS[lang]
      const panel = page.getByRole('region', { name: 'Console', exact: true })
      const terminal = panel.locator('.xterm-rows')
      const started = Date.now()
      const deadline = started + 10 * 60_000
      let refused = 0
      const offered = panel.getByRole('button', { name: w.connect, exact: true })
        .or(panel.getByRole('button', { name: w.reconnect, exact: true }))
      await expect(offered).toBeVisible()
      for (;;) {
        if (await offered.isVisible()) {
          received = ''
          socketClosed = false
          await offered.click()
        }
        await until(() => received.includes('ubuntu@') || socketClosed, 30_000)
        if (received.includes('ubuntu@')) {
          break
        }
        if (socketClosed) {
          refused += 1
          await expect(panel.getByRole('status')).toHaveText(w.notReady, { timeout: 15_000 })
          log(`UI-36 ${lang} console ${refused}: "${w.notReady}"`)
          if (Date.now() > deadline) {
            break
          }
          await sleep(15_000)
          continue
        }
        // Connected but no prompt yet: Enter makes the shell print one.
        if (await panel.getByRole('button', { name: w.disconnect, exact: true }).isVisible()) {
          await panel.locator('.xterm-screen').click()
          await page.keyboard.press('Enter')
          if (await until(() => received.includes('ubuntu@'), 20_000)) {
            break
          }
        }
        if (Date.now() > deadline) {
          break
        }
      }
      log(`UI-36 ${lang} prompt ubuntu@ after ${Math.round((Date.now() - started) / 1000)} s and ${refused} refused console(s)`)
      expect(received.includes('ubuntu@'), 'the ubuntu@ prompt within 10 minutes').toBe(true)
      expect(received.includes('login:'), 'no login: prompt').toBe(false)
      expect(received.toLowerCase().includes('password'), 'no password is asked').toBe(false)
      await expect(terminal).toContainText('ubuntu@')
    }

    await page.goto(PORTAL + `/vms/${vmId}`, { waitUntil: 'networkidle' })
    await expect(page.getByRole('heading', { name: namePw })).toBeVisible()
    expect(chunks, 'no request for the VmConsolePanel chunk before the tab opens').toEqual([])

    await page.getByRole('tab', { name: 'Console', exact: true }).click()
    await expect.poll(() => chunks.length, { message: 'opening the tab asks for the VmConsolePanel chunk' }).toBeGreaterThan(0)
    log(`UI-36 chunk on opening the tab: ${chunks.join(', ')}`)
    let panel = page.getByRole('region', { name: 'Console', exact: true })
    await expect(panel.getByText(WORDS.en.hint, { exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name: WORDS.en.connect, exact: true })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-36-en-not-connected.png` })

    await shellOf('en')
    await page.screenshot({ path: `${RESULTS}/UI-36-en-prompt.png` })
    const mark = received.length
    await page.keyboard.type('echo WHO=$(id -un) SUDO=$(sudo -n id -u)')
    await page.keyboard.press('Enter')
    const answered = await until(() => /WHO=ubuntu SUDO=0/.test(received.slice(mark)), 30_000)
    expect(answered, 'WHO=ubuntu SUDO=0').toBe(true)
    log('UI-36 en: WHO=ubuntu SUDO=0')
    await page.screenshot({ path: `${RESULTS}/UI-36-en-whoami.png` })

    await panel.getByRole('button', { name: WORDS.en.disconnect, exact: true }).click()
    await expect(panel.getByRole('status')).toHaveText(WORDS.en.ended)
    await expect(panel.getByRole('button', { name: WORDS.en.reconnect, exact: true })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-36-en-ended.png` })
    log('UI-36 en: Disconnect ⇒ The session ended., Reconnect')

    await useLanguage(page, `/vms/${vmId}`, 'vi')
    await page.getByRole('tab', { name: 'Console', exact: true }).click()
    panel = page.getByRole('region', { name: 'Console', exact: true })
    await expect(panel.getByText(WORDS.vi.hint, { exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name: WORDS.vi.connect, exact: true })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-36-vi-not-connected.png` })
    await sleep(5_000)
    await shellOf('vi')
    await page.screenshot({ path: `${RESULTS}/UI-36-vi-prompt.png` })
    await panel.getByRole('button', { name: WORDS.vi.disconnect, exact: true }).click()
    await expect(panel.getByRole('status')).toHaveText(WORDS.vi.ended)
    await expect(panel.getByRole('button', { name: WORDS.vi.reconnect, exact: true })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-36-vi-ended.png` })
    log('UI-36 vi: Ngắt kết nối ⇒ Phiên đã kết thúc., Kết nối lại')
    // Leaving the tab unmounts the panel, which closes any session still open.
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
  })

  // UI-53..UI-57: one console session of UI-35's VM, opened by UI-53 and closed by UI-57 (plan.md: the same session for the
  // five; the session of a control plane pod that stopped is opened again, inSession). `screen` holds the page, the bytes the
  // console sent, whether its websocket has closed and the size the shell last printed.
  const SCREEN = {
    en: { terminal: 'VM console terminal', expand: 'Expand', collapse: 'Collapse', fullScreen: 'Full screen', exitFullScreen: 'Exit full screen', connect: 'Connect', reconnect: 'Reconnect', disconnect: 'Disconnect', keysHint: 'Paste with Ctrl+Shift+V (Cmd+V on a Mac); Ctrl+V goes to the shell. The mouse wheel scrolls back through the output, and moves up and down in vim or less.' },
    vi: { terminal: 'Terminal console của VM', expand: 'Phóng to', collapse: 'Thu nhỏ', fullScreen: 'Toàn màn hình', exitFullScreen: 'Thoát toàn màn hình', connect: 'Kết nối', reconnect: 'Kết nối lại', disconnect: 'Ngắt kết nối', keysHint: 'Dán bằng Ctrl+Shift+V (Cmd+V trên Mac); Ctrl+V được gửi vào shell. Lăn chuột để xem lại output phía trên; trong vim hay less, lăn chuột để đi lên xuống.' },
  }
  const screen = { page: null as Page | null, received: '', closed: false, viewport: null as { width: number, height: number } | null, hintBeforeConnect: -1, inPage900: { rows: 0, cols: 0 } }

  function consoleRegion(): Locator {
    return screen.page!.getByRole('region', { name: 'Console', exact: true })
  }

  // Types a line into the shell: a click on the terminal first, since a button click takes the focus.
  async function typeLine(text: string): Promise<number> {
    const page = screen.page!
    await consoleRegion().locator('.xterm-screen').click()
    const mark = screen.received.length
    await page.keyboard.type(text)
    await page.keyboard.press('Enter')
    return mark
  }

  // `stty size` as the shell prints it: rows then columns (the echoed command holds no two numbers).
  async function sttySize(label: string): Promise<{ rows: number, cols: number }> {
    const mark = await typeLine('stty size')
    const line = /(?:^|[^0-9A-Za-z])(\d+) (\d+)\r*\n/
    const seen = await until(() => line.test(screen.received.slice(mark)), 20_000)
    expect(seen, `${label}: stty size answers`).toBe(true)
    const m = screen.received.slice(mark).match(line)!
    const size = { rows: Number(m[1]), cols: Number(m[2]) }
    log(`${label} stty size ${size.rows} ${size.cols}`)
    return size
  }

  // Connect (or Reconnect) until the prompt shows; UI-36 already reached a shell on this VM, so a few minutes suffice. Pressed
  // only when the panel offers it: it has one button at a time, Connecting… or Disconnect otherwise.
  async function connect(lang: 'en' | 'vi'): Promise<void> {
    const w = SCREEN[lang]
    const panel = consoleRegion()
    const offered = panel.getByRole('button', { name: w.connect, exact: true })
      .or(panel.getByRole('button', { name: w.reconnect, exact: true }))
    const prompt = () => screen.received.includes('ubuntu@')
    await expect(offered).toBeVisible()
    const deadline = Date.now() + 5 * 60_000
    while (Date.now() < deadline) {
      if (await offered.isVisible()) {
        screen.received = ''
        screen.closed = false
        await offered.click()
      }
      await until(() => prompt() || screen.closed, 30_000)
      if (!prompt() && await panel.getByRole('button', { name: w.disconnect, exact: true }).isVisible()) {
        await panel.locator('.xterm-screen').click()
        await screen.page!.keyboard.press('Enter')
        await until(prompt, 15_000)
      }
      if (prompt()) {
        return
      }
      await sleep(10_000)
    }
    expect(prompt(), 'the ubuntu@ prompt').toBe(true)
  }

  function sessionEnded(): Promise<boolean> {
    return consoleRegion().getByRole('button', { name: SCREEN.en.reconnect, exact: true }).isVisible()
  }

  // The console as each case starts: in its place on the page, 1440x900, a session open. One that ended is opened again,
  // and the terminal, which keeps what the last session showed, is reset: that session may have ended inside vim or less.
  async function restoreSession(id: string): Promise<void> {
    const page = screen.page!
    const panel = consoleRegion()
    for (const back of [SCREEN.en.exitFullScreen, SCREEN.en.collapse]) {
      const button = panel.getByRole('button', { name: back, exact: true })
      if (await button.isVisible()) {
        await button.click()
        await expect(button).toHaveCount(0)
      }
    }
    if (page.viewportSize()?.height !== 900) {
      await page.setViewportSize({ width: 1440, height: 900 })
      await sleep(1_500)
    }
    if (await sessionEnded()) {
      const reason = (await panel.getByRole('status').allTextContents()).join(' ')
      await connect('en')
      await typeLine("printf '\\033c'")
      await sleep(1_500)
      log(`${id} console session RECONNECTED (the panel said "${reason}")`)
    }
  }

  // A console session ends when the control plane pod that serves it stops (a scale-down, a roll; titan-ops
  // features/vm/design.md#vm-console), which is not what these cases measure. `measure` runs again only when the panel shows that
  // the session ended during the attempt: a failure with the session alive is the case's own, and fails at once.
  const SESSION_ATTEMPTS = 3
  async function inSession(id: string, measure: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      await restoreSession(id)
      try {
        await measure()
        return
      } catch (error) {
        if (attempt === SESSION_ATTEMPTS || !(await sessionEnded())) {
          throw error
        }
        log(`${id} the console session ended during attempt ${attempt} of ${SESSION_ATTEMPTS}: ${String(error).split('\n')[0]}`)
      }
    }
  }

  // Disconnect, unless the session has ended by itself and there is nothing to press.
  async function leaveSession(lang: 'en' | 'vi'): Promise<void> {
    const button = consoleRegion().getByRole('button', { name: SCREEN[lang].disconnect, exact: true })
    if (await button.isVisible()) {
      await button.click()
    }
  }

  // The scrollbar of the terminal as the page shows it (computed style, so a Tailwind `.invisible` counts).
  async function scrollbarState(): Promise<{ history: string, opacity: string, visibility: string }> {
    return await screen.page!.evaluate((label) => {
      const el = document.querySelector(`[aria-label="${label}"]`)!
      const bar = el.querySelector('.xterm-scrollable-element > .scrollbar.vertical')
      const style = bar === null ? null : getComputedStyle(bar)
      return { history: el.getAttribute('data-history') ?? '', opacity: style?.opacity ?? 'none', visibility: style?.visibility ?? 'none' }
    }, SCREEN.en.terminal)
  }

  async function scrollbarBecomes(label: string, want: { history: string, opacity: string, visibility?: string }): Promise<void> {
    let last = { history: '', opacity: '', visibility: '' }
    const end = Date.now() + 10_000
    while (Date.now() < end) {
      last = await scrollbarState()
      if (last.history === want.history && last.opacity === want.opacity && (want.visibility === undefined || last.visibility === want.visibility)) {
        break
      }
      await sleep(300)
    }
    log(`${label} data-history=${last.history} opacity=${last.opacity} visibility=${last.visibility}`)
    expect(last.history, `${label} data-history`).toBe(want.history)
    expect(last.opacity, `${label} scrollbar opacity`).toBe(want.opacity)
    if (want.visibility !== undefined) {
      expect(last.visibility, `${label} scrollbar visibility`).toBe(want.visibility)
    }
  }

  // titan-ops features/vm/design.md#console-screen (in its place on the page the screen reaches from its top to the window's
  // bottom, above the key hint, never under 480 px; a change of the window gives the shell a resize) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (screenHeightIn, MIN_SCREEN_HEIGHT 480) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vmConsole.terminal, vmConsole.keysHint). Also reads, before Connect, the
  // key hint that UI-57 checks is absent then.
  test('UI-53 in its place on the page the console reaches the window bottom above the key hint, never under 480 px, and a smaller window gives the shell fewer rows', async () => {
    test.skip(vmId === '', 'UI-35 made no VM')
    await waitVm('UI-53 vm runs', vmId, runs)
    const page = await pageOf('tenant')
    screen.page = page
    screen.viewport = page.viewportSize()
    page.on('websocket', (ws) => {
      if (!new URL(ws.url()).pathname.endsWith(`/v1/tenant/vms/${vmId}/console`)) {
        return
      }
      screen.closed = false
      ws.on('framereceived', (frame) => {
        screen.received += typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8')
      })
      ws.on('close', () => { screen.closed = true })
    })
    await page.setViewportSize({ width: 1440, height: 1200 })
    await useLanguage(page, `/vms/${vmId}`, 'en')
    await page.getByRole('tab', { name: 'Console', exact: true }).click()
    await expect(consoleRegion().getByRole('button', { name: SCREEN.en.connect, exact: true })).toBeVisible()
    screen.hintBeforeConnect = await page.getByText(SCREEN.en.keysHint, { exact: true }).count()
    await page.screenshot({ path: `${RESULTS}/UI-53-before-connect.png` })
    await connect('en')
    const terminal = page.getByLabel(SCREEN.en.terminal, { exact: true })
    await expect(terminal).toBeVisible()
    await inSession('UI-53', async () => {
      await page.setViewportSize({ width: 1440, height: 1200 })
      await sleep(1_500)
      const at1200 = await sttySize('UI-53 1440x1200')
      const box1200 = await terminal.boundingBox()
      const scroll = await page.evaluate(() => ({ scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight }))
      const hint = await page.getByText(SCREEN.en.keysHint, { exact: true }).boundingBox()
      log(`UI-53 1440x1200 screen ${JSON.stringify(box1200)} page ${JSON.stringify(scroll)} hint ${JSON.stringify(hint)}`)
      await page.screenshot({ path: `${RESULTS}/UI-53-1200.png` })
      expect(box1200!.height, 'taller than 480 px at 1440x1200').toBeGreaterThan(480)
      expect(scroll.scrollHeight, 'the page does not scroll').toBeLessThanOrEqual(scroll.innerHeight)
      expect(hint!.y + hint!.height, 'the key hint inside the window').toBeLessThanOrEqual(scroll.innerHeight)

      await page.setViewportSize({ width: 1440, height: 900 })
      await sleep(1_500)
      const at900 = await sttySize('UI-53 1440x900')
      expect(at900.rows, 'fewer rows at 900 than at 1200').toBeLessThan(at1200.rows)
      expect(at900.cols, 'the same columns').toBe(at1200.cols)
      await page.screenshot({ path: `${RESULTS}/UI-53-900.png` })

      await page.setViewportSize({ width: 1440, height: 500 })
      await sleep(1_500)
      const box500 = await terminal.boundingBox()
      log(`UI-53 1440x500 screen ${JSON.stringify(box500)}`)
      await page.screenshot({ path: `${RESULTS}/UI-53-500.png` })
      expect(Math.round(box500!.height), 'exactly 480 px at 1440x500').toBe(480)
      await page.setViewportSize({ width: 1440, height: 900 })
      await sleep(1_500)
    })
  })

  // titan-ops features/vm/design.md#console-screen (Expand lays the console over the whole window; Esc goes to the shell;
  // Collapse brings it back) · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (Display) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts (vmConsole.expand, vmConsole.collapse)
  test('UI-54 Expand lays the console over the whole window with more rows and columns, Esc reaches vim, Collapse brings it back', async () => {
    test.skip(screen.page === null, 'UI-53 opened no session')
    const page = await pageOf('tenant')
    expect(page, 'the page of UI-53').toBe(screen.page)
    const panel = consoleRegion()
    await inSession('UI-54', async () => {
      // The swap file too: a vim cut off by the end of its session leaves one, and the next vim would ask about it.
      await typeLine('rm -f /tmp/ui54 /tmp/.ui54.sw?')
      const before = await sttySize('UI-54 in page')
      screen.inPage900 = before
      await panel.getByRole('button', { name: SCREEN.en.expand, exact: true }).click()
      await expect(panel.getByRole('button', { name: SCREEN.en.collapse, exact: true })).toBeVisible()
      await expect(panel.getByRole('button', { name: SCREEN.en.expand, exact: true })).toHaveCount(0)
      await sleep(1_500)
      const box = await panel.boundingBox()
      log(`UI-54 expanded region ${JSON.stringify(box)}`)
      expect([Math.round(box!.x), Math.round(box!.y), Math.round(box!.width), Math.round(box!.height)], 'the region covers the viewport').toEqual([0, 0, 1440, 900])
      const expanded = await sttySize('UI-54 expanded')
      expect(expanded.rows, 'more rows expanded').toBeGreaterThan(before.rows)
      expect(expanded.cols, 'more columns expanded').toBeGreaterThan(before.cols)
      await typeLine('vim -u NONE /tmp/ui54')
      await sleep(1_500)
      await page.keyboard.press('i')
      await page.keyboard.type('abc')
      await page.keyboard.press('Escape')
      await page.keyboard.type(':wq')
      await page.keyboard.press('Enter')
      await sleep(1_000)
      const stillCovers = await panel.boundingBox()
      expect([Math.round(stillCovers!.width), Math.round(stillCovers!.height)], 'Esc left the panel over the viewport').toEqual([1440, 900])
      const mark = await typeLine('cat /tmp/ui54')
      const saved = await until(() => /[\r\n]abc\r*\n/.test(screen.received.slice(mark)), 15_000)
      log(`UI-54 cat → ${JSON.stringify(screen.received.slice(mark).slice(0, 120))}`)
      expect(saved, 'Esc left insert mode: :wq wrote abc').toBe(true)
      await page.screenshot({ path: `${RESULTS}/UI-54-expanded.png` })
      await panel.getByRole('button', { name: SCREEN.en.collapse, exact: true }).click()
      await expect(panel.getByRole('button', { name: SCREEN.en.expand, exact: true })).toBeVisible()
      await sleep(1_500)
      const after = await sttySize('UI-54 collapsed')
      expect(after, 'Collapse gives back the size in the page').toEqual(before)
      await page.screenshot({ path: `${RESULTS}/UI-54-collapsed.png` })
    })
  })

  // titan-ops features/vm/design.md#console-screen (Full screen where the browser allows it; Exit full screen leaves it) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (fullScreenOffered: document.fullscreenEnabled;
  // enterFullScreen: keyboard.lock(['Escape']); followFullScreen: the fullscreenchange listener). Esc in full screen on a desktop
  // browser: NOT COVERED (plan.md), automation sends no real Esc to a full-screen page.
  test('UI-55 Full screen makes the console region the full-screen element with more rows; Exit full screen brings it back', async () => {
    test.skip(screen.page === null, 'UI-53 opened no session')
    const page = await pageOf('tenant')
    expect(page, 'the page of UI-53').toBe(screen.page)
    const panel = consoleRegion()
    const enabled = await page.evaluate(() => document.fullscreenEnabled)
    log(`UI-55 document.fullscreenEnabled=${enabled}`)
    if (!enabled) {
      await expect(panel.getByRole('button', { name: SCREEN.en.fullScreen, exact: true })).toHaveCount(0)
      test.info().annotations.push({ type: 'N/A', description: 'document.fullscreenEnabled is false in the runner' })
      test.skip(true, 'N/A: document.fullscreenEnabled is false in the runner')
    }
    await inSession('UI-55', async () => {
      await panel.getByRole('button', { name: SCREEN.en.fullScreen, exact: true }).click()
      await expect(panel.getByRole('button', { name: SCREEN.en.exitFullScreen, exact: true })).toBeVisible()
      await expect(panel.getByRole('button', { name: SCREEN.en.expand, exact: true })).toHaveCount(0)
      const element = await page.evaluate(() => document.fullscreenElement?.getAttribute('aria-label') ?? null)
      expect(element, 'the console region is the full-screen element').toBe('Console')
      await sleep(1_500)
      const full = await sttySize('UI-55 full screen')
      expect(full.rows, 'more rows than in the page').toBeGreaterThan(screen.inPage900.rows)
      await page.screenshot({ path: `${RESULTS}/UI-55-full-screen.png` })
      await panel.getByRole('button', { name: SCREEN.en.exitFullScreen, exact: true }).click()
      await expect(panel.getByRole('button', { name: SCREEN.en.fullScreen, exact: true })).toBeVisible()
      await expect.poll(() => page.evaluate(() => document.fullscreenElement === null), { message: 'no full-screen element' }).toBe(true)
      await expect(panel.getByRole('button', { name: SCREEN.en.expand, exact: true })).toBeVisible()
      await page.screenshot({ path: `${RESULTS}/UI-55-exited.png` })
    })
  })

  // titan-ops features/vm/design.md#console-screen (a scrollbar while there is history; none on the alternate screen or after
  // clear; 5000 lines of history) · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (SCROLLBACK_LINES,
  // followHistory: data-history) · OpenViCloud/titan-cloud-console:portal/src/index.css (.console-screen[data-history] rules)
  test('UI-56 the scrollbar shows while there is history, not in less nor after clear; 5000 lines of history are kept', async () => {
    test.skip(screen.page === null, 'UI-53 opened no session')
    const page = await pageOf('tenant')
    expect(page, 'the page of UI-53').toBe(screen.page)
    const terminal = page.getByLabel(SCREEN.en.terminal, { exact: true })
    const heading = page.getByRole('heading', { name: namePw, exact: true })
    await inSession('UI-56', async () => {
      await typeLine('clear')
      let mark = await typeLine('seq 200')
      expect(await until(() => /\n200\r*\n/.test(screen.received.slice(mark)), 20_000), 'seq 200 printed').toBe(true)
      await heading.hover()
      await scrollbarBecomes('UI-56 after seq 200, mouse off the terminal', { history: 'scrolls', opacity: '1', visibility: 'visible' })
      await page.screenshot({ path: `${RESULTS}/UI-56-history.png` })
      await typeLine('less /etc/services')
      await sleep(1_500)
      await scrollbarBecomes('UI-56 in less', { history: 'none', opacity: '0' })
      await page.keyboard.press('q')
      await sleep(1_000)
      await scrollbarBecomes('UI-56 after q', { history: 'scrolls', opacity: '1', visibility: 'visible' })
      await typeLine('clear')
      await sleep(1_000)
      await terminal.hover()
      await scrollbarBecomes('UI-56 after clear, mouse on the terminal', { history: 'none', opacity: '0' })
      await page.screenshot({ path: `${RESULTS}/UI-56-after-clear.png` })

      const rows = (await sttySize('UI-56')).rows
      mark = await typeLine('clear; seq 6000')
      expect(await until(() => /\n6000\r*\n/.test(screen.received.slice(mark)), 60_000), 'seq 6000 printed').toBe(true)
      await sleep(1_000)
      await terminal.hover()
      // One wheel event moves xterm 6's viewport 50 px whatever deltaY says (measured on prd, so xterm reads a wheelDelta
      // of 120: it divides that by 120 and multiplies by its SCROLL_WHEEL_SENSITIVITY 50, scrollSensitivity 1 by default):
      // 60 events moved 167 lines on prd, so 5000 lines take some 1800. Read the top line every 100 events until it is the
      // first line kept, or stops moving (the top of the history).
      const want = String(1002 - rows)
      let top = ''
      let before = ''
      for (let i = 0; i < 40 && top !== want; i++) {
        for (let notch = 0; notch < 100; notch++) {
          await page.mouse.wheel(0, -20_000)
        }
        await sleep(200)
        before = top
        top = (await terminal.locator('.xterm-rows > div').first().innerText()).trim()
        if (top === before) {
          break
        }
      }
      log(`UI-56 rows ${rows}: top line of the history ${top}, want ${want}`)
      await page.screenshot({ path: `${RESULTS}/UI-56-top-of-history.png` })
      expect(top, 'the history holds 5000 lines and the screen').toBe(want)
      await typeLine('clear')
    })
  })

  // titan-ops features/vm/design.md#console-screen (one line of key hints under the terminal once it shows; Ctrl+V goes to the
  // shell; the wheel moves up and down in vim) · OpenViCloud/titan-cloud-console:portal/src/components/vm/VmConsolePanel.tsx (the
  // keysHint paragraph, only while shown) · OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts,
  // OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmConsole.keysHint). Closes the session of UI-53.
  test('UI-57 one line of key hints only once connected, in English then Vietnamese; the wheel moves vim down; Ctrl+V reaches the shell as 22', async () => {
    test.skip(screen.page === null, 'UI-53 opened no session')
    const page = await pageOf('tenant')
    expect(page, 'the page of UI-53').toBe(screen.page)
    expect(screen.hintBeforeConnect, 'no key hint before Connect').toBe(0)
    await expect(page.getByText(SCREEN.en.keysHint, { exact: true })).toHaveCount(1)
    await expect(page.getByText(SCREEN.en.keysHint, { exact: true })).toBeVisible()

    await inSession('UI-57', async () => {
      await typeLine('rm -f /tmp/.ui57.sw?; seq 200 > /tmp/ui57')
      await typeLine('vim -u NONE /tmp/ui57')
      await sleep(1_500)
      const terminal = page.getByLabel(SCREEN.en.terminal, { exact: true })
      await terminal.hover()
      for (let notch = 0; notch < 5; notch++) {
        await page.mouse.wheel(0, 100)
        await sleep(200)
      }
      let mark = screen.received.length
      await page.keyboard.type(":echo line('.')")
      await page.keyboard.press('Enter')
      const echoed = await until(() => /(^|[^0-9])(\d+)\s*$/.test(screen.received.slice(mark).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ')), 10_000)
      const line = screen.received.slice(mark).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ').match(/(\d+)\s*$/)
      log(`UI-57 vim line after 5 wheel notches: ${line?.[1]} (seen ${echoed})`)
      expect(Number(line?.[1] ?? '0'), 'the wheel moved the cursor down').toBeGreaterThan(1)
      await page.screenshot({ path: `${RESULTS}/UI-57-vim-wheel.png` })
      await page.keyboard.type(':q')
      await page.keyboard.press('Enter')
      await sleep(1_000)

      mark = await typeLine(`python3 -c "import sys,tty; tty.setraw(0); print('RAW'+'MODE', flush=True); print(ord(sys.stdin.read(1)))"; stty sane`)
      expect(await until(() => /[\r\n]RAWMODE\r?\n/.test(screen.received.slice(mark)), 15_000), 'raw mode is on').toBe(true)
      const afterRaw = screen.received.length
      await page.keyboard.press('Control+V')
      const got = await until(() => /(^|[^0-9])22\r?\n/.test(screen.received.slice(afterRaw)), 15_000)
      log(`UI-57 Ctrl+V → ${JSON.stringify(screen.received.slice(afterRaw).slice(0, 60))}`)
      expect(got, 'Ctrl+V reaches the shell as byte 22').toBe(true)
      await page.screenshot({ path: `${RESULTS}/UI-57-en-hint.png` })
    })
    await leaveSession('en')

    await useLanguage(page, `/vms/${vmId}`, 'vi')
    await page.getByRole('tab', { name: 'Console', exact: true }).click()
    await expect(page.getByText(SCREEN.vi.keysHint, { exact: true })).toHaveCount(0)
    await connect('vi')
    await expect(page.getByText(SCREEN.vi.keysHint, { exact: true })).toHaveCount(1)
    await expect(page.getByText(SCREEN.vi.keysHint, { exact: true })).toBeVisible()
    await page.screenshot({ path: `${RESULTS}/UI-57-vi-hint.png` })
    await leaveSession('vi')
    await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
    if (screen.viewport !== null) {
      await page.setViewportSize(screen.viewport)
    }
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition (only a Running VM; the
  // addition is Adding, then Added or Failed; restartNeeded false for a VM made since vendor-data writes the sshd config) ·
  // OpenViCloud/titan-cloud-console:portal/src/components/vm/AddSshKeyDialog.tsx (AddSshKeyAction: the button disabled unless
  // canAddVmKeys; one checkbox #add-ssh-key-<id> per saved key, labelled with its name and fingerprint; Add disabled with none
  // picked; after the POST the dialog follows the addition: a badge with its status, vmKeyAddition.adding while Adding,
  // vmKeyAddition.added and, only when restartNeeded, vmKeyAddition.restartNeeded) · OpenViCloud/titan-cloud-console:portal/src/lib/vmState.ts
  // (canAddVmKeys: status === 'Running') · OpenViCloud/titan-cloud-console:portal/src/hooks/useVmKeyAdditions.ts (useCreateKeyAddition:
  // POST /v1/tenant/vms/{vmId}/key-additions {sshKeyIds}) · OpenViCloud/titan-cloud-console:portal/src/pages/VmDetailPage.tsx
  // (AddSshKeyAction in the header) · OpenViCloud/titan-cloud-console:portal/src/pages/DashboardPage.tsx (RecentActivity) ·
  // OpenViCloud/titan-cloud-console:portal/src/hooks/useActivity.ts (ACTION_KEYS: vm.add_keys_requested, vm.keys_added) ·
  // OpenViCloud/titan-cloud-console:portal/src/i18n/en.ts, OpenViCloud/titan-cloud-console:portal/src/i18n/vi.ts (vmKeyAddition,
  // activityActions.vmAddKeysRequested, activityActions.vmKeysAdded). Vietnamese adds the same key a second time: "Key added"
  // shows only after an addition of the open dialog, and a second addition of a key is a fair one (SSH-10).
  test('UI-40 Add SSH key: the dialog lists the saved keys, Add sends {sshKeyIds} and follows the addition from Adding to Added, the Dashboard feed shows the request and the outcome, in English then Vietnamese; a Stopped VM disables the button', async () => {
    test.skip(vmId === '', 'UI-35 made no VM')
    test.setTimeout(15 * 60_000)
    const vm = await waitVm('UI-40 vm runs', vmId, runs)
    test.skip(vm.status === 'Ready', 'N/A: the VM is Ready, not Running, and a key addition takes only Running (canAddVmKeys)')
    // UI-36 waits only for a shell, not for cloud-init: the guest takes a key once it answers SSH like SSH-08 asks.
    await untilSshAnswers(vmId, 'UI-40')

    const keyName = nameOf('keyui')
    const created = await call('tenant', 'POST', '/v1/tenant/ssh-keys', { name: keyName, publicKey: ed25519PublicKey(keyName) }, newKey())
    expectStatus(created, 201)
    const keyId = bodyOf(created).id as string
    try {
      const keys = await get('tenant', '/v1/tenant/ssh-keys') as Array<{ id: string, name: string, fingerprint: string }>
      expect(keys.some((k) => k.id === keyId), `${keyName} is listed`).toBe(true)
      log(`UI-40 key ${keyName} ${keyId}; ${keys.length} saved key(s)`)

      const page = await pageOf('tenant')
      for (const words of [ADD_KEY.en, ADD_KEY.vi]) {
        await useLanguage(page, `/vms/${vmId}`, words.lang)
        await expect(page.getByRole('heading', { name: namePw, exact: true })).toBeVisible()
        const open = page.getByRole('button', { name: words.addKey, exact: true })
        await expect(open).toBeEnabled()
        await open.click()
        const dialog = page.getByRole('dialog')
        await expect(dialog.getByRole('heading', { name: words.title, exact: true })).toBeVisible()
        await expect(dialog.getByText(words.description, { exact: true })).toBeVisible()
        for (const key of keys) {
          await expect(dialog.locator(`#add-ssh-key-${key.id}`)).toHaveAttribute('type', 'checkbox')
          const label = dialog.locator(`label[for="add-ssh-key-${key.id}"]`)
          await expect(label).toContainText(key.name)
          await expect(label).toContainText(key.fingerprint)
        }
        const submit = dialog.getByRole('button', { name: words.submit, exact: true })
        await expect(submit).toBeDisabled()
        await page.screenshot({ path: `${RESULTS}/UI-40-${words.lang}-dialog.png` })

        await dialog.locator(`#add-ssh-key-${keyId}`).check()
        await expect(submit).toBeEnabled()
        const sent = page.waitForResponse((res) => res.request().method() === 'POST'
          && new URL(res.url()).pathname === `/v1/tenant/vms/${vmId}/key-additions`)
        await submit.click()
        const response = await sent
        expect(response.request().postDataJSON()).toEqual({ sshKeyIds: [keyId] })
        expect(response.status(), 'POST /v1/tenant/vms/{vmId}/key-additions').toBe(202)
        const additionId = (await response.json()).keyAdditionId as string

        // The badge holds the status alone; "Adding the key to the VM…" beside it does not match the anchored pattern.
        const badge = dialog.getByText(/^(Adding|Added|Failed)$/)
        await expect(badge).toBeVisible()
        const first = await badge.textContent()
        if (first === 'Adding') {
          await expect(dialog.getByText(words.adding, { exact: true })).toBeVisible()
          await page.screenshot({ path: `${RESULTS}/UI-40-${words.lang}-adding.png` })
        } else {
          // The worker can finish before the dialog's first read of the addition.
          log(`UI-40 ${words.lang}: the dialog's first read was already ${first}; Adding was not on screen`)
        }
        await expect(badge).toHaveText(/^(Added|Failed)$/, { timeout: 5 * 60_000 })
        if ((await badge.textContent()) !== 'Added') {
          const addition = await get('tenant', `/v1/tenant/vms/${vmId}/key-additions/${additionId}`)
          throw new Error(`UI-40 ${words.lang}: addition ${additionId} ended ${addition.status}: ${addition.requestFailureReason}`)
        }
        await expect(dialog.getByText(words.added, { exact: true })).toBeVisible()
        await expect(dialog.getByText(words.restartNeeded, { exact: true })).toHaveCount(0)
        await page.screenshot({ path: `${RESULTS}/UI-40-${words.lang}-added.png` })
        log(`UI-40 ${words.lang} addition ${additionId}: POST {sshKeyIds: [${keyId}]} 202, badge ${first} then Added, "${words.added}", no restart sentence`)
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)

        await page.goto(PORTAL + '/', { waitUntil: 'networkidle' })
        const feed = page.locator('main').getByRole('listitem').filter({ hasText: namePw })
        await expect(feed.filter({ has: page.getByText(words.feedRequested, { exact: true }) }).first()).toBeVisible()
        await expect(feed.filter({ has: page.getByText(words.feedAdded, { exact: true }) }).first()).toBeVisible()
        await page.screenshot({ path: `${RESULTS}/UI-40-${words.lang}-dashboard.png` })
        log(`UI-40 ${words.lang} feed: "${words.feedRequested}", "${words.feedAdded}" for ${namePw}`)
      }

      const vms = await get('tenant', '/v1/tenant/vms') as Array<{ id: string, name: string, status: string }>
      const stopped = vms.find((v) => v.name.startsWith('rg-') && v.status === 'Stopped')
      if (stopped === undefined) {
        log('UI-40 Stopped VM: no rg-* VM is Stopped; the disabled button of a Stopped VM is not measured')
        test.info().annotations.push({ type: 'not measured', description: 'no rg-* VM is Stopped: the Add SSH key button of a Stopped VM' })
      } else {
        // pageOf() again after a wait on the API: a sign-in closes the old context (auth.ts headersOf).
        const pageStopped = await pageOf('tenant')
        await useLanguage(pageStopped, `/vms/${stopped.id}`, 'en')
        await expect(pageStopped.getByRole('heading', { name: stopped.name, exact: true })).toBeVisible()
        await expect(pageStopped.getByRole('button', { name: ADD_KEY.en.addKey, exact: true })).toBeDisabled()
        await pageStopped.screenshot({ path: `${RESULTS}/UI-40-stopped-disabled.png` })
        log(`UI-40 Stopped VM ${stopped.name} ${stopped.id}: Add SSH key disabled`)
      }
    } finally {
      expectStatus(await call('tenant', 'DELETE', `/v1/tenant/ssh-keys/${keyId}`), 204)
      log(`UI-40 key ${keyId} deleted`)
    }
  })
})
