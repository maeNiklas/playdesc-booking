// Version 2: företagsmatchning. Ett företag (namn, domän, ev. LinkedIn-adress) kommer in via webhook
// eller manuellt. Vi tar fram företagets LinkedIn-sida och söker sedan, för varje anslutet LinkedIn-konto,
// vilka förstagradskontakter som jobbar där nu.

const { httpError } = require('./outreach');

const PEOPLE_COUNT = 50; // per konto: 5 credits om alla 50 träffar
const CANDIDATES_TO_VERIFY = 3; // företagssidor som kontrolleras mot domänen (1 credit var)
const REUSE_WINDOW_HOURS = 24; // samma företag inom ett dygn: återanvänd resultatet i stället för att söka igen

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

/** Tolkar inkommande data med flexibla fältnamn (Zapier, Make, n8n, HubSpot …). */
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
  // En LinkedIn-adress i domänfältet räknas som LinkedIn-adress.
  const domainIsLinkedin = domainRaw && normalizeCompanyUrl(domainRaw);
  const domain = domainIsLinkedin ? null : normalizeDomain(domainRaw);
  const linkedinUrl = normalizeCompanyUrl(linkedinRaw) || domainIsLinkedin || null;
  if (!name && !domain && !linkedinUrl) {
    throw httpError(400, 'Ange minst ett av company_name, domain eller linkedin_url.');
  }
  if (linkedinRaw && !linkedinUrl) throw httpError(400, 'linkedin_url ska vara en företagssida, t.ex. https://www.linkedin.com/company/foretaget');
  return { name, domain, linkedinUrl };
}

function createCompaniesService({ db, linkup, listAccounts, log = console.log }) {
  /** Tar fram företagets LinkedIn-sida. */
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
        } catch (err) { log(`Kunde inte läsa företagssidan ${c.company_url}: ${err.message}`); }
      }
    }
    if (input.name) {
      const lower = (x) => String(x || '').trim().toLowerCase();
      const exact = candidates.find((c) => lower(c.company_name) === lower(input.name))
        || candidates.find((c) => simplifyName(c.company_name) === simplifyName(input.name));
      if (exact) return { companyUrl: normalizeCompanyUrl(exact.company_url), companyName: exact.company_name, method: 'name' };
      // Ingen säker träff på LinkedIn: sök på företagsnamnet direkt i personsökningen.
      return { companyUrl: null, companyName: input.name, method: 'company_name' };
    }
    return { companyUrl: null, companyName: null, method: 'none' };
  }

  /** Förstagradskontakter på företaget, för varje anslutet LinkedIn-konto. */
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
    if (!l) throw httpError(404, 'Sökningen finns inte.');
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

  /** Tar emot ett företag. Samma företag inom ett dygn återanvänder det tidigare resultatet. */
  async function receive(input, { source = 'webhook', receivedBy = '', raw = null, force = false } = {}) {
    if (!force) {
      const recent = await db.get(
        `SELECT id FROM company_lookups WHERE status = 'done' AND processed_at > now() - interval '${REUSE_WINDOW_HOURS} hours'
           AND (($1::text IS NOT NULL AND linkedin_url = $1) OR ($2::text IS NOT NULL AND domain = $2) OR ($1::text IS NULL AND $2::text IS NULL AND lower(company_name) = lower($3)))
         ORDER BY id DESC LIMIT 1`, [input.linkedinUrl, input.domain, input.name]);
      if (recent) {
        await db.run('UPDATE company_lookups SET received_count = received_count + 1, last_received_at = now() WHERE id = $1', [recent.id]);
        return { ...(await get(recent.id)), reused: true };
      }
    }
    const row = await db.get(
      `INSERT INTO company_lookups (source, received_by, company_name, domain, linkedin_url, raw) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [source, receivedBy, input.name, input.domain, input.linkedinUrl, raw ? clip(JSON.stringify(raw), 4000) : null]
    );
    return process(row.id);
  }

  async function get(id) {
    const lookup = await db.get('SELECT * FROM company_lookups WHERE id = $1', [id]);
    if (!lookup) return null;
    const matches = await db.all('SELECT * FROM company_lookup_matches WHERE lookup_id = $1 ORDER BY account_name, name', [id]);
    return { lookup, matches };
  }

  async function list({ limit = 100 } = {}) {
    return db.all('SELECT * FROM company_lookups ORDER BY COALESCE(last_received_at, received_at) DESC, id DESC LIMIT $1', [Math.min(Number(limit) || 100, 500)]);
  }

  /** Sökningar som fastnat (t.ex. avbruten funktion) körs om. */
  async function processStale() {
    const rows = await db.all("SELECT id FROM company_lookups WHERE status IN ('pending', 'processing') AND COALESCE(started_at, received_at) < now() - interval '2 minutes' ORDER BY id LIMIT 3");
    for (const r of rows) await process(r.id);
    return rows.length;
  }

  async function remove(id) {
    await db.run('DELETE FROM company_lookups WHERE id = $1', [id]);
  }

  return { receive, process, get, list, processStale, remove, resolveCompany };
}

/** Svar till den som anropade webhooken. */
function lookupResponse(r) {
  if (!r) return null;
  const { lookup: l, matches } = r;
  return {
    lookup_id: l.id,
    status: l.status,
    reused: !!r.reused,
    company: { name: l.resolved_name || l.company_name, domain: l.domain, linkedin_url: l.company_url || l.linkedin_url, matched_by: l.match_method },
    connection_count: matches.length,
    connections: matches.map((m) => ({
      name: m.name, headline: m.headline, location: m.location, profile_url: m.profile_url,
      connected_to: { account_id: m.account_id, account_name: m.account_name },
    })),
    error: l.error || null,
  };
}

module.exports = { createCompaniesService, parseCompanyInput, normalizeDomain, normalizeCompanyUrl, lookupResponse, simplifyName };
