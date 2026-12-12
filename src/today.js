// Version 3: "Who should I work on today?"
//
// Gathers every signal the app has about people – watched contacts' activity, profile viewers, people at
// and new connections – merges them per person, lets AI pick the 10–20 most
// worthwhile people right now (with a reason), and writes a LinkedIn message per person that uses the
// Context and everything known about the recipient (profile, signals, earlier messages, conversation).

const { httpError } = require('./outreach');
const { normalizeLinkedinUrl } = require('./csv');
const { fitInviteNote, inviteRule, languageInstruction, TEXT_SCHEMA, MESSAGE_MAX, INVITE_NOTE_MAX } = require('./prospects');

const SOURCES = ['all', 'activity', 'viewers', 'discover'];
const SEARCH_RESULTS = 25; // per search
const MAX_SEARCHES = 6;

const CRITERIA_SCHEMA = {
  type: 'object',
  properties: {
    titles: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    industries: { type: 'array', items: { type: 'string' } },
    locations: { type: 'array', items: { type: 'string' } },
    explanation: { type: 'string' },
  },
  required: ['titles', 'keywords', 'industries', 'locations', 'explanation'],
  additionalProperties: false,
};
const listOf = (v, max, len = 80) => (Array.isArray(v) ? v : String(v || '').split(','))
  .map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, len)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, max);
/** Cleans search criteria from the user or the AI. */
function cleanCriteria(c = {}) {
  return {
    titles: listOf(c.titles, 8), keywords: listOf(c.keywords, 6), industries: listOf(c.industries, 4), locations: listOf(c.locations, 4),
    network: ['S', 'O', 'SO'].includes(c.network) ? c.network : 'S',
    explanation: String(c.explanation || '').slice(0, 600),
  };
}
const MAX_CANDIDATES = 50; // sent to the AI for ranking
const MIN_PICKS = 10;
const MAX_PICKS = 20;
const DISMISS_DAYS = 30;
const PROFILE_CACHE_DAYS = 7;

const clip = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n)}…` : x; };
const keyOf = (url) => normalizeLinkedinUrl(url) || (url ? String(url).trim() : null);
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    picks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          priority: { type: 'integer' },
          why: { type: 'string' },
          approach: { type: 'string' },
        },
        required: ['id', 'priority', 'why', 'approach'],
        additionalProperties: false,
      },
    },
  },
  required: ['picks'],
  additionalProperties: false,
};

function activityWhat(a) {
  const author = a.post_author_name ? `${a.post_author_name}'s` : 'a';
  switch (a.type) {
    case 'post': return 'Wrote a post';
    case 'reshare': return `Reshared ${author} post`;
    case 'comment': return `Commented on ${author} post`;
    case 'reaction': return `Reacted${a.reaction_type ? ` (${String(a.reaction_type).toLowerCase()})` : ''} to ${author} post`;
    default: return 'Was active on LinkedIn';
  }
}

function createTodayService({ db, linkup, ai, contextText, listAccounts, activityMinScore = async () => 40, noteMax = async () => INVITE_NOTE_MAX, excludedKeys = null, log = console.log }) {
  /** People in cool down (contacted, waiting for an answer) or in a conversation in the inbox. */
  async function cooledDown(people) {
    if (excludedKeys) return [...(await excludedKeys(people))].map((k) => ({ k }));
    return db.all(`SELECT DISTINCT person_key AS k FROM prospect_messages WHERE status IN ('sent', 'sending', 'scheduled') AND person_key = ANY($1::text[])`, [people.map((p) => p.key)]);
  }
  // ---------- Candidates ----------
  async function collect(source) {
    const people = new Map();
    const person = (url, base, aliases = []) => {
      const key = keyOf(url);
      if (!key) return null;
      if (!people.has(key)) people.set(key, { key, profile_url: key, name: '', headline: '', picture: '', company: '', signals: [], urls: [] });
      const p = people.get(key);
      for (const a of [url, ...aliases]) if (a && !p.urls.includes(a)) p.urls.push(a);
      for (const f of ['name', 'headline', 'picture', 'company']) if (!p[f] && base[f]) p[f] = base[f];
      return p;
    };
    const want = (s) => source === 'all' || source === s;

    if (want('activity')) {
      // The match level (1–10, set by the user) decides how closely an activity must match the Context.
      // At the lowest level every activity of a watched contact counts, judged or not.
      const minScore = await activityMinScore();
      const rows = await db.all(`SELECT a.*, w.name AS w_name, w.headline AS w_headline, w.picture AS w_picture, s.score, s.reason, s.angle
        FROM linkedin_activities a JOIN watched_contacts w ON w.profile_url = a.actor_profile_url
        LEFT JOIN activity_scores s ON s.activity_id = a.id
        WHERE s.dismissed IS NOT TRUE AND ($1::int IS NULL OR s.score >= $1::int)
          AND COALESCE(a.occurred_at, a.detected_at) > now() - interval '30 days'
        ORDER BY s.score DESC NULLS LAST, COALESCE(a.occurred_at, a.detected_at) DESC LIMIT 300`, [minScore]);
      for (const a of rows) {
        const p = person(a.actor_profile_url, { name: a.w_name || a.actor_name, headline: a.w_headline || a.actor_headline, picture: a.w_picture || a.actor_picture });
        if (!p || p.signals.filter((x) => x.type === 'activity').length >= 3) continue;
        p.signals.push({ type: 'activity', score: a.score, at: a.occurred_at || a.detected_at, title: activityWhat(a),
          text: clip(a.text || a.post_text, 400), quote: a.text && a.post_text ? clip(a.post_text, 200) : null, url: a.post_url, reason: a.reason, angle: a.angle });
      }
    }
    if (want('viewers')) {
      const rows = await db.all(`SELECT * FROM profile_viewers WHERE NOT dismissed AND score >= 40 AND last_seen_at > now() - interval '30 days'
        ORDER BY score DESC LIMIT 200`);
      for (const v of rows) {
        const p = person(v.public_url || v.viewer_url, { name: v.name, headline: v.headline, picture: v.picture, company: v.current_company }, [v.viewer_url]);
        if (!p) continue;
        p.signals.push({ type: 'viewer', score: v.score, at: v.first_seen_at, title: `Viewed ${v.account_name || 'your'}'s profile`, viewed_account_id: v.account_id,
          text: [v.current_title, v.current_company].filter(Boolean).join(' at '), reason: v.reason, angle: v.angle });
      }
    }
    if (source === 'all') {
      const rows = await db.all(`SELECT * FROM linkedin_connections WHERE NOT baseline AND detected_at > now() - interval '14 days' ORDER BY detected_at DESC LIMIT 100`);
      for (const c of rows) {
        const p = person(c.profile_url, { name: c.name, headline: c.job_title, picture: c.profile_picture });
        if (!p || p.signals.some((x) => x.type === 'new_contact')) continue;
        p.signals.push({ type: 'new_contact', score: null, at: c.detected_at, title: `New connection of ${c.account_name || 'your account'}`, text: '' });
      }
    }

    // Leave out people in cool down (written to, no answer yet), in a conversation in the inbox, or dismissed from this list.
    const keys = [...people.keys()];
    if (keys.length) {
      const recent = await cooledDown([...people.values()]);
      const dismissed = await db.all('SELECT person_key AS k FROM today_dismissed WHERE until > now() AND person_key = ANY($1::text[])', [keys]);
      for (const r of [...recent, ...dismissed]) people.delete(r.k);
    }

    const list = [...people.values()].filter((p) => p.name || p.headline);
    for (const p of list) {
      const scores = p.signals.map((s) => s.score).filter((s) => s != null);
      const best = scores.length ? Math.max(...scores) : 35;
      const latest = Math.max(...p.signals.map((s) => new Date(s.at || 0).getTime()));
      const days = (Date.now() - latest) / 86400e3;
      p.rank = best + Math.min(12, (p.signals.length - 1) * 4) + (days < 3 ? 5 : days < 7 ? 2 : 0);
      p.latest = new Date(latest).toISOString();
      p.signals.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    }
    list.sort((a, b) => b.rank - a.rank);
    return list.slice(0, MAX_CANDIDATES);
  }

  async function connectedAccounts(keys) {
    if (!keys.length) return {};
    const rows = await db.all('SELECT DISTINCT profile_url, account_id, account_name FROM linkedin_connections WHERE profile_url = ANY($1::text[])', [keys]);
    // A LinkedIn account that is reconnected in LinkupAPI gets a new id, while the connections synced
    // earlier keep the old one. Map them to the current account with the same name, so the person
    // still counts as connected to the account we send from.
    let current = null;
    try { current = await listAccounts(); } catch (err) { log(`Could not list LinkedIn accounts: ${err.message}`); }
    const byId = new Map((current || []).map((a) => [a.id, a]));
    const byName = new Map((current || []).filter((a) => a.name).map((a) => [String(a.name).toLowerCase(), a]));
    const out = {};
    for (const r of rows) {
      let acc = { id: r.account_id, name: r.account_name || r.account_id };
      if (current && !byId.has(r.account_id)) {
        const same = r.account_name && byName.get(String(r.account_name).toLowerCase());
        if (!same) continue; // an account that is no longer connected can't send anything
        acc = { id: same.id, name: same.name };
      }
      const list = (out[r.profile_url] ||= []);
      // One entry per account (also when the account list couldn't be read: same name = same account).
      if (!list.some((x) => x.id === acc.id || (x.name && String(x.name).toLowerCase() === String(acc.name).toLowerCase()))) list.push(acc);
    }
    return out;
  }

  // ---------- Find new people (LinkedIn search from the Context) ----------
  async function getCriteria() {
    const row = await db.get("SELECT value FROM settings WHERE key = 'discover_criteria'");
    try { return row ? cleanCriteria(JSON.parse(row.value)) : null; } catch { return null; }
  }
  async function saveCriteria(c) {
    const clean = cleanCriteria(c);
    await db.run(`INSERT INTO settings (key, value) VALUES ('discover_criteria', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(clean)]);
    return clean;
  }
  /** The AI reads the Context and suggests who to search for on LinkedIn. */
  async function suggestCriteria() {
    const context = await contextText();
    if (!context) throw httpError(400, 'Add a Context first (your website or a document) – the search is based on who you sell to.');
    const r = await ai.generateJSON({
      system: [
        'You help a B2B company find new prospects on LinkedIn. From the company\'s context documents, decide who to search for.',
        'titles: 3–6 job titles of the people who buy, decide or strongly influence the purchase (as people write them on LinkedIn, in the language most used in the target market; short, e.g. "Head of Sales", "CFO").',
        'keywords: 0–3 short words that should appear in the right people\'s profiles (e.g. an industry term). Leave empty if titles are enough.',
        'industries: 0–3 industries of the ideal customers. locations: 0–2 countries or cities where the ideal customers are (from the context; empty if not stated).',
        'explanation: one or two sentences on why these people fit.',
        '',
        '<context>', context, '</context>',
      ].join('\n'),
      prompt: 'Return the search criteria.',
      schema: CRITERIA_SCHEMA, name: 'prospect_search',
      mockResult: () => ({ titles: ['Head of Sales', 'CEO'], keywords: [], industries: ['Software Development'], locations: ['Sweden'], explanation: 'The people who own revenue at B2B companies.' }),
    });
    return saveCriteria({ ...r.data, network: (await getCriteria())?.network });
  }
  /** Runs LinkedIn searches from the main account and returns new people as candidates. */
  async function searchCandidates(criteria) {
    const c = cleanCriteria(criteria);
    if (!c.titles.length && !c.keywords.length) throw httpError(400, 'Add at least one job title or keyword to search for.');
    const accounts = await listAccounts();
    if (!accounts.length) throw httpError(400, 'Connect a LinkedIn account first (LinkedIn Setup).');
    const from = accounts[0];
    const queries = (c.titles.length ? c.titles : ['']).slice(0, MAX_SEARCHES).map((title) => {
      const params = { count: SEARCH_RESULTS, limit: SEARCH_RESULTS };
      if (title) params.title = title;
      if (c.keywords.length) params.keyword = c.keywords.join(' ');
      if (c.locations[0]) params.location = c.locations[0];
      if (c.industries[0]) params.industry = c.industries[0];
      if (c.network !== 'SO') params.network = c.network;
      return { title, params };
    });
    const people = new Map();
    const errors = [];
    for (const q of queries) {
      let found;
      try { found = await linkup.searchPeopleFor(from.id, q.params); } catch (err) { errors.push(err.message); continue; }
      for (const p of found || []) {
        const key = keyOf(p.profile_url);
        if (!key || people.has(key) || /^1st|first/i.test(String(p.connection_level || ''))) continue;
        const headline = p.job_title || p.headline || '';
        const company = (/\b(?:at|på|@)\s+(.+)$/i.exec(headline) || [])[1] || '';
        people.set(key, { key, profile_url: key, name: p.name || '', headline, picture: p.profile_picture || '', company: clip(company, 120),
          rank: 40, latest: new Date().toISOString(),
          signals: [{ type: 'search', score: null, at: new Date().toISOString(), title: `Found by searching LinkedIn for “${q.title || c.keywords.join(' ')}”${c.locations[0] ? ` in ${c.locations[0]}` : ''}`,
            text: [headline, p.location].filter(Boolean).join(' · '), reason: p.connection_level ? `${p.connection_level} connection` : null }] });
      }
    }
    if (!people.size && errors.length) throw httpError(502, `The LinkedIn search failed: ${errors[0]}`);
    // Leave out people already connected to one of our accounts, in cool down or dismissed.
    const keys = [...people.keys()];
    if (keys.length) {
      const known = await db.all('SELECT DISTINCT profile_url AS k FROM linkedin_connections WHERE profile_url = ANY($1::text[])', [keys]);
      const recent = await cooledDown([...people.values()]);
      const dismissed = await db.all('SELECT person_key AS k FROM today_dismissed WHERE until > now() AND person_key = ANY($1::text[])', [keys]);
      for (const r of [...known, ...recent, ...dismissed]) people.delete(r.k);
    }
    return [...people.values()].filter((p) => p.name).slice(0, MAX_CANDIDATES);
  }

  // ---------- Build a list ----------
  async function build({ source = 'all', user, criteria }) {
    if (!SOURCES.includes(source)) throw httpError(400, 'Unknown list type.');
    let candidates;
    if (source === 'discover') {
      const c = criteria ? await saveCriteria(criteria) : (await getCriteria()) || await suggestCriteria();
      candidates = await searchCandidates(c);
    } else candidates = await collect(source);
    const connected = await connectedAccounts(candidates.map((c) => c.key));
    let picks;
    let provider = null;
    if (candidates.length) {
      const context = await contextText();
      const cfg = await ai.config();
      const want = Math.min(MAX_PICKS, Math.max(Math.min(MIN_PICKS, candidates.length), Math.round(candidates.length / 2)));
      const system = [
        'You are a sales assistant for a B2B company. Every day you pick the people the user should work on today on LinkedIn.',
        'You get the company\'s context documents (what it sells, to whom, how) and a list of candidates with every signal we have about them: their LinkedIn activity, visits to our profiles, new connections. Each signal may have an earlier AI relevance score (0–100).',
        source === 'discover'
          ? `These candidates were found by a LinkedIn search and have no other signals. Pick the ${want} who best fit the ideal customer and buyer roles in the context, judged on their role, seniority and company (fewer if fewer genuinely fit – leave out anyone who does not fit). "why" must say what in their role or company fits.`
          : `Pick the ${want} people most worth contacting today (fewer if fewer are genuinely worth it). Prefer: strong fit with the ideal customer and buyer roles in the context, fresh and specific signals, several signals on the same person, and people we are already connected to (easier to reach).`,
        'For each pick give: priority (0–100), "why" – one or two concrete sentences on why to contact them now, naming the actual signal – and "approach": a short suggestion for how to open the conversation.',
        'Base everything only on the information given; do not invent facts.',
        languageInstruction(cfg.language),
        '',
        '<context>',
        context || '(No context documents have been added yet.)',
        '</context>',
      ].join('\n');
      const prompt = [
        'Candidates:',
        ...candidates.map((c, i) => [
          `\n[${i + 1}] ${c.name || 'Unknown'}${c.headline ? ` – ${c.headline}` : ''}${c.company && !String(c.headline).includes(c.company) ? ` (${c.company})` : ''}`,
          `Connected to us: ${(connected[c.key] || []).length ? 'yes' : 'no'}`,
          ...c.signals.map((s) => `- ${iso(s.at) || '?'} · ${s.title}${s.score != null ? ` · score ${s.score}` : ''}${s.text ? `: ${clip(s.text, 300)}` : ''}${s.reason ? ` (why relevant: ${clip(s.reason, 200)})` : ''}`),
        ].join('\n')),
        '',
        'Return the picks, using the number in brackets as id.',
      ].join('\n');
      try {
        const r = await ai.generateJSON({
          system, prompt, schema: PICK_SCHEMA, name: 'today_picks',
          mockResult: () => ({ picks: candidates.slice(0, want).map((c, i) => ({ id: i + 1, priority: Math.max(10, Math.min(100, Math.round(c.rank))),
            why: `${c.signals[0].title}${c.signals[0].text ? ` – “${clip(c.signals[0].text, 80)}”` : ''}. ${c.signals[0].reason || 'Fits what you offer.'}`,
            approach: c.signals[0].angle || 'Refer to the signal and ask a short question.' })) }),
        });
        provider = r.provider;
        const seen = new Set();
        picks = (r.data.picks || []).filter((p) => candidates[p.id - 1] && !seen.has(p.id) && seen.add(p.id)).slice(0, MAX_PICKS)
          .map((p) => ({ c: candidates[p.id - 1], priority: Math.max(0, Math.min(100, Math.round(Number(p.priority) || 0))), why: clip(p.why, 600), approach: clip(p.approach, 400) }));
      } catch (err) {
        if (err.status === 400) throw err; // no AI provider connected
        log(`Today list: AI ranking failed, using signal scores instead: ${err.message}`);
        picks = null;
        provider = 'fallback';
      }
      if (!picks) {
        picks = candidates.slice(0, want).map((c) => ({ c, priority: Math.min(100, Math.round(c.rank)), why: [c.signals[0].title, c.signals[0].reason].filter(Boolean).join(' – '), approach: c.signals[0].angle || '' }));
      }
      picks.sort((a, b) => b.priority - a.priority);
    } else picks = [];

    const list = await db.get('INSERT INTO today_lists (source, created_by, candidate_count, provider) VALUES ($1, $2, $3, $4) RETURNING *',
      [source, user || '', candidates.length, provider]);
    for (const [i, p] of picks.entries()) {
      const { c } = p;
      await db.run(`INSERT INTO today_items (list_id, rank, person_key, name, headline, picture, company, profile_url, priority, why, approach, signals)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [list.id, i + 1, c.key, clip(c.name, 200), clip(c.headline, 300), c.picture || '', clip(c.company, 200), c.profile_url, p.priority, p.why, p.approach, JSON.stringify(c.signals)]);
    }
    return get(list.id);
  }

  async function latest(source = 'all') {
    const l = await db.get(`SELECT id FROM today_lists WHERE source = $1 AND created_at > now() - interval '18 hours' ORDER BY id DESC LIMIT 1`, [source]);
    return l ? get(l.id) : null;
  }

  async function get(listId) {
    const list = await db.get('SELECT * FROM today_lists WHERE id = $1', [listId]);
    if (!list) throw httpError(404, 'The list does not exist.');
    const items = await db.all('SELECT * FROM today_items WHERE list_id = $1 AND NOT dismissed ORDER BY rank', [listId]);
    const connected = await connectedAccounts(items.map((i) => i.person_key));
    // People who went into cool down after the list was made (written to from another list or page) leave the list.
    const cooled = excludedKeys ? await excludedKeys(items.map((i) => ({ key: i.person_key, name: i.name, profile_url: i.profile_url }))) : new Set();
    const out = [];
    for (const it of items) {
      const msgs = await db.all('SELECT * FROM prospect_messages WHERE lookup_id IS NULL AND person_key = $1 ORDER BY id DESC', [it.person_key]);
      const sentHere = msgs.find((m) => m.status === 'scheduled' || m.status === 'sending' || (m.status === 'sent' && new Date(m.sent_at) >= new Date(list.created_at)));
      if (cooled.has(it.person_key) && !sentHere) continue;
      const research = await db.get('SELECT * FROM person_research WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [it.person_key]);
      out.push({
        id: it.id, rank: it.rank, key: it.person_key, name: it.name, headline: it.headline, picture: it.picture, company: it.company,
        profile_url: it.profile_url, priority: it.priority, why: it.why, approach: it.approach,
        signals: typeof it.signals === 'string' ? JSON.parse(it.signals) : it.signals || [],
        accounts: connected[it.person_key] || [],
        draft: msgs.find((m) => m.status === 'draft') || null,
        sent: sentHere || null,
        research: research ? publicResearch(research) : null,
      });
    }
    return { list, items: out };
  }

  async function dismiss(itemId) {
    const it = await db.get('UPDATE today_items SET dismissed = true WHERE id = $1 RETURNING person_key', [itemId]);
    if (!it) throw httpError(404, 'The person is not on the list.');
    await db.run(`INSERT INTO today_dismissed (person_key, until) VALUES ($1, now() + interval '${DISMISS_DAYS} days')
      ON CONFLICT (person_key) DO UPDATE SET until = EXCLUDED.until`, [it.person_key]);
  }

  // ---------- What we know about the recipient ----------
  async function profileFor(senderId, url) {
    const cached = await db.get(`SELECT * FROM person_profiles WHERE profile_url = $1 AND fetched_at > now() - interval '${PROFILE_CACHE_DAYS} days'`, [url]);
    if (cached) return { data: typeof cached.data === 'string' ? JSON.parse(cached.data) : cached.data, fetchedBy: cached.fetched_by };
    try {
      const data = await linkup.getProfile(senderId, url);
      const slim = {
        name: [data.first_name, data.last_name].filter(Boolean).join(' '), headline: data.headline || '', location: data.location || '',
        industry: data.industry || '', summary: clip(data.summary, 1200), relationship: data.relationship || '',
        experience: (data.experience || []).slice(0, 5).map((e) => ({ title: e.title, company: e.company, start: e.start_date, end: e.end_date || '', description: clip(e.description, 300) })),
      };
      await db.run(`INSERT INTO person_profiles (profile_url, data, fetched_by, fetched_at) VALUES ($1, $2, $3, now())
        ON CONFLICT (profile_url) DO UPDATE SET data = EXCLUDED.data, fetched_by = EXCLUDED.fetched_by, fetched_at = now()`, [url, JSON.stringify(slim), senderId]);
      return { data: slim, fetchedBy: senderId };
    } catch (err) {
      log(`Could not fetch the profile ${url}: ${err.message}`);
      return { data: null, fetchedBy: null };
    }
  }

  /** The LinkedIn conversation between the sending account and the person, oldest first. */
  async function conversationWith(senderId, url) {
    let messages = [];
    try {
      if (linkup.getConversationFor) ({ messages } = await linkup.getConversationFor(senderId, url, { count: CONVO_COUNT }));
      else if (linkup.getConversation && senderId === linkup.accountId) ({ messages } = await linkup.getConversation(url, { count: CONVO_COUNT }));
    } catch { return { ok: false, messages: [] }; }
    return {
      ok: true,
      messages: (messages || []).slice(0, CONVO_COUNT).reverse()
        .map((m) => ({ fromUs: !!m.sender_info?.is_me, at: m.timestamp ? new Date(m.timestamp) : null, text: String(m.text || '').trim() || (m.attachments?.length ? '[attachment]' : '') }))
        .filter((m) => m.text),
    };
  }

  /** Everything we know about earlier contact between the sender and the recipient. */
  async function historyBetween(sender, it) {
    const convo = await conversationWith(sender.id, it.profile_url);
    const sent = await db.all(`SELECT text, mode, sent_at, sender_account_id, sender_account_name FROM prospect_messages
      WHERE person_key = $1 AND status = 'sent' ORDER BY sent_at DESC LIMIT 6`, [it.key]);
    const fromSender = sent.filter((h) => h.sender_account_id === sender.id);
    const fromColleagues = sent.filter((h) => h.sender_account_id !== sender.id);
    const conn = await db.get('SELECT detected_at, baseline FROM linkedin_connections WHERE account_id = $1 AND profile_url = $2', [sender.id, it.key]);
    const first = String(it.name || '').split(' ')[0] || 'them';
    const msgs = convo.messages;
    const last = msgs[msgs.length - 1];
    const lastOurs = [...msgs].reverse().find((m) => m.fromUs);
    const lastTheirs = [...msgs].reverse().find((m) => !m.fromUs);
    // Our own sends since their last reply (LinkedIn conversation first; our records if it couldn't be read).
    const unanswered = msgs.length
      ? msgs.filter((m) => m.fromUs && (!lastTheirs || m.at > lastTheirs.at)).length
      : fromSender.filter((h) => h.mode === 'message').length;
    const daysAgo = (d) => (d ? Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86400e3)) : null);

    let situation;
    if (msgs.length && last && !last.fromUs) {
      situation = `${first} wrote last (${daysAgo(last.at)} days ago) and is waiting for an answer from the sender. Reply to what they actually said first.`;
    } else if (msgs.length && unanswered) {
      situation = `The sender wrote last (${daysAgo(lastOurs?.at)} days ago) and ${first} has not answered ${unanswered === 1 ? 'that message' : `the last ${unanswered} messages`}. This is a follow-up: do not repeat the earlier message, add something new and make it easy to answer – no guilt-tripping about the missing reply.`;
    } else if (!msgs.length && fromSender.length) {
      situation = `The sender has contacted ${first} before (${fromSender.map((h) => `${h.mode === 'invite' ? 'connection request' : 'message'} ${daysAgo(h.sent_at)} days ago`).join(', ')}) without any conversation following. Treat this as a follow-up, not a first contact.`;
    } else if (!convo.ok) {
      situation = `The LinkedIn conversation with ${first} could not be read right now, so there may be earlier messages we cannot see. Write so it works both as a first message and as a continuation – do not claim it is the first contact.`;
    } else if (!msgs.length) {
      situation = `There is no earlier conversation between the sender and ${first}. This is the first message${conn && !conn.baseline ? ` – they connected ${daysAgo(conn.detected_at)} days ago` : ''}.`;
    }
    const lines = msgs.map((m) => `${m.fromUs ? `${sender.name} (sender)` : first} · ${m.at ? iso(m.at) : '?'}: ${clip(m.text, 500)}`);

    // A short note for the person who sends the message, shown on the draft.
    let note;
    if (msgs.length) {
      note = `Based on the conversation with ${first} (${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'}`
        + `${last ? `, last from ${last.fromUs ? sender.name : first}${last.at ? ` on ${iso(last.at)}` : ''}` : ''})`;
    } else if (fromSender.length) note = `Follow-up on ${fromSender.length === 1 ? 'an earlier message' : `${fromSender.length} earlier messages`} from ${sender.name}`;
    else note = convo.ok ? `No earlier conversation between ${sender.name} and ${first}` : `Couldn't read the earlier conversation from LinkedIn`;
    if (fromColleagues.length) note += ` · ${fromColleagues[0].sender_account_name || 'a colleague'} has also contacted ${first}`;

    return { messages: msgs, lines, fromSender, fromColleagues, situation, note, waitingOnUs: !!(last && !last.fromUs), unanswered };
  }

  // ---------- Write the message ----------
  async function generate({ itemId, senderAccountId, user }) {
    const { items } = await get((await db.get('SELECT list_id FROM today_items WHERE id = $1', [itemId]) || {}).list_id || 0);
    const it = items.find((x) => x.id === itemId);
    if (!it) throw httpError(404, 'The person is not on the list.');
    const accounts = await listAccounts();
    const sender = accounts.find((a) => a.id === senderAccountId) || accounts.find((a) => it.accounts.some((c) => c.id === a.id))
      || accounts.find((a) => a.id === linkup.accountId) || accounts[0];
    if (!sender) throw httpError(400, 'No connected LinkedIn account to send from.');

    const profile = await profileFor(sender.id, it.profile_url);
    let mode;
    if (it.accounts.some((a) => a.id === sender.id)) mode = 'message';
    else if (profile.data && profile.fetchedBy === sender.id && /^1st/i.test(profile.data.relationship)) mode = 'message';
    else {
      const { status } = await linkup.checkConnectionFor(sender.id, it.profile_url);
      if (status === 'connected') mode = 'message';
      else if (status === 'pending_sent') throw httpError(409, `${sender.name} has already sent ${it.name} a connection request that is waiting for a reply.`);
      else mode = 'invite';
    }
    const hist = await historyBetween(sender, it);
    const viewedSender = it.signals.some((s) => s.type === 'viewer' && s.viewed_account_id === sender.id);
    const research = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'completed'
      AND created_at > now() - interval '${RESEARCH_FRESH_DAYS} days' ORDER BY id DESC LIMIT 1`, [it.key]);
    const rs = research ? asJson(research.result) : null;

    const cfg = await ai.config();
    const context = await contextText();
    const nmax = await noteMax(sender.id);
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps, and its tone of voice.',
      mode === 'message'
        ? 'Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Open with the most relevant concrete thing we know about them right now (their activity, their role), connect it to how the sender\'s company can help, and end with one low-friction question. No subject line.'
        : `Write the note for a LinkedIn connection request. ${inviteRule(nmax)} Give a genuine, specific reason to connect based on what we know about them. No sales pitch, no links.`,
      'The history between the sender and the recipient decides what kind of message this is. Read it first and write the next natural message in that relationship:',
      '- If there is an earlier conversation, continue it: match its tone and level of familiarity, refer back to what was said when it helps, and never introduce the sender or the company again as if they had not met.',
      '- If the recipient wrote last, answer what they said before anything else. If they asked a question, answer it. If they said no, not now, or asked not to be contacted, respect it – write a short, gracious reply or, only if a long time has passed and there is a clear new reason, a light check-in.',
      '- If the sender wrote last without an answer, this is a follow-up: short, adds something new (often the current signal), no "just following up" or "bumping this", no reproach.',
      '- Never repeat a sentence, question or offer that was already sent. Do not contradict anything the sender said earlier.',
      '- If a colleague has already been in touch, do not act as if the company has never contacted them.',
      '- If there is no history, write a first message.',
      viewedSender
        ? 'The recipient recently viewed the sender\'s LinkedIn profile; you may mention it lightly and naturally, never in a pushy way.'
        : 'Never say that we track, watch or monitor them, and do not mention profile views.',
      'Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name]. Use the recipient\'s first name. Do not invent facts that are not in the inputs. Do not sign with a name.',
      rs ? 'You also get web research on the recipient and their company. If a finding gives a natural, specific reason to talk that relates to what the sender\'s company does, you may build the opening on it instead of the LinkedIn signal. Use at most one or two facts, refer to them the way a well-informed person would (e.g. "saw that you …"), and never say or imply that you researched them. Ignore findings the research marks as uncertain.' : null,
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].filter((x) => x != null).join('\n');
    const p = profile.data;
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient: ${it.name}${it.headline ? ` – ${it.headline}` : ''}`,
      p?.location ? `Location: ${p.location}` : null,
      p?.industry ? `Industry: ${p.industry}` : null,
      p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})${e.description ? `: ${e.description}` : ''}`).join('\n')}` : null,
      p?.summary ? `About: ${p.summary}` : null,
      '',
      'What is happening now (signals):',
      ...it.signals.map((s) => `- ${iso(s.at) || '?'} · ${s.title}${s.text ? `: "${s.text}"` : ''}${s.quote ? ` (on: "${s.quote}")` : ''}`),
      '',
      `Why contact them today: ${it.why}`,
      it.approach ? `Suggested approach: ${it.approach}` : null,
      '',
      `History between ${sender.name} and ${it.name}:`,
      hist.situation || null,
      hist.lines.length ? `LinkedIn conversation (oldest first):\n${hist.lines.join('\n')}` : null,
      !hist.lines.length && hist.fromSender.length ? `Sent earlier from ${sender.name}:\n${hist.fromSender.map((h) => `- ${iso(h.sent_at)} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 400)}`).join('\n')}` : null,
      hist.fromColleagues.length ? `Sent earlier by colleagues:\n${hist.fromColleagues.map((h) => `- ${iso(h.sent_at)} from ${h.sender_account_name || '?'} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 300)}`).join('\n')}` : null,
      rs ? `\nWeb research (${iso(research.created_at)}, identity match: ${rs.identity?.confidence || '?'}):\n${researchText(rs)}` : null,
    ].filter((x) => x != null).join('\n');
    const first = String(it.name || '').split(' ')[0];
    const r = await ai.generateJSON({
      system, prompt, schema: TEXT_SCHEMA, name: 'linkedin_text',
      mockResult: () => ({ text: mode === 'message' && hist.waitingOnUs
        ? `Hi ${first}, thanks for your message – ${it.signals[0]?.title ? `and I saw: ${it.signals[0].title.toLowerCase()}.` : 'good to hear from you.'} Happy to continue the conversation – what would be most useful for you?`
        : mode === 'message'
        ? `Hi ${first}, ${it.signals[0]?.title ? `I noticed: ${it.signals[0].title.toLowerCase()}.` : ''} That's close to what we help teams with every day. How are you handling it today?`
        : `Hi ${first}, ${it.signals[0]?.title ? `${it.signals[0].title.toLowerCase()} caught my eye` : 'your work caught my eye'} – would be great to connect.` }),
    });
    let text = String(r.data.text || '').trim();
    text = mode === 'invite' ? fitInviteNote(text, nmax) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id IS NULL AND person_key = $1 AND status = 'draft'", [it.key]);
    const row = await db.get(`INSERT INTO prospect_messages (lookup_id, today_item_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by, history_note)
      VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11, $12) RETURNING *`,
    [it.id, it.key, it.name, it.profile_url, sender.id, sender.name, mode, text, r.provider, r.model, user || '', hist.note]);
    return row;
  }

  // ---------- Web research on a person and their company ----------
  async function research({ itemId, user }) {
    const it = await db.get('SELECT * FROM today_items WHERE id = $1', [itemId]);
    if (!it) throw httpError(404, 'The person is not on the list.');
    const running = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'running' AND created_at > now() - interval '15 minutes'
      ORDER BY id DESC LIMIT 1`, [it.person_key]);
    if (running) return publicResearch(running);
    const accounts = await listAccounts().catch(() => []);
    const fetcher = accounts.find((a) => a.id === linkup.accountId) || accounts[0];
    const profile = fetcher ? await profileFor(fetcher.id, it.profile_url) : { data: null };
    const p = profile.data;
    const company = it.company || p?.experience?.find((e) => !e.end)?.company || p?.experience?.[0]?.company || '';
    const signals = typeof it.signals === 'string' ? JSON.parse(it.signals) : it.signals || [];
    const context = await contextText();
    const cfg = await ai.config();
    const instructions = [
      'You research a B2B prospect on the web before a salesperson contacts them on LinkedIn.',
      'Goal: find recent, verifiable facts about the person and their current company that relate to what the seller offers (see the context documents) and that make a natural, specific opening for a conversation. Examples: the company\'s news, growth, hiring, funding, new markets, launches, partnerships, problems or priorities they talk about, the person\'s talks, articles, interviews, podcasts or posts.',
      'Search the web. Prefer the last 12 months and say when something happened. Every finding must have a source URL you actually found. Do not invent anything; if you find little, return fewer findings.',
      'Make sure you have the right person: match name, title and company with the LinkedIn data given. If you cannot confirm the identity, say so in identity.note, set confidence low and keep to company facts.',
      'Only professional, public information. Never include private life, family, health, address, political or religious views, or anything sensitive.',
      'For each finding explain in "relevance" how it connects to the seller\'s offer. Then write 2–3 short conversation openers the salesperson could use on LinkedIn – specific, natural, no flattery, no pitch, each built on a finding.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet – focus on what the company is working on right now.)',
      '</context>',
    ].join('\n');
    const input = [
      `Person: ${it.name || p?.name || 'Unknown'}`,
      it.headline || p?.headline ? `LinkedIn headline: ${it.headline || p.headline}` : null,
      company ? `Current company: ${company}` : null,
      p?.location ? `Location: ${p.location}` : null,
      p?.industry ? `Industry: ${p.industry}` : null,
      p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})`).join('\n')}` : null,
      p?.summary ? `About: ${clip(p.summary, 600)}` : null,
      `LinkedIn: ${it.profile_url}`,
      signals.length ? `\nWhat we already know from LinkedIn:\n${signals.map((s) => `- ${s.title}${s.text ? `: ${clip(s.text, 200)}` : ''}`).join('\n')}` : null,
    ].filter((x) => x != null).join('\n');
    const r = await ai.researchStart({
      instructions, input, schema: RESEARCH_SCHEMA, name: 'prospect_research',
      mockResult: () => ({
        identity: { confidence: 'high', note: 'Name, title and company match the LinkedIn profile.' },
        summary: `${it.name} is ${it.headline || 'working'}${company ? ` at ${company}` : ''}. Test mode – no real web search was made.`,
        company: { name: company || 'Example AB', website: 'https://example.com', what_they_do: 'Makes software for B2B sales teams.' },
        findings: [
          { about: 'company', title: `${company || 'The company'} is hiring three salespeople`, detail: 'Three open sales roles posted in the last month.', relevance: 'A growing sales team needs more meetings booked – close to what you offer.', date: '2026-11', source_url: 'https://example.com/jobs' },
          { about: 'person', title: `${it.name} spoke about outbound at a conference`, detail: 'Talked about how hard it is to get replies on cold outreach.', relevance: 'A problem your offer solves.', date: '2026-10', source_url: 'https://example.com/talk' },
        ],
        openers: [`Saw that ${company || 'you'} are growing the sales team – how are you thinking about filling the new reps' calendars?`, 'Your talk on cold outreach hit home – what has worked best for you lately?'],
      }),
    });
    const row = await db.get(`INSERT INTO person_research (person_key, person_name, company, status, response_id, result, sources, error, provider, model, created_by, finished_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [it.person_key, it.name || '', company, r.status, r.responseId || null, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null,
      r.error || null, r.provider || 'chatgpt', r.model || null, user || '', r.status === 'running' ? null : new Date().toISOString()]);
    return publicResearch(row);
  }

  /** The state of a research; asks OpenAI while it's still running. */
  async function researchStatus(id) {
    let row = await db.get('SELECT * FROM person_research WHERE id = $1', [id]);
    if (!row) throw httpError(404, 'Research not found.');
    if (row.status === 'running' && row.response_id) {
      let r;
      try { r = await ai.researchPoll(row.response_id); } catch (err) {
        if (Date.now() - new Date(row.created_at).getTime() < 15 * 60e3 && err.status !== 400) return publicResearch(row); // try again on the next poll
        r = { status: 'failed', error: err.message };
      }
      if (r.status === 'running' && Date.now() - new Date(row.created_at).getTime() > 15 * 60e3) r = { status: 'failed', error: 'The research took too long. Try again.' };
      if (r.status !== 'running') {
        row = await db.get(`UPDATE person_research SET status = $2, result = $3, sources = $4, error = $5, model = COALESCE($6, model), finished_at = now()
          WHERE id = $1 RETURNING *`, [id, r.status, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null, r.error || null, r.model || null]);
      }
    }
    return publicResearch(row);
  }

  // ---------- Suggest a reply in the inbox ----------
  /** Everything we know about the person in an inbox conversation, as named sections (shown to the user and sent to the AI). */
  async function replyInputs(d) {
    const t = d.thread;
    const key = d.personKey || keyOf(t.profile_url);
    const first = String(t.name || '').split(' ')[0] || 'them';
    const sender = { id: t.account_id, name: t.account_name || 'the sender' };
    const msgs = (d.messages || []).filter((m) => m.text);

    const profile = t.profile_url ? await profileFor(sender.id, t.profile_url) : { data: null };
    const p = profile.data;
    const research = key ? await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'completed'
      AND created_at > now() - interval '${RESEARCH_FRESH_DAYS} days' ORDER BY id DESC LIMIT 1`, [key]) : null;
    const rs = research ? asJson(research.result) : null;
    const item = key ? await db.get('SELECT why, approach, signals, company FROM today_items WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [key]) : null;
    const signals = item ? (asJson(item.signals) || []) : [];
    const acts = key ? await db.all(`SELECT type, text, post_author_name, post_text, reaction_type, COALESCE(occurred_at, detected_at) AS at FROM linkedin_activities
      WHERE actor_profile_url = $1 ORDER BY COALESCE(occurred_at, detected_at) DESC LIMIT 5`, [key]).catch(() => []) : [];
    const sent = key ? await db.all(`SELECT text, mode, COALESCE(sent_at, created_at) AS at, sender_account_id, sender_account_name FROM prospect_messages
      WHERE person_key = $1 AND status = 'sent' ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 8`, [key]) : [];
    const fromColleagues = sent.filter((h) => h.sender_account_id !== sender.id);
    const firstContact = sent.filter((h) => h.sender_account_id === sender.id).pop();
    const conn = key ? await db.get('SELECT detected_at, baseline FROM linkedin_connections WHERE account_id = $1 AND profile_url = $2', [sender.id, key]) : null;
    const contact = key ? await db.get('SELECT company, title, email, connection_status FROM contacts WHERE linkedin_url = $1', [key]).catch(() => null) : null;
    const viewed = key ? await db.get('SELECT last_seen_at FROM profile_viewers WHERE account_id = $1 AND viewer_url = $2', [sender.id, key]).catch(() => null) : null;
    const docs = await db.all('SELECT name, content FROM context_docs WHERE enabled ORDER BY id').catch(() => []);
    const company = item?.company || contact?.company || p?.experience?.find((e) => !e.end)?.company || p?.experience?.[0]?.company || '';

    const daysAgo = (x) => (x ? Math.max(0, Math.round((Date.now() - new Date(x).getTime()) / 86400e3)) : null);
    const last = msgs[msgs.length - 1];
    const lastTheirs = [...msgs].reverse().find((m) => !m.fromMe);
    const unanswered = msgs.filter((m) => m.fromMe && (!lastTheirs || new Date(m.at) > new Date(lastTheirs.at))).length;
    const lines = (arr) => arr.filter((x) => x != null && x !== '').join('\n');

    const sections = [
      { key: 'status', title: 'Status', text: last ? lines([
        last.fromMe
          ? `${sender.name} wrote last (${daysAgo(last.at) ?? '?'} days ago); ${first} has not answered ${unanswered > 1 ? `the last ${unanswered} messages` : 'it'} yet. Write a follow-up that adds something new – do not repeat what was said.`
          : `${first} wrote last (${daysAgo(last.at) ?? '?'} days ago) and is waiting for an answer from ${sender.name}. Answer what they actually said.`,
        `The conversation has ${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'}${msgs[0]?.at ? `, starting ${iso(msgs[0].at)}` : ''}.`,
        firstContact ? `${sender.name} first contacted ${first} from playdesc on ${iso(firstContact.at)} (${firstContact.mode === 'invite' ? 'connection request' : 'message'}).` : null,
        conn && !conn.baseline ? `${first} connected with ${sender.name} on ${iso(conn.detected_at)}.` : conn ? `${first} is a first-degree connection of ${sender.name}.` : null,
        contact?.connection_status && contact.connection_status !== 'unknown' ? `Connection status in the contact list: ${contact.connection_status.replace(/_/g, ' ')}.` : null,
        d.queued?.length ? `Already scheduled from ${sender.name} and not yet sent: ${d.queued.map((q) => `"${clip(q.text, 200)}"`).join('; ')}. Do not repeat it.` : null,
        t.archived ? 'The conversation was marked as done earlier.' : null,
      ]) : '' },
      { key: 'conversation', title: `The conversation (${msgs.length} ${msgs.length === 1 ? 'message' : 'messages'})`,
        text: lines(msgs.slice(-30).map((m) => `${m.fromMe ? `${sender.name} (sender)` : first} · ${m.at ? iso(m.at) : '?'}: ${clip(m.text, 1200)}`)) },
      { key: 'person', title: `About ${first}`, text: lines([
        `${t.name || 'Unknown'}${t.headline ? ` – ${t.headline}` : ''}`,
        company ? `Company: ${company}` : null,
        p?.location ? `Location: ${p.location}` : null,
        p?.industry ? `Industry: ${p.industry}` : null,
        contact?.title || contact?.company ? `In the contact list: ${[contact.title, contact.company].filter(Boolean).join(' at ')}` : null,
        p?.experience?.length ? `Experience:\n${p.experience.map((e) => `- ${e.title || '?'} at ${e.company || '?'} (${e.start || '?'}–${e.end || 'now'})${e.description ? `: ${e.description}` : ''}`).join('\n')}` : null,
        p?.summary ? `About: ${p.summary}` : null,
        !p ? '(The LinkedIn profile could not be read.)' : null,
      ]) },
      { key: 'signals', title: 'Why playdesc suggested them, and signals', text: lines([
        item?.why ? `Why: ${item.why}` : null,
        item?.approach ? `Suggested approach: ${item.approach}` : null,
        signals.length ? `Signals:\n${signals.slice(0, 6).map((x) => `- ${iso(x.at) || '?'} · ${x.title}${x.text ? `: "${clip(x.text, 300)}"` : ''}`).join('\n')}` : null,
        viewed ? `${first} viewed ${sender.name}'s LinkedIn profile (last ${iso(viewed.last_seen_at)}).` : null,
      ]) },
      { key: 'activity', title: `Recent LinkedIn activity by ${first}`,
        text: lines(acts.map((x) => `- ${iso(x.at) || '?'} · ${activityWhat(x)}${x.text ? `: "${clip(x.text, 300)}"` : ''}${x.post_text && x.type !== 'post' ? ` (on: "${clip(x.post_text, 200)}")` : ''}`)) },
      { key: 'colleagues', title: 'Contact from colleagues',
        text: lines(fromColleagues.map((h) => `- ${iso(h.at)} from ${h.sender_account_name || '?'} (${h.mode === 'invite' ? 'connection request note' : 'message'}): ${clip(h.text, 300)}`)) },
      { key: 'research', title: 'Web research (ChatGPT)', researchId: research?.id || null,
        text: rs ? `From ${iso(research.created_at)}, identity match: ${rs.identity?.confidence || '?'}\n${researchText(rs)}` : '' },
      { key: 'context', title: `Your Context (${docs.length} ${docs.length === 1 ? 'document' : 'documents'})`,
        docs: docs.map((x) => ({ name: x.name, content: x.content })), text: docs.map((x) => x.name).join(', ') },
    ];
    return { t, key, first, sender, msgs, last, company, profile: p, rs, viewed, sections };
  }

  /**
   * Writes a suggested answer to an inbox conversation from everything we know (see replyInputs).
   * `d` is what inbox.thread() returns. The suggestion and exactly what it was based on are saved, so they can be
   * shown afterwards; nothing is sent.
   */
  async function suggestReply(d, { user } = {}) {
    const x = await replyInputs(d);
    const { t, first, sender, last } = x;
    if (!x.msgs.length) throw httpError(400, 'There is no conversation to answer yet.');
    const sec = Object.fromEntries(x.sections.map((s2) => [s2.key, s2.text]));

    const cfg = await ai.config();
    const context = await contextText();
    const system = [
      `You help ${sender.name}, who works at a B2B company, answer a LinkedIn conversation. Use the context documents for what the company does, who it helps, its offer and its tone of voice.`,
      'Read the whole conversation first. Then write the next message from the sender – the reply a thoughtful, experienced salesperson would send right now:',
      '- If the recipient asked something, answer it directly and concretely, using only facts from the context documents. If the answer is not in the inputs, do not make it up – say you will check, or ask a short clarifying question.',
      '- Move the conversation one natural step forward (often a short call or meeting, a relevant example, or one good question), at the pace the recipient sets. If they show interest, propose a concrete next step. If they are unsure, lower the bar.',
      '- If they said no, not now, or asked not to be contacted, accept it gracefully in one or two sentences and do not push.',
      '- Match their tone, length and level of formality. Keep it short: usually 1–4 sentences, at most 600 characters, unless their message needs a longer answer.',
      '- Never repeat a sentence, offer or question that was already sent, and do not contradict anything the sender said. Never introduce the sender or the company again as if they had not met.',
      '- Use what we know about the person (profile, recent LinkedIn activity, web research) only where it fits naturally – at most one detail. Never say or imply that we track, monitor or researched them' + (x.viewed ? ', but you may mention lightly that they looked at the sender\'s profile if it helps.' : '.'),
      '- Sound like a real person: plain words, no hype, no buzzwords, no flattery, no emojis, no placeholders like [Name] or [link]. Do not sign with a name.',
      `Write the reply in the language ${first} writes in. If that is unclear: ${languageInstruction(cfg.language)}`,
      'Also write "note": one or two short sentences in English for the sender – what the situation is and what the reply tries to achieve. It is not sent.',
      '',
      '<context>',
      context || '(No context documents added yet.)',
      '</context>',
    ].join('\n');
    const prompt = [
      `Sender: ${sender.name}`,
      `Recipient:\n${sec.person}`,
      '', 'Status:', sec.status,
      '', `The LinkedIn conversation between ${sender.name} and ${first} (oldest first):`, sec.conversation,
      sec.colleagues ? `\nColleagues have also contacted ${first}:\n${sec.colleagues}` : null,
      sec.signals ? `\nWhat playdesc knows from LinkedIn:\n${sec.signals}` : null,
      sec.activity ? `\nRecent LinkedIn activity by ${first}:\n${sec.activity}` : null,
      sec.research ? `\nWeb research:\n${sec.research}` : null,
    ].filter((v) => v != null).join('\n');

    const r = await ai.generateJSON({
      system, prompt, schema: REPLY_SCHEMA, name: 'inbox_reply',
      mockResult: () => ({
        text: last.fromMe ? `Hi ${first}, a quick thought to add – would a short call next week be useful?`
          : `Hi ${first}, thanks for getting back to me! ${x.rs?.findings?.[0] ? `I saw that ${x.rs.findings[0].title.charAt(0).toLowerCase()}${x.rs.findings[0].title.slice(1)} – ` : ''}Happy to tell you more – would a 20-minute call next week work for you?`,
        note: last.fromMe ? `${first} has not answered yet – a short follow-up with a new angle.` : `${first} replied and is waiting – the reply answers and proposes a short call.`,
      }),
    });
    const text = String(r.data.text || '').trim().slice(0, MESSAGE_MAX);
    const note = String(r.data.note || '').trim();
    const row = await db.get(`INSERT INTO reply_suggestions (thread_id, person_key, person_name, headline, company, account_name, text, note, sections, provider, model, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [t.id, x.key || '', t.name || '', t.headline || '', x.company || '', sender.name, text, note, JSON.stringify(x.sections), r.provider, r.model || null, user || '']);
    log(`Suggested an inbox reply to ${t.name} for ${user || '?'} (${r.provider})`);
    return { id: row.id, text, note, provider: r.provider, model: r.model, researched: !!x.rs };
  }

  /** A saved suggestion with what it was based on, and the newest web research on the person. */
  async function suggestion(id) {
    const s2 = await db.get('SELECT * FROM reply_suggestions WHERE id = $1', [id]);
    if (!s2) throw httpError(404, 'The suggestion does not exist any more.');
    const research = s2.person_key ? await db.get('SELECT * FROM person_research WHERE person_key = $1 ORDER BY id DESC LIMIT 1', [s2.person_key]) : null;
    return {
      id: s2.id, threadId: s2.thread_id, name: s2.person_name, headline: s2.headline, company: s2.company, accountName: s2.account_name,
      text: s2.text, note: s2.note, sections: asJson(s2.sections) || [], provider: s2.provider, model: s2.model, createdAt: s2.created_at,
      research: research ? publicResearch(research) : null,
    };
  }

  /**
   * A new web search (ChatGPT) about the person's company: what it is working on right now that relates to the
   * sender's Context and to what the two are talking about. `d` is what inbox.thread() returns.
   */
  async function researchForReply(d, { user } = {}) {
    const x = await replyInputs(d);
    if (!x.key) throw httpError(400, 'LinkedIn gave no profile address for this person, so there is nothing to search on.');
    const running = await db.get(`SELECT * FROM person_research WHERE person_key = $1 AND status = 'running' AND created_at > now() - interval '15 minutes'
      ORDER BY id DESC LIMIT 1`, [x.key]);
    if (running) return publicResearch(running);
    const sec = Object.fromEntries(x.sections.map((s2) => [s2.key, s2.text]));
    const context = await contextText();
    const cfg = await ai.config();
    const instructions = [
      'You research a B2B prospect and their company on the web for a salesperson who is in the middle of a LinkedIn conversation with them.',
      'Goal: find recent, verifiable facts about the company (and the person, if relevant) that relate to (1) what the seller offers – see the context documents – and (2) what the two are talking about in the conversation. Examples: the company\'s news, growth, hiring, funding, new markets, launches, partnerships, tools they use, problems or priorities they talk about, and anything that touches the topics, questions or needs raised in the conversation.',
      'Search the web. Prefer the last 12 months and say when something happened. Every finding must have a source URL you actually found. Do not invent anything; if you find little, return fewer findings.',
      'Make sure you have the right company and person: match name, title and company with the LinkedIn data given. If you cannot confirm the identity, say so in identity.note, set confidence low and keep to company facts.',
      'Only professional, public information. Never include private life, family, health, address, political or religious views, or anything sensitive.',
      'For each finding explain in "relevance" how it connects to the seller\'s offer and to the conversation. Then write 2–3 short things the salesperson could say next in the conversation – specific, natural, no flattery, each built on a finding.',
      languageInstruction(cfg.language),
      '',
      '<context>',
      context || '(No context documents have been added yet – focus on what the company is working on right now.)',
      '</context>',
    ].join('\n');
    const input = [
      `Person:\n${sec.person}`,
      `LinkedIn: ${x.t.profile_url || x.key}`,
      '',
      `The LinkedIn conversation with ${x.sender.name} (the seller), oldest first:`,
      sec.conversation || '(no messages)',
      sec.signals ? `\nWhat we already know from LinkedIn:\n${sec.signals}` : null,
    ].filter((v) => v != null).join('\n');
    const name = x.t.name || 'The person';
    const r = await ai.researchStart({
      instructions, input, schema: RESEARCH_SCHEMA, name: 'prospect_research',
      mockResult: () => ({
        identity: { confidence: 'high', note: 'Name, title and company match the LinkedIn profile.' },
        summary: `${name} works${x.company ? ` at ${x.company}` : ''}. Test mode – no real web search was made.`,
        company: { name: x.company || 'Example AB', website: 'https://example.com', what_they_do: 'Makes software for B2B sales teams.' },
        findings: [
          { about: 'company', title: `${x.company || 'The company'} is opening an office in Oslo`, detail: 'Announced last month, with a new sales team.', relevance: 'A new market needs new meetings – and it fits what you talked about.', date: '2026-11', source_url: 'https://example.com/news' },
        ],
        openers: [`Congratulations on Oslo – how are you planning to build the pipeline there?`],
      }),
    });
    const row = await db.get(`INSERT INTO person_research (person_key, person_name, company, status, response_id, result, sources, error, provider, model, created_by, finished_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [x.key, x.t.name || '', x.company || '', r.status, r.responseId || null, r.data ? JSON.stringify(r.data) : null, r.sources ? JSON.stringify(r.sources) : null,
      r.error || null, r.provider || 'chatgpt', r.model || null, user || '', r.status === 'running' ? null : new Date().toISOString()]);
    return publicResearch(row);
  }

  return { build, latest, get, dismiss, generate, collect, research, researchStatus, suggestReply, suggestion, researchForReply, getCriteria, saveCriteria, suggestCriteria, searchCandidates, SOURCES };
}

const RESEARCH_FRESH_DAYS = 30;
const REPLY_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' }, note: { type: 'string' } },
  required: ['text', 'note'],
  additionalProperties: false,
};
// How many of the latest LinkedIn messages between sender and recipient the AI reads before writing.
const CONVO_COUNT = 20;
const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
function publicResearch(r) {
  return { id: r.id, status: r.status, result: r.result ? asJson(r.result) : null, sources: r.sources ? asJson(r.sources) : [], error: r.error,
    provider: r.provider, model: r.model, createdAt: r.created_at, finishedAt: r.finished_at, createdBy: r.created_by };
}
/** Research findings as text for the message prompt (uncertain identity: company facts only). */
function researchText(rs) {
  const lowId = rs.identity?.confidence === 'low';
  const findings = (rs.findings || []).filter((f) => !lowId || f.about === 'company');
  return [
    rs.summary ? `Summary: ${clip(rs.summary, 500)}` : null,
    rs.company?.what_they_do ? `Company: ${rs.company.name || ''} – ${clip(rs.company.what_they_do, 300)}` : null,
    ...findings.slice(0, 6).map((f) => `- ${f.date ? `${f.date} · ` : ''}${f.title}: ${clip(f.detail, 300)} (relevance: ${clip(f.relevance, 200)})`),
    rs.openers?.length ? `Possible openers:\n${rs.openers.slice(0, 3).map((o) => `- ${clip(o, 300)}`).join('\n')}` : null,
  ].filter(Boolean).join('\n');
}
const RESEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['identity', 'summary', 'company', 'findings', 'openers'],
  properties: {
    identity: {
      type: 'object', additionalProperties: false, required: ['confidence', 'note'],
      properties: { confidence: { type: 'string', enum: ['high', 'medium', 'low'] }, note: { type: 'string' } },
    },
    summary: { type: 'string' },
    company: {
      type: 'object', additionalProperties: false, required: ['name', 'website', 'what_they_do'],
      properties: { name: { type: 'string' }, website: { type: 'string' }, what_they_do: { type: 'string' } },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['about', 'title', 'detail', 'relevance', 'date', 'source_url'],
        properties: {
          about: { type: 'string', enum: ['person', 'company'] },
          title: { type: 'string' }, detail: { type: 'string' }, relevance: { type: 'string' }, date: { type: 'string' }, source_url: { type: 'string' },
        },
      },
    },
    openers: { type: 'array', items: { type: 'string' } },
  },
};

module.exports = { createTodayService, SOURCES };
