const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');

async function startServer({ mailer = createMailer({ mock: true, log: () => {} }) } = {}) {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }, { name: 'Lisa', password: 'lisapass' }], sessionSecret: 's', serveStatic: false, mailer });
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
  return { server, call, login, getCtx, mailer, base };
}

test('only the platform admin can manage customers', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const lisa = await login('Lisa', 'lisapass');
    assert.equal((await call('/api/admin/tenants', { cookie: niklas })).status, 200);
    assert.equal((await call('/api/admin/tenants', { cookie: lisa })).status, 403);
    assert.equal((await call('/api/admin/tenants', { cookie: lisa, body: { name: 'X' } })).status, 403);
    assert.equal((await call('/api/admin/tenants')).status, 401);
    assert.equal((await call('/api/me', { cookie: niklas })).body.platformAdmin, true);
    assert.equal((await call('/api/me', { cookie: lisa })).body.platformAdmin, false);
  } finally { server.close(); }
});

test('a customer is its own copy: invite, own users, own data, own LinkedIn accounts', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { tenant } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Acme AB' } })).body;
    assert.equal(tenant.name, 'Acme AB');
    assert.deepEqual(tenant.accountIds, []);
    // Give Acme the second LinkedIn account.
    const put = await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'PUT', body: { accountIds: ['mock-account-2'], mainAccountId: 'mock-account-2' } });
    assert.equal(put.status, 200);
    const detail = (await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas })).body;
    assert.deepEqual(detail.accounts.find((a) => a.id === 'mock-account-2').usedBy, ['Acme AB']);
    assert.deepEqual(detail.accounts.find((a) => a.id === 'mock-account').usedBy, ['Mindwile']);

    // Invite → accept → logged in to Acme
    const inv = (await call(`/api/admin/tenants/${tenant.id}/invites`, { cookie: niklas, body: { email: 'anna@acme.se', role: 'admin' } })).body;
    const token = inv.link.split('invite=')[1];
    const info = (await call(`/api/invite/${token}`)).body;
    assert.equal(info.customer, 'Acme AB');
    assert.equal(info.email, 'anna@acme.se');
    const acc = await call(`/api/invite/${token}`, { body: { name: 'anna@acme.se', password: 'annapass1' } });
    assert.equal(acc.status, 200);
    assert.equal((await call(`/api/invite/${token}`)).status, 410);
    const anna = await login('anna@acme.se', 'annapass1');
    const me = (await call('/api/me', { cookie: anna })).body;
    assert.deepEqual(me.customer, { id: tenant.id, name: 'Acme AB' });
    assert.equal(me.role, 'admin');
    assert.equal(me.platformAdmin, false);
    assert.equal((await call('/api/admin/tenants', { cookie: anna })).status, 403);

    // Own data: Context written by Acme is not visible to playdesc and vice versa
    await call('/api/v2/context', { cookie: anna, body: { name: 'Acme offer', content: 'We sell rockets.' } });
    await call('/api/v2/context', { cookie: niklas, body: { name: 'playdesc offer', content: 'We sell outreach.' } });
    const acmeDocs = (await call('/api/v2/context', { cookie: anna })).body;
    const pdDocs = (await call('/api/v2/context', { cookie: niklas })).body;
    const titles = (r) => JSON.stringify(r);
    assert.match(titles(acmeDocs), /Acme offer/);
    assert.doesNotMatch(titles(acmeDocs), /playdesc offer/);
    assert.match(titles(pdDocs), /playdesc offer/);
    assert.doesNotMatch(titles(pdDocs), /Acme offer/);

    // Own users: Anna only sees Acme's users, not playdesc's fixed accounts
    const u = (await call('/api/users', { cookie: anna })).body;
    assert.deepEqual(u.users.map((x) => x.name), ['anna@acme.se']);
    assert.deepEqual(u.fixed, []);
    // Login names are unique across customers
    assert.equal((await call('/api/users', { cookie: niklas, body: { name: 'anna@acme.se', password: 'whatever12' } })).status, 409);

    // Own LinkedIn accounts
    const acmeAcc = (await call('/api/v2/linkedin/accounts', { cookie: anna })).body;
    assert.deepEqual(acmeAcc.accounts.map((a) => a.id), ['mock-account-2']);
    assert.equal(acmeAcc.activeAccountId, 'mock-account-2');
    const pdAcc = (await call('/api/v2/linkedin/accounts', { cookie: niklas })).body;
    assert.deepEqual(pdAcc.accounts.map((a) => a.id), ['mock-account']);

    // The platform admin can open the customer's app and go back
    const open = await call(`/api/admin/tenants/${tenant.id}/open`, { cookie: niklas, body: {} });
    const inAcme = open.cookie;
    assert.match(JSON.stringify((await call('/api/v2/context', { cookie: inAcme })).body), /Acme offer/);
    assert.equal((await call('/api/me', { cookie: inAcme })).body.customer.name, 'Acme AB');
    // Lisa (fixed account, not platform admin) can't open customers
    const lisa = await login('Lisa', 'lisapass');
    assert.equal((await call(`/api/admin/tenants/${tenant.id}/open`, { cookie: lisa, body: {} })).status, 403);

    // Paused: the customer's users are locked out
    await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'PUT', body: { status: 'paused' } });
    assert.equal((await call('/api/me', { cookie: anna })).status, 403);
    assert.equal((await call('/api/login', { body: { name: 'anna@acme.se', password: 'annapass1' } })).status, 403);
    await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'PUT', body: { status: 'active' } });
    assert.equal((await call('/api/me', { cookie: anna })).status, 200);

    // Deleting needs the exact name; afterwards everything is gone
    assert.equal((await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'DELETE', body: { confirm: 'Acme' } })).status, 400);
    assert.equal((await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'DELETE', body: { confirm: 'Acme AB' } })).status, 200);
    assert.equal((await call('/api/me', { cookie: anna })).status, 401);
    assert.equal((await call('/api/login', { body: { name: 'anna@acme.se', password: 'annapass1' } })).status, 401);
    assert.equal((await call('/api/admin/tenants/1', { cookie: niklas, method: 'DELETE', body: { confirm: 'Mindwile' } })).status, 400);
  } finally { server.close(); }
});

test('a customer cannot use LinkedIn accounts that are not theirs', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { tenant } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Beta' } })).body;
    await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'PUT', body: { accountIds: ['mock-account-2'] } });
    const ctx = await getCtx(tenant.id);
    await assert.rejects(ctx.linkup.sendMessageFor('mock-account', 'https://www.linkedin.com/in/x-connected', 'hi'), /isn't connected to this account/);
    await ctx.linkup.sendMessageFor('mock-account-2', 'https://www.linkedin.com/in/x-connected', 'hi');
    const own = await getCtx(1);
    await assert.rejects(own.linkup.sendMessageFor('mock-account-2', 'https://www.linkedin.com/in/x-connected', 'hi'), /isn't connected to this account/);
    // An invite can't be reused or used for a taken name
    const inv = (await call(`/api/admin/tenants/${tenant.id}/invites`, { cookie: niklas, body: { name: 'Bo' } })).body;
    const token = inv.link.split('invite=')[1];
    assert.equal((await call(`/api/invite/${token}`, { body: { name: 'Niklas', password: 'bospass12' } })).status, 409);
    assert.equal((await call(`/api/invite/${token}`, { body: { name: 'Bo Beta', password: 'short' } })).status, 400);
    assert.equal((await call(`/api/invite/${token}`, { body: { name: 'Bo Beta', password: 'bospass12' } })).status, 200);
    const revoked = (await call(`/api/admin/tenants/${tenant.id}/invites`, { cookie: niklas, body: {} })).body;
    await call(`/api/admin/invites/${revoked.invite.id}`, { cookie: niklas, method: 'DELETE' });
    assert.equal((await call(`/api/invite/${revoked.link.split('invite=')[1]}`)).status, 410);
  } finally { server.close(); }
});

test('the daily run covers every active customer', async () => {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', cronSecret: 'c', serveStatic: false });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const { tenants } = await getCtx.root();
    await tenants.create({ name: 'Gamma', by: 'test' });
    const paused = await tenants.create({ name: 'Delta', by: 'test' });
    await tenants.update(paused.id, { status: 'paused' });
    const r = await fetch(`${base}/api/cron/process`, { headers: { authorization: 'Bearer c' } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(Object.keys(body.customers).sort(), ['Gamma', 'Mindwile']);
    for (const v of Object.values(body.customers)) assert.equal(v.error, undefined);
  } finally { server.close(); }
});

test('making a new list first judges all new activity against the Context', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { db } = await getCtx(1);
    await db.run("INSERT INTO watched_contacts (profile_url, name, headline) VALUES ('https://www.linkedin.com/in/kim', 'Kim Berg', 'CEO')");
    for (let i = 0; i < 40; i++) {
      await db.run(`INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text, occurred_at)
        VALUES ($1, 'post', 'watch', 'Kim Berg', 'https://www.linkedin.com/in/kim', $2, now())`, [`kim${i}`, `Post number ${i} about scaling sales`]);
    }
    await call('/api/v2/context', { cookie: niklas, body: { name: 'Offer', content: 'We help companies scale sales.' } });
    const r = await call('/api/v3/today/build', { cookie: niklas, body: { source: 'activity' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.scoring.activities.scored, 40);
    assert.equal(r.body.scoring.activities.remaining, 0);
    assert.deepEqual(r.body.items.map((i) => i.name), ['Kim Berg']);
    assert.equal((await call('/api/v3/activity-level', { cookie: niklas })).body.level, 6);
  } finally { server.close(); }
});

test('a new user connects their own LinkedIn first; it joins their customer only', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { tenant } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Nova AB' } })).body;
    const inv = (await call(`/api/admin/tenants/${tenant.id}/invites`, { cookie: niklas, body: { name: 'Nora' } })).body;
    const acc = await call(`/api/invite/${inv.link.split('invite=')[1]}`, { body: { name: 'Nora Nova', password: 'norapass1' } });
    const nora = acc.cookie;
    let me = (await call('/api/me', { cookie: nora })).body;
    assert.equal(me.linkedin.needsConnect, true);
    assert.deepEqual((await call('/api/linkedin/me', { cookie: nora })).body.unclaimed, [], "another customer's accounts aren't offered");

    const { url } = (await call('/api/linkedin/connect', { cookie: nora, body: {} })).body;
    assert.match(url, /\/api\/linkup-mock\/connect\//);
    // The hosted page: the user signs in, LinkupAPI sends them back.
    const done = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=nora%40nova.se' });
    assert.equal(done.status, 303);
    assert.match(done.headers.get('location'), /\/\?linkedin=done$/);
    const r = (await call('/api/linkedin/connect/complete', { cookie: nora, body: {} })).body;
    assert.equal(r.status, 'connected');
    assert.equal(r.account.name, 'nora@nova.se');
    me = (await call('/api/me', { cookie: nora })).body;
    assert.equal(me.linkedin.needsConnect, false);
    assert.deepEqual(me.linkedin.accounts.map((a) => a.name), ['nora@nova.se']);

    const t = await (await getCtx.root()).tenants.get(tenant.id, { fresh: true });
    assert.deepEqual(t.account_ids, [r.account.id]);
    assert.equal(t.main_account_id, r.account.id);
    const novaAcc = (await call('/api/v2/linkedin/accounts', { cookie: nora })).body;
    assert.deepEqual(novaAcc.accounts.map((a) => [a.id, a.owner]), [[r.account.id, 'Nora Nova']]);
    const pdAcc = (await call('/api/v2/linkedin/accounts', { cookie: niklas })).body;
    assert.ok(!pdAcc.accounts.some((a) => a.id === r.account.id), 'playdesc no longer sees the customer account');

    // Disconnect: other customers can't, Nora (the owner) can. It's gone from LinkupAPI and from Nova.
    assert.equal((await call(`/api/linkedin/accounts/${r.account.id}/disconnect`, { cookie: niklas, body: {} })).status, 403);
    assert.equal((await call(`/api/linkedin/accounts/${r.account.id}/disconnect`, { cookie: nora, body: {} })).status, 200);
    const t2 = await (await getCtx.root()).tenants.get(tenant.id, { fresh: true });
    assert.deepEqual(t2.account_ids, []);
    assert.equal(t2.main_account_id, null);
    me = (await call('/api/me', { cookie: nora })).body;
    assert.equal(me.linkedin.needsConnect, true);
    assert.deepEqual((await call('/api/v2/linkedin/accounts', { cookie: nora })).body.accounts, []);

    // The platform admin can disconnect an account on a customer too.
    const { url: url2 } = (await call('/api/linkedin/connect', { cookie: nora, body: {} })).body;
    await fetch(url2, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=nora2%40nova.se' });
    const r2 = (await call('/api/linkedin/connect/complete', { cookie: nora, body: {} })).body;
    assert.equal(r2.status, 'connected');
    assert.equal((await call(`/api/admin/tenants/${tenant.id}/linkedin/${r2.account.id}/disconnect`, { cookie: nora, body: {} })).status, 403);
    assert.equal((await call(`/api/admin/tenants/${tenant.id}/linkedin/${r2.account.id}/disconnect`, { cookie: niklas, body: {} })).status, 200);
    assert.deepEqual((await (await getCtx.root()).tenants.get(tenant.id, { fresh: true })).account_ids, []);
  } finally { server.close(); }
});

test('users can pick an already connected account once; LinkupAPI callback also completes a link', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const lisa = await login('Lisa', 'lisapass');
    assert.equal((await call('/api/me', { cookie: niklas })).body.linkedin.needsConnect, true);
    const { unclaimed } = (await call('/api/linkedin/me', { cookie: niklas })).body;
    assert.deepEqual(unclaimed.map((a) => a.id), ['mock-account'], 'only connected accounts nobody owns');
    assert.equal((await call('/api/linkedin/claim', { cookie: niklas, body: { accountId: 'mock-account' } })).status, 200);
    assert.equal((await call('/api/me', { cookie: niklas })).body.linkedin.needsConnect, false);
    assert.equal((await call('/api/linkedin/claim', { cookie: lisa, body: { accountId: 'mock-account' } })).status, 409);

    // Lisa connects; she closes the tab before coming back – LinkupAPI's callback records it.
    const { url, linkId } = (await call('/api/linkedin/connect', { cookie: lisa, body: {} })).body;
    await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=lisa%40pd.se' });
    assert.equal((await call('/api/linkup/connected?t=1', { body: { link_id: 'unknown' } })).status, 200);
    await call('/api/linkup/connected?t=1', { body: { link_id: linkId } });
    const me = (await call('/api/me', { cookie: lisa })).body;
    assert.deepEqual(me.linkedin.accounts.map((a) => a.name), ['lisa@pd.se']);
    // Only admins unlink
    assert.equal((await call(`/api/linkedin/owners/${me.linkedin.accounts[0].id}`, { cookie: niklas, method: 'DELETE' })).status, 200);
    assert.equal((await call('/api/me', { cookie: lisa })).body.linkedin.needsConnect, true);
  } finally { server.close(); }
});

test('the first customer is Mindwile; more customers can be added', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const me = (await call('/api/me', { cookie: niklas })).body;
    assert.deepEqual(me.customer, { id: 1, name: 'Mindwile' });
    assert.deepEqual(me.home, { id: 1, name: 'Mindwile' });
    await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Kund Ett' } });
    await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Kund Två' } });
    const { tenants } = (await call('/api/admin/tenants', { cookie: niklas })).body;
    assert.deepEqual(tenants.map((t) => [t.name, t.own]), [['Mindwile', true], ['Kund Ett', false], ['Kund Två', false]]);
    assert.equal((await call('/api/admin/tenants', { cookie: niklas, body: { name: 'kund ett' } })).status, 409);
  } finally { server.close(); }
});

test('new customer form: free/paid, the contact gets an email, and the customer invites its own colleagues', async () => {
  const { server, call, login, mailer } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    assert.equal((await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Bad Plan AB', plan: 'gold' } })).status, 400);
    assert.equal((await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Bad Mail AB', contactEmail: 'nope' } })).status, 400);

    const r = await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Acme AB', plan: 'free', contactName: 'Anna Berg', contactEmail: 'Anna@Acme.se', notes: 'Trial' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.tenant.plan, 'free');
    assert.equal(r.body.tenant.contactEmail, 'anna@acme.se');
    assert.equal(r.body.invitation.email.sent, true);
    assert.equal(r.body.invitation.invite.role, 'admin');
    assert.ok(r.body.invitation.invite.email_sent_at);
    const mail = mailer.outbox.at(-1);
    assert.equal(mail.to, 'anna@acme.se');
    assert.match(mail.subject, /Your playdesc account for Acme AB is ready/);
    assert.match(mail.text, /Hi Anna,/);
    const token = mail.text.match(/\?invite=([\w-]+)/)[1];
    assert.ok(mail.html.includes(`?invite=${token}`));

    // Anna accepts and becomes Acme's admin.
    const acc = await call(`/api/invite/${token}`, { body: { name: 'Anna', password: 'annapass1' } });
    assert.equal(acc.status, 200);
    const anna = await login('Anna', 'annapass1');

    // Anna invites a colleague by email.
    const inv = await call('/api/invites', { cookie: anna, body: { email: 'bo@acme.se', name: 'Bo Ek', role: 'user' } });
    assert.equal(inv.status, 200);
    assert.equal(inv.body.email.sent, true);
    const boMail = mailer.outbox.at(-1);
    assert.equal(boMail.to, 'bo@acme.se');
    assert.match(boMail.subject, /Anna invited you to Acme AB on playdesc/);
    assert.equal((await call('/api/invites', { cookie: anna, body: { email: 'bo@acme.se' } })).status, 409);
    assert.equal((await call('/api/invites', { cookie: anna })).body.invites.length, 1);

    // Send again: new link, the old one stops working.
    const oldToken = boMail.text.match(/\?invite=([\w-]+)/)[1];
    assert.equal((await call(`/api/invites/${inv.body.invite.id}/resend`, { cookie: anna, body: {} })).status, 200);
    const newToken = mailer.outbox.at(-1).text.match(/\?invite=([\w-]+)/)[1];
    assert.notEqual(newToken, oldToken);
    assert.equal((await call(`/api/invite/${oldToken}`)).status, 404);
    assert.equal((await call(`/api/invite/${newToken}`)).status, 200);

    // Other customers can't touch Acme's invitations; Acme's invitation lands in Acme.
    assert.equal((await call(`/api/invites/${inv.body.invite.id}`, { cookie: niklas, method: 'DELETE' })).status, 404);
    await call(`/api/invite/${newToken}`, { body: { name: 'Bo', password: 'bopass123' } });
    const bo = await login('Bo', 'bopass123');
    assert.equal((await call('/api/me', { cookie: bo })).body.customer?.name ?? (await call('/api/me', { cookie: bo })).body.tenant?.name, 'Acme AB');
    // A plain user can't invite.
    assert.equal((await call('/api/invites', { cookie: bo, body: { email: 'x@acme.se' } })).status, 403);

    // Revoke.
    const inv2 = await call('/api/invites', { cookie: anna, body: { email: 'cia@acme.se' } });
    assert.equal((await call(`/api/invites/${inv2.body.invite.id}`, { cookie: anna, method: 'DELETE' })).status, 200);
    assert.equal((await call('/api/invites', { cookie: anna })).body.invites.length, 0);

    // The plan can be changed.
    assert.equal((await call(`/api/admin/tenants/${r.body.tenant.id}`, { cookie: niklas, method: 'PUT', body: { plan: 'paid' } })).body.tenant.plan, 'paid');
  } finally { server.close(); }
});

test('without an email service the customer is still created and the link can be copied', async () => {
  const { server, call, login } = await startServer({ mailer: createMailer({}) });
  try {
    const niklas = await login('Niklas', 'adminpass');
    const r = await call('/api/admin/tenants', { cookie: niklas, body: { name: 'NoMail AB', plan: 'paid', contactName: 'Eva', contactEmail: 'eva@nomail.se' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.emailConfigured, false);
    assert.equal(r.body.invitation.email.sent, false);
    assert.match(r.body.invitation.email.error, /RESEND_API_KEY/);
    assert.match(r.body.invitation.link, /\?invite=/);
    const detail = await call(`/api/admin/tenants/${r.body.tenant.id}`, { cookie: niklas });
    assert.match(detail.body.invites[0].email_error, /RESEND_API_KEY/);
  } finally { server.close(); }
});

test('the invitation email is sent through Resend with the API key', async () => {
  const sent = [];
  const fetchImpl = async (url, opts) => { sent.push({ url, opts }); return { ok: true, json: async () => ({ id: 'em_1' }) }; };
  const m = createMailer({ apiKey: 're_test', from: 'playdesc <hello@playdesc.com>', fetchImpl });
  const r = await m.send({ to: 'a@b.se', subject: 'S', html: '<p>x</p>', text: 'x' });
  assert.deepEqual(r, { sent: true, id: 'em_1' });
  assert.equal(sent[0].url, 'https://api.resend.com/emails');
  assert.equal(sent[0].opts.headers.authorization, 'Bearer re_test');
  assert.deepEqual(JSON.parse(sent[0].opts.body).to, ['a@b.se']);
  const bad = createMailer({ apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ message: 'Domain not verified' }) }) });
  assert.match((await bad.send({ to: 'a@b.se', subject: 'S', text: 'x' })).error, /Domain not verified/);
});

test('LinkedIn accounts never mix between customers', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const root = await getCtx.root();
    // Mindwile's old "every account no one else has" is pinned to an explicit list.
    await call('/api/me', { cookie: niklas });
    const mw = await root.tenants.get(1, { fresh: true });
    assert.ok(Array.isArray(mw.account_ids));
    assert.deepEqual([...mw.account_ids].sort(), ['mock-account', 'mock-account-2']);

    // Kevin Co gets an account: it moves away from Mindwile, it's not shared.
    const { tenant } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Kevin Co' } })).body;
    await call(`/api/admin/tenants/${tenant.id}`, { cookie: niklas, method: 'PUT', body: { accountIds: ['mock-account-2'], mainAccountId: 'mock-account-2' } });
    assert.deepEqual((await root.tenants.get(1, { fresh: true })).account_ids, ['mock-account']);
    assert.deepEqual((await root.tenants.get(tenant.id, { fresh: true })).account_ids, ['mock-account-2']);

    // A new account on the key that no one has connected through the app belongs to no one.
    // "Everything" can no longer be chosen.
    assert.equal((await call('/api/admin/tenants/1', { cookie: niklas, method: 'PUT', body: { accountIds: null } })).status, 400);

    // Kevin Co can't use Mindwile's account and vice versa.
    const ctxK = await getCtx(tenant.id);
    await assert.rejects(ctxK.linkup.getProfile('mock-account', 'https://www.linkedin.com/in/x'), /isn't connected to this account/);
    const ctxM = await getCtx(1);
    await assert.rejects(ctxM.linkup.getProfile('mock-account-2', 'https://www.linkedin.com/in/x'), /isn't connected to this account/);
    const ids = async (c) => (await c.linkup.listAccounts()).items.map((a) => a.account_id);
    assert.deepEqual(await ids(ctxK), ['mock-account-2']);
    assert.deepEqual(await ids(ctxM), ['mock-account']);

    // Events for an account no customer has are ignored, not given to Mindwile.
    assert.equal((await root.tenants.tenantForAccount('someone-elses-account')), null);
  } finally { server.close(); }
});

test('an empty Mindwile list gets its own default account back unless another customer has it', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { tenants } = await getCtx.root();
    await call('/api/me', { cookie: niklas });
    await tenants.update(1, { accountIds: [], mainAccountId: null });
    let mw = await tenants.reclaimDefault(await tenants.get(1, { fresh: true }), 'mock-account');
    assert.deepEqual(mw.account_ids, ['mock-account']);
    assert.equal(mw.main_account_id, 'mock-account');
    const { tenant } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Kevin Co' } })).body;
    await tenants.update(tenant.id, { accountIds: ['mock-account'] });
    mw = await tenants.reclaimDefault(await tenants.get(1, { fresh: true }), 'mock-account');
    assert.deepEqual(mw.account_ids, []);
  } finally { server.close(); }
});

test('making a profile-viewer list fetches new viewers from LinkedIn first and says why it is empty', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const r = await call('/api/v3/today/build', { cookie: niklas, body: { source: 'viewers' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = r.body.scoring.viewers;
    assert.equal(v.fetched, 2); // the mock's two named viewers; "Someone at Acme" is anonymous
    assert.equal(v.syncError, null);
    assert.equal(v.stats.total, 2);
    assert.equal(v.stats.anonymous, 1);
    assert.ok(v.stats.lastSync);
    // A second list within 30 minutes doesn't fetch again.
    const again = (await call('/api/v3/today/build', { cookie: niklas, body: { source: 'viewers' } })).body.scoring.viewers;
    assert.equal(again.fetched, 0);
  } finally { server.close(); }
});
