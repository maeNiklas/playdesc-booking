// Each user connects their own LinkedIn account through LinkupAPI's hosted connection page:
// the user signs in to LinkedIn (and passes 2FA) on app.linkupapi.com, so their LinkedIn
// password never reaches this app. We only get the new account's id, add it to the customer
// and remember which user it belongs to.

const { httpError } = require('./outreach');

const LINK_TTL_S = 3600;

/** A stable key for a login: database users by id, fixed (Vercel) accounts by name. */
const userKeyOf = (account) => (account.id ? `u:${account.id}` : `env:${String(account.name || '').toLowerCase()}`);

/**
 * client: a LinkupAPI client on the customer's key (no account needed).
 * tenant(): the customer's current row; tenants: the tenants service (to add the account).
 * defaultAccountId: playdesc's LINKUP_ACCOUNT_ID (customer 1 only).
 */
function createLinkedinConnectService({ db, client, tenant, tenants, defaultAccountId = null, log = console.log }) {
  const needClient = () => {
    if (!client) throw httpError(503, 'LinkupAPI is not set up for this account yet – contact playdesc.');
    return client;
  };

  async function owners() {
    return db.all('SELECT account_id, user_key, user_name, account_name, created_at FROM linkedin_owners ORDER BY created_at');
  }
  async function mine(userKey) {
    return db.all('SELECT account_id AS id, account_name AS name FROM linkedin_owners WHERE user_key = $1 ORDER BY created_at', [userKey]);
  }

  /** Starts a connection: returns the hosted page to send the user to. */
  async function start({ account, origin, reconnectAccountId = null }) {
    const c = needClient();
    const t = await tenant();
    const userKey = userKeyOf(account);
    if (reconnectAccountId) {
      const own = await db.get('SELECT user_key FROM linkedin_owners WHERE account_id = $1', [reconnectAccountId]);
      const allowed = await tenants.allowedAccounts(t);
      if (!allowed.has(reconnectAccountId)) throw httpError(403, "That LinkedIn account isn't connected to this account.");
      if (own && own.user_key !== userKey && account.role !== 'admin') throw httpError(403, 'Only its owner or an admin can reconnect that account.');
    }
    const https = /^https:/.test(origin);
    const params = {
      platforms: 'linkedin',
      name: `${t.id}:${userKey}`.slice(0, 200),
      brand_name: 'playdesc',
      expires_in: LINK_TTL_S,
      success_url: `${origin}/?linkedin=done`,
      failure_url: `${origin}/?linkedin=failed`,
    };
    if (https) {
      params.logo_url = `${origin}/img/playdesc-logo.svg`;
      params.notify_url = `${origin}/api/linkup/connected?t=${t.id}`;
    }
    if (reconnectAccountId) params.account_id = reconnectAccountId;
    const link = await c.createConnectLink(params);
    if (!link || !link.url || !link.link_id) throw httpError(502, 'LinkupAPI did not return a connection link.');
    await db.run(`INSERT INTO linkedin_connect_links (link_id, user_key, user_name, reconnect_account_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT (link_id) DO NOTHING`, [link.link_id, userKey, account.name || '', reconnectAccountId]);
    return { url: link.url, linkId: link.link_id, expiresAt: link.expires_at || null };
  }

  /** Records a connected account: it joins the customer and belongs to the user who connected it. */
  async function finish(row, accountId) {
    const c = needClient();
    const acc = await c.getAccount(accountId);
    if (!acc || (acc.platform && acc.platform !== 'linkedin')) throw httpError(400, 'That is not a LinkedIn account.');
    const name = acc.account_name || accountId;
    // Add it to the customer's accounts (playdesc itself already sees every account not given to someone else).
    const t = await tenant();
    if (Array.isArray(t.account_ids)) {
      const others = (await tenants.all({ fresh: true })).filter((o) => o.id !== t.id && Array.isArray(o.account_ids) && o.account_ids.includes(accountId));
      if (others.length) throw httpError(409, 'That LinkedIn account already belongs to another customer.');
      const ids = t.account_ids.includes(accountId) ? t.account_ids : [...t.account_ids, accountId];
      await tenants.update(t.id, { accountIds: ids, mainAccountId: t.main_account_id && ids.includes(t.main_account_id) ? t.main_account_id : accountId });
    } else if (!t.main_account_id && !defaultAccountId) {
      await tenants.update(t.id, { mainAccountId: accountId });
    }
    const existing = await db.get('SELECT user_key FROM linkedin_owners WHERE account_id = $1', [accountId]);
    if (!existing || !row.reconnect_account_id) {
      await db.run(`INSERT INTO linkedin_owners (account_id, user_key, user_name, account_name) VALUES ($1, $2, $3, $4)
        ON CONFLICT (account_id) DO UPDATE SET user_key = EXCLUDED.user_key, user_name = EXCLUDED.user_name, account_name = EXCLUDED.account_name`,
      [accountId, row.user_key, row.user_name, name]);
    } else {
      await db.run('UPDATE linkedin_owners SET account_name = $2 WHERE account_id = $1', [accountId, name]);
    }
    await db.run("UPDATE linkedin_connect_links SET status = 'used', account_id = $2, completed_at = now() WHERE link_id = $1", [row.link_id, accountId]);
    log(`LinkedIn account connected: ${name} (${accountId}) for ${row.user_name || row.user_key}`);
    return { id: accountId, name, status: acc.status || (acc.is_active ? 'connected' : 'disconnected') };
  }

  /** Checks one link with LinkupAPI and records the account if it's done. */
  async function check(row) {
    const info = await needClient().getConnectLink(row.link_id);
    const status = info?.status || 'pending';
    if (status === 'used' && info.account_id) return { status: 'connected', account: await finish(row, info.account_id) };
    if (status === 'expired') await db.run("UPDATE linkedin_connect_links SET status = 'expired' WHERE link_id = $1", [row.link_id]);
    return { status };
  }

  /** After the hosted page sends the user back: did their latest connection go through? */
  async function complete({ account }) {
    const userKey = userKeyOf(account);
    const rows = await db.all(`SELECT * FROM linkedin_connect_links WHERE user_key = $1 AND created_at > now() - interval '2 hours'
      ORDER BY created_at DESC LIMIT 3`, [userKey]);
    let latest = null;
    for (const row of rows) {
      if (row.status === 'used') return { status: 'connected', account: (await mine(userKey)).find((a) => a.id === row.account_id) || { id: row.account_id } };
      if (row.status !== 'pending') continue;
      const r = await check(row);
      if (r.status === 'connected') return r;
      latest = latest || r;
    }
    return latest || { status: 'none' };
  }

  /** LinkupAPI's (unsigned) callback: only acts on links we made, and asks LinkupAPI for the truth. */
  async function callback(linkId) {
    const row = await db.get('SELECT * FROM linkedin_connect_links WHERE link_id = $1', [String(linkId || '')]);
    if (!row || row.status !== 'pending') return { ignored: true };
    return check(row);
  }

  /** Accounts on this customer that nobody has claimed yet (for users whose LinkedIn is already connected). */
  async function unclaimed(listAccounts) {
    const taken = new Set((await owners()).map((o) => o.account_id));
    return (await listAccounts()).filter((a) => !taken.has(a.id));
  }

  /** "This one is mine": a user takes an account that's already connected and has no owner. */
  async function claim({ account, accountId, listAccounts }) {
    const free = await unclaimed(listAccounts);
    const a = free.find((x) => x.id === accountId);
    if (!a) throw httpError(409, 'That LinkedIn account is not available.');
    await db.run('INSERT INTO linkedin_owners (account_id, user_key, user_name, account_name) VALUES ($1, $2, $3, $4) ON CONFLICT (account_id) DO NOTHING',
      [a.id, userKeyOf(account), account.name || '', a.name || a.id]);
    return { id: a.id, name: a.name };
  }

  /**
   * Disconnects a LinkedIn account: ends its session in LinkupAPI and takes it off the customer.
   * Contacts and history stay. Its owner or an admin may do it.
   */
  async function disconnect({ account, accountId }) {
    const c = needClient();
    const t = await tenant();
    const allowed = await tenants.allowedAccounts(t);
    if (!accountId || !allowed.has(accountId)) throw httpError(403, "That LinkedIn account isn't connected to this account.");
    const own = await db.get('SELECT user_key, account_name FROM linkedin_owners WHERE account_id = $1', [accountId]);
    if (account.role !== 'admin' && (!own || own.user_key !== userKeyOf(account))) throw httpError(403, 'Only its owner or an admin can disconnect that LinkedIn account.');
    try {
      await c.deleteAccount(accountId);
    } catch (err) {
      if (err.status !== 404) throw err; // already gone in LinkupAPI: just clean up here
    }
    if (Array.isArray(t.account_ids)) {
      const ids = t.account_ids.filter((x) => x !== accountId);
      await tenants.update(t.id, { accountIds: ids, mainAccountId: t.main_account_id === accountId ? ids[0] || null : t.main_account_id });
    } else if (t.main_account_id === accountId) {
      await tenants.update(t.id, { mainAccountId: null });
    }
    await db.run('DELETE FROM linkedin_owners WHERE account_id = $1', [accountId]);
    log(`LinkedIn account disconnected: ${own?.account_name || accountId} by ${account.name || '?'}`);
    return { ok: true, id: accountId, wasDefault: accountId === defaultAccountId };
  }

  /** Admins: unlink a user from an account (the account itself stays connected). */
  async function release(accountId) {
    await db.run('DELETE FROM linkedin_owners WHERE account_id = $1', [accountId]);
  }

  return { owners, mine, start, complete, callback, unclaimed, claim, release, disconnect, userKeyOf };
}

module.exports = { createLinkedinConnectService, userKeyOf };
