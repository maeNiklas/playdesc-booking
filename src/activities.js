// Version 2: kontakternas LinkedIn-aktiviteter till tidslinjen.
//
// Två källor:
//  1. Flödet för varje anslutet LinkedIn-konto (get_feed) – kontakternas inlägg och delningar, billigt.
//  2. Bevakade kontakter – för dem hämtas inlägg/delningar (get_posts med include_reshares),
//     kommentarer (get_comments) och reaktioner (get_reactions). Görs i omgångar och högst en gång
//     per dygn och kontakt, eftersom det kostar ca 3 credits per kontakt.

const { normalizeLinkedinUrl } = require('./csv');

const FEED_COUNT = 30; // 3 credits per konto och hämtning
const FEED_MIN_INTERVAL_MS = 10 * 60 * 1000;
const WATCH_COUNT = 10; // per typ och kontakt: 1 credit per typ
const WATCH_INTERVAL_MS = 24 * 3600 * 1000;
const TEXT_MAX = 2000;

const clip = (s, n = TEXT_MAX) => (s == null ? null : String(s).slice(0, n));

/** LinkedIns aktivitets-id innehåller tidpunkten: de översta 41 bitarna är millisekunder sedan 1970. */
function activityIdFrom(value) {
  const m = String(value || '').match(/(?:activity|ugcPost|share)[-:(](\d{15,22})/i);
  return m ? m[1] : null;
}
function timeFromActivityId(id) {
  if (!id) return null;
  try {
    const ms = Number(BigInt(id) >> 22n);
    return ms > Date.UTC(2010, 0, 1) && ms < Date.now() + 86400e3 ? new Date(ms) : null;
  } catch { return null; }
}
const toDate = (v, unit = 'ms') => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(unit === 's' ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? null : d;
};

function reactionFromHeader(header) {
  const h = String(header || '').toLowerCase();
  if (/comment|kommentera/.test(h)) return 'comment';
  if (/like|celebrat|support|love|insight|funny|curious|gillar|reager/.test(h)) return 'reaction';
  if (/repost|reshare|delade/.test(h)) return 'reshare';
  return 'activity';
}

function createActivitiesService({ db, linkup, log = console.log }) {
  async function insert(a) {
    const row = await db.get(
      `INSERT INTO linkedin_activities (activity_key, type, source, account_id, account_name, actor_name, actor_profile_url, actor_headline, actor_picture,
         text, post_url, post_author_name, post_text, reaction_type, header, media_type, occurred_at, occurred_approx)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       ON CONFLICT (activity_key) DO NOTHING RETURNING id`,
      [a.key, a.type, a.source, a.accountId || null, a.accountName || '', clip(a.actorName, 200) || '', normalizeLinkedinUrl(a.actorProfileUrl) || clip(a.actorProfileUrl, 500),
        clip(a.actorHeadline, 300) || '', clip(a.actorPicture, 1000) || '', clip(a.text), clip(a.postUrl, 1000), clip(a.postAuthorName, 200), clip(a.postText),
        a.reactionType || null, clip(a.header, 300), a.mediaType || null, a.occurredAt || null, !!a.approx]
    );
    return !!row;
  }

  // ---------- 1. Flödet ----------
  function feedItemToActivity(item, account) {
    if (!item || item.type === 'sponsored') return null;
    const actor = item.actor || {};
    if (!actor.profile_url || !/\/in\//.test(actor.profile_url)) return null; // bara personer, inte företagssidor
    const id = activityIdFrom(item.url);
    const type = item.reshared || item.type === 'reshared' ? 'reshare' : 'post';
    const actorUrl = normalizeLinkedinUrl(actor.profile_url) || actor.profile_url;
    return {
      key: type === 'post' && id ? `post:${id}` : `feed:${type}:${id || item.url}:${actorUrl}`,
      type, source: 'feed', accountId: account.id, accountName: account.name,
      actorName: actor.name, actorProfileUrl: actor.profile_url, actorHeadline: actor.description, actorPicture: actor.image_url,
      text: item.commentary, postUrl: item.url, mediaType: item.content?.type || null,
      occurredAt: timeFromActivityId(id), approx: false,
    };
  }

  async function syncFeeds(accounts, { ifStale = false } = {}) {
    const results = [];
    for (const account of accounts) {
      if (ifStale) {
        const s = await db.get('SELECT feed_synced_at FROM linkedin_sync WHERE account_id = $1', [account.id]);
        if (s?.feed_synced_at && Date.now() - new Date(s.feed_synced_at).getTime() < FEED_MIN_INTERVAL_MS) continue;
      }
      let added = 0, error = null;
      try {
        const items = await linkup.getFeed(account.id, { count: FEED_COUNT });
        for (const it of items) {
          const a = feedItemToActivity(it, account);
          if (a && (await insert(a))) added++;
        }
      } catch (err) {
        error = String(err.message || err);
        log(`Kunde inte hämta flödet för ${account.name}: ${error}`);
      }
      await db.run(
        `INSERT INTO linkedin_sync (account_id, account_name, feed_synced_at, feed_error) VALUES ($1, $2, now(), $3)
         ON CONFLICT (account_id) DO UPDATE SET account_name = EXCLUDED.account_name, feed_synced_at = now(), feed_error = EXCLUDED.feed_error`,
        [account.id, account.name || '', error]
      );
      results.push({ accountId: account.id, name: account.name, added, error });
    }
    return results;
  }

  // ---------- 2. Bevakade kontakter ----------
  async function scanContact(w) {
    const accountId = linkup.accountId;
    const contactUrl = w.profile_url;
    const [posts, comments, reactions] = await Promise.allSettled([
      linkup.getProfilePosts(accountId, contactUrl, { count: WATCH_COUNT, includeReshares: true }),
      linkup.getProfileComments(accountId, contactUrl, { count: WATCH_COUNT }),
      linkup.getProfileReactions(accountId, contactUrl, { count: WATCH_COUNT }),
    ]);
    const base = { source: 'watch', accountId, accountName: '' };
    const acts = [];
    const errors = [];

    if (posts.status === 'fulfilled') {
      for (const p of posts.value) {
        const id = p.activity_id || activityIdFrom(p.backend_urn || p.shareUrl);
        const header = p.activity_header || null;
        const ownPost = !header && !p.is_reshare;
        const type = ownPost ? 'post' : p.is_reshare ? 'reshare' : reactionFromHeader(header);
        acts.push({
          ...base,
          key: ownPost && id ? `post:${id}` : `act:${type}:${id || p.shareUrl}:${contactUrl}`,
          type, header,
          actorName: ownPost ? p.actor_name : w.name, actorProfileUrl: ownPost ? p.actor_profile_url : contactUrl,
          actorHeadline: ownPost ? p.actor_description : w.headline, actorPicture: ownPost ? p.actor_image : w.picture,
          text: ownPost || p.is_reshare ? p.text : null,
          postUrl: p.shareUrl, postAuthorName: ownPost ? null : p.actor_name, postText: ownPost ? null : p.text,
          mediaType: p.content?.type || null,
          // För gillat/kommenterat finns bara inläggets tid, inte när kontakten agerade: visa som ungefärlig.
          occurredAt: ownPost || p.is_reshare ? toDate(p.created_time || p.published_at, 's') || timeFromActivityId(id) : null,
          approx: !(ownPost || p.is_reshare),
        });
      }
    } else errors.push(`inlägg: ${posts.reason.message}`);

    if (comments.status === 'fulfilled') {
      for (const c of comments.value) {
        const commenter = c.commenter || {};
        const days = Number(c.comment_time_days);
        acts.push({
          ...base,
          key: `comment:${c.comment_urn || c.comment_id}`,
          type: 'comment',
          actorName: commenter.name || w.name, actorProfileUrl: commenter.profile_url || contactUrl,
          actorHeadline: commenter.headline || w.headline, actorPicture: commenter.profile_picture || w.picture,
          text: c.comment_content, postUrl: c.post?.url, postAuthorName: c.post?.author?.name, postText: c.post?.content,
          occurredAt: toDate(c.created_time) || (Number.isFinite(days) ? new Date(Date.now() - days * 86400e3) : null),
          approx: !c.created_time,
        });
      }
    } else errors.push(`kommentarer: ${comments.reason.message}`);

    if (reactions.status === 'fulfilled') {
      for (const r of reactions.value) {
        const reactor = r.reactor || {};
        const days = Number(r.reaction_time_days);
        acts.push({
          ...base,
          key: `reaction:${r.reaction_id || r.post?.urn}:${contactUrl}`,
          type: 'reaction', reactionType: r.reaction_type || 'LIKE',
          header: r.reaction_target === 'COMMENT' ? 'comment' : null,
          actorName: reactor.name || w.name, actorProfileUrl: reactor.profile_url || contactUrl,
          actorHeadline: reactor.headline || w.headline, actorPicture: reactor.profile_picture || w.picture,
          text: r.reaction_target === 'COMMENT' ? r.comment?.content : null,
          postUrl: r.post?.url, postAuthorName: r.post?.author?.name, postText: r.post?.content,
          occurredAt: Number.isFinite(days) ? new Date(Date.now() - days * 86400e3) : null,
          approx: true,
        });
      }
    } else errors.push(`reaktioner: ${reactions.reason.message}`);

    // Fyll i namn, titel och bild om kontakten lades till med bara en adress.
    const self = [
      ...(comments.status === 'fulfilled' ? comments.value.map((c) => c.commenter) : []),
      ...(reactions.status === 'fulfilled' ? reactions.value.map((r) => r.reactor) : []),
      ...(posts.status === 'fulfilled' ? posts.value.filter((p) => !p.activity_header && !p.is_reshare)
        .map((p) => ({ name: p.actor_name, headline: p.actor_description, profile_picture: p.actor_image })) : []),
    ].find((x) => x && x.name);
    if (self) {
      await db.run(`UPDATE watched_contacts SET name = CASE WHEN name = '' OR name = $2 THEN $3 ELSE name END,
          headline = CASE WHEN headline = '' THEN $4 ELSE headline END, picture = CASE WHEN picture = '' THEN $5 ELSE picture END WHERE id = $1`,
        [w.id, contactUrl.split('/in/')[1] || '', clip(self.name, 200), clip(self.headline, 300) || '', clip(self.profile_picture, 1000) || '']);
    }

    let added = 0;
    for (const a of acts) if (await insert(a)) added++;
    const error = errors.length === 3 ? errors.join('; ') : errors.length ? `Delvis: ${errors.join('; ')}` : null;
    await db.run('UPDATE watched_contacts SET last_scan_at = now(), last_error = $2, activity_count = activity_count + $3 WHERE id = $1', [w.id, error, added]);
    return { added, error };
  }

  /** Går igenom bevakade kontakter som inte hämtats på ett dygn, i en omgång inom tidsbudgeten. */
  async function scanWatched({ maxContacts = 5, timeBudgetMs = 35000, force = false } = {}) {
    if (!linkup.accountId) return { scanned: 0, added: 0, remaining: 0 };
    const due = `last_scan_at IS NULL OR last_scan_at < now() - interval '${Math.round(WATCH_INTERVAL_MS / 1000)} seconds'`;
    const rows = await db.all(`SELECT * FROM watched_contacts WHERE ${force ? 'true' : due} ORDER BY last_scan_at NULLS FIRST, id LIMIT $1`, [maxContacts]);
    const started = Date.now();
    let scanned = 0, added = 0;
    const errors = [];
    for (const w of rows) {
      if (Date.now() - started > timeBudgetMs) break;
      const r = await scanContact(w);
      scanned++;
      added += r.added;
      if (r.error) errors.push(`${w.name || w.profile_url}: ${r.error}`);
    }
    const { n: remaining } = await db.get(`SELECT COUNT(*)::int AS n FROM watched_contacts WHERE ${due}`);
    return { scanned, added, remaining, errors };
  }

  async function addWatched(list, { addedBy = '', auto = false } = {}) {
    let added = 0;
    for (const c of list) {
      const url = normalizeLinkedinUrl(c.profile_url);
      if (!url) continue;
      const row = await db.get(
        `INSERT INTO watched_contacts (profile_url, name, headline, picture, added_by, auto) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (profile_url) DO NOTHING RETURNING id`,
        [url, clip(c.name, 200) || '', clip(c.headline, 300) || '', clip(c.picture, 1000) || '', addedBy, auto]
      );
      if (row) added++;
    }
    return added;
  }

  async function getAutoWatch() {
    return (await db.get("SELECT value FROM settings WHERE key = 'auto_watch_new_contacts'"))?.value === '1';
  }
  async function setAutoWatch(on) {
    await db.run(`INSERT INTO settings (key, value) VALUES ('auto_watch_new_contacts', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [on ? '1' : '0']);
  }

  /** Anropas när nya kontakter hittas: bevaka dem automatiskt om det är påslaget. */
  async function onNewContacts(ids) {
    if (!ids.length || !(await getAutoWatch())) return 0;
    const rows = await db.all('SELECT name, profile_url, job_title AS headline, profile_picture AS picture FROM linkedin_connections WHERE id = ANY($1::int[])', [ids]);
    return addWatched(rows, { addedBy: 'Automatiskt (ny kontakt)', auto: true });
  }

  async function listWatched() {
    const rows = await db.all('SELECT * FROM watched_contacts ORDER BY lower(name), id');
    return { watched: rows, autoWatch: await getAutoWatch() };
  }

  async function removeWatched(id) {
    await db.run('DELETE FROM watched_contacts WHERE id = $1', [id]);
  }

  /** Gemensam tidslinje: nya kontakter och aktiviteter, nyast först. */
  async function timeline({ accountId, kind, limit = 200 } = {}) {
    const params = [];
    const where = [];
    if (accountId) { params.push(accountId); where.push(`(account_id = $${params.length} OR source = 'watch')`); }
    if (kind) { params.push(kind); where.push(`kind = $${params.length}`); }
    params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
    return db.all(`SELECT t.*, (w.id IS NOT NULL) AS watched FROM (
        SELECT 'new_contact' AS kind, c.id, c.account_id, c.account_name, c.name AS actor_name, c.profile_url AS actor_profile_url,
          c.job_title AS actor_headline, c.profile_picture AS actor_picture, NULL::text AS text, NULL::text AS post_url, NULL::text AS post_author_name,
          NULL::text AS post_text, NULL::text AS reaction_type, NULL::text AS header, NULL::text AS media_type, c.source, c.detected_at AS at, false AS approx
        FROM linkedin_connections c WHERE NOT c.baseline
        UNION ALL
        SELECT a.type, a.id, a.account_id, a.account_name, a.actor_name, a.actor_profile_url, a.actor_headline, a.actor_picture, a.text, a.post_url,
          a.post_author_name, a.post_text, a.reaction_type, a.header, a.media_type, a.source, COALESCE(a.occurred_at, a.detected_at), a.occurred_approx
        FROM linkedin_activities a
      ) t LEFT JOIN watched_contacts w ON w.profile_url = t.actor_profile_url
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY t.at DESC, t.id DESC LIMIT $${params.length}`, params);
  }

  return { syncFeeds, scanWatched, scanContact, addWatched, removeWatched, listWatched, setAutoWatch, getAutoWatch, onNewContacts, timeline };
}

module.exports = { createActivitiesService, activityIdFrom, timeFromActivityId, reactionFromHeader };
