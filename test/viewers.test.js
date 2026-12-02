const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createViewersService } = require('../src/viewers');

const accounts = [{ id: 'a1', name: 'Niklas' }, { id: 'a2', name: 'Lisa' }];
async function setup() {
  const db = await openDb();
  const calls = [];
  const linkup = {
    async getViewers(acc) {
      calls.push(['viewers', acc]);
      return acc === 'a1' ? [
        { title: 'Sara Lind  ', profile_url: 'https://www.linkedin.com/in/ACoAASara', cta_action: 'Profile' },
        { title: 'Bo Ek', profile_url: 'https://www.linkedin.com/in/ACoAABo', cta_action: 'Profile' },
        { title: 'Someone at Acme', profile_url: null, cta_action: 'Search' },
      ] : [];
    },
    async getProfile(acc, url) {
      calls.push(['profile', acc, url]);
      if (/Bo/.test(url)) throw new Error('Profile unavailable');
      return { first_name: 'Sara', last_name: 'Lind', profile_url: 'https://www.linkedin.com/in/sara-lind/', headline: 'CEO at Nordbyte', location: 'Stockholm', industry: 'Software',
        experience: [{ title: 'Board member', company: 'Old AB', start_date: '2015', end_date: '2019' }, { title: 'CEO', company: 'Nordbyte', start_date: '2020', end_date: '' }], relationship: '1st degree' };
    },
    async checkConnectionFor(acc, url) { calls.push(['check', acc, url]); return { status: 'not_connected' }; },
  };
  const prompts = [];
  const ai = {
    async config() { return { language: 'auto' }; },
    async generateJSON({ system, prompt, name }) {
      prompts.push({ system, prompt, name });
      if (name === 'viewer_scores') return { data: { people: [{ id: 1, score: 85, reason: 'CEO', angle: 'growth' }, { id: 2, score: 10, reason: 'Unknown', angle: '-' }] }, provider: 'claude', model: 'm' };
      return { data: { text: 'Hi Sara, thanks for stopping by my profile.' }, provider: 'claude', model: 'm' };
    },
  };
  const svc = createViewersService({ db, linkup, ai, contextText: async () => 'We sell outbound software', listAccounts: async () => accounts, log: () => {} });
  return { db, svc, calls, prompts };
}

test('profile viewers are fetched, enriched, scored against the context and listed', async () => {
  const { svc, calls, prompts } = await setup();
  const r = await svc.syncAll();
  assert.deepEqual(r.map((x) => [x.accountId, x.added, x.anonymous]), [['a1', 2, 1], ['a2', 0, 0]]);
  assert.equal((await svc.syncAll()).length, 2, 'syncing again is fine');
  assert.equal((await svc.syncAll({ ifStale: true })).length, 0, 'skipped when recently synced');
  assert.equal(await svc.pendingCount(), 2);

  const s = await svc.scorePending();
  assert.equal(s.scored, 2);
  assert.equal(s.remaining, 0);
  assert.match(prompts[0].system, /We sell outbound software/);
  assert.match(prompts[0].prompt, /Current role: CEO at Nordbyte/);

  const all = await svc.list({ minScore: 0 });
  assert.equal(all.people.length, 2);
  const sara = all.people[0];
  assert.equal(sara.name, 'Sara Lind');
  assert.equal(sara.profile_url, 'https://www.linkedin.com/in/sara-lind');
  assert.equal(sara.score, 85);
  assert.deepEqual(sara.accounts, [{ id: 'a1', name: 'Niklas' }], '1st degree to the viewed account');
  assert.equal((await svc.list({ minScore: 60 })).people.length, 1);
  assert.ok(calls.some((c) => c[0] === 'profile'));

  await svc.dismiss(all.people[1].id);
  assert.equal((await svc.list({ minScore: 0 })).people.length, 1);
});

test('a message is written to a connected viewer, a connection request otherwise', async () => {
  const { svc, calls, prompts } = await setup();
  await svc.syncAll();
  await svc.scorePending();
  const [sara] = (await svc.list()).people;
  const msg = await svc.generate({ viewerId: sara.id, user: 'Niklas' });
  assert.equal(msg.mode, 'message');
  assert.equal(msg.sender_account_id, 'a1');
  assert.match(prompts.at(-1).system, /viewed the sender's LinkedIn profile/);
  assert.equal((await svc.list()).people[0].draft.id, msg.id);

  const inv = await svc.generate({ viewerId: sara.id, senderAccountId: 'a2', user: 'Niklas' });
  assert.equal(inv.mode, 'invite');
  assert.match(prompts.at(-1).system, /Do not mention profile views/);
  assert.deepEqual(calls.at(-1), ['check', 'a2', 'https://www.linkedin.com/in/sara-lind']);
});
