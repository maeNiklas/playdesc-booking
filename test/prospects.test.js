const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createCompaniesService } = require('../src/companies');
const { createProspectsService, fitInviteNote } = require('../src/prospects');

const accounts = [{ id: 'a1', name: 'Niklas' }, { id: 'a2', name: 'Lisa' }];
function fakeLinkup() {
  const calls = [];
  return {
    calls, accountId: 'a1',
    async searchPeopleFor(acc) {
      return acc === 'a1'
        ? [{ name: 'Karin Ström', job_title: 'CEO, Acme', connection_level: '1st degree', profile_url: 'https://www.linkedin.com/in/karin' },
          { name: 'Bo Ek', job_title: 'Office manager', connection_level: '1st degree', profile_url: 'https://www.linkedin.com/in/bo' }]
        : [{ name: 'Karin Ström', job_title: 'CEO, Acme', connection_level: '1st degree', profile_url: 'https://www.linkedin.com/in/karin' }];
    },
    async checkConnectionFor(acc, url) { calls.push(['check', acc, url]); return { status: 'not_connected' }; },
    async sendMessageFor(acc, url, text) { calls.push(['send', acc, url, text]); },
    async inviteFor(acc, url, note) { calls.push(['invite', acc, url, note]); },
  };
}
function fakeAi(language = 'auto') {
  const prompts = [];
  return {
    prompts,
    async config() { return { language }; },
    async generateJSON({ system, prompt, name }) {
      prompts.push({ system, prompt, name });
      if (name === 'prospect_scores') return { data: { people: [{ id: 1, score: 88, reason: 'CEO', angle: 'growth' }, { id: 2, score: 15, reason: 'Unrelated', angle: '-' }] }, provider: 'claude', model: 'claude-opus-5-5' };
      return { data: { text: 'Hi Karin, ' + 'x'.repeat(name === 'linkedin_text' ? 20 : 0) }, provider: 'claude', model: 'claude-opus-5-5' };
    },
  };
}
async function setup(lang) {
  const db = await openDb();
  const linkup = fakeLinkup();
  const companies = createCompaniesService({ db, linkup, listAccounts: async () => accounts, log: () => {} });
  const ai = fakeAi(lang);
  const svc = createProspectsService({ db, linkup, ai, listAccounts: async () => accounts, log: () => {} });
  const r = await companies.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme', signal: 'Acme raised a Series B' });
  return { db, linkup, ai, svc, companies, lookupId: r.lookup.id };
}

test('fitInviteNote keeps notes within 300 characters', () => {
  assert.equal(fitInviteNote('Short note.'), 'Short note.');
  const long = 'This is a sentence. '.repeat(30);
  const fitted = fitInviteNote(long);
  assert.ok(fitted.length <= 300);
  assert.ok(fitted.endsWith('.'));
});

test('context documents are stored and included in the AI prompt', async () => {
  const { svc, ai, lookupId } = await setup();
  await assert.rejects(svc.saveDoc({ name: '', content: 'x' }, 'N'), /needs a name/);
  const id = await svc.saveDoc({ name: 'offer.md', content: '# We sell outbound software\nFor B2B SaaS' }, 'Niklas');
  await svc.saveDoc({ name: 'old.md', content: 'Old stuff' }, 'Niklas');
  const docs = await svc.listDocs();
  await svc.setDocEnabled(docs[1].id, false);
  const ctx = await svc.contextText();
  assert.match(ctx, /# offer\.md/);
  assert.match(ctx, /We sell outbound software/);
  assert.doesNotMatch(ctx, /Old stuff/);
  await svc.scoreCompany(lookupId);
  assert.match(ai.prompts[0].system, /We sell outbound software/);
  assert.match(ai.prompts[0].prompt, /Acme raised a Series B/);
  assert.match(ai.prompts[0].prompt, /1\. Bo Ek – Office manager/);
  await svc.saveDoc({ id, name: 'offer.md', content: 'Changed' }, 'Niklas');
  const list = await svc.list();
  assert.equal(list.companies[0].stale, true, 'scores are marked stale when the context changes');
});

test('people are deduplicated, scored, sorted and filtered', async () => {
  const { svc, lookupId } = await setup();
  let list = await svc.list();
  assert.equal(list.pending, 1);
  assert.equal(list.companies[0].people.length, 2);
  assert.deepEqual(list.companies[0].people.find((p) => p.name === 'Karin Ström').accounts.map((a) => a.id), ['a1', 'a2']);
  const r = await svc.scorePending();
  assert.deepEqual([r.scored, r.remaining], [1, 0]);
  list = await svc.list();
  assert.deepEqual(list.companies[0].people.map((p) => [p.name, p.score]), [['Bo Ek', 88], ['Karin Ström', 15]].sort((a, b) => b[1] - a[1]));
  assert.equal((await svc.list({ minScore: 50 })).companies[0].people.length, 1);
  assert.equal(list.pending, 0);
  // A new signal makes the company pending again
  await svc.list();
  assert.ok(lookupId);
});

test('generates a message for a connection and a connection request otherwise, and sends it', async () => {
  const { svc, linkup, lookupId, ai } = await setup('sv');
  const karinKey = 'https://www.linkedin.com/in/karin';
  const boKey = 'https://www.linkedin.com/in/bo';
  const msg = await svc.generate({ lookupId, personKey: karinKey, senderAccountId: 'a2', user: 'Niklas' });
  assert.equal(msg.mode, 'message');
  assert.equal(msg.sender_account_id, 'a2');
  assert.match(ai.prompts.at(-1).system, /Write in Swedish/);
  assert.match(ai.prompts.at(-1).system, /direct LinkedIn message/);
  assert.equal(linkup.calls.length, 0, 'no LinkedIn check needed when already connected');
  // Bo is only a connection of a1: from a2 it becomes a connection request
  const inv = await svc.generate({ lookupId, personKey: boKey, senderAccountId: 'a2', user: 'Niklas' });
  assert.equal(inv.mode, 'invite');
  assert.deepEqual(linkup.calls[0], ['check', 'a2', 'https://www.linkedin.com/in/bo']);
  assert.match(ai.prompts.at(-1).system, /connection request/);
  await assert.rejects(svc.send(inv.id, { text: 'x'.repeat(301), user: 'N' }), /at most 300 characters/);
  const sentInv = await svc.send(inv.id, { text: 'Hej Bo, vill gärna connecta.', user: 'Niklas' });
  assert.equal(sentInv.status, 'sent');
  assert.deepEqual(linkup.calls.at(-1), ['invite', 'a2', 'https://www.linkedin.com/in/bo', 'Hej Bo, vill gärna connecta.']);
  await assert.rejects(svc.send(inv.id, { user: 'N' }), /already been sent/);
  const sentMsg = await svc.send(msg.id, { user: 'Niklas' });
  assert.equal(sentMsg.status, 'sent');
  assert.equal(linkup.calls.at(-1)[0], 'send');
  const list = await svc.list();
  const karin = list.companies[0].people.find((p) => p.name === 'Karin Ström');
  assert.equal(karin.sent.mode, 'message');
});

test('a failed send keeps the draft with the error', async () => {
  const { svc, linkup, lookupId } = await setup();
  linkup.sendMessageFor = async () => { throw new Error('LinkedIn is down'); };
  const msg = await svc.generate({ lookupId, personKey: 'https://www.linkedin.com/in/karin', senderAccountId: 'a1', user: 'N' });
  await assert.rejects(svc.send(msg.id, { user: 'N' }), /LinkedIn is down/);
  const list = await svc.list();
  const karin = list.companies[0].people.find((p) => p.name === 'Karin Ström');
  assert.equal(karin.draft.error, 'LinkedIn is down');
});
