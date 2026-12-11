const test = require('node:test');
const assert = require('node:assert/strict');
const { monthlyPrice, billingFor } = require('../src/pricing');

test('1 495 kr per month includes 3 LinkedIn accounts; each extra account is 250 kr', () => {
  assert.equal(monthlyPrice(0), 1495);
  assert.equal(monthlyPrice(1), 1495);
  assert.equal(monthlyPrice(3), 1495);
  assert.equal(monthlyPrice(4), 1745);
  assert.equal(monthlyPrice(6), 2245);
});

test('only paying customers have a price – not playdesc itself or free accounts', () => {
  assert.equal(billingFor({ id: 1, plan: 'paid', account_ids: ['a'] }), null);
  assert.equal(billingFor({ id: 2, plan: 'free', account_ids: ['a', 'b', 'c', 'd'] }), null);
  const b = billingFor({ id: 3, plan: 'paid', account_ids: ['a', 'b', 'c', 'd', 'e'] });
  assert.deepEqual({ accounts: b.accounts, extraAccounts: b.extraAccounts, monthly: b.monthly }, { accounts: 5, extraAccounts: 2, monthly: 1995 });
  assert.equal(billingFor({ id: 4, account_ids: null }).monthly, 1495); // plan defaults to paid
});
