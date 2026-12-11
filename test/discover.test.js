const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');
const { createWebsiteReader, normalizeSiteUrl, isPrivateIp, htmlToText } = require('../src/website');

const SITE = {
  'https://acme.se/': '<html><head><title>Acme – sales analytics</title><meta name="description" content="Acme helps B2B sales teams forecast revenue."></head><body><nav><a href="/about">About</a><a href="/pricing">Pricing</a><a href="/blog/post-1">Blog</a><a href="https://other.com/about">x</a></nav><h1>Forecast revenue you can trust</h1><p>Acme connects to your CRM and predicts which deals close. Built for sales leaders at SaaS companies in the Nordics.</p><script>var x = 1;</script></body></html>',
  'https://acme.se/about': `<html><body><h1>About Acme</h1><p>${'We are a Stockholm team of 20 helping revenue leaders. '.repeat(8)}</p></body></html>`,
  'https://acme.se/pricing': `<html><body><h1>Pricing</h1><p>${'From 990 EUR per month for up to 20 sellers. '.repeat(8)}</p></body></html>`,
};
function fakeSite() {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url === 'https://acme.se/') return new Response(SITE[url], { status: 200, headers: { 'content-type': 'text/html' } });
    if (url === 'http://acme.se/') return new Response('', { status: 301, headers: { location: 'https://acme.se/' } });
    if (SITE[url]) return new Response(SITE[url], { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    return new Response('nope', { status: 404 });
  };
  const lookup = async (host) => (host === 'internal.acme.se' ? [{ address: '10.0.0.5' }] : [{ address: '93.184.216.34' }]);
  return { reader: createWebsiteReader({ fetchImpl, lookup, log: () => {} }), fetched };
}

async function startServer(opts = {}) {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }), ...opts });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
  };
  const login = async () => (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
  return { server, call, login, getCtx };
}

test('website addresses: only public http(s), text extraction', async () => {
  assert.equal(normalizeSiteUrl('acme.se').toString(), 'https://acme.se/');
  assert.throws(() => normalizeSiteUrl('localhost:3000'), /public website/);
  assert.throws(() => normalizeSiteUrl('ftp://acme.se'), /public website|https/);
  assert.throws(() => normalizeSiteUrl(''), /Enter your website/);
  assert.ok(isPrivateIp('10.1.2.3') && isPrivateIp('192.168.0.1') && isPrivateIp('127.0.0.1') && isPrivateIp('169.254.169.254') && isPrivateIp('::1') && isPrivateIp('::ffff:10.0.0.1'));
  assert.ok(!isPrivateIp('93.184.216.34'));
  assert.equal(htmlToText('<p>Hi&nbsp;<b>there</b></p><script>bad()</script><p>Two</p>'), 'Hi there\nTwo');
  const { reader } = fakeSite();
  await assert.rejects(reader.read('internal.acme.se'), /public website/);
});

test('"Understand our offering" reads the site and adds a Context document', async () => {
  const { reader, fetched } = fakeSite();
  const { server, call, login } = await startServer({ websiteReader: reader });
  try {
    const cookie = await login();
    const r = await call('/api/v2/context/website', { cookie, body: { url: 'http://acme.se' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pages, 3); // home, about, pricing – not the blog or another site
    assert.ok(!fetched.some((u) => /blog|other\.com/.test(u)));
    const doc = r.body.docs.find((d) => d.id === r.body.id);
    assert.match(doc.name, /from acme\.se/);
    assert.equal(doc.enabled, true);
    const full = (await call('/api/v2/context', { cookie })).body.docs.find((d) => d.id === r.body.id);
    assert.match(full.content || '', /Pages read/);
    assert.equal((await call('/api/v2/context/website', { cookie, body: { url: 'localhost' } })).status, 400);
  } finally { server.close(); }
});

test('find new people: criteria from the Context, LinkedIn search, already-connected people left out', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const cookie = await login();
    // No Context yet: suggesting criteria says so.
    assert.equal((await call('/api/v3/discover/criteria/suggest', { cookie, body: {} })).status, 400);
    await call('/api/v2/context', { cookie, body: { name: 'Offer', content: 'We sell sales analytics to B2B SaaS companies in Sweden.' } });
    const s = await call('/api/v3/discover/criteria/suggest', { cookie, body: {} });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.deepEqual(s.body.criteria.titles, ['Head of Sales', 'CEO']);
    assert.equal((await call('/api/v3/discover/criteria', { cookie })).body.criteria.network, 'S');

    // Someone we already know shouldn't come back.
    const ctx = await getCtx(1);
    await ctx.db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name) VALUES ('mock-account', 'N', 'https://www.linkedin.com/in/erik-cfo', 'Erik CFO')");
    const b = await call('/api/v3/today/build', { cookie, body: { source: 'discover', criteria: { titles: ['CFO', 'Head of Sales'], locations: ['Sweden'], network: 'SO' } } });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    const urls = b.body.items.map((i) => i.profile_url);
    assert.ok(urls.includes('https://www.linkedin.com/in/anna-cfo'));
    assert.ok(urls.includes('https://www.linkedin.com/in/erik-head-of-sales'));
    assert.ok(!urls.includes('https://www.linkedin.com/in/erik-cfo'), 'already connected');
    assert.ok(!urls.includes('https://www.linkedin.com/in/already-connected'), '1st degree');
    assert.equal(b.body.list.source, 'discover');
    assert.match(b.body.items[0].signals[0].title, /Found by searching LinkedIn/);
    // The criteria used are remembered.
    const saved = (await call('/api/v3/discover/criteria', { cookie })).body.criteria;
    assert.deepEqual(saved.titles, ['CFO', 'Head of Sales']);
    assert.equal(saved.network, 'SO');
    // The list comes back as the latest discover list, and a person can get a connection request draft.
    const latest = (await call('/api/v3/today?source=discover', { cookie })).body;
    assert.equal(latest.items.length, b.body.items.length);
    const g = await call(`/api/v3/today/items/${latest.items[0].id}/generate`, { cookie, body: {} });
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.draft?.mode || g.body.mode, 'invite');
    // Nothing to search for → clear error.
    assert.equal((await call('/api/v3/today/build', { cookie, body: { source: 'discover', criteria: { titles: [] } } })).status, 400);
  } finally { server.close(); }
});
