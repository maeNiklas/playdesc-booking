// OAuth 2.1 for the MCP connector, so ChatGPT, Claude and other MCP clients can connect by signing in to
// playdesc in the browser instead of pasting a secret link.
//
//  - /.well-known/oauth-protected-resource   which authorization server protects /mcp (RFC 9728)
//  - /.well-known/oauth-authorization-server endpoints and capabilities (RFC 8414)
//  - POST /oauth/register                    dynamic client registration (RFC 7591)
//  - GET/POST /oauth/authorize               sign in + "Allow" page, authorization code with PKCE (S256 only)
//  - POST /oauth/token                       code -> access token (a normal MCP token for the customer) + refresh token
//
// The access token is an MCP connector token of the signed-in user's company, so it only ever reaches that
// company's data, shows up under Settings → Claude connector, and stops working when it is revoked there.

const crypto = require('crypto');
const express = require('express');

const CODE_TTL_MS = 10 * 60 * 1000;
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const random = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));


/** Allowed redirect URIs: https anywhere, http only on localhost (desktop clients). */
function validRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !['javascript:', 'data:', 'file:', 'vbscript:'].includes(u.protocol); // custom app schemes
  } catch { return false; }
}

function oauthError(res, status, error, description) {
  return res.status(status).json({ error, error_description: description });
}

/**
 * @param getRootDb  async () => platform database
 * @param mcpTokens  async () => { create(tenantId, {name, by}), resolveId(id) }
 * @param resolveSession async (req) => { account, tenantId, tenant } | { error }
 * @param originOf   (req) => 'https://link.playdesc.com'
 * @param sign       (string) => HMAC (for the CSRF value on the Allow form)
 */
function createOAuthRouter({ getRootDb, mcpTokens, resolveSession, originOf, sign }) {
  const router = express.Router();
  const db = getRootDb; // tables: platform.oauth_clients, oauth_codes, oauth_refresh (src/db.js)
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const cors = (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };

  // ---------- Discovery ----------
  const resourceMeta = (req) => {
    const origin = originOf(req);
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['playdesc'],
      resource_name: 'playdesc',
      resource_documentation: origin,
    };
  };
  const serverMeta = (req) => {
    const origin = originOf(req);
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['playdesc'],
    };
  };
  router.all(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/*'], cors, (req, res) => res.json(resourceMeta(req)));
  router.all(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/*', '/.well-known/openid-configuration', '/.well-known/openid-configuration/*'],
    cors, (req, res) => res.json(serverMeta(req)));

  // ---------- Dynamic client registration ----------
  router.options('/oauth/register', cors);
  router.post('/oauth/register', cors, express.json({ limit: '64kb' }), wrap(async (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) return oauthError(res, 400, 'invalid_redirect_uri', 'Give one or more https redirect URIs.');
    const name = String(b.client_name || '').trim().slice(0, 80);
    const clientId = `pdc_${random(18)}`;
    await (await db()).run('INSERT INTO platform.oauth_clients (client_id, client_name, redirect_uris) VALUES ($1, $2, $3)', [clientId, name, JSON.stringify(uris)]);
    res.status(201).json({
      client_id: clientId, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(Date.now() / 1000),
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
    });
  }));

  // ---------- Authorize ----------
  async function checkRequest(q) {
    const client = q.client_id ? await (await db()).get('SELECT * FROM platform.oauth_clients WHERE client_id = $1', [String(q.client_id)]) : null;
    if (!client) return { fatal: 'This app is not registered with playdesc. Remove the connector and add it again.' };
    const uris = JSON.parse(client.redirect_uris);
    if (!q.redirect_uri || !uris.includes(String(q.redirect_uri))) return { fatal: 'The app gave a return address that it did not register.' };
    if (q.response_type !== 'code') return { client, error: 'unsupported_response_type' };
    if (!q.code_challenge || (q.code_challenge_method || 'plain') !== 'S256') return { client, error: 'invalid_request', description: 'PKCE with S256 is required.' };
    return { client };
  }
  const back = (res, redirectUri, params) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
    return res.redirect(302, u.toString());
  };
  const csrfFor = (r, q) => sign(`oauth:${r.session.exp}:${r.account.name}:${q.client_id}:${q.code_challenge}`);
  const FIELDS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

  router.get('/oauth/authorize', wrap(async (req, res) => {
    const q = req.query;
    const check = await checkRequest(q);
    if (check.fatal) return res.status(400).type('html').send(page('Can’t connect', `<p>${esc(check.fatal)}</p>`));
    if (check.error) return back(res, q.redirect_uri, { error: check.error, error_description: check.description, state: q.state });
    const appName = check.client.client_name || 'An AI assistant';
    const r = await resolveSession(req);
    if (r.error) return res.type('html').send(page(`Sign in to connect ${appName}`, loginForm(appName)));
    if (r.account.role !== 'admin') {
      return res.status(403).type('html').send(page('Ask an admin', `<p>Only admins of <strong>${esc(r.tenant.name)}</strong> can connect ${esc(appName)} to playdesc. You are signed in as ${esc(r.account.name)}.</p>`));
    }
    const hidden = FIELDS.map((k) => (q[k] != null ? `<input type="hidden" name="${k}" value="${esc(q[k])}">` : '')).join('');
    res.type('html').send(page(`Connect ${appName} to playdesc`, `
      <p><strong>${esc(appName)}</strong> wants to use <strong>${esc(r.tenant.name)}</strong>’s data in playdesc:</p>
      <ul>
        <li>read your LinkedIn network, contacts, new connections and their activity</li>
        <li>read the Today list, profile viewers and companies</li>
        <li>read and add people to the watch list</li>
      </ul>
      <p class="muted">It only reaches ${esc(r.tenant.name)}’s data. You can disconnect it at any time under Settings → Claude connector in playdesc.</p>
      <form method="post" action="/oauth/authorize">
        ${hidden}<input type="hidden" name="csrf" value="${esc(csrfFor(r, q))}">
        <div class="row"><button name="decision" value="allow" class="primary">Allow</button><button name="decision" value="deny">Cancel</button></div>
      </form>
      <p class="muted small">Signed in as ${esc(r.account.name)}.</p>`));
  }));

  router.post('/oauth/authorize', express.urlencoded({ extended: false, limit: '32kb' }), wrap(async (req, res) => {
    const q = req.body || {};
    const check = await checkRequest(q);
    if (check.fatal) return res.status(400).type('html').send(page('Can’t connect', `<p>${esc(check.fatal)}</p>`));
    if (check.error) return back(res, q.redirect_uri, { error: check.error, error_description: check.description, state: q.state });
    const r = await resolveSession(req);
    if (r.error || r.account.role !== 'admin') return res.status(403).type('html').send(page('Not signed in', '<p>Sign in as an admin and try again.</p>'));
    const expected = csrfFor(r, q);
    if (!q.csrf || q.csrf.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(q.csrf), Buffer.from(expected))) {
      return res.status(403).type('html').send(page('Try again', '<p>The page expired. Go back to the app and connect again.</p>'));
    }
    if (q.decision !== 'allow') return back(res, q.redirect_uri, { error: 'access_denied', state: q.state });
    const code = random(32);
    await (await db()).run(`INSERT INTO platform.oauth_codes (code_hash, client_id, redirect_uri, code_challenge, tenant_id, user_name, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [sha256(code), q.client_id, q.redirect_uri, q.code_challenge, r.tenantId, r.account.name, new Date(Date.now() + CODE_TTL_MS)]);
    return back(res, q.redirect_uri, { code, state: q.state, iss: originOf(req) });
  }));

  // ---------- Token ----------
  router.options('/oauth/token', cors);
  router.post('/oauth/token', cors, express.urlencoded({ extended: false, limit: '32kb' }), express.json({ limit: '32kb' }), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body || {};
    let clientId = b.client_id;
    const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
    if (basic) { try { clientId = decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0]); } catch { /* ignore */ } }
    const root = await db();
    const client = clientId ? await root.get('SELECT * FROM platform.oauth_clients WHERE client_id = $1', [String(clientId)]) : null;
    if (!client) return oauthError(res, 401, 'invalid_client', 'Unknown client.');
    const appName = client.client_name || 'AI assistant';

    if (b.grant_type === 'authorization_code') {
      const row = await root.get('SELECT * FROM platform.oauth_codes WHERE code_hash = $1', [sha256(b.code || '')]);
      if (!row || row.client_id !== client.client_id || row.used_at || new Date(row.expires_at) < new Date()) return oauthError(res, 400, 'invalid_grant', 'The code is invalid or has expired.');
      if (row.redirect_uri !== b.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match.');
      const challenge = crypto.createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
      if (challenge !== row.code_challenge) return oauthError(res, 400, 'invalid_grant', 'PKCE check failed.');
      const used = await root.run('UPDATE platform.oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL', [row.code_hash]);
      if (!used) return oauthError(res, 400, 'invalid_grant', 'The code has already been used.');
      return res.json(await issue(root, client, row.tenant_id, row.user_name, appName));
    }

    if (b.grant_type === 'refresh_token') {
      const row = await root.get('SELECT * FROM platform.oauth_refresh WHERE token_hash = $1', [sha256(b.refresh_token || '')]);
      if (!row || row.client_id !== client.client_id || row.revoked_at) return oauthError(res, 400, 'invalid_grant', 'The refresh token is invalid.');
      const tokens = await mcpTokens();
      const current = await tokens.get(row.mcp_token_id);
      if (!current || current.revoked_at) return oauthError(res, 400, 'invalid_grant', 'The connection was removed in playdesc. Connect again.');
      // Rotate: new access + refresh token, the old ones stop working.
      await root.run('UPDATE platform.oauth_refresh SET revoked_at = now() WHERE token_hash = $1', [row.token_hash]);
      await tokens.revoke(row.tenant_id, row.mcp_token_id);
      return res.json(await issue(root, client, row.tenant_id, row.user_name, appName));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }));

  async function issue(root, client, tenantId, userName, appName) {
    const { connector, token } = await (await mcpTokens()).create(tenantId, { name: `${appName} (signed in)`, by: userName });
    const refresh = `pdr_${random(32)}`;
    await root.run('INSERT INTO platform.oauth_refresh (token_hash, client_id, tenant_id, mcp_token_id, user_name) VALUES ($1, $2, $3, $4, $5)',
      [sha256(refresh), client.client_id, tenantId, connector.id, userName]);
    return { access_token: token, token_type: 'Bearer', refresh_token: refresh, scope: 'playdesc' };
  }

  return router;
}

function loginForm(appName) {
  return `
    <p>Sign in with your playdesc account to connect ${esc(appName)}.</p>
    <form id="f">
      <label>Name<input name="name" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <p class="err" id="err" hidden></p>
      <button class="primary">Sign in</button>
    </form>
    <script>
      document.getElementById('f').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target; const err = document.getElementById('err');
        const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.name.value, password: f.password.value }) });
        if (r.ok) return location.reload();
        const d = await r.json().catch(() => ({}));
        err.textContent = d.error || 'Could not sign in.'; err.hidden = false;
      });
    </script>`;
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} – playdesc</title>
<style>
  body { font-family: Inter, system-ui, -apple-system, Segoe UI, sans-serif; background: #f6f7f9; color: #111827; margin: 0; padding: 40px 16px; }
  .card { max-width: 440px; margin: 0 auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 28px; }
  .logo { font-weight: 700; font-size: 18px; margin-bottom: 18px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  ul { padding-left: 20px; } li { margin: 4px 0; }
  .muted { color: #6b7280; } .small { font-size: 13px; }
  label { display: block; font-size: 14px; margin: 10px 0; }
  input { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; padding: 9px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; }
  button { font: inherit; padding: 9px 16px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; cursor: pointer; margin-top: 8px; }
  button.primary { background: #111827; color: #fff; border-color: #111827; }
  .row { display: flex; gap: 8px; }
  .err { color: #dc2626; font-size: 14px; }
</style></head><body><div class="card"><div class="logo">▶ playdesc</div><h1>${esc(title)}</h1>${body}</div></body></html>`;
}

module.exports = { createOAuthRouter, validRedirect };
