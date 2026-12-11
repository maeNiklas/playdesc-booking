const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { httpError, INVITE_NOTE_MAX } = require('./outreach');
const { csvToContacts, normalizeLinkedinUrl } = require('./csv');
const { verifyWebhookSignature } = require('./linkup');
const { hashPassword, verifyPassword, validateName, validatePassword, validateRole } = require('./users');
const { parseCompanyInput, lookupResponse } = require('./companies');

/**
 * Builds the Express app. getCtx() returns { db, linkup, outreach } (created once per process/cold start).
 * config: { users, appPassword, sessionSecret, cronSecret }
 */
function createApp({ getCtx, users = [], appPassword, sessionSecret, cronSecret, serveStatic = true }) {
  const app = express();
  app.disable('x-powered-by');

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // ---------- Webhook from LinkupAPI (before JSON parsing: the signature needs the raw body) ----------
  app.post('/api/webhooks/linkup', express.raw({ type: '*/*', limit: '2mb' }), wrap(async (req, res) => {
    const { db, outreach } = await getCtx();
    const secret = (await db.get("SELECT value FROM settings WHERE key = 'webhook_secret'"))?.value;
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
    if (!verifyWebhookSignature(secret, req.headers, raw)) return res.status(401).json({ error: 'Invalid signature' });
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
    const ev = payload.event || {};
    if (ev.type !== 'accepted_invitation') return res.json({ ignored: ev.type || 'unknown' });
    const result = await outreach.handleAcceptedConnections(ev.new_connections || []);
    const ctx = await getCtx();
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
    const { outreach } = await getCtx();
    const r = await outreach.processWaiting();
    const ctx = await getCtx();
    if (ctx.connections) {
      try { r.newContacts = await ctx.connections.syncAll(); } catch (err) { r.newContactsError = err.message; }
      try { r.network = await ctx.connections.fullSyncAll({ timeBudgetMs: 15000 }); } catch (err) { r.networkError = err.message; }
    }
    if (ctx.activities && ctx.connections) {
      try {
        r.feeds = await ctx.activities.syncFeeds(await ctx.connections.linkedinAccounts());
        r.watched = await ctx.activities.scanWatched({ maxContacts: 8, timeBudgetMs: 30000 });
      } catch (err) { r.activitiesError = err.message; }
    }
    if (ctx.prospects) {
      // Judge new activities of watched contacts against the Context so they show up under Prospects.
      try { r.activityScores = await ctx.prospects.scoreActivities(); } catch (err) { r.activityScoresError = err.message; }
    }
    if (ctx.viewers) {
      try {
        r.viewers = await ctx.viewers.syncAll();
        r.viewerScores = await ctx.viewers.scorePending();
      } catch (err) { r.viewersError = err.message; }
    }
    if (ctx.outgoing) {
      try { r.webhooks = await ctx.outgoing.deliverPending(); } catch (err) { r.webhooksError = err.message; }
    }
    console.log(`Scheduled follow-up: ${r.checked} checked, ${r.sent} sent, ${r.expired} expired, ${r.errors} errors`);
    res.json(r);
  }));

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
    const { db, companies } = await getCtx();
    const expected = await getInboundToken(db);
    const given = String(req.query.token || req.headers['x-playdesc-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '');
    if (!expected || !given || !safeEqual(given, expected)) return res.status(401).json({ error: 'Invalid or missing token.' });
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

  app.post('/api/login', wrap(async (req, res) => {
    const { password, name } = req.body || {};
    const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!n) return res.status(400).json({ error: 'Please enter your name.' });
    const { db } = await getCtx();
    let session = null;
    const dbUser = await db.get('SELECT * FROM users WHERE lower(name) = lower($1)', [n]);
    if (dbUser) {
      if (verifyPassword(password, dbUser.password_hash)) {
        session = { uid: dbUser.id, name: dbUser.name };
        await db.run('UPDATE users SET last_login_at = now() WHERE id = $1', [dbUser.id]);
      }
    } else if (users.length) {
      const u = envUser(n);
      if (u && safeEqual(password, u.password)) session = { name: u.name };
    } else if (appPassword && safeEqual(password, appPassword)) {
      session = { name: n };
    }
    if (!session) return res.status(401).json({ error: users.length || dbUser ? 'Wrong name or password.' : 'Wrong password.' });
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken(session))}; Max-Age=${14 * 86400}; ${cookieAttrs(req)}`);
    res.json({ name: session.name });
  }));
  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieAttrs(req)}`);
    res.json({ ok: true });
  });

  app.use('/api', wrap(async (req, res, next) => {
    const s = readToken(getCookie(req));
    if (!s) return res.status(401).json({ error: 'Not logged in.' });
    if (s.uid) {
      // Account in the database: check that it still exists (deleted users are logged out immediately).
      const { db } = await getCtx();
      const u = await db.get('SELECT id, name, role FROM users WHERE id = $1', [s.uid]);
      if (!u) return res.status(401).json({ error: 'This account no longer exists.' });
      req.account = { id: u.id, name: u.name, role: u.role, fixed: false };
    } else {
      if (users.length && !envUser(s.name)) return res.status(401).json({ error: 'This account no longer exists.' });
      req.account = { id: null, name: s.name, role: 'admin', fixed: true };
    }
    req.user = req.account.name;
    next();
  }));

  const requireAdmin = (req, res, next) => (req.account.role === 'admin' ? next() : res.status(403).json({ error: 'Only admins can do this.' }));

  app.get('/api/me', wrap(async (req, res) => {
    const { linkup, db } = await getCtx();
    const webhook = await db.get("SELECT value, updated_at FROM settings WHERE key = 'webhook_url'");
    res.json({
      name: req.user, role: req.account.role, canChangePassword: !req.account.fixed,
      mock: !!linkup.mock, inviteNoteMax: INVITE_NOTE_MAX, webhook: webhook ? { url: webhook.value, since: webhook.updated_at } : null,
    });
  }));

  app.post('/api/me/password', wrap(async (req, res) => {
    if (req.account.fixed) throw httpError(400, 'Your account is defined in Vercel (APP_USERS) – change the password there.');
    const { db } = await getCtx();
    const { current, password } = req.body || {};
    const u = await db.get('SELECT password_hash FROM users WHERE id = $1', [req.account.id]);
    if (!verifyPassword(current, u.password_hash)) throw httpError(400, 'Current password is incorrect.');
    await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(validatePassword(password)), req.account.id]);
    res.json({ ok: true });
  }));

  // ---------- Version 2: LinkedIn Setup (admins only) ----------
  app.get('/api/v2/linkedin/accounts', requireAdmin, wrap(async (req, res) => {
    const { linkup } = await getCtx();
    const { items, total } = await linkup.listAccounts();
    res.json({
      total,
      activeAccountId: linkup.accountId || null,
      accounts: items.map((a) => ({
        id: a.account_id,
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
    const { connections, activities } = await getCtx();
    const accountId = req.query.account ? String(req.query.account).slice(0, 100) : undefined;
    const kind = ['new_contact', 'post', 'reshare', 'comment', 'reaction', 'activity'].includes(req.query.kind) ? req.query.kind : undefined;
    const { accounts } = await connections.timeline({ accountId, limit: 1 });
    const items = await activities.timeline({ accountId, kind, limit: req.query.limit });
    const watch = await activities.listWatched();
    res.json({ items, accounts, watchedCount: watch.watched.length, autoWatch: watch.autoWatch });
  }));

  // Store each account's whole network (free, from LinkupAPI's cache) so "connected" is right everywhere.
  app.post('/api/v2/linkedin/network-sync', requireAdmin, wrap(async (req, res) => {
    const { connections } = await getCtx();
    res.json(await connections.fullSyncAll({ force: !!(req.body && req.body.force), timeBudgetMs: 40000 }));
  }));
  app.post('/api/v2/new-contacts/sync', requireAdmin, wrap(async (req, res) => {
    const { connections, outgoing } = await getCtx();
    const ifStale = !!(req.body && req.body.ifStale);
    const results = await connections.syncAll({ ifStale });
    const { activities } = await getCtx();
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
    const { activities } = await getCtx();
    res.json(await activities.scanWatched({ maxContacts: 5, timeBudgetMs: 25000 }));
  }));

  // ---------- Version 2: watched contacts (admins only) ----------
  app.get('/api/v2/watched', requireAdmin, wrap(async (req, res) => {
    const { activities, db } = await getCtx();
    const { n } = await db.get('SELECT COUNT(*)::int AS n FROM contacts WHERE linkedin_url IS NOT NULL');
    res.json({ ...(await activities.listWatched()), meetingBookedCount: n });
  }));
  app.post('/api/v2/watched', requireAdmin, wrap(async (req, res) => {
    const { activities, db } = await getCtx();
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
    const { activities } = await getCtx();
    await activities.removeWatched(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.put('/api/v2/watched/settings', requireAdmin, wrap(async (req, res) => {
    const { activities } = await getCtx();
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
    const { db, companies } = await getCtx();
    await companies.processStale().catch((err) => console.error('Company matching:', err));
    const token = await ensureInboundToken(db);
    res.json({ lookups: await companies.list(), inboundUrl: `${origin(req)}/api/inbound/company?token=${token}` });
  }));
  app.get('/api/v2/companies/:id', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx();
    const r = await companies.get(toId(req.params.id));
    if (!r) throw httpError(404, 'Lookup not found.');
    res.json(r);
  }));
  app.post('/api/v2/companies', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx();
    const input = parseCompanyInput(req.body || {});
    res.json(await companies.receive(input, { source: 'manual', receivedBy: req.user, force: !!(req.body && req.body.force) }));
  }));
  app.post('/api/v2/companies/:id/rerun', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx();
    res.json(await companies.process(toId(req.params.id)));
  }));
  app.post('/api/v2/companies/:id/signals', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx();
    const text = String((req.body && req.body.text) || '').trim();
    if (!text) throw httpError(400, 'The signal text is empty.');
    const id = toId(req.params.id);
    if (!(await companies.get(id))) throw httpError(404, 'The search does not exist.');
    await companies.addSignal(id, text.slice(0, 10000), { source: 'manual', receivedBy: req.user });
    res.json(await companies.get(id));
  }));
  app.delete('/api/v2/companies/:id', requireAdmin, wrap(async (req, res) => {
    const { companies } = await getCtx();
    await companies.remove(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/companies/token', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx();
    const token = crypto.randomBytes(24).toString('base64url');
    await db.run("INSERT INTO settings (key, value) VALUES ('inbound_company_token', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [token]);
    res.json({ inboundUrl: `${origin(req)}/api/inbound/company?token=${token}` });
  }));

  // ---------- Version 2: AI providers (admins only) ----------
  app.get('/api/v2/ai', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx();
    res.json(await ai.publicConfig());
  }));
  app.put('/api/v2/ai', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx();
    const b = req.body || {};
    res.json(await ai.saveConfig({ anthropicKey: b.anthropicKey, anthropicWorkspace: b.anthropicWorkspace, openaiKey: b.openaiKey, openaiModel: b.openaiModel, language: b.language }));
  }));
  app.post('/api/v2/ai/test', requireAdmin, wrap(async (req, res) => {
    const { ai } = await getCtx();
    const provider = req.body && req.body.provider === 'chatgpt' ? 'chatgpt' : 'claude';
    res.json(await ai.test(provider));
  }));

  // ---------- Version 2: context documents (admins only) ----------
  app.get('/api/v2/context', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    res.json({ docs: await prospects.listDocs() });
  }));
  app.post('/api/v2/context', requireAdmin, express.json({ limit: '2mb' }), wrap(async (req, res) => {
    const { prospects } = await getCtx();
    const b = req.body || {};
    const id = await prospects.saveDoc({ name: b.name, content: b.content, enabled: b.enabled }, req.user);
    res.json({ id, docs: await prospects.listDocs() });
  }));
  app.put('/api/v2/context/:id', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    const b = req.body || {};
    const id = toId(req.params.id);
    if (b.content === undefined && b.name === undefined) await prospects.setDocEnabled(id, b.enabled);
    else await prospects.saveDoc({ id, name: b.name, content: b.content, enabled: b.enabled }, req.user);
    res.json({ docs: await prospects.listDocs() });
  }));
  app.delete('/api/v2/context/:id', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    await prospects.deleteDoc(toId(req.params.id));
    res.json({ docs: await prospects.listDocs() });
  }));

  // ---------- Version 2: prospects (admins only) ----------
  app.get('/api/v2/prospects', requireAdmin, wrap(async (req, res) => {
    const { prospects, connections } = await getCtx();
    const minScore = Math.max(0, Math.min(100, Number(req.query.minScore) || 0));
    const { viewers } = await getCtx();
    const [data, activity, viewerData, accounts] = await Promise.all([prospects.list({ minScore }),
      prospects.activityList({ level: req.query.activityLevel == null ? undefined : Number(req.query.activityLevel) }),
      viewers.list({ minScore }), connections.linkedinAccounts().catch(() => [])]);
    res.json({ ...data, activity, viewers: viewerData, accounts });
  }));
  app.post('/api/v2/prospects/score', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    const b = req.body || {};
    if (b.lookupId) return res.json(await prospects.scoreCompany(toId(b.lookupId)));
    // Companies first, then watched contacts' activities – one AI request per call.
    const r = await prospects.scorePending({ max: 1, timeBudgetMs: 5000 });
    if (r.scored || r.errors.length) return res.json({ ...r, remaining: r.remaining + await prospects.pendingActivityCount() });
    const { viewers } = await getCtx();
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
    const { prospects } = await getCtx();
    res.json({ level: await prospects.setActivityLevel((req.body || {}).level) });
  }));
  // Profile viewers: fetch new ones (at most every 30 minutes unless forced).
  app.post('/api/v2/prospects/viewers/sync', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx();
    res.json({ results: await viewers.syncAll({ ifStale: !(req.body && req.body.force) }) });
  }));
  app.post('/api/v2/prospects/viewers/generate', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx();
    const b = req.body || {};
    res.json(await viewers.generate({ viewerId: toId(b.viewerId), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/viewers/:id/dismiss', requireAdmin, wrap(async (req, res) => {
    const { viewers } = await getCtx();
    await viewers.dismiss(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/prospects/activity/generate', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    const b = req.body || {};
    res.json(await prospects.generateForActivity({ activityId: toId(b.activityId), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/activity/:id/dismiss', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    await prospects.dismissActivity(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/prospects/generate', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    const b = req.body || {};
    res.json(await prospects.generate({ lookupId: toId(b.lookupId), personKey: String(b.personKey || ''), senderAccountId: b.senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v2/prospects/messages/:id/send', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    res.json(await prospects.send(toId(req.params.id), { text: req.body && req.body.text, user: req.user }));
  }));
  app.post('/api/v2/prospects/messages/:id/discard', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    await prospects.discard(toId(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Version 3: "Who should I work on today?" (admins only) ----------
  app.get('/api/v3/today', requireAdmin, wrap(async (req, res) => {
    const { today, connections } = await getCtx();
    const source = String(req.query.source || 'all');
    const [data, accounts] = await Promise.all([req.query.list ? today.get(toId(req.query.list)) : today.latest(source), connections.linkedinAccounts().catch(() => [])]);
    res.json({ ...(data || { list: null, items: [] }), accounts });
  }));
  app.post('/api/v3/today/build', requireAdmin, wrap(async (req, res) => {
    const { today, connections } = await getCtx();
    const data = await today.build({ source: String((req.body || {}).source || 'all'), user: req.user });
    res.json({ ...data, accounts: await connections.linkedinAccounts().catch(() => []) });
  }));
  app.post('/api/v3/today/items/:id/generate', requireAdmin, wrap(async (req, res) => {
    const { today } = await getCtx();
    res.json(await today.generate({ itemId: toId(req.params.id), senderAccountId: (req.body || {}).senderAccountId || null, user: req.user }));
  }));
  app.post('/api/v3/today/items/:id/dismiss', requireAdmin, wrap(async (req, res) => {
    const { today } = await getCtx();
    await today.dismiss(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v3/messages/:id/send', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    res.json(await prospects.send(toId(req.params.id), { text: req.body && req.body.text, user: req.user }));
  }));
  app.post('/api/v3/messages/:id/discard', requireAdmin, wrap(async (req, res) => {
    const { prospects } = await getCtx();
    await prospects.discard(toId(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Version 2: outgoing webhooks (admins only) ----------
  app.get('/api/v2/webhooks', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    res.json(await outgoing.list());
  }));
  app.post('/api/v2/webhooks', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    const b = req.body || {};
    res.json({ webhook: await outgoing.create({ name: b.name, url: b.url, accountId: b.account_id, enabled: b.enabled, createdBy: req.user }) });
  }));
  app.put('/api/v2/webhooks/:id', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    const b = req.body || {};
    res.json({ webhook: await outgoing.update(toId(req.params.id), { name: b.name, url: b.url, accountId: b.account_id, enabled: b.enabled }) });
  }));
  app.delete('/api/v2/webhooks/:id', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    await outgoing.remove(toId(req.params.id));
    res.json({ ok: true });
  }));
  app.post('/api/v2/webhooks/:id/test', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    res.json(await outgoing.sendTest(toId(req.params.id)));
  }));
  app.post('/api/v2/webhooks/:id/secret', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    res.json(await outgoing.rotateSecret(toId(req.params.id)));
  }));
  app.post('/api/v2/webhook-deliveries/:id/retry', requireAdmin, wrap(async (req, res) => {
    const { outgoing } = await getCtx();
    res.json(await outgoing.retry(toId(req.params.id)));
  }));

  // ---------- Users (admins only) ----------
  app.get('/api/users', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx();
    const rows = await db.all('SELECT id, name, role, created_by, created_at, last_login_at FROM users ORDER BY lower(name)');
    res.json({ users: rows, fixed: users.map((u) => ({ name: u.name, role: 'admin' })), me: req.account });
  }));

  app.post('/api/users', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx();
    const b = req.body || {};
    const name = validateName(b.name);
    if (envUser(name)) throw httpError(409, `"${name}" already exists as a fixed account.`);
    if (await db.get('SELECT 1 FROM users WHERE lower(name) = lower($1)', [name])) throw httpError(409, `A user named "${name}" already exists.`);
    const row = await db.get(
      'INSERT INTO users (name, password_hash, role, created_by) VALUES ($1, $2, $3, $4) RETURNING id, name, role, created_by, created_at, last_login_at',
      [name, hashPassword(validatePassword(b.password)), validateRole(b.role), req.user]
    );
    res.json({ user: row });
  }));

  app.put('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx();
    const id = toId(req.params.id);
    const existing = await db.get('SELECT * FROM users WHERE id = $1', [id]);
    if (!existing) throw httpError(404, 'User not found.');
    const b = req.body || {};
    const name = b.name !== undefined ? validateName(b.name) : existing.name;
    const role = b.role !== undefined ? validateRole(b.role) : existing.role;
    if (name.toLowerCase() !== existing.name.toLowerCase()) {
      if (envUser(name) || await db.get('SELECT 1 FROM users WHERE lower(name) = lower($1) AND id <> $2', [name, id])) {
        throw httpError(409, `A user named "${name}" already exists.`);
      }
    }
    if (existing.role === 'admin' && role !== 'admin' && !users.length) {
      const { n } = await db.get("SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND id <> $1", [id]);
      if (!n) throw httpError(400, 'There must be at least one admin.');
    }
    const hash = b.password ? hashPassword(validatePassword(b.password)) : existing.password_hash;
    const row = await db.get('UPDATE users SET name = $1, role = $2, password_hash = $3 WHERE id = $4 RETURNING id, name, role, created_by, created_at, last_login_at',
      [name, role, hash, id]);
    res.json({ user: row });
  }));

  app.delete('/api/users/:id', requireAdmin, wrap(async (req, res) => {
    const { db } = await getCtx();
    const id = toId(req.params.id);
    if (req.account.id === id) throw httpError(400, 'You cannot delete your own account.');
    await db.run('DELETE FROM users WHERE id = $1', [id]);
    res.json({ ok: true });
  }));

  // ---------- Contacts ----------
  const contactCols = 'id, first_name, last_name, company, title, linkedin_url, email, phone, connection_status, status_checked_at, created_at';
  const getContactRow = (db, id) => db.get(`SELECT ${contactCols} FROM contacts WHERE id = $1`, [id]);

  app.get('/api/contacts', wrap(async (req, res) => {
    const { db } = await getCtx();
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
    const { db } = await getCtx();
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
    const { db } = await getCtx();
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
    const { db } = await getCtx();
    const b = req.body || {};
    const c = cleanContact(b);
    if (!c.first_name && !c.last_name) throw httpError(400, 'Name is required.');
    if (b.linkedin_url && !c.linkedin_url) throw httpError(400, 'Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
    const { id } = await upsertContact(db, c);
    res.json({ contact: await getContactRow(db, id) });
  }));

  app.put('/api/contacts/:id', wrap(async (req, res) => {
    const { db } = await getCtx();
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
    const { db } = await getCtx();
    await db.run('DELETE FROM contacts WHERE id = $1', [toId(req.params.id)]);
    res.json({ ok: true });
  }));

  app.post('/api/contacts/:id/check', wrap(async (req, res) => {
    const { db, outreach } = await getCtx();
    const c = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!c) throw httpError(404, 'Contact not found.');
    res.json({ connection_status: await outreach.refreshStatus(c) });
  }));

  app.get('/api/contacts/:id/conversation', wrap(async (req, res) => {
    const { db, linkup } = await getCtx();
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
    const { db, linkup } = await getCtx();
    const c = await db.get('SELECT * FROM contacts WHERE id = $1', [toId(req.params.id)]);
    if (!c) throw httpError(404, 'Contact not found.');
    res.json({ profiles: await linkup.searchPeople({ firstName: c.first_name, lastName: c.last_name, company: c.company }) });
  }));

  // ---------- Templates ----------
  app.get('/api/templates', wrap(async (req, res) => {
    const { db } = await getCtx();
    res.json({ templates: await db.all('SELECT * FROM templates ORDER BY sort_order, id') });
  }));
  app.post('/api/templates', wrap(async (req, res) => {
    const { db } = await getCtx();
    const t = cleanTemplate(req.body);
    const row = await db.get(
      'INSERT INTO templates (name, body, invite_note, sort_order) VALUES ($1, $2, $3, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM templates)) RETURNING *',
      [t.name, t.body, t.invite_note]
    );
    res.json({ template: row });
  }));
  app.put('/api/templates/:id', wrap(async (req, res) => {
    const { db } = await getCtx();
    const t = cleanTemplate(req.body);
    const row = await db.get('UPDATE templates SET name = $1, body = $2, invite_note = $3 WHERE id = $4 RETURNING *', [t.name, t.body, t.invite_note, toId(req.params.id)]);
    if (!row) throw httpError(404, 'Template not found.');
    res.json({ template: row });
  }));
  app.delete('/api/templates/:id', wrap(async (req, res) => {
    const { db } = await getCtx();
    await db.run('DELETE FROM templates WHERE id = $1', [toId(req.params.id)]);
    res.json({ ok: true });
  }));

  // ---------- Outreach ----------
  app.post('/api/outreach', wrap(async (req, res) => {
    const { outreach } = await getCtx();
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
    const { db } = await getCtx();
    const rows = await db.all(`SELECT o.*, c.first_name, c.last_name, c.company, c.linkedin_url
      FROM outreach o JOIN contacts c ON c.id = o.contact_id ORDER BY o.id DESC LIMIT 200`);
    res.json({ outreach: rows });
  }));

  app.post('/api/outreach/:id/cancel', wrap(async (req, res) => {
    const { db } = await getCtx();
    const n = await db.run("UPDATE outreach SET status = 'cancelled' WHERE id = $1 AND status = 'waiting_for_accept'", [toId(req.params.id)]);
    if (!n) throw httpError(409, 'This message is no longer waiting and cannot be cancelled.');
    res.json({ ok: true });
  }));

  app.post('/api/outreach/process', wrap(async (req, res) => {
    const { outreach } = await getCtx();
    res.json(await outreach.processWaiting());
  }));

  // ---------- Settings: connect the LinkupAPI webhook ----------
  app.post('/api/settings/webhook', wrap(async (req, res) => {
    const { db, linkup } = await getCtx();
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
  if (serveStatic) app.use(express.static(path.join(__dirname, '..', 'public')));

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
