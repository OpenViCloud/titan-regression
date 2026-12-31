import { test, expect } from '@playwright/test'
import { randomBytes, randomUUID } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import * as tls from 'node:tls'
import { ADMIN, PORTAL, closeSessions, headersOf, useBrowser } from './auth'
import { API, bodyOf, call, expectError, expectStatus, get, log, startLog } from './api'
import { startLocalProxyIfNeeded } from './local-proxy'
import { portalConfigOf } from './portal-config'

// Cases CON-03..09, CON-12, CON-14 and CON-16 of plan.md. CON-01 (PUT/PATCH answer 204 with no body) and CON-02 (async POST
// actions answer 202 with no body) are asserted where each route runs: NET-06, VM-08, TEN-02, TEN-04, BIL-08 and
// BIL-04, BIL-07, BIL-10, CAT-06.

// The twenty-one creates that carry IRequiresIdempotencyKey (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/{Vm,Volume,
// Network,VmSnapshots,VolumeSnapshots,TopUp,SshKey,ApiToken,LoadBalancer,VmKeyAdditions,Admin,Function,FunctionSecret}/*), the list of
// OpenViCloud/titan-control-plane@37919c5ce02782d1faf991c86653e519a16eebc4:Titan.Tests/Api/ApiIdempotencyKeyTests.cs (Creates). Route ids
// and names are random: the key check runs before the endpoint, and before any function cluster is read.
// The function version upload takes multipart/form-data only (AllowFileUploads): a JSON body would be 415 before the key check.
function createsNeedingAKey(): Array<{ as: 'tenant' | 'admin', path: string, multipart?: boolean }> {
  const id = randomUUID()
  return [
    { as: 'tenant', path: '/v1/tenant/vms' },
    { as: 'tenant', path: '/v1/tenant/networks' },
    { as: 'tenant', path: `/v1/tenant/networks/${id}/firewall-rules` },
    { as: 'tenant', path: '/v1/tenant/volumes' },
    { as: 'tenant', path: `/v1/tenant/vms/${id}/snapshots` },
    { as: 'tenant', path: `/v1/tenant/volumes/${id}/snapshots` },
    { as: 'tenant', path: `/v1/tenant/volumes/${id}/snapshots/${randomUUID()}/restore` },
    { as: 'tenant', path: '/v1/tenant/topups' },
    { as: 'tenant', path: '/v1/tenant/ssh-keys' },
    { as: 'tenant', path: '/v1/tenant/api-tokens' },
    { as: 'tenant', path: '/v1/tenant/load-balancers' },
    { as: 'tenant', path: `/v1/tenant/vms/${id}/key-additions` },
    { as: 'admin', path: '/v1/admin/topups/grant' },
    { as: 'admin', path: `/v1/admin/backups/vms/${id}/restore` },
    { as: 'admin', path: `/v1/admin/backups/volumes/${id}/restore` },
    { as: 'tenant', path: '/v1/tenant/functions' },
    { as: 'tenant', path: `/v1/tenant/functions/${id}/versions`, multipart: true },
    { as: 'tenant', path: '/v1/tenant/function-secrets' },
    { as: 'tenant', path: `/v1/tenant/function-secrets/rg-con03-${id.slice(0, 8)}/versions` },
    { as: 'tenant', path: `/v1/tenant/functions/${id}/key` },
    { as: 'tenant', path: `/v1/tenant/functions/${id}/hostnames` },
  ]
}

// A multipart POST of the tenant with no Idempotency-Key: one small part named code.
async function multipartWithoutKey(path: string): Promise<{ status: number, text: string, url: string }> {
  await startLocalProxyIfNeeded(API)
  const form = new FormData()
  form.append('code', new Blob([Buffer.from('rg-con03')]), 'rg-con03.zip')
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: await headersOf('tenant'), body: form })
  return { status: res.status, text: await res.text(), url: `POST ${path}` }
}

async function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number, text: string, headers: Headers }> {
  await startLocalProxyIfNeeded(API)
  const res = await fetch(`${API}${path}`, { method, headers, body })
  return { status: res.status, text: await res.text(), headers: res.headers }
}

// A websocket upgrade over HTTP/1.1, as the CLI sends it, so the edge treats it as one (fetch cannot send Upgrade).
function upgrade(path: string, headers: Record<string, string>): Promise<{ status: number, contentType: string, text: string }> {
  const url = new URL(`${API}${path}`)
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const request = client.request(url, {
      method: 'GET',
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    request.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve({ status: res.statusCode ?? 0, contentType: '', text: '' })
    })
    request.on('response', (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''), text }))
    })
    request.on('error', reject)
    request.setTimeout(30_000, () => request.destroy(new Error('upgrade timed out')))
    request.end()
  })
}

test.describe.serial('contract', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(10 * 60_000)
    startLog('contract')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    test.setTimeout(10 * 60_000)
    await closeSessions()
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Auth/IdempotencyMiddleware.cs InvokeAsync (IDEMPOTENCY_KEY_REQUIRED)
  // · titan-ops architecture/http-contract.md#create-returns-id · titan-ops features/public-api/design.md#creates
  // · OpenViCloud/titan-control-plane@aa6036edb07412aaa5e8e45c5bbfcb522f8e0a3a:Titan.Infrastructure/Endpoints/Function/SetFunctionKeyEndpoint.cs
  // (SetFunctionKeyEndpoint: IRequiresIdempotencyKey, route functionId:guid) · OpenViCloud/titan-control-plane@aa6036edb07412aaa5e8e45c5bbfcb522f8e0a3a:Titan.Host/Program.cs
  // (UseMiddleware<IdempotencyMiddleware> before UseFastEndpoints: a missing key is 400 before SetFunctionKeyValidator and before
  // SetFunctionKeyCommandHandler looks the function up, so a random function id answers the same as a real one)
  // · OpenViCloud/titan-control-plane@37919c5ce02782d1faf991c86653e519a16eebc4:Titan.Infrastructure/Endpoints/Function/AddFunctionHostnameEndpoint.cs
  // (AddFunctionHostnameEndpoint: IRequiresIdempotencyKey, route functionId:guid; the same middleware order holds)
  test('CON-03 each of the twenty-one listed creates without Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const creates = createsNeedingAKey()
    expect(creates.length).toBe(21)
    for (const create of creates) {
      const reply = create.multipart === true ? await multipartWithoutKey(create.path) : await call(create.as, 'POST', create.path, {})
      log(`CON-03 ${create.path} → ${reply.status} ${reply.text.slice(0, 120)}`)
      expectError(reply, 400, 'IDEMPOTENCY_KEY_REQUIRED')
    }
  })

  // titan-ops architecture/http-contract.md#error-envelope — { status, title, code }
  test('CON-04 a body that breaks the validator is 400 {status, title, code: VALIDATION_ERROR}', async () => {
    const reply = await call('tenant', 'POST', '/v1/tenant/networks', { name: '', clusterId: '' }, randomUUID())
    expectError(reply, 400, 'VALIDATION_ERROR')
    const body = bodyOf(reply)
    expect(body.status).toBe(400)
    expect(typeof body.title).toBe('string')
  })

  // OpenViCloud/titan-control-plane:Titan.Host/Program.cs (AddJwtBearer) — JWT bearer on every non-anonymous route
  test('CON-05 no token or a broken token is 401', async () => {
    expect((await raw('GET', '/v1/tenant', {})).status).toBe(401)
    expect((await raw('GET', '/v1/tenant', { Authorization: 'Bearer not-a-token' })).status).toBe(401)
  })

  // Roles("platform-admin") on every admin endpoint (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/*,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Tenant/ListTenantsEndpoint.cs) · titan-ops features/admin-portal/design.md#admin-auth-gate
  // · titan-ops features/cluster/design.md#cluster-admin-routes · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListAdminTemplatesEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/SyncTemplatesEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/ListAdminClustersEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/GetProviderClientCertificateEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/TestAdminClusterEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/ListStoredTextFindingsEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Admin/AcceptStoredTextFindingAdminEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListAdminFunctionRuntimesEndpoint.cs,
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/SyncFunctionRuntimesEndpoint.cs (Configure: Roles("platform-admin"))
  // · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/UpdateVmOfferingPriceEndpoint.cs (Configure: Roles("platform-admin");
  // UpdateVmOfferingPriceValidator: pricePerHour > 0, so the body sent here could not change a price even past a broken role gate)
  // · OpenViCloud/titan-control-plane:Titan.Infrastructure/Auth/TenantResolutionMiddleware.cs InvokeAsync (no user ⇒ next: the 401 is the bearer scheme's)
  test('CON-06 beta-user on admin routes is 403, and 401 with no token; the tier prices stay as they were', async () => {
    const offeringsBefore = await get('anonymous', '/v1/vm-offerings')
    const routes: Array<{ method: string, path: string, body?: unknown }> = [
      { method: 'GET', path: '/v1/admin/vms' },
      { method: 'GET', path: '/v1/admin/networks' },
      { method: 'GET', path: '/v1/admin/audit-log' },
      { method: 'GET', path: '/v1/tenants' },
      { method: 'GET', path: '/v1/admin/billing/receivables' },
      { method: 'GET', path: '/v1/admin/templates' },
      { method: 'POST', path: '/v1/admin/templates/sync' },
      { method: 'GET', path: '/v1/admin/function-runtimes' },
      { method: 'POST', path: '/v1/admin/function-runtimes/sync' },
      { method: 'PATCH', path: '/v1/admin/vm-offerings/s/price', body: { pricePerHour: 0 } },
      { method: 'GET', path: '/v1/admin/stored-text-findings' },
      { method: 'POST', path: '/v1/admin/stored-text-findings/00000000-0000-4000-8000-000000000001/accept' },
      { method: 'GET', path: '/v1/admin/clusters' },
      { method: 'GET', path: '/v1/admin/clusters/client-certificate' },
      { method: 'POST', path: '/v1/admin/clusters/test', body: { endpoint: 'https://rg.invalid:8443', serverFingerprint: '0'.repeat(64) } },
    ]
    for (const route of routes) {
      const asTenant = await call('tenant', route.method, route.path, route.body)
      const anonymous = await call('anonymous', route.method, route.path, route.body)
      log(`CON-06 ${route.method} ${route.path} → beta-user ${asTenant.status}, no token ${anonymous.status}`)
      expectStatus(asTenant, 403)
      expectStatus(anonymous, 401)
    }
    expect(await get('anonymous', '/v1/vm-offerings'), 'GET /v1/vm-offerings unchanged').toEqual(offeringsBefore)
  })

  // titan-ops architecture/provider-and-worker.md#provider-command-lease — /internal/* needs X-Internal-Token
  test('CON-07 /internal/* without X-Internal-Token is 401, even with a user token', async () => {
    const user = await headersOf('tenant')
    for (const path of ['/internal/reconcile/vms?clusterId=x', '/internal/reconcile/networks?clusterId=x']) {
      const anonymous = await raw('GET', path, {})
      const withUser = await raw('GET', path, user)
      log(`CON-07 ${path} → ${anonymous.status} / ${withUser.status}`)
      expect(anonymous.status).toBe(401)
      expect(withUser.status).toBe(401)
    }
  })

  // titan-ops architecture/resource-lifecycle.md#rollout · titan-ops architecture/resource-lifecycle.md#callback-routes ·
  // OpenViCloud/titan-control-plane:Titan.Tests/Api/InternalCallbackHostTests.cs (AnOldReportRoute_IsNotFound: no route matches,
  // 404 with an empty body) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Internal/ObserveVmEndpoint.cs
  // (HandleAsync: InternalTokenAuth.Matches ⇒ SendUnauthorizedAsync). The live route answering 401 tells "no route" from
  // "/internal/* not let out": an environment that does not let /internal/* out (CON-07) makes this case N/A.
  test('CON-14 the nine removed report routes are 404 with an empty body; the live observation route is 401', async () => {
    const id = () => randomUUID()
    const probe = await raw('GET', '/internal/reconcile/vms?clusterId=x', {})
    test.skip(probe.status !== 401, `N/A: /internal/* is not let out here (CON-07's probe answered ${probe.status})`)
    const live = await raw('PATCH', `/internal/vms/${id()}/observation`, { 'Content-Type': 'application/json' }, '{}')
    log(`CON-14 live PATCH /internal/vms/<uuid>/observation → ${live.status}`)
    expect(live.status).toBe(401)
    const removed = [
      `/internal/vms/${id()}/status`,
      `/internal/vms/${id()}/intents/${id()}/failed`,
      `/internal/vms/${id()}/snapshots/${id()}/status`,
      `/internal/volumes/${id()}/status`,
      `/internal/volumes/${id()}/snapshots/${id()}/status`,
      `/internal/networks/${id()}/status`,
      `/internal/networks/${id()}/firewall-rules/${id()}`,
      `/internal/load-balancers/${id()}/status`,
      `/internal/templates/${id()}/status`,
    ]
    for (const path of removed) {
      const reply = await raw('PATCH', path, { 'Content-Type': 'application/json' }, '{}')
      log(`CON-14 PATCH ${path.replace(/[0-9a-f-]{36}/g, '<uuid>')} → ${reply.status} body=${JSON.stringify(reply.text.slice(0, 120))}`)
      expect(reply.status, path).toBe(404)
      expect(reply.text, path).toBe('')
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Host/Program.cs (AddCors, policy corsPolicyName) — Cors:AllowedOrigins (portal, admin, site of the env)
  test('CON-08 CORS preflight allows the portal and admin origins and not a stranger', async () => {
    const preflight = (origin: string) => raw('OPTIONS', '/v1/tenant', {
      Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization',
    })
    for (const origin of [new URL(PORTAL).origin, new URL(ADMIN).origin]) {
      const reply = await preflight(origin)
      log(`CON-08 ${origin} → ${reply.status} allow-origin=${reply.headers.get('access-control-allow-origin')}`)
      expect(reply.headers.get('access-control-allow-origin')).toBe(origin)
    }
    const stranger = await preflight('https://rg-stranger.example')
    expect(stranger.headers.get('access-control-allow-origin')).toBeNull()
  })

  // titan-ops architecture/platform-infra.md — the release environment serves api, portal and admin over TLS on its own names
  // titan-ops architecture/http-contract.md#error-envelope — error bodies declare their length; the edge turns a refused
  // upgrade answered chunked into its own 502. OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Vm/OpenVmSshEndpoint.cs
  // HandleAsync (GetVmShellTargetQuery) → OpenViCloud/titan-control-plane:Titan.Application/Services/Compute/ComputeOwnership.cs RequireVmAsync (VM_NOT_FOUND)
  test('CON-12 a refused websocket upgrade reaches the client with its JSON code, not the edge 502', async () => {
    const reply = await upgrade(`/v1/tenant/vms/${randomUUID()}/ssh`, await headersOf('tenant'))
    log(`CON-12 → ${reply.status} ${reply.contentType} ${reply.text.slice(0, 200)}`)
    expect(reply.status).toBe(404)
    expect(reply.contentType).toContain('application/json')
    expect(JSON.parse(reply.text).code).toBe('VM_NOT_FOUND')
  })

  // titan-ops architecture/operator-metrics.md#vmui-access — the metrics host answers nothing of VictoriaMetrics without a
  // Cloudflare Access identity. The host is the admin portal's metricsUrl (ADM-18 reads the same field), redirects are
  // not followed: the first answer is the edge's.
  test('CON-16 the metrics host sends a caller without an Access identity to the Access login or a 403, for the UI and the import route', async () => {
    const metricsUrl = (await portalConfigOf(ADMIN)).metricsUrl
    test.skip(typeof metricsUrl !== 'string' || !metricsUrl.startsWith('https:'), 'N/A: this env has no metrics host behind Access (dev)')
    const origin = new URL(metricsUrl as string).origin
    for (const [method, path] of [['GET', '/vmui/'], ['POST', '/prometheus/api/v1/import']]) {
      const reply = await fetch(origin + path, { method, redirect: 'manual', body: method === 'POST' ? '' : undefined })
      const location = reply.headers.get('location') ?? ''
      log(`CON-16 ${method} ${origin}${path} → ${reply.status} location=${location.split('?')[0]}`)
      expect([200, 204], `${method} ${path} answered by VictoriaMetrics`).not.toContain(reply.status)
      if (reply.status === 403) {
        continue
      }
      expect([301, 302, 303, 307, 308], `${method} ${path} status`).toContain(reply.status)
      expect(new URL(location).hostname, `${method} ${path} redirect host`).toMatch(/\.cloudflareaccess\.com$/)
    }
  })

  test('CON-09 TLS certificates are valid for the api, portal and admin names, with more than 14 days left', async () => {
    const hosts = [API, PORTAL, ADMIN].map((u) => new URL(u))
    test.skip(hosts.some((h) => h.protocol !== 'https:'), 'N/A: this env serves plain HTTP (dev)')
    for (const host of hosts) {
      const certificate = await new Promise<tls.PeerCertificate>((resolve, reject) => {
        const socket = tls.connect({ host: host.hostname, port: 443, servername: host.hostname }, () => {
          resolve(socket.getPeerCertificate())
          socket.end()
        })
        socket.on('error', reject)
      })
      const daysLeft = (new Date(certificate.valid_to).getTime() - Date.now()) / 86_400_000
      log(`CON-09 ${host.hostname} valid_to=${certificate.valid_to} (${Math.floor(daysLeft)} days)`)
      expect(daysLeft).toBeGreaterThan(14)
    }
  })
})
