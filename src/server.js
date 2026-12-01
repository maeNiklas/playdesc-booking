const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb } = require('./db');
const { createLinkupClient, createMockClient } = require('./linkup');
const { createOutreachService, httpError, INVITE_NOTE_MAX } = require('./outreach');
const { csvToContacts, normalizeLinkedinUrl } = require('./csv');

function createApp({ db, linkup, outreach, appPassword, users = [], sessionSecret }) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  // ---------- Inloggning (ett gemensamt lösenord + bokarens namn) ----------
  const COOKIE = 'pd_session';
  const sign = (v) => crypto.createHmac('sha256', sessionSecret).update(v).digest('base64url');
  const makeToken = (name) => {
    const payload = Buffer.from(JSON.stringify({ name, exp: Date.now() + 14 * 86400000 })).toString('base64url');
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
  const cookieAttrs = (req) => `Path=/; HttpOnly; SameSite=Lax${req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  app.post('/api/login', (req, res) => {
    const { password, name } = req.body || {};
    let n = String(name || '').trim().slice(0, 80);
    if (!n) return res.status(400).json({ error: 'Fyll i ditt namn.' });
    if (users.length) {
      // Namngivna användare: namnet måste finnas och lösenordet höra till just det namnet.
      const u = users.find((x) => x.name.toLowerCase() === n.toLowerCase());
      if (!u || !safeEqual(password, u.password)) return res.status(401).json({ error: 'Fel namn eller lösenord.' });
      n = u.name;
    } else if (!appPassword || !safeEqual(password, appPassword)) {
      return res.status(401).json({ error: 'Fel lösenord.' });
    }
    res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeToken(n))}; Max-Age=${14 * 86400}; ${cookieAttrs(req)}`);
    res.json({ name: n });
  });
  app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieAttrs(req)}`);
    res.json({ ok: true });
  });

  app.use('/api', (req, res, next) => {
    const s = readToken(getCookie(req));
    if (!s) return res.status(401).json({ error: 'Inte inloggad.' });
    req.user = s.name;
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  app.get('/api/me', (req, res) => res.json({ name: req.user, mock: !!linkup.mock, inviteNoteMax: INVITE_NOTE_MAX }));

  // ---------- Kontakter ----------
  const contactCols = 'id, first_name, last_name, company, title, linkedin_url, email, phone, connection_status, status_checked_at, created_at';

  app.get('/api/contacts', (req, res) => {
    const term = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    let rows;
    if (term) {
      const words = term.split(/\s+/).filter(Boolean);
      const cond = words.map(() => "(lower(first_name || ' ' || last_name || ' ' || company || ' ' || email) LIKE ?)").join(' AND ');
      rows = db.prepare(`SELECT ${contactCols} FROM contacts WHERE ${cond} ORDER BY first_name, last_name LIMIT ?`)
        .all(...words.map((w) => `%${w}%`), limit);
    } else {
      rows = db.prepare(`SELECT ${contactCols} FROM contacts ORDER BY created_at DESC, id DESC LIMIT ?`).all(limit);
    }
    const total = db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n;
    res.json({ contacts: rows, total });
  });

  app.get('/api/contacts/:id', (req, res) => {
    const c = db.prepare(`SELECT ${contactCols} FROM contacts WHERE id = ?`).get(req.params.id);
    if (!c) throw httpError(404, 'Kontakten finns inte.');
    const history = db.prepare('SELECT * FROM outreach WHERE contact_id = ? ORDER BY id DESC').all(c.id);
    res.json({ contact: c, history });
  });

  const upsertContact = (c) => {
    if (c.linkedin_url) {
      const existing = db.prepare('SELECT id FROM contacts WHERE linkedin_url = ?').get(c.linkedin_url);
      if (existing) {
        db.prepare(`UPDATE contacts SET first_name = ?, last_name = ?, company = COALESCE(NULLIF(?, ''), company), title = COALESCE(NULLIF(?, ''), title),
          email = COALESCE(NULLIF(?, ''), email), phone = COALESCE(NULLIF(?, ''), phone), updated_at = datetime('now') WHERE id = ?`)
          .run(c.first_name, c.last_name, c.company, c.title, c.email, c.phone, existing.id);
        return { id: existing.id, created: false };
      }
    } else {
      // Utan URL: undvik dubbletter på namn + företag.
      const existing = db.prepare('SELECT id FROM contacts WHERE linkedin_url IS NULL AND lower(first_name) = lower(?) AND lower(last_name) = lower(?) AND lower(company) = lower(?)')
        .get(c.first_name, c.last_name, c.company);
      if (existing) return { id: existing.id, created: false };
    }
    const r = db.prepare('INSERT INTO contacts (first_name, last_name, company, title, linkedin_url, email, phone) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(c.first_name, c.last_name, c.company, c.title, c.linkedin_url, c.email, c.phone);
    return { id: Number(r.lastInsertRowid), created: true };
  };

  app.post('/api/contacts/import', (req, res) => {
    const { csv } = req.body || {};
    if (!csv || typeof csv !== 'string') throw httpError(400, 'Ingen CSV-data skickades.');
    let parsed;
    try { parsed = csvToContacts(csv); } catch (e) { throw httpError(400, e.message); }
    let created = 0, updated = 0;
    db.exec('BEGIN');
    try {
      for (const c of parsed.contacts) (upsertContact(c).created ? created++ : updated++);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const withoutUrl = parsed.contacts.filter((c) => !c.linkedin_url).length;
    res.json({ created, updated, withoutUrl, skipped: parsed.skipped, unknownHeaders: parsed.unknownHeaders });
  });

  app.post('/api/contacts', (req, res) => {
    const b = req.body || {};
    const c = cleanContact(b);
    if (!c.first_name && !c.last_name) throw httpError(400, 'Namn saknas.');
    if (b.linkedin_url && !c.linkedin_url) throw httpError(400, 'Ogiltig LinkedIn-URL. Den ska se ut som https://www.linkedin.com/in/namn');
    const { id } = upsertContact(c);
    res.json({ contact: db.prepare(`SELECT ${contactCols} FROM contacts WHERE id = ?`).get(id) });
  });

  app.put('/api/contacts/:id', (req, res) => {
    const existing = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
    if (!existing) throw httpError(404, 'Kontakten finns inte.');
    const b = req.body || {};
    const c = cleanContact({ ...existing, ...b });
    if (b.linkedin_url && !c.linkedin_url) throw httpError(400, 'Ogiltig LinkedIn-URL. Den ska se ut som https://www.linkedin.com/in/namn');
    if (c.linkedin_url) {
      const dup = db.prepare('SELECT id FROM contacts WHERE linkedin_url = ? AND id != ?').get(c.linkedin_url, existing.id);
      if (dup) throw httpError(409, 'En annan kontakt har redan den LinkedIn-URL:en.');
    }
    const urlChanged = c.linkedin_url !== existing.linkedin_url;
    db.prepare(`UPDATE contacts SET first_name = ?, last_name = ?, company = ?, title = ?, linkedin_url = ?, email = ?, phone = ?,
      connection_status = CASE WHEN ? THEN 'unknown' ELSE connection_status END,
      status_checked_at = CASE WHEN ? THEN NULL ELSE status_checked_at END, updated_at = datetime('now') WHERE id = ?`)
      .run(c.first_name, c.last_name, c.company, c.title, c.linkedin_url, c.email, c.phone, urlChanged ? 1 : 0, urlChanged ? 1 : 0, existing.id);
    res.json({ contact: db.prepare(`SELECT ${contactCols} FROM contacts WHERE id = ?`).get(existing.id) });
  });

  app.delete('/api/contacts/:id', (req, res) => {
    db.prepare('DELETE FROM contacts WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/contacts/:id/check', wrap(async (req, res) => {
    const c = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
    if (!c) throw httpError(404, 'Kontakten finns inte.');
    const status = await outreach.refreshStatus(c);
    res.json({ connection_status: status });
  }));

  app.post('/api/contacts/:id/find-linkedin', wrap(async (req, res) => {
    const c = db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
    if (!c) throw httpError(404, 'Kontakten finns inte.');
    const profiles = await linkup.searchPeople({ firstName: c.first_name, lastName: c.last_name, company: c.company });
    res.json({ profiles });
  }));

  // ---------- Mallar ----------
  app.get('/api/templates', (req, res) => {
    res.json({ templates: db.prepare('SELECT * FROM templates ORDER BY sort_order, id').all() });
  });
  app.post('/api/templates', (req, res) => {
    const t = cleanTemplate(req.body);
    const order = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM templates').get().n;
    const r = db.prepare('INSERT INTO templates (name, body, invite_note, sort_order) VALUES (?, ?, ?, ?)').run(t.name, t.body, t.invite_note, order);
    res.json({ template: db.prepare('SELECT * FROM templates WHERE id = ?').get(r.lastInsertRowid) });
  });
  app.put('/api/templates/:id', (req, res) => {
    const t = cleanTemplate(req.body);
    const r = db.prepare('UPDATE templates SET name = ?, body = ?, invite_note = ? WHERE id = ?').run(t.name, t.body, t.invite_note, req.params.id);
    if (!r.changes) throw httpError(404, 'Mallen finns inte.');
    res.json({ template: db.prepare('SELECT * FROM templates WHERE id = ?').get(req.params.id) });
  });
  app.delete('/api/templates/:id', (req, res) => {
    db.prepare('DELETE FROM templates WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // ---------- Utskick ----------
  app.post('/api/outreach', wrap(async (req, res) => {
    const b = req.body || {};
    const result = await outreach.startOutreach({
      contactId: Number(b.contact_id),
      templateId: b.template_id ? Number(b.template_id) : null,
      messageText: b.message_text,
      inviteNote: b.invite_note,
      meetingAt: b.meeting_at,
      createdBy: req.user,
    });
    res.json(result);
  }));

  app.get('/api/outreach', (req, res) => {
    const rows = db.prepare(`SELECT o.*, c.first_name, c.last_name, c.company, c.linkedin_url
      FROM outreach o JOIN contacts c ON c.id = o.contact_id ORDER BY o.id DESC LIMIT 200`).all();
    res.json({ outreach: rows });
  });

  app.post('/api/outreach/:id/cancel', (req, res) => {
    const r = db.prepare("UPDATE outreach SET status = 'cancelled' WHERE id = ? AND status = 'waiting_for_accept'").run(req.params.id);
    if (!r.changes) throw httpError(409, 'Utskicket väntar inte längre och kan inte avbrytas.');
    res.json({ ok: true });
  });

  app.post('/api/outreach/process', wrap(async (req, res) => {
    res.json(await outreach.processWaiting());
  }));

  // ---------- Statiska filer och fel ----------
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status && err.status < 500 ? err.status : err.name === 'LinkupError' ? 502 : 500;
    if (status >= 500) console.error(err);
    const msg = err.name === 'LinkupError' ? `LinkedIn/LinkupAPI: ${err.message}` : status >= 500 ? 'Något gick fel på servern.' : err.message;
    res.status(status).json({ error: msg });
  });

  return app;
}

function safeEqual(given, expected) {
  const a = crypto.createHash('sha256').update(String(given ?? '')).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Tolkar APP_USERS, t.ex. "Niklas:hemligt;Lisa:annat". */
function parseUsers(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1 || i === pair.length - 1) throw new Error(`Ogiltig post i APP_USERS: "${pair.split(':')[0]}" – formatet är namn:lösenord`);
    return { name: pair.slice(0, i).trim(), password: pair.slice(i + 1) };
  });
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
  if (!t.name) throw httpError(400, 'Mallen behöver ett namn.');
  if (!t.body) throw httpError(400, 'Mallen behöver en meddelandetext.');
  return t;
}

function main() {
  const env = process.env;
  const mock = env.LINKUP_MOCK === '1' || env.LINKUP_MOCK === 'true';
  const appPassword = env.APP_PASSWORD;
  const users = parseUsers(env.APP_USERS);
  if (!appPassword && !users.length) {
    console.error('APP_USERS (eller APP_PASSWORD) måste vara satt (se .env.example).');
    process.exit(1);
  }
  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString('hex');
    console.warn('SESSION_SECRET saknas – använder en tillfällig nyckel (alla loggas ut vid omstart).');
  }
  const db = openDb(env.DB_PATH || path.join(__dirname, '..', 'data', 'app.db'));
  const linkup = mock ? createMockClient() : createLinkupClient({ apiKey: env.LINKUP_API_KEY, accountId: env.LINKUP_ACCOUNT_ID });
  const outreach = createOutreachService({ db, linkup, inviteExpiryDays: Number(env.INVITE_EXPIRY_DAYS) || 30 });
  const app = createApp({ db, linkup, outreach, appPassword, users, sessionSecret });
  if (env.TRUST_PROXY) app.set('trust proxy', env.TRUST_PROXY);

  const port = Number(env.PORT) || 3000;
  app.listen(port, () => console.log(`Kör på http://localhost:${port}${mock ? ' (TESTLÄGE – inget skickas till LinkedIn)' : ''}`));

  // Bakgrundsjobb: kolla väntande connect-förfrågningar och skicka meddelandet när de accepterats.
  const intervalMin = Math.max(Number(env.POLL_INTERVAL_MINUTES) || 30, 1);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await outreach.processWaiting();
      if (r.checked) console.log(`Uppföljning: ${r.checked} kontrollerade, ${r.sent} skickade, ${r.expired} utgångna, ${r.errors} fel`);
    } catch (e) {
      console.error('Uppföljningsjobbet misslyckades:', e);
    } finally {
      running = false;
    }
  };
  setInterval(tick, intervalMin * 60000);
  setTimeout(tick, 10000);
}

if (require.main === module) main();

module.exports = { createApp, parseUsers };
