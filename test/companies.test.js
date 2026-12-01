const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createCompaniesService, parseCompanyInput, normalizeDomain, normalizeCompanyUrl, simplifyName } = require('../src/companies');

test('parses incoming companies with different field names', () => {
  assert.deepEqual(parseCompanyInput({ company_name: 'Acme AB', domain: 'https://www.Acme.se/kontakt', linkedin_url: 'https://se.linkedin.com/company/Acme/about/' }),
    { name: 'Acme AB', domain: 'acme.se', linkedinUrl: 'https://www.linkedin.com/company/acme' });
  assert.deepEqual(parseCompanyInput({ companyName: 'X', website: 'x.com' }), { name: 'X', domain: 'x.com', linkedinUrl: null });
  assert.deepEqual(parseCompanyInput({ company: { name: 'Y', domain: 'y.io' } }), { name: 'Y', domain: 'y.io', linkedinUrl: null });
  assert.deepEqual(parseCompanyInput({ url: 'https://www.linkedin.com/company/z' }), { name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/z' });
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
  const r = await svc.receive({ name: 'Acme', domain: 'acme.se', linkedinUrl: null });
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
  const r = await svc.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme' });
  assert.equal(r.lookup.match_method, 'linkedin_url');
  assert.ok(!linkup.calls.some((c) => c[0] === 'searchCompanies' || c[0] === 'getCompany'));
});

test('without a reliable company match, the company name is searched', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: 'Helt Annat Bolag', domain: 'annat.se', linkedinUrl: null });
  assert.equal(r.lookup.match_method, 'company_name');
  assert.equal(r.lookup.company_url, null);
  assert.deepEqual(linkup.calls.find((c) => c[0] === 'searchPeople')[2], { company_name: 'Helt Annat Bolag', network: 'F', count: 50 });
  assert.equal(linkup.calls.filter((c) => c[0] === 'getCompany').length, 2, 'checks at most 3 candidates against the domain');
});

test('name match without domain, and an error on one account does not stop the others', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'broken'), log: () => {} });
  const r = await svc.receive({ name: 'Acme Sverige AB', domain: null, linkedinUrl: null });
  assert.equal(r.lookup.match_method, 'name');
  assert.equal(r.lookup.status, 'done');
  assert.equal(r.matches.length, 1);
  assert.match(r.lookup.error, /Account broken: The session has expired/);
});

test('reuses results within a day but can be forced to search again', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const first = await svc.receive({ name: 'Acme', domain: 'acme.se', linkedinUrl: null });
  const n = linkup.calls.length;
  const second = await svc.receive({ name: 'Acme AB', domain: 'acme.se', linkedinUrl: null });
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
  const r = await svc.receive({ name: 'Acme AB', domain: null, linkedinUrl: null });
  assert.equal(r.lookup.company_url, 'https://www.linkedin.com/company/acme');
});

test('list shows unique people and a name preview', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna', 'bo'], a2: ['anna', 'cia', 'dan'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'a2'), log: () => {} });
  await svc.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme' });
  const [row] = await svc.list();
  assert.equal(row.match_count, 5);
  assert.equal(row.people_count, 4);
  assert.deepEqual(row.preview, ['anna', 'bo', 'cia']);
});
