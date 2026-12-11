const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');
const { startOfDay } = require('../src/limits');

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', cronSecret: 'cron', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie, headers } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json(), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
  };
  const cookie = (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
  return { server, call, cookie, getCtx };
}

test('"today" starts at midnight in the chosen time zone', () => {
  assert.equal(startOfDay(new Date('2026-12-11T21:30:00Z'), 'Europe/Stockholm').toISOString(), '2026-12-10T23:00:00.000Z');
  assert.equal(startOfDay(new Date('2026-12-11T03:30:00Z'), 'America/New_York').toISOString(), '2026-12-10T05:00:00.000Z');
});

test('the home page shows what each account has sent against LinkedIn\'s limits', async () => {
  const { server, call, cookie, getCtx } = await startServer();
  try {
    const { db } = await getCtx(1);
    const add = (mode, status, sentAgo, account = 'mock-account') => db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
      VALUES ('k', 'X', 'u', $1, 'Niklas', $2, 't', $3, ${sentAgo == null ? 'NULL' : `now() - interval '${sentAgo}'`})`, [account, mode, status]);
    await add('invite', 'sent', '1 minute');
    await add('invite', 'sent', '3 days');
    await add('invite', 'sent', '20 days');
    await add('invite', 'sent', '40 days');
    await add('invite', 'draft', null);
    await add('invite', 'scheduled', null);
    await add('message', 'sent', '2 minutes');
    await add('message', 'sent', '2 minutes', 'someone-else'); // another customer's account – never counted

    let r = await call('/api/v3/limits', { cookie });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.accounts.length, 1);
    let a = r.body.accounts[0];
    assert.equal(a.plan, 'free');
    assert.equal(a.planChosen, false);
    assert.deepEqual(a.invites.meters.map((m) => [m.period, m.used, m.limit]), [['month', 3, 5], ['week', 2, 150]]);
    assert.equal(a.invites.scheduled, 1);
    assert.deepEqual(a.messages.meters.map((m) => [m.period, m.used, m.limit]), [['day', 1, 50]]);

    assert.equal((await call('/api/v3/limits/mock-account', { cookie, method: 'PUT', body: { plan: 'gold' } })).status, 400);
    assert.equal((await call('/api/v3/limits/not-mine', { cookie, method: 'PUT', body: { plan: 'premium' } })).status, 404);
    r = await call('/api/v3/limits/mock-account', { cookie, method: 'PUT', body: { plan: 'premium' } });
    a = r.body.accounts[0];
    assert.equal(a.plan, 'premium');
    assert.deepEqual(a.invites.meters.map((m) => [m.period, m.used, m.limit]), [['day', 1, 100], ['week', 2, 200]]);
  } finally { server.close(); }
});

test('a scheduled message that hits LinkedIn\'s limit stays in the queue', async () => {
  const { server, getCtx } = await startServer();
  try {
    const ctx = await getCtx(1);
    const ids = [];
    for (const n of ['a', 'b']) {
      ids.push((await ctx.db.get(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, scheduled_for)
        VALUES ($1, $1, $1, 'mock-account', 'Niklas', 'invite', 'Hi', 'scheduled', now()) RETURNING id`, [n])).id);
    }
    let tries = 0;
    ctx.linkup.inviteFor = async () => { tries++; const e = new Error('Rate limited'); e.status = 429; e.code = 'RATE_LIMITED'; throw e; };
    const m = await ctx.prospects.sendScheduled();
    assert.equal(m.sent, 0);
    assert.equal(m.failed, 0);
    assert.equal(m.limited, 1);
    assert.equal(tries, 1); // stops trying that account in this run
    const rows = await ctx.db.all('SELECT status, error FROM prospect_messages WHERE id = ANY($1::int[]) ORDER BY id', [ids]);
    assert.deepEqual(rows.map((x) => x.status), ['scheduled', 'scheduled']);
    assert.match(rows[0].error, /limit for Niklas is reached/);
  } finally { server.close(); }
});
