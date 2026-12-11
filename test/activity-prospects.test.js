const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createProspectsService } = require('../src/prospects');

const accounts = [{ id: 'a1', name: 'Niklas' }, { id: 'a2', name: 'Lisa' }];
const KARIN = 'https://www.linkedin.com/in/karin';
const BO = 'https://www.linkedin.com/in/bo';

async function setup() {
  const db = await openDb();
  const calls = [];
  const linkup = {
    async checkConnectionFor(acc, url) { calls.push(['check', acc, url]); return { status: 'not_connected' }; },
    async sendMessageFor(acc, url, text) { calls.push(['send', acc, url, text]); },
    async inviteFor(acc, url, note) { calls.push(['invite', acc, url, note]); },
  };
  const prompts = [];
  const ai = {
    async config() { return { language: 'auto' }; },
    async generateJSON({ system, prompt, name }) {
      prompts.push({ system, prompt, name });
      if (name === 'activity_scores') {
        const n = (prompt.match(/^\[\d+\]$/gm) || []).length;
        return { data: { people: Array.from({ length: n }, (_, i) => ({ id: i + 1, score: /outbound/i.test(prompt.split(/^\[\d+\]$/m)[i + 1]) ? 86 : 12, reason: 'r', angle: 'a' })) }, provider: 'claude', model: 'm' };
      }
      return { data: { text: 'Hi Karin, saw your post about outbound.' }, provider: 'claude', model: 'm' };
    },
  };
  const svc = createProspectsService({ db, linkup, ai, listAccounts: async () => accounts, log: () => {} });
  await svc.saveDoc({ name: 'offer.md', content: 'We sell outbound software' }, 'N');
  await db.run("INSERT INTO watched_contacts (profile_url, name, headline) VALUES ($1, 'Karin Ström', 'CEO, Acme'), ($2, 'Bo Ek', 'Office manager')", [KARIN, BO]);
  const add = (key, url, type, text, extra = {}) => db.get(
    `INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text, post_text, occurred_at)
     VALUES ($1, $2, 'watch', $3, $4, $5, $6, $7) RETURNING id`,
    [key, type, url === KARIN ? 'Karin Ström' : 'Bo Ek', url, text, extra.postText || null, extra.at || new Date()]);
  const p1 = await add('p1', KARIN, 'post', 'We are struggling to scale outbound – any tips?');
  const p2 = await add('p2', BO, 'post', 'Great lunch today!');
  await add('old', KARIN, 'post', 'Outbound outbound', { at: new Date(Date.now() - 90 * 86400e3) });
  // Not watched: must be ignored
  await db.run("INSERT INTO linkedin_activities (activity_key, type, source, actor_name, actor_profile_url, text) VALUES ('x', 'post', 'feed', 'Someone', 'https://www.linkedin.com/in/someone', 'outbound')");
  // Karin is a first-degree connection of Lisa (a2)
  await db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name) VALUES ('a2', 'Lisa', $1, 'Karin Ström')", [KARIN]);
  return { db, svc, calls, prompts, p1: p1.id, p2: p2.id };
}

test('recent activities of watched contacts are scored against the context and listed', async () => {
  const { svc, prompts, p1 } = await setup();
  assert.equal(await svc.pendingActivityCount(), 2);
  const r = await svc.scoreActivities();
  assert.equal(r.scored, 2);
  assert.equal(r.remaining, 0);
  assert.match(prompts[0].system, /We sell outbound software/);
  assert.doesNotMatch(prompts[0].prompt, /Someone/);
  assert.equal((await svc.scoreActivities()).scored, 0, 'nothing is scored twice');

  const list = await svc.activityList({ level: 7 });
  assert.equal(list.people.length, 1);
  assert.equal(list.watched, 2);
  const karin = list.people[0];
  assert.equal(karin.name, 'Karin Ström');
  assert.equal(karin.activities[0].id, p1);
  assert.equal(karin.activities[0].what, 'wrote a post');
  assert.deepEqual(karin.accounts, [{ id: 'a2', name: 'Lisa' }]);
  assert.equal((await svc.activityList({ level: 2 })).people.length, 2);

  await svc.dismissActivity(p1);
  assert.equal((await svc.activityList({ level: 7 })).people.length, 0);
});

test('a message about the activity is written from a connected account and sent', async () => {
  const { svc, calls, prompts, p1 } = await setup();
  await svc.scoreActivities();
  const draft = await svc.generateForActivity({ activityId: p1, senderAccountId: null, user: 'Niklas' });
  assert.equal(draft.mode, 'message');
  assert.equal(draft.sender_account_id, 'a2');
  assert.equal(draft.activity_id, p1);
  assert.match(prompts.at(-1).prompt, /struggling to scale outbound/);
  assert.equal(calls.length, 0, 'no connection check needed when already connected');
  const listed = await svc.activityList({ level: 7 });
  assert.equal(listed.people[0].draft.id, draft.id);

  const sent = await svc.send(draft.id, { text: 'Hi Karin!', user: 'Niklas' });
  assert.equal(sent.status, 'sent');
  assert.deepEqual(calls.at(-1), ['send', 'a2', KARIN, 'Hi Karin!']);
  assert.equal((await svc.activityList({ level: 7 })).people[0].sent.id, draft.id);
});

test('a connection request is written when the sender is not connected', async () => {
  const { svc, calls, p1 } = await setup();
  const draft = await svc.generateForActivity({ activityId: p1, senderAccountId: 'a1', user: 'Niklas' });
  assert.equal(draft.mode, 'invite');
  assert.deepEqual(calls[0], ['check', 'a1', KARIN]);
  assert.ok(draft.text.length <= 200);
  await svc.send(draft.id, { user: 'Niklas' });
  assert.equal(calls.at(-1)[0], 'invite');
});

test('match level: 1 shows all activity (even unscored), 10 only very clear matches', async () => {
  const { svc, p1, p2 } = await setup();
  assert.equal(await svc.getActivityLevel(), 6, 'default level');
  let all = await svc.activityList({ level: 1 });
  assert.equal(all.people.length, 2, 'unscored activity counts at level 1');
  assert.equal(all.people[0].activities[0].score, null);
  assert.equal((await svc.activityList({ level: 2 })).people.length, 0, 'unscored activity is hidden above level 1');
  await svc.scoreActivities(); // p1 scores 86, p2 12
  assert.equal((await svc.activityList({ level: 2 })).people.length, 2);
  assert.equal((await svc.activityList({ level: 9 })).people.length, 1);
  assert.equal((await svc.activityList({ level: 10 })).people.length, 0);
  await assert.rejects(svc.setActivityLevel(11), /1 to 10/);
  await svc.setActivityLevel(1);
  all = await svc.activityList();
  assert.equal(all.level, 1);
  assert.equal(all.people.length, 2);
  await svc.dismissActivity(p2);
  assert.deepEqual((await svc.activityList()).people.map((p) => p.activities[0].id), [p1]);
});
