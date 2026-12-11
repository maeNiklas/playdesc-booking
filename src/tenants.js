// Customers ("tenants"). Every customer is its own copy of the system: its own Postgres schema with
// all tables (contacts, Context, AI keys, watched contacts, lists, messages, users …), its own
// LinkedIn accounts and its own users. Only the platform admin (playdesc) manages customers.
const crypto = require('node:crypto');
const { httpError } = require('./outreach');
const { ensureTenantSchema } = require('./db');
const { createSecretBox } = require('./ai');

const INVITE_DAYS = 14;
const PLANS = ['free', 'paid'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_COLS = 'id, tenant_id, email, name, role, created_by, created_at, expires_at, used_at, used_by, revoked_at, email_sent_at, email_error';

/** Checks and cleans the customer details from the admin form. Only the given fields are returned. */
function customerFields(b = {}) {
  const out = {};
  if (b.plan !== undefined) {
    if (!PLANS.includes(b.plan)) throw httpError(400, 'Pick Free or Paid.');
    out.plan = b.plan;
  }
  if (b.contactName !== undefined) out.contact_name = String(b.contactName || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  if (b.contactEmail !== undefined) {
    const e = String(b.contactEmail || '').trim().toLowerCase().slice(0, 200);
    if (e && !EMAIL_RE.test(e)) throw httpError(400, 'Invalid email address.');
    out.contact_email = e;
  }
  if (b.notes !== undefined) out.notes = String(b.notes || '').trim().slice(0, 2000);
  if (b.paidFrom !== undefined) {
    const d = String(b.paidFrom || '').trim();
    if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(new Date(`${d}T12:00:00Z`).getTime()))) throw httpError(400, 'Pick a valid date for when the account becomes paid.');
    out.paid_from = d || null;
  }
  if (b.billingMethod !== undefined) {
    if (!['invoice', 'stripe'].includes(b.billingMethod)) throw httpError(400, 'Pick invoice or card (Stripe).');
    out.billing_method = b.billingMethod;
  }
  return out;
}
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function createTenantsService({ db, secret, log = console.log }) {
  const box = createSecretBox(`${secret}:linkup`);
  let cache = null; // { at, rows }

  const parse = (t) => (t ? {
    ...t,
    account_ids: t.account_ids == null ? null : (typeof t.account_ids === 'string' ? JSON.parse(t.account_ids) : t.account_ids),
  } : null);

  async function all({ fresh = false } = {}) {
    if (!fresh && cache && Date.now() - cache.at < 15000) return cache.rows;
    const rows = (await db.all('SELECT * FROM platform.tenants ORDER BY id')).map(parse);
    cache = { at: Date.now(), rows };
    return rows;
  }
  const invalidate = () => { cache = null; };

  async function get(id, opts) {
    return (await all(opts)).find((t) => t.id === Number(id)) || null;
  }

  /** The customer's own LinkupAPI key, or null for playdesc's key. Never returned to the browser. */
  function apiKeyOf(t) { return t.linkup_api_key ? box.open(t.linkup_api_key) : null; }

  /**
   * Which LinkedIn accounts a customer may use. An explicit list is used as is; NULL (only playdesc's own
   * customer by default) means every account on the key that isn't assigned to another customer on the same key.
   */
  async function allowedAccounts(t) {
    if (Array.isArray(t.account_ids)) return new Set(t.account_ids);
    const taken = new Set();
    for (const o of await all()) {
      if (o.id === t.id || !Array.isArray(o.account_ids) || !!o.linkup_api_key !== !!t.linkup_api_key) continue;
      if (o.linkup_api_key && apiKeyOf(o) !== apiKeyOf(t)) continue;
      o.account_ids.forEach((a) => taken.add(a));
    }
    return { has: (a) => !taken.has(a), all: true };
  }

  /** The customer a LinkedIn account belongs to (for incoming LinkupAPI webhooks). Null when no one has it. */
  async function tenantForAccount(accountId) {
    const rows = await all();
    return rows.find((t) => Array.isArray(t.account_ids) && t.account_ids.includes(accountId))
      || rows.find((t) => t.account_ids == null) || null; // only before the old default is pinned
  }

  /**
   * Gives a customer that still has "every account no one else has" (the old default for your own company)
   * an explicit list of the accounts it has right now. From then on, accounts are only ever added to a
   * customer when one of its people connects it, or when you move it in admin – so customers never mix.
   */
  async function pinAccounts(t, accountIdsOnKey, defaultAccountId = null) {
    if (Array.isArray(t.account_ids)) return t;
    const allowed = await allowedAccounts(t);
    const ids = accountIdsOnKey.filter((a) => allowed.has(a));
    const main = t.main_account_id && ids.includes(t.main_account_id) ? t.main_account_id
      : defaultAccountId && ids.includes(defaultAccountId) ? defaultAccountId : ids[0] || null;
    await db.run('UPDATE platform.tenants SET account_ids = $1::jsonb, main_account_id = $2 WHERE id = $3 AND account_ids IS NULL', [JSON.stringify(ids), main, t.id]);
    invalidate();
    log(`LinkedIn accounts pinned for ${t.name}: ${ids.length}`);
    return get(t.id, { fresh: true });
  }

  /** Gives a customer back its own default account (from Vercel) when its list is empty and no other customer has it. */
  async function reclaimDefault(t, accountId) {
    if (!accountId || !Array.isArray(t.account_ids) || t.account_ids.length) return t;
    for (const o of await all({ fresh: true })) {
      if (o.id === t.id || !Array.isArray(o.account_ids) || !o.account_ids.includes(accountId)) continue;
      if (!!o.linkup_api_key === !!t.linkup_api_key && (!o.linkup_api_key || apiKeyOf(o) === apiKeyOf(t))) return t;
    }
    await db.run("UPDATE platform.tenants SET account_ids = $1::jsonb, main_account_id = $2 WHERE id = $3 AND account_ids = '[]'::jsonb", [JSON.stringify([accountId]), accountId, t.id]);
    invalidate();
    log(`Default LinkedIn account given back to ${t.name}`);
    return get(t.id, { fresh: true });
  }

  async function create({ name, by, ...details }) {
    const n = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
    if (!n) throw httpError(400, 'The customer needs a name.');
    const fields = customerFields(details);
    if (await db.get('SELECT 1 FROM platform.tenants WHERE lower(name) = lower($1)', [n])) throw httpError(409, `A customer named "${n}" already exists.`);
    const row = await db.get("INSERT INTO platform.tenants (name, schema_name, account_ids, created_by) VALUES ($1, 'pending-' || md5(random()::text), '[]'::jsonb, $2) RETURNING id", [n, by || '']);
    const schemaName = `t_${row.id}`;
    await db.run('UPDATE platform.tenants SET schema_name = $1 WHERE id = $2', [schemaName, row.id]);
    await setFields(row.id, fields);
    try {
      await ensureTenantSchema(db, schemaName);
    } catch (err) {
      await db.run('DELETE FROM platform.tenants WHERE id = $1', [row.id]);
      throw err;
    }
    invalidate();
    log(`Customer created: ${n} (${schemaName})`);
    return get(row.id, { fresh: true });
  }

  async function setFields(id, fields) {
    for (const [col, v] of Object.entries(fields)) await db.run(`UPDATE platform.tenants SET ${col} = $1 WHERE id = $2`, [v, id]);
  }

  async function update(id, b = {}, { accountsOnKey } = {}) {
    const t = await get(id, { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    await setFields(t.id, customerFields(b));
    if (b.name !== undefined) {
      const n = String(b.name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
      if (!n) throw httpError(400, 'The customer needs a name.');
      if (await db.get('SELECT 1 FROM platform.tenants WHERE lower(name) = lower($1) AND id <> $2', [n, t.id])) throw httpError(409, `A customer named "${n}" already exists.`);
      await db.run('UPDATE platform.tenants SET name = $1 WHERE id = $2', [n, t.id]);
    }
    if (b.status !== undefined) {
      if (!['active', 'paused'].includes(b.status)) throw httpError(400, 'Invalid status.');
      if (t.id === 1 && b.status !== 'active') throw httpError(400, "Your own company's account can't be paused.");
      await db.run('UPDATE platform.tenants SET status = $1 WHERE id = $2', [b.status, t.id]);
    }
    if (b.linkupApiKey !== undefined) {
      const k = String(b.linkupApiKey || '').trim();
      if (k && (k.length < 10 || k.length > 300 || /\s/.test(k))) throw httpError(400, "That doesn't look like a LinkupAPI key.");
      await db.run('UPDATE platform.tenants SET linkup_api_key = $1 WHERE id = $2', [k ? box.seal(k) : null, t.id]);
    }
    if (b.accountIds !== undefined) {
      let ids = b.accountIds;
      if (ids === null) {
        throw httpError(400, 'Pick the LinkedIn accounts this customer may use.');
      } else {
        if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string' || x.length > 100)) throw httpError(400, 'Invalid account list.');
        ids = [...new Set(ids)];
        if (accountsOnKey) {
          const unknown = ids.filter((x) => !accountsOnKey.has(x));
          if (unknown.length) throw httpError(400, `Unknown LinkedIn account: ${unknown.join(', ')}`);
        }
      }
      await db.run('UPDATE platform.tenants SET account_ids = $1::jsonb WHERE id = $2', [JSON.stringify(ids), t.id]);
      // An account belongs to one customer only: giving it to this one takes it from any other on the same key.
      for (const o of await all({ fresh: true })) {
        if (o.id === t.id || !Array.isArray(o.account_ids) || !!o.linkup_api_key !== !!t.linkup_api_key) continue;
        if (o.linkup_api_key && apiKeyOf(o) !== apiKeyOf(t)) continue;
        const keep = o.account_ids.filter((a) => !ids.includes(a));
        if (keep.length === o.account_ids.length) continue;
        const main = keep.includes(o.main_account_id) ? o.main_account_id : keep[0] || null;
        await db.run('UPDATE platform.tenants SET account_ids = $1::jsonb, main_account_id = $2 WHERE id = $3', [JSON.stringify(keep), main, o.id]);
        log(`LinkedIn account moved from ${o.name} to ${t.name}`);
      }
      const main = b.mainAccountId !== undefined ? b.mainAccountId : t.main_account_id;
      if (ids && main && !ids.includes(main)) b.mainAccountId = ids[0] || null;
    }
    if (b.mainAccountId !== undefined) {
      const m = b.mainAccountId ? String(b.mainAccountId) : null;
      await db.run('UPDATE platform.tenants SET main_account_id = $1 WHERE id = $2', [m, t.id]);
    }
    invalidate();
    return get(t.id, { fresh: true });
  }

  async function remove(id, confirmName) {
    const t = await get(id, { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    if (t.id === 1 || t.schema_name === 'public') throw httpError(400, "Your own company's account can't be deleted.");
    if (String(confirmName || '').trim() !== t.name) throw httpError(400, 'Type the exact customer name to confirm.');
    if (!/^t_[0-9]+$/.test(t.schema_name)) throw httpError(500, 'Unexpected schema name.');
    await db.run(`DROP SCHEMA IF EXISTS "${t.schema_name}" CASCADE`);
    await db.run('DELETE FROM platform.tenants WHERE id = $1', [t.id]);
    invalidate();
    log(`Customer deleted: ${t.name} (${t.schema_name})`);
  }

  // ---------- Logins (login name -> customer) ----------
  const loginFor = (name) => db.get('SELECT * FROM platform.logins WHERE name_lower = lower($1)', [String(name || '').trim()]);
  async function nameTaken(name, { exceptTenant, exceptUser } = {}) {
    const l = await loginFor(name);
    return !!l && !(l.tenant_id === exceptTenant && l.user_id === exceptUser);
  }
  async function setLogin(tenantId, userId, name) {
    await db.run('DELETE FROM platform.logins WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
    await db.run('INSERT INTO platform.logins (name_lower, tenant_id, user_id) VALUES (lower($1), $2, $3)', [name, tenantId, userId]);
  }
  const removeLogin = (tenantId, userId) => db.run('DELETE FROM platform.logins WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);

  // ---------- Invites ----------
  async function createInvite(tenantId, { email, name, role }, by) {
    const t = await get(tenantId, { fresh: true });
    if (!t) throw httpError(404, 'Customer not found.');
    const e = String(email || '').trim().toLowerCase().slice(0, 200);
    if (e && !EMAIL_RE.test(e)) throw httpError(400, 'Invalid email address.');
    const r = role || 'admin';
    if (!['admin', 'user'].includes(r)) throw httpError(400, 'Invalid role.');
    const token = crypto.randomBytes(24).toString('base64url');
    const row = await db.get(`INSERT INTO platform.invites (tenant_id, token_hash, email, name, role, created_by, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, now() + interval '${INVITE_DAYS} days') RETURNING ${INVITE_COLS}`,
    [t.id, hashToken(token), e, String(name || '').trim().slice(0, 80), r, by || '']);
    return { invite: row, token, tenant: t };
  }
  const listInvites = (tenantId) => db.all(`SELECT ${INVITE_COLS} FROM platform.invites WHERE tenant_id = $1 ORDER BY id DESC LIMIT 50`, [tenantId]);
  /** Withdraws an open invitation (only within the given customer, when one is given). */
  const revokeInvite = (id, tenantId = null) => db.run('UPDATE platform.invites SET revoked_at = now() WHERE id = $1 AND used_at IS NULL AND ($2::int IS NULL OR tenant_id = $2)', [id, tenantId]);
  /**
   * A fresh link for an open invitation (to send it again): only the hash of the token is stored, so the
   * old link stops working and the invitation is valid for another 14 days.
   */
  async function renewInvite(id, tenantId = null) {
    const inv = await db.get('SELECT * FROM platform.invites WHERE id = $1 AND ($2::int IS NULL OR tenant_id = $2)', [id, tenantId]);
    if (!inv) throw httpError(404, 'Invitation not found.');
    if (inv.used_at) throw httpError(410, 'This invitation has already been used.');
    if (inv.revoked_at) throw httpError(410, 'This invitation has been withdrawn.');
    const token = crypto.randomBytes(24).toString('base64url');
    const row = await db.get(`UPDATE platform.invites SET token_hash = $2, expires_at = now() + interval '${INVITE_DAYS} days', email_sent_at = NULL, email_error = NULL
      WHERE id = $1 RETURNING ${INVITE_COLS}`, [id, hashToken(token)]);
    return { invite: row, token, tenant: await get(inv.tenant_id, { fresh: true }) };
  }
  /** Remembers whether the invitation email went out. */
  async function markInviteEmail(id, { sent, error }) {
    return db.get(`UPDATE platform.invites SET email_sent_at = CASE WHEN $2 THEN now() ELSE email_sent_at END, email_error = $3
      WHERE id = $1 RETURNING ${INVITE_COLS}`, [id, !!sent, sent ? null : String(error || 'Not sent').slice(0, 500)]);
  }

  /** A usable invite for a token, with its customer – or an error that says why not. */
  async function inviteByToken(token) {
    const inv = await db.get('SELECT * FROM platform.invites WHERE token_hash = $1', [hashToken(token)]);
    if (!inv) throw httpError(404, 'This invitation link is not valid.');
    if (inv.revoked_at) throw httpError(410, 'This invitation has been withdrawn.');
    if (inv.used_at) throw httpError(410, 'This invitation has already been used – log in instead.');
    if (new Date(inv.expires_at) < new Date()) throw httpError(410, 'This invitation has expired. Ask playdesc for a new one.');
    const t = await get(inv.tenant_id, { fresh: true });
    if (!t || t.status !== 'active') throw httpError(410, 'This account is not active.');
    return { invite: inv, tenant: t };
  }
  async function markInviteUsed(id, byName) {
    const n = await db.run('UPDATE platform.invites SET used_at = now(), used_by = $2 WHERE id = $1 AND used_at IS NULL', [id, byName]);
    if (!n) throw httpError(410, 'This invitation has already been used.');
  }

  return {
    all, get, invalidate, create, update, remove, apiKeyOf, allowedAccounts, tenantForAccount, pinAccounts, reclaimDefault,
    loginFor, nameTaken, setLogin, removeLogin,
    createInvite, listInvites, revokeInvite, renewInvite, markInviteEmail, inviteByToken, markInviteUsed,
  };
}

/**
 * Restricts a LinkupAPI client to the LinkedIn accounts a customer may use: listAccounts only returns
 * those, and every call made on behalf of an account checks it first.
 */
const FOR_METHODS = ['listConnections', 'searchPeopleFor', 'searchCompanies', 'getCompany', 'getFeed', 'getProfilePosts',
  'getProfileComments', 'getViewers', 'getProfile', 'getMe', 'getProfileReactions', 'checkConnectionFor', 'sendMessageFor', 'inviteFor', 'getConversationFor', 'listInbox'];
function scopeLinkup(base, allowed, mainAccountId) {
  const out = {};
  for (const [k, v] of Object.entries(base)) out[k] = typeof v === 'function' ? (...a) => base[k](...a) : v;
  if (mainAccountId) out.accountId = mainAccountId;
  const check = async (acc) => {
    const set = await allowed();
    if (!set.has(acc)) throw httpError(403, "That LinkedIn account isn't connected to this account.");
  };
  for (const k of FOR_METHODS) {
    if (typeof base[k] === 'function') out[k] = async (acc, ...rest) => { await check(acc); return base[k](acc, ...rest); };
  }
  if (typeof base.listAccounts === 'function') {
    out.listAccounts = async (...a) => {
      const r = await base.listAccounts(...a);
      const set = await allowed();
      const items = (r.items || []).filter((x) => set.has(x.account_id));
      return { ...r, items, total: items.length };
    };
  }
  return out;
}

module.exports = { createTenantsService, scopeLinkup, hashToken };
