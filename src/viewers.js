// Version 2: people who viewed the connected accounts' LinkedIn profiles, as prospects.
//
// get_viewers gives only a name and a profile link, so each viewer's profile is fetched (headline,
// current role, industry, experience) and then scored by AI against the Context, like other prospects.

const { httpError } = require('./outreach');
const { normalizeLinkedinUrl } = require('./csv');
const { fitInviteNote, inviteRule, languageInstruction, SCORE_SCHEMA, TEXT_SCHEMA, MESSAGE_MAX, INVITE_NOTE_MAX } = require('./prospects');

const VIEWERS_COUNT = 50;
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const ENRICH_BATCH = 8;
const SCORE_BATCH = 15;

const clip = (s, n) => (s == null ? null : String(s).replace(/\s+$/g, '').slice(0, n));

/** Current role: the first position without an end date. */
function currentRole(profile) {
  const exp = Array.isArray(profile.experience) ? profile.experience : [];
  const cur = exp.find((e) => !e.end_date) || null;
  return cur ? { title: cur.title || '', company: cur.company || '' } : { title: '', company: '' };
}

function experienceText(profile) {
  const exp = Array.isArray(profile.experience) ? profile.experience.slice(0, 4) : [];
  return exp.map((e) => `${e.title || '?'} at ${e.company || '?'} (${e.start_date || '?'}–${e.end_date || 'now'})`).join('; ');
}

function createViewersService({ db, linkup, ai, contextText, listAccounts, noteMax = async () => INVITE_NOTE_MAX, log = console.log }) {
  // ---------- Fetch ----------
  async function syncAccount(account) {
    const list = await linkup.getViewers(account.id, { count: VIEWERS_COUNT });
    let added = 0, anonymous = 0;
    // The list is newest first: insert oldest first so the newest viewer gets the latest time.
    for (const v of [...list].reverse()) {
      const name = String(v.title || '').trim();
      if (!v.profile_url || v.cta_action === 'Search') { anonymous++; continue; } // "Someone at …" – can't be contacted
      const row = await db.get(
        `INSERT INTO profile_viewers (account_id, account_name, viewer_url, name, picture) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (account_id, viewer_url) DO UPDATE SET last_seen_at = now(), name = COALESCE(NULLIF(profile_viewers.name, ''), EXCLUDED.name)
         RETURNING (xmax = 0) AS inserted`,
        [account.id, account.name || '', String(v.profile_url).slice(0, 500), clip(name, 200) || '', clip(v.image_url, 1000) || '']);
      if (row?.inserted) added++;
    }
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [`viewers_synced:${account.id}`, JSON.stringify({ at: new Date().toISOString(), anonymous })]);
    return { accountId: account.id, name: account.name, added, anonymous };
  }

  async function syncAll({ ifStale = false } = {}) {
    const results = [];
    for (const a of await listAccounts()) {
      if (ifStale) {
        const s = await db.get('SELECT value FROM settings WHERE key = $1', [`viewers_synced:${a.id}`]);
        const at = s ? Date.parse(JSON.parse(s.value).at) : 0;
        if (Date.now() - at < SYNC_INTERVAL_MS) continue;
      }
      try { results.push(await syncAccount(a)); } catch (err) {
        log(`Could not fetch profile viewers for ${a.name}: ${err.message}`);
        results.push({ accountId: a.id, name: a.name, added: 0, error: err.message });
      }
    }
    return results;
  }

  /** Fetches the full profile of viewers we only know the name of. */
  async function enrichPending({ max = ENRICH_BATCH, timeBudgetMs = 20000 } = {}) {
    const rows = await db.all('SELECT * FROM profile_viewers WHERE enriched_at IS NULL ORDER BY first_seen_at DESC, id DESC LIMIT $1', [max]);
    const started = Date.now();
    let done = 0;
    for (const v of rows) {
      if (Date.now() - started > timeBudgetMs) break;
      try {
        const p = await linkup.getProfile(v.account_id, v.viewer_url);
        const role = currentRole(p);
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ') || v.name;
        await db.run(`UPDATE profile_viewers SET name = $2, public_url = $3, headline = $4, location = $5, picture = COALESCE(NULLIF($6, ''), picture),
            current_title = $7, current_company = $8, industry = $9, experience = $10, summary = $11, relationship = $12, enriched_at = now(), enrich_error = NULL
          WHERE id = $1`,
        [v.id, clip(name, 200), normalizeLinkedinUrl(p.profile_url) || null, clip(p.headline, 300) || '', clip(p.location, 200) || '',
          clip(p.profile_picture_url, 1000) || '', clip(role.title, 200), clip(role.company, 200), clip(p.industry, 200) || '',
          clip(experienceText(p), 1000), clip(p.summary, 1500) || '', clip(p.relationship, 40) || '']);
      } catch (err) {
        // Keep the viewer (scored on name only) rather than retrying forever.
        await db.run('UPDATE profile_viewers SET enriched_at = now(), enrich_error = $2 WHERE id = $1', [v.id, String(err.message || err).slice(0, 500)]);
      }
      done++;
    }
    return done;
  }

  async function pendingCount() {
    return (await db.get('SELECT COUNT(*)::int AS n FROM profile_viewers WHERE scored_at IS NULL AND NOT dismissed')).n;
  }

  // ---------- Scoring ----------
  async function scorePending({ batch = SCORE_BATCH } = {}) {
    await enrichPending();
    const rows = await db.all('SELECT * FROM profile_viewers WHERE scored_at IS NULL AND enriched_at IS NOT NULL AND NOT dismissed ORDER BY first_seen_at DESC, id DESC LIMIT $1', [batch]);
    if (!rows.length) return { scored: 0, remaining: await pendingCount() };
    const context = await contextText();
    const cfg = await ai.config();
    const system = [
      'You help a B2B company decide which people to contact on LinkedIn.',
      'You get (1) context documents describing what the company does, what it sells and to whom, and (2) people who recently viewed the LinkedIn profile of someone at the company. A profile view is a light signal of interest.',
      'Score each person from 0 to 100 for how relevant they are as a prospect: how well their role, seniority, company and industry match the ideal customer and buyer profile in the context, and whether they plausibly influence a purchase.',
      'Be calibrated: most viewers (recruiters, job seekers, students, peers, vendors selling to us) should score below 40. Reserve 80+ for clear decision makers or champions at companies that fit the ideal customer profile.',
      'For each person give a one-sentence reason and a short suggested angle for the outreach. Base everything only on the information given; do not invent facts.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet. Judge relevance from the roles only and score everyone below 50.)',
      '</context>',
    ].join('\n');
    const prompt = [
      'Profile viewers:',
      ...rows.map((v, i) => [
        `\n[${i + 1}] ${v.name || 'Unknown'}${v.headline ? ` – ${v.headline}` : ''}`,
        v.current_title || v.current_company ? `Current role: ${v.current_title || '?'} at ${v.current_company || '?'}` : null,
        v.industry ? `Industry: ${v.industry}` : null,
        v.location ? `Location: ${v.location}` : null,
        v.experience ? `Experience: ${v.experience}` : null,
        v.summary ? `About: ${String(v.summary).slice(0, 600)}` : null,
        `Viewed the profile of: ${v.account_name || v.account_id}`,
      ].filter(Boolean).join('\n')),
      '',
      'Return one entry per person, using the number in brackets as id.',
    ].join('\n');
    const r = await ai.generateJSON({
      system, prompt, schema: SCORE_SCHEMA, name: 'viewer_scores',
      mockResult: () => ({ people: rows.map((v, i) => {
        const senior = /ceo|cto|cfo|coo|cro|chief|head|vp|director|founder|vd|chef|manager/i.test(`${v.headline} ${v.current_title}`);
        return { id: i + 1, score: senior ? 74 : 28, reason: senior ? `${v.current_title || v.headline} – could be a buyer for what you offer.` : 'Role does not match your customer profile.', angle: 'Thank them for looking at your profile and ask a short question.' };
      }) }),
    });
    const byId = new Map((r.data.people || []).map((x) => [x.id, x]));
    for (const [i, v] of rows.entries()) {
      const x = byId.get(i + 1);
      await db.run('UPDATE profile_viewers SET score = $2, reason = $3, angle = $4, provider = $5, model = $6, scored_at = now() WHERE id = $1',
        [v.id, x ? Math.max(0, Math.min(100, Math.round(Number(x.score) || 0))) : 0, String(x?.reason || '').slice(0, 1000), String(x?.angle || '').slice(0, 1000), r.provider, r.model]);
    }
    return { scored: rows.length, remaining: await pendingCount() };
  }

  // ---------- List ----------
  async function personAccounts(v) {
    const urls = [v.public_url, v.viewer_url].filter(Boolean);
    const rows = await db.all('SELECT DISTINCT account_id, account_name FROM linkedin_connections WHERE profile_url = ANY($1::text[])', [urls]);
    const accounts = rows.map((r) => ({ id: r.account_id, name: r.account_name || r.account_id }));
    if (/^1st/i.test(v.relationship || '') && !accounts.some((a) => a.id === v.account_id)) accounts.push({ id: v.account_id, name: v.account_name || v.account_id });
    return accounts;
  }

  async function list({ minScore = 0, limit = 100 } = {}) {
    const rows = await db.all(`SELECT * FROM profile_viewers WHERE NOT dismissed AND ($1::int = 0 OR score >= $1::int)
      ORDER BY score DESC NULLS LAST, last_seen_at DESC, id DESC LIMIT $2`, [Math.max(0, Number(minScore) || 0), limit]);
    const people = [];
    for (const v of rows) {
      const key = v.public_url || v.viewer_url;
      const msgs = await db.all('SELECT * FROM prospect_messages WHERE lookup_id IS NULL AND person_key = $1 ORDER BY id DESC', [key]);
      people.push({
        id: v.id, key, name: v.name, headline: v.headline, location: v.location, picture: v.picture,
        profile_url: v.public_url || v.viewer_url, current_title: v.current_title, current_company: v.current_company, industry: v.industry,
        viewed_account: { id: v.account_id, name: v.account_name || v.account_id }, first_seen_at: v.first_seen_at, last_seen_at: v.last_seen_at,
        score: v.score, reason: v.reason, angle: v.angle, enriched: !!v.enriched_at && !v.enrich_error,
        accounts: await personAccounts(v),
        draft: msgs.find((x) => x.status === 'draft') || null, sent: msgs.find((x) => x.status === 'sent' || x.status === 'scheduled') || null,
      });
    }
    const { n: total } = await db.get('SELECT COUNT(*)::int AS n FROM profile_viewers WHERE NOT dismissed');
    return { people, total, pending: await pendingCount() };
  }

  async function dismiss(id) { await db.run('UPDATE profile_viewers SET dismissed = true WHERE id = $1', [id]); }

  // ---------- Generate ----------
  async function generate({ viewerId, senderAccountId, user }) {
    const v = await db.get('SELECT * FROM profile_viewers WHERE id = $1', [viewerId]);
    if (!v) throw httpError(404, 'The viewer does not exist.');
    const accounts = await listAccounts();
    const connectedTo = await personAccounts(v);
    const sender = accounts.find((a) => a.id === senderAccountId) || accounts.find((a) => connectedTo.some((c) => c.id === a.id))
      || accounts.find((a) => a.id === v.account_id) || accounts[0];
    if (!sender) throw httpError(400, 'No connected LinkedIn account to send from.');
    const profileUrl = v.public_url || v.viewer_url;
    let mode = 'invite';
    if (connectedTo.some((a) => a.id === sender.id)) mode = 'message';
    else {
      const { status } = await linkup.checkConnectionFor(sender.id, profileUrl);
      if (status === 'connected') mode = 'message';
      else if (status === 'pending_sent') throw httpError(409, `${sender.name} has already sent ${v.name} a connection request that is waiting for a reply.`);
    }
    const viewedSender = sender.id === v.account_id;
    const cfg = await ai.config();
    const context = await contextText();
    const nmax = await noteMax(sender.id);
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps and its tone of voice.',
      mode === 'message'
        ? 'Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Connect their role and company to how the sender\'s company can help, and end with one low-friction question. No subject line.'
        : `Write the note for a LinkedIn connection request. ${inviteRule(nmax)} Give a genuine, specific reason to connect. No sales pitch, no links.`,
      viewedSender
        ? 'The recipient recently viewed the sender\'s LinkedIn profile. You may mention it lightly and naturally (e.g. "thanks for stopping by my profile"), never in a creepy or pushy way.'
        : 'The recipient viewed a colleague\'s profile, not the sender\'s. Do not mention profile views.',
      'Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name]. Use the recipient\'s first name. Do not invent facts that are not in the inputs. Do not sign with a name.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].join('\n');
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${v.name}${v.headline ? ` – ${v.headline}` : ''}${v.location ? ` (${v.location})` : ''}`,
      v.current_title || v.current_company ? `Current role: ${v.current_title || '?'} at ${v.current_company || '?'}` : null,
      v.industry ? `Industry: ${v.industry}` : null,
      v.experience ? `Experience: ${v.experience}` : null,
      v.reason ? `Why this person is relevant: ${v.reason}\nSuggested angle: ${v.angle}` : null,
    ].filter(Boolean).join('\n');
    const first = String(v.name || '').split(' ')[0];
    const r = await ai.generateJSON({
      system, prompt, schema: TEXT_SCHEMA, name: 'linkedin_text',
      mockResult: () => ({ text: mode === 'message'
        ? `Hi ${first}, thanks for stopping by my profile! I noticed you work with ${v.current_title || 'this area'} – how are you handling it today?`
        : `Hi ${first}, thanks for stopping by my profile – would be great to connect.` }),
    });
    let text = String(r.data.text || '').trim();
    text = mode === 'invite' ? fitInviteNote(text, nmax) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id IS NULL AND person_key = $1 AND status = 'draft'", [profileUrl]);
    return db.get(`INSERT INTO prospect_messages (lookup_id, viewer_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by)
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11) RETURNING *`,
    [v.id, profileUrl, v.name, profileUrl, sender.id, sender.name, mode, text, r.provider, r.model, user || '']);
  }

  /** Why a viewer list looks the way it does: what was fetched, judged and kept (last 30 days). */
  async function stats() {
    const r = await db.get(`SELECT COUNT(*)::int AS total, COUNT(scored_at)::int AS scored, COUNT(*) FILTER (WHERE score >= 40)::int AS relevant
      FROM profile_viewers WHERE NOT dismissed AND last_seen_at > now() - interval '30 days'`);
    const synced = await db.all("SELECT value FROM settings WHERE key LIKE 'viewers_synced:%'");
    const runs = synced.map((s) => { try { return JSON.parse(s.value); } catch { return null; } }).filter(Boolean);
    const lastSync = runs.map((x) => x.at).sort().pop() || null;
    return { ...r, lastSync, anonymous: runs.reduce((n, x) => n + (x.anonymous || 0), 0) };
  }

  return { syncAll, syncAccount, enrichPending, scorePending, pendingCount, list, dismiss, generate, stats };
}

module.exports = { createViewersService, currentRole };
