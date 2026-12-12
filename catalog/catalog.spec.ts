import { test, expect } from '@playwright/test'
import { closeSessions, headersOf, useBrowser } from './auth'
import { bodyOf, call, expectError, expectStatus, get, log, newKey, pollUntil, sleep, startLog } from './api'
import { activityOf, envOf, nameOf, RUN } from './fixtures'
import { cleanUp } from './clean-up'
import { callWithToken, newSecret } from './token'

// Cases CAT-01..08, CAT-10, CAT-12, CAT-13, CAT-15, CAT-17..20 and CAT-23 of plan.md (CAT-09 and CAT-16 read the Incus host: Phase 4
// of release:regression-prd; CAT-11, CAT-14, CAT-21 and CAT-22 are not covered).

// The row of one template in one cluster, from GET /v1/admin/templates.
function clusterRowOf(template: any, clusterId: string): any {
  return template.clusters.find((z: any) => z.clusterId === clusterId)
}

function everyRowAtRest(rows: any[]): boolean {
  return rows.every((r) => r.clusters.every((z: any) => z.status !== 'Syncing'))
}

function restShape(rows: any[]): string {
  return rows.map((r) => r.clusters.map((z: any) => `${r.name}@${z.clusterId}=${z.status}`).join(' ')).join(' ')
}

// Ordinal, like StringComparer.Ordinal: JavaScript compares strings by UTF-16 code unit, as .NET's ordinal does.
function sortedOrdinal(names: string[]): string[] {
  return names.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

// A price as the response text writes it: JSON.parse turns 170.0000000000 into 170, so only the text shows trailing zeros.
// Shortest form = no leading zero before a whole part, and a fraction (if any) that does not end in 0 or in the mark.
const SHORTEST_DECIMAL = /^(0|[1-9]\d*)(\.\d*[1-9])?$/

function expectShortestPrices(id: string, text: string, field: string, count: number): void {
  const written = [...text.matchAll(new RegExp(`"${field}"\\s*:\\s*([^,}\\s]+)`, 'g'))].map((m) => m[1])
  log(`${id} ${field} as written: ${written.join(' ')}`)
  expect(written.length, `one ${field} per offering`).toBe(count)
  for (const price of written) {
    expect(price, `${field} ${price} in its shortest form`).toMatch(SHORTEST_DECIMAL)
  }
}

test.describe.serial('catalog', () => {
  test.describe.configure({ timeout: 10 * 60_000 })

  test.beforeAll(async ({ browser }) => {
    startLog('catalog')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    await closeSessions()
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmOffering/Contracts/VmOfferingQueryResult.cs (VmOfferingQueryResult:
  // no cpu field; From: PriceListNumber.WithoutTrailingZeros) · titan-ops features/catalog/design.md#vm-offering-sizing ·
  // titan-ops features/catalog/design.md#whole-vnd-prices · titan-ops architecture/money-and-wallet.md#price-belongs-to-offering ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/PriceListNumber.cs (WithoutTrailingZeros: the decimal(18,10) column reads
  // 170.0000000000, the list writes 170) · OpenViCloud/titan-control-plane:Titan.Tests/Services/OfferingQueryResultJsonTests.cs
  // (AVmPrice_IsWrittenWithoutTrailingZeros)
  test('CAT-01 vm offerings carry sizing and a price written in its shortest form, and no cpu', async () => {
    const reply = await call('anonymous', 'GET', '/v1/vm-offerings')
    expectStatus(reply, 200)
    const offerings = JSON.parse(reply.text) as any[]
    log(`CAT-01 tiers ${offerings.map((o) => `${o.id}:${o.vcpu}vcpu/${o.memoryMb}MB/${o.pricePerHour}`).join(' ')}`)
    expect(offerings.map((o) => o.id).sort()).toEqual(['l', 'm', 's', 'xl'])
    for (const offering of offerings) {
      expect(offering.vcpu, offering.id).toBeGreaterThan(0)
      expect(offering.memoryMb, offering.id).toBeGreaterThan(0)
      expect(offering.pricePerHour, offering.id).toBeGreaterThan(0)
      expect('cpu' in offering, `${offering.id} carries cpu`).toBe(false)
    }
    expectShortestPrices('CAT-01', reply.text, 'pricePerHour', offerings.length)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VolumeOffering/Contracts/VolumeOfferingQueryResult.cs
  // (VolumeOfferingQueryResult: Id, Name, PricePerGbPerHour; the size is the volume's, sent at create; From: PriceListNumber.WithoutTrailingZeros) ·
  // titan-ops features/catalog/design.md#volume-offering-catalog · titan-ops features/catalog/design.md#whole-vnd-prices ·
  // titan-ops architecture/money-and-wallet.md#price-belongs-to-offering ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/PriceListNumber.cs (WithoutTrailingZeros) ·
  // OpenViCloud/titan-control-plane:Titan.Tests/Services/OfferingQueryResultJsonTests.cs (AVolumePrice_IsWrittenWithoutTrailingZeros)
  test('CAT-17 volume offerings answer without a token: a standard tier, a price per GB-hour in its shortest form, no sizeGb or isCustomized', async () => {
    const reply = await call('anonymous', 'GET', '/v1/volume-offerings')
    expectStatus(reply, 200)
    const offerings = JSON.parse(reply.text) as any[]
    log(`CAT-17 tiers ${offerings.map((o) => `${o.id}:${o.name}:${o.pricePerGbPerHour}`).join(' ')}`)
    expect(offerings.map((o) => o.id)).toContain('standard')
    for (const offering of offerings) {
      expect(typeof offering.id, 'id').toBe('string')
      expect(typeof offering.name, `${offering.id} name`).toBe('string')
      expect(offering.pricePerGbPerHour, offering.id).toBeGreaterThan(0)
      expect('sizeGb' in offering, `${offering.id} carries sizeGb`).toBe(false)
      expect('isCustomized' in offering, `${offering.id} carries isCustomized`).toBe(false)
    }
    expectShortestPrices('CAT-17', reply.text, 'pricePerGbPerHour', offerings.length)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/Contracts/TemplateQueryResult.cs (TemplateQueryResult)
  test('CAT-02 templates of a cluster carry no sizing and no offering', async () => {
    const { clusterId } = await envOf()
    const templates = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as any[]
    log(`CAT-02 ${clusterId}: ${templates.map((t) => t.name).join(', ')}`)
    expect(templates.length).toBeGreaterThan(0)
    for (const template of templates) {
      expect(Object.keys(template).sort()).toEqual(['description', 'diskGb', 'id', 'name', 'os'])
    }
    // Every template the customer sees for the cluster Exists there (titan-ops features/catalog/design.md#template-per-cluster).
    const admin = await get('admin', '/v1/admin/templates') as any[]
    for (const template of templates) {
      const row = admin.find((a) => a.id === template.id)
      const cluster = row.clusters.find((z: any) => z.clusterId === clusterId)
      expect(cluster.status, `${template.name} in ${clusterId}`).toBe('Available')
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/ListTemplatesQueryHandler.cs HandleAsync (customers: IsListed only) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/Contracts/AdminTemplateQueryResult.cs AdminTemplateQueryResult.Listed (admin: every template, flagged)
  test('CAT-10 an unlisted template reaches no customer list; admin sees it flagged', async () => {
    const admin = await get('admin', '/v1/admin/templates') as any[]
    const unlisted = admin.filter((a) => a.listed === false).map((a) => a.id)
    log(`CAT-10 admin: ${admin.map((a) => `${a.name}:${a.listed}`).join(' ')}`)
    expect(admin.every((a) => typeof a.listed === 'boolean'), 'every admin row carries listed').toBe(true)
    test.skip(unlisted.length === 0, 'no unlisted template on this env')
    const { clusterId } = await envOf()
    for (const path of ['/v1/templates', `/v1/templates?clusterId=${clusterId}`]) {
      const customer = await get('tenant', path) as any[]
      log(`CAT-10 ${path}: ${customer.map((t) => t.name).join(', ')}`)
      expect(customer.length, path).toBeGreaterThan(0)
      for (const template of customer) {
        expect(unlisted, `${path} lists ${template.name}`).not.toContain(template.id)
      }
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Options/ClusterOptions.cs ClusterOf (CLUSTER_NOT_FOUND)
  test('CAT-03 an unknown cluster is 404 CLUSTER_NOT_FOUND', async () => {
    expectError(await call('tenant', 'GET', '/v1/templates?clusterId=rg-no-such-cluster'), 404, 'CLUSTER_NOT_FOUND')
  })

  // titan-ops features/catalog/design.md#template-per-cluster · titan-ops features/catalog/design.md#template-customer-read ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/ListTemplatesQueryHandler.cs (HandleAsync: ListSyncedInAnyClusterAsync
  // without a cluster; OrderBy Name with StringComparer.Ordinal for both lists) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListTemplatesEndpoint.cs (Configure: no AllowAnonymous ⇒ 401 without a token)
  test('CAT-04 without a cluster, every template listed Exists in at least one cluster; both lists ordered by name; no token is 401', async () => {
    const { clusterId } = await envOf()
    const templates = await get('tenant', '/v1/templates') as any[]
    const admin = await get('admin', '/v1/admin/templates') as any[]
    for (const template of templates) {
      const row = admin.find((a) => a.id === template.id)
      const somewhere = row.clusters.some((z: any) => z.status === 'Available')
      expect(somewhere, template.name).toBe(true)
    }
    const ofCluster = await get('tenant', `/v1/templates?clusterId=${clusterId}`) as any[]
    for (const [path, list] of [['/v1/templates', templates], [`/v1/templates?clusterId=${clusterId}`, ofCluster]] as Array<[string, any[]]>) {
      const names = list.map((t) => t.name as string)
      log(`CAT-04 ${path}: ${JSON.stringify(names)}`)
      expect(names, `${path} ordered by name, ordinal`).toEqual(sortedOrdinal(names))
    }
    const anonymous = await call('anonymous', 'GET', '/v1/templates')
    log(`CAT-04 no token: ${anonymous.status}`)
    expectStatus(anonymous, 401)
  })

  // titan-ops features/catalog/design.md#cluster-is-a-real-choice ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Networking/Network/CreateNetworkCommandHandler.cs (HandleAsync: ClusterOf before the quota and
  // before activity.Stage) · OpenViCloud/titan-control-plane:Titan.Application/Commands/Compute/Volume/CreateVolumeCommandHandler.cs (HandleAsync: the volume
  // quota first, then ClusterOf, before activity.Stage) · OpenViCloud/titan-control-plane:Titan.Application/Options/ClusterOptions.cs (ClusterOf: CLUSTER_NOT_FOUND)
  test('CAT-15 a network or a volume in an unknown cluster is 404 CLUSTER_NOT_FOUND and leaves nothing', async () => {
    const { volumeOfferingId } = await envOf()
    const networkName = `rg-net-${RUN}-nc`
    const volumeName = `rg-vol-${RUN}-nc`
    try {
      // The volume handler checks the quota before the cluster: with no room the answer is the quota's, not this case.
      const tenant = await get('tenant', '/v1/tenant')
      const volumes = await get('tenant', '/v1/tenant/volumes') as any[]
      log(`CAT-15 volumes=${volumes.length} maxVolumes=${tenant.maxVolumes}`)
      expect(volumes.length, 'room for one volume in maxVolumes (the quota is checked before the cluster)').toBeLessThan(tenant.maxVolumes)

      const network = await call('tenant', 'POST', '/v1/tenant/networks', { name: networkName, clusterId: 'khong-co' }, newKey())
      log(`CAT-15 network: ${network.status} ${network.text.slice(0, 300)}`)
      expectError(network, 404, 'CLUSTER_NOT_FOUND')
      const volume = await call('tenant', 'POST', '/v1/tenant/volumes',
        { name: volumeName, clusterId: 'khong-co', volumeOfferingId, sizeGb: 1 }, newKey())
      log(`CAT-15 volume: ${volume.status} ${volume.text.slice(0, 300)}`)
      expectError(volume, 404, 'CLUSTER_NOT_FOUND')

      const networkNames = (await get('tenant', '/v1/tenant/networks') as any[]).map((n) => n.name)
      const volumeNames = (await get('tenant', '/v1/tenant/volumes') as any[]).map((v) => v.name)
      expect(networkNames).not.toContain(networkName)
      expect(volumeNames).not.toContain(volumeName)
      const networkActions = await activityOf(networkName)
      const volumeActions = await activityOf(volumeName)
      log(`CAT-15 feed network=${JSON.stringify(networkActions)} volume=${JSON.stringify(volumeActions)}`)
      expect(networkActions).not.toContain('network.create_requested')
      expect(volumeActions).not.toContain('volume.create_requested')
    } finally {
      // Only a refusal that did not hold would leave these; the network would also pass for the run's network (rg-net-).
      await cleanUp([
        ['network', async () => {
          for (const n of (await get('tenant', '/v1/tenant/networks') as any[]).filter((x) => x.name === networkName)) {
            await call('tenant', 'DELETE', `/v1/tenant/networks/${n.id}`)
          }
        }],
        ['volume', async () => {
          for (const v of (await get('tenant', '/v1/tenant/volumes') as any[]).filter((x) => x.name === volumeName)) {
            await call('tenant', 'DELETE', `/v1/tenant/volumes/${v.id}`)
          }
        }],
      ])
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListClustersEndpoint.cs (Configure: Get("v1/clusters"), AllowAnonymous),
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListOsImagesEndpoint.cs (Configure: Get("v1/os-images"), AllowAnonymous)
  test('CAT-05 the configured clusters, and OS images read live from Incus', async () => {
    const { clusterId } = await envOf()
    const clusters = await get('anonymous', '/v1/clusters') as Array<{ id: string, name: string }>
    log(`CAT-05 clusters: ${JSON.stringify(clusters).slice(0, 300)}`)
    expect(clusters.map((c) => c.id)).toContain(clusterId)
    for (const cluster of clusters) {
      expect(Object.keys(cluster).sort()).toEqual(['id', 'name'])
    }
    const images = await get('anonymous', '/v1/os-images') as any[]
    log(`CAT-05 os images: ${images.length}`)
    expect(images.length).toBeGreaterThan(0)
  })

  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/SyncTemplatesEndpoint.cs HandleAsync (202);
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Catalog/VmTemplate/SyncTemplatesCommandHandler.cs HandleAsync (VmTemplate.NeedsSyncIn, SyncIn)
  // a template with no image for the cluster architecture gives up (titan-ops features/catalog/design.md#template-architecture)
  test('CAT-06 sync: every template ends Exists or gives up in the cluster, none stays Syncing', async () => {
    const { clusterId } = await envOf()
    const reply = await call('admin', 'POST', '/v1/admin/templates/sync')
    expectStatus(reply, 202)
    expect(reply.text).toBe('')
    const settled = await pollUntil('CAT-06 sync', () => get('admin', '/v1/admin/templates') as Promise<any[]>,
      (rows) => rows.every((r) => r.clusters.find((z: any) => z.clusterId === clusterId).status !== 'Syncing'),
      (rows) => rows.map((r) => {
        const z = r.clusters.find((x: any) => x.clusterId === clusterId)
        return `${r.name}=${z.status}/${z.requestFailureReason}`
      }).join(' '))
    for (const row of settled) {
      const cluster = row.clusters.find((z: any) => z.clusterId === clusterId)
      const done = cluster.status === 'Available' || cluster.requestFailureReason !== null
      expect(done, `${row.name} in ${clusterId}`).toBe(true)
    }
    expect(settled.some((r) => r.clusters.find((z: any) => z.clusterId === clusterId).status === 'Available')).toBe(true)
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Catalog/VmTemplate/SyncTemplatesCommandHandler.cs HandleAsync (VmTemplate.NeedsSyncIn) — a cluster that has the alias asks for nothing
  test('CAT-07 a second sync leaves the templates that Exist as they are', async () => {
    const { clusterId } = await envOf()
    const before = (await get('admin', '/v1/admin/templates') as any[])
      .filter((r) => r.clusters.find((z: any) => z.clusterId === clusterId).status === 'Available').map((r) => r.id)
    expectStatus(await call('admin', 'POST', '/v1/admin/templates/sync'), 202)
    const after = await pollUntil('CAT-07 second sync', () => get('admin', '/v1/admin/templates') as Promise<any[]>,
      (rows) => rows.every((r) => r.clusters.find((z: any) => z.clusterId === clusterId).status !== 'Syncing'),
      (rows) => rows.map((r) => `${r.name}=${r.clusters.find((z: any) => z.clusterId === clusterId).status}`).join(' '))
    for (const id of before) {
      const cluster = after.find((r) => r.id === id).clusters.find((z: any) => z.clusterId === clusterId)
      expect(cluster.status, id).toBe('Available')
    }
  })

  // titan-ops architecture/resource-lifecycle.md#one-key-per-request · titan-ops features/catalog/design.md#template-sync-add-only ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Catalog/VmTemplate/SyncTemplatesCommandHandler.cs (HandleAsync: each template locked in id
  // order and read again under the lock) · OpenViCloud/titan-control-plane:Titan.Tests/Infrastructure/Integration/TemplateRequestsDbTests.cs
  // (TwoSyncAlls_AtOnce_LeaveOneRequest_AndOneCommandRow_PerTemplatePerCluster) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Repositories/PendingRequestReader.cs
  // (ListStuckAsync: resource 'template' for a template's sync)
  test('CAT-12 two syncs sent at once are both 202, every template comes to rest, none stuck', async () => {
    // One sign-in before the two calls, so they do not race to sign in.
    await headersOf('admin')
    const [first, second] = await Promise.all([
      call('admin', 'POST', '/v1/admin/templates/sync'),
      call('admin', 'POST', '/v1/admin/templates/sync'),
    ])
    log(`CAT-12 replies ${first.status} "${first.text.slice(0, 200)}" ${second.status} "${second.text.slice(0, 200)}"`)
    for (const reply of [first, second]) {
      expectStatus(reply, 202)
      expect(reply.text).toBe('')
    }
    await pollUntil('CAT-12 every (template, cluster) at rest', () => get('admin', '/v1/admin/templates') as Promise<any[]>,
      everyRowAtRest, restShape)
    const stuck = await get('admin', '/v1/admin/requests/stuck') as any[]
    log(`CAT-12 stuck: ${JSON.stringify(stuck).slice(0, 500)}`)
    expect(stuck.filter((r) => r.resource === 'template')).toEqual([])
  })

  // titan-ops architecture/resource-lifecycle.md#repeat · titan-ops features/catalog/design.md#template-sync-add-only ·
  // OpenViCloud/titan-control-plane:Titan.Application/Commands/Catalog/VmTemplate/SyncTemplatesCommandHandler.cs (VmTemplate.NeedsSyncIn: a cluster whose sync
  // waits gets nothing) · OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/Contracts/AdminTemplateClusterQueryResult.cs
  // (Transition, RequestFailedAt)
  test('CAT-13 a second sync while a template is still Syncing sends nothing more: it comes to rest once', async () => {
    const { clusterId } = await envOf()
    const before = await get('admin', '/v1/admin/templates') as any[]
    const notThere = before.filter((r) => clusterRowOf(r, clusterId).status !== 'Available').map((r) => r.id as string)
    log(`CAT-13 not Available in ${clusterId}: ${JSON.stringify(before.filter((r) => notThere.includes(r.id)).map((r) => r.name))}`)
    test.skip(notThere.length === 0, `every template Available in ${clusterId}: no sync is left to wait (amd64 syncs all three)`)

    expectStatus(await call('admin', 'POST', '/v1/admin/templates/sync'), 202)
    const afterFirst = await get('admin', '/v1/admin/templates') as any[]
    const syncing = afterFirst.filter((r) => notThere.includes(r.id) && clusterRowOf(r, clusterId).status === 'Syncing')
      .map((r) => r.id as string)
    log(`CAT-13 Syncing after the first POST: ${JSON.stringify(afterFirst.filter((r) => syncing.includes(r.id)).map((r) => r.name))}`)
    test.skip(syncing.length === 0, 'the sync came to rest before the second POST could be sent')

    const second = await call('admin', 'POST', '/v1/admin/templates/sync')
    expectStatus(second, 202)
    expect(second.text).toBe('')

    // Each row's transitions and give-up times, read every 2 s from the second POST until 60 s after the last row rests:
    // one request means Syncing … then at rest, never Syncing again, and at most one new requestFailedAt. A "transition"
    // here is just the cluster's status while it is Syncing, else null (at rest).
    const transitionOf = (row: any): string | null => (row.status === 'Syncing' ? 'Syncing' : null)
    const seen: Record<string, { transitions: Array<string | null>, failedAt: Set<string> }> = {}
    for (const id of syncing) {
      const row = clusterRowOf(before.find((r) => r.id === id), clusterId)
      seen[id] = { transitions: [], failedAt: new Set(row.requestFailedAt === null ? [] : [row.requestFailedAt]) }
    }
    const started = Date.now()
    let restedAt: number | null = null
    while (restedAt === null || Date.now() - restedAt < 60_000) {
      const rows = await get('admin', '/v1/admin/templates') as any[]
      for (const id of syncing) {
        const row = clusterRowOf(rows.find((r) => r.id === id), clusterId)
        const transitions = seen[id].transitions
        const transition = transitionOf(row)
        if (transitions.length === 0 || transitions[transitions.length - 1] !== transition) {
          transitions.push(transition)
          log(`CAT-13 ${rows.find((r) => r.id === id).name}: ${row.status} failedAt=${row.requestFailedAt} reason=${row.requestFailureReason} (+${Math.round((Date.now() - started) / 1000)}s)`)
        }
        if (row.requestFailedAt !== null) {
          seen[id].failedAt.add(row.requestFailedAt)
        }
      }
      const allAtRest = syncing.every((id) => seen[id].transitions[seen[id].transitions.length - 1] === null)
      if (allAtRest && restedAt === null) {
        restedAt = Date.now()
      }
      if (!allAtRest) {
        restedAt = null
      }
      if (Date.now() - started > 6 * 60_000) {
        throw new Error('CAT-13: the Syncing rows did not come to rest within 6 minutes')
      }
      await sleep(2_000)
    }
    for (const id of syncing) {
      const { transitions, failedAt } = seen[id]
      const name = before.find((r) => r.id === id).name
      log(`CAT-13 ${name} transitions=${JSON.stringify(transitions)} failedAt=${JSON.stringify([...failedAt])}`)
      // Still Syncing right after the second POST, or already at rest; never back to Syncing once at rest.
      expect(transitions.filter((t) => t === null).length, `${name} comes to rest once`).toBe(1)
      expect(transitions[transitions.length - 1], name).toBeNull()
      // The give-up time from before the first POST (if any) and at most one new one.
      const beforeRow = clusterRowOf(before.find((r) => r.id === id), clusterId)
      const newGiveUps = [...failedAt].filter((t) => t !== beforeRow.requestFailedAt)
      expect(newGiveUps.length, `${name} gives up at most once`).toBeLessThanOrEqual(1)
    }
  })

  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/VmTemplate/Contracts/AdminTemplateQueryResult.cs (AdminTemplateQueryResult)
  test('CAT-08 the admin template list carries vmOfferingId and existence per cluster', async () => {
    const rows = await get('admin', '/v1/admin/templates') as any[]
    const tiers = (await get('anonymous', '/v1/vm-offerings') as any[]).map((o) => o.id)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(tiers, `${row.name} borrows a real tier`).toContain(row.vmOfferingId)
      expect(row.clusters.length, row.name).toBeGreaterThan(0)
      for (const cluster of row.clusters) {
        expect(['Syncing', 'Available', 'NotFound', 'Failed']).toContain(cluster.status)
      }
    }
    log(`CAT-08 ${rows.map((r) => `${r.name}→${r.vmOfferingId}`).join(' ')}`)
  })

  // titan-ops features/ovc-function/design.md#runtimes · OpenViCloud/titan-control-plane:Titan.Infrastructure/Persistence/FunctionRuntimeConfiguration.cs
  // (SeedRuntimes: three rows, each image pinned by digest, amd64, listed) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/FunctionRuntime/Contracts/AdminFunctionRuntimeQueryResult.cs (AdminFunctionRuntimeQueryResult) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/FunctionRuntime/Contracts/AdminFunctionRuntimeClusterQueryResult.cs (AdminFunctionRuntimeClusterQueryResult)
  test('CAT-18 the admin function runtime list: go, nodejs26 and python3.15, each pinned by digest, amd64, listed, with its end of support', async () => {
    const reply = await call('admin', 'GET', '/v1/admin/function-runtimes')
    expectStatus(reply, 200)
    const runtimes = JSON.parse(reply.text) as any[]
    log(`CAT-18 ${runtimes.map((r) => `${r.name}:${r.architecture}:${r.listed}:${r.supportEndsOn}:${r.image}:${JSON.stringify(r.clusters)}`).join(' ')}`)
    expect(runtimes.map((r) => r.name).sort()).toEqual(['go', 'nodejs26', 'python3.15'])
    const endOfSupport: Record<string, string | null> = { 'python3.15': '2031-10-31', 'nodejs26': '2029-04-30', 'go': null }
    for (const runtime of runtimes) {
      expect(Object.keys(runtime).sort(), runtime.name).toEqual(
        ['architecture', 'clusters', 'id', 'image', 'listed', 'name', 'supportEndsOn'])
      expect(runtime.image, runtime.name).toMatch(
        new RegExp(`^ghcr\\.io/openvicloud/titan-function-runtimes/${runtime.name.replace('.', '\\.')}@sha256:[0-9a-f]{64}$`))
      expect(runtime.architecture, runtime.name).toBe('amd64')
      expect(runtime.listed, runtime.name).toBe(true)
      expect(runtime.supportEndsOn, runtime.name).toBe(endOfSupport[runtime.name])
      for (const cluster of runtime.clusters) {
        expect(Object.keys(cluster).sort(), `${runtime.name}@${cluster.clusterId}`).toEqual(
          ['clusterId', 'requestFailedAt', 'requestFailureDetail', 'requestFailureReason', 'status'])
        expect(['Syncing', 'Available', 'NotFound', 'Failed'], `${runtime.name}@${cluster.clusterId}`).toContain(cluster.status)
      }
    }
  })

  // The dev cluster on macOS (an arm64 node) declares the function cluster local-function but has none: the function cluster of
  // dev lives only on the Ubuntu host (titan-ops features/ovc-function/design.md#function-cluster-dev), so no worker would
  // lease the sync and the rows would stay Syncing. There the spec sends no sync at all, so it leaves no command Pending.
  const noFunctionCluster = process.arch === 'arm64'
  let availableAfterSync = 0

  // titan-ops features/ovc-function/design.md#runtimes · titan-ops features/ovc-function/design.md#function-lifecycle ·
  // titan-ops features/ovc-function/design.md#function-cluster-dev · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/SyncFunctionRuntimesEndpoint.cs
  // (202, the function worker pulls later) · OpenViCloud/titan-local-cluster:gitops/control-plane/kustomization.yaml (FunctionClusters__0__Id)
  test('CAT-19 a function runtime sync is 202 and every runtime comes to rest Available in each function cluster; none configured leaves clusters empty', async () => {
    test.setTimeout(25 * 60_000)
    test.skip(noFunctionCluster, 'arm64 node: the macOS dev cluster has no function cluster (function/ is Ubuntu only), so no sync is sent')
    const reply = await call('admin', 'POST', '/v1/admin/function-runtimes/sync')
    log(`CAT-19 reply ${reply.status} "${reply.text.slice(0, 200)}"`)
    expectStatus(reply, 202)
    expect(reply.text).toBe('')
    const shape = (rows: any[]) => rows.map((r) => `${r.name}=[${r.clusters.map((z: any) => `${z.clusterId}:${z.status}`).join(',')}]`).join(' ')
    const first = await get('admin', '/v1/admin/function-runtimes') as any[]
    log(`CAT-19 right after the sync: ${shape(first)}`)
    if (first.every((r) => r.clusters.length === 0)) {
      // No function cluster in config (prd): the sync asks nowhere, and a read a little later is still empty.
      await sleep(30_000)
      const later = await get('admin', '/v1/admin/function-runtimes') as any[]
      log(`CAT-19 30 s later: ${shape(later)}`)
      for (const runtime of later) {
        expect(runtime.clusters, runtime.name).toEqual([])
      }
      return
    }
    const rested = await pollUntil('CAT-19 no runtime Syncing', () => get('admin', '/v1/admin/function-runtimes') as Promise<any[]>,
      (rows) => rows.every((r) => r.clusters.every((z: any) => z.status !== 'Syncing')), shape, 20 * 60_000, 10_000)
    for (const runtime of rested) {
      expect(runtime.clusters.length, `${runtime.name} has a row in the function cluster`).toBeGreaterThan(0)
      for (const cluster of runtime.clusters) {
        expect(cluster.status, `${runtime.name}@${cluster.clusterId} reason=${cluster.requestFailureReason} detail=${cluster.requestFailureDetail}`)
          .toBe('Available')
        availableAfterSync += 1
      }
    }
  })

  // titan-ops features/ovc-function/design.md#runtimes · OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/FunctionRuntime/FunctionRuntime.cs
  // (NeedsSyncIn: only a cluster with no row, Failed or NotFound is asked again)
  test('CAT-20 a second sync leaves an Available runtime Available: it is not asked again', async () => {
    test.skip(noFunctionCluster, 'arm64 node: the macOS dev cluster has no function cluster (function/ is Ubuntu only), so no sync is sent')
    test.skip(availableAfterSync === 0, 'no runtime came to rest Available at CAT-19')
    const before = await get('admin', '/v1/admin/function-runtimes') as any[]
    const available = before.flatMap((r) => r.clusters.filter((z: any) => z.status === 'Available').map((z: any) => `${r.name}@${z.clusterId}`))
    const reply = await call('admin', 'POST', '/v1/admin/function-runtimes/sync')
    log(`CAT-20 reply ${reply.status} "${reply.text.slice(0, 200)}" Available before: ${available.join(' ')}`)
    expectStatus(reply, 202)
    // Reads for 30 s: a runtime asked again would show Syncing in this window, as at CAT-19.
    const started = Date.now()
    while (Date.now() - started < 30_000) {
      const rows = await get('admin', '/v1/admin/function-runtimes') as any[]
      const syncing = rows.flatMap((r) => r.clusters.filter((z: any) => z.status === 'Syncing' && available.includes(`${r.name}@${z.clusterId}`))
        .map((z: any) => `${r.name}@${z.clusterId}`))
      expect(syncing, 'an Available runtime back to Syncing').toEqual([])
      await sleep(3_000)
    }
  })

  // titan-ops features/ovc-function/design.md#function-surfaces ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/FunctionCluster/ListFunctionClustersQueryHandler.cs (HandleAsync:
  // the configured function clusters as ClusterInfo(Id, Name), apart from the Incus clusters) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Catalog/FunctionRuntime/ListFunctionRuntimesQueryHandler.cs (HandleAsync:
  // the runtimes whose TakesNewVersionsOn holds today, by name, each FunctionRuntimeQueryResult(Name, SupportEndsOn)) ·
  // OpenViCloud/titan-control-plane:Titan.Domain/Aggregates/FunctionRuntime/FunctionRuntime.cs (TakesNewVersionsOn: listed, and
  // SupportEndsOn null or not past) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Catalog/ListFunctionClustersEndpoint.cs
  // (a caller with a token, unlike GET /v1/clusters)
  test('CAT-23 a tenant API token reads the function clusters and the runtimes that take new versions; no token is 401', async () => {
    const secret = newSecret()
    const created = await call('tenant', 'POST', '/v1/tenant/api-tokens', { name: nameOf('tokcat'), token: secret, expiresInDays: 30 }, newKey())
    expectStatus(created, 201)
    const tokenId = bodyOf(created).apiTokenId
    try {
      const clustersReply = await callWithToken(secret, 'GET', '/v1/function-clusters')
      log(`CAT-23 function clusters ${clustersReply.status} ${clustersReply.text.slice(0, 300)}`)
      expectStatus(clustersReply, 200)
      const functionClusters = JSON.parse(clustersReply.text) as any[]
      const incusIds = (await get('anonymous', '/v1/clusters') as any[]).map((c) => c.id)
      for (const cluster of functionClusters) {
        expect(Object.keys(cluster).sort(), JSON.stringify(cluster)).toEqual(['id', 'name'])
        expect(incusIds, `function cluster ${cluster.id} is not an Incus cluster`).not.toContain(cluster.id)
      }
      // Runtime rows per cluster come only from configured function clusters: each of their ids is in the list.
      const adminRuntimes = await get('admin', '/v1/admin/function-runtimes') as any[]
      const runtimeClusterIds = [...new Set(adminRuntimes.flatMap((r) => r.clusters.map((z: any) => z.clusterId)))]
      log(`CAT-23 Incus clusters: ${incusIds.join(' ')}; cluster ids of runtime rows: ${runtimeClusterIds.join(' ')}`)
      for (const id of runtimeClusterIds) {
        expect(functionClusters.map((c) => c.id), `runtime rows name function cluster ${id}`).toContain(id)
      }

      const runtimesReply = await callWithToken(secret, 'GET', '/v1/function-runtimes')
      log(`CAT-23 function runtimes ${runtimesReply.status} ${runtimesReply.text.slice(0, 300)}`)
      expectStatus(runtimesReply, 200)
      const runtimes = JSON.parse(runtimesReply.text) as any[]
      const today = new Date().toISOString().slice(0, 10)
      const expected = adminRuntimes
        .filter((r) => r.listed && (r.supportEndsOn === null || today <= r.supportEndsOn))
        .map((r) => ({ name: r.name, supportEndsOn: r.supportEndsOn }))
      expected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const runtime of runtimes) {
        expect(Object.keys(runtime).sort(), JSON.stringify(runtime)).toEqual(['name', 'supportEndsOn'])
      }
      expect(runtimes).toEqual(expected)

      for (const path of ['/v1/function-clusters', '/v1/function-runtimes']) {
        const anonymous = await call('anonymous', 'GET', path)
        log(`CAT-23 ${path} without a token: ${anonymous.status}`)
        expectStatus(anonymous, 401)
      }
    } finally {
      const deleted = await call('tenant', 'DELETE', `/v1/tenant/api-tokens/${tokenId}`)
      expect([204, 404], `${deleted.url} → ${deleted.text.slice(0, 200)}`).toContain(deleted.status)
    }
  })
})
