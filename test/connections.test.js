const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createConnectionsService } = require('../src/connections');
const { createLinkupClient } = require('../src/linkup');

function fakeLinkup(lists) {
  const calls = [];
  return {
    calls,
    async listAccounts() {
      return { items: [
        { account_id: 'a1', account_name: 'Niklas', platform: 'linkedin', status: 'connected' },
        { account_id: 'a2', account_name: 'Disconnected', platform: 'linkedin', status: 'disconnected' },
        { account_id: 'e1', account_name: 'Mail', platform: 'email', status: 'connected' },
      ] };
    },
    async listConnections(id, { count, offset }) {
      calls.push([id, offset]);
      const list = lists[id];
      return { connections: list.slice(offset, offset + count), hasMore: offset + count < list.length };
    },
  };
}
const person = (slug, name = slug) => ({ name, job_title: 'T', profile_url: `https://www.linkedin.com/in/${slug}/` });

test('the first sync becomes the baseline, after that only new contacts are shown', async () => {
  const db = await openDb();
  const lists = { a1: [person('anna'), person('bo')] };
  const linkup = fakeLinkup(lists);
  const svc = createConnectionsService({ db, linkup, log: () => {} });

  let r = await svc.syncAll();
  assert.equal(r.length, 1, 'bara anslutna LinkedIn-konton');
  assert.deepEqual([r[0].added, r[0].baseline], [0, 2]);
  assert.equal((await svc.timeline()).items.length, 0);

  lists.a1.unshift(person('cecilia', 'Cecilia Lund'), person('david'));
  r = await svc.syncAll();
  assert.equal(r[0].added, 2);
  const tl = await svc.timeline();
  assert.deepEqual(tl.items.map((i) => i.name).sort(), ['Cecilia Lund', 'david']);
  assert.equal(tl.items[0].profile_url.startsWith('https://www.linkedin.com/in/'), true);
  assert.equal(tl.accounts[0].baseline_count, 2);
  assert.equal(tl.accounts[0].new_count, 2);

  // Nothing new: no duplicates
  r = await svc.syncAll();
  assert.equal(r[0].added, 0);
});

test('stops fetching pages when it reaches a known contact', async () => {
  const db = await openDb();
  const old = Array.from({ length: 250 }, (_, i) => person(`p${i}`));
  const lists = { a1: old };
  const linkup = fakeLinkup(lists);
  const svc = createConnectionsService({ db, linkup, log: () => {} });
  await svc.syncAll(); // baseline: only the first page (100)
  assert.deepEqual(linkup.calls, [['a1', 0]]);
  lists.a1 = [...Array.from({ length: 120 }, (_, i) => person(`ny${i}`)), ...old];
  linkup.calls.length = 0;
  const r = await svc.syncAll();
  assert.equal(r[0].added, 120);
  assert.deepEqual(linkup.calls, [['a1', 0], ['a1', 100]]);
});

test('webhook records accepted requests right away, without duplicates', async () => {
  const db = await openDb();
  const svc = createConnectionsService({ db, linkup: fakeLinkup({ a1: [] }), log: () => {} });
  assert.equal(await svc.recordAccepted('a1', 'Niklas', [person('eva', 'Eva Berg')]), 1);
  assert.equal(await svc.recordAccepted('a1', 'Niklas', [{ ...person('eva'), profile_url: 'https://se.linkedin.com/in/Eva' }]), 0);
  const tl = await svc.timeline();
  assert.equal(tl.items.length, 1);
  assert.equal(tl.items[0].source, 'webhook');
});

test('an error for one account is saved and does not stop the others', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({});
  linkup.listConnections = async () => { throw new Error('The LinkedIn session has expired'); };
  const svc = createConnectionsService({ db, linkup, log: () => {} });
  const r = await svc.syncAll();
  assert.match(r[0].error, /session has expired/);
  assert.match((await svc.timeline()).accounts[0].last_error, /session has expired/);
});

test('the client fetches connections for any account', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { connections: [person('x')], pagination: { has_more: true }, total_available_results: 900 } }) };
  };
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  const r = await c.listConnections('other', { count: 100, offset: 200 });
  assert.equal(sent[0].url, 'https://api.linkupapi.com/v2/network');
  assert.deepEqual(sent[0].body, { account_id: 'other', action: 'list_connections', params: { count: 100, offset: 200 } });
  assert.equal(r.hasMore, true);
  assert.equal(r.total, 900);
});

test('the whole network is stored from the cache (as baseline), resuming across calls', async () => {
  const db = await openDb();
  const big = Array.from({ length: 2500 }, (_, i) => person(`p${i}`));
  const linkup = fakeLinkup({ a1: big });
  const svc = createConnectionsService({ db, linkup, log: () => {} });
  await svc.syncAll(); // first ordinary sync: only the newest 100
  assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM linkedin_connections')).n, 100);

  let r = await svc.fullSyncAll({ timeBudgetMs: 0 }); // budget ends after one page
  assert.equal(r.done, false);
  r = await svc.fullSyncAll({ timeBudgetMs: 0 });
  r = await svc.fullSyncAll({ timeBudgetMs: 0 });
  assert.equal(r.done, true);
  assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM linkedin_connections')).n, 2500);
  assert.equal((await svc.timeline()).items.length, 0, 'the old network never shows up as new contacts');
  assert.deepEqual((await svc.fullSyncAll()).results, [], 'not repeated within a day');
  assert.ok(linkup.calls.some(([, off]) => off === 2000));
});
