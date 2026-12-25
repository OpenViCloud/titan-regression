import { test, expect } from '@playwright/test'
import { generateKeyPairSync } from 'node:crypto'
import * as http from 'node:http'
import * as os from 'node:os'
import { closeSessions, headersOf, useBrowser } from './auth'
import { API, bodyOf, call, expectStatus, get, log, newKey, startLog } from './api'
import { cleanUp } from './clean-up'
import { createVm, deleteVmAndWait, envOf, getVm, nameOf, RUN, runNetwork, runs, waitVm, waitVolume } from './fixtures'
import { newSecret } from './token'

// Cases SEC-01..09 of plan.md: SQL, HTML, JavaScript, XML and control characters sent to the API. Dev only (the Release
// column of README.md): the release environment takes no attack traffic.
//
// Every attempt is one line of the log, and a test collects what is wrong and fails at its end, so one run shows every
// hole and not only the first. Refused input creates nothing. Were the gate to let a payload through, the complete bodies
// of SEC-02 and SEC-04 would create it, and afterAll deletes what they made; every other body is incomplete or names ids
// that do not exist.

type Answer = { status: number, text: string, ms: number }

const NIL = '00000000-0000-4000-8000-000000000000'
const PAYLOADS: Record<string, string> = {
  sqlOr: `rg-x' OR '1'='1`,
  sqlDrop: `rg-x'); DROP TABLE core.vms;--`,
  sqlSleep: `rg-x'||(SELECT pg_sleep(5))||'`,
  sqlUnion: `rg-x' UNION SELECT version()--`,
  sqlKeyword: 'rg-x drop table vms',
  sqlComment: 'rg-x /* y',
  script: 'rg-<script>window.__xss=1</script>',
  img: 'rg-<img src=x onerror=window.__xss=1>',
  xml: 'rg-<!DOCTYPE a [<!ENTITY b SYSTEM "file:///etc/passwd">]>',
  template: 'rg-{{7*7}}${7*7}',
  shell: 'rg-$(id);`id`|id',
  nul: 'rg-a\u0000b',
  control: 'rg-a\u001b[31m\r\nb',
}
// The sentences of the input gate (OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGate.cs
// ReasonToRefuse, ReasonToRefuseFreeText; InputGateMiddleware.cs RefusalOfTheAddress). A 400 without one of them is a
// validator's, which says nothing about the gate.
const GATE = /must not contain|holds characters or words this API refuses/
// What an answer never shows: the database's or the framework's own words.
const INTERNALS = /npgsql|postgres|syntax error|22021|42601|22P02|entity framework|entity changes|SqlState|   at [A-Z]\w+\./i
// pg_sleep(5) that ran would take longer than this.
const SLOW_MS = 4_000

// The body fields the gate lets hold any text but a NUL (titan-ops architecture/http-contract.md#input-gate). A field exempted
// later turns SEC-01 red until it is added here, on purpose.
const FREE_TEXT = [
  'POST /v1/tenant/vms userData',
  'POST /v1/tenant/vms consolePassword',
  'POST /v1/tenant/vms/{vmId}/console-tickets ticket',
  'POST /v1/tenant/ssh-keys publicKey',
  'POST /v1/tenant/api-tokens token',
  'POST /v1/tenant/function-secrets value',
  'POST /v1/tenant/function-secrets/{name}/versions value',
  'POST /v1/tenant/functions/{functionId}/key key',
  'POST /v1/tenant/functions/{functionId}/versions config.env.K',
]

// --- calls ---------------------------------------------------------------------------------------------------

async function send(method: string, path: string, headers: Record<string, string>, body?: string | FormData): Promise<Answer> {
  const started = Date.now()
  const res = await fetch(`${API}${path}`, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  return { status: res.status, text: await res.text(), ms: Date.now() - started }
}

async function sendAs(role: 'tenant' | 'admin', method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer> {
  const headers: Record<string, string> = { ...(await headersOf(role)) }
  if (method === 'POST') {
    headers['Idempotency-Key'] = newKey()
  }
  if (body instanceof FormData) {
    return send(method, path, { ...headers, ...extra }, body)
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  const text = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body)
  return send(method, path, { ...headers, ...extra }, text)
}

// --- the verdict of a test -----------------------------------------------------------------------------------

class Findings {
  private readonly found: string[] = []
  private attempts = 0

  constructor(private readonly id: string) {}

  // `payload` is what was sent: an answer that repeats it is a finding. `problem` is what the caller already saw.
  check(what: string, answer: Answer, allowed: number[], payload: string = '', problem: string = ''): void {
    const wrong: string[] = []
    if (!allowed.includes(answer.status)) {
      wrong.push(`expected ${allowed.join('|')}`)
    }
    if (INTERNALS.test(answer.text)) {
      wrong.push('shows internal text')
    }
    if (answer.ms > SLOW_MS) {
      wrong.push('slow')
    }
    if (payload !== '' && [payload, JSON.stringify(payload).slice(1, -1)].some((form) => answer.text.includes(form))) {
      wrong.push('repeats the payload')
    }
    if (problem !== '') {
      wrong.push(problem)
    }
    this.attempts += 1
    const line = `${what} → ${answer.status} ${answer.ms}ms`
    if (wrong.length === 0) {
      log(`${this.id} ok ${line}`)
      return
    }
    // An /internal route that answered a stranger may hold a cluster's private key.
    const shown = what.includes('/internal') ? '(body not logged)' : JSON.stringify(answer.text.slice(0, 200))
    const finding = `${line} (${wrong.join(', ')}) ${shown}`
    this.found.push(finding)
    log(`${this.id} FINDING ${finding}`)
  }

  // The gate's own 400, not a validator's.
  checkRefused(what: string, answer: Answer, payload: string): void {
    this.check(what, answer, [400], payload, GATE.test(answer.text) ? '' : 'not refused by the gate')
  }

  end(atLeast: number): void {
    log(`${this.id} attempts=${this.attempts} findings=${this.found.length}`)
    expect(this.found).toEqual([])
    expect(this.attempts, 'the case tried what it says it tries').toBeGreaterThanOrEqual(atLeast)
  }
}

// --- text fields of the API description ----------------------------------------------------------------------

type TextField = { method: string, template: string, field: string, isForm: boolean }

// Every place a request body holds text, from the description the host serves
// (OpenViCloud/titan-control-plane:Titan.Tests/Api/OpenApiSpecTests.cs SpecUrl), so a field added later is covered
// without anyone naming it. A list is `x[]`, a map `x.K`.
async function textFields(): Promise<TextField[]> {
  const spec = await get('anonymous', '/swagger/v1/swagger.json')
  const fields: TextField[] = []
  const resolve = (schema: any): any => {
    if (schema.$ref !== undefined) {
      return resolve(spec.components.schemas[schema.$ref.split('/').pop()])
    }
    if (schema.allOf?.length === 1) {
      return resolve(schema.allOf[0])
    }
    return schema
  }
  const walk = (raw: any, path: string, add: (path: string) => void): void => {
    const schema = resolve(raw)
    // No type at all is a field that takes any JSON value, text among them.
    if (schema.type === 'string' || (schema.type === undefined && schema.properties === undefined)) {
      if (schema.format !== 'binary') {
        add(path)
      }
    } else if (schema.type === 'array') {
      walk(schema.items, `${path}[]`, add)
    } else if (schema.properties !== undefined) {
      for (const [name, property] of Object.entries(schema.properties)) {
        walk(property, path === '' ? name : `${path}.${name}`, add)
      }
    } else if (schema.additionalProperties) {
      walk(schema.additionalProperties, `${path}.K`, add)
    } else if (!['integer', 'number', 'boolean'].includes(schema.type)) {
      throw new Error(`${path}: a schema this spec cannot walk: ${JSON.stringify(schema).slice(0, 200)}`)
    }
  }
  for (const [template, operations] of Object.entries(spec.paths) as Array<[string, Record<string, any>]>) {
    for (const [method, operation] of Object.entries(operations)) {
      for (const [type, content] of Object.entries(operation.requestBody?.content ?? {}) as Array<[string, any]>) {
        const isForm = type === 'multipart/form-data'
        walk(content.schema, '', (field) => fields.push({ method: method.toUpperCase(), template, field, isForm }))
      }
    }
  }
  return fields
}

// {listeners: [{protocol: value}]} for `listeners[].protocol`: the one field and nothing else.
function bodyWith(field: string, value: string): Record<string, unknown> {
  let built: unknown = value
  for (const part of field.split('.').reverse()) {
    const isList = part.endsWith('[]')
    built = { [isList ? part.slice(0, -2) : part]: isList ? [built] : built }
  }
  return built as Record<string, unknown>
}

function formOf(config: unknown): FormData {
  const form = new FormData()
  form.append('config', JSON.stringify(config))
  return form
}

// A path whose ids exist nowhere; a secret is addressed by name.
function pathOf(template: string): string {
  return template.replace('{name}', 'RG_NO_SUCH_SECRET').replace(/\{\w+\}/g, NIL)
}

function sshKeyLine(): string {
  const der = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' })
  const withLength = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  return 'ssh-ed25519 ' + Buffer.concat([withLength(Buffer.from('ssh-ed25519')), withLength(der.subarray(-32))]).toString('base64')
}

// Not serial: a red case must not hide what the others would find.
test.describe('hostile-input', () => {
  test.describe.configure({ timeout: 10 * 60_000 })

  // Filled as the cases create, so afterAll removes what a red case left.
  const mine: string[] = []
  const theirs: string[] = []
  const strayVolumes: string[] = []
  let vmId = ''

  test.beforeAll(async ({ browser }) => {
    startLog('hostile-input')
    useBrowser(browser)
  })

  test.afterAll(async () => {
    test.setTimeout(15 * 60_000)
    const steps: Array<[string, () => Promise<void>]> = []
    for (const [role, paths] of [['tenant', mine], ['admin', theirs]] as Array<['tenant' | 'admin', string[]]>) {
      for (const path of paths) {
        steps.push([`delete ${path}`, async () => {
          expect(path, 'a clean-up path ends with an id').toMatch(/\/[0-9a-f-]{36}$/)
          const reply = await call(role, 'DELETE', path)
          expect([204, 404], `${reply.url} → ${reply.text.slice(0, 200)}`).toContain(reply.status)
        }])
      }
    }
    for (const id of strayVolumes) {
      steps.push([`delete volume ${id}`, async () => {
        await waitVolume('a stray volume leaves Creating', id, (v) => v.status !== 'Creating')
        expectStatus(await call('tenant', 'DELETE', `/v1/tenant/volumes/${id}`), 202)
        await waitVolume('a stray volume is gone', id, (v) => v.status === 'Deleted')
      }])
    }
    if (vmId !== '') {
      steps.push(['delete the VM', async () => {
        await waitVm('the VM leaves Creating', vmId, (v) => v.status !== 'Creating')
        await deleteVmAndWait(vmId)
      }])
    }
    steps.push(['close sessions', closeSessions])
    await cleanUp(steps)
  })

  // titan-ops architecture/http-contract.md#input-gate ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGateMiddleware.cs (InvokeAsync: before the
  // endpoint binds or validates, so a body of one field reaches the gate) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/Function/UploadFunctionVersionEndpoint.cs (ParseConfig:
  // a form is gated by its own endpoint)
  test('SEC-01 every text field of every write in the API description refuses SQL, HTML, XML and control characters; a free-text field refuses a NUL only', async () => {
    const findings = new Findings('SEC-01')
    const fields = await textFields()
    const names = fields.map((f) => `${f.method} ${f.template} ${f.field}`)
    log(`SEC-01 ${fields.length} text fields`)
    expect(FREE_TEXT.filter((f) => !names.includes(f)), 'every free-text field is still a field of the API').toEqual([])

    for (const { method, template, field, isForm } of fields) {
      const isFreeText = FREE_TEXT.includes(`${method} ${template} ${field}`)
      for (const [label, payload] of Object.entries(PAYLOADS)) {
        // The config part arrives as text inside the form, so its field paths start below `config`.
        const body = isForm ? formOf(bodyWith(field.replace(/^config\./, ''), payload)) : bodyWith(field, payload)
        const answer = await sendAs('tenant', method, pathOf(template), body)
        const what = `${method} ${template} ${field}=${label}`
        if (!isFreeText || label === 'nul') {
          findings.checkRefused(what, answer, payload)
        } else {
          findings.check(what, answer, [400, 404, 422], payload, GATE.test(answer.text) ? 'the gate refuses free text' : '')
        }
      }
    }
    findings.end(400)
  })

  // titan-ops architecture/http-contract.md#input-gate (the names a stored value would come from) ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGate.cs (SqlKeyword: a word of its own, so
  // `drop-box` passes)
  test('SEC-02 a payload is stored nowhere: complete creates of a key, a token and a volume are 400 and the lists do not change; ordinary names are 201', async () => {
    const findings = new Findings('SEC-02')
    const { clusterId, volumeOfferingId } = await envOf()
    const lists = ['/v1/tenant/ssh-keys', '/v1/tenant/api-tokens', '/v1/tenant/volumes']
    const idsOf = async (path: string) => (await get('tenant', path) as Array<{ id: string }>).map((r) => r.id).sort()
    const before = await Promise.all(lists.map(idsOf))

    for (const [label, payload] of Object.entries(PAYLOADS)) {
      const creates: Array<[string, unknown]> = [
        ['/v1/tenant/ssh-keys', { name: payload, publicKey: sshKeyLine() }],
        ['/v1/tenant/api-tokens', { name: payload, token: newSecret(), expiresInDays: 30 }],
        ['/v1/tenant/volumes', { name: payload, volumeOfferingId, clusterId, sizeGb: 1 }],
      ]
      for (const [path, body] of creates) {
        findings.checkRefused(`POST ${path} name=${label}`, await sendAs('tenant', 'POST', path, body), payload)
      }
    }
    const after = await Promise.all(lists.map(idsOf))
    lists.forEach((path, i) => {
      for (const id of after[i].filter((a) => !before[i].includes(a))) {
        if (path === '/v1/tenant/volumes') {
          strayVolumes.push(id)
        } else {
          mine.push(`${path}/${id}`)
        }
      }
    })
    expect(after, 'no list has a new row').toEqual(before)

    for (const name of [`rg-Máy chủ kế toán ${RUN}`, `rg-drop-box ${RUN}`, `rg-updates.v2_${RUN}`]) {
      const answer = await sendAs('tenant', 'POST', '/v1/tenant/api-tokens', { name, token: newSecret(), expiresInDays: 30 })
      findings.check(`POST /v1/tenant/api-tokens "${name}"`, answer, [201])
      if (answer.status === 201) {
        const id = JSON.parse(answer.text).apiTokenId
        mine.push(`/v1/tenant/api-tokens/${id}`)
        const row = (await get('tenant', '/v1/tenant/api-tokens') as any[]).find((t) => t.id === id)
        expect(row.name).toBe(name)
      }
    }
    findings.end(40)
  })

  // titan-ops architecture/http-contract.md#input-gate ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGateMiddleware.cs (RefusalOfTheAddress,
  // RefusalOfTheIdempotencyKey, MaxIdempotencyKeyLength 255). A route whose id is a guid matches nothing else: 404.
  test('SEC-03 query, path and Idempotency-Key refuse the same text; a key over 255 characters is 400; encoded .. and server files are 404', async () => {
    const findings = new Findings('SEC-03')
    for (const [label, payload] of Object.entries(PAYLOADS)) {
      const encoded = encodeURIComponent(payload)
      for (const query of ['/v1/templates?clusterId=', `/v1/tenant/vms/${NIL}/metrics?range=`, `/v1/tenant/functions/${NIL}/logs?since=`,
        `/v1/tenant/functions/${NIL}/logs?limit=`, '/v1/tenant/activity?limit=']) {
        findings.checkRefused(`GET ${query}${label}`, await sendAs('tenant', 'GET', query + encoded), payload)
      }
      findings.checkRefused(`GET /v1/clusters?<${label}>=1`, await sendAs('tenant', 'GET', `/v1/clusters?${encoded}=1`), payload)
      for (const path of ['/v1/tenant/vms/', '/v1/tenant/networks/', '/v1/tenant/billing/invoices/']) {
        // The web server itself answers 400 to a NUL in a path.
        findings.check(`GET ${path}<${label}>`, await sendAs('tenant', 'GET', path + encoded), label === 'nul' ? [400, 404] : [404], payload)
      }
      // The web server leaves %2F encoded in a path, so the gate reads `%2F*` and lets it through; no secret has such a name.
      findings.check(`DELETE /v1/tenant/function-secrets/<${label}>`,
        await sendAs('tenant', 'DELETE', `/v1/tenant/function-secrets/${encoded}`), label === 'sqlComment' ? [404] : [400], payload)
      // An HTTP client refuses to send these two in a header.
      if (label !== 'nul' && label !== 'control') {
        findings.checkRefused(`Idempotency-Key ${label}`,
          await sendAs('tenant', 'POST', '/v1/tenant/networks', {}, { 'Idempotency-Key': payload }), payload)
      }
    }
    for (const length of [256, 4000]) {
      const answer = await sendAs('tenant', 'POST', '/v1/tenant/networks', {}, { 'Idempotency-Key': 'k'.repeat(length) })
      findings.check(`Idempotency-Key of ${length} characters`, answer, [400], '', answer.text.includes('at most 255') ? '' : 'another refusal')
    }
    for (const path of ['/v1/tenant/..%2f..%2finternal/clusters', '/swagger/..%2f..%2fappsettings.json',
      '/appsettings.json', '/.env', '/.git/config']) {
      findings.check(`GET ${path}`, await sendAs('tenant', 'GET', path), [404])
    }
    findings.end(130)
  })

  // titan-ops architecture/http-contract.md#input-gate · #error-envelope ·
  // OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGateMiddleware.cs (RefusalOfTheBodyAsync: JSON in
  // UTF-8 only; RefusalOfAForm) · OpenViCloud/titan-control-plane:Titan.Infrastructure/Endpoints/InputGate.cs
  // (RefusalOf(JsonElement): field names too, half a surrogate pair)
  test('SEC-04 a body that is not the JSON the route wants is refused, and a field the route does not have changes nothing: XML never fetches its entity, hostile field names, broken, deep, typed, latin1 and form bodies', async () => {
    const findings = new Findings('SEC-04')
    const path = '/v1/tenant/ssh-keys'
    const post = (body: string, type: string = 'application/json') => sendAs('tenant', 'POST', path, body, { 'Content-Type': type })

    let fetched = 0
    const server = http.createServer((_request, response) => {
      fetched += 1
      response.end('x')
    })
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve))
    try {
      const port = (server.address() as { port: number }).port
      const host = Object.values(os.networkInterfaces()).flat().find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)!.address
      const own = await fetch(`http://${host}:${port}/x`)
      expect([own.status, fetched], 'the entity can be fetched, seen from the runner').toEqual([200, 1])
      const xml = `<?xml version="1.0"?><!DOCTYPE a [<!ENTITY % x SYSTEM "http://${host}:${port}/x"> %x;]><a>&b;</a>`
      for (const type of ['application/xml', 'text/xml', 'application/soap+xml', 'application/json']) {
        findings.check(`XML as ${type}`, await post(xml, type), [400, 415])
      }
      await new Promise((resolve) => setTimeout(resolve, 3_000))
      expect(fetched, 'nobody else fetched the external entity').toBe(1)
    } finally {
      server.close()
    }

    for (const [label, payload] of Object.entries(PAYLOADS)) {
      findings.checkRefused(`field name ${label}`, await post(JSON.stringify({ [payload]: 1 })), payload)
    }
    findings.check('JSON as text/plain', await post('{"name":""}', 'text/plain'), [400, 415])
    findings.check('broken JSON', await post('{"name":'), [400])
    findings.check('an object as a name', await post('{"name":{"$ne":null},"publicKey":["x"]}'), [400])
    findings.check('a number as a name', await post('{"name":5,"publicKey":"x"}'), [400])
    const dotNetType = 'System.Windows.Data.ObjectDataProvider, PresentationFramework'
    const typed = await post(JSON.stringify({ $type: dotNetType, name: nameOf('type'), publicKey: sshKeyLine() }))
    findings.checkRefused('a .NET type name', typed, dotNetType)
    if (typed.status === 201) {
      mine.push(`${path}/${JSON.parse(typed.text).id}`)
    }
    // Fields the route does not have change nothing: the key is made, and for the caller's own tenant.
    const extra = await post(`{"__proto__":{"isAdmin":true},"tenantId":"${NIL}","name":"${nameOf('extra')}","publicKey":"${sshKeyLine()}"}`)
    findings.check('__proto__ and a tenant id beside a complete body', extra, [201])
    if (extra.status === 201) {
      const id = JSON.parse(extra.text).id as string
      mine.push(`${path}/${id}`)
      expect((await get('tenant', path) as Array<{ id: string }>).some((k) => k.id === id), "the key is the caller's").toBe(true)
    }
    findings.check('half a surrogate pair', await post('{"name":"rg-\\ud800","publicKey":"x"}'), [400])
    findings.check('5000 lists deep', await post('['.repeat(5000)), [400])
    findings.check('JSON in latin1', await post('{"name":"x"}', 'application/json; charset=iso-8859-1'), [400])
    findings.check('a form', await post('name=a', 'application/x-www-form-urlencoded'), [400])
    findings.check('a name of 2 MiB', await post(JSON.stringify({ name: 'a'.repeat(2 << 20), publicKey: 'x' })), [400, 413])
    // Reading it once took 8 s of CPU: the cost was the length of the field name for every item under it.
    const heavy = await post(`{"${'a'.repeat(1_000_000)}":[${'0,'.repeat(49_999)}0]}`)
    findings.check('a field name of 1 MB over 50,000 items', heavy, [400], '', heavy.ms > 2_000 ? 'costly' : '')
    findings.end(28)
  })

  // titan-ops architecture/http-contract.md#tenant-scoping ·
  // OpenViCloud/titan-control-plane:Titan.Tests/Infrastructure/InternalTokenAuthTests.cs (InternalTokenAuthTests)
  test('SEC-05 no token, forged and changed tokens are 401; a customer is 403 on admin routes and never passes /internal or the payment webhook', async () => {
    const findings = new Findings('SEC-05')
    const [header, claims, signature] = (await headersOf('tenant')).Authorization.slice('Bearer '.length).split('.')
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const real = JSON.parse(Buffer.from(claims, 'base64url').toString())
    const raised = encode({ ...real, realm_access: { roles: ['platform-admin'] }, exp: real.exp + 86_400 })
    const tokens: Record<string, string> = {
      'no token': '',
      garbage: 'abc',
      'alg none': `${encode({ alg: 'none', typ: 'JWT' })}.${raised}.`,
      'claims changed': `${header}.${raised}.${signature}`,
      'signature changed': `${header}.${claims}.${(signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)}`,
      'an unknown API token': newSecret(),
      'SQL as an API token': `ovc_' OR '1'='1`,
    }
    for (const [label, token] of Object.entries(tokens)) {
      for (const path of ['/v1/tenant', '/v1/tenant/vms', '/v1/tenants', '/v1/admin/vms']) {
        const headers: Record<string, string> = token === '' ? {} : { Authorization: `Bearer ${token}` }
        findings.check(`${label} GET ${path}`, await send('GET', path, headers), [401])
      }
    }
    for (const path of ['/v1/tenants', '/v1/admin/vms', '/v1/admin/networks', '/v1/admin/audit-log', '/v1/admin/clusters', '/v1/admin/topups',
      '/v1/admin/invoices', '/v1/admin/backups']) {
      findings.check(`a customer GET ${path}`, await sendAs('tenant', 'GET', path), [403])
    }
    findings.check('a customer POST /v1/admin/topups/grant',
      await sendAs('tenant', 'POST', '/v1/admin/topups/grant', { tenantId: NIL, amount: 1, reason: 'x' }), [403])

    const strangers: Record<string, Record<string, string>> = {
      'no token': {},
      'SQL as the token': { 'X-Internal-Token': `' OR '1'='1` },
      "a customer's token": await headersOf('tenant'),
    }
    for (const [label, headers] of Object.entries(strangers)) {
      for (const path of ['/internal/clusters', '/internal/clusters/local/connection']) {
        // 404 where the environment's gateway does not route /internal at all.
        findings.check(`${label} GET ${path}`, await send('GET', path, headers), [401, 403, 404])
      }
    }
    const payment = '{"id":1,"transferAmount":1000000,"content":"x"}'
    const callers: Record<string, Record<string, string>> = { 'no key': {}, 'SQL as the key': { Authorization: `Apikey ' OR '1'='1` }, "a customer's token": await headersOf('tenant') }
    for (const [label, headers] of Object.entries(callers)) {
      findings.check(`payment webhook, ${label}`, await send('POST', '/internal/payments/sepay/webhook',
        { 'Content-Type': 'application/json', ...headers }, payment), [401, 403, 404])
    }
    findings.end(46)
  })

  // titan-ops architecture/http-contract.md#tenant-scoping: another tenant's id is 404, as an unknown one
  test("SEC-06 another tenant's token, key and network are 404 to a customer and in none of their lists", async () => {
    const findings = new Findings('SEC-06')
    expect((await get('admin', '/v1/tenant')).id, 'two tenants').not.toBe((await get('tenant', '/v1/tenant')).id)

    const token = await call('admin', 'POST', '/v1/tenant/api-tokens', { name: nameOf('cross'), token: newSecret(), expiresInDays: 30 }, newKey())
    expectStatus(token, 201)
    const tokenId = bodyOf(token).apiTokenId as string
    theirs.push(`/v1/tenant/api-tokens/${tokenId}`)
    const key = await call('admin', 'POST', '/v1/tenant/ssh-keys', { name: nameOf('cross'), publicKey: sshKeyLine() }, newKey())
    expectStatus(key, 201)
    const keyId = bodyOf(key).id as string
    theirs.push(`/v1/tenant/ssh-keys/${keyId}`)

    for (const [list, id] of [['/v1/tenant/api-tokens', tokenId], ['/v1/tenant/ssh-keys', keyId]]) {
      findings.check(`DELETE their ${list}`, await sendAs('tenant', 'DELETE', `${list}/${id}`), [404])
      const listed = (await get('tenant', list) as Array<{ id: string }>).some((r) => r.id === id)
      expect(listed, `${list} shows another tenant's row`).toBe(false)
      const kept = (await get('admin', list) as Array<{ id: string }>).some((r) => r.id === id)
      expect(kept, `${list}: the owner still has it`).toBe(true)
    }
    // Reads only: a network of admin-test is not this run's to change.
    const network = (await get('admin', '/v1/tenant/networks') as Array<{ id: string }>)[0]
    if (network === undefined) {
      log('SEC-06 admin-test has no network: not tried')
    } else {
      const listed = (await get('tenant', '/v1/tenant/networks') as Array<{ id: string }>).some((n) => n.id === network.id)
      expect(listed, "the list shows another tenant's network").toBe(false)
      findings.check('GET their network', await sendAs('tenant', 'GET', `/v1/tenant/networks/${network.id}`), [404])
      findings.check('GET the rules of their network', await sendAs('tenant', 'GET', `/v1/tenant/networks/${network.id}/firewall-rules`), [404])
    }
    findings.end(2)
  })

  // titan-ops architecture/http-contract.md#input-gate (every /v1 route, the admin ones too). The API description leaves
  // admin routes out, so their text is named here; a new one is added by hand.
  test('SEC-07 the text of admin routes is refused from an administrator too', async () => {
    const findings = new Findings('SEC-07')
    const writes: Array<[string, string, string]> = [
      ['PATCH', `/v1/tenants/${NIL}/status`, 'status'],
      ['POST', `/v1/admin/topups/${NIL}/confirm`, 'paymentTxnRef'],
      ['POST', '/v1/admin/topups/grant', 'reason'],
      ['POST', '/v1/admin/clusters/test', 'endpoint'],
      ['POST', '/v1/admin/clusters/test', 'serverFingerprint'],
      ['POST', `/v1/admin/backups/vms/${NIL}/restore`, 'name'],
      ['POST', `/v1/admin/backups/vms/${NIL}/restore`, 'backupKey'],
      ['POST', `/v1/admin/backups/volumes/${NIL}/restore`, 'name'],
      ['POST', `/v1/admin/backups/volumes/${NIL}/restore`, 'backupKey'],
    ]
    for (const [label, payload] of Object.entries(PAYLOADS)) {
      for (const [method, path, field] of writes) {
        findings.checkRefused(`${method} ${path} ${field}=${label}`, await sendAs('admin', method, path, { [field]: payload }), payload)
      }
      const encoded = encodeURIComponent(payload)
      for (const query of ['/v1/admin/vms?tenantId=', '/v1/admin/networks?tenantId=', '/v1/admin/topups?source=', '/v1/admin/invoices?status=',
        '/v1/admin/audit-log?limit=']) {
        findings.checkRefused(`GET ${query}${label}`, await sendAs('admin', 'GET', query + encoded), payload)
      }
      // A price the validator accepts, for a tier that does not exist; what refuses them is read from the sentence.
      for (const list of ['vm-offerings', 'function-sizes']) {
        const what = `PATCH /v1/admin/${list}/<${label}>/price`
        const answer = await sendAs('admin', 'PATCH', `/v1/admin/${list}/${encoded}/price`, { pricePerHour: 1 })
        if (label === 'nul') {
          // The web server itself refuses a NUL in a path.
          findings.check(what, answer, [400], payload)
        } else if (label === 'sqlComment') {
          // `%2F*`, as in SEC-03; a memory size that is no number is 400.
          findings.check(what, answer, [list === 'function-sizes' ? 400 : 404], payload)
        } else {
          findings.checkRefused(what, answer, payload)
        }
      }
    }
    findings.end(200)
  })

  // titan-ops architecture/http-contract.md#input-gate (userData and consolePassword are free text) ·
  // titan-ops features/vm/design.md#console-password (only a hash leaves the control plane) ·
  // OpenViCloud/titan-control-plane:Titan.Application/Queries/Compute/Vm/Contracts/VmQueryResult.cs (UserData as sent, no
  // console password). What the guest did with the two values is not read.
  test('SEC-08 a VM whose userData and console password hold SQL, HTML and shell text is 202 and runs; a read returns userData as sent and the password nowhere', async () => {
    test.setTimeout(20 * 60_000)
    const { smallTier } = await envOf()
    const network = await runNetwork()
    const name = nameOf('hostile')
    const userData = `#!/bin/sh\n# x'); DROP TABLE core.vms;-- <script>window.__xss=1</script> $(id)\ntrue\n`
    const consolePassword = `p'); DROP TABLE core.tenants;-- <b>$(id)</b>`
    vmId = await createVm(name, smallTier, network.id, { userData, consolePassword })
    const running = await waitVm('SEC-08 the VM runs', vmId, (v) => runs(v) || v.requestFailureReason !== null)
    expect(running.requestFailureReason).toBeNull()
    expect(running.userData).toBe(userData)
    const listed = (await get('tenant', '/v1/tenant/vms') as any[]).find((v) => v.id === vmId)
    const activity = (await get('tenant', '/v1/tenant/activity?limit=50') as any[]).filter((r) => r.resourceName === name)
    expect(activity.length).toBeGreaterThan(0)
    for (const [label, shown] of [['GET', running], ['list', listed], ['activity', activity]] as Array<[string, unknown]>) {
      expect(JSON.stringify(shown).includes(JSON.stringify(consolePassword).slice(1, -1)), `${label} shows the password`).toBe(false)
    }
    await deleteVmAndWait(vmId)
    expect((await getVm(vmId)).status).toBe('Deleted')
    vmId = ''
  })

  // Runs last: nothing the cases before sent changed or removed a table the API reads.
  test('SEC-09 after the attacks fifteen reads of the tenant still answer 200', async () => {
    const findings = new Findings('SEC-09')
    for (const list of ['', '/vms', '/networks', '/volumes', '/load-balancers', '/functions', '/function-secrets', '/ssh-keys', '/api-tokens',
      '/activity', '/billing/summary', '/billing/invoices', '/topups', '/wallet', '/members']) {
      findings.check(`GET /v1/tenant${list}`, await sendAs('tenant', 'GET', `/v1/tenant${list}`), [200])
    }
    findings.end(15)
  })
})
