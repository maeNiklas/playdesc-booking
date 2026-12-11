const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');
const { hashPassword } = require('../src/users');
const { accessFor, swedishMidnight } = require('../src/billing');
const { verifyStripeSignature, formEncode } = require('../src/stripe');

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', cronSecret: 'cron', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie, headers, raw } = {}) => {
    const r = await fetch(base + path, { method: method || (body || raw ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: raw || (body ? JSON.stringify(body) : undefined) });
    return { status: r.status, body: await r.json().catch(() => ({})), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const admin = (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
  return { server, call, admin, getCtx };
}
const day = (offsetDays) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(new Date(Date.now() + offsetDays * 86400e3));

test('access: free, free until a date, then card payment required; invoice customers are never locked', () => {
  assert.equal(accessFor({ id: 1 }).locked, false);
  assert.equal(accessFor({ id: 2, plan: 'free' }).state, 'free');
  assert.equal(accessFor({ id: 2, plan: 'free', paid_from: day(10) }).state, 'trial');
  const due = accessFor({ id: 2, plan: 'free', paid_from: day(0) });
  assert.deepEqual([due.state, due.locked], ['payment_required', true]);
  assert.equal(accessFor({ id: 2, plan: 'free', paid_from: day(-3), subscription_status: 'active' }).locked, false);
  assert.equal(accessFor({ id: 2, plan: 'free', paid_from: day(-3), subscription_status: 'past_due' }).locked, false);
  assert.equal(accessFor({ id: 2, plan: 'free', paid_from: day(-3), subscription_status: 'canceled' }).locked, true);
  assert.equal(accessFor({ id: 3, plan: 'paid' }).state, 'invoice');
  assert.equal(accessFor({ id: 3, plan: 'paid', billing_method: 'stripe' }).locked, true);
  // Midnight Swedish time: winter UTC+1, summer UTC+2.
  assert.equal(swedishMidnight('2027-01-15').toISOString(), '2027-01-14T23:00:00.000Z');
  assert.equal(swedishMidnight('2027-07-15').toISOString(), '2027-07-14T22:00:00.000Z');
});

test('Stripe helpers: nested form encoding and webhook signatures', () => {
  assert.equal(decodeURIComponent(formEncode({ line_items: [{ price_data: { unit_amount: 149500 }, quantity: 1 }], expand: ['subscription'] }).join('&')),
    'line_items[0][price_data][unit_amount]=149500&line_items[0][quantity]=1&expand[0]=subscription');
  const body = Buffer.from('{"a":1}');
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
  assert.equal(verifyStripeSignature('whsec_x', `t=${t},v1=${sig}`, body), true);
  assert.equal(verifyStripeSignature('whsec_x', `t=${t},v1=${'0'.repeat(64)}`, body), false);
  assert.equal(verifyStripeSignature('whsec_x', `t=${t - 3600},v1=${sig}`, body), false);
});

test('when the free period ends the customer is locked until an admin pays via Stripe; the webhook keeps access in line', async () => {
  const { server, call, admin, getCtx } = await startServer();
  try {
    const created = (await call('/api/admin/tenants', { cookie: admin, body: { name: 'Trial AB', plan: 'free', sendInvite: false } })).body.tenant;
    assert.equal((await call(`/api/admin/tenants/${created.id}`, { method: 'PUT', cookie: admin, body: { paidFrom: '2027-13-40' } })).status, 400);
    let t = (await call(`/api/admin/tenants/${created.id}`, { method: 'PUT', cookie: admin, body: { paidFrom: day(20) } })).body.tenant;
    assert.equal(t.access.state, 'trial');

    // A customer admin and a normal user.
    const ctx = await getCtx(created.id);
    const { tenants } = await getCtx.root();
    for (const [name, role] of [['Tina Admin', 'admin'], ['Ulf User', 'user']]) {
      const u = await ctx.db.get('INSERT INTO users (name, password_hash, role) VALUES ($1, $2, $3) RETURNING id', [name, hashPassword('password123'), role]);
      await tenants.setLogin(created.id, u.id, name);
    }
    const tina = (await call('/api/login', { body: { name: 'Tina Admin', password: 'password123' } })).cookie;
    const ulf = (await call('/api/login', { body: { name: 'Ulf User', password: 'password123' } })).cookie;
    let me = (await call('/api/me', { cookie: tina })).body;
    assert.equal(me.access.state, 'trial');
    assert.equal(me.access.locked, false);
    assert.equal((await call('/api/v3/cooldown', { cookie: tina })).status, 200);

    // The date passes: locked – only the payment pages answer.
    await call(`/api/admin/tenants/${created.id}`, { method: 'PUT', cookie: admin, body: { paidFrom: day(-1) } });
    tenants.invalidate();
    me = (await call('/api/me', { cookie: tina })).body;
    assert.equal(me.access.locked, true);
    assert.equal(me.billing.monthly, 1495);
    const blocked = await call('/api/v3/cooldown', { cookie: tina });
    assert.equal(blocked.status, 402);
    assert.equal(blocked.body.paymentRequired, true);
    assert.equal((await call('/api/v3/cooldown', { cookie: ulf })).status, 402);
    assert.equal((await call('/api/billing/checkout', { cookie: ulf, body: {} })).status, 403); // only admins pay
    // The cron leaves the locked customer alone.
    const cron = (await call('/api/cron/send', { headers: { authorization: 'Bearer cron' } })).body;
    assert.equal(cron.customers['Trial AB'], undefined);

    // Checkout (fake Stripe in test mode) and back to the app.
    const co = (await call('/api/billing/checkout', { cookie: tina, body: {} })).body;
    const sessionId = new URL(co.url).searchParams.get('session_id');
    assert.ok(sessionId);
    const done = (await call('/api/billing/confirm', { cookie: tina, body: { sessionId } })).body;
    assert.equal(done.access.state, 'subscribed');
    assert.equal((await call('/api/v3/cooldown', { cookie: tina })).status, 200);
    assert.equal((await call('/api/v3/cooldown', { cookie: ulf })).status, 200);
    // Another customer can't claim the payment.
    assert.equal((await call('/api/billing/confirm', { cookie: admin, body: { sessionId } })).status, 403);

    // The subscription is cancelled in Stripe → the webhook locks the account again.
    t = await tenants.get(created.id, { fresh: true });
    const ev = JSON.stringify({ type: 'customer.subscription.deleted', data: { object: { id: t.stripe_subscription_id, object: 'subscription', status: 'canceled', customer: t.stripe_customer_id, metadata: { tenant_id: String(t.id) } } } });
    assert.equal((await call('/api/webhooks/stripe', { raw: ev, headers: { 'stripe-signature': 't=1,v1=00' } })).status, 400); // no webhook secret / bad signature
    const { billing } = await getCtx.root();
    await billing.setupWebhook('https://example.com/api/webhooks/stripe'); // fake Stripe: secret "whsec_mock"
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_mock').update(`${ts}.${ev}`).digest('hex');
    const hook = await call('/api/webhooks/stripe', { raw: ev, headers: { 'stripe-signature': `t=${ts},v1=${sig}` } });
    assert.equal(hook.body.status, 'canceled');
    tenants.invalidate();
    assert.equal((await call('/api/v3/cooldown', { cookie: tina })).status, 402);
    assert.equal((await call('/api/admin/stripe', { cookie: admin })).body.webhook, true);
  } finally {
    server.close();
  }
});

test('the subscription follows the number of LinkedIn accounts (extra accounts beyond the included three)', async () => {
  const { server, getCtx } = await startServer();
  try {
    const { tenants, billing, db } = await getCtx.root();
    const t = await tenants.create({ name: 'Grow AB', by: 'test', plan: 'paid', billingMethod: 'stripe' });
    await db.run(`UPDATE platform.tenants SET account_ids = '["a","b","c","d"]'::jsonb WHERE id = $1`, [t.id]);
    tenants.invalidate();
    const co = await billing.checkout(t.id, { origin: 'http://x' });
    await billing.confirm(t.id, new URL(co.url).searchParams.get('session_id'));
    let row = await tenants.get(t.id, { fresh: true });
    assert.equal(row.subscription_extra_qty, 1);
    await db.run(`UPDATE platform.tenants SET account_ids = '["a","b","c","d","e","f"]'::jsonb WHERE id = $1`, [t.id]);
    tenants.invalidate();
    assert.deepEqual(await billing.syncQuantity(t.id), { updated: 3 });
    assert.deepEqual(await billing.syncQuantity(t.id), { unchanged: 3 });
    await db.run(`UPDATE platform.tenants SET account_ids = '["a","b"]'::jsonb WHERE id = $1`, [t.id]);
    tenants.invalidate();
    assert.deepEqual(await billing.syncQuantity(t.id), { updated: 0 });
    row = await tenants.get(t.id, { fresh: true });
    assert.equal(row.subscription_extra_qty, 0);
  } finally {
    server.close();
  }
});
