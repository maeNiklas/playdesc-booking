// Version 2: Context (markdown documents about what we do) and Prospects (people at matched companies,
// scored for relevance by AI against the context and the company's signal, with AI-written LinkedIn
// messages or connection-request notes).

const crypto = require('node:crypto');
const { httpError } = require('./outreach');

const CONTEXT_MAX = 150000; // characters of context sent to the AI
const DOC_MAX = 200000;
const INVITE_NOTE_MAX = 300;
const MESSAGE_MAX = 1900;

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

/** Shortens an invite note to the limit, preferably at a sentence boundary. */
function fitInviteNote(text) {
  const t = String(text || '').replace(/\s+\n/g, '\n').trim();
  if (t.length <= INVITE_NOTE_MAX) return t;
  const cut = t.slice(0, INVITE_NOTE_MAX);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (end > 120 ? cut.slice(0, end + 1) : cut.slice(0, INVITE_NOTE_MAX - 1).replace(/\s+\S*$/, '') + '…').trim();
}

function createProspectsService({ db, linkup, ai, listAccounts, log = console.log }) {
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
          draft: m.find((x) => x.status === 'draft') || null, sent: m.find((x) => x.status === 'sent') || null };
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
    const system = [
      'You write LinkedIn outreach on behalf of a person at a B2B company. Use the context documents for what the company does, who it helps and its tone of voice.',
      mode === 'message'
        ? `Write a direct LinkedIn message to an existing first-degree connection. 2–5 short sentences, at most 600 characters. Open by referring naturally to what is happening at their company (the signal), connect it to how the sender's company can help, and end with one low-friction question. No subject line.`
        : `Write the note for a LinkedIn connection request. At most 280 characters. Give a genuine, specific reason to connect based on the signal. No sales pitch, no links.`,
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
    text = mode === 'invite' ? fitInviteNote(text) : text.slice(0, MESSAGE_MAX);
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE lookup_id = $1 AND person_key = $2 AND status = 'draft'", [lookupId, key]);
    const row = await db.get(`INSERT INTO prospect_messages (lookup_id, person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status, provider, model, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, $11) RETURNING *`,
    [lookupId, key, person.name, person.profile_url, sender.id, sender.name, mode, text, r.provider, r.model, user || '']);
    return row;
  }

  async function send(messageId, { text, user }) {
    const m = await db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId]);
    if (!m) throw httpError(404, 'The draft does not exist.');
    if (m.status !== 'draft') throw httpError(409, 'This draft has already been sent or discarded.');
    const body = String(text ?? m.text).trim();
    if (!body) throw httpError(400, 'The text is empty.');
    if (m.mode === 'invite' && body.length > INVITE_NOTE_MAX) throw httpError(400, `A connection request note can be at most ${INVITE_NOTE_MAX} characters (now ${body.length}).`);
    if (m.mode === 'message' && body.length > MESSAGE_MAX) throw httpError(400, `The message is too long (max ${MESSAGE_MAX} characters).`);
    if (!m.profile_url) throw httpError(400, 'The person has no LinkedIn URL.');
    const claimed = await db.run("UPDATE prospect_messages SET status = 'sending', text = $2 WHERE id = $1 AND status = 'draft'", [messageId, body]);
    if (!claimed) throw httpError(409, 'This draft is already being sent.');
    try {
      if (m.mode === 'message') await linkup.sendMessageFor(m.sender_account_id, m.profile_url, body);
      else await linkup.inviteFor(m.sender_account_id, m.profile_url, body);
    } catch (err) {
      await db.run("UPDATE prospect_messages SET status = 'draft', error = $2 WHERE id = $1", [messageId, String(err.message || err)]);
      throw err;
    }
    await db.run("UPDATE prospect_messages SET status = 'sent', sent_at = now(), sent_by = $2, error = NULL WHERE id = $1", [messageId, user || '']);
    log(`${m.mode === 'message' ? 'Message' : 'Connection request'} sent to ${m.person_name} from ${m.sender_account_name}`);
    return db.get('SELECT * FROM prospect_messages WHERE id = $1', [messageId]);
  }

  async function discard(messageId) {
    await db.run("UPDATE prospect_messages SET status = 'discarded' WHERE id = $1 AND status = 'draft'", [messageId]);
  }

  return { listDocs, saveDoc, setDocEnabled, deleteDoc, contextText, scoreCompany, scorePending, list, generate, send, discard };
}

module.exports = { createProspectsService, fitInviteNote, personKey, INVITE_NOTE_MAX };
