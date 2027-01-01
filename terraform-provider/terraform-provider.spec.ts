import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { closeSessions, useBrowser } from './auth'
import { API, RESULTS, bodyOf, call, expectStatus, log, newKey, startLog } from './api'
import { RUN, envOf, listNetworks } from './fixtures'
import { cleanUp } from './clean-up'
import { newSecret } from './token'
import { goMarks, redOutsideCases, type GoRun } from './go-tests'

// Cases TFP-01..03, 05..07, 09, 10, 13 of plan.md, each read from the line of its own Go test: the acceptance tests of
// OpenViCloud/terraform-provider-openvicloud, run inside the cluster so the API token never leaves the pod. The token is
// made here with beta-user's JWT, handed to the tests by environment only, and deleted in afterAll. The binary is
// `go test -c` of the provider commit the release measures, built for the node's architecture; the agent copies it
// through the runner's BINARY_WAIT path (/work/bin/openvicloud, the name run-module.sh writes). terraform-plugin-testing
// finds no terraform in PATH and installs one with hc-install. Runs after cleanup: the tests create networks and
// beta-user's cap may leave no room. Resources a red run leaves are named tfacc-*, and its function secrets TFACC_*: a
// red run is followed at once by one more cleanup job, which sweeps them.
// TFP-04 and TFP-08 are by hand.
const BINARY = '/work/bin/openvicloud'
const WORK = '/work/tfacc'
// Playwright starts a new worker after a red case and runs beforeAll again there: this file says the run is done, and
// carries its outcome to the cases left.
const OUTCOME = `${WORK}/outcome.json`
// Without a version, terraform-plugin-testing asks checkpoint-api.hashicorp.com for the latest one at run time.
const TERRAFORM_VERSION = '1.17.3'
const secret = newSecret()
let tokenId = ''

test.beforeAll(async ({ browser }) => {
  test.setTimeout(70 * 60_000)
  if (fs.existsSync(OUTCOME)) {
    // A log of its own: the first worker's would be overwritten.
    startLog('terraform-provider-after-red')
    return
  }
  startLog('terraform-provider')
  useBrowser(browser)
  fs.mkdirSync(WORK, { recursive: true })
  let outcome: GoRun
  try {
    await prepare()
    outcome = await runAcceptance()
  } catch (error) {
    // Kept for the cases instead of thrown: after a beforeAll that throws, Playwright marks only the first case red and
    // leaves the others "did not run", which reads like N/A.
    // The cause holds the socket's reason of a failed fetch.
    const cause = error instanceof Error && error.cause !== undefined ? ` (${String(error.cause)})` : ''
    const setupError = `${String(error)}${cause}`.split(secret).join('<token>')
    log(`setup failed: ${setupError}`)
    outcome = { code: -1, marks: {}, setupError }
  }
  fs.writeFileSync(OUTCOME, JSON.stringify(outcome))
})

// The token of the run and the binary the agent copies.
async function prepare(): Promise<void> {
  // The tests create networks of their own: an rg-* network (a run network or a module's, which network-lifecycle and
  // cleanup should have removed) or a tfacc-* one (a red run's) can leave no room under beta-user's network cap, and the
  // run then fails as NETWORK_QUOTA_EXCEEDED far from its cause. Stop before the token is made: run cleanup first.
  // Only a network that still counts against the cap stops it (OpenViCloud/titan-control-plane:
  // Titan.Infrastructure/Repositories/NetworkRepository.cs, CountActiveByTenantAsync).
  const freeOfTheCap = ['Deleting', 'Deleted', 'NotFound', 'Failed']
  const left = (await listNetworks()).filter((n) => !freeOfTheCap.includes(n.status))
    .map((n) => `${n.name} ${n.status}`).filter((n) => /^(rg|tfacc)-/.test(n))
  log(`networks left at start [${left.join(',')}]`)
  expect(left, 'no rg-* or tfacc-* network before the acceptance tests: run the cleanup module first').toEqual([])
  const created = await call('tenant', 'POST', '/v1/tenant/api-tokens', { name: `rg-tok-tfp-${RUN}`, token: secret, expiresInDays: 30 }, newKey())
  expectStatus(created, 201)
  tokenId = bodyOf(created).apiTokenId
  log(`token rg-tok-tfp-${RUN} id=${tokenId}`)
  console.log('BINARY_WAIT')
  for (let i = 0; i < 180 && !fs.existsSync(`${BINARY}.ready`); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  expect(fs.existsSync(`${BINARY}.ready`), 'the agent copied the acceptance test binary').toBe(true)
}

test.afterAll(async () => {
  test.setTimeout(5 * 60_000)
  const steps: Array<[string, () => Promise<void>]> = []
  if (tokenId !== '') {
    steps.push([`delete token ${tokenId}`, async () => {
      const deleted = await call('tenant', 'DELETE', `/v1/tenant/api-tokens/${tokenId}`)
      log(`afterAll: delete token → ${deleted.status}`)
      expect([204, 404], `${deleted.url} → ${deleted.text.slice(0, 200)}`).toContain(deleted.status)
    }])
  }
  steps.push(['close sessions', closeSessions])
  await cleanUp(steps)
})

// One run of the binary for every case below, in beforeAll: the tests share the tenant's network cap, so they run one
// after the other in one process.
async function runAcceptance(): Promise<GoRun> {
  // The cluster of the env (envOf: the first one with a listed template), as every other module uses.
  const { clusterId } = await envOf()
  const result = await new Promise<{ code: number, out: string }>((resolve, reject) => {
    const child = spawn(BINARY, ['-test.run', 'TestAcc', '-test.timeout', '45m', '-test.v', '-test.count', '1'], {
      cwd: WORK,
      env: {
        PATH: process.env.PATH, HOME: '/work', TMPDIR: WORK,
        TF_ACC: '1', TF_ACC_TERRAFORM_VERSION: TERRAFORM_VERSION,
        OPENVICLOUD_API_URL: API, OPENVICLOUD_TOKEN: secret, OPENVICLOUD_TEST_CLUSTER: clusterId,
      },
    })
    // Masked once at the end: a secret split across two chunks would pass a per-chunk mask.
    let raw = ''
    const take = (chunk: Buffer) => { raw += chunk.toString() }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code === null ? -1 : code, out: raw.split(secret).join('<token>') }))
  })
  fs.writeFileSync(`${RESULTS}/tfacc.txt`, result.out)
  for (const line of result.out.split('\n')) {
    if (/^(=== RUN|--- (PASS|FAIL|SKIP)|PASS|FAIL|ok|panic)/.test(line.trim())) {
      log(line.trim())
    }
  }
  log(`TFP exit=${result.code}`)
  return { code: result.code, marks: goMarks(result.out) }
}

// The Go test of each case below.
const GO_TESTS = {
  'TFP-01': 'TestAccCatalog_ListsWhatTheApiLists',
  'TFP-02': 'TestAccNetworkAndRules_CreateImportRenameDestroy',
  'TFP-03': 'TestAccFirewallRule_PortsAreCheckedAtPlan',
  'TFP-05': 'TestAccVmWithKeyAndVolume_CreateImportRenameDestroy',
  'TFP-06': 'TestAccImportedVmAndKey_AreUpdatedInPlace_NotReplaced',
  'TFP-07': 'TestAccVmAndKey_BadValuesAreCheckedAtPlan',
  'TFP-09': 'TestAccLoadBalancer_CreateImportUpdateInPlaceDestroy',
  'TFP-10': 'TestAccLoadBalancer_ListenerTwice_IsCheckedAtPlan',
  'TFP-13': 'TestAccFunctionAndSecret_CreateUpdateInPlaceImportDestroy',
}

function expectPassed(id: keyof typeof GO_TESTS): void {
  const run = JSON.parse(fs.readFileSync(OUTCOME, 'utf8')) as GoRun
  const goTest = GO_TESTS[id]
  expect(redOutsideCases(run, Object.values(GO_TESTS)), 'a red run that no case explains turns every case red: read tfacc.txt, or terraform-provider.txt when the run did not start').toBe('')
  test.skip(run.marks[goTest] === 'SKIP', `N/A: ${goTest} skipped itself, its reason is in tfacc.txt`)
  expect(run.marks[goTest], `${goTest} in tfacc.txt (undefined: it has no result line)`).toBe('PASS')
}

test('TFP-01 the catalog data sources list what the API lists', () => { expectPassed('TFP-01') })
test('TFP-02 a network and its rules: create, import, rename, destroy', () => { expectPassed('TFP-02') })
test('TFP-03 the ports of a rule are checked at plan', () => { expectPassed('TFP-03') })
test('TFP-05 a VM with its key and volume: create, import, rename, destroy', () => { expectPassed('TFP-05') })
test('TFP-06 an imported VM and key are updated in place', () => { expectPassed('TFP-06') })
test('TFP-07 bad values of a VM and a key are refused at plan', () => { expectPassed('TFP-07') })
test('TFP-09 a load balancer: create, import, update in place, destroy', () => { expectPassed('TFP-09') })
test('TFP-10 a listener declared twice is refused at plan', () => { expectPassed('TFP-10') })
test('TFP-13 a function and its secret: create, update in place, import, destroy', () => { expectPassed('TFP-13') })
