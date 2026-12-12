// Cool down and inbox.
//
// Everyone who has been sent a connection request or a message from playdesc is in "cool down": they are left
// out of every list (Work on today, Profile viewers, Activity, Find new people) until something new happens:
//   - they accept the connection request → they become a new contact and show up as one,
//   - they reply → the conversation shows up in the inbox, where it can be answered,
//   - someone takes them out of cool down by hand.
// Sending something new puts the person back in cool down (we wait for them again).
//
// The inbox is kept up to date from LinkupAPI's list_inbox (only conversations that moved since the last sync).

const { httpError } = require('./outreach');
const { normalizeLinkedinUrl } = require('./csv');
const { MESSAGE_MAX } = require('./prospects');

const SYNC_SETTING = 'inbox_sync';
const FIRST_SYNC_DAYS = 30; // how far back the first sync of an account reads
const MAX_PAGES = 5; // per account and sync (100 conversations per page with `since`)
const AUTO_SYNC_MINUTES = 20; // the cron syncs an account at most this often (list_inbox costs credits)
const LEFT_DAYS = 60; // how long people who left cool down are shown on the Cool down page

const keyOf = (url) => normalizeLinkedinUrl(url) || (url ? String(url).trim().toLowerCase() : null);
const nameKey = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const toDate = (t) => {
  if (t == null || t === '') return null;
  const n = typeof t === 'number' ? t : /^\d+$/.test(String(t)) ? Number(t) : null;
  const d = n != null ? new Date(n < 1e12 ? n * 1000 : n) : new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
};
const ms = (d) => (d ? new Date(d).getTime() : 0);

function createInboxService({ db, linkup, listAccounts, prospects, log = console.log }) {
  // ---------- Sync state ----------
  async function syncState() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SYNC_SETTING]);
    try { return row?.value ? JSON.parse(row.value) : {}; } catch { return {}; }
  }
  async function saveSyncState(st) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SYNC_SETTING, JSON.stringify(st)]);
  }

  // ---------- Who has been contacted ----------
  /** The latest outreach (sent, being sent or scheduled) per person. */
  async function contacted() {
    const rows = await db.all(`SELECT DISTINCT ON (person_key) id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status,
        sent_at, scheduled_for, COALESCE(sent_at, scheduled_for, created_at) AS at,
        (SELECT MIN(COALESCE(p2.sent_at, p2.created_at)) FROM prospect_messages p2 WHERE p2.person_key = prospect_messages.person_key
          AND p2.status IN ('sent', 'sending', 'scheduled')) AS first_at,
        (SELECT COUNT(*)::int FROM prospect_messages p3 WHERE p3.person_key = prospect_messages.person_key AND p3.status IN ('sent', 'sending', 'scheduled')) AS touches
      FROM prospect_messages WHERE status IN ('sent', 'sending', 'scheduled')
      ORDER BY person_key, COALESCE(sent_at, scheduled_for, created_at) DESC, id DESC`);
    // The older outreach flow (contacts + outreach): invitations and messages sent from there count too.
    const old = await db.all(`SELECT DISTINCT ON (c.id) o.id, c.linkedin_url AS profile_url, TRIM(c.first_name || ' ' || c.last_name) AS person_name,
        CASE WHEN o.status = 'waiting_for_accept' OR (o.invite_sent_at IS NOT NULL AND o.sent_at IS NULL) THEN 'invite' ELSE 'message' END AS mode,
        COALESCE(NULLIF(o.message_text, ''), o.invite_note) AS text, o.status, o.sent_at, NULL::timestamptz AS scheduled_for,
        COALESCE(o.sent_at, o.invite_sent_at, o.created_at) AS at, COALESCE(o.invite_sent_at, o.sent_at, o.created_at) AS first_at
      FROM outreach o JOIN contacts c ON c.id = o.contact_id
      WHERE o.status IN ('sent', 'waiting_for_accept', 'sending') AND c.linkedin_url IS NOT NULL
      ORDER BY c.id, COALESCE(o.sent_at, o.invite_sent_at, o.created_at) DESC`).catch(() => []);
    const seen = new Set(rows.map((r) => keyOf(r.profile_url) || r.person_key));
    for (const o of old) {
      const k = keyOf(o.profile_url);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      rows.push({ ...o, person_key: k, sender_account_id: null, sender_account_name: 'main account', touches: 1, legacy: true });
    }
    return rows;
  }

  /** Finds the contacted person a LinkedIn conversation or connection belongs to: by profile URL, else by name + account. */
  function matcher(rows) {
    const byUrl = new Map();
    const byName = new Map();
    for (const r of rows) {
      for (const k of [keyOf(r.profile_url), r.person_key]) if (k) byUrl.set(k, r);
      const n = nameKey(r.person_name);
      if (n) byName.set(`${r.sender_account_id || '*'}|${n}`, r);
    }
    return ({ url, name, accountId }) => byUrl.get(keyOf(url))
      || (name && accountId ? byName.get(`${accountId}|${nameKey(name)}`) || byName.get(`*|${nameKey(name)}`) : null) || null;
  }

  /**
   * Status per contacted person: replied (an answer came after our latest outreach), connected (accepted our latest
   * connection request), released (taken out by hand) or waiting (= in cool down).
   */
  async function statuses({ keys } = {}) {
    let rows = await contacted();
    if (keys) { const want = new Set(keys); rows = rows.filter((r) => want.has(r.person_key)); }
    if (!rows.length) return [];
    const find = matcher(rows);
    const replied = new Map();
    for (const t of await db.all('SELECT id, account_id, name, profile_url, last_inbound_at, outreach_key FROM inbox_threads WHERE last_inbound_at IS NOT NULL')) {
      const r = (t.outreach_key && rows.find((x) => x.person_key === t.outreach_key)) || find({ url: t.profile_url, name: t.name, accountId: t.account_id });
      if (r && ms(t.last_inbound_at) > ms(r.at) && ms(t.last_inbound_at) > ms(replied.get(r.person_key)?.at)) replied.set(r.person_key, { at: t.last_inbound_at, threadId: t.id });
    }
    const connected = new Map();
    const conns = await db.all("SELECT account_id, profile_url, name, detected_at FROM linkedin_connections WHERE NOT baseline AND detected_at > now() - interval '400 days'");
    for (const c of conns) {
      const r = find({ url: c.profile_url, name: c.name, accountId: c.account_id });
      if (r && r.mode === 'invite' && ms(c.detected_at) > ms(r.at)) connected.set(r.person_key, c.detected_at);
    }
    const released = new Map((await db.all('SELECT person_key, released_at FROM cooldown_released WHERE person_key = ANY($1::text[])', [rows.map((r) => r.person_key)]))
      .map((x) => [x.person_key, x.released_at]));
    return rows.map((r) => {
      const rep = replied.get(r.person_key);
      let status = 'waiting';
      let leftAt = null;
      if (rep) { status = 'replied'; leftAt = rep.at; }
      else if (connected.has(r.person_key)) { status = 'connected'; leftAt = connected.get(r.person_key); }
      else if (released.has(r.person_key) && ms(released.get(r.person_key)) > ms(r.at)) { status = 'released'; leftAt = released.get(r.person_key); }
      return { ...r, status, leftAt, threadId: rep?.threadId || null };
    });
  }

  /**
   * Of the given people ({ key, name, urls? } or plain keys) – the keys of those that must stay out of the lists: in cool down
   * or in a conversation in the inbox. Matched by profile address (in any form: vanity, ID-based, with or without parameters)
   * or, since one person can have several addresses, by full name.
   */
  async function excludedKeys(people) {
    if (!people || !people.length) return new Set();
    const blocked = (await statuses()).filter((s) => s.status === 'waiting' || s.status === 'replied');
    const byUrl = new Set();
    const byName = new Set();
    for (const s of blocked) {
      for (const u of [s.person_key, s.profile_url]) { const k = keyOf(u); if (k) byUrl.add(k); if (u) byUrl.add(String(u).trim().toLowerCase()); }
      const n = nameKey(s.person_name);
      if (n && n.includes(' ')) byName.add(n); // full names only – a first name alone is too common
    }
    const out = new Set();
    for (const p of people) {
      const c = typeof p === 'string' ? { key: p } : p;
      const urls = [c.key, c.profile_url, ...(c.urls || [])].filter(Boolean);
      if (urls.some((u) => byUrl.has(keyOf(u)) || byUrl.has(String(u).trim().toLowerCase())) || byName.has(nameKey(c.name))) out.add(c.key);
    }
    return out;
  }

  /** The Cool down page: who we are waiting for, and who recently left (connected / replied / released). */
  async function cooldownList() {
    const all = await statuses();
    const cutoff = Date.now() - LEFT_DAYS * 86400e3;
    const pick = (s) => ({
      key: s.person_key, name: s.person_name, profile_url: s.profile_url, account_id: s.sender_account_id, account_name: s.sender_account_name,
      mode: s.mode, text: s.text, status: s.status, scheduled: s.status === 'waiting' && s.scheduled_for && !s.sent_at ? s.scheduled_for : null,
      at: s.at, first_at: s.first_at, touches: s.touches, left_at: s.leftAt, thread_id: s.threadId,
    });
    const waiting = all.filter((s) => s.status === 'waiting').sort((a, b) => ms(b.at) - ms(a.at)).map(pick);
    const left = all.filter((s) => s.status !== 'waiting' && ms(s.leftAt) > cutoff).sort((a, b) => ms(b.leftAt) - ms(a.leftAt)).map(pick);
    return { waiting, left, counts: { waiting: waiting.length, connected: left.filter((x) => x.status === 'connected').length,
      replied: left.filter((x) => x.status === 'replied').length, released: left.filter((x) => x.status === 'released').length } };
  }

  /** Takes a person out of cool down by hand – they may show up in the lists again. */
  async function release(personKey) {
    const key = String(personKey || '').trim();
    if (!key) throw httpError(400, 'Who should be taken out of cool down?');
    if (!(await contacted()).some((r) => r.person_key === key)) throw httpError(404, 'The person is not in cool down.');
    await db.run(`INSERT INTO cooldown_released (person_key, released_at) VALUES ($1, now())
      ON CONFLICT (person_key) DO UPDATE SET released_at = now()`, [key]);
  }

  // ---------- Inbox sync ----------
  /** Reads conversations that moved since the last sync for one account and stores them. */
  async function syncAccount(account, { state, now = Date.now() } = {}) {
    const st = state || (await syncState());
    const prev = st[account.id] || {};
    const since = prev.since || now - FIRST_SYNC_DAYS * 86400e3;
    const find = matcher(await contacted());
    let cursor = null;
    let pages = 0;
    let stored = 0;
    let replies = 0;
    try {
      do {
        const r = await linkup.listInbox(account.id, { since, cursor, count: 100 });
        for (const c of r.conversations) {
          if (c.is_group_chat || c.participant?.is_organization) continue;
          const res = await storeConversation(account, c, find);
          if (res) { stored++; if (res.newReply) replies++; }
        }
        cursor = r.truncated ? r.nextCursor : null;
        pages++;
      } while (cursor && pages < MAX_PAGES);
      // A little overlap so a message that arrives during the call is never missed.
      st[account.id] = { since: now - 60e3, at: new Date(now).toISOString(), error: null };
    } catch (err) {
      st[account.id] = { ...prev, at: new Date(now).toISOString(), error: String(err.message || err) };
      if (!state) await saveSyncState(st);
      throw err;
    }
    if (!state) await saveSyncState(st);
    if (replies) log(`Inbox: ${replies} new repl${replies === 1 ? 'y' : 'ies'} for ${account.name}`);
    return { stored, replies };
  }

  async function storeConversation(account, c, find) {
    const p = c.participant || {};
    const lm = c.last_message || {};
    if (!c.conversation_id) return null;
    const at = toDate(lm.time) || new Date();
    const fromMe = !!lm.sender?.is_me;
    const text = String(lm.text || '').trim() || (lm.has_attachments ? '[attachment]' : '');
    const match = find({ url: p.profile_url, name: p.name, accountId: account.id });
    const old = await db.get('SELECT id, last_inbound_at, last_inbound_text, outreach_key FROM inbox_threads WHERE account_id = $1 AND conversation_id = $2', [account.id, c.conversation_id]);
    const inboundAt = fromMe ? old?.last_inbound_at || null : at;
    const inboundText = fromMe ? old?.last_inbound_text ?? null : text;
    const newReply = !fromMe && ms(at) > ms(old?.last_inbound_at);
    const outreachKey = match?.person_key || old?.outreach_key || null;
    await db.run(`INSERT INTO inbox_threads (account_id, account_name, conversation_id, name, headline, profile_url, picture, last_text, last_at, last_from_me,
        last_inbound_at, unread, outreach_key, archived, last_inbound_text, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, false, $15, now())
      ON CONFLICT (account_id, conversation_id) DO UPDATE SET account_name = EXCLUDED.account_name, name = EXCLUDED.name, headline = EXCLUDED.headline,
        profile_url = EXCLUDED.profile_url, picture = EXCLUDED.picture, last_text = EXCLUDED.last_text, last_at = EXCLUDED.last_at,
        last_from_me = EXCLUDED.last_from_me, last_inbound_at = EXCLUDED.last_inbound_at, unread = EXCLUDED.unread, outreach_key = EXCLUDED.outreach_key,
        archived = CASE WHEN $14 THEN false ELSE inbox_threads.archived END, last_inbound_text = EXCLUDED.last_inbound_text, updated_at = now()`,
    [account.id, account.name || '', c.conversation_id, p.name || '', p.headline || '', p.profile_url || null, p.profile_picture || '', text, at, fromMe,
      inboundAt, !fromMe && Number(c.unread || 0) > 0, outreachKey, newReply, inboundText]);
    return { newReply: newReply && !!outreachKey, id: old?.id };
  }

  /** Syncs every connected account. `ifStale` skips accounts synced in the last AUTO_SYNC_MINUTES (or `minMinutes`). */
  async function sync({ ifStale = false, minMinutes = AUTO_SYNC_MINUTES, timeBudgetMs = 20000 } = {}) {
    const t0 = Date.now();
    const accounts = await listAccounts();
    const st = await syncState();
    const out = { accounts: 0, stored: 0, replies: 0, errors: [] };
    for (const a of accounts) {
      if (Date.now() - t0 > timeBudgetMs) break;
      if (ifStale && st[a.id]?.at && Date.now() - ms(st[a.id].at) < minMinutes * 60e3) continue;
      try {
        const r = await syncAccount(a, { state: st });
        out.accounts++; out.stored += r.stored; out.replies += r.replies;
      } catch (err) { out.errors.push(`${a.name}: ${err.message}`); }
    }
    await saveSyncState(st);
    return out;
  }

  // ---------- Inbox ----------
  async function list({ filter = 'outreach' } = {}) {
    const where = filter === 'all' ? 'NOT archived' : filter === 'archived' ? 'archived' : 'NOT archived AND outreach_key IS NOT NULL';
    const threads = await db.all(`SELECT * FROM inbox_threads WHERE ${where} ORDER BY last_at DESC NULLS LAST LIMIT 200`);
    const counts = await db.get(`SELECT COUNT(*) FILTER (WHERE NOT archived AND outreach_key IS NOT NULL AND NOT last_from_me)::int AS needs_reply,
        COUNT(*) FILTER (WHERE NOT archived AND outreach_key IS NOT NULL)::int AS outreach,
        COUNT(*) FILTER (WHERE NOT archived)::int AS all, COUNT(*) FILTER (WHERE archived)::int AS archived FROM inbox_threads`);
    const st = await syncState();
    const times = Object.values(st).map((x) => ms(x.at)).filter(Boolean);
    return {
      threads: threads.map(publicThread), counts,
      syncedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      syncErrors: Object.values(st).map((x) => x.error).filter(Boolean),
    };
  }

  function publicThread(t) {
    return { id: t.id, account_id: t.account_id, account_name: t.account_name, name: t.name, headline: t.headline, profile_url: t.profile_url, picture: t.picture,
      last_text: t.last_text, last_at: t.last_at, last_from_me: t.last_from_me, unread: t.unread, archived: t.archived, outreach: !!t.outreach_key };
  }

  async function thread(id) {
    const t = await db.get('SELECT * FROM inbox_threads WHERE id = $1', [id]);
    if (!t) throw httpError(404, 'The conversation does not exist.');
    let messages = [];
    let error = null;
    if (t.profile_url) {
      try {
        const c = await linkup.getConversationFor(t.account_id, t.profile_url, { count: 30 });
        messages = (c.messages || []).map((m) => ({
          text: String(m.text || '').trim() || (m.attachments?.length ? '[attachment]' : ''),
          at: toDate(m.timestamp ?? m.time ?? m.created_at),
          fromMe: !!(m.sender_info?.is_me ?? m.is_me),
        })).sort((a, b) => ms(a.at) - ms(b.at));
      } catch (err) { error = `Could not read the conversation from LinkedIn: ${err.message}`; }
    }
    // Replies written in playdesc that are still waiting for the sending schedule.
    const key = t.outreach_key || keyOf(t.profile_url);
    if (!messages.length) {
      // LinkedIn gave no history: show what we know – what was sent from playdesc and their latest answer.
      const ours = key ? await db.all(`SELECT text, COALESCE(sent_at, created_at) AS at FROM prospect_messages WHERE person_key = $1 AND sender_account_id = $2 AND status = 'sent'
        ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 10`, [key, t.account_id]) : [];
      messages = ours.map((m) => ({ text: m.text, at: m.at, fromMe: true }));
      if (t.last_inbound_text != null && t.last_inbound_at) messages.push({ text: t.last_inbound_text, at: t.last_inbound_at, fromMe: false });
      if (!messages.some((m) => m.text === t.last_text)) messages.push({ text: t.last_text, at: t.last_at, fromMe: t.last_from_me });
      messages.sort((a, b) => ms(a.at) - ms(b.at));
    }
    const queued = key ? await db.all(`SELECT id, text, scheduled_for FROM prospect_messages WHERE person_key = $1 AND sender_account_id = $2 AND status = 'scheduled'
      ORDER BY id`, [key, t.account_id]) : [];
    const outreach = t.outreach_key ? await db.all(`SELECT mode, text, COALESCE(sent_at, created_at) AS at FROM prospect_messages WHERE person_key = $1 AND status = 'sent'
      ORDER BY COALESCE(sent_at, created_at)`, [t.outreach_key]) : [];
    if (t.unread) await db.run('UPDATE inbox_threads SET unread = false WHERE id = $1', [id]);
    return { thread: publicThread({ ...t, unread: false }), personKey: key, messages, queued, outreach, error };
  }

  /** Answers a conversation. Goes through the same sending schedule and limits as all other messages. */
  async function reply(id, { text, user }) {
    const t = await db.get('SELECT * FROM inbox_threads WHERE id = $1', [id]);
    if (!t) throw httpError(404, 'The conversation does not exist.');
    const body = String(text || '').trim();
    if (!body) throw httpError(400, 'Write a reply first.');
    if (body.length > MESSAGE_MAX) throw httpError(400, `The reply is too long (max ${MESSAGE_MAX} characters).`);
    if (!t.profile_url) throw httpError(400, 'LinkedIn gave no profile address for this person, so the reply cannot be sent from here.');
    const key = t.outreach_key || keyOf(t.profile_url);
    const draft = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, created_by)
      VALUES (NULL, $1, $2, $3, $4, $5, 'message', $6, 'draft', 'inbox', $7) RETURNING id`, [key, t.name, t.profile_url, t.account_id, t.account_name, body, user || '']);
    let sent;
    try { sent = await prospects.send(draft.id, { text: body, user }); }
    catch (err) {
      await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status = 'draft'", [draft.id]);
      throw err;
    }
    if (!sent.scheduled) {
      await db.run('UPDATE inbox_threads SET last_text = $2, last_at = now(), last_from_me = true, unread = false, updated_at = now() WHERE id = $1', [id, body]);
    }
    if (!t.outreach_key) await db.run('UPDATE inbox_threads SET outreach_key = $2 WHERE id = $1', [id, key]);
    return { scheduled: !!sent.scheduled, scheduledText: sent.scheduledText || null, message: { id: sent.id, text: sent.text, status: sent.status, scheduled_for: sent.scheduled_for } };
  }

  async function setArchived(id, archived) {
    const n = await db.run('UPDATE inbox_threads SET archived = $2, updated_at = now() WHERE id = $1', [id, !!archived]);
    if (!n) throw httpError(404, 'The conversation does not exist.');
  }

  async function needsReplyCount() {
    return (await db.get('SELECT COUNT(*)::int AS n FROM inbox_threads WHERE NOT archived AND outreach_key IS NOT NULL AND NOT last_from_me')).n;
  }

  return { statuses, excludedKeys, cooldownList, release, sync, syncAccount, list, thread, reply, setArchived, needsReplyCount };
}

module.exports = { createInboxService, keyOf };
