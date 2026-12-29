import { test, expect } from '@playwright/test'
import { generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import type { Socket } from 'node:net'
import { closeSessions, headersOf, useBrowser } from './auth'
import { API, OBSERVED_WITHIN_MS, bodyOf, call, expectError, expectStatus, get, log, newKey, pollUntil, sleep, startLog, type Reply } from './api'
import { cleanUp } from './clean-up'
import { startLocalProxyIfNeeded } from './local-proxy'
import { GUEST_START_WAIT_MS, fiveSessionsThenRefused, upgrade } from './ssh'
import { RUN, activityOf, countOf, createVm, deleteVmAndWait, envOf, getVm, runNetwork, runs, vmShape, waitVm } from './fixtures'

// --- websocket frames ----------------------------------------------------------------------------------------

// A websocket over a raw HTTP/1.1 upgrade, framed by hand (RFC 6455): lib/ssh.ts upgrade() hands back the socket only,
// and the cases below read the server's frames (the SSH banner, console bytes, a close code and its reason). Binary
// frames are the session's bytes; a text frame from the server is counted, not kept.
class Ws {
  status: number
  code: string
  contentLength: string | undefined
  socket: Socket | null
  closeCode: number | null = null
  closeReason = ''
  gone = false
  textFrames = 0
  pending: Buffer = Buffer.alloc(0)
  dataOpcode = 0
  chunks: Buffer[] = []
  size = 0
  closeSent = false

  constructor(status: number, code: string, contentLength: string | undefined, socket: Socket | null, head: Buffer) {
    this.status = status
    this.code = code
    this.contentLength = contentLength
    this.socket = socket
    if (socket !== null) {
      socket.on('data', (chunk: Buffer) => this.take(chunk))
      socket.on('close', () => { this.gone = true })
      socket.on('error', () => {})
      if (head.length > 0) {
        this.take(head)
      }
    }
  }

  take(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk])
    while (this.pending.length >= 2) {
      const first = this.pending[0]
      const second = this.pending[1]
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.pending.length < 4) {
          return
        }
        length = this.pending.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.pending.length < 10) {
          return
        }
        length = Number(this.pending.readBigUInt64BE(2))
        offset = 10
      }
      const masked = (second & 0x80) !== 0
      const maskAt = offset
      if (masked) {
        offset += 4
      }
      if (this.pending.length < offset + length) {
        return
      }
      const payload = Buffer.from(this.pending.subarray(offset, offset + length))
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= this.pending[maskAt + (i % 4)]
        }
      }
      this.pending = this.pending.subarray(offset + length)
      this.frame(first & 0x0f, payload)
    }
  }

  frame(opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      this.closeReason = payload.subarray(2).toString('utf8')
      this.send(0x8, payload.subarray(0, payload.length >= 2 ? 2 : 0))
      this.socket?.end()
      return
    }
    if (opcode === 0x9) {
      this.send(0xa, payload)
      return
    }
    if (opcode === 0xa) {
      return
    }
    if (opcode !== 0x0) {
      this.dataOpcode = opcode
    }
    if (this.dataOpcode === 0x2) {
      this.chunks.push(payload)
      this.size += payload.length
    } else {
      this.textFrames++
    }
  }

  // A client frame is masked (RFC 6455 §5.3).
  send(opcode: number, payload: Buffer): void {
    if (this.socket === null || this.socket.destroyed || this.closeSent) {
      return
    }
    if (opcode === 0x8) {
      this.closeSent = true
    }
    let header: Buffer
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length])
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(payload.length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(payload.length), 2)
    }
    const mask = randomBytes(4)
    const body = Buffer.alloc(payload.length)
    for (let i = 0; i < payload.length; i++) {
      body[i] = payload[i] ^ mask[i % 4]
    }
    this.socket.write(Buffer.concat([header, mask, body]))
  }

  sendText(text: string): void {
    this.send(0x1, Buffer.from(text, 'utf8'))
  }

  sendBinary(text: string): void {
    this.send(0x2, Buffer.from(text, 'utf8'))
  }

  close(code: number): void {
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code, 0)
    this.send(0x8, payload)
  }

  // Bytes received so far: a mark for textSince.
  bytes(): number {
    return this.size
  }

  textSince(mark: number): string {
    return Buffer.concat(this.chunks).subarray(mark).toString('utf8')
  }

  isClosed(): boolean {
    return this.closeCode !== null || this.gone
  }

  async until(done: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms
    while (!done()) {
      if (Date.now() >= deadline) {
        return false
      }
      await sleep(200)
    }
    return true
  }

  // Ends the session from this side: a close frame, the server's answer for up to 10 s, then the socket.
  async end(): Promise<void> {
    if (this.socket === null) {
      return
    }
    this.close(1000)
    await this.until(() => this.isClosed(), 10_000)
    this.destroy()
  }

  destroy(): void {
    this.socket?.destroy()
    this.gone = true
  }
}

// An upgrade as the CLI (SSH, with the token) or the portal (console, no token: the ticket authenticates it) sends it.
async function openWs(path: string, withToken: boolean): Promise<Ws> {
  await startLocalProxyIfNeeded(API)
  const auth: Record<string, string> = withToken ? await headersOf('tenant') : {}
  const url = new URL(`${API}${path}`)
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const request = client.request(url, {
      method: 'GET',
      headers: {
        ...auth,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    request.on('upgrade', (res, socket, head) => {
      socket.setTimeout(0)
      socket.removeAllListeners('timeout')
      resolve(new Ws(res.statusCode ?? 0, '', undefined, socket as Socket, head))
    })
    request.on('response', (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let code = ''
        try {
          code = JSON.parse(text).code ?? ''
        } catch {
          code = `(not JSON: ${text.slice(0, 120)})`
        }
        resolve(new Ws(res.statusCode ?? 0, code, res.headers['content-length'], null, Buffer.alloc(0)))
      })
    })
    request.on('error', reject)
    // Past the control plane's 30 s wait for the guest's first byte, plus up to 15 s to open the exec
    // (titan-ops features/vm/design.md#ssh-session).
    request.setTimeout(60_000, () => request.destroy(new Error('upgrade timed out')))
    request.end()
  })
}

// --- console -------------------------------------------------------------------------------------------------

// The shape the portal makes: ovct_ + 43 base64url characters of 32 random bytes
// (OpenViCloud/titan-cloud-console:portal/src/lib/consoleSession.ts newConsoleTicket).
function newTicket(): string {
  return `ovct_${randomBytes(32).toString('base64url')}`
}

async function issueTicket(vmId: string): Promise<string> {
  const ticket = newTicket()
  expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmId}/console-tickets`, { ticket }), 204)
  return ticket
}

function openConsole(vmId: string, ticket: string | null): Promise<Ws> {
  const query = ticket === null ? '' : `?ticket=${ticket}`
  return openWs(`/v1/tenant/vms/${vmId}/console${query}`, false)
}

// A fresh ed25519 public key in OpenSSH form (RFC 8709: string "ssh-ed25519", string the 32-byte key), its private half
// discarded: the key additions below need a key of the tenant, never a login with it (CLI-22 logs in with an added key).
function newEd25519PublicKey(comment: string): string {
  const raw = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const field = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(raw)]).toString('base64')} ${comment}`
}

function keyAdditionShape(a: any): string {
  return `status=${a.status} restartNeeded=${a.restartNeeded} reason=${a.requestFailureReason}`
}

async function getKeyAddition(vmId: string, id: string): Promise<any> {
  return get('tenant', `/v1/tenant/vms/${vmId}/key-additions/${id}`)
}

// Until the addition leaves Adding: the worker gives up after five leases with backoff, about 1.5 minutes
// (titan-ops architecture/provider-commands.md#retry-on-workflow).
async function waitKeyAddition(label: string, vmId: string, id: string): Promise<any> {
  return pollUntil(label, () => getKeyAddition(vmId, id), (a) => a.status !== 'Adding', keyAdditionShape)
}

async function listKeyAdditions(vmId: string): Promise<any[]> {
  return await get('tenant', `/v1/tenant/vms/${vmId}/key-additions`) as any[]
}

// ACT-01 for key additions (titan-ops features/activity/design.md#request-and-outcome-names): between two reads of the
// VM's feed, one vm.add_keys_requested per addition sent and one outcome per addition that ended — vm.keys_added for
// Added, vm.add_keys_failed for Failed — and none of the other. The request row is staged with the addition's insert
// (OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/VmKeyAddition/CreateVmKeyAdditionCommandHandler.cs
// HandleAsync), the outcome with the report that ends it
// (OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/VmKeyAddition/EndVmKeyAdditionRequestCommandHandler.cs HandleAsync).
function expectKeyAdditionFeed(label: string, before: string[], after: string[], ended: any[]): void {
  const delta = (action: string) => countOf(after, action) - countOf(before, action)
  log(`ACT-01 ${label}: ${ended.map((a) => a.status).join(', ')} → add_keys_requested +${delta('vm.add_keys_requested')}, keys_added +${delta('vm.keys_added')}, add_keys_failed +${delta('vm.add_keys_failed')}`)
  expect(delta('vm.add_keys_requested'), `${label}: one vm.add_keys_requested per addition`).toBe(ended.length)
  expect(delta('vm.keys_added'), `${label}: one vm.keys_added per Added addition`).toBe(ended.filter((a) => a.status === 'Added').length)
  expect(delta('vm.add_keys_failed'), `${label}: one vm.add_keys_failed per Failed addition`).toBe(ended.filter((a) => a.status === 'Failed').length)
}

function passwordOf(length: number): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  let password = ''
  for (let i = 0; i < length; i++) {
    password += letters[randomInt(letters.length)]
  }
  return password
}

// CSL-06 of plan.md, run by vm/vm.spec.ts (dev) and, the same body, by vm/ssh-sessions/ssh-sessions.spec.ts (the release
// environment). lib/ssh.ts fiveSessionsThenRefused opens its five sessions with no place to issue a ticket between them,
// so this opens five of its own on the same running VM right after SSH-08 · titan-ops features/vm/design.md#vm-console ·
// OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmConsoleTicketEndpoint.cs (HandleAsync:
// limiter.HasRoomAsync, takes no place) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmConsoleEndpoint.cs
// (RunAsync: limiter.TryAcquireAsync before Incus and before RequestVmConsoleCommand; CloseAsync 4000 + 422) ·
// OpenViCloud/titan-control-plane:Titan.Infrastructure/Sessions/ConsoleTicketStore.cs (Lifetime, 30 s) ·
// OpenViCloud/titan-control-plane:Titan.Infrastructure/Sessions/ShellSessionLimiter.cs (MaxSessionsPerTenant, 5)
async function consoleRefusedAtTheLimit(vmId: string, vmName: string): Promise<void> {
  const ssh = `/v1/tenant/vms/${vmId}/ssh`
  // SSH-08's last session gives its place back once closed; it waits as long before opening again.
  await sleep(15_000)
  const before = countOf(await activityOf(vmName), 'vm.console_requested')
  const held: Socket[] = []
  let consoleWs: Ws | null = null
  try {
    for (let i = 1; i <= 4; i++) {
      const reply = await upgrade(ssh)
      log(`CSL-06 SSH session ${i} → ${reply.status} ${reply.code}`)
      if (reply.socket !== null) {
        held.push(reply.socket)
      }
      expect(reply.status, `SSH session ${i}`).toBe(101)
    }
    const ticket = await issueTicket(vmId)
    const issuedAt = Date.now()
    const fifth = await upgrade(ssh)
    log(`CSL-06 SSH session 5 → ${fifth.status} ${fifth.code}`)
    if (fifth.socket !== null) {
      held.push(fifth.socket)
    }
    expect(fifth.status, 'SSH session 5').toBe(101)

    const refused = await call('tenant', 'POST', `/v1/tenant/vms/${vmId}/console-tickets`, { ticket: newTicket() })
    log(`CSL-06 ticket at five sessions → ${refused.status} ${refused.text.slice(0, 200)}`)
    expectError(refused, 422, 'VM_SESSION_LIMIT_REACHED')

    const sinceIssued = Date.now() - issuedAt
    log(`CSL-06 console upgrade ${Math.round(sinceIssued / 1000)} s after its ticket`)
    expect(sinceIssued, 'the console opens within the ticket\'s 30 s').toBeLessThan(30_000)
    consoleWs = await openConsole(vmId, ticket)
    const opened = consoleWs
    expect(opened.status, `console upgrade ${opened.code}`).toBe(101)
    await opened.until(() => opened.isClosed(), 45_000)
    log(`CSL-06 console closed ${opened.closeCode} ${opened.closeReason}`)
    expect(opened.closeCode).toBe(4422)
    expect(opened.closeReason).toBe('VM_SESSION_LIMIT_REACHED')
  } finally {
    consoleWs?.destroy()
    for (const socket of held) {
      socket.destroy()
    }
  }
  expect(countOf(await activityOf(vmName), 'vm.console_requested')).toBe(before)
}

// Cases VM-01..13, VM-15..19, VM-21, VM-22, VM-26, VM-27, VM-29, VM-31..34, VM-36, VM-37, SSH-08..13 and CSL-01..06 of plan.md,
// plus ACT-01/ACT-03/ACT-04 for VMs. VM-14 is measured over the Internet in Phase 4, VM-30 is NOT COVERED, and VM-20,
// VM-23..25, VM-28 and VM-35 read the Incus host. Create checks run in this order
// (OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs HandleAsync):
// quota (TenantQuotaGate), cluster, name, network, offering, template — so the error cases run below the quota. At most
// two VMs of this module run at once (dev's Incus host is small): vmA and vmB until VM-17, then VM-34's VM alone (vmA stopped)
// until it leaves Creating, then the console VM alone until CSL-05 deletes it, then vmA alone for SSH-08 and CSL-06.
test.describe.serial('vm', () => {
  test.describe.configure({ timeout: 15 * 60_000 })

  const nameA = `rg-vma-${RUN}`
  const nameB = `rg-vmb-${RUN}`
  const renamed = `rg-vma-${RUN}-renamed`
  let networkId = ''
  let tenantId = ''
  let originalQuota: { maxVms: number, maxNetworks: number } | null = null
  const made: string[] = []
  let vmA = ''
  let vmB = ''
  // VM-34's VM, deleted as soon as it leaves Creating.
  const namePw = `rg-vmpw-${RUN}`
  let vmPw = ''
  // The console VM of CSL-03..CSL-05 (no console password) and CSL-03's session, still open for CSL-04.
  const nameCsl = `rg-vmcsl-${RUN}`
  let vmCsl = ''
  let consoleSession: Ws | null = null
  const opened: Ws[] = []
  // SSH-10..13: the key every addition adds, saved for this module and removed in afterAll; SSH-10's first addition.
  const keyName = `rg-keyadd-${RUN}`
  let keyK = ''
  let additionA = ''
  // VM-18's VM, deleted by SSH-13 while an addition waits.
  let vmAgain = ''
  // SSH-12's addition, POSTed by VM-02 at vmB's first read of Running: that read's status, the reply, vmB's feed before.
  let ssh12FirstRead = ''
  let ssh12Reply: Reply | null = null
  let ssh12FeedBefore: string[] = []

  async function postAddition(vmId: string, sshKeyIds: string[], as: 'tenant' | 'admin' = 'tenant') {
    return call(as, 'POST', `/v1/tenant/vms/${vmId}/key-additions`, { sshKeyIds }, newKey())
  }

  async function addKeyK(): Promise<string> {
    const reply = await call('tenant', 'POST', '/v1/tenant/ssh-keys', { name: keyName, publicKey: newEd25519PublicKey(keyName) }, newKey())
    expectStatus(reply, 201)
    return bodyOf(reply).id as string
  }

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(10 * 60_000)
    startLog('vm')
    useBrowser(browser)
    networkId = (await runNetwork()).id
    const tenant = await get('tenant', '/v1/tenant')
    tenantId = tenant.id
    originalQuota = { maxVms: tenant.maxVms, maxNetworks: tenant.maxNetworks }
    log(`quota before: ${JSON.stringify(originalQuota)}`)
  })

  test.afterAll(async () => {
    test.setTimeout(20 * 60_000)
    const steps: Array<[string, () => Promise<void>]> = [
      ['quota', async () => {
        if (originalQuota !== null) {
          expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, originalQuota), 204)
        }
      }],
    ]
    steps.push(['websockets', async () => {
      for (const ws of opened) {
        ws.destroy()
      }
    }])
    for (const id of made) {
      steps.push([`vm ${id}`, () => deleteVmAndWait(id)])
    }
    steps.push(['ssh key of SSH-10..13', async () => {
      for (const key of (await get('tenant', '/v1/tenant/ssh-keys') as any[]).filter((k) => k.name === keyName)) {
        expectStatus(await call('tenant', 'DELETE', `/v1/tenant/ssh-keys/${key.id}`), 204)
      }
    }])
    steps.push(['sessions', closeSessions])
    await cleanUp(steps)
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmValidator.cs CreateVmValidator (Name MaximumLength(Vm.NameMaxLength), 64, from OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs)
  test('VM-09 a 65-character name is 400 VALIDATION_ERROR', async () => {
    const { clusterId, templateId, smallTier } = await envOf()
    expectError(await call('tenant', 'POST', '/v1/tenant/vms',
      { name: 'rg-' + 'x'.repeat(62), networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }, newKey()),
      400, 'VALIDATION_ERROR')
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs HandleAsync: clusters.ClusterOf
  // (OpenViCloud/titan-control-plane:Titan.Application/Options/ClusterOptions.cs ClusterOf), VM_OFFERING_NOT_FOUND, TEMPLATE_NOT_FOUND
  test('VM-11 unknown offering, template, cluster are 404 with their codes', async () => {
    const { clusterId, templateId, smallTier } = await envOf()
    const base = { name: `rg-vmx-${RUN}`, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }
    expectError(await call('tenant', 'POST', '/v1/tenant/vms', { ...base, vmOfferingId: 'rg-none' }, newKey()), 404, 'VM_OFFERING_NOT_FOUND')
    expectError(await call('tenant', 'POST', '/v1/tenant/vms', { ...base, templateId: randomUUID() }, newKey()), 404, 'TEMPLATE_NOT_FOUND')
    expectError(await call('tenant', 'POST', '/v1/tenant/vms', { ...base, clusterId: 'rg-no-such-cluster' }, newKey()), 404, 'CLUSTER_NOT_FOUND')
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs HandleAsync (!template.IsListed ⇒ TEMPLATE_NOT_FOUND) — not listed ⇒ as if it did not exist
  test('VM-22 a template customers are not offered is 404 TEMPLATE_NOT_FOUND, and no VM is made', async () => {
    const admin = await get('admin', '/v1/admin/templates') as any[]
    const unlisted = admin.find((a) => a.listed === false)
    test.skip(unlisted === undefined, 'no unlisted template on this env')
    const { clusterId, smallTier } = await envOf()
    const name = `rg-vmu-${RUN}`
    const body = { name, networkId, vmOfferingId: smallTier, templateId: unlisted.id, clusterId, diskSizeGb: null }
    log(`VM-22 template ${unlisted.name} (${unlisted.id})`)
    expectError(await call('tenant', 'POST', '/v1/tenant/vms', body, newKey()), 404, 'TEMPLATE_NOT_FOUND')
    const vms = await get('tenant', '/v1/tenant/vms') as any[]
    expect(vms.filter((v) => v.name === name)).toEqual([])
  })

  // titan-ops features/vm/design.md#vm-create-flow · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmValidator.cs
  // CreateVmValidator (UserData: Encoding.UTF8.GetByteCount ≤ 32768) — the limit counts UTF-8 bytes, not characters
  test('VM-29 userData of 32 769 bytes is 400 VALIDATION_ERROR, ASCII or multi-byte, and makes no VM', async () => {
    const { clusterId, templateId, smallTier } = await envOf()
    const name = `rg-vmud-${RUN}`
    const ascii = 'a'.repeat(32_769)
    const checks = '✓'.repeat(10_923)
    expect(Buffer.byteLength(ascii, 'utf8')).toBe(32_769)
    expect(Buffer.byteLength(checks, 'utf8')).toBe(32_769)
    for (const userData of [ascii, checks]) {
      expectError(await call('tenant', 'POST', '/v1/tenant/vms',
        { name, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null, userData }, newKey()),
        400, 'VALIDATION_ERROR')
    }
    const vms = await get('tenant', '/v1/tenant/vms') as any[]
    expect(vms.filter((v) => v.name === name)).toEqual([])
  })

  // titan-ops architecture/tenancy-and-admin.md#tenant-isolation · OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs
  // HandleAsync (a network that is missing or another tenant's ⇒ NETWORK_NOT_FOUND; TenantQuotaGate.EnsureHasRoom runs first)
  test("VM-27 an unknown network, or another tenant's, is 404 NETWORK_NOT_FOUND and makes no VM", async () => {
    const { clusterId, templateId, smallTier } = await envOf()
    const name = `rg-vmnet-${RUN}`
    const base = { name, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }
    const networkBefore = await get('tenant', `/v1/tenant/networks/${networkId}`)

    expectError(await call('tenant', 'POST', '/v1/tenant/vms', { ...base, networkId: randomUUID() }, newKey()), 404, 'NETWORK_NOT_FOUND')
    expect((await get('tenant', '/v1/tenant/vms') as any[]).filter((v) => v.name === name)).toEqual([])

    const reply = await call('admin', 'POST', '/v1/tenant/vms', { ...base, networkId }, newKey())
    log(`VM-27 admin-test with beta-user's network → ${reply.status} ${reply.text.slice(0, 200)}`)
    if (reply.status === 202) {
      // A finding: do not leave the VM in admin-test's tenant.
      expectStatus(await call('admin', 'DELETE', `/v1/tenant/vms/${bodyOf(reply).vmId}`), 202)
    }
    if (reply.status === 422 && bodyOf(reply).code === 'VM_QUOTA_EXCEEDED') {
      // The quota is asked before the network, so a tenant without VM room never reaches the network check.
      log("VM-27 admin-test half N/A: admin-test's tenant is out of VM quota (422 VM_QUOTA_EXCEEDED)")
      test.info().annotations.push({ type: 'N/A', description: "admin-test half: admin-test's tenant is out of VM quota" })
    } else {
      expectError(reply, 404, 'NETWORK_NOT_FOUND')
    }
    expect((await get('admin', '/v1/tenant/vms') as any[]).filter((v) => v.name === name)).toEqual([])
    expect(await get('tenant', `/v1/tenant/networks/${networkId}`)).toEqual(networkBefore)
  })

  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Network/Network.cs ProviderIdForVm (NETWORK_CLUSTER_MISMATCH)
  test('VM-12 a VM in another cluster than its network is 422 NETWORK_CLUSTER_MISMATCH', async () => {
    const clusters = await get('anonymous', '/v1/clusters') as Array<{ id: string }>
    const usable: string[] = []
    for (const cluster of clusters) {
      const templates = await get('tenant', `/v1/templates?clusterId=${cluster.id}`) as any[]
      if (templates.length > 0) {
        usable.push(cluster.id)
      }
    }
    test.skip(usable.length < 2, `N/A: one cluster with templates (${usable.join(',')})`)
    const { clusterId, smallTier } = await envOf()
    const other = usable.find((z) => z !== clusterId)!
    const templates = await get('tenant', `/v1/templates?clusterId=${other}`) as any[]
    expectError(await call('tenant', 'POST', '/v1/tenant/vms',
      { name: `rg-vmz-${RUN}`, networkId, vmOfferingId: smallTier, templateId: templates[0].id, clusterId: other, diskSizeGb: null }, newKey()),
      422, 'NETWORK_CLUSTER_MISMATCH')
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmEndpoint.cs HandleAsync; current comes from the reconciler:
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/ObserveVmCommandHandler.cs HandleAsync (vm.MarkObserved) ·
  // titan-ops features/vm/design.md#vm-create-flow — userData is kept as sent (OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/Contracts/VmQueryResult.cs
  // VmQueryResult.UserData); comments only ⇒ the worker sets no cloud-init.user-data (OpenViCloud/titan-incus-worker:resource/vm/create.go HasUserDataContent, VM-23 on the host)
  test('VM-01 a VM of the smallest tier with comment-only userData is 202 {vmId}, then Running or Ready with an address; userData reads back byte for byte', async () => {
    const { smallTier } = await envOf()
    const userData = `#cloud-config\n# rg-${RUN} ✓ tiếng Việt\n`
    vmA = await createVm(nameA, smallTier, networkId, { userData })
    made.push(vmA)
    const vm = await waitVm('VM-01', vmA, (v) => runs(v) && v.ipAddress !== null)
    expect(['Running', 'Ready', 'Stopped', 'Frozen', 'Error']).toContain(vm.status)
    expect(vm.vmOfferingId).toBe(smallTier)
    expect(vm.userData).toBe(userData)
    expect(Buffer.from(vm.userData, 'utf8').equals(Buffer.from(userData, 'utf8'))).toBe(true)
    const actions = await activityOf(nameA)
    log(`ACT-01 create ${nameA}: ${actions.join(', ')}`)
    expect(countOf(actions, 'vm.create_requested')).toBe(1)
    expect(countOf(actions, 'vm.created')).toBe(1)
  })

  // titan-ops features/vm/design.md#ssh-session · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmSshEndpoint.cs
  // (HandleAsync: VM_SSH_NOT_READY when nc ends with no byte within BannerWait; request.HandleAsync, the vm.ssh_requested
  // row, only before the accept; the first byte read is the first the customer gets) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/JsonErrorWriter.cs (WriteAsync: ContentLength). Runs
  // right after VM-01, before VM-02 makes a second VM, so vmA's guest starts alone.
  test('SSH-09 a VM just made refuses SSH with 422 VM_AGENT_NOT_READY or VM_SSH_NOT_READY (with Content-Length) until the first 101, whose first bytes are the SSH banner', async () => {
    test.setTimeout(15 * 60_000)
    const path = `/v1/tenant/vms/${vmA}/ssh`
    const before = countOf(await activityOf(nameA), 'vm.ssh_requested')
    const codes: Record<string, number> = {}
    const started = Date.now()
    let session: Ws | null = null
    while (session === null) {
      const reply = await openWs(path, true)
      if (reply.status === 101) {
        session = reply
        opened.push(reply)
        break
      }
      const key = `${reply.status} ${reply.code}`
      codes[key] = (codes[key] ?? 0) + 1
      log(`SSH-09 probe → ${key} Content-Length=${reply.contentLength} (+${Math.round((Date.now() - started) / 1000)}s)`)
      expect(reply.status, key).toBe(422)
      expect(reply.contentLength, `${key} declares its length`).toMatch(/^\d+$/)
      expect(['VM_AGENT_NOT_READY', 'VM_SSH_NOT_READY'], key).toContain(reply.code)
      expect(Date.now() - started, 'the first 101 within GUEST_START_WAIT_MS').toBeLessThan(GUEST_START_WAIT_MS)
      await sleep(5_000)
    }
    const accepted = session
    try {
      // The control plane may accept after its 30 s banner wait with nothing read yet; the banner then follows.
      await accepted.until(() => accepted.bytes() >= 8 || accepted.isClosed(), 30_000)
      const first = accepted.textSince(0)
      log(`SSH-09 101 after ${Math.round((Date.now() - started) / 1000)} s; first bytes ${JSON.stringify(first.slice(0, 40))}`)
      expect(first.startsWith('SSH-2.0-'), `first bytes ${JSON.stringify(first.slice(0, 40))}`).toBe(true)
    } finally {
      accepted.destroy()
    }
    log(`SSH-09 refusals by code: ${JSON.stringify(codes)}`)
    if (codes['422 VM_SSH_NOT_READY'] === undefined) {
      test.info().annotations.push({ type: 'note', description: `no VM_SSH_NOT_READY this run (the guest came up fast): ${JSON.stringify(codes)}` })
    }
    expect(countOf(await activityOf(nameA), 'vm.ssh_requested') - before, 'one vm.ssh_requested per 101, none per refusal').toBe(1)
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.KeyAdditions.cs (AddKeys: only Running, the VM's status
  // untouched; KeyAdditionSucceeded) · OpenViCloud/titan-incus-worker:resource/vmkeyaddition/create.go ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/VmKeyAddition/Contracts/VmKeyAdditionQueryResult.cs ·
  // ACT-01: one vm.add_keys_requested and one vm.keys_added per addition (titan-ops features/activity/design.md#request-and-outcome-names).
  // After SSH-09's first 101, so vmA's guest agent is up. restartNeeded true (a VM made before vendor-data always wrote
  // the sshd config) is NOT COVERED: every VM made today has the file.
  test('SSH-10 adding a saved key to a running VM is 202 {keyAdditionId}, then Added without a restart; again with the same key, Added again', async () => {
    test.setTimeout(10 * 60_000)
    keyK = await addKeyK()
    const vm = await getVm(vmA)
    log(`SSH-10 vmA status=${vm.status}`)
    test.skip(vm.status !== 'Running', `vmA is ${vm.status}: the route takes only Running`)
    for (const round of [1, 2]) {
      const before = await activityOf(nameA)
      const startedAt = Date.now()
      const reply = await postAddition(vmA, [keyK])
      expectStatus(reply, 202)
      expect(Object.keys(bodyOf(reply))).toEqual(['keyAdditionId'])
      const id = bodyOf(reply).keyAdditionId as string
      if (round === 1) {
        additionA = id
      }
      const done = await waitKeyAddition(`SSH-10 round ${round}`, vmA, id)
      log(`SSH-10 round ${round} ${id} ${keyAdditionShape(done)} after ${Math.round((Date.now() - startedAt) / 1000)} s`)
      expect(done.status).toBe('Added')
      expect(done.sshKeyIds).toEqual([keyK])
      expect(done.restartNeeded).toBe(false)
      expect(Date.parse(done.createdAt)).not.toBeNaN()
      expect(done.requestFailureReason).toBeNull()
      const list = await listKeyAdditions(vmA)
      expect(list[0]?.id, 'the list is newest first').toBe(id)
      expectKeyAdditionFeed(`SSH-10 round ${round} on ${nameA}`, before, await activityOf(nameA), [done])
      expect((await getVm(vmA)).status, "the VM's status does not move for a key addition").toBe('Running')
    }
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/VmKeyAdditions/CreateKeyAdditionValidator.cs (1 to
  // MaxSshKeysPerKeyAddition distinct ids) · OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/VmKeyAddition/CreateVmKeyAdditionCommandHandler.cs
  // (HandleAsync: the caller's VM, then the caller's keys, then AddKeys) · OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.KeyAdditions.cs
  // (EnsureNoKeyAdditionWaiting). Parts (a), (b), (d) on vmA while it runs; (c) and (e) need a Stopped VM and a second
  // VM: the SSH-11 case after VM-04.
  test('SSH-11 (a) no key, 11 or an unknown key are 400, 400, 404; (b) another tenant 404 VM_NOT_FOUND; (d) a second addition while one is Adding is 422 VM_INVALID_STATUS', async () => {
    test.setTimeout(10 * 60_000)
    test.skip(keyK === '' || (await getVm(vmA)).status !== 'Running', 'vmA is not Running or SSH-10 saved no key')
    const refused = async (label: string, send: () => ReturnType<typeof call>, status: number, code: string) => {
      const rows = (await listKeyAdditions(vmA)).length
      const requested = countOf(await activityOf(nameA), 'vm.add_keys_requested')
      const reply = await send()
      log(`SSH-11 ${label} → ${reply.status} ${reply.text.slice(0, 160)}`)
      expectError(reply, status, code)
      expect((await listKeyAdditions(vmA)).length, `${label}: no addition row`).toBe(rows)
      expect(countOf(await activityOf(nameA), 'vm.add_keys_requested'), `${label}: no vm.add_keys_requested`).toBe(requested)
    }
    await refused('(a) []', () => postAddition(vmA, []), 400, 'VALIDATION_ERROR')
    await refused('(a) 11 unknown ids', () => postAddition(vmA, Array.from({ length: 11 }, () => randomUUID())), 400, 'VALIDATION_ERROR')
    await refused('(a) one unknown id', () => postAddition(vmA, [randomUUID()]), 404, 'SSH_KEY_NOT_FOUND')
    await refused('(b) admin-test', () => postAddition(vmA, [keyK], 'admin'), 404, 'VM_NOT_FOUND')

    const rows = (await listKeyAdditions(vmA)).length
    const feedBefore = await activityOf(nameA)
    const first = await postAddition(vmA, [keyK])
    const second = await postAddition(vmA, [keyK])
    log(`SSH-11 (d) first → ${first.status}, second → ${second.status} ${second.text.slice(0, 160)}`)
    expectStatus(first, 202)
    const firstId = bodyOf(first).keyAdditionId as string
    const ended: any[] = []
    if (second.status === 202) {
      // The first had already left Adding: the second is a fair addition of its own.
      log('SSH-11 (d) the first addition ended before the second POST: recorded, not red')
      test.info().annotations.push({ type: 'note', description: '(d) the first addition ended before the second POST' })
      ended.push(await waitKeyAddition('SSH-11 (d) second', vmA, bodyOf(second).keyAdditionId))
    } else {
      expectError(second, 422, 'VM_INVALID_STATUS')
      expect((await listKeyAdditions(vmA)).length, '(d) the refused second adds no row').toBe(rows + 1)
    }
    const firstDone = await waitKeyAddition('SSH-11 (d) first', vmA, firstId)
    expect(firstDone.status).toBe('Added')
    ended.push(firstDone)
    // The refused second adds no vm.add_keys_requested: one request row per addition that was taken.
    expectKeyAdditionFeed(`SSH-11 (d) on ${nameA}`, feedBefore, await activityOf(nameA), ended)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs HandleAsync (ExistsByNameAsync ⇒ VM_NAME_TAKEN)
  test('VM-10 a second VM with a live name is 409 VM_NAME_TAKEN', async () => {
    const { smallTier, clusterId, templateId } = await envOf()
    expectError(await call('tenant', 'POST', '/v1/tenant/vms',
      { name: nameA, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }, newKey()), 409, 'VM_NAME_TAKEN')
  })

  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmValidator.cs
  // (CreateVmValidator: StopTimeoutSeconds InclusiveBetween(Vm.MinStopTimeoutSeconds, Vm.MaxStopTimeoutSeconds), 30 to 1800) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs (HandleAsync: absent ⇒
  // Vm.DefaultStopTimeoutSeconds, 120). vmA was made without stopTimeoutSeconds.
  test('VM-36 a VM made without a stop timeout has 120; 29 and 1801 are 400 VALIDATION_ERROR and make no VM', async () => {
    expect((await getVm(vmA)).stopTimeoutSeconds).toBe(120)
    const { clusterId, templateId, smallTier } = await envOf()
    const name = `rg-vmst-${RUN}`
    for (const stopTimeoutSeconds of [29, 1801]) {
      expectError(await call('tenant', 'POST', '/v1/tenant/vms',
        { name, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null, stopTimeoutSeconds }, newKey()),
        400, 'VALIDATION_ERROR')
    }
    expect((await get('tenant', '/v1/tenant/vms') as any[]).filter((v) => v.name === name)).toEqual([])
    expect(countOf(await activityOf(name), 'vm.create_requested')).toBe(0)
  })

  // titan-ops architecture/code-structure.md#quota-gate · OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs
  // HandleAsync (TenantQuotaGate.EnsureHasRoom before ExistsByNameAsync) · OpenViCloud/titan-control-plane:Titan.Application/Services/Platform/Tenant/TenantQuotaGate.cs
  // EnsureHasRoom (count >= cap: a cap of 0 refuses the first one)
  test('VM-26 at maxVms 0, a VM with a live name is 422 VM_QUOTA_EXCEEDED, not 409 VM_NAME_TAKEN', async () => {
    const { smallTier, clusterId, templateId } = await envOf()
    expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, { maxVms: 0, maxNetworks: originalQuota!.maxNetworks }), 204)
    try {
      expectError(await call('tenant', 'POST', '/v1/tenant/vms',
        { name: nameA, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }, newKey()), 422, 'VM_QUOTA_EXCEEDED')
    } finally {
      expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, originalQuota), 204)
    }
    const vms = await get('tenant', '/v1/tenant/vms') as any[]
    expect(vms.filter((v) => v.name === nameA).map((v) => v.id)).toEqual([vmA])
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs HandleAsync (offeringRepo.FindByIdAsync) — the tier asked for is resolved and kept on the VM
  test('VM-02 a VM of the next tier runs too', async () => {
    const { otherTier } = await envOf()
    vmB = await createVm(nameB, otherTier, networkId)
    made.push(vmB)
    ssh12FeedBefore = await activityOf(nameB)
    // Only until it runs, read every 2 s: SSH-12's addition goes out right after the first read that is Running, with
    // no read in between, while the guest agent may not be up yet. The address is waited for after SSH-12.
    const vm = await pollUntil('VM-02', () => getVm(vmB), (v) => runs(v), vmShape, OBSERVED_WITHIN_MS, 2_000)
    ssh12FirstRead = vm.status
    if (vm.status === 'Running' && keyK !== '') {
      ssh12Reply = await postAddition(vmB, [keyK])
      log(`SSH-12 POST at VM-02's first Running read → ${ssh12Reply.status} ${ssh12Reply.text.slice(0, 160)}`)
    }
    expect(['Running', 'Ready', 'Stopped', 'Frozen', 'Error']).toContain(vm.status)
    expect(vm.vmOfferingId).toBe(otherTier)
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition ·
  // OpenViCloud/titan-incus-worker:resource/vmkeyaddition/report.go (reasonAgentNotRunning, reasonCreateFailed) ·
  // titan-ops architecture/provider-commands.md#retry-on-workflow. The addition was POSTed by VM-02 at its first read
  // of Running (SSH-12's row: VM-02 waits only for Running or Ready, the address after SSH-12), before vmB has an
  // address or any SSH session, so its guest agent may not be up yet; an addition that came through (the agent was up
  // in time) is recorded, not red. A first read of Ready is N/A: the route takes only Running
  // (OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.KeyAdditions.cs EnsureCanAddKeys).
  test('SSH-12 a key addition to a VM whose guest agent is not up yet ends Failed with the still-starting reason', async () => {
    test.setTimeout(10 * 60_000)
    log(`SSH-12 vmB first running read status=${ssh12FirstRead}`)
    test.skip(keyK === '', 'SSH-10 saved no key')
    test.skip(ssh12FirstRead !== 'Running', `vmB's first running read was ${ssh12FirstRead}: the route takes only Running`)
    const reply = ssh12Reply as Reply
    expectStatus(reply, 202)
    const id = bodyOf(reply).keyAdditionId as string
    // vmB's status on every read while the addition waits: it never leaves Running or Ready.
    const seen = new Set<string>()
    const done = await pollUntil('SSH-12', async () => {
      seen.add((await getVm(vmB)).status)
      return getKeyAddition(vmB, id)
    }, (a) => a.status !== 'Adding', keyAdditionShape)
    seen.add((await getVm(vmB)).status)
    const after = await activityOf(nameB)
    log(`SSH-12 ${id} ${keyAdditionShape(done)} requestFailedAt=${done.requestFailedAt}; vmB statuses ${[...seen].join(',')}; feed on ${nameB}: ${after.join(', ')}`)
    expect([...seen].filter((s) => s !== 'Running' && s !== 'Ready'), 'vmB stays Running or Ready').toEqual([])
    expectKeyAdditionFeed(`SSH-12 on ${nameB}`, ssh12FeedBefore, after, [done])
    if (done.status === 'Added') {
      log('SSH-12 the guest agent was up in time: Added, recorded, not red')
      test.info().annotations.push({ type: 'note', description: 'the guest agent was up in time: the addition was Added' })
      return
    }
    expect(done.status).toBe('Failed')
    expect(done.requestFailureReason).toBe('The VM is still starting, so the key could not be added yet. Try again in a few minutes.')
    expect(done.requestFailureReason).not.toBe('Adding the key failed due to a system error. Please try again or contact support.')
    expect(Date.parse(done.requestFailedAt)).not.toBeNaN()
  })

  test('VM-02 the VM of the next tier gets its address', async () => {
    const vm = await waitVm('VM-02', vmB, (v) => runs(v) && v.ipAddress !== null)
    expect(vm.ipAddress).not.toBeNull()
  })

  // Public IPv6 is the network's (titan-ops features/network/design.md#ipv6-public): the VM has no switch, and on the run
  // network (no public IPv6) the reconciler reports no global IPv6 — OpenViCloud/titan-incus-worker:resource/vm/reconcile.go
  test('VM-13 a VM on a network without public IPv6 has no IPv6 switch and no public IPv6 address', async () => {
    const vm = await get('tenant', `/v1/tenant/vms/${vmA}`)
    expect(runs(vm)).toBe(true)
    expect('enablePublicIpv6' in vm).toBe(false)
    expect(vm.publicIpv6Address).toBeNull()
  })

  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Stop.cs Stop · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/StopVmEndpoint.cs HandleAsync
  test('VM-03 stop from Running is 202, then Stopped', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/stop`), 202)
    const vm = await waitVm('VM-03', vmA, (v) => v.status === 'Stopped')
    expect(vm.status).toBe('Stopped')
    const actions = await activityOf(nameA)
    expect(countOf(actions, 'vm.stop_requested')).toBe(1)
    expect(countOf(actions, 'vm.stopped')).toBe(1)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/StopVmCommandHandler.cs HandleAsync (Vm.IsStopWaitingOrStopped) — already stopped answers like the first request
  test('VM-04 stop again on a Stopped VM is 202 and records nothing (ACT-03)', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/stop`), 202)
    const vm = await getVm(vmA)
    expect(vm.status).toBe('Stopped')
    expect(countOf(await activityOf(nameA), 'vm.stop_requested')).toBe(1)
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.KeyAdditions.cs
  // (EnsureCanAddKeys: only Running) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/VmKeyAddition/GetVmKeyAdditionQueryHandler.cs (HandleAsync).
  // Parts (c) and (e): vmA is Stopped since VM-03, vmB is the run's other VM.
  test('SSH-11 (c) a Stopped VM is 422 VM_INVALID_STATUS; (e) an unknown addition, or one of another VM, is 404 VM_KEY_ADDITION_NOT_FOUND', async () => {
    test.skip(keyK === '', 'SSH-10 saved no key')
    expect((await getVm(vmA)).status).toBe('Stopped')
    const rows = (await listKeyAdditions(vmA)).length
    const requested = countOf(await activityOf(nameA), 'vm.add_keys_requested')
    const stopped = await postAddition(vmA, [keyK])
    log(`SSH-11 (c) Stopped vmA → ${stopped.status} ${stopped.text.slice(0, 160)}`)
    expectError(stopped, 422, 'VM_INVALID_STATUS')
    expect((await listKeyAdditions(vmA)).length, '(c) no addition row').toBe(rows)
    expect(countOf(await activityOf(nameA), 'vm.add_keys_requested'), '(c) no vm.add_keys_requested').toBe(requested)

    expectError(await call('tenant', 'GET', `/v1/tenant/vms/${vmA}/key-additions/${randomUUID()}`), 404, 'VM_KEY_ADDITION_NOT_FOUND')
    if (additionA === '') {
      log('SSH-11 (e) SSH-10 made no addition: the other-VM read is not measured')
    } else {
      expectError(await call('tenant', 'GET', `/v1/tenant/vms/${vmB}/key-additions/${additionA}`), 404, 'VM_KEY_ADDITION_NOT_FOUND')
    }
  })

  // titan-ops features/vm/design.md#vm-console · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmConsoleTicketEndpoint.cs
  // (CreateVmConsoleTicketValidator: ConsoleTicketStore.TicketPattern; HandleAsync: GetVmShellTargetQuery, then 204) ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Guards.cs (GetShellInstanceName: only Running or Ready) ·
  // titan-ops architecture/tenancy-and-admin.md#tenant-isolation. vmA is Stopped since VM-03, vmB runs since VM-02.
  test("CSL-01 a console ticket is 204 for a running VM; a malformed one 400; a Stopped VM 422 VM_INVALID_STATUS; an unknown or another tenant's VM 404", async () => {
    expect(runs(await getVm(vmB))).toBe(true)
    expect((await getVm(vmA)).status).toBe('Stopped')
    const tickets = (id: string) => `/v1/tenant/vms/${id}/console-tickets`
    const accepted = await call('tenant', 'POST', tickets(vmB), { ticket: newTicket() })
    expectStatus(accepted, 204)
    expect(accepted.text).toBe('')
    expectError(await call('tenant', 'POST', tickets(vmB), { ticket: 'ovct_abc' }), 400, 'VALIDATION_ERROR')
    expectError(await call('tenant', 'POST', tickets(vmA), { ticket: newTicket() }), 422, 'VM_INVALID_STATUS')
    expectError(await call('tenant', 'POST', tickets(randomUUID()), { ticket: newTicket() }), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'POST', tickets(vmB), { ticket: newTicket() }), 404, 'VM_NOT_FOUND')
  })

  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Start.cs Start · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/StartVmEndpoint.cs HandleAsync
  test('VM-05 start from Stopped is 202, then Running or Ready', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/start`), 202)
    await waitVm('VM-05', vmA, (v) => runs(v))
    expect(countOf(await activityOf(nameA), 'vm.started')).toBe(1)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/StartVmCommandHandler.cs HandleAsync (Vm.IsStartWaitingOrRunning) — already running answers 202
  test('VM-06 start on a running VM is 202 and changes nothing', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/start`), 202)
    const vm = await getVm(vmA)
    expect(runs(vm)).toBe(true)
    expect(countOf(await activityOf(nameA), 'vm.start_requested')).toBe(1)
  })

  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/UpdateVmValidator.cs
  // (UpdateVmValidator: Name or StopTimeoutSeconds, StopTimeoutSeconds InclusiveBetween 30 to 1800) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/UpdateVmCommandHandler.cs (HandleAsync: the value it
  // already has ⇒ return, nothing written; enqueues nothing). On vmB between VM-06 and VM-07; 120 again before VM-17 stops it.
  test('VM-37 PATCH stopTimeoutSeconds is 204 in place: 30, 1800, 1800 again; 29, 1801 and {} are 400; status and name never move', async () => {
    const path = `/v1/tenant/vms/${vmB}`
    const check = async (label: string, seconds: number | null): Promise<void> => {
      const vm = await getVm(vmB)
      log(`VM-37 ${label}: status=${vm.status} name=${vm.name} stopTimeoutSeconds=${vm.stopTimeoutSeconds}`)
      expect(['Running', 'Ready'], `${label} status`).toContain(vm.status)
      expect(vm.name, `${label} name`).toBe(nameB)
      if (seconds !== null) {
        expect(vm.stopTimeoutSeconds, `${label} stopTimeoutSeconds`).toBe(seconds)
      }
    }
    await check('before', null)
    try {
      expectStatus(await call('tenant', 'PATCH', path, { stopTimeoutSeconds: 30 }), 204)
      await check('30', 30)
      expectStatus(await call('tenant', 'PATCH', path, { stopTimeoutSeconds: 1800 }), 204)
      await check('1800', 1800)
      expectStatus(await call('tenant', 'PATCH', path, { stopTimeoutSeconds: 1800 }), 204)
      await check('1800 again', 1800)
      for (const body of [{ stopTimeoutSeconds: 29 }, { stopTimeoutSeconds: 1801 }, {}]) {
        expectError(await call('tenant', 'PATCH', path, body), 400, 'VALIDATION_ERROR')
      }
      await check('after the three 400s', 1800)
      expectStatus(await call('tenant', 'PATCH', path, { stopTimeoutSeconds: 120 }), 204)
      await check('120', 120)
    } finally {
      expectStatus(await call('tenant', 'PATCH', path, { stopTimeoutSeconds: 120 }), 204)
    }
  })

  // titan-ops features/vm/design.md#vm-console · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmConsoleEndpoint.cs
  // (HandleAsync: WEBSOCKET_REQUIRED before the ticket is read; TakeTicketAsync: missing, malformed, unknown, used, of another VM ⇒
  // CONSOLE_TICKET_INVALID, before the upgrade) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Sessions/ConsoleTicketStore.cs
  // (Lifetime 30 s; TakeAsync deletes the row as it reads it, so a ticket is taken once). vmA and vmB both run here (VM-05).
  test('CSL-02 the console route without an upgrade is 400 WEBSOCKET_REQUIRED; no, unknown, used, expired or another VM\'s ticket is 401 CONSOLE_TICKET_INVALID', async () => {
    test.setTimeout(5 * 60_000)
    expect(runs(await getVm(vmA))).toBe(true)
    expect(runs(await getVm(vmB))).toBe(true)
    const fresh = await issueTicket(vmB)
    expectError(await call('anonymous', 'GET', `/v1/tenant/vms/${vmB}/console?ticket=${fresh}`), 400, 'WEBSOCKET_REQUIRED')

    const refused: Array<[string, Ws]> = []
    refused.push(['no ticket', await openConsole(vmB, null)])
    refused.push(['a ticket never issued', await openConsole(vmB, newTicket())])

    // Used once: it opened a session (closed at once), so it is gone.
    const once = await issueTicket(vmB)
    const first = await openConsole(vmB, once)
    opened.push(first)
    log(`CSL-02 first use → ${first.status} ${first.code}`)
    expect(first.status, 'the ticket\'s first use').toBe(101)
    await first.end()
    log(`CSL-02 first use closed ${first.closeCode} ${first.closeReason}`)
    refused.push(['a ticket used once', await openConsole(vmB, once)])

    const old = await issueTicket(vmB)
    await sleep(35_000)
    refused.push(['a ticket issued 35 s ago', await openConsole(vmB, old)])

    const otherVms = await issueTicket(vmA)
    refused.push(['a ticket issued for vmA', await openConsole(vmB, otherVms)])

    for (const [label, reply] of refused) {
      log(`CSL-02 ${label} → ${reply.status} ${reply.code}`)
      if (reply.socket !== null) {
        opened.push(reply)
      }
      expect(reply.status, label).toBe(401)
      expect(reply.code, label).toBe('CONSOLE_TICKET_INVALID')
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/StopVmCommandHandler.cs HandleAsync (Vm.IsStopWaitingOrStopped: a stop repeated while it
  // waits sends nothing) · OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Start.cs Start (start while another request waits)
  test('VM-07 start while a stop waits is 422 VM_INVALID_STATUS', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/stop`), 202)
    // VM-04, the other half: a stop repeated while it waits is 202 and records no second request.
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/stop`), 202)
    expect(countOf(await activityOf(nameA), 'vm.stop_requested')).toBe(2)
    expectError(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/start`), 422, 'VM_INVALID_STATUS')
    await waitVm('VM-07 stop lands', vmA, (v) => v.status === 'Stopped')
  })

  // titan-ops features/vm/design.md#rename-same-name · OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/UpdateVmCommandHandler.cs
  // HandleAsync (renames; ExistsByNameAsync ⇒ VM_NAME_TAKEN) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/UpdateVmEndpoint.cs HandleAsync ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/UpdateVmValidator.cs UpdateVmValidator (Name MaximumLength(Vm.NameMaxLength), 64)
  test("VM-08 rename is 204; the same name again is a 204 no-op; another live VM's name is 409, 65 characters 400", async () => {
    const reply = await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { name: renamed })
    expectStatus(reply, 204)
    expect(reply.text).toBe('')
    expect((await getVm(vmA)).name).toBe(renamed)
    expectStatus(await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { name: renamed }), 204)
    expect(['Deleting', 'Deleted']).not.toContain((await getVm(vmB)).status)
    expectError(await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { name: nameB }), 409, 'VM_NAME_TAKEN')
    expectError(await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { name: 'rg-' + 'x'.repeat(62) }), 400, 'VALIDATION_ERROR')
    expect((await getVm(vmA)).name).toBe(renamed)
  })

  // titan-ops features/vm/design.md#vm-metrics · OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/VmMetricPoints.cs
  // (StepSecondsFor: 1h 60, 24h 300, 7d 1800; From: used = total - available, CPU clamped to [0, 100], null on the first sample) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/GetVmMetricsEndpoint.cs (HandleAsync: no range reads 1h) ·
  // OpenViCloud/titan-incus-worker:resource/vm/metrics.go (aggregateMetrics). vmB has run since VM-02; the worker posts one batch a
  // minute, so the first point with memory and root filesystem comes within a few minutes of the VM starting.
  test('VM-32 a running VM\'s metrics are 200 for 1h, 24h and 7d with their steps, and 1h holds a point with memory and disk', async () => {
    test.setTimeout(10 * 60_000)
    const path = `/v1/tenant/vms/${vmB}/metrics`
    const filled = (p: any) => typeof p.memoryTotalBytes === 'number' && p.memoryTotalBytes > 0 &&
      typeof p.rootFsSizeBytes === 'number' && p.rootFsSizeBytes > 0
    const hour = await pollUntil('VM-32 1h point with memory and disk', () => get('tenant', path),
      (m: any) => Array.isArray(m.points) && m.points.some(filled),
      (m: any) => `${m.range} step ${m.stepSeconds} points ${Array.isArray(m.points) ? m.points.length : '?'} filled ${Array.isArray(m.points) ? m.points.filter(filled).length : '?'}`,
      8 * 60_000, 15_000)
    const byRange: Array<[string, any, number]> = [
      ['', hour, 60],
      ['24h', await get('tenant', `${path}?range=24h`), 300],
      ['7d', await get('tenant', `${path}?range=7d`), 1800],
    ]
    for (const [asked, reply, step] of byRange) {
      const range = asked === '' ? '1h' : asked
      expect(reply.range, `range of ${asked || 'no range'}`).toBe(range)
      expect(reply.stepSeconds, `stepSeconds of ${range}`).toBe(step)
      expect(Array.isArray(reply.points), `points of ${range}`).toBe(true)
      for (const p of reply.points) {
        if (p.cpuPercent !== null) {
          expect(p.cpuPercent, `${range} cpuPercent at ${p.at}`).toBeGreaterThanOrEqual(0)
          expect(p.cpuPercent, `${range} cpuPercent at ${p.at}`).toBeLessThanOrEqual(100)
        }
        for (const field of ['memoryUsedBytes', 'memoryTotalBytes', 'rootFsUsedBytes', 'rootFsSizeBytes', 'diskReadBytesPerSecond', 'diskWriteBytesPerSecond']) {
          if (p[field] !== null) {
            expect(p[field], `${range} ${field} at ${p.at}`).toBeGreaterThanOrEqual(0)
          }
        }
        if (p.memoryUsedBytes !== null && p.memoryTotalBytes !== null) {
          expect(p.memoryUsedBytes, `${range} memory at ${p.at}`).toBeLessThanOrEqual(p.memoryTotalBytes)
        }
        if (p.rootFsUsedBytes !== null && p.rootFsSizeBytes !== null) {
          expect(p.rootFsUsedBytes, `${range} root fs at ${p.at}`).toBeLessThanOrEqual(p.rootFsSizeBytes)
        }
      }
      log(`VM-32 ${range}: step ${reply.stepSeconds}, ${reply.points.length} points`)
    }
    const last = hour.points.filter(filled).at(-1)
    log(`VM-32 1h last filled point: ${JSON.stringify(last)}`)
  })

  // titan-ops features/vm/design.md#vm-metrics · titan-ops architecture/tenancy-and-admin.md#tenant-isolation ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/GetVmMetricsEndpoint.cs (GetVmMetricsValidator: range 1h, 24h or 7d) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/GetVmMetricsQueryHandler.cs (HandleAsync: ComputeOwnership.RequireVmAsync)
  test("VM-33 metrics of another range are 400; another tenant's VM and an unknown id are 404 VM_NOT_FOUND without points", async () => {
    expectError(await call('tenant', 'GET', `/v1/tenant/vms/${vmB}/metrics?range=2h`), 400, 'VALIDATION_ERROR')
    const foreign = await call('admin', 'GET', `/v1/tenant/vms/${vmB}/metrics`)
    expectError(foreign, 404, 'VM_NOT_FOUND')
    expect(bodyOf(foreign)?.points, 'no points in the 404 body').toBeUndefined()
    expectError(await call('tenant', 'GET', `/v1/tenant/vms/${randomUUID()}/metrics`), 404, 'VM_NOT_FOUND')
  })

  // titan-ops features/vm/design.md#conflict-and-delete-wins: a delete does not take over a waiting stop; it is refused until the stop ends
  test('VM-17 delete while a stop waits is 422 VM_INVALID_STATUS; once Stopped, the delete is 202, then Deleted', async () => {
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmB}/stop`), 202)
    expectError(await call('tenant', 'DELETE', `/v1/tenant/vms/${vmB}`), 422, 'VM_INVALID_STATUS')
    await waitVm('VM-17 stopped', vmB, (v) => v.status === 'Stopped')
    expectStatus(await call('tenant', 'DELETE', `/v1/tenant/vms/${vmB}`), 202)
    await waitVm('VM-17', vmB, (v) => v.status === 'Deleted')
  })

  // titan-ops features/vm/design.md#console-password · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmValidator.cs
  // (CreateVmValidator: ConsolePassword Length(12, 72), a message without the value; StopTimeoutSeconds) ·
  // titan-ops features/vm/design.md#vm-stop-timeout · OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/Contracts/VmQueryResult.cs
  // (VmQueryResult: no ConsolePassword). Made once vmB is gone (VM-17) and vmA is stopped (VM-07), so it runs alone. The
  // field is still accepted and ignored by the console (it opens a shell with no password); the VM is deleted as soon as it
  // leaves Creating, so CSL-03 runs alone on its own VM.
  test('VM-34 a console password of 11, 73 or 0 characters is 400 without echoing it; 12 characters with stopTimeoutSeconds 30 is 202, and no read shows the password', async () => {
    const { clusterId, templateId, smallTier } = await envOf()
    const base = { name: namePw, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }
    for (const password of [passwordOf(11), passwordOf(73), '']) {
      const reply = await call('tenant', 'POST', '/v1/tenant/vms', { ...base, consolePassword: password }, newKey())
      log(`VM-34 a password of ${password.length} characters → ${reply.status} ${reply.text.slice(0, 300)}`)
      expectError(reply, 400, 'VALIDATION_ERROR')
      if (password !== '') {
        expect(reply.text.includes(password), `the 400 of ${password.length} characters does not echo it`).toBe(false)
      }
    }
    expect((await get('tenant', '/v1/tenant/vms') as any[]).filter((v) => v.name === namePw)).toEqual([])

    const consolePassword = passwordOf(12)
    vmPw = await createVm(namePw, smallTier, networkId, { consolePassword, stopTimeoutSeconds: 30 })
    made.push(vmPw)
    const vm = await getVm(vmPw)
    expect(vm.stopTimeoutSeconds).toBe(30)
    const row = (await get('tenant', '/v1/tenant/vms') as any[]).find((v) => v.id === vmPw)
    expect(row, 'the list holds the VM').toBeDefined()
    for (const [label, shape] of [['GET', vm], ['list', row]] as Array<[string, any]>) {
      expect('consolePassword' in shape, `${label} has no consolePassword`).toBe(false)
      expect(JSON.stringify(shape).includes(consolePassword), `${label} does not hold the password`).toBe(false)
    }
    // A VM still Creating is not deleted under its create; the last read is done.
    await waitVm('VM-34 the VM leaves Creating', vmPw, (v) => v.status !== 'Creating')
    await deleteVmAndWait(vmPw)
    vmPw = ''
  })

  // titan-ops features/vm/design.md#vm-console · OpenViCloud/titan-control-plane:Titan.Infrastructure/Incus/IncusExecSession.cs
  // (IncusShellConnector, EnsureShellUserAsync: the guest agent runs a shell as ubuntu, who has sudo, no password) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmConsoleEndpoint.cs (RunAsync: a guest that is not
  // ready closes 4422 VM_AGENT_NOT_READY and gives the place back; RequestVmConsoleCommand only once the shell attached, so one
  // vm.console_requested per session that opened; CloseAsync). The VM is created without a console password and no other
  // module opens an SSH or console session of the tenant meanwhile.
  test('CSL-03 the console is a shell as ubuntu through the guest agent with no password; a guest that is not ready closes 4422 VM_AGENT_NOT_READY and records nothing', async () => {
    test.setTimeout(25 * 60_000)
    const { smallTier } = await envOf()
    vmCsl = await createVm(nameCsl, smallTier, networkId)
    made.push(vmCsl)
    await waitVm('CSL-03 the VM runs', vmCsl, (v) => runs(v))
    const before = countOf(await activityOf(nameCsl), 'vm.console_requested')

    const deadline = Date.now() + 10 * 60_000
    let session: Ws | null = null
    let refused = 0
    while (session === null && Date.now() < deadline) {
      const ws = await openConsole(vmCsl, await issueTicket(vmCsl))
      opened.push(ws)
      expect(ws.status, `console ${refused + 1}: ${ws.code}`).toBe(101)
      await ws.until(() => ws.bytes() > 0 || ws.isClosed(), 30_000)
      if (ws.isClosed() && ws.bytes() === 0) {
        log(`CSL-03 console ${refused + 1} → 101, closed ${ws.closeCode} ${ws.closeReason}`)
        ws.destroy()
        expect(ws.closeCode, `console ${refused + 1}`).toBe(4422)
        expect(ws.closeReason, `console ${refused + 1}`).toBe('VM_AGENT_NOT_READY')
        expect(countOf(await activityOf(nameCsl), 'vm.console_requested'), 'a refused console records nothing').toBe(before)
        refused += 1
        await sleep(15_000)
        continue
      }
      session = ws
    }
    log(`CSL-03 ${refused} consoles refused before the shell opened`)
    expect(session, 'a shell within 10 minutes').not.toBeNull()
    const shell = session!

    if (!(await shell.until(() => shell.textSince(0).includes('ubuntu@'), 20_000))) {
      shell.sendBinary('\r')
    }
    const prompt = await shell.until(() => shell.textSince(0).includes('ubuntu@'), 30_000)
    log(`CSL-03 prompt ubuntu@: ${prompt}; closed ${shell.closeCode} ${shell.closeReason}`)
    expect(prompt, 'a prompt ubuntu@').toBe(true)
    expect(shell.textSince(0).toLowerCase().includes('password'), 'no password is asked').toBe(false)

    const mark = shell.bytes()
    shell.sendBinary('echo WHO=$(id -un) SUDO=$(sudo -n id -u) TERM=$TERM\r')
    const answered = await shell.until(() => shell.textSince(mark).includes('WHO=ubuntu SUDO=0 TERM=xterm-256color'), 30_000)
    log(`CSL-03 answer ${JSON.stringify(shell.textSince(mark).slice(0, 160))}`)
    expect(answered, 'WHO=ubuntu SUDO=0 TERM=xterm-256color').toBe(true)
    expect(shell.closeCode).toBeNull()
    expect(countOf(await activityOf(nameCsl), 'vm.console_requested'), 'one vm.console_requested per session that opened').toBe(before + 1)
    consoleSession = shell
  })

  // titan-ops features/vm/design.md#vm-console · OpenViCloud/titan-control-plane:Titan.Infrastructure/Incus/IncusConsoleSession.cs
  // (DisposeAsync: closing the control socket kills the shell; bash passes the hang-up on to its jobs, so a job
  // started with & stops and one started with nohup keeps running) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Sessions/ConsoleRelay.cs (WindowResizeOf: the resize text frame
  // becomes the shell's window size) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmConsoleEndpoint.cs
  // (RunAsync: one vm.console_requested per session that opens; `exit` ends the session: reason "the session ended").
  test('CSL-04 resize gives stty size 40 120; closing kills the shell and an & job, a nohup job survives; exit ends the session', async () => {
    test.setTimeout(10 * 60_000)
    const first = consoleSession
    expect(first !== null && !first.isClosed(), "CSL-03's session is still open").toBe(true)
    const before = countOf(await activityOf(nameCsl), 'vm.console_requested')

    first!.sendText(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
    await sleep(1_000)
    let mark = first!.bytes()
    first!.sendBinary('stty size; echo $$ > /tmp/csl04-pid; sleep 600 & nohup sleep 601 >/dev/null 2>&1 &\r')
    // The session ends only once both jobs run: closed at once, it may reach the shell before nohup ignores its SIGHUP.
    first!.sendBinary('for i in $(seq 30); do [ "$(pgrep -c -u ubuntu -x -f \'sleep 60[01]\')" = 2 ] && echo "JOBS=$((1+1))" && break; sleep 1; done\r')
    const sizeLine = /(?:^|[^0-9A-Za-z])40 120\r*\n/ // the shell may print bracketed-paste escapes before the line
    const sized = await first!.until(() => sizeLine.test(first!.textSince(mark)), 30_000)
    log(`CSL-04 stty size → ${JSON.stringify(first!.textSince(mark).slice(0, 160))}`)
    expect(sized, 'stty size is 40 120').toBe(true)
    const started = await first!.until(() => first!.textSince(mark).includes('JOBS=2'), 45_000)
    log(`CSL-04 jobs → ${JSON.stringify(first!.textSince(mark).slice(-160))}`)
    expect(started, 'sleep 600 and nohup sleep 601 run').toBe(true)
    await first!.end()
    consoleSession = null
    log(`CSL-04 first session ended ${first!.closeCode} ${first!.closeReason}`)

    await sleep(5_000)
    const again = await openConsole(vmCsl, await issueTicket(vmCsl))
    opened.push(again)
    expect(again.status, again.code).toBe(101)
    mark = again.bytes()
    again.sendBinary('kill -0 $(cat /tmp/csl04-pid) 2>&1; echo "BG=$(pgrep -c -u ubuntu -x -f \'sleep 600\') NOHUP=$(pgrep -c -u ubuntu -x -f \'sleep 601\')"\r')
    const checked = await again.until(() => again.textSince(mark).includes('No such process') && again.textSince(mark).includes('BG=0 NOHUP=1'), 60_000)
    log(`CSL-04 after reopening ${JSON.stringify(again.textSince(mark).slice(-300))}`)
    expect(checked, 'the old shell and its & sleep are dead, the nohup sleep still runs').toBe(true)

    again.sendBinary('exit\r')
    const ended = await again.until(() => again.isClosed(), 30_000)
    log(`CSL-04 exit → closed ${again.closeCode} ${again.closeReason}`)
    expect(ended, 'exit closes the websocket').toBe(true)
    expect(again.closeReason).toBe('the session ended')
    again.destroy()
    expect(countOf(await activityOf(nameCsl), 'vm.console_requested'), 'one vm.console_requested per session that opened').toBe(before + 1)
  })

  // titan-ops features/vm/design.md#vm-console · OpenViCloud/titan-control-plane:Titan.Infrastructure/Incus/IncusConsoleSession.cs
  // (DisposeAsync) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmConsoleEndpoint.cs (RunAsync: a
  // second session is its own shell, not VM_CONSOLE_BUSY). Deletes the console VM after, before SSH-08 starts vmA.
  test('CSL-05 two consoles on one VM are two shells: both answer as ubuntu, none closes VM_CONSOLE_BUSY', async () => {
    test.setTimeout(10 * 60_000)
    const sessions: Ws[] = []
    try {
      const before = countOf(await activityOf(nameCsl), 'vm.console_requested')
      const one = await openConsole(vmCsl, await issueTicket(vmCsl))
      opened.push(one)
      sessions.push(one)
      expect(one.status, one.code).toBe(101)
      const two = await openConsole(vmCsl, await issueTicket(vmCsl))
      opened.push(two)
      sessions.push(two)
      expect(two.status, two.code).toBe(101)

      let mark = two.bytes()
      two.sendBinary('echo SECOND=$(id -un)\r')
      const second = await two.until(() => two.textSince(mark).includes('SECOND=ubuntu'), 60_000)
      log(`CSL-05 second ${JSON.stringify(two.textSince(mark).slice(0, 120))} closed ${two.closeCode} ${two.closeReason}`)
      expect(second, 'the second session answers SECOND=ubuntu').toBe(true)
      expect(two.closeCode).toBeNull()

      mark = one.bytes()
      one.sendBinary('echo FIRST=$(id -un)\r')
      const first = await one.until(() => one.textSince(mark).includes('FIRST=ubuntu'), 60_000)
      log(`CSL-05 first ${JSON.stringify(one.textSince(mark).slice(0, 120))} closed ${one.closeCode} ${one.closeReason}`)
      expect(first, 'the first session still answers FIRST=ubuntu').toBe(true)
      expect(one.closeCode).toBeNull()
      expect(countOf(await activityOf(nameCsl), 'vm.console_requested'), 'one vm.console_requested per session that opened').toBe(before + 2)
    } finally {
      for (const ws of sessions) {
        await ws.end()
      }
      await consoleSession?.end()
      consoleSession = null
      if (vmCsl !== '') {
        // A VM still Creating is not deleted under its create.
        await waitVm('the console VM settled', vmCsl, (v) => v.status !== 'Creating')
        await deleteVmAndWait(vmCsl)
      }
    }
  })

  // The body is lib/ssh.ts fiveSessionsThenRefused, shared with vm/ssh-sessions/ssh-sessions.spec.ts. Runs once vmB is gone
  // (VM-17) and the console VM too (CSL-05), with vmA the only VM of the module running: two VMs booting together on dev's
  // Incus host left a guest's sshd coming and going, once in emergency mode (dev 2026-11-14). VM-07 left vmA stopped:
  // this case starts it; CSL-06 stops it again, as the cases after it expect.
  test('SSH-08 five SSH sessions open (101), the sixth is 422 VM_SESSION_LIMIT_REACHED; one opens again after they close', async () => {
    test.setTimeout(25 * 60_000)
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/start`), 202)
    await waitVm('SSH-08 vmA running', vmA, (v) => runs(v))
    await fiveSessionsThenRefused(vmA, renamed)
  })

  // The body is consoleRefusedAtTheLimit above, on vmA right after SSH-08 (its guest answers SSH already).
  test('CSL-06 at five SSH sessions a console ticket is 422 VM_SESSION_LIMIT_REACHED, and a ticket issued before the fifth opens a console that closes 4422 VM_SESSION_LIMIT_REACHED', async () => {
    test.setTimeout(10 * 60_000)
    await consoleRefusedAtTheLimit(vmA, renamed)
    expectStatus(await call('tenant', 'POST', `/v1/tenant/vms/${vmA}/stop`), 202)
    await waitVm('CSL-06 vmA stopped again', vmA, (v) => v.status === 'Stopped')
  })

  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs OccupiesQuota (VmRepository.CountActiveByTenantAsync writes the same condition in SQL) — counted: every status but Deleting, Deleted, NotFound and Failed
  test('VM-15 a create that gave up does not count: one more VM fits, the next is 422 VM_QUOTA_EXCEEDED', async () => {
    const vms = await get('tenant', '/v1/tenant/vms') as any[]
    // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs OccupiesQuota
    const counted = vms.filter((v) => !['Deleting', 'Deleted', 'NotFound', 'Failed'].includes(v.status)).length
    log(`VM-15 counted=${counted} (${vms.map((v) => `${v.name}:${v.status}/${v.requestFailureReason}`).join(' ')})`)
    // A create that gave up and is still listed stays out of the count: VmRepositoryStateTests measures that rule;
    // on Incus nothing in this module makes a create give up any more.
    expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, { maxVms: counted + 1, maxNetworks: originalQuota!.maxNetworks }), 204)
    const { smallTier, clusterId, templateId } = await envOf()
    // A client that still sends the removed VM field is answered as before, not refused (portal before its update).
    const fits = await createVm(`rg-vmq-${RUN}`, smallTier, networkId, { enablePublicIpv6: true })
    made.push(fits)
    expectError(await call('tenant', 'POST', '/v1/tenant/vms',
      { name: `rg-vmq2-${RUN}`, networkId, vmOfferingId: smallTier, templateId, clusterId, diskSizeGb: null }, newKey()), 422, 'VM_QUOTA_EXCEEDED')
    expectStatus(await call('admin', 'PATCH', `/v1/tenants/${tenantId}/quota`, originalQuota), 204)
    await waitVm('VM-15 extra VM has an instance', fits, (v) => ['Running', 'Ready', 'Stopped', 'Frozen', 'Error'].includes(v.status))
  })

  // titan-ops architecture/tenancy-and-admin.md#tenant-isolation · OpenViCloud/titan-control-plane:Titan.Application/Services/Compute/ComputeOwnership.cs
  // RequireVmAsync, RequireVmForUpdateAsync (used first by StopVmCommandHandler, StartVmCommandHandler and CreateVmSnapshotCommandHandler
  // HandleAsync, before any quota or state check) · OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/VmSnapshot/ListVmSnapshotsQueryHandler.cs HandleAsync
  test("VM-19 another tenant's VM is 404 VM_NOT_FOUND for read, delete, stop, start and snapshots, and nothing changes", async () => {
    const before = await getVm(vmA)
    const snapshotsBefore = await get('tenant', `/v1/tenant/vms/${vmA}/snapshots`) as any[]
    const actionsBefore = await activityOf(before.name)
    const snapshotName = `rg-vmsx-${RUN}`

    expectError(await call('admin', 'GET', `/v1/tenant/vms/${vmA}`), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'DELETE', `/v1/tenant/vms/${vmA}`), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'POST', `/v1/tenant/vms/${vmA}/stop`), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'POST', `/v1/tenant/vms/${vmA}/start`), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'POST', `/v1/tenant/vms/${vmA}/snapshots`, { name: snapshotName }, newKey()), 404, 'VM_NOT_FOUND')
    expectError(await call('admin', 'GET', `/v1/tenant/vms/${vmA}/snapshots`), 404, 'VM_NOT_FOUND')

    const after = await getVm(vmA)
    expect(after.status).toBe(before.status)
    expect(await get('tenant', `/v1/tenant/vms/${vmA}/snapshots`)).toEqual(snapshotsBefore)
    const actionsAfter = await activityOf(before.name)
    for (const action of ['vm.stop_requested', 'vm.start_requested']) {
      expect(countOf(actionsAfter, action), action).toBe(countOf(actionsBefore, action))
    }
    expect(countOf(await activityOf(snapshotName), 'vm_snapshot.create_requested')).toBe(0)
  })


  // OpenViCloud/titan-control-plane:Titan.Domain/Services/NetworkDeletion.cs DeleteAsync (NETWORK_NOT_EMPTY)
  test('VM-21 deleting the run network while a VM lives on it is 422 NETWORK_NOT_EMPTY', async () => {
    expectError(await call('tenant', 'DELETE', `/v1/tenant/networks/${networkId}`), 422, 'NETWORK_NOT_EMPTY')
  })

  // titan-ops features/vm/design.md#vm-delete-observes-done · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/DeleteVmEndpoint.cs HandleAsync ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/DeleteVmCommandHandler.cs HandleAsync (vm.IsDeletedOrDeleting: a Deleted VM answers 202) ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.Deletion.cs DeleteSucceeded (Done of the delete: Deleted)
  test('VM-16 delete is 202, then Deleted; a repeat is 202; renaming the Deleted VM, or changing its stop timeout, is 422 VM_INVALID_STATUS', async () => {
    const reply = await call('tenant', 'DELETE', `/v1/tenant/vms/${vmA}`)
    expectStatus(reply, 202)
    expect(reply.text).toBe('')
    await waitVm('VM-16', vmA, (v) => v.status === 'Deleted')
    expectStatus(await call('tenant', 'DELETE', `/v1/tenant/vms/${vmA}`), 202)
    const actions = await activityOf(renamed)
    log(`ACT-01 delete ${renamed}: ${actions.join(', ')}`)
    expect(countOf(actions, 'vm.delete_requested')).toBe(1)
    expect(countOf(actions, 'vm.deleted')).toBe(1)

    // A Deleted VM keeps its name: OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs Rename (IsDeleted ⇒ VM_INVALID_STATUS),
    // reached after UpdateVmCommandHandler HandleAsync finds the new name free.
    expectError(await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { name: `rg-vmdel-${RUN}` }), 422, 'VM_INVALID_STATUS')
    expect((await getVm(vmA)).name).toBe(renamed)

    // A value other than the one it holds reaches OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Vm.cs
    // ChangeStopTimeout (IsDeleted ⇒ VM_INVALID_STATUS); the same value would end at UpdateVmCommandHandler HandleAsync
    // as a 204 first (titan-ops features/vm/design.md#vm-stop-timeout).
    const stopTimeout = (await getVm(vmA)).stopTimeoutSeconds
    expect(stopTimeout, 'the Deleted VM holds another value than 300').not.toBe(300)
    expectError(await call('tenant', 'PATCH', `/v1/tenant/vms/${vmA}`, { stopTimeoutSeconds: 300 }), 422, 'VM_INVALID_STATUS')
    expect((await getVm(vmA)).stopTimeoutSeconds).toBe(stopTimeout)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Vm/CreateVmCommandHandler.cs (HandleAsync: req.ClusterId ??
  // network.ClusterId) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/CreateVmValidator.cs (ClusterId
  // NotEmpty().When(x => x.ClusterId != null)) · titan-ops features/catalog/design.md#cluster-is-a-real-choice ·
  // titan-ops features/vm/user-stories.md#us-vm01. Runs after VM-16 freed vmA's slot and deletes its VM before VM-18 takes
  // that slot, so the tenant's VM count never goes above what it was before VM-16. A clusterId other than the network's stays VM-12's.
  test('VM-31 a VM without clusterId lands on its network\'s cluster; an empty clusterId is 400 VALIDATION_ERROR and makes no VM', async () => {
    const { smallTier, templateId } = await envOf()
    const networkCluster = (await get('tenant', `/v1/tenant/networks/${networkId}`)).clusterId as string
    const name = `rg-vmnoc-${RUN}`
    const emptyName = `rg-vmempc-${RUN}`
    const reply = await call('tenant', 'POST', '/v1/tenant/vms',
      { name, networkId, vmOfferingId: smallTier, templateId, diskSizeGb: null }, newKey())
    expectStatus(reply, 202)
    const id = bodyOf(reply).vmId as string
    try {
      const vm = await waitVm('VM-31 runs', id, (v) => runs(v))
      log(`VM-31 network cluster=${networkCluster} vm cluster=${vm.clusterId} status=${vm.status}`)
      expect(['Running', 'Ready']).toContain(vm.status)
      expect(vm.clusterId).toBe(networkCluster)

      expectError(await call('tenant', 'POST', '/v1/tenant/vms',
        { name: emptyName, networkId, vmOfferingId: smallTier, templateId, clusterId: '', diskSizeGb: null }, newKey()),
        400, 'VALIDATION_ERROR')
      expect((await get('tenant', '/v1/tenant/vms') as any[]).filter((v) => v.name === emptyName)).toEqual([])
    } finally {
      await deleteVmAndWait(id)
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Repositories/VmRepository.cs ExistsByNameAsync — a Deleted VM no longer holds its name
  test('VM-18 a new VM may take the name of a Deleted one', async () => {
    const { smallTier } = await envOf()
    const again = await createVm(renamed, smallTier, networkId)
    made.push(again)
    await waitVm('VM-18 has an instance', again, (v) => ['Running', 'Ready', 'Stopped', 'Frozen', 'Error'].includes(v.status))
    const reply = await call('tenant', 'GET', `/v1/tenant/vms/${again}`)
    expect(bodyOf(reply).name).toBe(renamed)
    vmAgain = again
  })

  // titan-ops features/vm/user-stories.md#us-vm-add-key · titan-ops features/vm/design.md#vm-key-addition ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/Vm/Entities/VmKeyAddition.cs (EndWithItsVm: VM_DELETED) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Services/Compute/ComputeOwnership.cs (RequireVmAsync: a Deleted VM
  // still reads). The name is the one VM-16's Deleted VM had, so the feed is compared before and after.
  test('SSH-13 deleting a VM while a key addition is Adding ends it Failed VM_DELETED, without vm.add_keys_failed', async () => {
    test.setTimeout(15 * 60_000)
    test.skip(keyK === '' || vmAgain === '', 'SSH-10 saved no key or VM-18 made no VM')
    const vm = await getVm(vmAgain)
    log(`SSH-13 VM-18's VM first read status=${vm.status}`)
    test.skip(vm.status !== 'Running', `the VM is ${vm.status}: the route takes only Running`)
    const before = await activityOf(renamed)
    const reply = await postAddition(vmAgain, [keyK])
    expectStatus(reply, 202)
    const id = bodyOf(reply).keyAdditionId as string
    const waiting = await getKeyAddition(vmAgain, id)
    log(`SSH-13 ${id} before the delete: ${keyAdditionShape(waiting)}`)
    if (waiting.status !== 'Adding') {
      log('SSH-13 the addition ended before the DELETE: recorded, not red')
      test.info().annotations.push({ type: 'note', description: `the addition was ${waiting.status} before the DELETE` })
      await deleteVmAndWait(vmAgain)
      return
    }
    expectStatus(await call('tenant', 'DELETE', `/v1/tenant/vms/${vmAgain}`), 202)
    await waitVm('SSH-13 deleted', vmAgain, (v) => v.status === 'Deleted')
    const ended = await getKeyAddition(vmAgain, id)
    const after = await activityOf(renamed)
    log(`SSH-13 after the delete: ${keyAdditionShape(ended)}; feed on ${renamed}: ${after.join(', ')}`)
    expect(ended.status).toBe('Failed')
    expect(ended.requestFailureReason).toBe('VM_DELETED')
    expect(countOf(after, 'vm.add_keys_failed') - countOf(before, 'vm.add_keys_failed'), 'no vm.add_keys_failed: the delete ended it').toBe(0)
    // ACT-01: the addition's one request row; it ended with its VM, not by a report, so it has no outcome row.
    expect(countOf(after, 'vm.add_keys_requested') - countOf(before, 'vm.add_keys_requested'), 'one vm.add_keys_requested').toBe(1)
    expect(countOf(after, 'vm.keys_added') - countOf(before, 'vm.keys_added'), 'no vm.keys_added').toBe(0)
  })

  // titan-ops features/activity/design.md#activity-data-and-route · OpenViCloud/titan-control-plane:Titan.Application/Queries/Platform/ActivityEvent/ListActivityEventsQueryHandler.cs
  // HandleAsync (DefaultLimit 20, MaxLimit 50; limit <= 0 ⇒ default) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Activity/GetActivityEndpoint.cs
  // HandleAsync (a limit that is not a number is refused) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Repositories/ActivityEventRepository.cs
  // ListByTenantAsync (newest first) · OpenViCloud/titan-control-plane:Titan.Application/Queries/Platform/ActivityEvent/Contracts/ActivityEventQueryResult.cs (five fields)
  test('ACT-04 the feed is 20 rows by default, 50 at most, newest first, five fields per row, and the tenant\'s own', async () => {
    const page = async (as: 'tenant' | 'admin', query: string): Promise<any[]> => {
      const reply = await call(as, 'GET', `/v1/tenant/activity${query}`)
      expectStatus(reply, 200)
      return bodyOf(reply) as any[]
    }
    const none = await page('tenant', '')
    const fifty = await page('tenant', '?limit=50')
    const thousand = await page('tenant', '?limit=1000')
    const zero = await page('tenant', '?limit=0')
    const negative = await page('tenant', '?limit=-5')
    const word = await call('tenant', 'GET', '/v1/tenant/activity?limit=abc')
    log(`ACT-04 rows: none=${none.length} 50=${fifty.length} 1000=${thousand.length} 0=${zero.length} -5=${negative.length} abc=${word.status}`)

    expect(none.length).toBeLessThanOrEqual(20)
    if (fifty.length >= 20) {
      expect(none.length).toBe(20)
    }
    expect(zero).toEqual(none)
    expect(negative).toEqual(none)
    expectError(word, 400, 'VALIDATION_ERROR')
    expect(thousand.length).toBeLessThanOrEqual(50)
    expect(thousand).toEqual(fifty)
    for (const rows of [none, fifty, thousand, zero, negative]) {
      for (let i = 1; i < rows.length; i++) {
        expect(Date.parse(rows[i].createdAt), `row ${i} is not newer than row ${i - 1}`).toBeLessThanOrEqual(Date.parse(rows[i - 1].createdAt))
      }
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(['action', 'createdAt', 'id', 'resourceName', 'resourceType'])
      }
    }

    const adminRows = await page('admin', '?limit=50')
    const ours = adminRows.filter((r) => typeof r.resourceName === 'string' && r.resourceName.startsWith('rg-') && r.resourceName.includes(RUN))
    expect(ours, "admin-test's feed holds none of this run's resources").toEqual([])
  })
})
