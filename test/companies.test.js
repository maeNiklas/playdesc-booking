const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createCompaniesService, parseCompanyInput, normalizeDomain, normalizeCompanyUrl, simplifyName } = require('../src/companies');

test('parses incoming companies with different field names', () => {
  assert.deepEqual(parseCompanyInput({ company_name: 'Acme AB', domain: 'https://www.Acme.se/kontakt', linkedin_url: 'https://se.linkedin.com/company/Acme/about/' }),
    { name: 'Acme AB', domain: 'acme.se', linkedinUrl: 'https://www.linkedin.com/company/acme', signal: null });
  assert.deepEqual(parseCompanyInput({ companyName: 'X', website: 'x.com' }), { name: 'X', domain: 'x.com', linkedinUrl: null, signal: null });
  assert.deepEqual(parseCompanyInput({ company: { name: 'Y', domain: 'y.io' } }), { name: 'Y', domain: 'y.io', linkedinUrl: null, signal: null });
  assert.deepEqual(parseCompanyInput({ url: 'https://www.linkedin.com/company/z' }), { name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/z', signal: null });
  assert.throws(() => parseCompanyInput({}), /at least one of company_name, domain or linkedin_url/);
  assert.throws(() => parseCompanyInput({ name: 'A', linkedin_url: 'https://www.linkedin.com/in/person' }), /must be a company page/);
  assert.equal(normalizeDomain('not a domain'), null);
  assert.equal(normalizeCompanyUrl('https://example.com/company/x'), null);
  assert.equal(simplifyName('Acme Sverige AB'), simplifyName('ACME'));
});

function fakeLinkup({ website = {}, people = {} } = {}) {
  const calls = [];
  return {
    calls,
    accountId: 'main',
    async searchCompanies(acc, keyword) {
      calls.push(['searchCompanies', keyword]);
      return [
        { company_name: 'Acme Holding', company_url: 'https://www.linkedin.com/company/acme-holding/' },
        { company_name: 'Acme AB', company_url: 'https://www.linkedin.com/company/acme/' },
      ];
    },
    async getCompany(acc, url) {
      calls.push(['getCompany', url]);
      return { name: url.includes('holding') ? 'Acme Holding' : 'Acme AB', websiteUrl: website[url] || null };
    },
    async searchPeopleFor(acc, params) {
      calls.push(['searchPeople', acc, params]);
      if (acc === 'broken') throw new Error('The session has expired');
      return (people[acc] || []).map((n) => ({ name: n, job_title: 'Manager', connection_level: '1st degree', profile_url: `https://www.linkedin.com/in/${n}` }));
    },
  };
}
const accounts = (...ids) => async () => ids.map((id) => ({ id, name: `Account ${id}` }));

test('verifies the company against the domain and finds first-degree connections on all accounts', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ website: { 'https://www.linkedin.com/company/acme/': 'https://www.acme.se' }, people: { a1: ['anna'], a2: ['bo', 'cia'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'a2'), log: () => {} });
  const r = await svc.receive({ name: 'Acme', domain: 'acme.se', linkedinUrl: null, signal: null });
  assert.equal(r.lookup.status, 'done');
  assert.equal(r.lookup.match_method, 'domain');
  assert.equal(r.lookup.company_url, 'https://www.linkedin.com/company/acme');
  assert.equal(r.lookup.match_count, 3);
  assert.deepEqual(r.matches.map((m) => [m.account_id, m.name]).sort(), [['a1', 'anna'], ['a2', 'bo'], ['a2', 'cia']]);
  const search = linkup.calls.filter((c) => c[0] === 'searchPeople');
  assert.equal(search.length, 2);
  assert.deepEqual(search[0][2], { company_url: 'https://www.linkedin.com/company/acme', network: 'F', count: 50 });
});

test('with a LinkedIn URL no company search is needed', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme', signal: null });
  assert.equal(r.lookup.match_method, 'linkedin_url');
  assert.ok(!linkup.calls.some((c) => c[0] === 'searchCompanies' || c[0] === 'getCompany'));
});

test('without a reliable company match, the company name is searched', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: 'Helt Annat Bolag', domain: 'annat.se', linkedinUrl: null, signal: null });
  assert.equal(r.lookup.match_method, 'company_name');
  assert.equal(r.lookup.company_url, null);
  assert.deepEqual(linkup.calls.find((c) => c[0] === 'searchPeople')[2], { company_name: 'Helt Annat Bolag', network: 'F', count: 50 });
  assert.equal(linkup.calls.filter((c) => c[0] === 'getCompany').length, 2, 'checks at most 3 candidates against the domain');
});

test('name match without domain, and an error on one account does not stop the others', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'broken'), log: () => {} });
  const r = await svc.receive({ name: 'Acme Sverige AB', domain: null, linkedinUrl: null, signal: null });
  assert.equal(r.lookup.match_method, 'name');
  assert.equal(r.lookup.status, 'done');
  assert.equal(r.matches.length, 1);
  assert.match(r.lookup.error, /Account broken: The session has expired/);
});

test('reuses results within a day but can be forced to search again', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const first = await svc.receive({ name: 'Acme', domain: 'acme.se', linkedinUrl: null, signal: null });
  const n = linkup.calls.length;
  const second = await svc.receive({ name: 'Acme AB', domain: 'acme.se', linkedinUrl: null, signal: null });
  assert.equal(second.reused, true);
  assert.equal(second.lookup.id, first.lookup.id);
  assert.equal(second.lookup.received_count, 2);
  assert.equal(linkup.calls.length, n);
  const forced = await svc.receive({ name: 'Acme', domain: 'acme.se', linkedinUrl: null }, { force: true });
  assert.notEqual(forced.lookup.id, first.lookup.id);
});

test('exact name match takes precedence over simplified', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: [] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: 'Acme AB', domain: null, linkedinUrl: null, signal: null });
  assert.equal(r.lookup.company_url, 'https://www.linkedin.com/company/acme');
});

test('list shows unique people and a name preview', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna', 'bo'], a2: ['anna', 'cia', 'dan'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'a2'), log: () => {} });
  await svc.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme', signal: null });
  const [row] = await svc.list();
  assert.equal(row.match_count, 5);
  assert.equal(row.people_count, 4);
  assert.deepEqual(row.preview, ['anna', 'bo', 'cia']);
});

test('signal: parsed from several field names, saved per company and kept as history', async () => {
  assert.equal(parseCompanyInput({ company_name: 'A', signal: '  Raised Series B\r\nHiring 5 reps  ' }).signal, 'Raised Series B\nHiring 5 reps');
  assert.equal(parseCompanyInput({ company_name: 'A', reason: 'New CTO' }).signal, 'New CTO');
  assert.equal(parseCompanyInput({ company: { name: 'A', notes: 'Expanding to Norway' } }).signal, 'Expanding to Norway');
  assert.equal(parseCompanyInput({ company_name: 'A' }).signal, null);
  assert.equal(parseCompanyInput({ company_name: 'A', signal: 'x'.repeat(20000) }).signal.length, 10000);

  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const input = { name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme' };
  const first = await svc.receive({ ...input, signal: 'Raised Series B' });
  assert.deepEqual(first.signals.map((s) => s.text), ['Raised Series B']);
  // Same company again within a day: the search is reused, but the new signal is saved
  const second = await svc.receive({ ...input, signal: 'Hiring a Head of Sales' });
  assert.equal(second.reused, true);
  assert.deepEqual(second.signals.map((s) => s.text), ['Hiring a Head of Sales', 'Raised Series B']);
  // An exact repeat of the latest signal is not duplicated
  await svc.receive({ ...input, signal: 'Hiring a Head of Sales' });
  // No signal: nothing added
  await svc.receive({ ...input, signal: null });
  const [row] = await svc.list();
  assert.equal(row.signal_count, 2);
  assert.equal(row.latest_signal, 'Hiring a Head of Sales');
  // Manually added signal
  await svc.addSignal(first.lookup.id, 'Met them at a fair', { source: 'manual', receivedBy: 'Niklas' });
  const detail = await svc.get(first.lookup.id);
  assert.equal(detail.signals[0].text, 'Met them at a fair');
  assert.equal(detail.signals[0].received_by, 'Niklas');
});
