// Version 2: company matching. A company (name, domain, optional LinkedIn URL) comes in via webhook
// or manually. We find the company's LinkedIn page and then search, for each connected LinkedIn account,
// which first-degree connections currently work there.

const { httpError } = require('./outreach');

const PEOPLE_COUNT = 50; // per account: 5 credits if all 50 hit
const CANDIDATES_TO_VERIFY = 3; // company pages checked against the domain (1 credit each)
const REUSE_WINDOW_HOURS = 24; // same company within 24 hours: reuse the result instead of searching again

const SIGNAL_MAX = 10000;
const clip = (s, n = 500) => (s == null ? null : String(s).trim().slice(0, n)) || null;

function normalizeDomain(value) {
  if (!value) return null;
  let v = String(value).trim().toLowerCase();
  if (!v) return null;
  if (!/^https?:\/\//.test(v)) v = 'https://' + v;
  try {
    const host = new URL(v).hostname.replace(/^www\./, '');
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : null;
  } catch { return null; }
}

function normalizeCompanyUrl(value) {
  if (!value) return null;
  let v = String(value).trim();
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try {
    const u = new URL(v);
    if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/(company|school|showcase)\/([^/?#]+)/i);
    return m ? `https://www.linkedin.com/${m[1].toLowerCase()}/${decodeURIComponent(m[2]).toLowerCase()}` : null;
  } catch { return null; }
}

const simplifyName = (s) => String(s || '').toLowerCase()
  .replace(/\b(ab|aktiebolag|inc|ltd|llc|gmbh|as|oy|group|sverige|sweden|nordic|ab \(publ\)|publ)\b/g, '')
  .replace(/[^a-z0-9åäöæøü]+/g, '');

/** Parses incoming data with flexible field names (Zapier, Make, n8n, HubSpot …). */
function parseCompanyInput(body = {}) {
  const pick = (...keys) => {
    for (const k of keys) {
      for (const src of [body, body.company, body.data]) {
        const v = src && typeof src === 'object' ? src[k] : undefined;
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '') return String(v);
      }
    }
    return null;
  };
  const name = clip(pick('company_name', 'companyName', 'company', 'name', 'foretag', 'företag', 'foretagsnamn', 'företagsnamn'), 200);
  const domainRaw = pick('domain', 'domain_name', 'domainName', 'website', 'website_url', 'websiteUrl', 'url', 'doman', 'domän', 'domännamn');
  const linkedinRaw = pick('linkedin_url', 'linkedinUrl', 'linkedin', 'company_linkedin_url', 'companyLinkedinUrl', 'linkedin_company_url');
  // A LinkedIn URL in the domain field counts as a LinkedIn URL.
  const domainIsLinkedin = domainRaw && normalizeCompanyUrl(domainRaw);
  const domain = domainIsLinkedin ? null : normalizeDomain(domainRaw);
  const linkedinUrl = normalizeCompanyUrl(linkedinRaw) || domainIsLinkedin || null;
  if (!name && !domain && !linkedinUrl) {
    throw httpError(400, 'Provide at least one of company_name, domain or linkedin_url.');
  }
  if (linkedinRaw && !linkedinUrl) throw httpError(400, 'linkedin_url must be a company page, e.g. https://www.linkedin.com/company/example');
  // Free text about the signal and why the company is relevant to contact now.
  const signalRaw = pick('signal', 'signal_text', 'signalText', 'signal_description', 'reason', 'why', 'context', 'insight', 'trigger', 'notes', 'note', 'signal_info', 'signaltext');
  const signal = signalRaw ? String(signalRaw).replace(/\r\n/g, '\n').trim().slice(0, SIGNAL_MAX) || null : null;
  return { name, domain, linkedinUrl, signal };
}

function createCompaniesService({ db, linkup, listAccounts, log = console.log }) {
  /** Finds the company's LinkedIn page. */
  async function resolveCompany(input) {
    const acc = linkup.accountId;
    if (input.linkedinUrl) return { companyUrl: input.linkedinUrl, companyName: input.name, method: 'linkedin_url' };
    const keyword = input.name || (input.domain ? input.domain.split('.').slice(-2, -1)[0] : null);
    if (!keyword) return { companyUrl: null, companyName: input.name, method: 'none' };
    const candidates = (await linkup.searchCompanies(acc, keyword, { count: 5 })).filter((c) => normalizeCompanyUrl(c.company_url));
    if (input.domain) {
      for (const c of candidates.slice(0, CANDIDATES_TO_VERIFY)) {
        try {
          const info = await linkup.getCompany(acc, c.company_url);
          if (normalizeDomain(info.websiteUrl) === input.domain || normalizeDomain(info.websiteUrl)?.endsWith('.' + input.domain)) {
            return { companyUrl: normalizeCompanyUrl(c.company_url), companyName: info.name || c.company_name, method: 'domain', website: info.websiteUrl };
          }
        } catch (err) { log(`Could not read the company page ${c.company_url}: ${err.message}`); }
      }
    }
    if (input.name) {
      const lower = (x) => String(x || '').trim().toLowerCase();
      const exact = candidates.find((c) => lower(c.company_name) === lower(input.name))
        || candidates.find((c) => simplifyName(c.company_name) === simplifyName(input.name));
      if (exact) return { companyUrl: normalizeCompanyUrl(exact.company_url), companyName: exact.company_name, method: 'name' };
      // No reliable match on LinkedIn: search by company name directly in the people search.
      return { companyUrl: null, companyName: input.name, method: 'company_name' };
    }
    return { companyUrl: null, companyName: null, method: 'none' };
  }

  /** First-degree connections at the company, for each connected LinkedIn account. */
  async function findConnections(resolved) {
    const accounts = await listAccounts();
    const filter = resolved.companyUrl ? { company_url: resolved.companyUrl } : resolved.companyName ? { company_name: resolved.companyName } : null;
    if (!filter) return { matches: [], errors: [] };
    const results = await Promise.allSettled(accounts.map(async (a) => {
      const people = await linkup.searchPeopleFor(a.id, { ...filter, network: 'F', count: PEOPLE_COUNT });
      return people
        .filter((p) => !p.connection_level || /1st|1:a|first/i.test(p.connection_level))
        .map((p) => ({ accountId: a.id, accountName: a.name, name: p.name, headline: p.job_title, location: p.location, profileUrl: p.profile_url, picture: p.profile_picture }));
    }));
    const matches = [];
    const errors = [];
    results.forEach((r, i) => (r.status === 'fulfilled' ? matches.push(...r.value) : errors.push(`${accounts[i].name}: ${r.reason.message}`)));
    return { matches, errors, accounts: accounts.length };
  }

  async function process(lookupId) {
    const l = await db.get('SELECT * FROM company_lookups WHERE id = $1', [lookupId]);
    if (!l) throw httpError(404, 'Lookup not found.');
    await db.run("UPDATE company_lookups SET status = 'processing', started_at = now(), error = NULL WHERE id = $1", [lookupId]);
    try {
      const resolved = await resolveCompany({ name: l.company_name, domain: l.domain, linkedinUrl: l.linkedin_url });
      const { matches, errors, accounts } = await findConnections(resolved);
      await db.run('DELETE FROM company_lookup_matches WHERE lookup_id = $1', [lookupId]);
      for (const m of matches) {
        await db.run(`INSERT INTO company_lookup_matches (lookup_id, account_id, account_name, name, headline, location, profile_url, profile_picture)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [lookupId, m.accountId, clip(m.accountName, 200), clip(m.name, 200), clip(m.headline, 300), clip(m.location, 200), clip(m.profileUrl, 500), clip(m.picture, 1000)]);
      }
      const status = errors.length && errors.length === accounts ? 'error' : 'done';
      await db.run(`UPDATE company_lookups SET status = $2, error = $3, company_url = $4, resolved_name = $5, match_method = $6, match_count = $7, processed_at = now()
        WHERE id = $1`, [lookupId, status, errors.length ? errors.join('; ') : null, resolved.companyUrl, clip(resolved.companyName, 200), resolved.method, matches.length]);
    } catch (err) {
      await db.run("UPDATE company_lookups SET status = 'error', error = $2, processed_at = now() WHERE id = $1", [lookupId, String(err.message || err)]);
    }
    return get(lookupId);
  }

  /** Receives a company. The same company within 24 hours reuses the earlier result. */
  async function receive(input, { source = 'webhook', receivedBy = '', raw = null, force = false } = {}) {
    if (!force) {
      const recent = await db.get(
        `SELECT id FROM company_lookups WHERE status = 'done' AND processed_at > now() - interval '${REUSE_WINDOW_HOURS} hours'
           AND (($1::text IS NOT NULL AND linkedin_url = $1) OR ($2::text IS NOT NULL AND domain = $2) OR ($1::text IS NULL AND $2::text IS NULL AND lower(company_name) = lower($3)))
         ORDER BY id DESC LIMIT 1`, [input.linkedinUrl, input.domain, input.name]);
      if (recent) {
        await db.run('UPDATE company_lookups SET received_count = received_count + 1, last_received_at = now() WHERE id = $1', [recent.id]);
        await addSignal(recent.id, input.signal, { source, receivedBy });
        return { ...(await get(recent.id)), reused: true };
      }
    }
    const row = await db.get(
      `INSERT INTO company_lookups (source, received_by, company_name, domain, linkedin_url, raw) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [source, receivedBy, input.name, input.domain, input.linkedinUrl, raw ? clip(JSON.stringify(raw), 4000) : null]
    );
    await addSignal(row.id, input.signal, { source, receivedBy });
    return process(row.id);
  }

  /** Saves a signal for the company (skips an exact repeat of the latest one). */
  async function addSignal(lookupId, text, { source = 'webhook', receivedBy = '' } = {}) {
    if (!text) return false;
    const last = await db.get('SELECT text FROM company_signals WHERE lookup_id = $1 ORDER BY received_at DESC, id DESC LIMIT 1', [lookupId]);
    if (last && last.text === text) return false;
    await db.run('INSERT INTO company_signals (lookup_id, text, source, received_by) VALUES ($1, $2, $3, $4)', [lookupId, text, source, receivedBy]);
    return true;
  }

  async function get(id) {
    const lookup = await db.get('SELECT * FROM company_lookups WHERE id = $1', [id]);
    if (!lookup) return null;
    const matches = await db.all('SELECT * FROM company_lookup_matches WHERE lookup_id = $1 ORDER BY account_name, name', [id]);
    const signals = await db.all('SELECT id, text, source, received_by, received_at FROM company_signals WHERE lookup_id = $1 ORDER BY received_at DESC, id DESC', [id]);
    return { lookup, matches, signals };
  }

  async function list({ limit = 100 } = {}) {
    // preview: up to 3 names for the list; people_count: unique people (the same person can be a connection of several accounts)
    return db.all(`SELECT l.*,
        (SELECT COUNT(DISTINCT lower(COALESCE(m.profile_url, m.name)))::int FROM company_lookup_matches m WHERE m.lookup_id = l.id) AS people_count,
        (SELECT COALESCE(json_agg(p.name ORDER BY p.name), '[]'::json) FROM (
           SELECT DISTINCT ON (lower(COALESCE(m.profile_url, m.name))) m.name FROM company_lookup_matches m WHERE m.lookup_id = l.id
           ORDER BY lower(COALESCE(m.profile_url, m.name)) LIMIT 3) p) AS preview
      ,(SELECT s.text FROM company_signals s WHERE s.lookup_id = l.id ORDER BY s.received_at DESC, s.id DESC LIMIT 1) AS latest_signal
      ,(SELECT COUNT(*)::int FROM company_signals s WHERE s.lookup_id = l.id) AS signal_count
      FROM company_lookups l ORDER BY COALESCE(l.last_received_at, l.received_at) DESC, l.id DESC LIMIT $1`, [Math.min(Number(limit) || 100, 500)]);
  }

  /** Re-runs lookups that got stuck (e.g. an interrupted function). */
  async function processStale() {
    const rows = await db.all("SELECT id FROM company_lookups WHERE status IN ('pending', 'processing') AND COALESCE(started_at, received_at) < now() - interval '2 minutes' ORDER BY id LIMIT 3");
    for (const r of rows) await process(r.id);
    return rows.length;
  }

  async function remove(id) {
    await db.run('DELETE FROM company_lookups WHERE id = $1', [id]);
  }

  return { receive, process, get, list, processStale, remove, resolveCompany, addSignal };
}

/** Response to the webhook caller. */
function lookupResponse(r) {
  if (!r) return null;
  const { lookup: l, matches } = r;
  return {
    lookup_id: l.id,
    status: l.status,
    reused: !!r.reused,
    company: { name: l.resolved_name || l.company_name, domain: l.domain, linkedin_url: l.company_url || l.linkedin_url, matched_by: l.match_method },
    signal: r.signals && r.signals.length ? r.signals[0].text : null,
    signal_count: r.signals ? r.signals.length : 0,
    connection_count: matches.length,
    connections: matches.map((m) => ({
      name: m.name, headline: m.headline, location: m.location, profile_url: m.profile_url,
      connected_to: { account_id: m.account_id, account_name: m.account_name },
    })),
    error: l.error || null,
  };
}

module.exports = { createCompaniesService, parseCompanyInput, normalizeDomain, normalizeCompanyUrl, lookupResponse, simplifyName };
