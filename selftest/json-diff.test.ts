// Run: node --test 'selftest/*.test.ts' (Node 22.23.3 strips the types itself; nothing to install)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { jsonDifferences } from '../lib/json-diff.ts'

const none = new Set<string>()

test('absent equals null, numbers by value, a time at the same instant whatever its form', () => {
  assert.deepEqual(jsonDifferences({ a: null, n: 1.50, at: '2026-12-25T10:00:00.500Z' },
    { n: 1.5, at: '2026-12-25T10:00:00.5+00:00' }, none), [])
  assert.deepEqual(jsonDifferences({ at: '2026-12-25T10:00:01Z' }, { at: '2026-12-25T10:00:00Z' }, none).length, 1)
})

test('an array in another order is the same array', () => {
  const api = [{ name: 'ubuntu-24.04', arch: 'x86_64' }, { name: 'debian-12', arch: 'x86_64' }]
  assert.deepEqual(jsonDifferences([api[1], api[0]], api, none), [])
})

test('an item missing on one side, or one more, is a difference that names the item', () => {
  const api = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(jsonDifferences([{ id: 'a' }], api, none), ['$[*]: api item not in cli {"id":"b"}'])
  assert.deepEqual(jsonDifferences([{ id: 'a' }, { id: 'b' }, { id: 'c' }], api, none), ['$[*]: cli item not in api {"id":"c"}'])
  assert.deepEqual(jsonDifferences([{ id: 'a' }, { id: 'a' }], [{ id: 'a' }, { id: 'b' }], none),
    ['$[*]: api item not in cli {"id":"b"}', '$[*]: cli item not in api {"id":"a"}'])
})

test('a field skipped in the items of an array leaves the rest of each item compared', () => {
  const skip = new Set(['$.perVm[*].totalCost', '$.totalCost'])
  const api = { totalCost: 10, perVm: [{ vmId: '1', vmName: 'rg-a', totalCost: 5 }] }
  assert.deepEqual(jsonDifferences({ totalCost: 11, perVm: [{ vmId: '1', vmName: 'rg-a', totalCost: 6 }] }, api, skip), [])
  assert.deepEqual(jsonDifferences({ totalCost: 10, perVm: [{ vmId: '1', vmName: 'rg-b', totalCost: 5 }] }, api, skip),
    ['$.perVm[*]: api item not in cli {"vmId":"1","vmName":"rg-a","totalCost":5}',
      '$.perVm[*]: cli item not in api {"vmId":"1","vmName":"rg-b","totalCost":5}'])
  assert.deepEqual(jsonDifferences({ totalCost: 10, perVm: [] }, api, skip).length, 1)
})

test('a whole field skipped is not compared, its neighbours are', () => {
  const skip = new Set(['$.balance'])
  assert.deepEqual(jsonDifferences({ balance: 1, currency: 'VND' }, { balance: 2, currency: 'VND' }, skip), [])
  assert.deepEqual(jsonDifferences({ balance: 1, currency: 'USD' }, { balance: 2, currency: 'VND' }, skip),
    ['$.currency: cli "USD", api "VND"'])
})
