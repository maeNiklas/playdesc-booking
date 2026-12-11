// Version 2: Context (markdown documents about what we do) and Prospects (people at matched companies,
// scored for relevance by AI against the context and the company's signal, with AI-written LinkedIn
// messages or connection-request notes).

const crypto = require('node:crypto');
const { httpError } = require('./outreach');

const CONTEXT_MAX = 150000; // characters of context sent to the AI
const DOC_MAX = 200000;
// LinkedIn allows 300 characters with Premium/Sales Navigator but only 200 on a free account – 200 works for every account.
const INVITE_NOTE_MAX = 200;
const MESSAGE_MAX = 1900;
const ACTIVITY_WINDOW_DAYS = 45; // only recent activities are scored and shown
const ACTIVITY_BATCH = 12; // activities per AI request

const personKey = (m) => String(m.profile_url || m.name || '').trim().toLowerCase();

const SCORE_SCHEMA = {
  type: 'object',
  properties: {
    people: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          score: { type: 'integer' },
          reason: { type: 'string' },
          angle: { type: 'string' },
        },
        required: ['id', 'score', 'reason', 'angle'],
        additionalProperties: false,
      },
    },
  },
  required: ['people'],
  additionalProperties: false,
};

const TEXT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

function languageInstruction(lang) {
  if (lang === 'en') return 'Write in English.';
  if (lang === 'sv') return 'Write in Swedish.';
  return 'Write in the language the context documents are written in (if they mix languages, use the language of the signal).';
}

/** Shortens an invite note to the account's limit (200 on free LinkedIn, 300 with a paid plan), preferably at a sentence boundary. */
function fitInviteNote(text, max = INVITE_NOTE_MAX) {
  const t = String(text || '').replace(/\s+\n/g, '\n').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (end > 120 ? cut.slice(0, end + 1) : cut.slice(0, max - 1).replace(/\s+\S*$/, '') + '…').trim();
}

/** The length rule for the AI prompt – a little under the hard limit so the note never gets cut. */
function inviteRule(max = INVITE_NOTE_MAX) {
  return `At most ${max - 20} characters (the hard limit on LinkedIn for this account is ${max}).`;
}

function createProspectsService({ db, linkup, ai, listAccounts, schedule = null, noteMax = async () => INVITE_NOTE_MAX, log = console.log }) {
  // ---------- Context documents ----------
  async function listDocs() {
    return db.all('SELECT id, name, content, enabled, created_by, updated_by, created_at, updated_at, length(content) AS size FROM context_docs ORDER BY id');
  }
  async function saveDoc({ id, name, content, enabled }, user) {
    const n = String(name || '').trim().slice(0, 120);
    const c = String(content ?? '').replace(/\r\n/g, '\n');
    if (!n) throw httpError(400, 'The document needs a name.');
    if (!c.trim()) throw httpError(400, 'The document is empty.');
    if (c.length > DOC_MAX) throw httpError(400, `The document is too large (max ${DOC_MAX.toLocaleString('en')} characters).`);
    if (id) {
      const row = await db.get(`UPDATE context_docs SET name = $2, content = $3, enabled = COALESCE($4, enabled), updated_by = $5, updated_at = now()
        WHERE id = $1 RETURNING id`, [id, n, c, enabled == null ? null : !!enabled, user]);
      if (!row) throw httpError(404, 'The document does not exist.');
      return row.id;
    }
    const row = await db.get('INSERT INTO context_docs (name, content, enabled, created_by, updated_by) VALUES ($1, $2, $3, $4, $4) RETURNING id',
      [n, c, enabled == null ? true : !!enabled, user]);
    return row.id;
  }
  async function setDocEnabled(id, enabled) {
    await db.run('UPDATE context_docs SET enabled = $2, updated_at = now() WHERE id = $1', [id, !!enabled]);
  }
  async function deleteDoc(id) { await db.run('DELETE FROM context_docs WHERE id = $1', [id]); }

  async function contextText() {
    const docs = await db.all('SELECT name, content FROM context_docs WHERE enabled ORDER BY id');
    let text = docs.map((d) => `# ${d.name}\n\n${d.content.trim()}`).join('\n\n---\n\n');
    if (text.length > CONTEXT_MAX) text = text.slice(0, CONTEXT_MAX);
    return text;
  }
  const hashOf = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

  // ---------- Companies with people ----------
  async function companyData(lookupId) {
    const l = await db.get('SELECT * FROM company_lookups WHERE id = $1', [lookupId]);
    if (!l) throw httpError(404, 'The company does not exist.');
    const matches = await db.all('SELECT * FROM company_lookup_matches WHERE lookup_id = $1 ORDER BY name', [lookupId]);
    const signals = await db.all('SELECT text, received_at FROM company_signals WHERE lookup_id = $1 ORDER BY received_at DESC, id DESC LIMIT 5', [lookupId]);
    const people = new Map();
    for (const m of matches) {
      const key = personKey(m);
      if (!key) continue;
      if (!people.has(key)) people.set(key, { key, name: m.name, headline: m.headline, location: m.location, profile_url: m.profile_url, picture: m.profile_picture, accounts: [] });
      const p = people.get(key);
      if (!p.accounts.some((a) => a.id === m.account_id)) p.accounts.push({ id: m.account_id, name: m.account_name || m.account_id });
    }
    // Other accounts may also be connected to the same people (from the stored networks).
    const urls = [...people.values()].map((p) => p.profile_url).filter(Boolean);
    if (urls.length) {
      const rows = await db.all('SELECT DISTINCT profile_url, account_id, account_name FROM linkedin_connections WHERE profile_url = ANY($1::text[])', [urls]);
      for (const p of people.values()) {
        for (const r of rows.filter((x) => x.profile_url === p.profile_url)) {
          if (!p.accounts.some((a) => a.id === r.account_id)) p.accounts.push({ id: r.account_id, name: r.account_name || r.account_id });
        }
      }
    }
    return { lookup: l, signals, people: [...people.values()] };
  }

  function companyBlock({ lookup: l, signals }) {
    const name = l.resolved_name || l.company_name || l.domain || l.linkedin_url;
    return [
      `Company: ${name}`,
      l.domain ? `Domain: ${l.domain}` : null,
      l.company_url || l.linkedin_url ? `LinkedIn: ${l.company_url || l.linkedin_url}` : null,
      signals.length ? `Signals (newest first):\n${signals.map((s) => `- (${new Date(s.received_at).toISOString().slice(0, 10)}) ${s.text}`).join('\n')}` : 'Signals: none received',
    ].filter(Boolean).join('\n');
  }

  // ---------- Scoring ----------
  async function scoreCompany(lookupId) {
    const data = await companyData(lookupId);
    if (!data.people.length) return { scored: 0 };
    const context = await contextText();
    const cfg = await ai.config();
    const system = [
      'You help a B2B company decide which people to contact on LinkedIn.',
      'You get (1) context documents describing what the company does, what it sells and to whom, (2) a target company with signals explaining why it may be relevant now, and (3) people at the target company who are first-degree LinkedIn connections of the company\'s team.',
      'Score each person from 0 to 100 for how relevant it is to contact them about this, based on: how well their role matches the buyer or champion profile in the context, their seniority and influence over the decision, and how directly the signal concerns their area.',
      'Be calibrated: most people should score below 70. Reserve 80+ for clear decision makers or obvious champions for exactly this topic. Score people with unrelated roles below 30.',
      'For each person give a one-sentence reason and a short suggested angle for the outreach. Base everything only on the information given; do not invent facts.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet. Judge relevance from the signal and the roles only.)',
      '</context>',
    ].join('\n');
    const prompt = [
      companyBlock(data),
      '',
      'People:',
      ...data.people.map((p, i) => `${i + 1}. ${p.name}${p.headline ? ` – ${p.headline}` : ''}${p.location ? ` (${p.location})` : ''}`),
      '',
      'Return one entry per person, using the number as id.',
    ].join('\n');
    const r = await ai.generateJSON({
      system, prompt, schema: SCORE_SCHEMA, name: 'prospect_scores',
      mockResult: () => ({ people: data.people.map((p, i) => {
        const senior = /ceo|cto|cfo|coo|cro|chief|head|vp|director|founder|vd|chef/i.test(p.headline || '');
        return { id: i + 1, score: senior ? 82 - i * 3 : 45 - i * 2, reason: senior ? `${p.headline} – likely decision maker for this.` : 'Role is only loosely related to the signal.', angle: 'Refer to the latest signal and offer a short call.' };
      }) }),
    });
    const ctxHash = hashOf(context);
    let scored = 0;
    for (const s of r.data.people || []) {
      const p = data.people[s.id - 1];
      if (!p) continue;
      const score = Math.max(0, Math.min(100, Math.round(Number(s.score) || 0)));
      await db.run(`INSERT INTO prospect_scores (lookup_id, person_key, score, reason, angle, provider, model, context_hash)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (lookup_id, person_key) DO UPDATE SET score = EXCLUDED.score, reason = EXCLUDED.reason, angle = EXCLUDED.angle,
          provider = EXCLUDED.provider, model = EXCLUDED.model, context_hash = EXCLUDED.context_hash, created_at = now()`,
      [lookupId, p.key, score, String(s.reason || '').slice(0, 1000), String(s.angle || '').slice(0, 1000), r.provider, r.model, ctxHash]);
      scored++;
    }
    await db.run('UPDATE company_lookups SET scored_at = now(), scored_context_hash = $2, scored_signal_count = (SELECT COUNT(*) FROM company_signals WHERE lookup_id = $1) WHERE id = $1', [lookupId, ctxHash]);
    return { scored, provider: r.provider };
  }

  /** Companies that have people but were never scored (or got a new signal since). */
  async function unscoredIds(limit = 50) {
    const rows = await db.all(`SELECT l.id FROM company_lookups l
      WHERE l.status = 'done' AND EXISTS (SELECT 1 FROM company_lookup_matches m WHERE m.lookup_id = l.id)
        AND (l.scored_at IS NULL OR COALESCE(l.scored_signal_count, 0) < (SELECT COUNT(*) FROM company_signals s WHERE s.lookup_id = l.id))
      ORDER BY COALESCE(l.last_received_at, l.received_at) DESC LIMIT $1`, [limit]);
    return rows.map((r) => r.id);
  }

  async function scorePending({ max = 2, timeBudgetMs = 35000 } = {}) {
    const ids = await unscoredIds();
    const started = Date.now();
    let done = 0;
    const errors = [];
    for (const id of ids.slice(0, max)) {
      if (Date.now() - started > timeBudgetMs) break;
      try { await scoreCompany(id); done++; } catch (err) { errors.push(err.message); break; }
    }
    return { scored: done, remaining: Math.max(0, ids.length - done), errors };
  }

  // ---------- List ----------
  async function list({ minScore = 0, limit = 50 } = {}) {
    const ids = (await db.all(`SELECT l.id FROM company_lookups l WHERE l.status = 'done'
        AND EXISTS (SELECT 1 FROM company_lookup_matches m WHERE m.lookup_id = l.id)
      ORDER BY COALESCE(l.last_received_at, l.received_at) DESC LIMIT $1`, [Math.min(Number(limit) || 50, 200)])).map((r) => r.id);
    const ctxHash = hashOf(await contextText());
    const companies = [];
    for (const id of ids) {
      const data = await companyData(id);
      const scores = await db.all('SELECT * FROM prospect_scores WHERE lookup_id = $1', [id]);
      const msgs = await db.all('SELECT * FROM prospect_messages WHERE lookup_id = $1 ORDER BY id DESC', [id]);
      const byKey = Object.fromEntries(scores.map((s) => [s.person_key, s]));
      const people = data.people.map((p) => {
        const s = byKey[p.key];
        const m = msgs.filter((x) => x.person_key === p.key);
        return { ...p, score: s ? s.score : null, reason: s?.reason || null, angle: s?.angle || null,
          draft: m.find((x) => x.status === 'draft') || null, sent: m.find((x) => x.status === 'sent' || x.status === 'scheduled') || null };
      }).filter((p) => p.score == null || p.score >= minScore)
        .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.name || '').localeCompare(b.name || ''));
      if (!people.length) continue;
      const l = data.lookup;
      companies.push({
        id, name: l.resolved_name || l.company_name || l.domain || l.linkedin_url, domain: l.domain, linkedin_url: l.company_url || l.linkedin_url,
        signals: data.signals, scored_at: l.scored_at, stale: !!l.scored_at && l.scored_context_hash !== ctxHash,
        top_score: people.reduce((mx, p) => Math.max(mx, p.score ?? -1), -1), people,
      });
    }
    companies.sort((a, b) => b.top_score - a.top_score);
    // Totals that explain an empty page: how many companies came in and how many have connections.
    const totals = await db.get(`SELECT COUNT(*)::int AS received,
        COUNT(*) FILTER (WHERE status = 'done')::int AS searched,
        COUNT(*) FILTER (WHERE status = 'error')::int AS failed,
        COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS searching,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM company_lookup_matches m WHERE m.lookup_id = company_lookups.id))::int AS with_people
      FROM company_lookups`);
    return { companies, totals, pending: (await unscoredIds()).length, contextDocs: (await db.get('SELECT COUNT(*)::int AS n FROM context_docs WHERE enabled')).n };
  }


  // ---------- Activity signals: watched contacts doing something that relates to the Context ----------
  const RECENT = `COALESCE(a.occurred_at, a.detected_at) > now() - interval '${ACTIVITY_WINDOW_DAYS} days'`;

  function describeActivity(a) {
    const r = (a.reaction_type || '').toLowerCase();
    switch (a.type) {
      case 'post': return 'wrote a post';
      case 'reshare': return `reshared ${a.post_author_name ? `${a.post_author_name}'s` : 'a'} post`;
      case 'comment': return `commented on ${a.post_author_name ? `${a.post_author_name}'s` : 'a'} post`;
      case 'reaction': return `reacted${r ? ` (${r})` : ''} to ${a.header === 'comment' ? 'a comment on ' : ''}${a.post_author_name ? `${a.post_author_name}'s` : 'a'} post`;
      default: return a.header || 'was active';
    }
  }
  const short = (t, n) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}…` : x; };

  function activityBlock(a, n = 1500) {
    return [
      `${a.actor_name || a.w_name || 'The person'}${a.actor_headline || a.w_headline ? ` (${a.actor_headline || a.w_headline})` : ''} ${describeActivity(a)}`
        + `${a.occurred_at ? ` on ${new Date(a.occurred_at).toISOString().slice(0, 10)}` : ''}.`,
      a.text ? `Their words: "${short(a.text, n)}"` : null,
      a.post_text ? `The post${a.post_author_name ? ` by ${a.post_author_name}` : ''}: "${short(a.post_text, n)}"` : null,
    ].filter(Boolean).join('\n');
  }

  /** Recent activities by watched contacts that the AI hasn't judged yet. */
  async function pendingActivities(limit = ACTIVITY_BATCH) {
    return db.all(`SELECT a.*, w.name AS w_name, w.headline AS w_headline FROM linkedin_activities a
      JOIN watched_contacts w ON w.profile_url = a.actor_profile_url
      LEFT JOIN activity_scores s ON s.activity_id = a.id
      WHERE s.activity_id IS NULL AND ${RECENT} AND (COALESCE(a.text, '') <> '' OR COALESCE(a.post_text, '') <> '')
      ORDER BY COALESCE(a.occurred_at, a.detected_at) DESC LIMIT $1`, [limit]);
  }
  async function pendingActivityCount() {
    return (await db.get(`SELECT COUNT(*)::int AS n FROM linkedin_activities a
      JOIN watched_contacts w ON w.profile_url = a.actor_profile_url
      LEFT JOIN activity_scores s ON s.activity_id = a.id
      WHERE s.activity_id IS NULL AND ${RECENT} AND (COALESCE(a.text, '') <> '' OR COALESCE(a.post_text, '') <> '')`)).n;
  }

  const ACTIVITY_SCORE_SCHEMA = SCORE_SCHEMA;

  /** Scores one batch of activities. */
  async function scoreActivities({ batch = ACTIVITY_BATCH } = {}) {
    const acts = await pendingActivities(batch);
    if (!acts.length) return { scored: 0, remaining: 0 };
    const r = await scoreActivityBatch(acts);
    return { ...r, remaining: await pendingActivityCount() };
  }

  /**
   * Scores every unjudged activity that fits in the time budget, a few AI requests at a time.
   * A new round only starts while there's time for it; requests already running are not cut off.
   */
  async function scoreAllActivities({ timeBudgetMs = 30000, concurrency = 3, roundMs = 15000, batch = ACTIVITY_BATCH } = {}) {
    const started = Date.now();
    let scored = 0;
    const errors = [];
    let provider = null;
    while (timeBudgetMs - (Date.now() - started) >= roundMs) {
      const acts = await pendingActivities(batch * concurrency);
      if (!acts.length) break;
      const chunks = [];
      for (let i = 0; i < acts.length; i += batch) chunks.push(acts.slice(i, i + batch));
      const results = await Promise.allSettled(chunks.map((c) => scoreActivityBatch(c)));
      let progress = 0;
      for (const r of results) {
        if (r.status === 'fulfilled') { progress += r.value.scored; provider = r.value.provider; } else errors.push(r.reason?.message || String(r.reason));
      }
      scored += progress;
      if (!progress) break; // every request failed – don't spin
    }
    if (errors.length && !scored && errors.some((e) => /AI provider|Settings/.test(e))) throw httpError(400, errors[0]);
    return { scored, remaining: await pendingActivityCount(), errors, provider };
  }

  async function scoreActivityBatch(acts) {
    const context = await contextText();
    const cfg = await ai.config();
    const system = [
      'You help a B2B company spot timely reasons to contact people on LinkedIn.',
      'You get (1) context documents describing what the company does, what it sells and to whom, and (2) recent LinkedIn activities (posts, reshares, comments, reactions) by people the company follows.',
      'Score each activity from 0 to 100 for how strongly it relates to what the company offers and makes a natural, timely reason to reach out to that person now: e.g. they describe a problem the company solves, discuss the topic, ask for recommendations, announce a change (new role, expansion, hiring, funding) that creates the need, or engage with content about it.',
      'Be strict and calibrated: most activities are unrelated small talk and should score below 30. Liking a loosely related post is weak (at most ~50). Reserve 80+ for activities that clearly signal a need or strong interest in exactly what the company offers.',
      'For each activity give a one-sentence reason (what in the activity relates to the offer) and a short suggested angle for a message that refers to the activity. Base everything only on the information given; do not invent facts.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet. Without them, score every activity below 40.)',
      '</context>',
    ].join('\n');
    const prompt = [
      'Activities:',
      ...acts.map((a, i) => `\n[${i + 1}]\n${activityBlock(a, 1200)}`),
      '',
      'Return one entry per activity, using the number in brackets as id.',
    ].join('\n');
    const r = await ai.generateJSON({
      system, prompt, schema: ACTIVITY_SCORE_SCHEMA, name: 'activity_scores',
      mockResult: () => ({ people: acts.map((a, i) => {
        const strong = a.type === 'post' || a.type === 'comment';
        return { id: i + 1, score: strong ? 78 : 35, reason: strong ? `${describeActivity(a)[0].toUpperCase()}${describeActivity(a).slice(1)} about a topic close to what you offer.` : 'Only a light interaction with a loosely related post.', angle: 'Refer to what they wrote and ask how they handle it today.' };
      }) }),
    });
    const ctxHash = hashOf(context);
    const byIndex = new Map((r.data.people || []).map((x) => [x.id, x]));
    let scored = 0;
    for (const [i, a] of acts.entries()) {
      const x = byIndex.get(i + 1);
      // An activity the AI skipped is stored as 0 so it isn't sent again and again.
      const score = x ? Math.max(0, Math.min(100, Math.round(Number(x.score) || 0))) : 0;
      await db.run(`INSERT INTO activity_scores (activity_id, score, reason, angle, provider, model, context_hash)
        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (activity_id) DO NOTHING`,
      [a.id, score, String(x?.reason || '').slice(0, 1000), String(x?.angle || '').slice(0, 1000), r.provider, r.model, ctxHash]);
      scored++;
    }
    return { scored, provider: r.provider };
  }

  async function personAccounts(profileUrl) {
    if (!profileUrl) return [];
    const rows = await db.all('SELECT DISTINCT account_id, account_name FROM linkedin_connections WHERE profile_url = $1', [profileUrl]);
    return rows.map((r) => ({ id: r.account_id, name: r.account_name || r.account_id }));
  }

  /** Watched contacts with relevant recent activity, grouped per person, best first. */
  /** Match level 1-10 (how closely an activity must match the Context). 1 = all activity counts. */
  const levelToMinScore = (level) => (level <= 1 ? null : (level - 1) * 10);
  /** The lowest activity score that counts at the current match level (null = all activity counts). */
  const activityMinScore = async () => levelToMinScore(await getActivityLevel());
  async function getActivityLevel() {
    const v = Number((await db.get("SELECT value FROM settings WHERE key = 'activity_match_level'"))?.value);
    return Number.isInteger(v) && v >= 1 && v <= 10 ? v : 6;
  }
  async function setActivityLevel(level) {
    const l = Number(level);
    if (!Number.isInteger(l) || l < 1 || l > 10) throw httpError(400, 'The match level must be a whole number from 1 to 10.');
    await db.run(`INSERT INTO settings (key, value) VALUES ('activity_match_level', $1)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [String(l)]);
    return l;
  }

  async function activityList({ level } = {}) {
    const lvl = level == null ? await getActivityLevel() : Math.max(1, Math.min(10, Math.round(Number(level)) || 1));
    const minScore = levelToMinScore(lvl);
    const rows = await db.all(`SELECT a.id, a.type, a.text, a.post_url, a.post_author_name, a.post_text, a.reaction_type, a.header,
        a.occurred_at, a.occurred_approx, a.detected_at, a.actor_profile_url, a.actor_name, a.actor_headline, a.actor_picture,
        w.name AS w_name, w.headline AS w_headline, w.picture AS w_picture, s.score, s.reason, s.angle, s.created_at AS scored_at
      FROM linkedin_activities a JOIN watched_contacts w ON w.profile_url = a.actor_profile_url
      LEFT JOIN activity_scores s ON s.activity_id = a.id
      WHERE s.dismissed IS NOT TRUE AND ${RECENT}
        AND ($1::int IS NULL OR s.score >= $1::int)
      ORDER BY s.score DESC NULLS LAST, COALESCE(a.occurred_at, a.detected_at) DESC LIMIT 300`, [minScore]);
    const people = new Map();
    for (const a of rows) {
      const key = a.actor_profile_url;
      if (!people.has(key)) {
        people.set(key, { key, name: a.w_name || a.actor_name, headline: a.w_headline || a.actor_headline, picture: a.w_picture || a.actor_picture,
          profile_url: key, score: a.score, latest: a.occurred_at || a.detected_at, activities: [] });
      }
      const p = people.get(key);
      if (p.activities.length < (minScore == null ? 5 : 3)) {
        p.activities.push({ id: a.id, type: a.type, what: describeActivity(a), text: a.text, post_url: a.post_url, post_author_name: a.post_author_name,
          post_text: a.post_text, at: a.occurred_at || a.detected_at, approx: a.occurred_approx || !a.occurred_at, score: a.score, reason: a.reason, angle: a.angle });
      }
    }
    const list = [];
    for (const p of people.values()) {
      p.accounts = await personAccounts(p.key);
      const msgs = await db.all('SELECT * FROM prospect_messages WHERE lookup_id IS NULL AND person_key = $1 ORDER BY id DESC', [p.key]);
      p.draft = msgs.find((x) => x.status === 'draft') || null;
      p.sent = msgs.find((x) => x.status === 'sent' || x.status === 'scheduled') || null;
      list.push(p);
    }
    list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || new Date(b.latest) - new Date(a.latest));
    const { n: watched } = await db.get('SELECT COUNT(*)::int AS n FROM watched_contacts');
    return { people: list, watched, pending: await pendingActivityCount(), level: lvl, minScore };
  }

  async function dismissActivity(activityId) {
    // Also works for activities the AI hasn't scored (shown when the match level is 1).
    await db.run(`INSERT INTO activity_scores (activity_id, score, dismissed) VALUES ($1, 0, true)
      ON CONFLICT (activity_id) DO UPDATE SET dismissed = true`, [activityId]);
  }

  // ---------- Generate & send ----------
  async function resolveMode(person, sender) {
    if (person.accounts.some((a) => a.id === sender.id)) return 'message';
    if (!person.profile_url) throw httpError(400, 'The person has no LinkedIn URL.');
    const { status } = await linkup.checkConnectionFor(sender.id, person.profile_url);
    if (status === 'connected') return 'message';
    if (status === 'pending_sent') throw httpError(409, `${sender.name} has already sent ${person.name} a connection request that is waiting for a reply.`);
    return 'invite';
  }

  async function generate({ lookupId, personKey: key, senderAccountId, user }) {
    const data = await companyData(lookupId);
    const person = data.people.find((p) => p.key === key);
    if (!person) throw httpError(404, 'The person does not exist.');
    const accounts = await listAccounts();
    const sender = accounts.find((a) => a.id === senderAccountId) || accounts.find((a) => person.accounts.some((x) => x.id === a.id)) || accounts[0];
    if (!sender) throw httpError(400, 'No connected LinkedIn account to send from.');
    const mode = await resolveMode(person, sender);
    const score = await db.get('SELECT * FROM prospect_scores WHERE lookup_id = $1 AND person_key = $2', [lookupId, key]);
    const cfg = await ai.config();
    const context = await contextText();
    const nmax = await noteMax(sender.id);
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps and its tone of voice.',
      mode === 'message'
        ? `Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Open by referring naturally to what is happening at their company (the signal), connect it to how the sender's company can help, and end with one low-friction question. No subject line.`
        : `Write the note for a LinkedIn connection request. ${inviteRule(nmax)} Give a genuine, specific reason to connect based on the signal. No sales pitch, no links.`,
      'Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name]. Use the recipient\'s first name. Do not invent facts that are not in the inputs. Do not sign with a name.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].join('\n');
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${person.name}${person.headline ? ` – ${person.headline}` : ''}${person.location ? ` (${person.location})` : ''}`,
      score ? `Why this person is relevant: ${score.reason}\nSuggested angle: ${score.angle}` : null,
      '',
      companyBlock(data),
    ].filter((x) => x != null).join('\n');
    const first = String(person.name || '').split(' ')[0];
    const r = await ai.generateJSON({
      system, prompt, schema: TEXT_SCHEMA, name: 'linkedin_text',
      mockResult: () => ({ text: mode === 'message'
        ? `Hi ${first}, I saw the news about ${data.lookup.resolved_name || data.lookup.company_name || 'your company'} – congratulations! We help teams in exactly that situation. Would a short call next week be useful?`
        : `Hi ${first}, I saw the latest news about ${data.lookup.resolved_name || data.lookup.company_name || 'your company'} and would like to connect.` }),
    });
    let text = String(r.data.text || '').trim();
    text = mode === 'invite' ? fitInviteNote(text, nmax) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id = $1 AND person_key = $2 AND status = 'draft'", [lookupId, key]);
    const row = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11) RETURNING *`,
    [lookupId, key, person.name, person.profile_url, sender.id, sender.name, mode, text, r.provider, r.model, user || '']);
    return row;
  }

  /** Writes a message (or connection-request note) to a watched contact, referring to their activity. */
  async function generateForActivity({ activityId, senderAccountId, user }) {
    const a = await db.get(`SELECT a.*, w.name AS w_name, w.headline AS w_headline FROM linkedin_activities a
      JOIN watched_contacts w ON w.profile_url = a.actor_profile_url WHERE a.id = $1`, [activityId]);
    if (!a) throw httpError(404, 'The activity does not exist (or the person is no longer watched).');
    const person = { key: a.actor_profile_url, name: a.w_name || a.actor_name, headline: a.w_headline || a.actor_headline, profile_url: a.actor_profile_url,
      accounts: await personAccounts(a.actor_profile_url) };
    const accounts = await listAccounts();
    const sender = accounts.find((x) => x.id === senderAccountId) || accounts.find((x) => person.accounts.some((y) => y.id === x.id)) || accounts[0];
    if (!sender) throw httpError(400, 'No connected LinkedIn account to send from.');
    const mode = await resolveMode(person, sender);
    const score = await db.get('SELECT * FROM activity_scores WHERE activity_id = $1', [activityId]);
    const cfg = await ai.config();
    const context = await contextText();
    const nmax = await noteMax(sender.id);
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps and its tone of voice.',
      mode === 'message'
        ? 'Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Open by referring naturally and specifically to their recent LinkedIn activity (what they wrote, shared, commented on or reacted to), connect it to how the sender\'s company can help, and end with one low-friction question. No subject line.'
        : `Write the note for a LinkedIn connection request. ${inviteRule(nmax)} Give a genuine, specific reason to connect based on their recent LinkedIn activity. No sales pitch, no links.`,
      'Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name]. Use the recipient\'s first name. Do not say you have been "following" or "watching" them. Do not invent facts that are not in the inputs. Do not sign with a name.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].join('\n');
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${person.name}${person.headline ? ` – ${person.headline}` : ''}`,
      score?.reason ? `Why this is relevant: ${score.reason}\nSuggested angle: ${score.angle}` : null,
      '',
      'Recent LinkedIn activity:',
      activityBlock(a),
    ].filter((x) => x != null).join('\n');
    const first = String(person.name || '').split(' ')[0];
    const r = await ai.generateJSON({
      system, prompt, schema: TEXT_SCHEMA, name: 'linkedin_text',
      mockResult: () => ({ text: mode === 'message'
        ? `Hi ${first}, I read your recent post – really interesting point. It's close to what we work on every day. How are you handling it today?`
        : `Hi ${first}, I read your recent post and found it interesting – it's close to what we work on. Would be great to connect.` }),
    });
    let text = String(r.data.text || '').trim();
    text = mode === 'invite' ? fitInviteNote(text, nmax) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id IS NULL AND person_key = $1 AND status = 'draft'", [person.key]);
    return db.get(`INSERT INTO prospect_messages (lookup_id, activity_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by)
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11) RETURNING *`,
    [activityId, person.key, person.name, person.profile_url, sender.id, sender.name, mode, text, r.provider, r.model, user || '']);
  }

  /** Sends a draft – or, outside the sending schedule, queues it until the next sending window. */
  async function send(messageId, { text, user, now = new Date() }) {
    const m = await db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId]);
    if (!m) throw httpError(404, 'The draft does not exist.');
    if (m.status === 'scheduled') throw httpError(409, 'This message is already scheduled. Cancel the scheduling first if you want to change it.');
    if (m.status !== 'draft') throw httpError(409, 'This draft has already been sent or discarded.');
    const body = String(text ?? m.text).trim();
    if (!body) throw httpError(400, 'The text is empty.');
    const nmax = m.mode === 'invite' ? await noteMax(m.sender_account_id) : INVITE_NOTE_MAX;
    if (m.mode === 'invite' && body.length > nmax) throw httpError(400, `A connection request note from ${m.sender_account_name || 'this account'} can be at most ${nmax} characters (now ${body.length}).`);
    if (m.mode === 'message' && body.length > MESSAGE_MAX) throw httpError(400, `The message is too long (max ${MESSAGE_MAX} characters).`);
    if (!m.profile_url) throw httpError(400, 'The person has no LinkedIn URL.');
    if (schedule) {
      const st = await schedule.status(now);
      if (!st.open) {
        if (!st.next) throw httpError(400, 'The sending schedule has no open hours. Change it under Settings → Sending schedule.');
        const queued = await db.run(`UPDATE prospect_messages SET status = 'scheduled', text = $2, scheduled_for = $3, sent_by = $4, error = NULL
          WHERE id = $1 AND status = 'draft'`, [messageId, body, st.next, user || '']);
        if (!queued) throw httpError(409, 'This draft is already being sent.');
        log(`${m.mode === 'message' ? 'Message' : 'Connection request'} to ${m.person_name} scheduled for ${st.nextText}`);
        return { ...(await db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId])), scheduled: true, scheduledText: st.nextText };
      }
    }
    const claimed = await db.run("UPDATE prospect_messages SET status = 'sending', text = $2 WHERE id = $1 AND status = 'draft'", [messageId, body]);
    if (!claimed) throw httpError(409, 'This draft is already being sent.');
    await deliver(m, body, user, 'draft');
    return db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId]);
  }

  /** Sends a claimed (status = sending) message. On failure it goes back to `backTo` with the error. */
  async function deliver(m, body, user, backTo, { keepOnLimit = false } = {}) {
    try {
      if (m.mode === 'message') await linkup.sendMessageFor(m.sender_account_id, m.profile_url, body);
      else await linkup.inviteFor(m.sender_account_id, m.profile_url, body);
    } catch (err) {
      if (/CUSTOM_MESSAGE_TOO_LONG|message is too long/i.test(`${err.code} ${err.message}`)) {
        err.message = `LinkedIn rejected the note as too long for this account (${body.length} characters). Shorten it – a free LinkedIn account allows at most 200 characters, a paid one 300.`;
      }
      if (err.status === 429 || /RATE_LIMIT/i.test(`${err.code} ${err.subCode} ${err.message}`)) {
        err.rateLimited = true;
        err.status = 429;
        err.message = `LinkedIn's ${m.mode === 'message' ? 'message' : 'connection request'} limit for ${m.sender_account_name || 'this account'} is reached. Try again later – see the daily sending limits on the home page.`;
      }
      // A scheduled message that hits LinkedIn's limit stays in the queue and is tried again on a later run.
      const to = err.rateLimited && keepOnLimit ? 'scheduled' : backTo;
      await db.run('UPDATE prospect_messages SET status = $3, error = $2 WHERE id = $1', [m.id, String(err.message || err), to]);
      throw err;
    }
    await db.run("UPDATE prospect_messages SET status = 'sent', sent_at = now(), sent_by = $2, error = NULL WHERE id = $1", [m.id, user || '']);
    log(`${m.mode === 'message' ? 'Message' : 'Connection request'} sent to ${m.person_name} from ${m.sender_account_name}`);
  }

  /**
   * Sends queued (scheduled) messages whose time has come – only while the sending schedule is open.
   * A message that fails goes back to being a draft with the error, so it is never retried blindly.
   */
  async function sendScheduled({ limit = 10, timeBudgetMs = 20000, now = new Date() } = {}) {
    const out = { sent: 0, failed: 0, waiting: 0, open: true };
    // Messages stuck in "sending" (an interrupted function) go back in the queue after 10 minutes.
    await db.run("UPDATE prospect_messages SET status = 'scheduled' WHERE status = 'sending' AND scheduled_for IS NOT NULL AND scheduled_for < now() - interval '10 minutes'");
    if (schedule && !(await schedule.status(now)).open) {
      out.open = false;
      out.waiting = (await db.get("SELECT COUNT(*)::int AS n FROM prospect_messages WHERE status = 'scheduled'")).n;
      return out;
    }
    const t0 = Date.now();
    // The schedule is open now, so everything in the queue may go (scheduled_for is only the estimate shown to the user).
    const rows = await db.all("SELECT * FROM prospect_messages WHERE status = 'scheduled' ORDER BY scheduled_for, id LIMIT $1", [limit]);
    const limited = new Set(); // account + mode that hit LinkedIn's limit in this run
    for (const m of rows) {
      if (Date.now() - t0 > timeBudgetMs) break;
      if (limited.has(`${m.sender_account_id}:${m.mode}`)) continue;
      const claimed = await db.run("UPDATE prospect_messages SET status = 'sending' WHERE id = $1 AND status = 'scheduled'", [m.id]);
      if (!claimed) continue;
      try { await deliver(m, m.text, m.sent_by, 'draft', { keepOnLimit: true }); out.sent++; }
      catch (err) {
        if (err.rateLimited) { limited.add(`${m.sender_account_id}:${m.mode}`); out.limited = (out.limited || 0) + 1; continue; }
        out.failed++; log(`Scheduled message ${m.id} to ${m.person_name} failed: ${err.message}`);
      }
    }
    out.waiting = (await db.get("SELECT COUNT(*)::int AS n FROM prospect_messages WHERE status = 'scheduled'")).n;
    return out;
  }

  /** Takes a scheduled message back to a draft so it can be edited or discarded. */
  async function unschedule(messageId) {
    const n = await db.run("UPDATE prospect_messages SET status = 'draft', scheduled_for = NULL WHERE id = $1 AND status = 'scheduled'", [messageId]);
    if (!n) throw httpError(409, 'This message is no longer scheduled (it may already have been sent).');
    return db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId]);
  }

  async function scheduledList() {
    return db.all(`SELECT id, person_name, profile_url, sender_account_name, mode, text, scheduled_for, sent_by AS scheduled_by, created_at
      FROM prospect_messages WHERE status = 'scheduled' ORDER BY scheduled_for, id LIMIT 200`);
  }

  async function discard(messageId) {
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status IN ('draft', 'scheduled')", [messageId]);
  }

  return { listDocs, saveDoc, setDocEnabled, deleteDoc, contextText, scoreCompany, scorePending, list, generate, send, discard, sendScheduled, unschedule, scheduledList,
    scoreActivities, scoreAllActivities, activityList, dismissActivity, getActivityLevel, setActivityLevel, activityMinScore,
    generateForActivity, pendingActivityCount };
}

module.exports = { createProspectsService, fitInviteNote, inviteRule, personKey, languageInstruction, SCORE_SCHEMA, TEXT_SCHEMA, INVITE_NOTE_MAX, MESSAGE_MAX };
