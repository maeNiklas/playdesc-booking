const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');
const { validRedirect } = require('../src/oauth');

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const raw = (path, opts = {}) => fetch(base + path, { redirect: 'manual', ...opts });
  return { server, base, raw, getCtx };
}
const form = (o) => new URLSearchParams(o).toString();

test('redirect URIs: https, localhost and app schemes only', () => {
  assert.ok(validRedirect('https://chatgpt.com/connector_platform_oauth_redirect'));
  assert.ok(validRedirect('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(validRedirect('http://localhost:6274/oauth/callback'));
  assert.ok(!validRedirect('http://evil.com/cb'));
  assert.ok(!validRedirect('javascript:alert(1)'));
  assert.ok(!validRedirect('https://x.com/cb#frag'));
});

test('ChatGPT-style OAuth: discover, register, sign in, allow, token, call tools, refresh, revoke', async () => {
  const { server, raw } = await startServer();
  try {
    // 1. /mcp without a token points to the sign-in metadata
    let r = await raw('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
    assert.equal(r.status, 401);
    const hdr = r.headers.get('www-authenticate');
    assert.match(hdr, /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource"/);
    assert.equal((await raw('/mcp')).status, 401);

    // 2. Discovery
    const prm = await (await raw('/.well-known/oauth-protected-resource/mcp')).json();
    assert.match(prm.resource, /\/mcp$/);
    const asm = await (await raw('/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
    assert.match(asm.registration_endpoint, /\/oauth\/register$/);

    // 3. Dynamic client registration
    assert.equal((await raw('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.com/cb'] }) })).status, 400);
    const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
    r = await raw('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [redirect] }) });
    assert.equal(r.status, 201);
    const { client_id: clientId } = await r.json();

    // 4. Authorize – not signed in: login page
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const q = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'playdesc' };
    r = await raw(`/oauth/authorize?${form(q)}`);
    let html = await r.text();
    assert.match(html, /Sign in to connect ChatGPT/);
    // wrong redirect URI is never followed
    r = await raw(`/oauth/authorize?${form({ ...q, redirect_uri: 'https://evil.com/cb' })}`);
    assert.equal(r.status, 400);

    // sign in
    const login = await raw('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Niklas', password: 'adminpass' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    r = await raw(`/oauth/authorize?${form(q)}`, { headers: { cookie } });
    html = await r.text();
    assert.match(html, /Connect ChatGPT to playdesc/);
    assert.match(html, /Mindwile/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)[1];

    // a forged POST without the CSRF value is refused
    r = await raw('/oauth/authorize', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ ...q, decision: 'allow' }) });
    assert.equal(r.status, 403);
    // Cancel -> access_denied
    r = await raw('/oauth/authorize', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ ...q, csrf, decision: 'deny' }) });
    assert.match(r.headers.get('location'), /error=access_denied&state=xyz/);
    // Allow -> code
    r = await raw('/oauth/authorize', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form({ ...q, csrf, decision: 'allow' }) });
    assert.equal(r.status, 302);
    const loc = new URL(r.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, redirect);
    assert.equal(loc.searchParams.get('state'), 'xyz');
    const code = loc.searchParams.get('code');

    // 5. Token: wrong verifier fails, right one works once
    const tok = (body) => raw('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(body) });
    assert.equal((await tok({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: 'wrong' })).status, 400);
    r = await tok({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier });
    assert.equal(r.status, 200);
    const t1 = await r.json();
    assert.equal(t1.token_type, 'Bearer');
    assert.ok(t1.access_token.startsWith('pdmcp_'));
    assert.equal((await tok({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier })).status, 400);

    // 6. The token works on /mcp
    const mcp = (token, method = 'tools/list') => raw('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params: {} }) });
    r = await mcp(t1.access_token);
    assert.equal(r.status, 200);
    assert.ok((await r.json()).result.tools.length > 3);

    // It shows up among the customer's connectors
    const list = await (await raw('/api/mcp/connectors', { headers: { cookie } })).json();
    const mine = list.connectors.find((c) => c.name === 'ChatGPT (signed in)');
    assert.ok(mine);

    // 7. Refresh rotates the tokens
    r = await tok({ grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId });
    assert.equal(r.status, 200);
    const t2 = await r.json();
    assert.notEqual(t2.access_token, t1.access_token);
    assert.equal((await mcp(t1.access_token)).status, 401);
    assert.equal((await mcp(t2.access_token)).status, 200);
    assert.equal((await tok({ grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).status, 400);

    // 8. Revoked in Settings -> stops working and can't be refreshed
    const now = await (await raw('/api/mcp/connectors', { headers: { cookie } })).json();
    const current = now.connectors.find((c) => c.name === 'ChatGPT (signed in)');
    await raw(`/api/mcp/connectors/${current.id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal((await mcp(t2.access_token)).status, 401);
    assert.equal((await tok({ grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId })).status, 400);
  } finally { server.close(); }
});
