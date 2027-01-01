import { test } from 'node:test'
import assert from 'node:assert/strict'
import { goMarks, redOutsideCases } from '../lib/go-tests.ts'

const OUTPUT = `=== RUN   TestAccCatalog
--- PASS: TestAccCatalog (3.10s)
=== RUN   TestAccFunction
    acceptance_function_test.go:120: Step 1/5 error: Error running apply: exit status 1
--- FAIL: TestAccFunction (1200.00s)
=== RUN   TestAccHostname
--- SKIP: TestAccHostname (0.00s)
=== RUN   TestAccRules
=== RUN   TestAccRules/icmp
    --- FAIL: TestAccRules/icmp (0.01s)
--- PASS: TestAccRules (0.02s)
FAIL`

test('each top-level Go test has its own mark, a subtest none', () => {
  assert.deepEqual(goMarks(OUTPUT), { TestAccCatalog: 'PASS', TestAccFunction: 'FAIL', TestAccHostname: 'SKIP', TestAccRules: 'PASS' })
})

test('a red test that a case names is that case\'s alone', () => {
  assert.equal(redOutsideCases({ code: 1, marks: goMarks(OUTPUT) }, ['TestAccCatalog', 'TestAccFunction']), '')
})

test('a red test that no case names, or a red exit with no failed test, is the whole run\'s', () => {
  assert.equal(redOutsideCases({ code: 1, marks: goMarks(OUTPUT) }, ['TestAccCatalog']), 'failed tests that no case names: TestAccFunction')
  assert.equal(redOutsideCases({ code: 2, marks: { TestAccCatalog: 'PASS' } }, ['TestAccCatalog']), 'exit 2 with no failed test')
  assert.equal(redOutsideCases({ code: 0, marks: { TestAccCatalog: 'PASS' } }, ['TestAccCatalog']), '')
})

test('a setup that failed is the whole run\'s', () => {
  assert.equal(redOutsideCases({ code: -1, marks: {}, setupError: 'no binary' }, ['TestAccCatalog']), 'the run did not start: no binary')
})
