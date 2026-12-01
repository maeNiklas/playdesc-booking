// Version 2: detect new LinkedIn connections on all linked accounts.
//
// LinkupAPI's list_connections returns connections most recently added first, but without dates. So we
// keep a snapshot per account and count every connection not seen before as new, with the time it was
// detected. The first sync for an account is stored as a baseline and is not shown in the timeline.

const { normalizeLinkedinUrl } = require('./csv');

const PAGE_SIZE = 100; // 2 credits per page
const MAX_PAGES = 5; // at most 500 new connections per account and sync
const MIN_SYNC_INTERVAL_MS = 10 * 60 * 1000; // automatic sync at most every 10 minutes

function createConnectionsService({ db, linkup, onNewContacts = async () => {}, log = console.log }) {
  // Notify e.g. outgoing webhooks about new contacts. Errors here must never stop the sync.
  async function notify(ids) {
    if (!ids.length) return;
    try { await onNewContacts(ids); } catch (err) { log(`Could not forward new contacts: ${err.message}`); }
  }

  const keyOf = (c) => normalizeLinkedinUrl(c.profile_url) || (c.member_urn ? `urn:${c.member_urn}` : null);

  async function insert(account, c, { baseline, source }) {
    const url = keyOf(c);
    if (!url) return false;
    const row = await db.get(
      `INSERT INTO linkedin_connections (account_id, account_name, profile_url, name, job_title, profile_picture, member_urn, baseline, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (account_id, profile_url) DO NOTHING RETURNING id`,
      [account.id, account.name || '', url, c.name || '', c.job_title || '', c.profile_picture || '', c.member_urn || null, baseline, source]
    );
    return row ? row.id : false;
  }

  /** Fetches the latest connections for an account and saves the new ones. */
  async function syncAccount(account) {
    const state = await db.get('SELECT * FROM linkedin_sync WHERE account_id = $1', [account.id]);
    const firstSync = !state || !state.baseline_at;
    let added = 0;
    const newIds = [];
    try {
      for (let page = 0; page < (firstSync ? 1 : MAX_PAGES); page++) {
        const { connections, hasMore } = await linkup.listConnections(account.id, { count: PAGE_SIZE, offset: page * PAGE_SIZE });
        let hitKnown = false;
        for (const c of connections) {
          const id = await insert(account, c, { baseline: firstSync, source: 'sync' });
          if (id) { added++; if (!firstSync) newIds.push(id); }
          else hitKnown = true; // the list is sorted newest first: everything after a known connection is older
          if (hitKnown && !firstSync) break;
        }
        if (hitKnown || !hasMore) break;
      }
      await db.run(
        `INSERT INTO linkedin_sync (account_id, account_name, baseline_at, last_sync_at, last_error) VALUES ($1, $2, now(), now(), NULL)
         ON CONFLICT (account_id) DO UPDATE SET account_name = EXCLUDED.account_name, last_sync_at = now(), last_error = NULL,
           baseline_at = COALESCE(linkedin_sync.baseline_at, now())`,
        [account.id, account.name || '']
      );
      await notify(newIds);
      return { accountId: account.id, name: account.name, added: firstSync ? 0 : added, baseline: firstSync ? added : 0 };
    } catch (err) {
      await db.run(
        `INSERT INTO linkedin_sync (account_id, account_name, last_sync_at, last_error) VALUES ($1, $2, now(), $3)
         ON CONFLICT (account_id) DO UPDATE SET account_name = EXCLUDED.account_name, last_sync_at = now(), last_error = EXCLUDED.last_error`,
        [account.id, account.name || '', String(err.message || err)]
      );
      log(`Could not fetch connections for ${account.name || account.id}: ${err.message}`);
      return { accountId: account.id, name: account.name, added: 0, baseline: 0, error: err.message };
    }
  }

  /** All connected LinkedIn accounts in LinkupAPI. */
  async function linkedinAccounts() {
    const { items } = await linkup.listAccounts();
    return items
      .filter((a) => (a.platform || 'linkedin') === 'linkedin' && (a.status === 'connected' || (a.status == null && a.is_active)))
      .map((a) => ({ id: a.account_id, name: a.account_name || a.account_id }));
  }

  /** Fetches new connections for all accounts. With { ifStale: true }, recently synced accounts are skipped. */
  async function syncAll({ ifStale = false } = {}) {
    const accounts = await linkedinAccounts();
    const results = [];
    for (const a of accounts) {
      if (ifStale) {
        const s = await db.get('SELECT last_sync_at FROM linkedin_sync WHERE account_id = $1', [a.id]);
        if (s?.last_sync_at && Date.now() - new Date(s.last_sync_at).getTime() < MIN_SYNC_INTERVAL_MS) continue;
      }
      results.push(await syncAccount(a));
    }
    return results;
  }

  /** From the accepted_invitation webhook: record the connections right away. */
  async function recordAccepted(accountId, accountName, newConnections = []) {
    const known = await db.get('SELECT account_name FROM linkedin_sync WHERE account_id = $1', [accountId]);
    let added = 0;
    const newIds = [];
    for (const c of newConnections) {
      // Before there is a baseline we can't tell what is new – but the webhook says they are new.
      const id = await insert({ id: accountId, name: accountName || known?.account_name || '' }, c, { baseline: false, source: 'webhook' });
      if (id) { added++; newIds.push(id); }
    }
    await notify(newIds);
    return added;
  }

  async function timeline({ accountId, limit = 200 } = {}) {
    const params = [];
    let where = 'WHERE NOT baseline';
    if (accountId) { params.push(accountId); where += ` AND account_id = $${params.length}`; }
    params.push(Math.min(Math.max(Number(limit) || 200, 1), 1000));
    const items = await db.all(
      `SELECT id, account_id, account_name, profile_url, name, job_title, profile_picture, source, detected_at
       FROM linkedin_connections ${where} ORDER BY detected_at DESC, id DESC LIMIT $${params.length}`, params);
    const syncs = await db.all(`SELECT s.*, (SELECT COUNT(*)::int FROM linkedin_connections c WHERE c.account_id = s.account_id AND c.baseline) AS baseline_count,
      (SELECT COUNT(*)::int FROM linkedin_connections c WHERE c.account_id = s.account_id AND NOT c.baseline) AS new_count
      FROM linkedin_sync s ORDER BY account_name`);
    return { items, accounts: syncs };
  }

  return { syncAccount, syncAll, recordAccepted, timeline, linkedinAccounts };
}

module.exports = { createConnectionsService };
