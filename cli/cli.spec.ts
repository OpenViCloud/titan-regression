import { test, expect, type Page } from '@playwright/test'
import { spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { PORTAL, closeSessions, useBrowser } from './auth'
import { startLocalProxyIfNeeded } from './local-proxy'
import { API, RESULTS, bodyOf, call, expectStatus, get, log, newKey, pollUntil, sleep, startLog } from './api'
import { RUN, activityOf, countOf, createVm, deleteVmAndWait, envOf, existenceShape, getVm, listNetworks, readVolume, runNetwork, runs,
  vmShape, volumeShape, waitNetwork, waitVm, waitVolume } from './fixtures'
import { cleanUp } from './clean-up'
import { newSecret } from './token'
import { incusName } from './incus-names'
import { BINARY, CLI_HOME, CliSshChain, type CliResult, cliAuthUrl, cliEnv, run, runCli, runWithStdin, setCliAuthUrl,
  sshOptions, untilGuestAnswers, waitForBinary } from './cli-ssh'

// Cases CLI-01..18, CLI-20..23, CLI-29..44 of plan.md, in eight describes that run in this order: 'cli' (CLI-01..03, CLI-06..11),
// 'cli catalog' (CLI-05), 'cli lifecycle' (CLI-12..17, CLI-20..23, CLI-36..41, CLI-43), 'cli network' (CLI-29..35),
// 'cli load balancer' (CLI-42), 'cli unknown subcommands' (CLI-44), 'cli api token' (CLI-18), 'cli logout' (CLI-04).
// CLI-36..41 and CLI-43 need a running VM of the tenant, so they ride the lifecycle VM. The binary is not in the image: when
// this spec logs BINARY_WAIT the agent copies `openvicloud` built for the pod's architecture from the CLI commit the
// release measures to /work/bin/openvicloud, checks sha256, then touches /work/bin/openvicloud.ready
// (OpenViCloud/titan-ops:.claude/shared/regression-suite.md §Runner).
// Tokens stay in this process.
//
// Login and the binary wait are file-level (outside every describe): Playwright restarts the worker process after
// any failed test in this file (workers: 1, fullyParallel: false — OpenViCloud/titan-local-cluster:base/regression-runner/runner-configmap.yaml),
// which drops module state (authUrl, browserRef) and re-runs only the hooks of describes that still have tests
// left — a root-level beforeAll runs again, a nested one does not. The CLI's own session lives on disk under
// CLI_HOME and survives a worker restart, so login happens at most once. A red case in CLI-06..11's serial chain
// skips the rest of the chain, so CLI-05, CLI-12..18, CLI-29..44 and CLI-04 sit in their own describes. CLI-10, the long idle
// session the edge sometimes cuts, is last of the chain. CLI-04 is last of all because it logs the CLI out.
// The CLI runner and the bodies of CLI-06..11 are in lib/cli-ssh.ts, shared with cli/edge/cli-edge.spec.ts.

// Keycloak's device page: confirm the code, sign in, grant. Each step looks for what is on screen, since the pages
// shown depend on the Keycloak version and on whether this browser is already signed in.
async function confirmOnTheWeb(page: Page, link: string, cliDone: () => boolean): Promise<void> {
  await page.goto(link, { waitUntil: 'domcontentloaded' })
  for (let step = 0; step < 12; step++) {
    if (cliDone()) {
      return
    }
    await page.waitForLoadState('domcontentloaded')
    const username = page.locator('#username, input[name="username"]').first()
    const askedToSignIn = await username.isVisible().catch(() => false)
    if (askedToSignIn) {
      await username.fill(process.env.BETA_USER_USERNAME || 'beta-user')
      const password = process.env.BETA_USER_PASSWORD
      if (!password) {
        throw new Error('BETA_USER_PASSWORD is not set — the runner injects it')
      }
      await page.locator('#password, input[name="password"]').first().fill(password)
      await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click()
      continue
    }
    const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160)
    if (/success|you may close|can close|device login successful/i.test(body)) {
      log(`web step ${step}: finished`)
      return
    }
    const confirm = page.getByRole('button', { name: /^(yes|grant|accept|submit|continue|confirm|sign in)/i }).first()
    const confirmInput = page.locator('#kc-login, input[type="submit"][name="accept"], input[type="submit"]').first()
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click()
      continue
    }
    if (await confirmInput.isVisible().catch(() => false)) {
      await confirmInput.click()
      continue
    }
    await page.waitForTimeout(2000)
  }
}

const chain = new CliSshChain('/work/ssh-cli', `rg-vmcli-${RUN}`, `rg-ssh-cli-${RUN}`)

// --- raw-text comparison for CLI-05: a `decimal`/json.Number field must match to every digit, which JSON.parse
// would not preserve (it normalizes "1.50" to 1.5). Both sides are read as text, never parsed.
function rawNumberField(json: string, id: string, field: string): string {
  const idIndex = json.indexOf(`"id": "${id}"`) !== -1 ? json.indexOf(`"id": "${id}"`) : json.indexOf(`"id":"${id}"`)
  expect(idIndex, `object with id ${id} in: ${json.slice(0, 200)}`).toBeGreaterThanOrEqual(0)
  // The object a field belongs to is bounded by the nearest enclosing braces around its id.
  const objectStart = json.lastIndexOf('{', idIndex)
  const objectEnd = json.indexOf('}', idIndex)
  const object = json.slice(objectStart, objectEnd + 1)
  const match = object.match(new RegExp(`"${field}"\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?)`))
  expect(match, `field ${field} of ${id} in: ${object}`).not.toBeNull()
  return match![1]
}

// File-level, outside every describe: Playwright only re-runs the beforeAll of a describe that still has tests
// left after a worker restart, but a root-level beforeAll runs again regardless of which describe failed. authUrl
// and the terms-acceptance setup must be in place for every describe below, including one that runs in a fresh
// worker after CLI-06..11 already passed in the previous one.
test.beforeAll(async ({ browser }) => {
  test.setTimeout(10 * 60_000)
  startLog('cli')
  useBrowser(browser)
  fs.mkdirSync(CLI_HOME, { recursive: true })
  // The CLI's issuer is the portal's Keycloak realm (the portal reads it from /config.json at start).
  await startLocalProxyIfNeeded(PORTAL)
  const config = await (await fetch(`${PORTAL}/config.json`)).json() as { keycloakUrl: string, keycloakRealm: string }
  setCliAuthUrl(`${config.keycloakUrl}/realms/${config.keycloakRealm}`)
  log(`cli auth url ${cliAuthUrl()}`)
  // The CLI refuses every command until the current terms are accepted (OpenViCloud/titan-cli:command/root.go Deps.Client,
  // Deps.mustAcceptTerms).
  const consent = await get('tenant', '/v1/legal/consent-status')
  if (consent.mustAcceptTerms) {
    expectStatus(await call('tenant', 'POST', '/v1/legal/acceptance'), 204)
    log('setup: beta-user accepted the current terms')
  }
  await waitForBinary()
})

test.afterAll(async () => {
  // No logout here: this hook also runs if a worker dies mid-file. CLI-04, in the last describe below,
  // is the one place that logs out.
  await closeSessions()
})

test.describe.serial('cli', () => {
  test.describe.configure({ timeout: 25 * 60_000 })

  // OpenViCloud/titan-cli:command/version.go versionInfo, NewVersion — the build and the endpoints it targets
  test('CLI-01 version prints the build and the env endpoints', async () => {
    const result = await runCli(['version', '-o', 'json'])
    log(`CLI-01 exit=${result.code} ${result.stdout.trim()}`)
    expect(result.code).toBe(0)
    const info = JSON.parse(result.stdout)
    expect(info.api).toBe(API)
    expect(info.auth).toBe(cliAuthUrl())
    expect(info.version.length).toBeGreaterThan(0)
  })

  // titan-ops features/cli/design.md#login-on-the-web; OpenViCloud/titan-cli:command/tenant/tenant.go newGet — the fields
  // `tenant get` shows
  test('CLI-02 login on the web, then `tenant get` answers what the API answers', async ({ browser }) => {
    const login = spawn(BINARY, ['auth', 'login'], { env: cliEnv() })
    let loginOut = ''
    let loginErr = ''
    let loginCode: number | null = null
    login.stdout.on('data', (chunk) => { loginOut += chunk.toString() })
    login.stderr.on('data', (chunk) => { loginErr += chunk.toString() })
    login.on('close', (code) => {
      let exit = -1
      if (code !== null) {
        exit = code
      }
      loginCode = exit
    })
    let link = ''
    for (let i = 0; i < 60 && link === ''; i++) {
      const match = loginErr.match(/(https?:\/\/\S*user_code=\S+)/)
      if (match !== null) {
        link = match[1]
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    expect(link, `the CLI must print the device link; stderr: ${loginErr}`).not.toEqual('')
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const web = await context.newPage()
    await confirmOnTheWeb(web, link, () => loginCode !== null)
    for (let i = 0; i < 90 && loginCode === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    // Only once the CLI holds its token: the page is then past the sign-in form.
    if (loginOut.includes(`Logged in to ${API} as`)) {
      await web.screenshot({ path: `${RESULTS}/CLI-02-device-granted.png` })
    }
    await context.close()
    log(`CLI-02 login exit=${loginCode} stdout="${loginOut.trim()}"`)
    expect(loginCode).toBe(0)
    expect(loginOut).toContain(`Logged in to ${API} as`)

    const result = await runCli(['tenant', 'get', '-o', 'json'])
    expect(result.code, result.stderr).toBe(0)
    const fromCli = JSON.parse(result.stdout)
    const fromApi = await get('tenant', '/v1/tenant')
    for (const field of ['id', 'name', 'status', 'maxVms', 'maxNetworks']) {
      expect(fromCli[field], field).toEqual(fromApi[field])
    }
    fs.writeFileSync(`${RESULTS}/cli-tenant-get.txt`, (await runCli(['tenant', 'get'])).stdout)
  })

  // OpenViCloud/titan-cli:command/auth/auth.go newStatus — who, and where
  test('CLI-03 `auth status` names beta-user and this env', async () => {
    const result = await runCli(['auth', 'status', '-o', 'json'])
    log(`CLI-03 exit=${result.code} ${result.stdout.trim()}`)
    expect(result.code).toBe(0)
    const info = JSON.parse(result.stdout)
    expect(info.username).toBe(process.env.BETA_USER_USERNAME || 'beta-user')
    expect(info.api).toBe(API)
  })

  // --- vm ssh: a VM with the tenant's key, reached through the CLI's tunnel ---------------------------------------
  // Key pairs are made in the pod for this run and never leave it. Every attempt that opens a session on a running VM
  // is one vm.ssh_requested row (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmSshEndpoint.cs HandleAsync records
  // it once the guest's SSH server has spoken, before the upgrade; a refusal records nothing).

  // OpenViCloud/titan-cli:command/vm/vm.go SshArgs (ssh's arguments) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmSshEndpoint.cs (OpenVmSshEndpoint) ·
  // The bodies of CLI-06..11 live in lib/cli-ssh.ts: cli/edge/cli-edge.spec.ts runs the same chain on the release environment.
  test('CLI-06 `vm ssh` reaches a running VM with the tenant\'s key; known_hosts keeps it under openvicloud-<id>', async () => {
    await chain.cli06()
  })

  test('CLI-07 scp through the tunnel carries 1 MiB each way unchanged', async () => {
    await chain.cli07()
  })

  test('CLI-08 a key the VM does not hold is refused with exit 255 and leaves no process in the guest', async () => {
    await chain.cli08()
  })

  test('CLI-09 the remote command\'s exit code is the CLI\'s exit code', async () => {
    await chain.cli09()
  })

  test('CLI-11 refusals: a plain GET, an unknown VM, a stopped VM; activity counts the sessions opened', async () => {
    await chain.cli11()
  })

  // Last of the chain: if the edge cuts this long session, no later case goes unmeasured.
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Sessions/ShellRelay.cs ShellRelayOptions.Default (IdleTimeout): only 30 minutes without a byte either way ends a session
  test('CLI-10 a session with no byte for 5 minutes stays open', async () => {
    await chain.startAgainAndReach()
    const started = Date.now()
    const result = await chain.vmSsh('rg-key', 'yes', ['sleep 330; echo alive'])
    const seconds = Math.round((Date.now() - started) / 1000)
    log(`CLI-10 exit=${result.code} stdout="${result.stdout.trim()}" after ${seconds} s`)
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('alive')
    expect(seconds).toBeGreaterThanOrEqual(330)
  })

  test.afterAll(async () => {
    await chain.cleanUp()
  })
})

// --- CLI-05: catalog commands, matched field by field against the API they read -------------------------------
// Runs outside the serial VM/ssh chain: a catalog read does not depend on CLI-06..11, and must not be skipped when a
// case of that chain goes red.
test.describe('cli catalog', () => {
  // OpenViCloud/titan-cli:command/catalog/catalog.go NewCluster (cluster list) ·
  // titan-ops architecture/money-and-wallet.md#money-is-long-vnd (the money-of-tenant part
  // of CLI-05 is CLI-43 in plan.md, not this test)
  test('CLI-05 cluster/template/size list match GET /v1/clusters, /v1/templates, /v1/vm-offerings to every digit', async () => {
    const { clusterId } = await envOf()

    const clusterResult = await runCli(['cluster', 'list', '-o', 'json'])
    expect(clusterResult.code, clusterResult.stderr).toBe(0)
    const clustersFromCli = JSON.parse(clusterResult.stdout) as Array<{ id: string, name: string }>
    const clustersFromApi = await get('anonymous', '/v1/clusters') as Array<{ id: string, name: string }>
    expect(clustersFromCli.map((z) => z.id).sort()).toEqual(clustersFromApi.map((z) => z.id).sort())
    for (const cluster of clustersFromApi) {
      const fromCli = clustersFromCli.find((z) => z.id === cluster.id)
      expect(fromCli, cluster.id).toBeTruthy()
      expect(fromCli!.name).toBe(cluster.name)
    }

    const templateResult = await runCli(['template', 'list', '--cluster', clusterId, '-o', 'json'])
    expect(templateResult.code, templateResult.stderr).toBe(0)
    const templatesFromCli = JSON.parse(templateResult.stdout) as Array<{ id: string, name: string, os: string, diskGb: number }>
    const templatesFromApi = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Array<{ id: string, name: string, os: string, diskGb: number }>
    expect(templatesFromCli.map((t) => t.id).sort()).toEqual(templatesFromApi.map((t) => t.id).sort())
    for (const template of templatesFromApi) {
      const fromCli = templatesFromCli.find((t) => t.id === template.id)
      expect(fromCli, template.id).toBeTruthy()
      expect(fromCli!.name).toBe(template.name)
      expect(fromCli!.os).toBe(template.os)
      expect(fromCli!.diskGb).toBe(template.diskGb)
    }

    // Prices are `decimal` server-side (OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmOffering/Contracts/VmOfferingQueryResult.cs VmOfferingQueryResult)
    // and json.Number in the CLI (OpenViCloud/titan-cli:api/client.gen.go VmOfferingQueryResult):
    // both keep every digit on the wire. JSON.parse would renormalize "1.50" to 1.5, so the
    // price is compared as raw text, not parsed.
    const sizeResult = await runCli(['size', 'list', '-o', 'json'])
    expect(sizeResult.code, sizeResult.stderr).toBe(0)
    const sizesFromCli = JSON.parse(sizeResult.stdout) as Array<{ id: string, name: string, vcpu: number, memoryMb: number }>
    const offeringsReply = await call('anonymous', 'GET', '/v1/vm-offerings')
    expectStatus(offeringsReply, 200)
    const offeringsFromApi = bodyOf(offeringsReply) as Array<{ id: string, name: string, vcpu: number, memoryMb: number }>
    expect(sizesFromCli.map((s) => s.id).sort()).toEqual(offeringsFromApi.map((o) => o.id).sort())
    for (const offering of offeringsFromApi) {
      const fromCli = sizesFromCli.find((s) => s.id === offering.id)
      expect(fromCli, offering.id).toBeTruthy()
      expect(fromCli!.name).toBe(offering.name)
      expect(fromCli!.vcpu).toBe(offering.vcpu)
      expect(fromCli!.memoryMb).toBe(offering.memoryMb)
      expect(rawNumberField(sizeResult.stdout, offering.id, 'pricePerHour'))
        .toBe(rawNumberField(offeringsReply.text, offering.id, 'pricePerHour'))
    }

    // The table form: OpenViCloud/titan-cli:command/catalog/catalog.go NewSize (Printer.Table headers ID, NAME, VCPU,
    // MEMORY MB, PRICE/HOUR) · OpenViCloud/titan-cli:output/printer.go (Printer.Table: tabwriter, padding 2, so columns
    // are two or more spaces apart while MEMORY MB holds one).
    const tableResult = await runCli(['size', 'list'])
    expect(tableResult.code, tableResult.stderr).toBe(0)
    const tableLines = tableResult.stdout.split('\n').filter((line) => line.trim() !== '')
    log(`CLI-05 size list table header: ${tableLines[0]}`)
    expect(tableLines[0].trim().split(/\s{2,}/)).toEqual(['ID', 'NAME', 'VCPU', 'MEMORY MB', 'PRICE/HOUR'])
    expect(tableLines.length - 1).toBe(offeringsFromApi.length)
    log(`CLI-05 clusters=${clustersFromApi.length} templates=${templatesFromApi.length} sizes=${offeringsFromApi.length}`)
  })
})

// --- CLI-12..17, CLI-20..23, CLI-36..41, CLI-43: ssh-key + VM lifecycle commands, on the run's network ----------
// A separate key pair and ssh directory from CLI-06..11's: registering the same public key twice is 409
// SSH_KEY_EXISTS, and the chain counts the sessions it opened, which CLI-11 already checked against the activity feed.
// Order: CLI-12, CLI-13, CLI-14, CLI-13's ssh, CLI-22, CLI-16, CLI-21, CLI-36, CLI-37, CLI-38, CLI-39, CLI-40, CLI-41,
// CLI-43, CLI-15, CLI-20, CLI-23, CLI-17. CLI-36..41 and CLI-43 use CLI-13's VM while it runs, after CLI-21 and before
// CLI-15 renames and deletes it. Dev's Incus host has 4 GiB, so one VM of this describe runs at a time: CLI-06..11's
// VM is deleted in the 'cli' describe's afterAll, and CLI-20's starts only after CLI-15 deleted CLI-13's.

// `vm stop <name> --wait` with the spec's clock around it. The two marks and the instance name are what the agent reads
// the worker log by: `kubectl logs … --since-time=<from>`, lines whose `object` is the instance
// (OpenViCloud/titan-incus-worker:resource/vm/action.go Action.Run logs "the guest did not shut down; powering off").
// toISOString() is RFC 3339 in UTC.
async function timedStop(caseId: string, vmId: string, vmName: string): Promise<{ result: CliResult, ms: number }> {
  const instance = incusName('vm', vmId)
  const from = new Date()
  log(`${caseId} stop from=${from.toISOString()} instance=${instance}`)
  const result = await runCli(['vm', 'stop', vmName, '--wait'])
  const to = new Date()
  const ms = to.getTime() - from.getTime()
  log(`${caseId} stop to=${to.toISOString()} instance=${instance} seconds=${(ms / 1000).toFixed(1)} exit=${result.code} ` +
    `stdout="${result.stdout.trim()}" stderr="${result.stderr.trim()}"`)
  return { result, ms }
}

// Like runWithStdin() of lib/cli-ssh.ts, but stdin is a file (the shell's `< <file>`), so the CLI reads it to its end.
function runWithStdinFrom(args: string[], path: string): Promise<CliResult> {
  const fd = fs.openSync(path, 'r')
  return new Promise((resolve) => {
    const child = spawn(BINARY, args, { env: cliEnv(), stdio: [fd, 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr!.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('close', (code) => {
      fs.closeSync(fd)
      let exit = -1
      if (code !== null) {
        exit = code
      }
      resolve({ code: exit, stdout, stderr })
    })
  })
}

// A VM waiting on a create, start, stop or snapshot refuses a delete
// (OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Deletion.cs Vm.Delete): wait until it is at rest first.
async function deleteOnceSettled(label: string, vmId: string): Promise<void> {
  const waiting = ['Creating', 'Starting', 'Stopping', 'Snapshotting']
  const vm = await waitVm(`${label} settled`, vmId, (v) => !waiting.includes(v.status))
  if (vm.status === 'Deleting') {
    await waitVm(`${label} deleted`, vmId, (v) => v.status === 'Deleted')
    return
  }
  await deleteVmAndWait(vmId)
}

// --- shared by the lifecycle, network and load balancer describes ----------------------------------------------

// The rows of a Printer.Table in table form, the header first: tabwriter pads every column but the last to its widest
// cell plus two spaces (OpenViCloud/titan-cli:output/printer.go Printer.Table), so cells are two or more spaces apart
// while one cell (`TCP 80->8080`, `ATTACHED TO`) may hold a single space.
function tableOf(stdout: string): string[][] {
  return stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.trim().split(/\s{2,}/))
}

// The value of a `Name: value` line of Printer.Object in table form; null when there is no such line.
function fieldOf(stdout: string, name: string): string | null {
  const line = stdout.split('\n').find((l) => l.startsWith(`${name}:`))
  if (line === undefined) {
    return null
  }
  return line.slice(name.length + 1).trim()
}

// Statuses that hold no slot of a cap, counted as SMOKE-05 and BAK-39 count them; a copy an admin restored from a
// backup is outside the quota too (titan-ops features/backup/design.md#restore-as-new-resource).
const OUTSIDE_QUOTA = new Set(['Deleting', 'Deleted', 'NotFound', 'Failed'])

function occupying(rows: any[]): number {
  return rows.filter((r) => !OUTSIDE_QUOTA.has(r.status) && r.restoredFromBackup !== true).length
}

async function quotaRowOf(tenantId: string): Promise<any> {
  const row = (await get('admin', '/v1/tenants') as any[]).find((t) => t.id === tenantId)
  expect(row, `tenant ${tenantId} in GET /v1/tenants`).toBeDefined()
  return row
}

// maxVms and maxNetworks are mandatory in the body, so they are sent as they are now; a cap not sent keeps its value
// (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Tenant/UpdateTenantQuotaEndpoint.cs UpdateQuotaValidator, UpdateQuotaRequest).
async function patchQuota(tenantId: string, caps: Record<string, number>): Promise<void> {
  const row = await quotaRowOf(tenantId)
  const body = { maxVms: row.maxVms, maxNetworks: row.maxNetworks, ...caps }
  log(`quota ← ${JSON.stringify(body)}`)
  expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, body), 204)
}

// Waits for the network's request to end, asks for its delete if it still wants to exist, waits for Deleted.
async function deleteNetwork(id: string): Promise<void> {
  const settled = await waitNetwork(`network ${id} at rest`, id, (n) => n.status !== 'Creating' && n.status !== 'Deleting')
  if (settled.status !== 'Deleted') {
    expectStatus(await call('tenant', 'DELETE', `/v1/tenant/networks/${id}`), 202)
  }
  await waitNetwork(`network ${id} deleted`, id, (n) => n.status === 'Deleted')
}

// A volume or a volume snapshot waiting on its own command (OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Volume/Volume.cs,
// OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Volume/Entities/VolumeSnapshot.cs).
function volumePending(v: any): boolean {
  return ['Creating', 'Attaching', 'Detaching', 'Deleting'].includes(v.status)
}

async function volumeSnapshotsOf(volumeId: string): Promise<any[]> {
  return await get('tenant', `/v1/tenant/volumes/${volumeId}/snapshots`) as any[]
}

// The list leaves Deleted snapshots out (OpenViCloud/titan-control-plane:Titan.Infrastructure/Repositories/VolumeSnapshotRepository.cs FindByVolumeIdAsync).
async function readVolumeSnapshot(volumeId: string, id: string): Promise<any> {
  return (await volumeSnapshotsOf(volumeId)).find((s) => s.id === id) ?? { status: 'Deleted' }
}

// Through the API, for a clean-up: detach, delete its snapshots (a volume with one is refused,
// OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Volume/Volume.Deletion.cs VOLUME_HAS_SNAPSHOTS), delete it.
async function removeVolume(id: string): Promise<void> {
  const volume = await waitVolume(`volume ${id} at rest`, id, (v) => !volumePending(v))
  if (volume.status === 'Deleted') {
    return
  }
  if (volume.currentAttachedVmId !== null) {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/volumes/${id}/detach`), 202)
    await waitVolume(`volume ${id} detached`, id, (v) => v.currentAttachedVmId === null && !volumePending(v))
  }
  for (const snapshot of await volumeSnapshotsOf(id)) {
    const read = () => readVolumeSnapshot(id, snapshot.id)
    if (snapshot.status !== 'Deleting') {
      await pollUntil(`snapshot ${snapshot.id} at rest`, read, (s) => s.status !== 'Creating', existenceShape)
      expectStatus(await call('tenant', 'DELETE', `/v1/tenant/volumes/${id}/snapshots/${snapshot.id}`), 202)
    }
    await pollUntil(`snapshot ${snapshot.id} deleted`, read, (s) => s.status === 'Deleted', existenceShape)
  }
  expectStatus(await call('tenant', 'DELETE', `/v1/tenant/volumes/${id}`), 202)
  await waitVolume(`volume ${id} deleted`, id, (v) => v.status === 'Deleted')
}

// GET by id keeps a deleted load balancer with status Deleted, or answers 404 (OpenViCloud/titan-cli:command/loadbalancer/loadbalancer.go
// settle reads both as gone).
async function readLoadBalancer(id: string): Promise<any> {
  const reply = await call('tenant', 'GET', `/v1/tenant/load-balancers/${id}`)
  if (reply.status === 404) {
    return { status: 'Deleted' }
  }
  expectStatus(reply, 200)
  return bodyOf(reply)
}

// Through the API, for a clean-up: wait for its request to end, delete, wait until gone.
async function removeLoadBalancer(id: string): Promise<void> {
  const settled = await pollUntil(`load balancer ${id} at rest`, () => readLoadBalancer(id),
    (lb) => !['Creating', 'Updating'].includes(lb.status), existenceShape)
  if (settled.status !== 'Deleting' && settled.status !== 'Deleted') {
    expectStatus(await call('tenant', 'DELETE', `/v1/tenant/load-balancers/${id}`), 202)
  }
  await pollUntil(`load balancer ${id} deleted`, () => readLoadBalancer(id), (lb) => lb.status === 'Deleted', existenceShape)
}

// Every load balancer of the tenant that carries this name and is not deleted: what a refused create must not have left.
async function loadBalancersNamed(name: string): Promise<any[]> {
  return (await get('tenant', '/v1/tenant/load-balancers') as any[]).filter((lb) => lb.name === name && lb.status !== 'Deleted')
}

// --- CLI-43: the JSON a read command prints against the answer of its route ------------------------------------
// The CLI decodes the answer into its generated types and encodes them again (OpenViCloud/titan-cli:output/printer.go
// Printer.Object, Printer.Table): a null field comes back absent, a time comes back in Go's RFC 3339 form (`Z` for
// +00:00, trailing zeros of the fraction dropped), a decimal keeps its digits as json.Number. So absent equals null,
// two times are equal at the same instant to the nanosecond, and numbers compare by value.
const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/

function instantOf(text: string): string | null {
  const match = INSTANT.exec(text)
  if (match === null) {
    return null
  }
  const seconds = Date.parse(`${match[1]}${match[3]}`)
  if (Number.isNaN(seconds)) {
    return null
  }
  return `${seconds / 1000}.${(match[2] ?? '').padEnd(9, '0')}`
}

// The paths where the two differ; a path in `skip` (`$.balance`) is not compared.
function jsonDifferences(cli: unknown, api: unknown, skip: Set<string>, path = '$'): string[] {
  if (skip.has(path)) {
    return []
  }
  const absent = (value: unknown) => value === null || value === undefined
  if (absent(cli) && absent(api)) {
    return []
  }
  const shown = (value: unknown) => (JSON.stringify(value) ?? 'absent').slice(0, 160)
  const differ = [`${path}: cli ${shown(cli)}, api ${shown(api)}`]
  if (Array.isArray(api) || Array.isArray(cli)) {
    if (!Array.isArray(api) || !Array.isArray(cli)) {
      return differ
    }
    if (api.length !== cli.length) {
      return [`${path}: cli has ${cli.length} items, api ${api.length}`]
    }
    return api.flatMap((item, i) => jsonDifferences(cli[i], item, skip, `${path}[${i}]`))
  }
  if (typeof api === 'object' && api !== null && typeof cli === 'object' && cli !== null) {
    const keys = new Set([...Object.keys(api), ...Object.keys(cli)])
    return [...keys].flatMap((key) => jsonDifferences((cli as any)[key], (api as any)[key], skip, `${path}.${key}`))
  }
  if (typeof api === 'string' && typeof cli === 'string') {
    const apiInstant = instantOf(api)
    const cliInstant = instantOf(cli)
    if (apiInstant !== null && cliInstant !== null) {
      return apiInstant === cliInstant ? [] : differ
    }
  }
  return cli === api ? [] : differ
}

test.describe.serial('cli lifecycle', () => {
  test.describe.configure({ timeout: 25 * 60_000 })

  const LIFECYCLE_SSH_DIR = '/work/ssh-cli-lifecycle'
  const CONSOLE_PASSWORD_DIR = '/work/cli-console-password'
  const KEY_NAME = `rg-cli-${RUN}`
  const VM2_NAME = `rg-vmcli2-${RUN}`
  const VM3_NAME = `rg-vmcli3-${RUN}`
  const VM4_NAME = `rg-vmcli4-${RUN}`
  const VM5_NAME = `rg-vmcli5-${RUN}`
  const HOST_KEYS = ['/etc/ssh/ssh_host_rsa_key', '/etc/ssh/ssh_host_ecdsa_key', '/etc/ssh/ssh_host_ed25519_key']
  let lifecycleKeyId = ''
  let lifecycleVmId = ''
  let extraVmId = ''
  let consoleVmId = ''
  // CLI-13's `vm ssh … id -un`: its first run is CLI-14's wait for the guest after the stop and start.
  let cli13Ssh: CliResult | null = null
  // CLI-21 measured a stop of 30 s or more: the 5-minute part of CLI-15's delete is measured only then.
  let cli21Measured = false
  // CLI-23: the user data file of CLI-20's first create, and what the API read back for that VM.
  const USER_DATA_DIR = '/work/cli-user-data'
  const VM6_NAME = `rg-vmcli6-${RUN}`
  const CLI23_USER_DATA = `#cloud-config\n# rg-${RUN} ✓ tiếng Việt\n`
  let cli23UserData: string | null = null
  // CLI-36..41: a volume of the run attached to VM2_NAME and its snapshot, VM2_NAME's own snapshot, a load balancer the
  // server refuses. CLI-36 raises maxVolumes; CLI-40 gives it back.
  const VOL_NAME = `rg-volcli-${RUN}`
  const VOL2_NAME = `rg-volcli2-${RUN}`
  const VOL3_NAME = `rg-volcli3-${RUN}`
  const VOL_SNAPSHOT = `rg-vsncli-${RUN}`
  const VM_SNAPSHOT = `rg-vmsncli-${RUN}`
  const LB_NAME = `rg-lbcli-${RUN}`
  const NOPE = `rg-nope-${RUN}`
  let lifecycleTenantId = ''
  let maxVolumesBefore: number | null = null
  let volumeId = ''
  let volume3Id = ''
  const refusedLbIds: string[] = []
  // Volumes a refused create left after all: deleted in afterAll.
  const strayVolumeIds: string[] = []

  async function giveBackMaxVolumes(): Promise<void> {
    if (maxVolumesBefore !== null) {
      await patchQuota(lifecycleTenantId, { maxVolumes: maxVolumesBefore })
      maxVolumesBefore = null
    }
  }

  async function volumesNamed(name: string): Promise<any[]> {
    return (await get('tenant', '/v1/tenant/volumes') as any[]).filter((v) => v.name === name)
  }

  test.afterAll(async () => {
    fs.rmSync(CONSOLE_PASSWORD_DIR, { recursive: true, force: true })
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true })
    const steps: Array<[string, () => Promise<void>]> = []
    for (const id of refusedLbIds) {
      steps.push([`delete load balancer ${id}`, () => removeLoadBalancer(id)])
    }
    for (const id of [...strayVolumeIds, volume3Id, volumeId]) {
      if (id !== '') {
        steps.push([`delete volume ${id}`, () => removeVolume(id)])
      }
    }
    steps.push(['give back maxVolumes', () => giveBackMaxVolumes()])
    if (extraVmId !== '') {
      steps.push([`delete VM ${extraVmId}`, () => deleteVmAndWait(extraVmId)])
    }
    if (consoleVmId !== '') {
      steps.push([`delete VM ${consoleVmId}`, () => deleteOnceSettled('afterAll console VM', consoleVmId)])
    }
    if (lifecycleVmId !== '') {
      steps.push([`delete VM ${lifecycleVmId}`, () => deleteVmAndWait(lifecycleVmId)])
    }
    if (lifecycleKeyId !== '') {
      steps.push([`delete SSH key ${lifecycleKeyId}`, async () => {
        expectStatus(await call('tenant', 'DELETE', `/v1/tenant/ssh-keys/${lifecycleKeyId}`), 204)
      }])
    }
    await cleanUp(steps)
  })

  // OpenViCloud/titan-cli:command/sshkey/sshkey.go newAdd (add), newList (list) · titan-ops features/vm/design.md#ssh-key
  test('CLI-12 `ssh-key add` then `ssh-key list` shows the fingerprint ssh-keygen computes for the same file', async () => {
    fs.rmSync(LIFECYCLE_SSH_DIR, { recursive: true, force: true })
    fs.mkdirSync(LIFECYCLE_SSH_DIR, { recursive: true })
    const made = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', KEY_NAME, '-f', `${LIFECYCLE_SSH_DIR}/key`])
    expect(made.code, made.stderr).toBe(0)

    const added = await runCli(['ssh-key', 'add', KEY_NAME, '--public-key-file', `${LIFECYCLE_SSH_DIR}/key.pub`])
    log(`CLI-12 add exit=${added.code} ${added.stdout.trim()}`)
    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toMatch(/ID:/)

    const keygen = await run('ssh-keygen', ['-lf', `${LIFECYCLE_SSH_DIR}/key.pub`])
    expect(keygen.code, keygen.stderr).toBe(0)
    const expectedFingerprint = keygen.stdout.trim().split(' ')[1]

    const listed = await runCli(['ssh-key', 'list', '-o', 'json'])
    expect(listed.code, listed.stderr).toBe(0)
    const keys = JSON.parse(listed.stdout) as Array<{ id: string, name: string, fingerprint: string }>
    const key = keys.find((k) => k.name === KEY_NAME)
    expect(key, `${KEY_NAME} in ${listed.stdout}`).toBeTruthy()
    lifecycleKeyId = key!.id
    log(`CLI-12 fingerprint cli=${key!.fingerprint} ssh-keygen=${expectedFingerprint}`)
    expect(key!.fingerprint).toBe(expectedFingerprint)
    expect(key!.fingerprint).toMatch(/^SHA256:/)
  })

  // OpenViCloud/titan-cli:command/vm/lifecycle.go newCreate, waitFor (create --wait) — create by name, size m. Its
  // `vm ssh … id -un` runs after CLI-14, which must stop the VM before any SSH session.
  test('CLI-13 `vm create --wait` reaches Running/Ready and matches the API', async () => {
    test.setTimeout(15 * 60_000)
    const { clusterId, templateId } = await envOf()
    const network = await runNetwork()
    const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Array<{ id: string, name: string }>
    const template = templates.find((t) => t.id === templateId)
    expect(template, `template ${templateId} must still be listed in cluster ${clusterId}`).toBeTruthy()
    const templateName = template!.name

    const created = await runCli(['vm', 'create', VM2_NAME, '--cluster', clusterId, '--network', network.name,
      '--template', templateName, '--size', 'm', '--ssh-key', KEY_NAME, '--wait', '--timeout', '10m'])
    log(`CLI-13 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
    const idMatch = created.stdout.match(/^ID:\s+(\S+)/m)
    if (idMatch !== null) {
      lifecycleVmId = idMatch[1]
    }
    expect(created.code, created.stderr).toBe(0)
    expect(created.stdout).toMatch(/Status:\s+(Running|Ready)\s*$/m)
    expect(idMatch, created.stdout).not.toBeNull()
    const fromApi = await getVm(lifecycleVmId)
    log(`CLI-13 api ${vmShape(fromApi)}`)
    expect(['Running', 'Ready']).toContain(fromApi.status)
  })

  // OpenViCloud/titan-cli:command/vm/lifecycle.go newStop, newStart, waitFor (stop/start --wait) ·
  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-incus-worker:resource/vm/action.go (Action.Run,
  // isShutdownNotDone). A stop right after create catches the guest mid-boot, before cloud-init has its host keys on
  // disk; whether the worker powered it off (default stop timeout 120 s) is the agent's read of the worker log between
  // the two marks timedStop() logs. Either way the host keys must survive.
  test('CLI-14 stop at once after create, then start: `vm ssh` gets in and the three host keys are not empty', async () => {
    test.setTimeout(25 * 60_000)
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    const { result: stopped } = await timedStop('CLI-14', lifecycleVmId, VM2_NAME)
    expect(stopped.code, stopped.stderr).toBe(0)
    expect(stopped.stdout).toMatch(/Status:\s+Stopped\s*$/m)

    const started = await runCli(['vm', 'start', VM2_NAME, '--wait'])
    log(`CLI-14 start exit=${started.code} stdout="${started.stdout.trim()}"`)
    expect(started.code, started.stderr).toBe(0)
    expect(started.stdout).toMatch(/Status:\s+(Running|Ready)\s*$/m)

    // CLI-13's ssh, every 10 s for up to 10 minutes (GUEST_START_WAIT_MS of lib/ssh.ts)
    const firstIn = Date.now()
    cli13Ssh = await untilGuestAnswers('CLI-14 ssh', () =>
      runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key', 'accept-new'), 'id', '-un']))
    log(`CLI-14 ssh exit=${cli13Ssh.code} stdout="${cli13Ssh.stdout.trim()}" after ${Math.round((Date.now() - firstIn) / 1000)} s`)
    expect(cli13Ssh.code, cli13Ssh.stderr).toBe(0)
    expect(cli13Ssh.stdout.trim()).toBe('ubuntu')

    const stat = await runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key', 'yes'),
      `sudo stat -c '%s %n' ${HOST_KEYS.join(' ')}`])
    log(`CLI-14 host keys exit=${stat.code} stdout="${stat.stdout.trim()}" stderr="${stat.stderr.trim()}"`)
    expect(stat.code, stat.stderr).toBe(0)
    const lines = stat.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    for (const key of HOST_KEYS) {
      const line = lines.find((l) => l.endsWith(` ${key}`))
      expect(line, `${key} in ${stat.stdout}`).toBeTruthy()
      expect(Number(line!.split(' ')[0]), key).toBeGreaterThan(0)
    }
  })

  // OpenViCloud/titan-cli:command/vm/vm.go resolve (ssh by name). The ssh itself ran once, in CLI-14: the plan has
  // CLI-13's first `vm ssh … id -un` after the stop and start, and CLI-14's wait for the guest is that command.
  test('CLI-13 `vm ssh … id -un`, first run after the stop and start, prints ubuntu', async () => {
    expect(cli13Ssh, 'CLI-14 ran CLI-13\'s ssh').not.toBeNull()
    expect(cli13Ssh!.code, cli13Ssh!.stderr).toBe(0)
    expect(cli13Ssh!.stdout.trim()).toBe('ubuntu')
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition ·
  // OpenViCloud/titan-cli:command/vm/addsshkey.go (newAddSshKey: the waiting line by Printer.Message to stderr; the missing --ssh-key
  // error returned by RunE before any request; printKeyAddition: the fields to stdout, the restart line only when restartNeeded) ·
  // OpenViCloud/titan-incus-worker:resource/vmkeyaddition/create.go (appends only a line the file lacks). After CLI-14, so
  // VM2_NAME runs and `vm ssh` with the run's key gets in; before CLI-21 stops it again.
  test('CLI-22 `vm add-ssh-key` adds a second key that logs in at once; the same key again adds no line; no --ssh-key is refused', async () => {
    test.setTimeout(15 * 60_000)
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    const key2Name = `rg-cli2-${RUN}`
    const additions = async (): Promise<number> => (await get('tenant', `/v1/tenant/vms/${lifecycleVmId}/key-additions`) as any[]).length
    const lines = async (): Promise<CliResult> =>
      runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key', 'yes'), 'sudo', 'wc', '-l', '/etc/ssh/openvicloud/ubuntu'])
    const countOfLines = (result: CliResult): number => Number(result.stdout.trim().split(/\s+/)[0])
    try {
      fs.rmSync(`${LIFECYCLE_SSH_DIR}/key2`, { force: true })
      fs.rmSync(`${LIFECYCLE_SSH_DIR}/key2.pub`, { force: true })
      const made = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', key2Name, '-f', `${LIFECYCLE_SSH_DIR}/key2`])
      expect(made.code, made.stderr).toBe(0)
      const saved = await runCli(['ssh-key', 'add', key2Name, '--public-key-file', `${LIFECYCLE_SSH_DIR}/key2.pub`])
      log(`CLI-22 ssh-key add exit=${saved.code} ${saved.stdout.trim()}`)
      expect(saved.code, saved.stderr).toBe(0)

      const added = await runCli(['vm', 'add-ssh-key', VM2_NAME, '--ssh-key', key2Name])
      log(`CLI-22 add exit=${added.code} stdout="${added.stdout.trim()}" stderr="${added.stderr.trim()}"`)
      expect(added.code, added.stderr).toBe(0)
      expect(added.stderr).toContain(`Adding 1 SSH key(s) to VM ${VM2_NAME}, waiting until it is Added or Failed...`)
      expect(added.stdout).toMatch(/^Status:\s+Added\s*$/m)
      expect(added.stdout).toMatch(/^Restart needed:\s+false\s*$/m)
      expect(added.stderr).not.toMatch(/Stop VM .* and start it again/)

      const withKey2 = await runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key2', 'yes'), 'id', '-un'])
      log(`CLI-22 ssh with the added key exit=${withKey2.code} stdout="${withKey2.stdout.trim()}" stderr="${withKey2.stderr.trim()}"`)
      expect(withKey2.code, withKey2.stderr).toBe(0)
      expect(withKey2.stdout.trim()).toBe('ubuntu')
      const withRunKey = await runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key', 'yes'), 'id', '-un'])
      log(`CLI-22 ssh with the run's key exit=${withRunKey.code} stdout="${withRunKey.stdout.trim()}"`)
      expect(withRunKey.code, withRunKey.stderr).toBe(0)
      expect(withRunKey.stdout.trim()).toBe('ubuntu')

      const before = await lines()
      log(`CLI-22 key file before the repeat exit=${before.code} "${before.stdout.trim()}"`)
      expect(before.code, before.stderr).toBe(0)
      expect(countOfLines(before)).toBe(2)
      const again = await runCli(['vm', 'add-ssh-key', VM2_NAME, '--ssh-key', key2Name])
      log(`CLI-22 repeat exit=${again.code} stdout="${again.stdout.trim()}"`)
      expect(again.code, again.stderr).toBe(0)
      expect(again.stdout).toMatch(/^Status:\s+Added\s*$/m)
      const after = await lines()
      log(`CLI-22 key file after the repeat exit=${after.code} "${after.stdout.trim()}"`)
      expect(after.code, after.stderr).toBe(0)
      expect(countOfLines(after)).toBe(2)

      const rows = await additions()
      const none = await runCli(['vm', 'add-ssh-key', VM2_NAME])
      log(`CLI-22 no --ssh-key exit=${none.code} stderr="${none.stderr.trim()}"`)
      expect(none.code).not.toBe(0)
      expect(none.stderr).toContain('at least one --ssh-key is required')
      expect(await additions(), 'no addition from the refused call').toBe(rows)
    } finally {
      await cleanUp([[`delete SSH key ${key2Name}`, async () => {
        for (const key of (await get('tenant', '/v1/tenant/ssh-keys') as any[]).filter((k) => k.name === key2Name)) {
          expectStatus(await call('tenant', 'DELETE', `/v1/tenant/ssh-keys/${key.id}`), 204)
        }
      }]])
    }
  })

  // OpenViCloud/titan-cli:command/vm/lifecycle.go newCreate (createVm) and OpenViCloud/titan-cli:command/network/network.go Resolve (client-side resolution before any POST) ·
  // titan-ops features/cli/design.md#error-codes. Runs before CLI-15 renames/deletes VM2_NAME: the taken-name case
  // needs a live VM holding that name.
  test('CLI-16 create refuses an unknown network with no new VM, and a taken name with (VM_NAME_TAKEN)', async () => {
    const { clusterId, templateId } = await envOf()
    const beforeVms = await get('tenant', '/v1/tenant/vms') as Array<{ id: string }>
    const noNetwork = await runCli(['vm', 'create', `rg-vmcli-bad-${RUN}`, '--cluster', clusterId, '--network', `rg-nope-${RUN}`,
      '--template', templateId, '--size', 'm', '--wait'])
    log(`CLI-16 no-network exit=${noNetwork.code} stderr="${noNetwork.stderr.trim()}"`)
    expect(noNetwork.code).not.toBe(0)
    expect(noNetwork.stderr).toMatch(/no network named/)
    const afterVms = await get('tenant', '/v1/tenant/vms') as Array<{ id: string }>
    expect(afterVms.map((v) => v.id).sort()).toEqual(beforeVms.map((v) => v.id).sort())

    const network = await runNetwork()
    const taken = await runCli(['vm', 'create', VM2_NAME, '--cluster', clusterId, '--network', network.name,
      '--template', templateId, '--size', 'm'])
    log(`CLI-16 taken-name exit=${taken.code} stderr="${taken.stderr.trim()}"`)
    expect(taken.code).not.toBe(0)
    expect(taken.stderr).toContain('(VM_NAME_TAKEN)')
    // Belt and braces: if the server somehow accepted it, the extra VM still gets cleaned up.
    if (taken.code === 0) {
      const match = taken.stdout.match(/^ID:\s+(\S+)/m)
      if (match !== null) {
        extraVmId = match[1]
      }
    }
  })

  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/UpdateVmValidator.cs
  // (UpdateVmValidator: 30..1800) · OpenViCloud/titan-incus-worker:resource/vm/action.go (Action.Run, isShutdownNotDone) ·
  // OpenViCloud/titan-cli:command/vm/lifecycle.go (newStop, waitFor). A guest that ignores the ACPI power button makes
  // the worker wait the VM's 30 s, then power it off. The power-off line in the worker log is the agent's read, not
  // this spec's: the spec logs the two marks and the instance name. Not measured: whether the guest also ignores Incus's
  // shutdown signal (QMP system_powerdown) because of that file.
  test('CLI-21 a guest that ignores the power button: `vm stop --wait` takes the 30 s stop timeout, the drop-in survives', async () => {
    test.setTimeout(25 * 60_000)
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    expectStatus(await call('tenant', 'PATCH', `/v1/tenant/vms/${lifecycleVmId}`, { stopTimeoutSeconds: 30 }), 204)
    expect((await getVm(lifecycleVmId)).stopTimeoutSeconds).toBe(30)

    const ssh = sshOptions(LIFECYCLE_SSH_DIR, 'key', 'yes')
    const ignore = await runCli(['vm', 'ssh', VM2_NAME, '--', ...ssh,
      'sudo mkdir -p /etc/systemd/logind.conf.d' +
      ' && printf \'[Login]\\nHandlePowerKey=ignore\\n\' | sudo tee /etc/systemd/logind.conf.d/rg-ignore-power.conf' +
      ' && sudo systemctl restart systemd-logind'])
    log(`CLI-21 drop-in exit=${ignore.code} stdout="${ignore.stdout.trim()}" stderr="${ignore.stderr.trim()}"`)
    expect(ignore.code, ignore.stderr).toBe(0)
    const synced = await runCli(['vm', 'ssh', VM2_NAME, '--', ...ssh, 'sync'])
    log(`CLI-21 sync exit=${synced.code}`)
    expect(synced.code, synced.stderr).toBe(0)

    const { result: stopped, ms } = await timedStop('CLI-21', lifecycleVmId, VM2_NAME)
    expect(stopped.code, stopped.stderr).toBe(0)
    expect(stopped.stdout).toMatch(/Status:\s+Stopped\s*$/m)

    const started = await runCli(['vm', 'start', VM2_NAME, '--wait'])
    log(`CLI-21 start exit=${started.code} stdout="${started.stdout.trim()}"`)
    expect(started.code, started.stderr).toBe(0)
    expect(started.stdout).toMatch(/Status:\s+(Running|Ready)\s*$/m)
    // Every 10 s for up to 10 minutes, as CLI-14 (GUEST_START_WAIT_MS of lib/ssh.ts)
    const config = await untilGuestAnswers('CLI-21 cat-config', () =>
      runCli(['vm', 'ssh', VM2_NAME, '--', ...ssh, 'systemd-analyze', 'cat-config', 'systemd/logind.conf']))
    log(`CLI-21 cat-config exit=${config.code} HandlePowerKey lines=${JSON.stringify(config.stdout.split('\n').filter((l) => l.includes('HandlePowerKey')))}`)
    expect(config.code, config.stderr).toBe(0)
    expect(config.stdout).toMatch(/^HandlePowerKey=ignore\s*$/m)

    // CLI-15 deletes this VM next: a delete does not read the stop timeout.
    expectStatus(await call('tenant', 'PATCH', `/v1/tenant/vms/${lifecycleVmId}`, { stopTimeoutSeconds: 1800 }), 204)
    expect((await getVm(lifecycleVmId)).stopTimeoutSeconds).toBe(1800)

    const seconds = (ms / 1000).toFixed(1)
    test.skip(ms < 30_000, `N/A: vm stop took ${seconds} s, under the 30 s stop timeout — the guest shut down cleanly`)
    log(`CLI-21 stop took ${seconds} s (>= 30 s)`)
    cli21Measured = true
  })

  // OpenViCloud/titan-cli:command/volume/volume.go (newCreate, resolveOffering, waitUntilCreated; newOffering's columns ID NAME
  // "PRICE PER GB PER HOUR"; newList's columns NAME ID CLUSTER STATUS "SIZE GB" OFFERING "ATTACHED TO", `-` for no value by
  // OpenViCloud/titan-cli:output/values.go Text) · titan-ops features/cli/design.md#storage-commands ·
  // titan-ops features/volume/design.md#volume-failure-states. A missing --size is cobra's refusal of a required flag, before any request.
  test('CLI-36 `volume offering list` matches the API; `volume create --wait` reaches Available, 1 GB, unattached; no --size and an unknown offering make no volume', async () => {
    test.setTimeout(15 * 60_000)
    const { clusterId } = await envOf()
    lifecycleTenantId = (await get('tenant', '/v1/tenant')).id
    const row = await quotaRowOf(lifecycleTenantId)
    const counted = occupying(await get('tenant', '/v1/tenant/volumes') as any[])
    log(`CLI-36 maxVolumes=${row.maxVolumes} volumes counted=${counted}`)
    maxVolumesBefore = row.maxVolumes
    await patchQuota(lifecycleTenantId, { maxVolumes: Math.max(row.maxVolumes, counted) + 2 })

    const offerings = await get('anonymous', '/v1/volume-offerings') as Array<{ id: string, name: string }>
    expect(offerings.length, 'GET /v1/volume-offerings lists an offering').toBeGreaterThan(0)
    const offeringList = await runCli(['volume', 'offering', 'list'])
    log(`CLI-36 offering list exit=${offeringList.code}\n${offeringList.stdout}`)
    expect(offeringList.code, offeringList.stderr).toBe(0)
    const offeringRows = tableOf(offeringList.stdout)
    expect(offeringRows[0]).toEqual(['ID', 'NAME', 'PRICE PER GB PER HOUR'])
    expect(offeringRows.slice(1).map((r) => r[0]).sort()).toEqual(offerings.map((o) => o.id).sort())
    for (const offering of offerings) {
      expect(offeringRows.find((r) => r[0] === offering.id)?.[1], `name of ${offering.id}`).toBe(offering.name)
    }
    const offeringName = offerings[0].name

    const created = await runCli(['volume', 'create', VOL_NAME, '--cluster', clusterId, '--offering', offeringName, '--size', '1', '--wait'])
    log(`CLI-36 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
    volumeId = fieldOf(created.stdout, 'ID') ?? (await volumesNamed(VOL_NAME))[0]?.id ?? ''
    expect(created.code, created.stderr).toBe(0)
    expect(fieldOf(created.stdout, 'Status')).toBe('Available')
    expect(fieldOf(created.stdout, 'Size GB')).toBe('1')
    expect(fieldOf(created.stdout, 'Attached to')).toBe('-')

    const fromApi = await readVolume(volumeId)
    log(`CLI-36 api ${volumeShape(fromApi)} offering=${fromApi.volumeOfferingId}`)
    const volumeList = await runCli(['volume', 'list'])
    log(`CLI-36 volume list exit=${volumeList.code}\n${volumeList.stdout}`)
    expect(volumeList.code, volumeList.stderr).toBe(0)
    const rows = tableOf(volumeList.stdout)
    expect(rows[0]).toEqual(['NAME', 'ID', 'CLUSTER', 'STATUS', 'SIZE GB', 'OFFERING', 'ATTACHED TO'])
    expect(rows.find((r) => r[0] === VOL_NAME)).toEqual([VOL_NAME, volumeId, clusterId, 'Available', '1', fromApi.volumeOfferingId, '-'])

    const noSize = await runCli(['volume', 'create', VOL2_NAME, '--cluster', clusterId, '--offering', offeringName])
    log(`CLI-36 no --size exit=${noSize.code} stderr="${noSize.stderr.trim()}"`)
    expect(noSize.code).not.toBe(0)
    expect(noSize.stderr).toContain('"size" not set')
    const unknown = await runCli(['volume', 'create', VOL2_NAME, '--cluster', clusterId, '--offering', NOPE, '--size', '1'])
    log(`CLI-36 unknown offering exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
    expect(unknown.code).not.toBe(0)
    expect(unknown.stderr).toContain(`no volume offering named "${NOPE}"`)
    expect(unknown.stderr).toContain('openvicloud volume offering list')
    const stray = await volumesNamed(VOL2_NAME)
    strayVolumeIds.push(...stray.map((v) => v.id as string))
    expect(stray.map((v) => v.id), `no ${VOL2_NAME} in GET /v1/tenant/volumes`).toEqual([])
  })

  // OpenViCloud/titan-cli:command/volume/volume.go (newAttach, newDetach) · OpenViCloud/titan-cli:command/vm/vm.go (Resolve) ·
  // titan-ops features/cli/design.md#storage-commands
  test('CLI-37 `volume attach --wait` attaches the volume to the running VM; an unknown VM is refused and the volume stays; `volume detach --wait` detaches it', async () => {
    test.setTimeout(15 * 60_000)
    expect(volumeId, 'CLI-36 made the volume').not.toBe('')
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    const attached = await runCli(['volume', 'attach', VOL_NAME, VM2_NAME, '--wait'])
    log(`CLI-37 attach exit=${attached.code} stderr="${attached.stderr.trim()}"`)
    expect(attached.code, attached.stderr).toBe(0)
    expect(attached.stderr).toContain(`Volume ${VOL_NAME} attached to ${VM2_NAME}.`)
    const onVm = await readVolume(volumeId)
    log(`CLI-37 api ${volumeShape(onVm)}`)
    expect(onVm.currentAttachedVmId).toBe(lifecycleVmId)
    expect(onVm.status).toBe('Available')
    const listed = await runCli(['volume', 'list'])
    expect(listed.code, listed.stderr).toBe(0)
    expect(tableOf(listed.stdout).find((r) => r[0] === VOL_NAME)?.[6], 'ATTACHED TO').toBe(lifecycleVmId)

    const unknown = await runCli(['volume', 'attach', VOL_NAME, NOPE])
    log(`CLI-37 unknown VM exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
    expect(unknown.code).not.toBe(0)
    expect(unknown.stderr).toContain(`no VM named "${NOPE}"`)
    expect(unknown.stderr).toContain('openvicloud vm list')
    expect((await readVolume(volumeId)).currentAttachedVmId, 'still attached').toBe(lifecycleVmId)

    const detached = await runCli(['volume', 'detach', VOL_NAME, '--wait'])
    log(`CLI-37 detach exit=${detached.code} stderr="${detached.stderr.trim()}"`)
    expect(detached.code, detached.stderr).toBe(0)
    const off = await readVolume(volumeId)
    log(`CLI-37 api ${volumeShape(off)}`)
    expect(off.currentAttachedVmId).toBeNull()
    expect(off.status).toBe('Available')
  })

  // OpenViCloud/titan-cli:command/volume/snapshot.go (newSnapshotCreate, newSnapshotRestore, newSnapshotDelete, resolveSnapshot,
  // settleSnapshot) · titan-ops features/cli/design.md#storage-commands
  test('CLI-38 `volume snapshot create --wait`, list, restore into a new volume; an unknown snapshot is refused; a declined delete keeps it; `--yes --wait` deletes it', async () => {
    test.setTimeout(20 * 60_000)
    expect(volumeId, 'CLI-36 made the volume').not.toBe('')
    try {
      const created = await runCli(['volume', 'snapshot', 'create', VOL_NAME, VOL_SNAPSHOT, '--wait'])
      log(`CLI-38 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
      expect(created.code, created.stderr).toBe(0)
      expect(fieldOf(created.stdout, 'Status')).toBe('Available')
      const snapshotId = fieldOf(created.stdout, 'ID') ?? ''
      const listed = await runCli(['volume', 'snapshot', 'list', VOL_NAME])
      log(`CLI-38 list exit=${listed.code}\n${listed.stdout}`)
      expect(listed.code, listed.stderr).toBe(0)
      expect(tableOf(listed.stdout).find((r) => r[0] === VOL_SNAPSHOT)?.[1], `${VOL_SNAPSHOT} in the list`).toBe(snapshotId)

      const restored = await runCli(['volume', 'snapshot', 'restore', VOL_NAME, VOL_SNAPSHOT, VOL3_NAME, '--wait'])
      log(`CLI-38 restore exit=${restored.code} stdout="${restored.stdout.trim()}" stderr="${restored.stderr.trim()}"`)
      volume3Id = fieldOf(restored.stdout, 'ID') ?? (await volumesNamed(VOL3_NAME))[0]?.id ?? ''
      expect(restored.code, restored.stderr).toBe(0)
      expect(fieldOf(restored.stdout, 'Name')).toBe(VOL3_NAME)
      expect(fieldOf(restored.stdout, 'Status')).toBe('Available')
      const volumes = await runCli(['volume', 'list'])
      expect(volumes.code, volumes.stderr).toBe(0)
      expect(tableOf(volumes.stdout).find((r) => r[0] === VOL_NAME)?.[1], `${VOL_NAME} is still listed`).toBe(volumeId)

      const unknown = await runCli(['volume', 'snapshot', 'delete', VOL_NAME, NOPE, '--yes'])
      log(`CLI-38 unknown snapshot exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
      expect(unknown.code).not.toBe(0)
      expect(unknown.stderr).toContain(`no snapshot named "${NOPE}" on volume ${VOL_NAME}`)
      expect(unknown.stderr).toContain(`openvicloud volume snapshot list ${VOL_NAME}`)

      const declined = await runWithStdin(['volume', 'snapshot', 'delete', VOL_NAME, VOL_SNAPSHOT], 'n\n')
      log(`CLI-38 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
      expect(declined.code).not.toBe(0)
      expect(declined.stderr).toMatch(/not deleted/)
      expect((await readVolumeSnapshot(volumeId, snapshotId)).status, 'the snapshot is still there').toBe('Available')

      const removed = await runCli(['volume', 'snapshot', 'delete', VOL_NAME, VOL_SNAPSHOT, '--yes', '--wait'])
      log(`CLI-38 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
      expect(removed.code, removed.stderr).toBe(0)
      expect(removed.stderr).toContain(`Snapshot ${VOL_SNAPSHOT} deleted.`)
      expect((await volumeSnapshotsOf(volumeId)).map((s) => s.id)).not.toContain(snapshotId)
    } finally {
      if (volume3Id !== '') {
        const removed = await runCli(['volume', 'delete', volume3Id, '--yes', '--wait'])
        log(`CLI-38 delete ${VOL3_NAME} (${volume3Id}) exit=${removed.code} stderr="${removed.stderr.trim()}"`)
        if (removed.code === 0) {
          volume3Id = ''
        }
      }
    }
  })

  // OpenViCloud/titan-cli:command/vm/snapshot.go (newSnapshotCreate, newSnapshotRevert, newSnapshotDelete) ·
  // titan-ops features/cli/design.md#storage-commands · titan-ops features/vm/design.md#vm-snapshot ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/VmSnapshot/RevertVmSnapshotCommandHandler.cs (HandleAsync:
  // vm_snapshot.revert_requested under the snapshot's name). The snapshot is taken after CLI-22, so the run's key is on the
  // reverted disk; the ssh waits as CLI-14's does (GUEST_START_WAIT_MS of lib/ssh.ts, every 10 s).
  test('CLI-39 `vm snapshot create --wait`, list; a declined revert asks nothing of the server; `revert --yes --wait` and the VM answers ssh; `delete --yes --wait`', async () => {
    test.setTimeout(25 * 60_000)
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    const snapshotsOf = async (): Promise<any[]> => await get('tenant', `/v1/tenant/vms/${lifecycleVmId}/snapshots`) as any[]
    log(`CLI-39 snapshots of ${VM2_NAME} before: ${(await snapshotsOf()).length}`)
    const created = await runCli(['vm', 'snapshot', 'create', VM2_NAME, VM_SNAPSHOT, '--wait'])
    log(`CLI-39 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
    expect(created.code, created.stderr).toBe(0)
    expect(fieldOf(created.stdout, 'Status')).toBe('Available')
    const snapshotId = fieldOf(created.stdout, 'ID') ?? ''
    const listed = await runCli(['vm', 'snapshot', 'list', VM2_NAME])
    log(`CLI-39 list exit=${listed.code}\n${listed.stdout}`)
    expect(listed.code, listed.stderr).toBe(0)
    expect(tableOf(listed.stdout).find((r) => r[0] === VM_SNAPSHOT)?.[1], `${VM_SNAPSHOT} in the list`).toBe(snapshotId)

    const declined = await runWithStdin(['vm', 'snapshot', 'revert', VM2_NAME, VM_SNAPSHOT], 'n\n')
    log(`CLI-39 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
    expect(declined.code).not.toBe(0)
    expect(declined.stderr).toContain('What the VM wrote after the snapshot is lost.')
    expect(declined.stderr).toMatch(/not reverted/)
    expect(countOf(await activityOf(VM_SNAPSHOT), 'vm_snapshot.revert_requested'), 'no revert asked').toBe(0)

    const reverted = await runCli(['vm', 'snapshot', 'revert', VM2_NAME, VM_SNAPSHOT, '--yes', '--wait'])
    log(`CLI-39 revert exit=${reverted.code} stderr="${reverted.stderr.trim()}"`)
    expect(reverted.code, reverted.stderr).toBe(0)
    expect((await snapshotsOf()).find((s) => s.id === snapshotId)?.status).toBe('Available')
    const actions = await activityOf(VM_SNAPSHOT)
    log(`CLI-39 activity of ${VM_SNAPSHOT}: ${actions.join(', ')}`)
    expect(countOf(actions, 'vm_snapshot.reverted')).toBeGreaterThanOrEqual(1)

    await waitVm('CLI-39 VM runs after the revert', lifecycleVmId, runs)
    const ssh = await untilGuestAnswers('CLI-39 ssh', () =>
      runCli(['vm', 'ssh', VM2_NAME, '--', ...sshOptions(LIFECYCLE_SSH_DIR, 'key', 'yes'), 'id', '-un']))
    log(`CLI-39 ssh exit=${ssh.code} stdout="${ssh.stdout.trim()}" stderr="${ssh.stderr.trim()}"`)
    expect(ssh.code, ssh.stderr).toBe(0)
    expect(ssh.stdout.trim()).toBe('ubuntu')

    const removed = await runCli(['vm', 'snapshot', 'delete', VM2_NAME, VM_SNAPSHOT, '--yes', '--wait'])
    log(`CLI-39 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
    expect(removed.code, removed.stderr).toBe(0)
    expect(removed.stderr).toContain(`Snapshot ${VM_SNAPSHOT} deleted.`)
    expect((await snapshotsOf()).map((s) => s.id)).not.toContain(snapshotId)
  })

  // OpenViCloud/titan-cli:command/volume/volume.go (newDelete, Resolve) · titan-ops features/cli/design.md#storage-commands
  test('CLI-40 a declined `volume delete` keeps the volume; `--yes --wait` deletes it; an unknown volume names it and points to `volume list`', async () => {
    test.setTimeout(15 * 60_000)
    expect(volumeId, 'CLI-36 made the volume').not.toBe('')
    const declined = await runWithStdin(['volume', 'delete', VOL_NAME], 'n\n')
    log(`CLI-40 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
    expect(declined.code).not.toBe(0)
    expect(declined.stderr).toMatch(/not deleted/)
    const stillListed = await runCli(['volume', 'list'])
    expect(tableOf(stillListed.stdout).some((r) => r[0] === VOL_NAME), `${VOL_NAME} still listed`).toBe(true)

    const removed = await runCli(['volume', 'delete', VOL_NAME, '--yes', '--wait'])
    log(`CLI-40 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
    expect(removed.code, removed.stderr).toBe(0)
    expect(removed.stderr).toContain(`Volume ${VOL_NAME} deleted.`)
    expect((await get('tenant', '/v1/tenant/volumes') as any[]).map((v) => v.id)).not.toContain(volumeId)
    volumeId = ''

    const unknown = await runCli(['volume', 'delete', NOPE, '--yes'])
    log(`CLI-40 unknown exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
    expect(unknown.code).not.toBe(0)
    expect(unknown.stderr).toContain(`no volume named "${NOPE}"`)
    expect(unknown.stderr).toContain('openvicloud volume list')
    await giveBackMaxVolumes()
  })

  // OpenViCloud/titan-cli:command/loadbalancer/loadbalancer.go (parseListener; newCreate reads the listeners, then the backends,
  // then the network, before any request; Resolve) · titan-ops features/load-balancer/design.md#lb-needs-public-ipv6 ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/LoadBalancer/CreateLoadBalancerCommandHandler.cs (HandleAsync:
  // ProviderIdForLoadBalancer before BackendsAsync) · titan-ops features/cli/design.md#error-codes. The backend is VM2_NAME,
  // a real VM of the tenant on the run network, so only the server's network check can refuse the first create.
  test('CLI-41 `load-balancer create` on the run network is LOAD_BALANCER_NEEDS_PUBLIC_IPV6; bad listeners, an unknown network, VM or load balancer are refused before any request', async () => {
    expect(lifecycleVmId, 'CLI-13 made the VM').not.toBe('')
    const network = await runNetwork()
    const ipv6 = (await get('tenant', `/v1/tenant/networks/${network.id}`)).publicIpv6Subnet ?? null
    expect(ipv6, `the run network ${network.name} has no public IPv6`).toBeNull()
    const create = (change: { listener?: string, network?: string, backend?: string }): Promise<CliResult> =>
      runCli(['load-balancer', 'create', LB_NAME, '--network', change.network ?? network.name,
        '--listener', change.listener ?? 'tcp:80:8080', '--backend', change.backend ?? VM2_NAME])
    try {
      const first = await create({})
      log(`CLI-41 create exit=${first.code} stderr="${first.stderr.trim()}"`)
      expect(first.code).not.toBe(0)
      expect(first.stderr).toContain('(LOAD_BALANCER_NEEDS_PUBLIC_IPV6)')
      const refusals: Array<[{ listener?: string, network?: string, backend?: string }, string]> = [
        [{ listener: 'sctp:80' }, 'tcp or udp'],
        [{ listener: 'tcp' }, 'want <protocol>:<port>'],
        [{ listener: 'tcp:0' }, '1 to 65535'],
        [{ listener: 'tcp:80:70000' }, '1 to 65535'],
        [{ network: NOPE }, `no network named "${NOPE}"`],
        [{ backend: NOPE }, `no VM named "${NOPE}"`],
      ]
      for (const [change, says] of refusals) {
        const refused = await create(change)
        log(`CLI-41 ${JSON.stringify(change)} exit=${refused.code} stderr="${refused.stderr.trim()}"`)
        expect(refused.code).not.toBe(0)
        expect(refused.stderr).toContain(says)
      }
      const unknown = await runCli(['load-balancer', 'get', NOPE])
      log(`CLI-41 get exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
      expect(unknown.code).not.toBe(0)
      expect(unknown.stderr).toContain(`no load balancer named "${NOPE}"`)
      expect(unknown.stderr).toContain('openvicloud load-balancer list')
    } finally {
      refusedLbIds.push(...(await loadBalancersNamed(LB_NAME)).map((lb) => lb.id as string))
    }
    expect(refusedLbIds, `no ${LB_NAME} in GET /v1/tenant/load-balancers`).toEqual([])
  })

  // OpenViCloud/titan-cli:command/tenant/tenant.go (newMembers, newActivity) · OpenViCloud/titan-cli:command/billing/billing.go ·
  // OpenViCloud/titan-cli:command/wallet/wallet.go · OpenViCloud/titan-cli:command/vm/usage.go (newCost, newMetrics, newKeyAdditions) ·
  // OpenViCloud/titan-cli:command/catalog/catalog.go (NewOsImage) · OpenViCloud/titan-cli:command/function/catalog.go ·
  // titan-ops features/cli/design.md#read-commands · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/GetVmMetricsEndpoint.cs
  // (GetVmMetricsValidator: 1h, 24h or 7d) · OpenViCloud/titan-control-plane:Titan.Application/Queries/Platform/ActivityEvent/ListActivityEventsQueryHandler.cs
  // (DefaultLimit 20). The VM part runs on VM2_NAME, Running after CLI-39. A balance, a cost and the metric points move with
  // the meter and the samples of each minute: those fields are left out, named in the log and in an annotation.
  test('CLI-43 the read-only commands print with -o json what their route answers; `vm metrics --range 2h` is VALIDATION_ERROR; `tenant activity` shows 20 rows', async () => {
    test.setTimeout(10 * 60_000)
    const reads: Array<{ args: string[], route: string, skip: string[] }> = [
      { args: ['tenant', 'members'], route: '/v1/tenant/members', skip: [] },
      { args: ['tenant', 'activity'], route: '/v1/tenant/activity', skip: [] },
      { args: ['billing', 'summary'], route: '/v1/tenant/billing/summary',
        skip: ['totalCost', 'computeCost', 'storageCost', 'functionCost', 'perVm', 'perFunction'] },
      { args: ['billing', 'invoice', 'list'], route: '/v1/tenant/billing/invoices', skip: [] },
      { args: ['wallet', 'get'], route: '/v1/tenant/wallet', skip: ['balance'] },
      { args: ['wallet', 'statement'], route: '/v1/tenant/wallet/statement', skip: ['closingBalance', 'lines'] },
      { args: ['wallet', 'topup', 'list'], route: '/v1/tenant/topups', skip: [] },
      { args: ['os-image', 'list'], route: '/v1/os-images', skip: [] },
      { args: ['function', 'runtime', 'list'], route: '/v1/function-runtimes', skip: [] },
      { args: ['function', 'size', 'list'], route: '/v1/function-sizes', skip: [] },
    ]
    const invoices = await get('tenant', '/v1/tenant/billing/invoices') as Array<{ id: string }>
    if (invoices.length > 0) {
      reads.push({ args: ['billing', 'invoice', 'get', invoices[0].id], route: `/v1/tenant/billing/invoices/${invoices[0].id}`, skip: [] })
    } else {
      log('CLI-43 N/A for `billing invoice get`: the tenant has no invoice')
      test.info().annotations.push({ type: 'N/A', description: '`billing invoice get`: the tenant has no invoice' })
    }
    const vmRuns = lifecycleVmId !== '' && runs(await getVm(lifecycleVmId))
    if (vmRuns) {
      const vm = `/v1/tenant/vms/${lifecycleVmId}`
      reads.push(
        { args: ['vm', 'cost', VM2_NAME], route: `${vm}/cost`, skip: ['totalCost', 'breakdown'] },
        { args: ['vm', 'metrics', VM2_NAME], route: `${vm}/metrics?range=1h`, skip: ['points'] },
        { args: ['vm', 'metrics', VM2_NAME, '--range', '24h'], route: `${vm}/metrics?range=24h`, skip: ['points'] },
        { args: ['vm', 'key-additions', VM2_NAME], route: `${vm}/key-additions`, skip: [] },
      )
    } else {
      log(`CLI-43 N/A for the VM part: ${VM2_NAME} is not Running`)
      test.info().annotations.push({ type: 'N/A', description: `the VM part: ${VM2_NAME} is not Running` })
    }

    const notCompared: string[] = []
    const differences: string[] = []
    for (const read of reads) {
      const command = read.args.join(' ')
      const skip = new Set(read.skip.map((field) => `$.${field}`))
      let found: string[] = []
      // A second read when the first differs: an activity row or a meter tick may land between the CLI's read and the spec's.
      for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await runCli([...read.args, '-o', 'json'])
        expect(result.code, `${command}: ${result.stderr}`).toBe(0)
        found = jsonDifferences(JSON.parse(result.stdout), await get('tenant', read.route), skip)
        if (found.length === 0) {
          break
        }
        log(`CLI-43 ${command} read ${attempt} differs from GET ${read.route}: ${found.join('; ')}`)
      }
      let unread = ''
      if (read.skip.length > 0) {
        unread = `; not compared: ${read.skip.join(', ')}`
        notCompared.push(`${command}: ${read.skip.join(', ')}`)
      }
      log(`CLI-43 ${command} -o json vs GET ${read.route}: ${found.length === 0 ? 'same' : 'differs'}${unread}`)
      differences.push(...found.map((d) => `${command} ${d}`))
    }
    test.info().annotations.push({ type: 'not compared', description: notCompared.join('; ') })
    expect(differences).toEqual([])

    if (vmRuns) {
      const wrongRange = await runCli(['vm', 'metrics', VM2_NAME, '--range', '2h'])
      log(`CLI-43 --range 2h exit=${wrongRange.code} stderr="${wrongRange.stderr.trim()}"`)
      expect(wrongRange.code).not.toBe(0)
      expect(wrongRange.stderr).toContain('(VALIDATION_ERROR)')
    }

    const activity = await runCli(['tenant', 'activity'])
    expect(activity.code, activity.stderr).toBe(0)
    const shown = tableOf(activity.stdout).length - 1
    const events = (await get('tenant', '/v1/tenant/activity?limit=50') as any[]).length
    log(`CLI-43 tenant activity rows=${shown}, events in the feed (up to 50)=${events}`)
    if (events < 20) {
      test.info().annotations.push({ type: 'N/A', description: `the 20 rows of \`tenant activity\`: the tenant has ${events} events` })
      expect(shown).toBe(events)
    } else {
      expect(shown).toBe(20)
    }
  })

  // OpenViCloud/titan-cli:command/vm/lifecycle.go newRename (rename), newRequest (delete's confirm prompt and --yes) ·
  // titan-ops architecture/http-contract.md#async-polling-contract · titan-ops features/vm/design.md#vm-stop-timeout ·
  // OpenViCloud/titan-incus-worker:resource/vm/delete.go (removeInstance, forceStopTimeoutSeconds): a delete powers the
  // VM off at once, so CLI-21's 1800 s and the guest that ignores the power button do not hold it up.
  test('CLI-15 rename, decline delete, then `--yes --wait` deletes within 5 minutes and the API shows status Deleted', async () => {
    test.setTimeout(15 * 60_000)
    const renamed = await runCli(['vm', 'rename', VM2_NAME, VM3_NAME])
    log(`CLI-15 rename exit=${renamed.code} stderr="${renamed.stderr.trim()}"`)
    expect(renamed.code, renamed.stderr).toBe(0)
    // newRename only calls deps.Printer.Message, which writes to Err (OpenViCloud/titan-cli:output/printer.go Printer.Message), not Out.
    expect(renamed.stderr).toMatch(/renamed to/)
    const got = await runCli(['vm', 'get', VM3_NAME, '-o', 'json'])
    expect(got.code, got.stderr).toBe(0)
    expect(JSON.parse(got.stdout).name).toBe(VM3_NAME)

    const declined = await runWithStdin(['vm', 'delete', VM3_NAME], 'n\n')
    log(`CLI-15 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
    expect(declined.code).not.toBe(0)
    expect(declined.stderr).toMatch(/not deleted/)
    const stillThere = await getVm(lifecycleVmId)
    expect(stillThere.status).not.toBe('Deleted')

    const deleteFrom = Date.now()
    const deletedResult = await runCli(['vm', 'delete', VM3_NAME, '--yes', '--wait'])
    const deleteSeconds = Math.round((Date.now() - deleteFrom) / 1000)
    log(`CLI-15 delete exit=${deletedResult.code} after ${deleteSeconds} s stderr="${deletedResult.stderr.trim()}"`)
    expect(deletedResult.code, deletedResult.stderr).toBe(0)
    // The delete branch of newRequest only calls deps.Printer.Message("VM %s deleted.", …), to Err.
    expect(deletedResult.stderr).toMatch(/deleted/)
    const fromApi = await getVm(lifecycleVmId)
    log(`CLI-15 api ${vmShape(fromApi)}`)
    expect(fromApi.status).toBe('Deleted')
    lifecycleVmId = '' // afterAll's deleteVmAndWait is a no-op on an already-Deleted VM; clearing it just skips the read.
    if (cli21Measured) {
      expect(deleteSeconds, 'a delete does not wait the VM\'s 1800 s stop timeout').toBeLessThanOrEqual(300)
    } else {
      log(`CLI-15 N/A for the 5-minute part: CLI-21 was N/A (delete took ${deleteSeconds} s)`)
      test.info().annotations.push({ type: 'N/A', description: 'the 5-minute part of the delete: CLI-21 was N/A' })
    }
  })

  // titan-ops features/cli/design.md#vm-lifecycle · OpenViCloud/titan-cli:command/vm/lifecycle.go (readConsolePassword:
  // stdin less one line end, empty refused before any request; newCreate registers no flag that takes the password
  // on the command line; the flag's help starts with "deprecated"). Runs after CLI-15 deleted CLI-13's VM: one VM of this describe at a time.
  test('CLI-20 `vm create --console-password-stdin` reads the password from stdin only and never prints it', async () => {
    test.setTimeout(25 * 60_000)
    const { clusterId, templateId } = await envOf()
    const network = await runNetwork()
    const password = crypto.randomBytes(12).toString('base64url')
    expect(password.length).toBe(16)
    const hide = (text: string): string => text.split(password).join('***').trim()
    fs.rmSync(CONSOLE_PASSWORD_DIR, { recursive: true, force: true })
    fs.mkdirSync(CONSOLE_PASSWORD_DIR, { recursive: true, mode: 0o700 })
    const passwordFile = `${CONSOLE_PASSWORD_DIR}/password`
    fs.writeFileSync(passwordFile, `${password}\n`, { mode: 0o600 })
    const createArgs = (name: string): string[] => ['vm', 'create', name, '--cluster', clusterId, '--network', network.name,
      '--template', templateId, '--size', 'm']
    try {
      // CLI-23's first part rides this create: its user data file, read back from the API before the delete below.
      fs.rmSync(USER_DATA_DIR, { recursive: true, force: true })
      fs.mkdirSync(USER_DATA_DIR, { recursive: true })
      fs.writeFileSync(`${USER_DATA_DIR}/user-data`, CLI23_USER_DATA)
      const created = await runWithStdinFrom([...createArgs(VM4_NAME), '--console-password-stdin', '--user-data', `${USER_DATA_DIR}/user-data`,
        '--wait', '--timeout', '10m'], passwordFile)
      log(`CLI-20 stdin file exit=${created.code} stdout="${hide(created.stdout)}" stderr="${hide(created.stderr)}"`)
      const vms = await get('tenant', '/v1/tenant/vms') as Array<{ id: string, name: string }>
      const vm = vms.find((v) => v.name === VM4_NAME)
      if (vm !== undefined) {
        consoleVmId = vm.id
        cli23UserData = (await getVm(vm.id)).userData ?? null
      }
      expect(created.code, hide(created.stderr)).toBe(0)
      expect(vm, `${VM4_NAME} in GET /v1/tenant/vms`).toBeTruthy()
      expect(created.stdout.includes(password), 'stdout holds the password').toBe(false)
      expect(created.stderr.includes(password), 'stderr holds the password').toBe(false)

      const empty = await runWithStdinFrom([...createArgs(VM5_NAME), '--console-password-stdin'], '/dev/null')
      log(`CLI-20 empty stdin exit=${empty.code} stderr="${hide(empty.stderr)}"`)
      expect(empty.code).not.toBe(0)
      expect(empty.stderr).toContain('no password on stdin')

      const onTheLine = await runCli([...createArgs(VM5_NAME), '--console-password', password])
      log(`CLI-20 on the command line exit=${onTheLine.code} stderr="${hide(onTheLine.stderr).split('\n')[0]}"`)
      expect(onTheLine.code).not.toBe(0)
      expect(onTheLine.stderr).toContain('unknown flag: --console-password')

      const after = await get('tenant', '/v1/tenant/vms') as Array<{ id: string, name: string }>
      expect(after.filter((v) => v.name === VM5_NAME).map((v) => v.id)).toEqual([])

      // The portal's console asks for no password: the flag stays accepted and its help says it is deprecated.
      const help = await runCli(['vm', 'create', '--help'])
      const flagLine = help.stdout.split('\n').find((line) => line.includes('--console-password-stdin')) ?? ''
      log(`CLI-20 help exit=${help.code} line="${flagLine.trim().slice(0, 120)}"`)
      expect(help.code).toBe(0)
      expect(flagLine.replace(/^\s*--console-password-stdin\s+/, '')).toMatch(/^deprecated/)
    } finally {
      fs.rmSync(CONSOLE_PASSWORD_DIR, { recursive: true, force: true })
      if (consoleVmId !== '') {
        // A failure here is logged, not thrown over the case's own error; afterAll tries again and fails the run.
        try {
          const vmId = consoleVmId
          await cleanUp([[`delete VM ${vmId}`, () => deleteOnceSettled(`CLI-20 ${VM4_NAME}`, vmId)]])
          consoleVmId = ''
        } catch (error) {
          log(`CLI-20 delete ${VM4_NAME} failed, afterAll tries again: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  })

  // titan-ops features/vm/user-stories.md#us-vm-userdata · titan-ops features/vm/design.md#vm-create-flow ·
  // OpenViCloud/titan-cli:command/vm/lifecycle.go (readUserData: the file's exact bytes, refused before any request when
  // unreadable, past maxUserDataBytes or not UTF-8). The accepted file rode CLI-20's first create.
  test('CLI-23 `vm create --user-data` sends the file byte for byte; a missing, too large or non-UTF-8 file is refused with no VM', async () => {
    try {
      expect(cli23UserData, 'CLI-20 made its VM and read it back').not.toBeNull()
      log(`CLI-23 userData of ${VM4_NAME}: ${JSON.stringify(cli23UserData)}`)
      expect(Buffer.from(cli23UserData!, 'utf8').equals(Buffer.from(CLI23_USER_DATA, 'utf8'))).toBe(true)

      const { clusterId, templateId } = await envOf()
      const network = await runNetwork()
      fs.writeFileSync(`${USER_DATA_DIR}/too-large`, 'a'.repeat(32_769))
      fs.writeFileSync(`${USER_DATA_DIR}/not-utf8`, Buffer.from([0x23, 0x20, 0xff, 0x0a]))
      const refusals: Array<[string, string]> = [
        [`${USER_DATA_DIR}/missing`, 'cannot read the user data file'],
        [`${USER_DATA_DIR}/too-large`, 'is 32769 bytes, more than the 32768 byte limit'],
        [`${USER_DATA_DIR}/not-utf8`, 'is not valid UTF-8'],
      ]
      for (const [file, message] of refusals) {
        const result = await runCli(['vm', 'create', VM6_NAME, '--cluster', clusterId, '--network', network.name,
          '--template', templateId, '--size', 'm', '--user-data', file])
        log(`CLI-23 ${file} exit=${result.code} stderr="${result.stderr.trim()}"`)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(message)
      }
      const vms = await get('tenant', '/v1/tenant/vms') as Array<{ id: string, name: string }>
      expect(vms.filter((v) => v.name === VM6_NAME).map((v) => v.id)).toEqual([])
      expect(countOf(await activityOf(VM6_NAME), 'vm.create_requested')).toBe(0)
    } finally {
      fs.rmSync(USER_DATA_DIR, { recursive: true, force: true })
    }
  })

  // OpenViCloud/titan-cli:command/sshkey/sshkey.go newDelete (delete --yes)
  test('CLI-17 `ssh-key delete --yes` removes the key from `ssh-key list`', async () => {
    const deletedResult = await runCli(['ssh-key', 'delete', KEY_NAME, '--yes'])
    log(`CLI-17 exit=${deletedResult.code} stderr="${deletedResult.stderr.trim()}"`)
    expect(deletedResult.code, deletedResult.stderr).toBe(0)
    // newDelete only calls deps.Printer.Message("SSH key %s deleted.", …), to Err.
    expect(deletedResult.stderr).toMatch(/deleted/)
    const listed = await runCli(['ssh-key', 'list', '-o', 'json'])
    expect(listed.code, listed.stderr).toBe(0)
    const names = (JSON.parse(listed.stdout) as Array<{ name: string }>).map((k) => k.name)
    expect(names).not.toContain(KEY_NAME)
    lifecycleKeyId = '' // deleted here; afterAll's DELETE would otherwise 404 on a second run after a mid-test failure.
  })
})

// CLI-29..35: the network and network rule commands on networks of beta-user's own. CLI-29 raises maxNetworks for
// this describe's two networks and CLI-34 gives it back; afterAll deletes what a red case left and gives it back again.
test.describe.serial('cli network', () => {
  test.describe.configure({ timeout: 25 * 60_000 })

  const NET = `rg-netcli-${RUN}`
  const NET2 = `rg-netcli2-${RUN}`
  const NET3 = `rg-netcli3-${RUN}`
  const NOPE = `rg-nope-${RUN}`
  let tenantId = ''
  let original: { maxVms: number, maxNetworks: number } | null = null
  let netId = ''
  let net2Id = ''
  let rangeRuleId = ''

  // maxVms and maxNetworks are mandatory in the body; a cap not sent keeps its value
  // (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Tenant/UpdateTenantQuotaEndpoint.cs UpdateQuotaValidator, UpdateQuotaRequest).
  async function setQuota(body: Record<string, number>): Promise<void> {
    log(`quota ← ${JSON.stringify(body)}`)
    expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, body), 204)
  }

  async function restoreQuota(): Promise<void> {
    if (original !== null) {
      await setQuota(original)
      original = null
    }
  }

  async function rulesOf(id: string): Promise<any[]> {
    return await get('tenant', `/v1/tenant/networks/${id}/firewall-rules`) as any[]
  }

  function idOf(stdout: string): string {
    const match = stdout.match(/^ID:\s+(\S+)/m)
    expect(match, `an ID line in: ${stdout.slice(0, 300)}`).not.toBeNull()
    return match![1]
  }

  function liveIds(networks: any[]): string[] {
    return networks.map((n) => `${n.id}:${n.status}`).sort()
  }

  test.beforeAll(async () => {
    tenantId = (await get('tenant', '/v1/tenant')).id
  })

  test.afterAll(async () => {
    const steps: Array<[string, () => Promise<void>]> = []
    for (const id of [net2Id, netId]) {
      if (id !== '') {
        steps.push([`delete network ${id}`, () => deleteNetwork(id)])
      }
    }
    steps.push(['give back maxNetworks', () => restoreQuota()])
    await cleanUp(steps)
  })

  // OpenViCloud/titan-cli:command/network/network.go (newCreate, waitUntilCreated, Resolve, printNetwork; newList's columns
  // NAME ID CLUSTER STATUS CIDR "PUBLIC IPV6" INGRESS EGRESS) · titan-ops features/cli/design.md#network-commands ·
  // titan-ops features/network/design.md#firewall-default-policy (a network created with no policy: ingress Deny, egress Allow)
  test('CLI-29 `network create --wait` with no flag reaches Created; list, get by name and id, and -o json match the API', async () => {
    const row = (await get('admin', '/v1/tenants') as any[]).find((t) => t.id === tenantId)
    expect(row, `tenant ${tenantId} in GET /v1/tenants`).toBeDefined()
    const counting = (await listNetworks()).filter((n) => !['Deleting', 'Deleted', 'NotFound', 'Failed'].includes(n.status)).length
    original = { maxVms: row.maxVms, maxNetworks: row.maxNetworks }
    await setQuota({ maxVms: row.maxVms, maxNetworks: Math.max(row.maxNetworks, counting) + 2 })

    const { clusterId } = await envOf()
    const created = await runCli(['network', 'create', NET, '--cluster', clusterId, '--wait'])
    log(`CLI-29 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
    if (created.code === 0) {
      netId = idOf(created.stdout)
    } else {
      netId = (await listNetworks()).find((n) => n.name === NET)?.id ?? ''
    }
    expect(created.code, created.stderr).toBe(0)
    expect(created.stdout).toMatch(/^Status:\s+Created$/m)

    const fromApi = await get('tenant', `/v1/tenant/networks/${netId}`)
    const listed = await runCli(['network', 'list'])
    log(`CLI-29 list exit=${listed.code}\n${listed.stdout}`)
    expect(listed.code, listed.stderr).toBe(0)
    const line = listed.stdout.split('\n').find((l) => l.split(/\s+/)[0] === NET)
    expect(line, `a list line for ${NET}`).toBeDefined()
    const cells = line!.trim().split(/\s+/)
    expect(cells).toEqual(expect.arrayContaining([NET, netId, clusterId, 'Created', fromApi.cidr]))
    expect(cells.slice(-2), 'INGRESS and EGRESS are the server defaults').toEqual(['Deny', 'Allow'])

    const byName = await runCli(['network', 'get', NET])
    const byId = await runCli(['network', 'get', netId])
    expect(byName.code, byName.stderr).toBe(0)
    expect(byId.code, byId.stderr).toBe(0)
    expect(idOf(byName.stdout)).toBe(netId)
    expect(idOf(byId.stdout)).toBe(netId)

    const json = await runCli(['network', 'get', netId, '-o', 'json'])
    expect(json.code, json.stderr).toBe(0)
    const parsed = JSON.parse(json.stdout)
    log(`CLI-29 json ${JSON.stringify({ id: parsed.id, status: parsed.status, in: parsed.defaultIngressPolicy, out: parsed.defaultEgressPolicy })}`)
    for (const field of ['id', 'status', 'defaultIngressPolicy', 'defaultEgressPolicy']) {
      expect(parsed[field], field).toBe(fromApi[field])
    }
  })

  // OpenViCloud/titan-cli:command/network/network.go (parsePolicy: allow or deny in any case; newCreate) ·
  // titan-ops features/cli/design.md#network-commands · titan-ops features/cli/design.md#error-codes
  test('CLI-30 a policy word other than allow or deny is refused before any request; --ingress ALLOW --egress deny --ipv6 is sent; a taken name is NETWORK_NAME_TAKEN', async () => {
    const { clusterId } = await envOf()
    try {
      const before = liveIds(await listNetworks())
      const block = await runCli(['network', 'create', NET2, '--cluster', clusterId, '--ingress', 'block'])
      log(`CLI-30 block exit=${block.code} stderr="${block.stderr.trim()}"`)
      expect(block.code).not.toBe(0)
      expect(block.stderr).toContain('"block"')
      expect(block.stderr).toContain('allow or deny')
      expect(liveIds(await listNetworks()), 'no new network').toEqual(before)

      let ipv6 = true
      let made = await runCli(['network', 'create', NET2, '--cluster', clusterId, '--ingress', 'ALLOW', '--egress', 'deny', '--ipv6', '--wait'])
      log(`CLI-30 create exit=${made.code} stderr="${made.stderr.trim()}"`)
      if (made.code !== 0 && /\((IPV6_NOT_AVAILABLE|IPV6_QUOTA_EXCEEDED)\)/.test(made.stderr)) {
        ipv6 = false
        test.info().annotations.push({ type: 'N/A', description: `the --ipv6 part: ${made.stderr.trim().slice(0, 160)}` })
        made = await runCli(['network', 'create', NET2, '--cluster', clusterId, '--ingress', 'ALLOW', '--egress', 'deny', '--wait'])
        log(`CLI-30 create without --ipv6 exit=${made.code} stderr="${made.stderr.trim()}"`)
      }
      if (made.code === 0) {
        net2Id = idOf(made.stdout)
      } else {
        net2Id = (await listNetworks()).find((n) => n.name === NET2)?.id ?? ''
      }
      expect(made.code, made.stderr).toBe(0)
      const fromApi = await get('tenant', `/v1/tenant/networks/${net2Id}`)
      log(`CLI-30 api in=${fromApi.defaultIngressPolicy} out=${fromApi.defaultEgressPolicy} ipv6=${fromApi.publicIpv6Subnet}`)
      expect(fromApi.defaultIngressPolicy).toBe('Allow')
      expect(fromApi.defaultEgressPolicy).toBe('Deny')
      if (ipv6) {
        expect(fromApi.publicIpv6Subnet).not.toBeNull()
      }

      const taken = await runCli(['network', 'create', NET2, '--cluster', clusterId])
      log(`CLI-30 taken exit=${taken.code} stderr="${taken.stderr.trim()}"`)
      expect(taken.code).not.toBe(0)
      expect(taken.stderr).toContain('(NETWORK_NAME_TAKEN)')
    } finally {
      if (net2Id !== '') {
        const removed = await runCli(['network', 'delete', net2Id, '--yes', '--wait'])
        log(`CLI-30 delete ${net2Id} exit=${removed.code} stderr="${removed.stderr.trim()}"`)
        if (removed.code === 0) {
          net2Id = ''
        }
      }
    }
  })

  // OpenViCloud/titan-cli:command/network/rule.go (ruleBody, ports: one port, first-last, or "-"; waitUntilEnabled;
  // newRuleList's columns ID DIRECTION PROTOCOL PORTS CIDR STATUS) · titan-ops features/cli/design.md#network-commands
  test('CLI-31 `network rule add --wait` adds a port, a range and an ICMP rule; `rule list` and the API show their ports', async () => {
    const adds: Array<[string, string[]]> = [
      ['22', ['--direction', 'ingress', '--protocol', 'tcp', '--port', '22', '--cidr', '::/0']],
      ['8000-8010', ['--direction', 'ingress', '--protocol', 'tcp', '--port', '8000-8010', '--cidr', '0.0.0.0/0']],
      ['-', ['--direction', 'egress', '--protocol', 'icmp', '--cidr', '0.0.0.0/0']],
    ]
    const ids: Record<string, string> = {}
    for (const [ports, flags] of adds) {
      const added = await runCli(['network', 'rule', 'add', NET, ...flags, '--wait'])
      log(`CLI-31 add ${ports} exit=${added.code} stdout="${added.stdout.trim()}" stderr="${added.stderr.trim()}"`)
      expect(added.code, added.stderr).toBe(0)
      expect(added.stdout).toMatch(/^Status:\s+enabled$/m)
      ids[ports] = idOf(added.stdout)
    }
    rangeRuleId = ids['8000-8010']

    const listed = await runCli(['network', 'rule', 'list', NET])
    log(`CLI-31 rule list exit=${listed.code}\n${listed.stdout}`)
    expect(listed.code, listed.stderr).toBe(0)
    const fromApi = await rulesOf(netId)
    expect(fromApi.length, 'the network has the three rules only').toBe(3)
    const lines = listed.stdout.split('\n').filter((l) => /^[0-9a-f]{8}-/.test(l.trim()))
    expect(lines.length).toBe(3)
    const want: Record<string, [string, string]> = { '22': ['Ingress', 'TCP'], '8000-8010': ['Ingress', 'TCP'], '-': ['Egress', 'ICMP'] }
    for (const [ports, id] of Object.entries(ids)) {
      const cells = lines.find((l) => l.trim().startsWith(id))!.trim().split(/\s+/)
      expect(cells.slice(1, 4), `rule ${id}`).toEqual([...want[ports], ports])
    }
    const port22 = fromApi.find((r) => r.id === ids['22'])
    expect([port22.startPort, port22.endPort]).toEqual([22, 22])
    const icmp = fromApi.find((r) => r.id === ids['-'])
    expect([icmp.startPort, icmp.endPort]).toEqual([null, null])
  })

  // OpenViCloud/titan-cli:command/network/rule.go (ruleBody, parsePorts, parsePort) · titan-ops features/cli/design.md#network-commands
  test('CLI-32 `rule add` refuses a missing or extra port, port 0, a reversed range, an unknown direction or protocol, before any request', async () => {
    const before = (await rulesOf(netId)).length
    const valid = { direction: 'ingress', protocol: 'tcp', port: '22' }
    const cases: Array<[Record<string, string | null>, string]> = [
      [{ port: null }, 'needs --port'],
      [{ protocol: 'icmp' }, 'takes no --port'],
      [{ port: '0' }, '1 to 65535'],
      [{ port: '30-20' }, 'above the last'],
      [{ direction: 'in' }, 'ingress or egress'],
      [{ protocol: 'sctp' }, 'tcp, udp, icmp or all'],
    ]
    for (const [change, says] of cases) {
      const flags: Record<string, string | null> = { ...valid, ...change }
      const args = ['network', 'rule', 'add', NET, '--direction', flags.direction!, '--protocol', flags.protocol!, '--cidr', '::/0']
      if (flags.port !== null) {
        args.push('--port', flags.port!)
      }
      const refused = await runCli(args)
      log(`CLI-32 ${JSON.stringify(change)} exit=${refused.code} stderr="${refused.stderr.trim()}"`)
      expect(refused.code).not.toBe(0)
      expect(refused.stderr).toContain(says)
    }
    expect((await rulesOf(netId)).length, 'no rule added').toBe(before)
  })

  // OpenViCloud/titan-cli:command/network/network.go (newRename) · OpenViCloud/titan-cli:command/network/rule.go (newRuleDelete) ·
  // titan-ops features/cli/design.md#network-commands
  test('CLI-33 rename; a declined rule delete keeps the rule; `--yes` deletes it within 5 minutes', async () => {
    test.setTimeout(10 * 60_000)
    const renamed = await runCli(['network', 'rename', NET, NET3])
    log(`CLI-33 rename exit=${renamed.code} stderr="${renamed.stderr.trim()}"`)
    expect(renamed.code, renamed.stderr).toBe(0)
    const got = await runCli(['network', 'get', NET3])
    expect(got.code, got.stderr).toBe(0)
    expect(got.stdout).toMatch(new RegExp(`^Name:\\s+${NET3}$`, 'm'))

    const declined = await runWithStdin(['network', 'rule', 'delete', NET3, rangeRuleId], 'n\n')
    log(`CLI-33 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
    expect(declined.code).not.toBe(0)
    expect(declined.stderr).toMatch(/not deleted/)
    const stillListed = await runCli(['network', 'rule', 'list', NET3])
    expect(stillListed.stdout).toContain(rangeRuleId)

    const removed = await runCli(['network', 'rule', 'delete', NET3, rangeRuleId, '--yes'])
    log(`CLI-33 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
    expect(removed.code, removed.stderr).toBe(0)
    const until = Date.now() + 5 * 60_000
    let gone = false
    while (!gone && Date.now() < until) {
      gone = !(await rulesOf(netId)).some((r) => r.id === rangeRuleId)
      if (!gone) {
        await sleep(10_000)
      }
    }
    expect(gone, `rule ${rangeRuleId} gone from GET …/firewall-rules within 5 minutes`).toBe(true)
  })

  // OpenViCloud/titan-cli:command/network/network.go (newDelete, waitUntilDeleted) · titan-ops features/cli/design.md#network-commands
  test('CLI-34 a declined network delete keeps it; `--yes --wait` deletes it and the list no longer has it', async () => {
    test.setTimeout(10 * 60_000)
    const declined = await runWithStdin(['network', 'delete', NET3], 'n\n')
    log(`CLI-34 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
    expect(declined.code).not.toBe(0)
    expect(declined.stderr).toMatch(/not deleted/)
    const stillListed = await runCli(['network', 'list'])
    expect(stillListed.stdout.split('\n').some((l) => l.split(/\s+/)[0] === NET3), `${NET3} still listed`).toBe(true)

    const removed = await runCli(['network', 'delete', NET3, '--yes', '--wait'])
    log(`CLI-34 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
    expect(removed.code, removed.stderr).toBe(0)
    expect(removed.stderr).toContain(`Network ${NET3} deleted.`)
    const reply = await call('tenant', 'GET', `/v1/tenant/networks/${netId}`)
    log(`CLI-34 GET ${reply.status} ${reply.text.slice(0, 160)}`)
    expect(reply.status === 404 || (reply.status === 200 && bodyOf(reply).status === 'Deleted'), `404 or Deleted: ${reply.status}`).toBe(true)
    netId = ''
    const listed = await runCli(['network', 'list'])
    expect(listed.stdout.split('\n').some((l) => l.split(/\s+/)[0] === NET3), `${NET3} no longer listed`).toBe(false)
    await restoreQuota()
  })

  // OpenViCloud/titan-cli:command/network/network.go (Resolve) · titan-ops features/cli/design.md#network-commands
  test('CLI-35 get, rule add and delete of a network that does not exist name it and point to `network list`', async () => {
    const before = liveIds(await listNetworks())
    const commands = [
      ['network', 'get', NOPE],
      ['network', 'rule', 'add', NOPE, '--direction', 'ingress', '--protocol', 'tcp', '--port', '22', '--cidr', '::/0'],
      ['network', 'delete', NOPE, '--yes'],
    ]
    for (const args of commands) {
      const refused = await runCli(args)
      log(`CLI-35 ${args.slice(1, 3).join(' ')} exit=${refused.code} stderr="${refused.stderr.trim()}"`)
      expect(refused.code).not.toBe(0)
      expect(refused.stderr).toContain(`no network named "${NOPE}"`)
      expect(refused.stderr).toContain('openvicloud network list')
    }
    expect(liveIds(await listNetworks()), 'GET /v1/tenant/networks unchanged').toEqual(before)
  })
})

// CLI-42: a load balancer's whole life through the CLI, on a network of its own with public IPv6 (a load balancer needs
// one: titan-ops features/load-balancer/design.md#lb-needs-public-ipv6) and a VM of its own. After 'cli lifecycle', whose
// afterAll deleted that describe's VMs: dev's Incus host runs one VM of this file at a time. CLI-42 raises maxNetworks and
// gives it back in its finally; afterAll deletes what is left and gives it back again.
test.describe.serial('cli load balancer', () => {
  test.describe.configure({ timeout: 30 * 60_000 })

  const NET4 = `rg-netcli4-${RUN}`
  const VM7 = `rg-vmcli7-${RUN}`
  const LB2 = `rg-lbcli2-${RUN}`
  const LB3 = `rg-lbcli3-${RUN}`
  let tenantId = ''
  let maxNetworksBefore: number | null = null
  let netId = ''
  let vmId = ''
  let lbId = ''

  // The load balancer first (it sends to the VM and sits on the network), then the VM, then the network.
  async function removeAll(): Promise<void> {
    const steps: Array<[string, () => Promise<void>]> = []
    if (lbId !== '') {
      const id = lbId
      steps.push([`delete load balancer ${id}`, async () => {
        await removeLoadBalancer(id)
        lbId = ''
      }])
    }
    if (vmId !== '') {
      const id = vmId
      steps.push([`delete VM ${id}`, async () => {
        await deleteOnceSettled(`CLI-42 ${VM7}`, id)
        vmId = ''
      }])
    }
    if (netId !== '') {
      const id = netId
      steps.push([`delete network ${id}`, async () => {
        await deleteNetwork(id)
        netId = ''
      }])
    }
    steps.push(['give back maxNetworks', async () => {
      if (maxNetworksBefore !== null) {
        await patchQuota(tenantId, { maxNetworks: maxNetworksBefore })
        maxNetworksBefore = null
      }
    }])
    await cleanUp(steps)
  }

  test.afterAll(async () => {
    test.setTimeout(20 * 60_000)
    await removeAll()
  })

  // OpenViCloud/titan-cli:command/loadbalancer/loadbalancer.go (newCreate, newUpdate, newRename, newDelete, waitUntilAvailable;
  // newList's columns NAME ID NETWORK STATUS VIP LISTENERS BACKENDS; listenerTexts `<PROTOCOL> <port>-><target port>`;
  // printLoadBalancer: the backends as VM ids) · titan-ops features/cli/design.md#load-balancer-commands ·
  // titan-ops features/load-balancer/design.md#lb-needs-public-ipv6. The --ipv6 network takes a /64 of the cluster, as CLI-30's does.
  test('CLI-42 `load-balancer create --wait` on an IPv6 network, list, get, update, rename, a declined delete, then `delete --yes --wait`', async () => {
    const { clusterId, templateId } = await envOf()
    tenantId = (await get('tenant', '/v1/tenant')).id
    const row = await quotaRowOf(tenantId)
    const counted = occupying(await listNetworks())
    log(`CLI-42 maxNetworks=${row.maxNetworks} networks counted=${counted}`)
    maxNetworksBefore = row.maxNetworks
    await patchQuota(tenantId, { maxNetworks: Math.max(row.maxNetworks, counted) + 1 })
    try {
      const net = await runCli(['network', 'create', NET4, '--cluster', clusterId, '--ipv6', '--wait'])
      log(`CLI-42 network create exit=${net.code} stdout="${net.stdout.trim()}" stderr="${net.stderr.trim()}"`)
      netId = fieldOf(net.stdout, 'ID') ?? (await listNetworks()).find((n) => n.name === NET4)?.id ?? ''
      const noIpv6 = net.code !== 0 && /\((IPV6_NOT_AVAILABLE|IPV6_QUOTA_EXCEEDED)\)/.test(net.stderr)
      test.skip(noIpv6, `N/A: ${net.stderr.trim().slice(0, 200)}`)
      expect(net.code, net.stderr).toBe(0)

      const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as Array<{ id: string, name: string }>
      const template = templates.find((t) => t.id === templateId)
      expect(template, `template ${templateId} must still be listed in cluster ${clusterId}`).toBeTruthy()
      const vm = await runCli(['vm', 'create', VM7, '--cluster', clusterId, '--network', NET4, '--template', template!.name,
        '--size', 'm', '--wait', '--timeout', '10m'])
      log(`CLI-42 vm create exit=${vm.code} stdout="${vm.stdout.trim()}" stderr="${vm.stderr.trim()}"`)
      vmId = fieldOf(vm.stdout, 'ID') ?? (await get('tenant', '/v1/tenant/vms') as any[]).find((v) => v.name === VM7)?.id ?? ''
      expect(vm.code, vm.stderr).toBe(0)

      const created = await runCli(['load-balancer', 'create', LB2, '--network', NET4, '--listener', 'tcp:80:8080', '--backend', VM7, '--wait'])
      log(`CLI-42 create exit=${created.code} stdout="${created.stdout.trim()}" stderr="${created.stderr.trim()}"`)
      lbId = fieldOf(created.stdout, 'ID') ?? (await loadBalancersNamed(LB2))[0]?.id ?? ''
      expect(created.code, created.stderr).toBe(0)
      expect(fieldOf(created.stdout, 'Status')).toBe('Available')
      const vip = fieldOf(created.stdout, 'VIP')
      expect(vip, 'a VIP').not.toBeNull()
      expect(vip, 'a VIP').not.toBe('-')

      const listed = await runCli(['load-balancer', 'list'])
      log(`CLI-42 list exit=${listed.code}\n${listed.stdout}`)
      expect(listed.code, listed.stderr).toBe(0)
      const rows = tableOf(listed.stdout)
      expect(rows[0]).toEqual(['NAME', 'ID', 'NETWORK', 'STATUS', 'VIP', 'LISTENERS', 'BACKENDS'])
      expect(rows.find((r) => r[0] === LB2)).toEqual([LB2, lbId, netId, 'Available', vip, 'TCP 80->8080', '1'])

      const got = await runCli(['load-balancer', 'get', LB2])
      log(`CLI-42 get exit=${got.code} stdout="${got.stdout.trim()}"`)
      expect(got.code, got.stderr).toBe(0)
      expect(fieldOf(got.stdout, 'Listeners')).toBe('TCP 80->8080')
      expect(fieldOf(got.stdout, 'Backends'), 'the API answers the backend as a VM id').toBe(vmId)

      const updated = await runCli(['load-balancer', 'update', LB2, '--listener', 'tcp:80:8080', '--listener', 'udp:53', '--backend', VM7, '--wait'])
      log(`CLI-42 update exit=${updated.code} stdout="${updated.stdout.trim()}" stderr="${updated.stderr.trim()}"`)
      expect(updated.code, updated.stderr).toBe(0)
      const fromApi = await get('tenant', `/v1/tenant/load-balancers/${lbId}`)
      const listeners = (fromApi.listeners as any[]).map((l) => `${l.protocol} ${l.port}->${l.targetPort}`).sort()
      log(`CLI-42 api status=${fromApi.status} listeners=${listeners.join(', ')} backends=${JSON.stringify(fromApi.backends)}`)
      expect(listeners, 'a target port left out is the port').toEqual(['TCP 80->8080', 'UDP 53->53'])
      expect((fromApi.backends as any[]).map((b) => b.vmId)).toEqual([vmId])
      expect(fromApi.status).toBe('Available')

      const renamed = await runCli(['load-balancer', 'rename', LB2, LB3])
      log(`CLI-42 rename exit=${renamed.code} stderr="${renamed.stderr.trim()}"`)
      expect(renamed.code, renamed.stderr).toBe(0)
      const gotRenamed = await runCli(['load-balancer', 'get', LB3])
      expect(gotRenamed.code, gotRenamed.stderr).toBe(0)
      expect(fieldOf(gotRenamed.stdout, 'Name')).toBe(LB3)

      const declined = await runWithStdin(['load-balancer', 'delete', LB3], 'n\n')
      log(`CLI-42 decline exit=${declined.code} stderr="${declined.stderr.trim()}"`)
      expect(declined.code).not.toBe(0)
      expect(declined.stderr).toMatch(/not deleted/)

      const removed = await runCli(['load-balancer', 'delete', LB3, '--yes', '--wait'])
      log(`CLI-42 delete exit=${removed.code} stderr="${removed.stderr.trim()}"`)
      expect(removed.code, removed.stderr).toBe(0)
      expect(removed.stderr).toContain(`Load balancer ${LB3} deleted.`)
      const reply = await call('tenant', 'GET', `/v1/tenant/load-balancers/${lbId}`)
      log(`CLI-42 GET ${reply.status} ${reply.text.slice(0, 160)}`)
      expect(reply.status === 404 || (reply.status === 200 && bodyOf(reply).status === 'Deleted'), `404 or Deleted: ${reply.status}`).toBe(true)
      lbId = ''
    } finally {
      await removeAll()
    }
  })
})

// CLI-44 needs no resource and no session state of the chains above: its own describe, so a red case elsewhere skips nothing here.
test.describe('cli unknown subcommands', () => {
  // OpenViCloud/titan-cli:command/groups.go (RefuseUnknownSubcommands: `unknown command %q for %q: see \`%s --help\``) ·
  // OpenViCloud/titan-cli:cmd/openvicloud/main.go (main: exit 1 on an error) · titan-ops features/cli/design.md#money-is-read-only
  test('CLI-44 `billing invoice pay`, `wallet topup create`, `vm lst`, `volume snapshot nope` exit 1 and point to the group\'s --help; no top-up or invoice changes', async () => {
    const topups = await get('tenant', '/v1/tenant/topups')
    const invoices = await get('tenant', '/v1/tenant/billing/invoices')
    const commands: Array<[string[], string]> = [
      [['billing', 'invoice', 'pay', crypto.randomUUID()], 'openvicloud billing invoice'],
      [['wallet', 'topup', 'create'], 'openvicloud wallet topup'],
      [['vm', 'lst'], 'openvicloud vm'],
      [['volume', 'snapshot', 'nope'], 'openvicloud volume snapshot'],
    ]
    for (const [args, group] of commands) {
      const word = args[group.split(' ').length - 1]
      const result = await runCli(args)
      log(`CLI-44 ${args.join(' ')} exit=${result.code} stderr="${result.stderr.trim()}"`)
      expect(result.code, args.join(' ')).toBe(1)
      expect(result.stderr).toContain(`unknown command "${word}" for "${group}"`)
      expect(result.stderr).toContain(`${group} --help`)
    }
    expect(await get('tenant', '/v1/tenant/topups'), 'GET /v1/tenant/topups unchanged').toEqual(topups)
    expect(await get('tenant', '/v1/tenant/billing/invoices'), 'GET /v1/tenant/billing/invoices unchanged').toEqual(invoices)
  })
})

// Its own config dir, so no login session can answer in the token's place; the token is made through the API and
// deleted in afterAll. The secret goes to the CLI by environment only, never into the log.
test.describe.serial('cli api token', () => {
  const emptyHome = '/work/cli-home-token'
  const secret = newSecret()
  let tokenId = ''

  function runWithToken(token: string, args: string[]): Promise<CliResult> {
    return new Promise((resolve) => {
      const child = spawn(BINARY, args, { env: { ...cliEnv(), XDG_CONFIG_HOME: emptyHome, OPENVICLOUD_TOKEN: token } })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
      child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
      child.on('close', (code) => {
        let exit = -1
        if (code !== null) {
          exit = code
        }
        resolve({ code: exit, stdout, stderr })
      })
    })
  }

  test.afterAll(async () => {
    if (tokenId !== '') {
      const deleted = await call('tenant', 'DELETE', `/v1/tenant/api-tokens/${tokenId}`)
      expect([204, 404], `${deleted.url} → ${deleted.text.slice(0, 200)}`).toContain(deleted.status)
    }
  })

  // OpenViCloud/titan-cli:command/root.go (Deps.ApiToken, ApiTokenFromEnv: OPENVICLOUD_TOKEN replaces the session);
  // OpenViCloud/titan-cli:output/problem.go Explain (401 with SentApiToken names OPENVICLOUD_TOKEN) · titan-ops features/cli/design.md#api-token
  test('CLI-18 OPENVICLOUD_TOKEN with no session: tenant get and vm list work; an unknown token names OPENVICLOUD_TOKEN, not auth login', async () => {
    fs.rmSync(emptyHome, { recursive: true, force: true })
    fs.mkdirSync(emptyHome, { recursive: true })
    const created = await call('tenant', 'POST', '/v1/tenant/api-tokens', { name: `rg-tok-cli-${RUN}`, token: secret, expiresInDays: 30 }, newKey())
    expectStatus(created, 201)
    tokenId = bodyOf(created).apiTokenId

    const tenant = await runWithToken(secret, ['tenant', 'get', '-o', 'json'])
    expect(tenant.code, tenant.stderr).toBe(0)
    const fromCli = JSON.parse(tenant.stdout)
    const fromApi = await get('tenant', '/v1/tenant')
    for (const field of ['id', 'name', 'status', 'maxVms', 'maxNetworks']) {
      expect(fromCli[field], field).toEqual(fromApi[field])
    }
    const vms = await runWithToken(secret, ['vm', 'list'])
    expect(vms.code, vms.stderr).toBe(0)
    const unknown = await runWithToken(newSecret(), ['vm', 'list'])
    log(`CLI-18 tenant get exit=${tenant.code} vm list exit=${vms.code} unknown token exit=${unknown.code} stderr="${unknown.stderr.trim()}"`)
    expect(unknown.code).not.toBe(0)
    expect(unknown.stderr).toContain('OPENVICLOUD_TOKEN')
    expect(unknown.stderr).not.toContain('auth login')
  })
})

// CLI-04 is last and on its own: it logs the CLI out, so nothing after it in this file may assume a session.
test.describe('cli logout', () => {
  // OpenViCloud/titan-cli:command/auth/auth.go newLogout (logout), OpenViCloud/titan-cli:command/root.go Deps.explainSession (not logged in):
  // a sentence, exit ≠ 0
  test('CLI-04 after logout, `tenant get` fails with a readable sentence and a non-zero exit', async () => {
    const logout = await runCli(['auth', 'logout'])
    expect(logout.code).toBe(0)
    expect(logout.stdout).toContain('Logged out.')
    const result = await runCli(['tenant', 'get'])
    log(`CLI-04 exit=${result.code} stderr="${result.stderr.trim()}"`)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toMatch(/not logged in/i)
    expect(result.stderr).not.toMatch(/panic|goroutine|\{"/)
  })
})
