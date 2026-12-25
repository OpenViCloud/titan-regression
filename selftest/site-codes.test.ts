// Run: node --test 'selftest/*.test.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  dataCodes, functionCodes, htmlFirstCellCodes, htmlFunctionCodes, htmlSection, htmlTableRows, markdownFunctionCodes,
  markdownSection, setDifference, sidebarEntries,
} from '../site/site-codes.ts'

// Shaped as site/src/content/docs/docs/concepts/error-codes.md of OpenViCloud/titan-landing.
const MARKDOWN = [
  '## Load balancers',
  '',
  '| Code | HTTP | Meaning | What to do |',
  '|---|---|---|---|',
  '| `LOAD_BALANCER_NOT_FOUND` | 404 | No such load balancer. | Reload. |',
  '',
  '## Functions',
  '',
  'Codes of functions. `FUNCTION_IN_PROSE` is not a row.',
  '',
  '| Code | HTTP | Meaning | What to do |',
  '|---|---|---|---|',
  '| `FUNCTION_NOT_FOUND` | 404 | The function does not exist, see `FUNCTION_QUOTA_EXCEEDED`. | Reload. |',
  '| `FUNCTION_QUOTA_EXCEEDED` | 422 | Your account already has 20 functions. | Delete one. |',
  '| `INVALID_FUNCTION_HOSTNAME` | 422 | Not a hostname you can add. | Use your own. |',
  '| `FUNCTION_HOSTNAME_TAKEN` | 409 | Taken. | Use another. |',
  '',
  '## Invoices',
  '',
  '| `INVOICE_NOT_FOUND` | 404 | No such invoice. | Reload. |',
].join('\n')

// Shaped as the served page: Starlight wraps each h2, the chat box adds one more h2 after the content.
const HTML = [
  '<div class="sl-heading-wrapper level-h2"><h2 id="load-balancers">Load balancers</h2><a href="#load-balancers"></a></div>',
  '<table><thead><tr><th>Code</th><th>HTTP</th></tr></thead><tbody>',
  '<tr>\n<td><code>LOAD_BALANCER_NOT_FOUND</code></td>\n<td>404</td>\n</tr>',
  '</tbody></table>',
  '<div class="sl-heading-wrapper level-h2"><h2 id="function">Function</h2><a href="#function"></a></div>',
  '<p>Mã của function. <code>FUNCTION_IN_PROSE</code></p>',
  '<table><thead><tr><th>Mã</th><th>HTTP</th></tr></thead><tbody>',
  '<tr>\n<td><code>FUNCTION_NOT_FOUND</code></td>\n<td>404</td>\n</tr>',
  '<tr>\n<td><code>INVALID_FUNCTION_HOSTNAME</code></td>\n<td>422</td>\n</tr>',
  '<tr>\n<td><code>FUNCTION_QUOTA_EXCEEDED</code></td>\n<td>Xem <code>FUNCTION_NOT_FOUND</code></td>\n</tr>',
  '</tbody></table>',
  '<div class="sl-heading-wrapper level-h2"><h2 id="hoá-đơn">Hoá đơn</h2></div>',
  '<table><tbody><tr><td><code>INVOICE_NOT_FOUND</code></td><td>404</td></tr></tbody></table>',
  '<h2 id="chat-title">Trợ lý OpenViCloud</h2>',
].join('\n')

test('a markdown section runs from its heading to the next ## heading', () => {
  const section = markdownSection(MARKDOWN, 'Functions')
  assert.ok(section !== null)
  assert.match(section, /FUNCTION_HOSTNAME_TAKEN/)
  assert.doesNotMatch(section, /INVOICE_NOT_FOUND|LOAD_BALANCER_NOT_FOUND/)
  assert.equal(markdownSection(MARKDOWN, 'Function'), null)
})

test('the Functions codes of the markdown are the first cells starting with FUNCTION_, never INVALID_FUNCTION_*', () => {
  assert.deepEqual(markdownFunctionCodes(MARKDOWN),
    ['FUNCTION_HOSTNAME_TAKEN', 'FUNCTION_NOT_FOUND', 'FUNCTION_QUOTA_EXCEEDED'])
})

test('a markdown without a Functions section is an error, not an empty set', () => {
  assert.throws(() => markdownFunctionCodes('## Invoices\n\n| `INVOICE_NOT_FOUND` | 404 |'), /no `## Functions` section/)
})

test('the Functions codes of the served page are the first cells of its section only', () => {
  assert.deepEqual(htmlFunctionCodes(HTML, 'function'), ['FUNCTION_NOT_FOUND', 'FUNCTION_QUOTA_EXCEEDED'])
  assert.throws(() => htmlFunctionCodes(HTML, 'functions'), /no <h2 id="functions">/)
})

test('an HTML section ends at the next h2, the chat box heading included', () => {
  const section = htmlSection(HTML, 'hoá-đơn')
  assert.ok(section !== null)
  assert.deepEqual(htmlFirstCellCodes(section), ['INVOICE_NOT_FOUND'])
  assert.doesNotMatch(section, /Trợ lý/)
})

test('table rows come back as cell text, header rows included', () => {
  const section = htmlSection(HTML, 'load-balancers')
  assert.ok(section !== null)
  assert.deepEqual(htmlTableRows(section), [['Code', 'HTTP'], ['LOAD_BALANCER_NOT_FOUND', '404']])
})

test('codes compare as sets: duplicates and order do not matter', () => {
  assert.deepEqual(functionCodes(['FUNCTION_B', 'FUNCTION_A', 'FUNCTION_B', 'VM_NOT_FOUND']), ['FUNCTION_A', 'FUNCTION_B'])
  assert.deepEqual(setDifference(['FUNCTION_A', 'FUNCTION_B'], ['FUNCTION_B', 'FUNCTION_C']),
    { missing: ['FUNCTION_A'], extra: ['FUNCTION_C'] })
  assert.deepEqual(setDifference(['FUNCTION_A'], ['FUNCTION_A']), { missing: [], extra: [] })
})

test('a code block is its copy button data-code, entities decoded and U+007F a new line', () => {
  const html = '<button data-copied="Copied!" data-code="curl -s &quot;$API/v1/clusters&quot;\u007f  -H &#39;x&#39; &amp;&amp; echo &lt;ok&gt;"></button>'
  assert.deepEqual(dataCodes(html), ['curl -s "$API/v1/clusters"\n  -H \'x\' && echo <ok>'])
})

test('sidebar entries come in page order', () => {
  const html = '<li class="a"><a href="/docs/guides/api-tokens/" class="a"><span class="a">API tokens</span></a></li>'
    + '<li class="a"><a href="/docs/guides/api/" aria-current="page" class="a"><span class="a">Use the API</span></a></li>'
  assert.deepEqual(sidebarEntries(html), [
    { href: '/docs/guides/api-tokens/', label: 'API tokens' },
    { href: '/docs/guides/api/', label: 'Use the API' },
  ])
})
