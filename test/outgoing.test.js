const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { openDb } = require('../src/db');
const { createConnectionsService } = require('../src/connections');
const { createOutgoingService, validateWebhookUrl } = require('../src/outgoing');

function receiver(handler) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      const status = handler ? handler(got.length) : 200;
      res.statusCode = status;
      res.end(status === 200 ? 'ok' : 'nej');
    });
  });
  return new Promise((r) => server.listen(0, () => r({ server, got, url: `http://localhost:${server.address().port}/hook` })));
}

const person = (slug, name = slug) => ({ name, job_title: 'CEO', profile_url: `https://www.linkedin.com/in/${slug}/` });
function fakeLinkup(lists) {
  return {
    async listAccounts() { return { items: Object.keys(lists).map((id) => ({ account_id: id, account_name: `Konto ${id}`, platform: 'linkedin', status: 'connected' })) }; },
    async listConnections(id, { count, offset }) { return { connections: lists[id].slice(offset, offset + count), hasMore: false }; },
  };
}

async function setup(lists) {
  const db = await openDb();
  const outgoing = createOutgoingService({ db, allowHttp: true, log: () => {} });
  const connections = createConnectionsService({ db, linkup: fakeLinkup(lists), onNewContacts: (ids) => outgoing.dispatch(ids), log: () => {} });
  return { db, outgoing, connections };
}

test('URL validation', () => {
  assert.throws(() => validateWebhookUrl('http://example.com/x'), /must start with https:\/\//);
  assert.throws(() => validateWebhookUrl('https://user:pw@example.com/x'), /username or password/);
  assert.equal(validateWebhookUrl(' https://hooks.zapier.com/abc '), 'https://hooks.zapier.com/abc');
  assert.equal(validateWebhookUrl('http://localhost:1/x', { allowHttp: true }), 'http://localhost:1/x');
});

test('new contacts are sent signed to the webhook – not the baseline, no duplicates', async () => {
  const rx = await receiver();
  try {
    const lists = { a1: [person('anna'), person('bo')] };
    const { outgoing, connections } = await setup(lists);
    const hook = await outgoing.create({ name: 'CRM', url: rx.url });
    await connections.syncAll(); // baseline
    assert.equal(rx.got.length, 0);
    lists.a1.unshift(person('cecilia', 'Cecilia Lund'));
    await connections.syncAll();
    assert.equal(rx.got.length, 1);
    const { headers, body } = rx.got[0];
    const payload = JSON.parse(body);
    assert.equal(payload.event, 'new_contact');
    assert.equal(payload.contact.name, 'Cecilia Lund');
    assert.equal(payload.contact.profile_url, 'https://www.linkedin.com/in/cecilia');
    assert.equal(payload.linkedin_account.id, 'a1');
    const expected = crypto.createHmac('sha256', hook.secret).update(`${headers['x-playdesc-timestamp']}.${body}`).digest('hex');
    assert.equal(headers['x-playdesc-signature'], `v1=${expected}`);
    // Webhook (accepted_invitation) for the same person creates no new delivery
    await connections.recordAccepted('a1', 'Konto a1', [person('cecilia')]);
    await connections.syncAll();
    assert.equal(rx.got.length, 1);
    // New via webhook is sent right away
    await connections.recordAccepted('a1', 'Konto a1', [person('david', 'David Ek')]);
    assert.equal(rx.got.length, 2);
    assert.equal(JSON.parse(rx.got[1].body).source, 'accepted_invitation');
  } finally { rx.server.close(); }
});

test('per-account webhook and disabled webhook', async () => {
  const rx1 = await receiver();
  const rx2 = await receiver();
  try {
    const lists = { a1: [], a2: [] };
    const { outgoing, connections } = await setup(lists);
    await outgoing.create({ name: 'Bara a2', url: rx1.url, accountId: 'a2' });
    const off = await outgoing.create({ name: 'Av', url: rx2.url });
    await outgoing.update(off.id, { enabled: false });
    await connections.syncAll();
    lists.a1.unshift(person('x'));
    lists.a2.unshift(person('y'));
    await connections.syncAll();
    assert.equal(rx1.got.length, 1);
    assert.equal(JSON.parse(rx1.got[0].body).linkedin_account.id, 'a2');
    assert.equal(rx2.got.length, 0);
  } finally { rx1.server.close(); rx2.server.close(); }
});

test('a failed delivery is retried and can be resent manually', async () => {
  let fail = true;
  const rx = await receiver(() => (fail ? 500 : 200));
  try {
    const lists = { a1: [] };
    const { db, outgoing, connections } = await setup(lists);
    await outgoing.create({ name: 'CRM', url: rx.url });
    await connections.syncAll();
    lists.a1.unshift(person('eva'));
    await connections.syncAll();
    let d = await db.get('SELECT * FROM webhook_deliveries');
    assert.equal(d.status, 'retrying');
    assert.equal(d.attempts, 1);
    assert.match(d.error, /HTTP 500/);
    // The wait time has not passed: no new attempt
    await outgoing.deliverPending();
    assert.equal(rx.got.length, 1);
    fail = false;
    await db.run('UPDATE webhook_deliveries SET next_attempt_at = now() - interval \'1 minute\'');
    await outgoing.deliverPending();
    d = await db.get('SELECT * FROM webhook_deliveries');
    assert.equal(d.status, 'sent');
    assert.equal(rx.got.length, 2);
    // Manually resend a failed one
    await db.run("UPDATE webhook_deliveries SET status = 'failed'");
    await outgoing.retry(d.id);
    assert.equal(rx.got.length, 3);
    const list = await outgoing.list();
    assert.equal(list.webhooks[0].sent_count, 1);
    assert.equal(list.deliveries[0].contact_name, 'eva');
  } finally { rx.server.close(); }
});

test('webhook errors do not stop fetching contacts', async () => {
  const lists = { a1: [] };
  const { db, outgoing, connections } = await setup(lists);
  await outgoing.create({ name: 'Dead', url: 'http://localhost:1/does-not-exist' });
  await connections.syncAll();
  lists.a1.unshift(person('fia'));
  const r = await connections.syncAll();
  assert.equal(r[0].added, 1);
  assert.equal((await db.get('SELECT status FROM webhook_deliveries')).status, 'retrying');
});
