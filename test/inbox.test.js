const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', cronSecret: 'cron', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie, headers } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Niklas', password: 'adminpass' }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  return { server, call, cookie, getCtx };
}

const ANNA = 'https://www.linkedin.com/in/anna-reply';
const BO = 'https://www.linkedin.com/in/bo-svensson';
const CARL = 'https://www.linkedin.com/in/carl-berg';

test('contacted people stay in cool down until they reply, connect or are taken out – replies land in the inbox and can be answered', async () => {
  const { server, call, cookie, getCtx } = await startServer();
  try {
    const ctx = await getCtx(1);
    const { db } = ctx;
    const add = (url, name, mode) => db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
      VALUES ($1, $2, $1, 'mock-account', 'Niklas', $3, 'Hi there', 'sent', now() - interval '1 hour')`, [url, name, mode]);
    await add(ANNA, 'Anna Reply', 'invite');
    await add(BO, 'Bo Svensson', 'invite');
    await add(CARL, 'Carl Berg', 'message');

    let cd = (await call('/api/v3/cooldown', { cookie })).body;
    assert.equal(cd.counts.waiting, 3);
    assert.deepEqual(await ctx.inbox.excludedKeys([ANNA, BO, CARL, 'https://www.linkedin.com/in/someone-else']), new Set([ANNA, BO, CARL]));

    // Anna replies (the test client lets a URL with "reply" answer), Bo accepts the connection request.
    await ctx.linkup.inviteFor('mock-account', ANNA, 'Hi there');
    await db.run(`INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, baseline, detected_at)
      VALUES ('mock-account', 'Niklas', $1, 'Bo Svensson', false, now())`, [BO]);
    const synced = (await call('/api/v3/inbox/sync', { method: 'POST', cookie })).body;
    assert.equal(synced.replies, 1);
    await db.run("UPDATE inbox_threads SET last_inbound_at = now() - interval '1 minute'"); // the reply came a minute ago

    cd = (await call('/api/v3/cooldown', { cookie })).body;
    assert.deepEqual(cd.waiting.map((p) => p.name), ['Carl Berg']);
    assert.deepEqual(Object.fromEntries(cd.left.map((p) => [p.name, p.status])), { 'Anna Reply': 'replied', 'Bo Svensson': 'connected' });
    // Bo (a new contact now) may show up in the lists again; Anna is in a conversation in the inbox.
    assert.deepEqual(await ctx.inbox.excludedKeys([ANNA, BO, CARL]), new Set([ANNA, CARL]));

    // The inbox shows Anna's reply.
    const inbox = (await call('/api/v3/inbox', { cookie })).body;
    assert.equal(inbox.threads.length, 1);
    assert.equal(inbox.counts.needs_reply, 1);
    const t = inbox.threads[0];
    assert.equal(t.name, 'Anna');
    assert.equal(t.last_from_me, false);
    assert.equal(t.outreach, true);
    const th = (await call(`/api/v3/inbox/${t.id}`, { cookie })).body;
    assert.equal(th.messages.length, 2);
    assert.equal(th.messages[1].fromMe, false);
    assert.match(th.messages[1].text, /Tell me more/);

    // A suggested reply is written from the conversation (test mode: canned text) – nothing is sent.
    const sug = await call(`/api/v3/inbox/${t.id}/suggest`, { cookie, body: {} });
    assert.equal(sug.status, 200, JSON.stringify(sug.body));
    assert.match(sug.body.text, /Hi Anna, thanks for getting back/);
    assert.match(sug.body.note, /waiting/);
    assert.equal((await call(`/api/v3/inbox/${t.id}`, { cookie })).body.queued.length, 0);
    assert.equal((await call('/api/v3/inbox/999999/suggest', { cookie, body: {} })).status, 404);
    // What it was based on is saved and can be opened (in its own window).
    const based = (await call(`/api/v3/suggestions/${sug.body.id}`, { cookie })).body;
    assert.equal(based.threadId, t.id);
    assert.equal(based.text, sug.body.text);
    assert.equal(based.research, null);
    const sec = Object.fromEntries(based.sections.map((x) => [x.key, x]));
    assert.match(sec.conversation.text, /Tell me more/);
    assert.match(sec.status.text, /Anna wrote last/);
    assert.equal(sec.research.text, '');
    assert.ok(Array.isArray(sec.context.docs));
    // A new web search about the company (test mode: finished at once), then a new suggestion that uses it.
    const rs = (await call(`/api/v3/suggestions/${sug.body.id}/research`, { cookie, body: {} })).body;
    assert.equal(rs.status, 'completed');
    assert.equal((await call(`/api/v3/suggestions/${sug.body.id}`, { cookie })).body.research.id, rs.id);
    const again = (await call(`/api/v3/suggestions/${sug.body.id}/again`, { cookie, body: {} })).body;
    assert.notEqual(again.id, sug.body.id);
    assert.equal(again.researched, true);
    assert.match(again.text, /opening an office in Oslo/);
    const based2 = (await call(`/api/v3/suggestions/${again.id}`, { cookie })).body;
    assert.equal(based2.sections.find((x) => x.key === 'research').researchId, rs.id);
    assert.equal((await call('/api/v3/suggestions/999999', { cookie })).status, 404);

    // Answering sends a message (the sending schedule is off = always open) and puts Anna back in cool down.
    assert.equal((await call(`/api/v3/inbox/${t.id}/reply`, { cookie, body: { text: '' } })).status, 400);
    const sent = (await call(`/api/v3/inbox/${t.id}/reply`, { cookie, body: { text: 'Happy to! Do you have 15 minutes on Tuesday?' } })).body;
    assert.equal(sent.scheduled, false);
    assert.equal(sent.message.status, 'sent');
    const after = (await call('/api/v3/inbox', { cookie })).body;
    assert.equal(after.threads[0].last_from_me, true);
    assert.equal(after.counts.needs_reply, 0);
    cd = (await call('/api/v3/cooldown', { cookie })).body;
    assert.deepEqual(cd.waiting.map((p) => p.name).sort(), ['Anna', 'Carl Berg']);

    // Carl is taken out of cool down by hand.
    assert.equal((await call('/api/v3/cooldown/release', { cookie, body: { key: 'https://www.linkedin.com/in/nobody' } })).status, 404);
    assert.equal((await call('/api/v3/cooldown/release', { cookie, body: { key: CARL } })).status, 200);
    cd = (await call('/api/v3/cooldown', { cookie })).body;
    assert.deepEqual(cd.waiting.map((p) => p.name), ['Anna']);
    assert.equal(cd.left.find((p) => p.name === 'Carl Berg').status, 'released');

    // Archive / back to the inbox.
    await call(`/api/v3/inbox/${t.id}/archive`, { cookie, body: { archived: true } });
    assert.equal((await call('/api/v3/inbox', { cookie })).body.threads.length, 0);
    assert.equal((await call('/api/v3/inbox?filter=archived', { cookie })).body.threads.length, 1);
  } finally {
    server.close();
  }
});

test('a reply is matched by name and account when LinkedIn gives another profile address', async () => {
  const { server, getCtx } = await startServer();
  try {
    const ctx = await getCtx(1);
    const idUrl = 'https://www.linkedin.com/in/ACoAAB12345';
    await ctx.db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
      VALUES ($1, 'Dana Öberg', $1, 'mock-account', 'Niklas', 'invite', 'Hi', 'sent', now() - interval '2 hours')`, [idUrl.toLowerCase()]);
    const linkup = { listInbox: async () => ({ conversations: [{ conversation_id: 'c1', participant: { name: 'Dana Oberg', profile_url: 'https://www.linkedin.com/in/dana-oberg' },
      last_message: { text: 'Thanks!', time: Date.now(), sender: { is_me: false } }, unread: 1 }], nextCursor: null, truncated: false }) };
    const { createInboxService } = require('../src/inbox');
    const inbox = createInboxService({ db: ctx.db, linkup, prospects: ctx.prospects, listAccounts: async () => [{ id: 'mock-account', name: 'Niklas' }], log: () => {} });
    const r = await inbox.sync();
    assert.equal(r.replies, 1);
    const cd = await inbox.cooldownList();
    assert.equal(cd.left[0].status, 'replied');
    assert.equal((await inbox.list()).threads.length, 1);
  } finally {
    server.close();
  }
});

test('cool down recognises a person whatever form their address has, and people from the older outreach flow', async () => {
  const { server, getCtx } = await startServer();
  try {
    const ctx = await getCtx(1);
    const { db } = ctx;
    // Written to from Profile viewers with the ID-based address, from Activity with a raw address with parameters.
    await db.run(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, sent_at)
      VALUES ('https://www.linkedin.com/in/ACoAAAbc', 'Eva Lund', 'https://www.linkedin.com/in/ACoAAAbc', 'mock-account', 'Niklas', 'invite', 'Hi', 'sent', now() - interval '1 day'),
             ('https://www.linkedin.com/in/frida-n/?minipro=1', 'Frida Nyström', 'https://www.linkedin.com/in/frida-n/?minipro=1', 'mock-account', 'Niklas', 'invite', 'Hi', 'sent', now() - interval '1 day')`);
    // The older flow: an invitation waiting to be accepted.
    const c = await db.get(`INSERT INTO contacts (first_name, last_name, linkedin_url) VALUES ('Gustav', 'Ek', 'https://www.linkedin.com/in/gustav-ek') RETURNING id`);
    await db.run(`INSERT INTO outreach (contact_id, message_text, status, invite_sent_at) VALUES ($1, 'Hello', 'waiting_for_accept', now() - interval '2 days')`, [c.id]);
    const out = await ctx.inbox.excludedKeys([
      { key: 'https://www.linkedin.com/in/eva-lund', name: 'Eva Lund' }, // same person, vanity address
      { key: 'https://www.linkedin.com/in/frida-n', name: 'Frida N.' },
      { key: 'https://www.linkedin.com/in/gustav-ek', name: 'Gustav Ek' },
      { key: 'https://www.linkedin.com/in/hanna', name: 'Hanna Berg' },
      { key: 'https://www.linkedin.com/in/eva2', name: 'Eva' }, // a first name alone never matches
    ]);
    assert.deepEqual([...out].sort(), ['https://www.linkedin.com/in/eva-lund', 'https://www.linkedin.com/in/frida-n', 'https://www.linkedin.com/in/gustav-ek']);
    const cd = await ctx.inbox.cooldownList();
    assert.deepEqual(cd.waiting.map((p) => p.name).sort(), ['Eva Lund', 'Frida Nyström', 'Gustav Ek']);
    await ctx.inbox.release('https://www.linkedin.com/in/gustav-ek');
    assert.equal((await ctx.inbox.cooldownList()).waiting.length, 2);

    // A list made earlier drops people who went into cool down afterwards (written to from another page).
    const list = await db.get(`INSERT INTO today_lists (source, candidate_count, provider) VALUES ('all', 2, 'mock') RETURNING id`);
    {
      await db.run(`INSERT INTO today_items (list_id, rank, person_key, name, headline, picture, company, profile_url, priority, why, approach, signals)
        VALUES ($1, 1, 'https://www.linkedin.com/in/eva-lund', 'Eva Lund', '', '', '', 'https://www.linkedin.com/in/eva-lund', 80, 'x', '', '[]'),
               ($1, 2, 'https://www.linkedin.com/in/hanna', 'Hanna Berg', '', '', '', 'https://www.linkedin.com/in/hanna', 70, 'y', '', '[]')`, [list.id]);
      const got = await ctx.today.get(list.id);
      assert.deepEqual(got.items.map((i) => i.name), ['Hanna Berg']);
    }
  } finally {
    server.close();
  }
});
