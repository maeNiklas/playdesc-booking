const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { openDb } = require('../src/db');
const { createMockClient } = require('../src/linkup');
const { createOutreachService } = require('../src/outreach');
const { createConnectionsService } = require('../src/connections');
const { createOutgoingService } = require('../src/outgoing');
const { createActivitiesService } = require('../src/activities');
const { createCompaniesService } = require('../src/companies');
const { hashPassword, verifyPassword } = require('../src/users');
const { createTodayService } = require('../src/today');

test('password hash', () => {
  const h = hashPassword('hemligt123');
  assert.match(h, /^scrypt\$/);
  assert.equal(verifyPassword('hemligt123', h), true);
  assert.equal(verifyPassword('wrong', h), false);
  assert.equal(verifyPassword('x', 'garbage'), false);
});

async function startServer() {
  const db = await openDb();
  const linkup = createMockClient({ log: () => {} });
  const ctx = { db, linkup, outreach: createOutreachService({ db, linkup, log: () => {} }), connections: null, outgoing: createOutgoingService({ db, allowHttp: true, log: () => {} }) };
  ctx.activities = createActivitiesService({ db, linkup, log: () => {} });
  ctx.companies = createCompaniesService({ db, linkup, listAccounts: () => ctx.connections.linkedinAccounts(), log: () => {} });
  ctx.connections = createConnectionsService({ db, linkup, onNewContacts: async (ids) => { await ctx.activities.onNewContacts(ids); await ctx.outgoing.dispatch(ids); }, log: () => {} });
  ctx.today = createTodayService({ db, linkup, ai: null, contextText: async () => '', listAccounts: () => ctx.connections.linkedinAccounts(), log: () => {} });
  const app = createApp({ getCtx: async () => ctx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie } = {}) => {
    const r = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
  };
  const login = async (name, password) => (await call('/api/login', { body: { name, password } })).cookie;
  return { server, call, login };
}

test('admin adds users who can log in, change password and be deleted', async () => {
  const { server, call, login } = await startServer();
  try {
    const admin = await login('niklas', 'adminpass');
    assert.equal((await call('/api/me', { cookie: admin })).body.role, 'admin');

    // Validation
    assert.equal((await call('/api/users', { cookie: admin, body: { name: 'Lisa', password: 'kort' } })).status, 400);
    assert.equal((await call('/api/users', { cookie: admin, body: { name: 'niklas', password: 'langtlosen' } })).status, 409);

    const created = await call('/api/users', { cookie: admin, body: { name: 'Lisa Berg', password: 'lisalosen1', role: 'user' } });
    assert.equal(created.status, 200);
    assert.equal((await call('/api/users', { cookie: admin, body: { name: 'lisa  berg', password: 'annatlosen' } })).status, 409);

    // Lisa logs in (case-insensitive name), is a regular user and may not manage users
    const badLogin = await call('/api/login', { body: { name: 'Lisa Berg', password: 'wrong-pass' } });
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.body.error, 'Wrong name or password.');
    const lisa = await login('lisa berg', 'lisalosen1');
    const me = (await call('/api/me', { cookie: lisa })).body;
    assert.equal(me.name, 'Lisa Berg');
    assert.equal(me.role, 'user');
    assert.equal(me.canChangePassword, true);
    assert.equal((await call('/api/users', { cookie: lisa })).status, 403);
    assert.equal((await call('/api/contacts', { cookie: lisa })).status, 200);

    // Change own password
    assert.equal((await call('/api/me/password', { cookie: lisa, body: { current: 'wrong', password: 'nyttlosen1' } })).status, 400);
    assert.equal((await call('/api/me/password', { cookie: lisa, body: { current: 'lisalosen1', password: 'nyttlosen1' } })).status, 200);
    assert.equal((await call('/api/login', { body: { name: 'Lisa Berg', password: 'lisalosen1' } })).status, 401);
    assert.ok(await login('Lisa Berg', 'nyttlosen1'));

    // Admin makes Lisa an admin and resets the password
    const id = created.body.user.id;
    assert.equal((await call(`/api/users/${id}`, { method: 'PUT', cookie: admin, body: { role: 'admin', password: 'aterstalld1' } })).status, 200);
    const lisa2 = await login('Lisa Berg', 'aterstalld1');
    assert.equal((await call('/api/users', { cookie: lisa2 })).status, 200);
    assert.equal((await call(`/api/users/${id}`, { method: 'DELETE', cookie: lisa2 })).status, 400); // not themselves

    // A deleted user is logged out immediately
    assert.equal((await call(`/api/users/${id}`, { method: 'DELETE', cookie: admin })).status, 200);
    assert.equal((await call('/api/me', { cookie: lisa2 })).status, 401);
    assert.equal((await call('/api/login', { body: { name: 'Lisa Berg', password: 'aterstalld1' } })).status, 401);

    // A fixed account cannot change its password in the app
    assert.equal((await call('/api/me/password', { cookie: admin, body: { current: 'adminpass', password: 'nyttlosen1' } })).status, 400);
  } finally {
    server.close();
  }
});

test('LinkedIn Setup: only admins can list linked accounts', async () => {
  const { server, call, login } = await startServer();
  try {
    const admin = await login('Niklas', 'adminpass');
    const r = await call('/api/v2/linkedin/accounts', { cookie: admin });
    assert.equal(r.status, 200);
    assert.equal(r.body.activeAccountId, 'mock-account');
    assert.equal(r.body.accounts[0].id, 'mock-account');
    assert.equal(r.body.accounts[0].status, 'connected');
    assert.equal(r.body.accounts[1].salesNav, true);
    await call('/api/users', { cookie: admin, body: { name: 'Bo', password: 'boslosen1' } });
    const bo = await login('Bo', 'boslosen1');
    assert.equal((await call('/api/v2/linkedin/accounts', { cookie: bo })).status, 403);
    assert.equal((await call('/api/v2/linkedin/accounts')).status, 401);
  } finally {
    server.close();
  }
});

test('New Contacts: admins only, and sync + timeline via the API', async () => {
  const { server, call, login } = await startServer();
  try {
    const admin = await login('Niklas', 'adminpass');
    let r = await call('/api/v2/new-contacts/sync', { cookie: admin, body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.results[0].baseline, 5); // mock-account: 5 existing = baseline
    assert.equal((await call('/api/v2/new-contacts?kind=new_contact', { cookie: admin })).body.items.length, 0);
    r = await call('/api/v2/new-contacts/sync', { cookie: admin, body: {} });
    assert.equal(r.body.results[0].added, 1);
    const tl = (await call('/api/v2/new-contacts?kind=new_contact', { cookie: admin })).body;
    assert.equal(tl.items.length, 1);
    assert.equal(tl.items[0].kind, 'new_contact');
    assert.equal(tl.accounts[0].new_count, 1);
    // ifStale: skips accounts that were just synced
    assert.equal((await call('/api/v2/new-contacts/sync', { cookie: admin, body: { ifStale: true } })).body.results.length, 0);
    await call('/api/users', { cookie: admin, body: { name: 'Bo', password: 'boslosen1' } });
    const bo = await login('Bo', 'boslosen1');
    assert.equal((await call('/api/v2/new-contacts', { cookie: bo })).status, 403);
    assert.equal((await call('/api/v2/new-contacts/sync', { cookie: bo, body: {} })).status, 403);
  } finally {
    server.close();
  }
});

test('Webhooks: admins only, https required in production, test call', async () => {
  const { server, call, login } = await startServer();
  const got = [];
  const receiver = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => receiver.listen(0, r));
  try {
    const admin = await login('Niklas', 'adminpass');
    assert.equal((await call('/api/v2/webhooks', { cookie: admin, body: { name: 'X', url: 'not a url' } })).status, 400);
    const created = await call('/api/v2/webhooks', { cookie: admin, body: { name: 'CRM', url: `http://localhost:${receiver.address().port}/hook` } });
    assert.equal(created.status, 200);
    assert.match(created.body.webhook.secret, /^whsec_/);
    const t = await call(`/api/v2/webhooks/${created.body.webhook.id}/test`, { cookie: admin, body: {} });
    assert.equal(t.body.ok, true);
    assert.equal(got[0].test, true);
    assert.equal(got[0].event, 'new_contact');
    const list = (await call('/api/v2/webhooks', { cookie: admin })).body;
    assert.equal(list.webhooks.length, 1);
    assert.equal(list.webhooks[0].secret, undefined, 'the secret is not shown in the list');
    await call('/api/users', { cookie: admin, body: { name: 'Bo', password: 'boslosen1' } });
    const bo = await login('Bo', 'boslosen1');
    assert.equal((await call('/api/v2/webhooks', { cookie: bo })).status, 403);
  } finally {
    server.close(); receiver.close();
  }
});

test('Company matching: inbound webhook requires a token and responds with contacts', async () => {
  const { server, call, login } = await startServer();
  try {
    const admin = await login('Niklas', 'adminpass');
    const info = (await call('/api/v2/companies', { cookie: admin })).body;
    const token = new URL(info.inboundUrl).searchParams.get('token');
    assert.ok(token.length > 20);
    assert.equal((await call('/api/inbound/company', { body: { company_name: 'Acme' } })).status, 401);
    assert.equal((await call('/api/inbound/company?token=wrong', { body: { company_name: 'Acme' } })).status, 401);
    assert.equal((await call(`/api/inbound/company?token=${token}`, { body: { foo: 1 } })).status, 400);
    const r = await call(`/api/inbound/company?token=${token}`, { body: { company_name: 'Acme', domain: 'https://www.acme.se/om-oss', signal: 'Just raised funding' } });
    assert.equal(r.body.signal, 'Just raised funding');
    assert.equal(r.body.signal_count, 1);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.company.domain, 'acme.se');
    assert.equal(r.body.company.linkedin_url, 'https://www.linkedin.com/company/acme');
    assert.equal(r.body.company.matched_by, 'domain');
    assert.equal(r.body.connection_count, 2);
    assert.equal(r.body.connections[0].connected_to.account_id, 'mock-account');
    // The same company again within a day reuses the result
    const again = await call(`/api/inbound/company?token=${token}`, { body: { companyName: 'Acme AB', website: 'acme.se' } });
    assert.equal(again.body.reused, true);
    assert.equal(again.body.lookup_id, r.body.lookup_id);
    // A token in the header works too
    const viaHeader = await fetch(new URL('/api/inbound/company', info.inboundUrl), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ linkedin_url: 'linkedin.com/company/missing' }) });
    const vb = await viaHeader.json();
    assert.equal(vb.company.matched_by, 'linkedin_url');
    assert.equal(vb.connection_count, 0);
    // New token: the old one stops working
    await call('/api/v2/companies/token', { cookie: admin, body: {} });
    assert.equal((await call(`/api/inbound/company?token=${token}`, { body: { company_name: 'Acme' } })).status, 401);
    // List and details
    const list = (await call('/api/v2/companies', { cookie: admin })).body.lookups;
    assert.equal(list.length, 2);
    const detail = (await call(`/api/v2/companies/${r.body.lookup_id}`, { cookie: admin })).body;
    assert.equal(detail.matches.length, 2);
    // A regular user has no access
    await call('/api/users', { cookie: admin, body: { name: 'Bo', password: 'boslosen1' } });
    const bo = await login('Bo', 'boslosen1');
    assert.equal((await call('/api/v2/companies', { cookie: bo })).status, 403);
  } finally {
    server.close();
  }
});

test('Version 3 is open to every logged-in user, its setup stays admin-only', async () => {
  const { server, call, login } = await startServer();
  try {
    const admin = await login('Niklas', 'adminpass');
    await call('/api/users', { cookie: admin, body: { name: 'Bo', password: 'boslosen1' } });
    const bo = await login('Bo', 'boslosen1');
    const r = await call('/api/v3/today?source=all', { cookie: bo });
    assert.equal(r.status, 200);
    assert.equal(r.body.list, null);
    assert.ok(Array.isArray(r.body.accounts));
    assert.equal((await call('/api/v2/context', { cookie: bo })).status, 403);
    assert.equal((await call('/api/v3/today')).status, 401);
  } finally {
    server.close();
  }
});
