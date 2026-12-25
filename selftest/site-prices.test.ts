// Run: node --test 'selftest/*.test.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decimalText, monthlyAmount, wholeText } from '../site/site-prices.ts'

test('a price keeps every decimal the API sent, grouped by the language', () => {
  assert.equal(decimalText(170, 'en'), '170')
  assert.equal(decimalText(1280, 'en'), '1,280')
  assert.equal(decimalText(1280, 'vi'), '1.280')
  assert.equal(decimalText(634.05, 'en'), '634.05')
  assert.equal(decimalText(634.05, 'vi'), '634,05')
  assert.equal(decimalText(1.369863, 'vi'), '1,369863')
  assert.equal(decimalText(1.5, 'vi'), '1,5')
})

test('a number JSON would write with an exponent is refused', () => {
  assert.throws(() => decimalText(1e-7, 'en'), /not a plain positive decimal/)
})

test('the month is 730 hours, the float error dropped before rounding', () => {
  // 634.05 * 730 is 462856.49999999994 in binary, 462856.5 in decimal: half-up gives 462857.
  assert.equal(monthlyAmount(634.05), 462857)
  assert.equal(monthlyAmount(170), 124100)
  assert.equal(monthlyAmount(0.0001), 0)
  assert.equal(wholeText(124100, 'en'), '124,100')
  assert.equal(wholeText(124100, 'vi'), '124.100')
})
