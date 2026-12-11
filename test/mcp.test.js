const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie, headers } = {}) => {
    const r = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: text ? JSON.parse(text) : null };
  };
  const login = async (name, password) => (await call('/api/login', { body: { name, password } })).cookie;
  return { server, call, login, getCtx, base };
}

const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const pathOf = (url) => new URL(url).pathname;

test('each customer gets its own MCP connector that only sees its own data', async () => {
  const { server, call, login, getCtx } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { tenant: kevin } = (await call('/api/admin/tenants', { cookie: niklas, body: { name: 'Kevin Co' } })).body;
    await call(`/api/admin/tenants/${kevin.id}`, { cookie: niklas, method: 'PUT', body: { accountIds: ['mock-account-2'], mainAccountId: 'mock-account-2' } });

    // Different data in each customer.
    const mw = await getCtx(1);
    const kc = await getCtx(kevin.id);
    await mw.db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title) VALUES ('mock-account', 'Niklas', 'https://www.linkedin.com/in/anna-mw', 'Anna Mindwile', 'CEO')");
    await kc.db.run("INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title) VALUES ('mock-account-2', 'Kevin', 'https://www.linkedin.com/in/bo-kevin', 'Bo Kevin', 'CTO')");

    // Mindwile's connector (made in the app) and Kevin's (made by the playdesc admin).
    const mwConn = (await call('/api/mcp/connectors', { cookie: niklas, body: { name: 'Claude' } })).body;
    assert.match(mwConn.url, /\/mcp\/pdmcp_/);
    const kcConn = (await call(`/api/admin/tenants/${kevin.id}/mcp`, { cookie: niklas, body: { name: 'Kevin Claude' } })).body;
    assert.notEqual(mwConn.url, kcConn.url);

    const init = await call(pathOf(mwConn.url), { body: rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }) });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, '2025-06-18');
    assert.ok(init.body.result.capabilities.tools);
    assert.match(init.body.result.serverInfo.title, /Mindwile/);
    assert.equal((await call(pathOf(mwConn.url), { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202);

    const tools = (await call(pathOf(mwConn.url), { body: rpc('tools/list') })).body.result.tools.map((t) => t.name);
    assert.ok(tools.includes('search_people') && tools.includes('get_person') && tools.includes('todays_list'));

    const search = async (url, query) => JSON.parse((await call(pathOf(url), { body: rpc('tools/call', { name: 'search_people', arguments: { query } }) })).body.result.content[0].text);
    assert.deepEqual((await search(mwConn.url, '')).network.map((p) => p.name), ['Anna Mindwile']);
    assert.deepEqual((await search(kcConn.url, '')).network.map((p) => p.name), ['Bo Kevin']);
    assert.deepEqual((await search(kcConn.url, 'Anna')).network, []);

    // Kevin can't look up Mindwile's person, and its accounts are only its own.
    const person = JSON.parse((await call(pathOf(kcConn.url), { body: rpc('tools/call', { name: 'get_person', arguments: { profile_url: 'https://www.linkedin.com/in/anna-mw' } }) })).body.result.content[0].text);
    assert.equal(person.found, false);
    const found = JSON.parse((await call(pathOf(mwConn.url), { body: rpc('tools/call', { name: 'get_person', arguments: { profile_url: 'linkedin.com/in/anna-mw' } }) })).body.result.content[0].text);
    assert.equal(found.name, 'Anna Mindwile');
    assert.deepEqual(found.connected_via.map((c) => c.account), ['Niklas']);

    // Watch list writes land in the right customer only.
    await call(pathOf(kcConn.url), { body: rpc('tools/call', { name: 'add_to_watch_list', arguments: { profile_url: 'https://www.linkedin.com/in/someone' } }) });
    assert.equal((await kc.activities.listWatched()).watched.length, 1);
    assert.equal((await mw.activities.listWatched()).watched.length, 0);

    // Bearer header works too; bad, missing and revoked links don't.
    const token = mwConn.url.split('/mcp/')[1];
    assert.equal((await call('/mcp', { body: rpc('ping'), headers: { authorization: `Bearer ${token}` } })).status, 200);
    assert.equal((await call('/mcp/pdmcp_nope', { body: rpc('ping') })).status, 401);
    assert.equal((await call('/mcp', { body: rpc('ping') })).status, 401);
    assert.equal((await call(pathOf(mwConn.url))).status, 405);
    assert.equal((await call(pathOf(mwConn.url), { body: rpc('nope/method') })).body.error.code, -32601);

    // Lists are per customer; revoking stops the link at once.
    const mine = (await call('/api/mcp/connectors', { cookie: niklas })).body.connectors;
    assert.equal(mine.length, 1);
    assert.ok(mine[0].lastUsedAt);
    assert.equal((await call(`/api/admin/tenants/${kevin.id}/mcp`, { cookie: niklas })).body.connectors.length, 1);
    // Mindwile can't revoke Kevin's connector through its own route.
    const kevinId = (await call(`/api/admin/tenants/${kevin.id}/mcp`, { cookie: niklas })).body.connectors[0].id;
    assert.equal((await call(`/api/mcp/connectors/${kevinId}`, { cookie: niklas, method: 'DELETE' })).status, 404);
    assert.equal((await call(`/api/mcp/connectors/${mine[0].id}`, { cookie: niklas, method: 'DELETE' })).status, 200);
    assert.equal((await call(pathOf(mwConn.url), { body: rpc('ping') })).status, 401);
    assert.equal((await call(pathOf(kcConn.url), { body: rpc('ping') })).status, 200);

    // A paused customer's connector stops working.
    await call(`/api/admin/tenants/${kevin.id}`, { cookie: niklas, method: 'PUT', body: { status: 'paused' } });
    const tenants = (await getCtx.root()).tenants;
    tenants.invalidate();
    assert.equal((await call(pathOf(kcConn.url), { body: rpc('ping') })).status, 401);
  } finally { server.close(); }
});

test('every MCP tool runs on an empty customer without errors', async () => {
  const { server, call, login } = await startServer();
  try {
    const niklas = await login('Niklas', 'adminpass');
    const { url } = (await call('/api/mcp/connectors', { cookie: niklas, body: {} })).body;
    const tools = (await call(pathOf(url), { body: rpc('tools/list') })).body.result.tools;
    for (const t of tools) {
      const args = t.inputSchema.required?.includes('profile_url') ? { profile_url: 'https://www.linkedin.com/in/x' } : {};
      const r = (await call(pathOf(url), { body: rpc('tools/call', { name: t.name, arguments: args }) })).body.result;
      assert.ok(!r.isError, `${t.name}: ${r.content[0].text}`);
    }
  } finally { server.close(); }
});
