const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createCompaniesService, parseCompanyInput, normalizeDomain, normalizeCompanyUrl, simplifyName } = require('../src/companies');

test('tolkar inkommande företag med olika fältnamn', () => {
  assert.deepEqual(parseCompanyInput({ company_name: 'Acme AB', domain: 'https://www.Acme.se/kontakt', linkedin_url: 'https://se.linkedin.com/company/Acme/about/' }),
    { name: 'Acme AB', domain: 'acme.se', linkedinUrl: 'https://www.linkedin.com/company/acme' });
  assert.deepEqual(parseCompanyInput({ companyName: 'X', website: 'x.com' }), { name: 'X', domain: 'x.com', linkedinUrl: null });
  assert.deepEqual(parseCompanyInput({ company: { name: 'Y', domain: 'y.io' } }), { name: 'Y', domain: 'y.io', linkedinUrl: null });
  assert.deepEqual(parseCompanyInput({ url: 'https://www.linkedin.com/company/z' }), { name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/z' });
  assert.throws(() => parseCompanyInput({}), /minst ett/);
  assert.throws(() => parseCompanyInput({ name: 'A', linkedin_url: 'https://www.linkedin.com/in/person' }), /företagssida/);
  assert.equal(normalizeDomain('inte en domän'), null);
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
      if (acc === 'trasig') throw new Error('Sessionen har gått ut');
      return (people[acc] || []).map((n) => ({ name: n, job_title: 'Chef', connection_level: '1st degree', profile_url: `https://www.linkedin.com/in/${n}` }));
    },
  };
}
const accounts = (...ids) => async () => ids.map((id) => ({ id, name: `Konto ${id}` }));

test('verifierar företaget mot domänen och söker förstagradskontakter på alla konton', async () => {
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

test('med LinkedIn-adress behövs ingen företagssökning', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: null, domain: null, linkedinUrl: 'https://www.linkedin.com/company/acme' });
  assert.equal(r.lookup.match_method, 'linkedin_url');
  assert.ok(!linkup.calls.some((c) => c[0] === 'searchCompanies' || c[0] === 'getCompany'));
});

test('utan säker företagsträff söks på företagsnamnet', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: 'Helt Annat Bolag', domain: 'annat.se', linkedinUrl: null });
  assert.equal(r.lookup.match_method, 'company_name');
  assert.equal(r.lookup.company_url, null);
  assert.deepEqual(linkup.calls.find((c) => c[0] === 'searchPeople')[2], { company_name: 'Helt Annat Bolag', network: 'F', count: 50 });
  assert.equal(linkup.calls.filter((c) => c[0] === 'getCompany').length, 2, 'kontrollerar högst 3 kandidater mot domänen');
});

test('namnträff utan domän, och fel på ett konto stoppar inte de andra', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: ['anna'] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1', 'trasig'), log: () => {} });
  const r = await svc.receive({ name: 'Acme Sverige AB', domain: null, linkedinUrl: null });
  assert.equal(r.lookup.match_method, 'name');
  assert.equal(r.lookup.status, 'done');
  assert.equal(r.matches.length, 1);
  assert.match(r.lookup.error, /Konto trasig: Sessionen har gått ut/);
});

test('återanvänder resultat inom ett dygn men kan tvingas att söka igen', async () => {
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

test('exakt namnträff går före förenklad', async () => {
  const db = await openDb();
  const linkup = fakeLinkup({ people: { a1: [] } });
  const svc = createCompaniesService({ db, linkup, listAccounts: accounts('a1'), log: () => {} });
  const r = await svc.receive({ name: 'Acme AB', domain: null, linkedinUrl: null });
  assert.equal(r.lookup.company_url, 'https://www.linkedin.com/company/acme');
});
