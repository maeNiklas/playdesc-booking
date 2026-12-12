const express = require('express');
const { createMailer, inviteEmail } = require('./email');
const crypto = require('node:crypto');
const { PRICING, billingFor } = require('./pricing');
const { accessFor } = require('./billing');
const { verifyStripeSignature } = require('./stripe');
const path = require('node:path');
const { httpError, INVITE_NOTE_MAX } = require('./outreach');
const { csvToContacts, normalizeLinkedinUrl } = require('./csv');
const { verifyWebhookSignature } = require('./linkup');
const { hashPassword, verifyPassword, validateName, validatePassword, validateRole } = require('./users');
const { parseCompanyInput, lookupResponse } = require('./companies');
const { createMcpTokens, createMcpHandler } = require('./mcp');
const { createOAuthRouter } = require('./oauth');
const { createWebsiteReader, websiteToContext } = require('./website');

/**
 * Builds the Express app. getCtx() returns { db, linkup, outreach } (created once per process/cold start).
 * config: { users, appPassword, sessionSecret, cronSecret }
 */
function createApp({ getCtx, users = [], appPassword, sessionSecret, cronSecret, serveStatic = true, platformAdmins, mailer = createMailer(), appUrl = '', websiteReader = createWebsiteReader() }) {
  const adminNames = (platformAdmins || users.slice(0, 1).map((u) => u.name)).map((n) => String(n).toLowerCase());
  const isPlatformAdminName = (name) => adminNames.includes(String(name || '').toLowerCase());
  const app = express();
  app.disable('x-powered-by');

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ---------- Webhook from LinkupAPI (before JSON parsing: the signature needs the raw body) ----------
  // ---------- Stripe (card payments): subscription created, renewed, failed, cancelled ----------
  app.post('/api/webhooks/stripe', express.raw({ type: '*/*', limit: '1mb' }), wrap(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    const { billing } = await getCtx.root();
    if (!verifyStripeSignature(await billing.webhookSecret(), req.headers['stripe-signature'], raw)) return res.status(400).json({ error: 'Invalid signature' });
    let ev;
    try { ev = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
    res.json(await billing.handleEvent(ev));
  }));

  app.post('/api/webhooks/linkup', express.raw({ type: '*/*', limit: '2mb' }), wrap(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
    // The LinkedIn account decides which customer the event belongs to.
    const { tenants } = await getCtx.root();
    const owner = payload.account_id ? await tenants.tenantForAccount(payload.account_id) : null;
    // An account no customer has: never hand its events to someone else.
    if (payload.account_id && !owner) return res.json({ ignored: 'unknown account' });
    const { db, outreach } = await getCtx(owner ? owner.id : 1);
    const secret = (await db.get("SELECT value FROM settings WHERE key = 'webhook_secret'"))?.value;
    if (!verifyWebhookSignature(secret, req.headers, raw)) return res.status(401).json({ error: 'Invalid signature' });
    const ev = payload.event || {};
    // A new LinkedIn message: read the account's inbox (only what moved since the last sync).
    if ((ev.type === 'message' || /message_received/.test(payload.event_type || payload.type || '')) && payload.account_id) {
      if (ev.direction === 'outbound') return res.json({ ignored: 'outbound message' });
      const { inbox, connections } = await getCtx(owner ? owner.id : 1);
      const acc = (await connections.linkedinAccounts()).find((a) => a.id === payload.account_id) || { id: payload.account_id, name: payload.account_name || payload.account_id };
      try { return res.json({ inbox: await inbox.syncAccount(acc) }); }
      catch (err) { console.error('Inbox sync from webhook:', err.message); return res.json({ inboxError: err.message }); }
    }
    if (ev.type !== 'accepted_invitation') return res.json({ ignored: ev.type || 'unknown' });
    const result = await outreach.handleAcceptedConnections(ev.new_connections || []);
    const ctx = await getCtx(owner ? owner.id : 1);
    if (ctx.connections && payload.account_id) {
      try { result.timeline = await ctx.connections.recordAccepted(payload.account_id, payload.account_name, ev.new_connections || []); }
      catch (err) { console.error('Could not save new contact to the timeline:', err); }
    }
    console.log(`Webhook accepted_invitation: ${result.matched} matched, ${result.sent} sent, ${result.errors} errors`);
    res.json(result);
  }));

  // ---------- Scheduled check (Vercel Cron sends Authorization: Bearer CRON_SECRET) ----------
  app.get('/api/cron/process', wrap(async (req, res) => {
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) return res.status(401).json({ error: 'Unauthorized' });
    const started = Date.now();
    const { tenants } = await getCtx.root();
    // Paused customers and customers locked for missing payment get no background work.
    const list = (await tenants.all({ fresh: true })).filter((t) => t.status === 'active' && !accessFor(t).locked);
    const out = {};
    let billingSync;
    try { const { billing } = await getCtx.root(); billingSync = await billing.syncAllQuantities(); } catch (err) { billingSync = { error: err.message }; }
    for (let i = 0; i < list.length; i++) {
      const left = 52000 - (Date.now() - started);
      if (left < 4000) { out[list[i].name] = { skipped: 'out of time' }; continue; }
      const budget = Math.max(4000, Math.floor(left / (list.length - i)));
      try { out[list[i].name] = await runScheduled(await getCtx(list[i].id), budget); }
      catch (err) { out[list[i].name] = { error: err.message }; }
    }
    console.log(`Scheduled run for ${list.length} customer(s) in ${Date.now() - started} ms`);
    res.json(list.length === 1 ? { ...out[list[0].name], billing: billingSync } : { customers: out, billing: billingSync });
  }));

  // ---------- Sending schedule: sends queued messages while the customer's sending window is open (every 10 minutes) ----------
  app.get('/api/cron/send', wrap(async (req, res) => {
    if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) return res.status(401).json({ error: 'Unauthorized' });
    const started = Date.now();
    const { tenants } = await getCtx.root();
    const list = (await tenants.all({ fresh: true })).filter((t) => t.status === 'active' && !accessFor(t).locked);
    const out = {};
    for (const t of list) {
      const left = 50000 - (Date.now() - started);
      if (left < 3000) { out[t.name] = { skipped: 'out of time' }; continue; }
      try { out[t.name] = await sendQueued(await getCtx(t.id), Math.min(20000, left - 2000)); }
      catch (err) { out[t.name] = { error: err.message }; }
    }
    res.json({ customers: out });
  }));
  async function sendQueued(ctx, timeBudgetMs) {
    const r = { messages: await ctx.prospects.sendScheduled({ timeBudgetMs }) };
    try { r.accepted = await ctx.outreach.deliverHeld(); } catch (err) { r.acceptedError = err.message; }
    // Replies to the inbox (each account at most every 20 minutes – list_inbox costs credits).
    try { r.inbox = await ctx.inbox.sync({ ifStale: true, timeBudgetMs: 10000 }); } catch (err) { r.inboxError = err.message; }
    return r;
  }

  /** The daily jobs for one customer within a time budget (ms). */
  async function runScheduled(ctx, budget) {
    const t0 = Date.now();
    const left = () => budget - (Date.now() - t0);
    const r = await ctx.outreach.processWaiting();
    try { r.queued = await sendQueued(ctx, 10000); } catch (err) { r.queuedError = err.message; }
    try { await ctx.limits.syncPlans(); } catch (err) { r.plansError = err.message; }
    try { r.newContacts = await ctx.connections.syncAll(); } catch (err) { r.newContactsError = err.message; }
    try { r.network = await ctx.connections.fullSyncAll({ timeBudgetMs: Math.min(15000, Math.max(0, left() * 0.3)) }); } catch (err) { r.networkError = err.message; }
    try {
      r.feeds = await ctx.activities.syncFeeds(await ctx.connections.linkedinAccounts());
      r.watched = await ctx.activities.scanWatched({ maxContacts: 8, timeBudgetMs: Math.min(30000, Math.max(1000, left() * 0.6)) });
    } catch (err) { r.activitiesError = err.message; }
    // Judge new activities of watched contacts against the Context.
    try { r.activityScores = await ctx.prospects.scoreAllActivities({ timeBudgetMs: Math.max(0, left() - 4000), concurrency: 2 }); } catch (err) { r.activityScoresError = err.message; }
    try {
      r.viewers = await ctx.viewers.syncAll();
      r.viewerScores = await ctx.viewers.scorePending();
    } catch (err) { r.viewersError = err.message; }
    try { r.webhooks = await ctx.outgoing.deliverPending(); } catch (err) { r.webhooksError = err.message; }
    return r;
  }

  // ---------- Health check (no login required, reveals no secrets) ----------
  app.get('/api/health', wrap(async (req, res) => {
    const out = { database: 'ok', linkup: 'ok', webhook: false };
    try {
      const { db, linkup } = await getCtx();
      await db.get('SELECT 1');
      out.contacts = (await db.get('SELECT COUNT(*)::int AS n FROM contacts')).n;
      out.webhook = !!(await db.get("SELECT 1 FROM settings WHERE key = 'webhook_secret'"));
      out.linkup = linkup.mock ? 'test mode (LINKUP_MOCK=1)' : linkup.unconfigured ? `missing: ${linkup.unconfigured.join(', ')}` : 'ok';
    } catch (err) {
      out.database = `error: ${err.message}`;
    }
    res.status(out.database === 'ok' ? 200 : 503).json(out);
  }));

  app.use(express.json({ limit: '10mb' }));

  // ---------- Inbound webhook: companies to match against contacts ----------
  // Protected by a secret key: ?token=…, the X-Playdesc-Token header or Authorization: Bearer …
  const getInboundToken = async (db) => (await db.get("SELECT value FROM settings WHERE key = 'inbound_company_token'"))?.value || null;
  app.post('/api/inbound/company', express.urlencoded({ extended: true, limit: '1mb' }), wrap(async (req, res) => {
    const given = String(req.query.token || req.headers['x-playdesc-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '');
    let companies = null;
    if (given) {
      for (const t of (await (await getCtx.root()).tenants.all()).filter((x) => x.status === 'active')) {
        const ctx = await getCtx(t.id);
        const expected = await getInboundToken(ctx.db);
        if (expected && safeEqual(given, expected)) { companies = ctx.companies; break; }
      }
    }
    if (!companies) return res.status(401).json({ error: 'Invalid or missing token.' });
    const items = Array.isArray(req.body) ? req.body.slice(0, 10) : [req.body || {}];
    const out = [];
    for (const body of items) {
      let input;
      try { input = parseCompanyInput(body); } catch (err) { out.push({ error: err.message }); continue; }
      out.push(lookupResponse(await companies.receive(input, { source: 'webhook', raw: body })));
    }
    if (!Array.isArray(req.body) && out[0].error) return res.status(400).json(out[0]);
    res.json(Array.isArray(req.body) ? out : out[0]);
  }));

  // ---------- MCP connector (one secret link per customer, only that customer's data) ----------
  let mcpTokensP = null;
  const mcpTokens = async () => (mcpTokensP = mcpTokensP || getCtx.root().then(({ db }) => createMcpTokens(db)));
  const mcpHandler = createMcpHandler({ getCtx, tokens: { resolve: async (t) => (await mcpTokens()).resolve(t) },
    metadataUrl: (req) => `${originOf(req)}/.well-known/oauth-protected-resource` });
  app.all(['/mcp', '/mcp/:token'], wrap(mcpHandler));
  // Sign-in with OAuth for MCP clients that connect through the browser (ChatGPT, Claude …)
  app.use(createOAuthRouter({
    getRootDb: async () => (await getCtx.root()).db, mcpTokens, resolveSession: (req) => resolveSession(req),
    originOf: (req) => originOf(req), sign: (v) => sign(v),
  }));
  const mcpOut = (req, c) => ({ id: c.id, name: c.name, createdBy: c.created_by, createdAt: c.created_at, lastUsedAt: c.last_used_at });
  const mcpCreate = async (req, tenantId) => {
    const { connector, token } = await (await mcpTokens()).create(tenantId, { name: (req.body || {}).name, by: req.user });
    return { connector: mcpOut(req, connector), url: `${originOf(req)}/mcp/${token}` };
  };

  // ---------- Login ----------
  const COOKIE = 'pd_session';
  const sign = (v) => crypto.createHmac('sha256', sessionSecret).update(v).digest('base64url');
  const makeToken = (session) => {
    const payload = Buffer.from(JSON.stringify({ ...session, exp: Date.now() + 14 * 86400000 })).toString('base64url');
    return `${payload}.${sign(payload)}`;
  };
  const readToken = (token) => {
    if (!token) return null;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return null;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return data.exp > Date.now() ? data : null;
    } catch { return null; }
  };
  const getCookie = (req) => {
    const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    return m ? decodeURIComponent(m[1]) : null;
  };
  const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';
  const cookieAttrs = (req) => `Path=/; HttpOnly; SameSite=Lax${isHttps(req) ? '; Secure' : ''}`;

  // Login: first accounts added in the app (the users table), then the fixed accounts in
  // APP_USERS (or the shared APP_PASSWORD). Fixed accounts are always admins.
  const envUser = (name) => users.find((x) => x.name.toLowerCase() === String(name).toLowerCase());

  const setSession = (req, res, session) => res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken(session))}; Max-Age=${14 * 86400}; ${cookieAttrs(req)}`);

  app.post('/api/login', wrap(async (req, res) => {
    const { password, name } = req.body || {};
    const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!n) return res.status(400).json({ error: 'Please enter your name.' });
    const { tenants } = await getCtx.root();
    let session = null;
    let known = false;
    const login = await tenants.loginFor(n);
    if (login) {
      known = true;
      const t = await tenants.get(login.tenant_id, { fresh: true });
      const { db } = await getCtx(login.tenant_id);
      const dbUser = await db.get('SELECT * FROM users WHERE id = $1', [login.user_id]);
      if (dbUser && verifyPassword(password, dbUser.password_hash)) {
        if (t.status !== 'active') return res.status(403).json({ error: 'This account is paused. Contact playdesc.' });
        session = { uid: dbUser.id, tid: t.id, name: dbUser.name };
        await db.run('UPDATE users SET last_login_at = now() WHERE id = $1', [dbUser.id]);
      }
    } else if (users.length) {
      const u = envUser(n);
      if (u && safeEqual(password, u.password)) session = { name: u.name, tid: 1 };
    } else if (appPassword && safeEqual(password, appPassword)) {
      session = { name: n, tid: 1 };
    }
    if (!session) return res.status(401).json({ error: users.length || known ? 'Wrong name or password.' : 'Wrong password.' });
    setSession(req, res, session);
    res.json({ name: session.name });
  }));

  // ---------- LinkedIn connection (LinkupAPI's hosted page) ----------
  // LinkupAPI calls this when a user has connected an account. It isn't signed, so we only act on
  // links we created and ask LinkupAPI itself whether the link was really used.
  app.post('/api/linkup/connected', wrap(async (req, res) => {
    const tid = Number(req.query.t) || 0;
    const linkId = String((req.body || {}).link_id || req.headers['x-linkup-link-id'] || '');
    try {
      const { tenants } = await getCtx.root();
      if (tid && linkId && await tenants.get(tid)) await (await getCtx(tid)).linkedin.callback(linkId);
    } catch (err) { console.error('LinkedIn connect callback:', err.message); }
    res.json({ ok: true });
  }));
  // Test mode only: stands in for LinkupAPI's hosted page.
  app.get('/api/linkup-mock/connect/:id', wrap(async (req, res) => {
    const { linkup } = await getCtx(1);
    if (!linkup.mock) return res.status(404).json({ error: 'Not found' });
    res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width"><title>Connect LinkedIn (test mode)</title>
      <body style="font-family:system-ui;max-width:420px;margin:60px auto;padding:0 16px">
      <h1>Connect LinkedIn</h1><p>Test mode – this stands in for LinkupAPI's page, where you'd sign in to LinkedIn.</p>
      <form method="post" action="/api/linkup-mock/connect/${encodeURIComponent(req.params.id)}"><label>LinkedIn email <input name="email" value="me@example.com"></label>
      <p><button id="mock-signin">Sign in to LinkedIn</button></p></form></body>`);
  }));
  app.post('/api/linkup-mock/connect/:id', express.urlencoded({ extended: false }), wrap(async (req, res) => {
    const { linkup } = await getCtx(1);
    if (!linkup.mock) return res.status(404).json({ error: 'Not found' });
    const back = linkup.mockCompleteConnectLink(req.params.id, (req.body || {}).email);
    res.redirect(303, back || '/');
  }));

  // ---------- Invitations (no login: the link itself is the key) ----------
  app.get('/api/invite/:token', wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const { invite, tenant } = await tenants.inviteByToken(req.params.token);
    res.json({ customer: tenant.name, email: invite.email, name: invite.name, role: invite.role });
  }));
  app.post('/api/invite/:token', wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const { invite, tenant } = await tenants.inviteByToken(req.params.token);
    const b = req.body || {};
    const name = validateName(b.name || invite.email || invite.name);
    const password = validatePassword(b.password);
    if (envUser(name) || await tenants.nameTaken(name)) throw httpError(409, `"${name}" is already taken – choose another login name.`);
    const { db } = await getCtx(tenant.id);
    await tenants.markInviteUsed(invite.id, name);
    const row = await db.get("INSERT INTO users (name, password_hash, role, created_by) VALUES ($1, $2, $3, 'invitation') RETURNING id, name",
      [name, hashPassword(password), invite.role]);
    await tenants.setLogin(tenant.id, row.id, name);
    await db.run('UPDATE users SET last_login_at = now() WHERE id = $1', [row.id]);
    setSession(req, res, { uid: row.id, tid: tenant.id, name: row.name });
    res.json({ name: row.name, customer: tenant.name });
  }));

  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieAttrs(req)}`);
    res.json({ ok: true });
  });

  /** Who is logged in (from the session cookie): { account, tenantId, tenant, session } or { status, error }. */
  async function resolveSession(req) {
    const s = readToken(getCookie(req));
    if (!s) return { status: 401, error: 'Not logged in.' };
    const tid = Number(s.tid) || 1;
    const { tenants } = await getCtx.root();
    const tenant = await tenants.get(tid);
    if (!tenant) return { status: 401, error: 'This account no longer exists.' };
    let account;
    if (s.uid) {
      // Account in the database: check that it still exists (deleted users are logged out immediately).
      const { db } = await getCtx(tid);
      const u = await db.get('SELECT id, name, role FROM users WHERE id = $1', [s.uid]);
      if (!u) return { status: 401, error: 'This account no longer exists.' };
      if (tenant.status !== 'active') return { status: 403, error: 'This account is paused. Contact playdesc.' };
      account = { id: u.id, name: u.name, role: u.role, fixed: false, platformAdmin: false };
    } else {
      if (users.length && !envUser(s.name)) return { status: 401, error: 'This account no longer exists.' };
      const platformAdmin = users.length > 0 && isPlatformAdminName(s.name);
      // Fixed accounts belong to playdesc; only the platform admin can open other customers.
      if (tid !== 1 && !platformAdmin) return { status: 401, error: 'Not logged in.' };
      account = { id: null, name: s.name, role: 'admin', fixed: true, platformAdmin };
    }
    return { account, tenantId: tid, tenant, session: s };
  }

  app.use('/api', wrap(async (req, res, next) => {
    const r = await resolveSession(req);
    if (r.error) return res.status(r.status).json({ error: r.error });
    req.account = r.account;
    req.tenantId = r.tenantId;
    req.tenant = r.tenant;
    req.session = r.session;
    req.user = r.account.name;
    // A customer that has to pay by card and has no active subscription only reaches the payment pages.
    req.access = accessFor(r.tenant);
    if (req.access.locked && !r.account.platformAdmin && !/^\/(me|billing\/)/.test(req.path)) {
      return res.status(402).json({ error: 'Payment is required to keep using playdesc.', paymentRequired: true });
    }
    next();
  }));

  const requireAdmin = (req, res, next) => (req.account.role === 'admin' ? next() : res.status(403).json({ error: 'Only admins can do this.' }));

  // The customer's own MCP connectors (admins only). The link is shown once, when it is made.
  app.get('/api/mcp/connectors', requireAdmin, wrap(async (req, res) => {
    res.json({ connectors: (await (await mcpTokens()).list(req.tenantId)).map((c) => mcpOut(req, c)) });
  }));
  app.post('/api/mcp/connectors', requireAdmin, wrap(async (req, res) => res.json(await mcpCreate(req, req.tenantId))));
  app.delete('/api/mcp/connectors/:id', requireAdmin, wrap(async (req, res) => {
    if (!(await (await mcpTokens()).revoke(req.tenantId, toId(req.params.id)))) throw httpError(404, 'Connector not found.');
    res.json({ ok: true });
  }));

  app.get('/api/me', wrap(async (req, res) => {
    const { linkup, db, linkedin } = await getCtx(req.tenantId);
    const webhook = await db.get("SELECT value, updated_at FROM settings WHERE key = 'webhook_url'");
    const myLinkedin = await linkedin.mine(linkedin.userKeyOf(req.account));
    // Everyone starts by connecting their own LinkedIn – except playdesc's admin looking at a customer.
    const viewingCustomer = req.account.platformAdmin && req.tenantId !== 1;
    res.json({
      name: req.user, role: req.account.role, canChangePassword: !req.account.fixed,
      customer: { id: req.tenant.id, name: req.tenant.name }, platformAdmin: req.account.platformAdmin,
      linkedin: { accounts: myLinkedin, needsConnect: !myLinkedin.length && !viewingCustomer },
      home: req.account.platformAdmin ? { id: 1, name: ((await (await getCtx.root()).tenants.get(1)) || {}).name || '' } : null,
      billing: billingFor(req.tenant),
      access: { ...req.access, locked: req.access.locked && !req.account.platformAdmin, stripeReady: (await (await getCtx.root()).billing.status()).configured },
      mock: !!linkup.mock, inviteNoteMax: INVITE_NOTE_MAX, webhook: webhook ? { url: webhook.value, since: webhook.updated_at } : null,
    });
  }));

  app.post('/api/me/password', wrap(async (req, res) => {
    if (req.account.fixed) throw httpError(400, 'Your account is defined in Vercel (APP_USERS) – change the password there.');
    const { db } = await getCtx(req.tenantId);
    const { current, password } = req.body || {};
    const u = await db.get('SELECT password_hash FROM users WHERE id = $1', [req.account.id]);
    if (!verifyPassword(current, u.password_hash)) throw httpError(400, 'Current password is incorrect.');
    await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(validatePassword(password)), req.account.id]);
    res.json({ ok: true });
  }));

  // ---------- Each user's own LinkedIn ----------
  app.get('/api/linkedin/me', wrap(async (req, res) => {
    const { linkedin, connections } = await getCtx(req.tenantId);
    const accounts = await linkedin.mine(linkedin.userKeyOf(req.account));
    const unclaimed = await linkedin.unclaimed(() => connections.linkedinAccounts()).catch(() => []);
    res.json({ accounts, unclaimed });
  }));
  app.post('/api/linkedin/connect', wrap(async (req, res) => {
    const { linkedin } = await getCtx(req.tenantId);
    const reconnect = (req.body || {}).reconnectAccountId ? String(req.body.reconnectAccountId).slice(0, 100) : null;
    res.json(await linkedin.start({ account: req.account, origin: origin(req), reconnectAccountId: reconnect }));
  }));
  app.post('/api/linkedin/connect/complete', wrap(async (req, res) => {
    const { linkedin } = await getCtx(req.tenantId);
    res.json(await linkedin.complete({ account: req.account }));
  }));
  app.post('/api/linkedin/claim', wrap(async (req, res) => {
    const { linkedin, connections } = await getCtx(req.tenantId);
    const accountId = String((req.body || {}).accountId || '').slice(0, 100);
    res.json({ account: await linkedin.claim({ account: req.account, accountId, listAccounts: () => connections.linkedinAccounts() }) });
  }));
  // Disconnect a LinkedIn account (its owner or an admin).
  app.post('/api/linkedin/accounts/:accountId/disconnect', wrap(async (req, res) => {
    const { linkedin } = await getCtx(req.tenantId);
    res.json(await linkedin.disconnect({ account: req.account, accountId: String(req.params.accountId).slice(0, 100) }));
  }));
  app.delete('/api/linkedin/owners/:accountId', requireAdmin, wrap(async (req, res) => {
    const { linkedin } = await getCtx(req.tenantId);
    await linkedin.release(String(req.params.accountId).slice(0, 100));
    res.json({ ok: true });
  }));

  // ---------- Version 2: LinkedIn Setup (admins only) ----------
  app.get('/api/v2/linkedin/accounts', requireAdmin, wrap(async (req, res) => {
    const { linkup, linkedin } = await getCtx(req.tenantId);
    const { items, total } = await linkup.listAccounts();
    const owners = new Map((await linkedin.owners()).map((o) => [o.account_id, o.user_name]));
    res.json({
      total,
      activeAccountId: linkup.accountId || null,
      accounts: items.map((a) => ({
        id: a.account_id,
        owner: owners.get(a.account_id) || null,
        name: a.account_name || '',
        platform: a.platform || '',
        status: a.status || (a.is_active ? 'connected' : 'disconnected'),
        active: !!a.is_active,
        checkpointType: a.checkpoint_type || null,
        country: a.country || '',
        createdAt: a.created_at || null,
        updatedAt: a.updated_at || null,
        salesNav: !!a.sales_nav?.connected,
        recruiter: !!a.recruiter?.connected,
        proxy: a.proxy?.mode || null,
      })),
    });
  }));

  // ---------- Version 2: New Contacts (admins only) ----------
  app.get('/api/v2/new-contacts', requireAdmin, wrap(async (req, res) => {
    const { connections, activities } = await getCtx(req.tenantId);
    const accountId = req.query.account ? String(req.query.account).slice(0, 100) : undefined;
    const kind = ['new_contact', 'post', 'reshare', 'comment', 'reaction', 'activity'].includes(req.query.kind) ? req.query.kind : undefined;
    const { accounts } = await connections.timeline({ accountId, limit: 1 });
    const items = await activities.timeline({ accountId, kind, limit: req.query.limit });
    const watch = await activities.listWatched();
    res.json({ items, accounts, watchedCount: watch.watched.length, autoWatch: watch.autoWatch });
  }));

  // Store each account's whole network (free, from LinkupAPI's cache) so "connected" is right everywhere.
  app.post('/api/v2/linkedin/network-sync', requireAdmin, wrap(async (req, res) => {
    const { connections } = await getCtx(req.tenantId);
    res.json(await connections.fullSyncAll({ force: !!(req.body && req.body.force), timeBudgetMs: 40000 }));
  }));
  app.post('/api/v2/new-contacts/sync', requireAdmin, wrap(async (req, res) => {
    const { connections, outgoing } = await getCtx(req.tenantId);
    const ifStale = !!(req.body && req.body.ifStale);
    const results = await connections.syncAll({ ifStale });
    const { activities } = await getCtx(req.tenantId);
    let feeds = [], watched = null;
    try {
      feeds = await activities.syncFeeds(await connections.linkedinAccounts(), { ifStale });
      watched = await activities.scanWatched({ maxContacts: 5, timeBudgetMs: 25000 });
    } catch (err) { console.error('Activities:', err); }
    // Also retry webhook deliveries that failed earlier.
    try { await outgoing.deliverPending(); } catch (err) { console.error('Webhook deliveries:', err); }
    res.json({ results, feeds, watched });
  }));

  // Continue scanning watched contacts (called repeatedly by the page until none remain).
  app.post('/api/v2/watched/scan', requireAdmin, wrap(async (req, res) => {
    const { activities } = await getCtx(req.tenantId);
    res.json(await activities.scanWatched({ maxContacts: 5, timeBudgetMs: 25000 }));
  }));

  // ---------- Version 2: watched contacts (admins only) ----------
  app.get('/api/v2/watched', requireAdmin, wrap(async (req, res) => {
    const { activities, db } = await getCtx(req.tenantId);
    const { n } = await db.get('SELECT COUNT(*)::int AS n FROM contacts WHERE linkedin_url IS NOT NULL');
    res.json({ ...(await activities.listWatched()), meetingBookedCount: n });
  }));
  app.post('/api/v2/watched', requireAdmin, wrap(async (req, res) => {
    const { activities, db } = await getCtx(req.tenantId);
    const b = req.body || {};
    let list = [];
    if (b.from === 'meeting_booked') {
      list = (await db.all('SELECT first_name, last_name, title, linkedin_url FROM contacts WHERE linkedin_url IS NOT NULL'))
        .map((c) => ({ profile_url: c.linkedin_url, name: `${c.first_name} ${c.last_name}`.trim(), headline: c.title }));
    } else if (b.from === 'new_contacts') {
      list = await db.all('SELECT name, profile_url, job_title AS headline, profile_picture AS picture FROM linkedin_connections WHERE NOT baseline');
    } else {
      const url = normalizeLinkedinUrl(b.profile_url);
      if (!url) throw httpError(400, 'Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
      list = [{ profile_url: url, name: b.name || url.split('/in/')[1], headline: b.headline, picture: b.picture }];
    }
    const added = await activities.addWatched(list, { addedBy: req.user });
    res.json({ added });
  }));
  app.delete('/api/v2/watched/:id', requireAdmin, wrap(async (req, res) => {
    const { activities } = await getCtx(req.tenantId);
    await activities.removeWatched(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.put('/api/v2/watched/settings', requireAdmin, wrap(async (req, res) => {
    const { activities } = await getCtx(req.tenantId);
    await activities.setAutoWatch(!!(req.body && req.body.autoWatch));
    res.json({ autoWatch: await activities.getAutoWatch() });
  }));

  // ---------- Version 2: company matching (admins only) ----------
  const ensureInboundToken = async (db) => {
    let token = await getInboundToken(db);
    if (!token) {
      token = crypto.randomBytes(24).toString('base64url');
      await db.run("INSERT INTO settings (key, value) VALUES ('inbound_company_token', $1) ON CONFLICT (key) DO NOTHING", [token]);
      token = await getInboundToken(db);
    }
    return token;
  };
  const origin = (req) => `${isHttps(req) ? 'https' : 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;

  app.get('/api/v2/companies', requireAdmin, wrap(async (req, res) => {
    const { db, companies } = await getCtx(req.tenantId);
    await companies.processStale().catch((err) => console.error('Company matching:', err));
    const token = await ensureInboundToken(db);
    res.json({ lookups: await companies.list(), inboundUrl: `${origin(req)}/api/inbound/company?token=${token}` });
  }));
  app.get('/api/v2/companies/:id', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx(req.tenantId);
    const r = await companies.get(toId(req.params.id));
    if (!r) throw httpError(404, 'Lookup not found.');
    res.json(r);
  }));
  app.post('/api/v2/companies', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx(req.tenantId);
    const input = parseCompanyInput(req.body || {});
    res.json(await companies.receive(input, { source: 'manual', receivedBy: req.user, force: !!(req.body && req.body.force) }));
  }));
  app.post('/api/v2/companies/:id/rerun', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx(req.tenantId);
    res.json(await companies.process(toId(req.params.id)));
  }));
  app.post('/api/v2/companies/:id/signals', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx(req.tenantId);
    const text = String((req.body && req.body.text) || '').trim();
    if (!text) throw httpError(400, 'The signal text is empty.');
    const id = toId(req.params.id);
    if (!(await companies.get(id))) throw httpError(404, 'The search does not exist.');
    await companies.addSignal(id, text.slice(0, 10000), { source: 'manual', receivedBy: req.user });
    res.json(await companies.get(id));
  }));
  app.delete('/api/v2/companies/:id', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx(req.tenantId);
    await companies.remove(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/companies/token', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const token = crypto.randomBytes(24).toString('base64url');
    await db.run("INSERT INTO settings (key, value) VALUES ('inbound_company_token', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [token]);
    res.json({ inboundUrl: `${origin(req)}/api/inbound/company?token=${token}` });
  }));

  // ---------- Version 2: AI providers (admins only) ----------
  app.get('/api/v2/ai', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx(req.tenantId);
    res.json(await ai.publicConfig());
  }));
  app.put('/api/v2/ai', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json(await ai.saveConfig({ anthropicKey: b.anthropicKey, anthropicWorkspace: b.anthropicWorkspace, openaiKey: b.openaiKey, openaiModel: b.openaiModel, language: b.language }));
  }));
  app.post('/api/v2/ai/test', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx(req.tenantId);
    const provider = req.body && req.body.provider === 'chatgpt' ? 'chatgpt' : 'claude';
    res.json(await ai.test(provider));
  }));

  // ---------- Version 2: context documents (admins only) ----------
  app.get('/api/v2/context', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json({ docs: await prospects.listDocs() });
  }));
  app.post('/api/v2/context', requireAdmin, express.json({ limit: '2mb' }), wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    const b = req.body || {};
    const id = await prospects.saveDoc({ name: b.name, content: b.content, enabled: b.enabled }, req.user);
    res.json({ id, docs: await prospects.listDocs() });
  }));
  app.put('/api/v2/context/:id', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    const b = req.body || {};
    const id = toId(req.params.id);
    if (b.content === undefined && b.name === undefined) await prospects.setDocEnabled(id, b.enabled);
    else await prospects.saveDoc({ id, name: b.name, content: b.content, enabled: b.enabled }, req.user);
    res.json({ docs: await prospects.listDocs() });
  }));
  // "Understand our offering": read the website and write a Context document from it.
  app.post('/api/v2/context/website', requireAdmin, wrap(async (req, res) => {
    const { prospects, ai } = await getCtx(req.tenantId);
    const doc = await websiteToContext({ reader: websiteReader, ai, url: (req.body || {}).url });
    const id = await prospects.saveDoc({ name: doc.name, content: doc.content, enabled: true }, req.user);
    res.json({ id, pages: doc.pages, docs: await prospects.listDocs() });
  }));
  app.delete('/api/v2/context/:id', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    await prospects.deleteDoc(toId(req.params.id));
    res.json({ docs: await prospects.listDocs() });
  }));

  // ---------- Version 2: prospects (admins only) ----------
  app.get('/api/v2/prospects', requireAdmin, wrap(async (req, res) => {
    const { prospects, connections } = await getCtx(req.tenantId);
    const minScore = Math.max(0, Math.min(100, Number(req.query.minScore) || 0));
    const { viewers } = await getCtx(req.tenantId);
    const [data, activity, viewerData, accounts] = await Promise.all([prospects.list({ minScore }),
      prospects.activityList({ level: req.query.activityLevel == null ? undefined : Number(req.query.activityLevel) }),
      viewers.list({ minScore }), connections.linkedinAccounts().catch(() => [])]);
    res.json({ ...data, activity, viewers: viewerData, accounts });
  }));
  app.post('/api/v2/prospects/score', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    const b = req.body || {};
    if (b.lookupId) return res.json(await prospects.scoreCompany(toId(b.lookupId)));
    // Companies first, then watched contacts' activities – one AI request per call.
    const r = await prospects.scorePending({ max: 1, timeBudgetMs: 5000 });
    if (r.scored || r.errors.length) return res.json({ ...r, remaining: r.remaining + await prospects.pendingActivityCount() });
    const { viewers } = await getCtx(req.tenantId);
    try {
      const a = await prospects.scoreActivities();
      if (a.scored) return res.json({ scored: a.scored, remaining: r.remaining + a.remaining + await viewers.pendingCount(), errors: [] });
      const v = await viewers.scorePending();
      res.json({ scored: v.scored, remaining: r.remaining + v.remaining, errors: [] });
    } catch (err) {
      res.json({ scored: 0, remaining: r.remaining + await prospects.pendingActivityCount() + await viewers.pendingCount(), errors: [err.message] });
    }
  }));
  app.put('/api/v2/prospects/activity-level', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json({ level: await prospects.setActivityLevel((req.body || {}).level) });
  }));
  // Profile viewers: fetch new ones (at most every 30 minutes unless forced).
  app.post('/api/v2/prospects/viewers/sync', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx(req.tenantId);
    res.json({ results: await viewers.syncAll({ ifStale: !(req.body && req.body.force) }) });
  }));
  app.post('/api/v2/prospects/viewers/generate', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json(await viewers.generate({ viewerId: toId(b.viewerId), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/viewers/:id/dismiss', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx(req.tenantId);
    await viewers.dismiss(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/prospects/activity/generate', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json(await prospects.generateForActivity({ activityId: toId(b.activityId), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/activity/:id/dismiss', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    await prospects.dismissActivity(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/prospects/generate', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json(await prospects.generate({ lookupId: toId(b.lookupId), personKey: String(b.personKey || ''), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/messages/:id/send', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json(await prospects.send(toId(req.params.id), { text: req.body && req.body.text, user: req.user }));
  }));
  app.post('/api/v2/prospects/messages/:id/discard', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    await prospects.discard(toId(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Version 3: "Who should I work on today?" (all logged-in users) ----------
  app.get('/api/v3/today', wrap(async (req, res) => {
    const { today, connections } = await getCtx(req.tenantId);
    const source = String(req.query.source || 'all');
    const [data, accounts] = await Promise.all([req.query.list ? today.get(toId(req.query.list)) : today.latest(source), connections.linkedinAccounts().catch(() => [])]);
    res.json({ ...(data || { list: null, items: [] }), accounts });
  }));
  app.post('/api/v3/today/build', wrap(async (req, res) => {
    const { today, connections, prospects, viewers } = await getCtx(req.tenantId);
    const source = String((req.body || {}).source || 'all');
    // First judge everything new against the Context, so the list is built on up-to-date scores.
    const scoring = await scoreBeforeBuild({ source, prospects, viewers, timeBudgetMs: 30000 });
    const data = await today.build({ source, user: req.user, criteria: source === 'discover' ? (req.body || {}).criteria : undefined });
    res.json({ ...data, scoring, accounts: await connections.linkedinAccounts().catch(() => []) });
  }));
  // Find new people: the LinkedIn search criteria (suggested by the AI from the Context, editable).
  app.get('/api/v3/discover/criteria', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json({ criteria: await today.getCriteria() });
  }));
  app.post('/api/v3/discover/criteria/suggest', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json({ criteria: await today.suggestCriteria() });
  }));
  app.get('/api/v3/activity-level', wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json({ level: await prospects.getActivityLevel() });
  }));

  /** Scores new activities (and profile viewers) within a time budget; never longer than the budget plus a little. */
  async function scoreBeforeBuild({ source, prospects, viewers, timeBudgetMs }) {
    const deadline = Date.now() + timeBudgetMs;
    const out = { activities: null, viewers: null };
    const jobs = [];
    if (source === 'all' || source === 'activity') {
      jobs.push(prospects.scoreAllActivities({ timeBudgetMs })
        .then((r) => { out.activities = { scored: r.scored, remaining: r.remaining, error: r.errors[0] || null }; })
        .catch((err) => { if (err.status === 400) throw err; out.activities = { error: err.message }; }));
    }
    if (source === 'all' || source === 'viewers') {
      jobs.push((async () => {
        let scored = 0; let remaining = 0;
        // Fetch new viewers from LinkedIn first (at most every 30 minutes per account).
        const sync = await viewers.syncAll({ ifStale: true }).catch((err) => [{ error: err.message }]);
        const fetched = sync.reduce((n, r) => n + (r.added || 0), 0);
        const syncError = sync.find((r) => r.error)?.error || null;
        while (deadline - Date.now() > 15000) {
          const r = await viewers.scorePending();
          scored += r.scored; remaining = r.remaining;
          if (!r.scored) break;
        }
        out.viewers = { scored, remaining, fetched, syncError, stats: await viewers.stats().catch(() => null) };
      })().catch((err) => { if (err.status === 400) throw err; out.viewers = { error: err.message }; }));
    }
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeBudgetMs + 3000); });
    try { await Promise.race([Promise.all(jobs), late]); } finally { clearTimeout(timer); }
    return out;
  }
  app.post('/api/v3/today/items/:id/generate', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json(await today.generate({ itemId: toId(req.params.id), senderAccountId: (req.body || {}).senderAccountId || null, user: req.user }));
  }));
  // Web research on the person and their company (ChatGPT with web search, runs in the background).
  app.post('/api/v3/today/items/:id/research', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json(await today.research({ itemId: toId(req.params.id), user: req.user }));
  }));
  app.get('/api/v3/research/:id', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json(await today.researchStatus(toId(req.params.id)));
  }));
  app.post('/api/v3/today/items/:id/dismiss', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    await today.dismiss(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v3/messages/:id/send', wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json(await prospects.send(toId(req.params.id), { text: req.body && req.body.text, user: req.user }));
  }));
  app.post('/api/v3/messages/:id/unschedule', wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json(await prospects.unschedule(toId(req.params.id)));
  }));
  app.get('/api/v3/scheduled', wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    res.json({ messages: await prospects.scheduledList() });
  }));

  // ---------- Paying by card (Stripe) ----------
  app.post('/api/billing/checkout', requireAdmin, wrap(async (req, res) => {
    const { billing } = await getCtx.root();
    let email = null;
    if (req.account.id) { try { email = (await (await getCtx(req.tenantId)).db.get('SELECT email FROM users WHERE id = $1', [req.account.id]))?.email || null; } catch { email = null; } }
    res.json(await billing.checkout(req.tenantId, { origin: originOf(req), email }));
  }));
  app.post('/api/billing/confirm', wrap(async (req, res) => {
    const { billing } = await getCtx.root();
    res.json({ access: await billing.confirm(req.tenantId, (req.body || {}).sessionId) });
  }));
  app.post('/api/billing/portal', requireAdmin, wrap(async (req, res) => {
    const { billing } = await getCtx.root();
    res.json(await billing.portal(req.tenantId, { origin: originOf(req) }));
  }));

  // ---------- Cool down (contacted, waiting for something new) and the inbox (replies) ----------
  app.get('/api/v3/cooldown', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    res.json(await inbox.cooldownList());
  }));
  app.post('/api/v3/cooldown/release', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    await inbox.release((req.body || {}).key);
    res.json({ ok: true });
  }));
  app.get('/api/v3/inbox', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    let syncError = null;
    // Opening the inbox reads new replies, at most every other minute.
    if (req.query.sync) { try { const r = await inbox.sync({ ifStale: true, minMinutes: 2 }); if (r.errors.length) syncError = r.errors[0]; } catch (err) { syncError = err.message; } }
    const filter = ['outreach', 'all', 'archived'].includes(req.query.filter) ? req.query.filter : 'outreach';
    res.json({ ...(await inbox.list({ filter })), syncError });
  }));
  app.post('/api/v3/inbox/sync', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    res.json(await inbox.sync({ timeBudgetMs: 40000 }));
  }));
  app.get('/api/v3/inbox/:id', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    res.json(await inbox.thread(toId(req.params.id)));
  }));
  app.post('/api/v3/inbox/:id/reply', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    res.json(await inbox.reply(toId(req.params.id), { text: (req.body || {}).text, user: req.user }));
  }));
  app.post('/api/v3/inbox/:id/suggest', wrap(async (req, res) => {
    const { inbox, today } = await getCtx(req.tenantId);
    res.json(await today.suggestReply(await inbox.thread(toId(req.params.id)), { user: req.user }));
  }));
  // What a suggestion was based on (opened in its own window), a new web search, and a new suggestion.
  app.get('/api/v3/suggestions/:id', wrap(async (req, res) => {
    const { today } = await getCtx(req.tenantId);
    res.json(await today.suggestion(toId(req.params.id)));
  }));
  app.post('/api/v3/suggestions/:id/research', wrap(async (req, res) => {
    const { inbox, today } = await getCtx(req.tenantId);
    const sug = await today.suggestion(toId(req.params.id));
    res.json(await today.researchForReply(await inbox.thread(sug.threadId), { user: req.user }));
  }));
  app.post('/api/v3/suggestions/:id/again', wrap(async (req, res) => {
    const { inbox, today } = await getCtx(req.tenantId);
    const sug = await today.suggestion(toId(req.params.id));
    res.json(await today.suggestReply(await inbox.thread(sug.threadId), { user: req.user }));
  }));
  app.post('/api/v3/inbox/:id/archive', wrap(async (req, res) => {
    const { inbox } = await getCtx(req.tenantId);
    await inbox.setArchived(toId(req.params.id), (req.body || {}).archived !== false);
    res.json({ ok: true });
  }));

  // ---------- LinkedIn's sending limits and usage per account (home page) ----------
  app.get('/api/v3/limits', wrap(async (req, res) => {
    const { limits } = await getCtx(req.tenantId);
    res.json(await limits.usage());
  }));
  app.post('/api/v3/limits/:accountId/check', requireAdmin, wrap(async (req, res) => {
    const { limits } = await getCtx(req.tenantId);
    await limits.recheck(String(req.params.accountId));
    res.json(await limits.usage());
  }));
  app.put('/api/v3/limits/:accountId', requireAdmin, wrap(async (req, res) => {
    const { limits } = await getCtx(req.tenantId);
    await limits.setPlan(String(req.params.accountId), String((req.body || {}).plan || ''));
    res.json(await limits.usage());
  }));

  // ---------- Sending schedule (Settings) ----------
  app.get('/api/v3/schedule', wrap(async (req, res) => {
    const { schedule, db } = await getCtx(req.tenantId);
    const waiting = (await db.get("SELECT COUNT(*)::int AS n FROM prospect_messages WHERE status = 'scheduled'")).n;
    res.json({ ...(await schedule.status()), waiting });
  }));
  app.put('/api/v3/schedule', requireAdmin, wrap(async (req, res) => {
    const ctx = await getCtx(req.tenantId);
    await ctx.schedule.save(req.body || {});
    // When the new schedule is open now, queued messages go out right away.
    let sent = null;
    if ((await ctx.schedule.status()).open) sent = await sendQueued(ctx, 15000).catch((err) => ({ error: err.message }));
    const waiting = (await ctx.db.get("SELECT COUNT(*)::int AS n FROM prospect_messages WHERE status = 'scheduled'")).n;
    res.json({ ...(await ctx.schedule.status()), waiting, sent });
  }));
  app.post('/api/v3/messages/:id/discard', wrap(async (req, res) => {
    const { prospects } = await getCtx(req.tenantId);
    await prospects.discard(toId(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Version 2: outgoing webhooks (admins only) ----------
  app.get('/api/v2/webhooks', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    res.json(await outgoing.list());
  }));
  app.post('/api/v2/webhooks', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json({ webhook: await outgoing.create({ name: b.name, url: b.url, accountId: b.account_id, enabled: b.enabled, createdBy: req.user }) });
  }));
  app.put('/api/v2/webhooks/:id', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json({ webhook: await outgoing.update(toId(req.params.id), { name: b.name, url: b.url, accountId: b.account_id, enabled: b.enabled }) });
  }));
  app.delete('/api/v2/webhooks/:id', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    await outgoing.remove(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/webhooks/:id/test', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    res.json(await outgoing.sendTest(toId(req.params.id)));
  }));
  app.post('/api/v2/webhooks/:id/secret', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    res.json(await outgoing.rotateSecret(toId(req.params.id)));
  }));
  app.post('/api/v2/webhook-deliveries/:id/retry', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx(req.tenantId);
    res.json(await outgoing.retry(toId(req.params.id)));
  }));

  // ---------- Platform admin: customers (only playdesc's platform admin) ----------
  const requirePlatformAdmin = (req, res, next) => (req.account.platformAdmin ? next() : res.status(403).json({ error: 'Only the playdesc admin can do this.' }));
  const publicTenant = (t) => ({
    id: t.id, name: t.name, status: t.status, createdAt: t.created_at, createdBy: t.created_by,
    accountIds: t.account_ids, mainAccountId: t.main_account_id, ownLinkupKey: !!t.linkup_api_key, own: t.id === 1,
    plan: t.plan || 'paid', contactName: t.contact_name || '', contactEmail: t.contact_email || '', notes: t.notes || '',
    billing: billingFor(t), paidFrom: t.paid_from || '', billingMethod: t.billing_method || 'invoice', access: accessFor(t),
    stripeCustomer: !!t.stripe_customer_id,
  });
  const originOf = (req) => appUrl || `${isHttps(req) ? 'https' : 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;

  /** Emails an invitation link (when it has an address) and remembers whether it went out. */
  async function deliverInvite(req, { invite, token, tenant }, { newCustomer = false, send = true } = {}) {
    const { tenants } = await getCtx.root();
    const link = `${originOf(req)}/?invite=${token}`;
    let email = { sent: false, skipped: true };
    if (send && invite.email) {
      const msg = inviteEmail({ customer: tenant.name, inviter: req.user, name: invite.name, link, role: invite.role, expiresAt: invite.expires_at, newCustomer });
      email = await mailer.send({ to: invite.email, ...msg });
      invite = (await tenants.markInviteEmail(invite.id, email)) || invite;
      if (!email.sent) console.warn(`Invitation email to customer ${tenant.id} not sent: ${email.error}`);
    }
    return { invite, link, email: { sent: !!email.sent, error: email.error || null, to: invite.email || null, skipped: !!email.skipped } };
  }

  app.get('/api/admin/tenants', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants, db: rootDb } = await getCtx.root();
    const counts = await rootDb.all('SELECT tenant_id, COUNT(*)::int AS n FROM platform.logins GROUP BY tenant_id');
    const invites = await rootDb.all('SELECT tenant_id, COUNT(*)::int AS n FROM platform.invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now() GROUP BY tenant_id');
    const byT = (rows, id) => (rows.find((r) => r.tenant_id === id) || {}).n || 0;
    const list = [];
    for (const t of await tenants.all({ fresh: true })) {
      let lastLogin = null;
      try { lastLogin = (await (await getCtx(t.id)).db.get('SELECT MAX(last_login_at) AS at FROM users')).at; } catch { /* schema missing */ }
      list.push({ ...publicTenant(t), users: byT(counts, t.id) + (t.id === 1 ? users.length : 0), pendingInvites: byT(invites, t.id), lastLogin });
    }
    res.json({ tenants: list, me: req.user, current: req.tenantId, pricing: PRICING });
  }));

  app.get('/api/admin/stripe', requirePlatformAdmin, wrap(async (req, res) => {
    const { billing } = await getCtx.root();
    res.json(await billing.status());
  }));
  app.post('/api/admin/stripe/webhook', requirePlatformAdmin, wrap(async (req, res) => {
    const { billing } = await getCtx.root();
    res.json(await billing.setupWebhook(`${originOf(req)}/api/webhooks/stripe`));
  }));

  app.post('/api/admin/tenants', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const b = req.body || {};
    const t = await tenants.create({ name: b.name, by: req.user, plan: b.plan, contactName: b.contactName, contactEmail: b.contactEmail, notes: b.notes });
    // The contact person becomes the customer's first admin and gets the invitation by email.
    let invitation = null;
    if (t.contact_email) {
      const inv = await tenants.createInvite(t.id, { email: t.contact_email, name: t.contact_name, role: 'admin' }, req.user);
      invitation = await deliverInvite(req, inv, { newCustomer: true, send: b.sendInvite !== false });
    }
    res.json({ tenant: publicTenant(t), invitation, emailConfigured: mailer.configured });
  }));

  // Customers still on the old "every account" setting get an explicit list first, so moving or
  // showing accounts always works on fixed lists that can't overlap.
  const pinLegacyTenants = async (tenants) => {
    for (const o of await tenants.all()) {
      if (!Array.isArray(o.account_ids)) await getCtx(o.id).catch(() => {});
    }
  };

  app.get('/api/admin/tenants/:id/mcp', requirePlatformAdmin, wrap(async (req, res) => {
    res.json({ connectors: (await (await mcpTokens()).list(toId(req.params.id))).map((c) => mcpOut(req, c)) });
  }));
  app.post('/api/admin/tenants/:id/mcp', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    if (!(await tenants.get(toId(req.params.id), { fresh: true }))) throw httpError(404, 'Customer not found.');
    res.json(await mcpCreate(req, toId(req.params.id)));
  }));
  app.delete('/api/admin/tenants/:id/mcp/:cid', requirePlatformAdmin, wrap(async (req, res) => {
    if (!(await (await mcpTokens()).revoke(toId(req.params.id), toId(req.params.cid)))) throw httpError(404, 'Connector not found.');
    res.json({ ok: true });
  }));

  app.get('/api/admin/tenants/:id', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    await pinLegacyTenants(tenants);
    const t = await tenants.get(toId(req.params.id), { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    const ctx = await getCtx(t.id);
    const userRows = await ctx.db.all('SELECT id, name, role, created_by, created_at, last_login_at FROM users ORDER BY lower(name)');
    const invites = await tenants.listInvites(t.id);
    let accounts = [];
    let accountsError = null;
    try {
      const all = await tenants.all();
      const sameKey = (o) => !!o.linkup_api_key === !!t.linkup_api_key && (!o.linkup_api_key || tenants.apiKeyOf(o) === tenants.apiKeyOf(t));
      accounts = (await getCtx.accountsOnKey(t)).map((a) => {
        const owners = all.filter((o) => sameKey(o) && Array.isArray(o.account_ids) && o.account_ids.includes(a.id)).map((o) => o.name);
        return { ...a, usedBy: owners };
      });
    } catch (err) { accountsError = err.message; }
    res.json({
      tenant: publicTenant(t),
      users: [...(t.id === 1 ? users.map((u) => ({ name: u.name, role: 'admin', fixed: true })) : []), ...userRows],
      invites, accounts, accountsError,
      ai: await ctx.ai.publicConfig().then((c) => ({ own: c.claude.configured || c.openai.configured, shared: c.shared })).catch(() => null),
    });
  }));

  app.put('/api/admin/tenants/:id', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    await pinLegacyTenants(tenants);
    const id = toId(req.params.id);
    const b = req.body || {};
    let accountsOnKey;
    if (b.accountIds !== undefined && b.accountIds !== null && b.linkupApiKey === undefined) {
      try { accountsOnKey = new Set((await getCtx.accountsOnKey(await tenants.get(id, { fresh: true }))).map((a) => a.id)); } catch { accountsOnKey = undefined; }
    }
    const t = await tenants.update(id, b, { accountsOnKey });
    if (b.accountIds !== undefined) { try { await (await getCtx.root()).billing.syncQuantity(t.id); } catch (err) { console.error('Stripe quantity:', err.message); } }
    res.json({ tenant: publicTenant(t) });
  }));

  app.delete('/api/admin/tenants/:id', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    await tenants.remove(toId(req.params.id), (req.body || {}).confirm);
    res.json({ ok: true });
  }));

  app.post('/api/admin/tenants/:id/invites', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const inv = await tenants.createInvite(toId(req.params.id), req.body || {}, req.user);
    res.json(await deliverInvite(req, inv, { send: (req.body || {}).send !== false }));
  }));

  app.post('/api/admin/tenants/:id/linkedin/:accountId/disconnect', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const t = await tenants.get(toId(req.params.id), { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    const { linkedin } = await getCtx(t.id);
    res.json(await linkedin.disconnect({ account: { name: req.user, role: 'admin' }, accountId: String(req.params.accountId).slice(0, 100) }));
  }));

  app.post('/api/admin/invites/:id/resend', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const inv = await tenants.renewInvite(toId(req.params.id));
    res.json(await deliverInvite(req, inv));
  }));

  app.delete('/api/admin/invites/:id', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    await tenants.revokeInvite(toId(req.params.id));
    res.json({ ok: true });
  }));

  // Open a customer's app as its admin (to set up Context, check lists …). Back to playdesc with id 1.
  app.post('/api/admin/tenants/:id/open', requirePlatformAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const t = await tenants.get(toId(req.params.id), { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    setSession(req, res, { name: req.account.name, tid: t.id });
    res.json({ ok: true, customer: t.name });
  }));

  // ---------- Invitations within the customer (its admins invite colleagues by email) ----------
  app.get('/api/invites', requireAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const open = (await tenants.listInvites(req.tenantId)).filter((i) => !i.used_at && !i.revoked_at);
    res.json({ invites: open, emailConfigured: mailer.configured });
  }));
  app.post('/api/invites', requireAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    const b = req.body || {};
    if (!String(b.email || '').trim()) throw httpError(400, 'Enter the email address of the person you want to invite.');
    const { db } = await getCtx(req.tenantId);
    const taken = await db.get('SELECT 1 FROM platform.invites WHERE tenant_id = $1 AND lower(email) = lower($2) AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()', [req.tenantId, String(b.email).trim()]);
    if (taken) throw httpError(409, 'That person already has an open invitation – send it again from the list instead.');
    const inv = await tenants.createInvite(req.tenantId, { email: b.email, name: b.name, role: b.role || 'user' }, req.user);
    res.json(await deliverInvite(req, inv));
  }));
  app.post('/api/invites/:id/resend', requireAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    res.json(await deliverInvite(req, await tenants.renewInvite(toId(req.params.id), req.tenantId)));
  }));
  app.delete('/api/invites/:id', requireAdmin, wrap(async (req, res) => {
    const { tenants } = await getCtx.root();
    if (!await tenants.revokeInvite(toId(req.params.id), req.tenantId)) throw httpError(404, 'Invitation not found.');
    res.json({ ok: true });
  }));

  // ---------- Users (admins only) ----------
  app.get('/api/users', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const rows = await db.all('SELECT id, name, role, created_by, created_at, last_login_at FROM users ORDER BY lower(name)');
    res.json({ users: rows, fixed: req.tenantId === 1 ? users.map((u) => ({ name: u.name, role: 'admin' })) : [], me: req.account });
  }));

  app.post('/api/users', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const b = req.body || {};
    const name = validateName(b.name);
    if (envUser(name)) throw httpError(409, `"${name}" already exists as a fixed account.`);
    const { tenants } = await getCtx.root();
    // Login names are unique across all customers (the name decides which account you log in to).
    if (await db.get('SELECT 1 FROM users WHERE lower(name) = lower($1)', [name]) || await tenants.nameTaken(name)) throw httpError(409, `The login name "${name}" is already taken.`);
    const row = await db.get(
      'INSERT INTO users (name, password_hash, role, created_by) VALUES ($1, $2, $3, $4) RETURNING id, name, role, created_by, created_at, last_login_at',
      [name, hashPassword(validatePassword(b.password)), validateRole(b.role), req.user]
    );
    await tenants.setLogin(req.tenantId, row.id, name);
    res.json({ user: row });
  }));

  app.put('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const id = toId(req.params.id);
    const existing = await db.get('SELECT * FROM users WHERE id = $1', [id]);
    if (!existing) throw httpError(404, 'User not found.');
    const b = req.body || {};
    const name = b.name !== undefined ? validateName(b.name) : existing.name;
    const role = b.role !== undefined ? validateRole(b.role) : existing.role;
    if (name.toLowerCase() !== existing.name.toLowerCase()) {
      const { tenants } = await getCtx.root();
      if (envUser(name) || await db.get('SELECT 1 FROM users WHERE lower(name) = lower($1) AND id <> $2', [name, id])
        || await tenants.nameTaken(name, { exceptTenant: req.tenantId, exceptUser: id })) {
        throw httpError(409, `The login name "${name}" is already taken.`);
      }
    }
    if (existing.role === 'admin' && role !== 'admin' && (!users.length || req.tenantId !== 1)) {
      const { n } = await db.get("SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND id <> $1", [id]);
      if (!n) throw httpError(400, 'There must be at least one admin.');
    }
    const hash = b.password ? hashPassword(validatePassword(b.password)) : existing.password_hash;
    const row = await db.get('UPDATE users SET name = $1, role = $2, password_hash = $3 WHERE id = $4 RETURNING id, name, role, created_by, created_at, last_login_at',
      [name, role, hash, id]);
    await (await getCtx.root()).tenants.setLogin(req.tenantId, id, name);
    res.json({ user: row });
  }));

  app.delete('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const id = toId(req.params.id);
    if (req.account.id === id) throw httpError(400, 'You cannot delete your own account.');
    await db.run('DELETE FROM users WHERE id = $1', [id]);
    await (await getCtx.root()).tenants.removeLogin(req.tenantId, id);
    res.json({ ok: true });
  }));

  // ---------- Contacts ----------
  const contactCols = 'id, first_name, last_name, company, title, linkedin_url, email, phone, connection_status, status_checked_at, created_at';
  const getContactRow = (db, id) => db.get(`SELECT ${contactCols} FROM contacts WHERE id = $1`, [id]);

  app.get('/api/contacts', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const term = String(req.query.q || '').trim();
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const status = String(req.query.status || '');
    const words = term.split(/\s+/).filter(Boolean).slice(0, 6);
    const params = words.map((w) => `%${w.replace(/[\\%_]/g, '\\$&')}%`);
    const conds = words.map((_, i) => `(first_name || ' ' || last_name || ' ' || company || ' ' || email) ILIKE $${i + 1}`);
    if (status === 'no_url') conds.push('linkedin_url IS NULL');
    else if (['connected', 'pending_sent', 'pending_received', 'not_connected', 'unknown'].includes(status)) {
      params.push(status);
      conds.push(`linkedin_url IS NOT NULL AND connection_status = $${params.length}`);
    }
    params.push(limit);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const order = term ? 'first_name, last_name' : 'created_at DESC, id DESC';
    const rows = await db.all(`SELECT ${contactCols} FROM contacts ${where} ORDER BY ${order} LIMIT $${params.length}`, params);
    const { n: total } = await db.get('SELECT COUNT(*)::int AS n FROM contacts');
    res.json({ contacts: rows, total });
  }));

  app.get('/api/contacts/:id', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const c = await getContactRow(db, toId(req.params.id));
    if (!c) throw httpError(404, 'Contact not found.');
    const history = await db.all('SELECT * FROM outreach WHERE contact_id = $1 ORDER BY id DESC', [c.id]);
    res.json({ contact: c, history });
  }));

  async function upsertContact(db, c) {
    if (c.linkedin_url) {
      const row = await db.get(
        `INSERT INTO contacts (first_name, last_name, company, title, linkedin_url, email, phone) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (linkedin_url) DO UPDATE SET first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
           company = COALESCE(NULLIF(EXCLUDED.company, ''), contacts.company), title = COALESCE(NULLIF(EXCLUDED.title, ''), contacts.title),
           email = COALESCE(NULLIF(EXCLUDED.email, ''), contacts.email), phone = COALESCE(NULLIF(EXCLUDED.phone, ''), contacts.phone), updated_at = now()
         RETURNING id, (xmax = 0) AS created`,
        [c.first_name, c.last_name, c.company, c.title, c.linkedin_url, c.email, c.phone]
      );
      return { id: row.id, created: row.created };
    }
    // Without a URL: avoid duplicates by name + company.
    const existing = await db.get(
      'SELECT id FROM contacts WHERE linkedin_url IS NULL AND lower(first_name) = lower($1) AND lower(last_name) = lower($2) AND lower(company) = lower($3)',
      [c.first_name, c.last_name, c.company]
    );
    if (existing) return { id: existing.id, created: false };
    const row = await db.get('INSERT INTO contacts (first_name, last_name, company, title, linkedin_url, email, phone) VALUES ($1, $2, $3, $4, NULL, $5, $6) RETURNING id',
      [c.first_name, c.last_name, c.company, c.title, c.email, c.phone]);
    return { id: row.id, created: true };
  }

  app.post('/api/contacts/import', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const { csv } = req.body || {};
    if (!csv || typeof csv !== 'string') throw httpError(400, 'No CSV data was sent.');
    let parsed;
    try { parsed = csvToContacts(csv); } catch (e) { throw httpError(400, e.message); }
    if (parsed.contacts.length > 5000) throw httpError(400, 'Max 5,000 people per import – split the file.');
    let created = 0, updated = 0;
    for (const c of parsed.contacts) ((await upsertContact(db, c)).created ? created++ : updated++);
    const withoutUrl = parsed.contacts.filter((c) => !c.linkedin_url).length;
    res.json({ created, updated, withoutUrl, skipped: parsed.skipped, unknownHeaders: parsed.unknownHeaders });
  }));

  app.post('/api/contacts', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const b = req.body || {};
    const c = cleanContact(b);
    if (!c.first_name && !c.last_name) throw httpError(400, 'Name is required.');
    if (b.linkedin_url && !c.linkedin_url) throw httpError(400, 'Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
    const { id } = await upsertContact(db, c);
    res.json({ contact: await getContactRow(db, id) });
  }));

  app.put('/api/contacts/:id', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const existing = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!existing) throw httpError(404, 'Contact not found.');
    const b = req.body || {};
    const c = cleanContact({ ...existing, ...b });
    if (b.linkedin_url && !c.linkedin_url) throw httpError(400, 'Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
    if (c.linkedin_url) {
      const dup = await db.get('SELECT id FROM contacts WHERE linkedin_url = $1 AND id <> $2', [c.linkedin_url, existing.id]);
      if (dup) throw httpError(409, 'Another contact already has that LinkedIn URL.');
    }
    const urlChanged = c.linkedin_url !== existing.linkedin_url;
    await db.run(
      `UPDATE contacts SET first_name = $1, last_name = $2, company = $3, title = $4, linkedin_url = $5, email = $6, phone = $7,
        connection_status = CASE WHEN $8 THEN 'unknown' ELSE connection_status END,
        status_checked_at = CASE WHEN $8 THEN NULL ELSE status_checked_at END,
        profile_urn = CASE WHEN $8 THEN NULL ELSE profile_urn END, updated_at = now() WHERE id = $9`,
      [c.first_name, c.last_name, c.company, c.title, c.linkedin_url, c.email, c.phone, urlChanged, existing.id]
    );
    res.json({ contact: await getContactRow(db, existing.id) });
  }));

  app.delete('/api/contacts/:id', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    await db.run('DELETE FROM contacts WHERE id = $1', [toId(req.params.id)]);
    res.json({ ok: true });
  }));

  app.post('/api/contacts/:id/check', wrap(async (req, res) => {
    const { db, outreach } = await getCtx(req.tenantId);
    const c = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!c) throw httpError(404, 'Contact not found.');
    res.json({ connection_status: await outreach.refreshStatus(c) });
  }));

  app.get('/api/contacts/:id/conversation', wrap(async (req, res) => {
    const { db, linkup } = await getCtx(req.tenantId);
    const c = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!c) throw httpError(404, 'Contact not found.');
    if (!c.linkedin_url) return res.json({ messages: [], nextCursor: null, total: 0 });
    const cursor = req.query.cursor ? String(req.query.cursor).slice(0, 40) : undefined;
    const r = await linkup.getConversation(c.linkedin_url, { count: 20, cursor });
    res.json({
      nextCursor: r.nextCursor,
      total: r.total,
      messages: r.messages.map((m) => ({
        text: m.text || '',
        timestamp: m.timestamp,
        isMe: !!(m.sender_info && m.sender_info.is_me),
        sender: m.sender || [m.sender_info?.first_name, m.sender_info?.last_name].filter(Boolean).join(' '),
        type: m.message_type || 'TEXT',
        attachments: (m.attachments || []).map((a) => ({ type: a.type, name: a.name })),
      })),
    });
  }));

  app.post('/api/contacts/:id/find-linkedin', wrap(async (req, res) => {
    const { db, linkup } = await getCtx(req.tenantId);
    const c = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!c) throw httpError(404, 'Contact not found.');
    res.json({ profiles: await linkup.searchPeople({ firstName: c.first_name, lastName: c.last_name, company: c.company }) });
  }));

  // ---------- Templates ----------
  app.get('/api/templates', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    res.json({ templates: await db.all('SELECT * FROM templates ORDER BY sort_order, id') });
  }));
  app.post('/api/templates', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const t = cleanTemplate(req.body);
    const row = await db.get(
      'INSERT INTO templates (name, body, invite_note, sort_order) VALUES ($1, $2, $3, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM templates)) RETURNING *',
      [t.name, t.body, t.invite_note]
    );
    res.json({ template: row });
  }));
  app.put('/api/templates/:id', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const t = cleanTemplate(req.body);
    const row = await db.get('UPDATE templates SET name = $1, body = $2, invite_note = $3 WHERE id = $4 RETURNING *', [t.name, t.body, t.invite_note, toId(req.params.id)]);
    if (!row) throw httpError(404, 'Template not found.');
    res.json({ template: row });
  }));
  app.delete('/api/templates/:id', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    await db.run('DELETE FROM templates WHERE id = $1', [toId(req.params.id)]);
    res.json({ ok: true });
  }));

  // ---------- Outreach ----------
  app.post('/api/outreach', wrap(async (req, res) => {
    const { outreach } = await getCtx(req.tenantId);
    const b = req.body || {};
    res.json(await outreach.startOutreach({
      contactId: toId(b.contact_id),
      templateId: b.template_id ? toId(b.template_id) : null,
      messageText: b.message_text,
      inviteNote: b.invite_note,
      meetingAt: b.meeting_at,
      createdBy: req.user,
    }));
  }));

  app.get('/api/outreach', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const rows = await db.all(`SELECT o.*, c.first_name, c.last_name, c.company, c.linkedin_url
      FROM outreach o JOIN contacts c ON c.id = o.contact_id ORDER BY o.id DESC LIMIT 200`);
    res.json({ outreach: rows });
  }));

  app.post('/api/outreach/:id/cancel', wrap(async (req, res) => {
    const { db } = await getCtx(req.tenantId);
    const n = await db.run("UPDATE outreach SET status = 'cancelled' WHERE id = $1 AND status = 'waiting_for_accept'", [toId(req.params.id)]);
    if (!n) throw httpError(409, 'This message is no longer waiting and cannot be cancelled.');
    res.json({ ok: true });
  }));

  app.post('/api/outreach/process', wrap(async (req, res) => {
    const { outreach } = await getCtx(req.tenantId);
    res.json(await outreach.processWaiting());
  }));

  // ---------- Settings: connect the LinkupAPI webhook ----------
  app.post('/api/settings/webhook', wrap(async (req, res) => {
    const { db, linkup } = await getCtx(req.tenantId);
    const origin = `${isHttps(req) ? 'https' : 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
    if (!linkup.mock && !origin.startsWith('https://')) throw httpError(400, 'The webhook requires the app to be reachable over https (e.g. on Vercel).');
    const url = `${origin}/api/webhooks/linkup`;
    const data = await linkup.createWebhook(url);
    if (!data.secret) throw httpError(502, 'LinkupAPI returned no signing secret for the webhook.');
    const upsert = 'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()';
    await db.run(upsert, ['webhook_secret', data.secret]);
    await db.run(upsert, ['webhook_url', url]);
    await db.run(upsert, ['webhook_id', String(data.webhook_id || '')]);
    res.json({ url });
  }));

  // ---------- Static files (locally; on Vercel public/ is served directly) and errors ----------
  if (serveStatic) {
    app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'admin.html')));
    app.use(express.static(path.join(__dirname, '..', 'public')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status && (err.status < 500 || err.status === 503) ? err.status : err.name === 'LinkupError' ? 502 : 500;
    if (status >= 500) console.error(err);
    const msg = err.name === 'LinkupError' ? `LinkedIn/LinkupAPI: ${err.message}`
      : status >= 500 && status !== 503 ? `Something went wrong on the server: ${err.message}` : err.message;
    res.status(status).json({ error: msg });
  });

  return app;
}

function toId(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, 'Invalid id.');
  return n;
}

function safeEqual(given, expected) {
  const a = crypto.createHash('sha256').update(String(given ?? '')).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function cleanContact(b) {
  const s = (v, max = 200) => String(v ?? '').trim().slice(0, max);
  return {
    first_name: s(b.first_name),
    last_name: s(b.last_name),
    company: s(b.company),
    title: s(b.title),
    linkedin_url: normalizeLinkedinUrl(b.linkedin_url),
    email: s(b.email),
    phone: s(b.phone, 50),
  };
}

function cleanTemplate(b = {}) {
  const t = {
    name: String(b.name || '').trim().slice(0, 100),
    body: String(b.body || '').trim(),
    invite_note: String(b.invite_note || '').trim(),
  };
  if (!t.name) throw httpError(400, 'The template needs a name.');
  if (!t.body) throw httpError(400, 'The template needs a message text.');
  return t;
}

module.exports = { createApp };
