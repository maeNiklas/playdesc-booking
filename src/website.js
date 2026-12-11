// Reads a company website (home page plus a few pages about the offer) and lets the AI turn it into a
// Context document: what the company offers, to whom, the problems it solves, proof points and tone.
// Only public http(s) addresses are fetched – never private or internal networks.

const dns = require('node:dns').promises;
const net = require('node:net');
const { httpError } = require('./outreach');
const { languageInstruction } = require('./prospects');

const MAX_PAGES = 6;
const MAX_BYTES = 1_500_000;
const PAGE_TEXT_MAX = 12000;
const TIMEOUT_MS = 10000;
const USEFUL_PATH = /about|om-oss|omoss|company|foretag|services?|tjanster|tjänster|product|produkt|solution|losning|lösning|platform|pricing|priser|price|customers?|kunder|case|references?|referenser|what-we-do|offer|erbjudande|features?|funktioner|industr|branscher|why/i;

const DOC_SCHEMA = {
  type: 'object',
  properties: {
    company: { type: 'string' },
    markdown: { type: 'string' },
  },
  required: ['company', 'markdown'],
  additionalProperties: false,
};

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  if (x.startsWith('::ffff:')) return isPrivateIp(x.slice(7));
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('ff');
}

/** A normalised public URL, or a 400 error. */
function normalizeSiteUrl(value) {
  let s = String(value || '').trim();
  if (!s) throw httpError(400, 'Enter your website address.');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { throw httpError(400, 'That does not look like a web address.'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw httpError(400, 'Use a normal https:// web address.');
  if (!u.hostname.includes('.') || /^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw httpError(400, 'Use your public website address.');
  u.hash = '';
  return u;
}

async function assertPublicHost(hostname, lookup) {
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw httpError(400, 'Use your public website address.');
    return;
  }
  let addrs;
  try { addrs = await lookup(hostname, { all: true }); } catch { throw httpError(400, `Could not find ${hostname}. Check the address.`); }
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw httpError(400, 'Use your public website address.');
}

function htmlToText(html) {
  return String(html)
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/section|\/tr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ' '; } })
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function metaOf(html) {
  const pick = (re) => (re.exec(html) || [])[1] || '';
  return {
    title: htmlToText(pick(/<title[^>]*>([\s\S]*?)<\/title>/i)),
    description: htmlToText(pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) || pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i)),
  };
}

function linksOf(html, base) {
  const out = [];
  for (const m of String(html).matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.hostname.replace(/^www\./, '') !== base.hostname.replace(/^www\./, '') || !['http:', 'https:'].includes(u.protocol)) continue;
      if (/\.(pdf|jpe?g|png|gif|svg|webp|zip|mp4|mp3|docx?|xlsx?)$/i.test(u.pathname)) continue;
      u.hash = ''; u.search = '';
      if (!out.includes(u.toString())) out.push(u.toString());
    } catch { /* ignored */ }
  }
  return out;
}

function createWebsiteReader({ fetchImpl = fetch, lookup = dns.lookup, log = console.log } = {}) {
  /** Fetches one page (following up to 3 redirects, each to a public host). Returns { url, html } or null. */
  async function fetchPage(start) {
    let url = start;
    for (let hop = 0; hop < 4; hop++) {
      await assertPublicHost(url.hostname, lookup);
      const res = await fetchImpl(url.toString(), {
        redirect: 'manual',
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; playdesc/1.0; +https://link.playdesc.com)', accept: 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = normalizeSiteUrl(new URL(res.headers.get('location'), url).toString());
        continue;
      }
      if (!res.ok) return { url, error: `HTTP ${res.status}` };
      const type = res.headers.get('content-type') || '';
      if (type && !/html|xml|text\/plain/i.test(type)) return { url, error: `not a web page (${type})` };
      const len = Number(res.headers.get('content-length') || 0);
      if (len > MAX_BYTES) return { url, error: 'page too large' };
      const html = (await res.text()).slice(0, MAX_BYTES);
      return { url, html };
    }
    return { url, error: 'too many redirects' };
  }

  /** The home page and the most useful pages about the offer. */
  async function read(siteUrl) {
    const home = normalizeSiteUrl(siteUrl);
    let first;
    try { first = await fetchPage(home); } catch (err) {
      if (err.status) throw err;
      throw httpError(400, `Could not open ${home.hostname}: ${err.name === 'TimeoutError' ? 'the site took too long to answer' : err.message}`);
    }
    if (!first.html) throw httpError(400, `Could not open ${home.hostname}: ${first.error}.`);
    const base = first.url;
    const pages = [{ url: base.toString(), ...metaOf(first.html), text: htmlToText(first.html).slice(0, PAGE_TEXT_MAX) }];
    const candidates = linksOf(first.html, base).filter((l) => USEFUL_PATH.test(new URL(l).pathname)).slice(0, 12);
    for (const link of candidates) {
      if (pages.length >= MAX_PAGES) break;
      try {
        const p = await fetchPage(new URL(link));
        if (!p.html) continue;
        const text = htmlToText(p.html).slice(0, PAGE_TEXT_MAX);
        if (text.length < 200 || pages.some((x) => x.text === text)) continue;
        pages.push({ url: p.url.toString(), ...metaOf(p.html), text });
      } catch (err) { log(`Website: skipped ${link}: ${err.message}`); }
    }
    if (pages.reduce((n, p) => n + p.text.length, 0) < 150) {
      throw httpError(400, `${home.hostname} has almost no readable text (it may be built only with JavaScript). Upload a .md file instead.`);
    }
    return { host: base.hostname.replace(/^www\./, ''), pages };
  }

  return { read };
}

/** Turns the pages into a Context document with the AI. Returns { name, content, pages }. */
async function websiteToContext({ reader, ai, url }) {
  const site = await reader.read(url);
  const cfg = await ai.config();
  const system = [
    'You write the Context document a B2B sales team uses to find the right prospects on LinkedIn and write to them.',
    'You get the text of the company\'s own website. Describe only what the website supports – do not invent customers, numbers or claims. Where the website does not say something, write "Not stated on the website" rather than guessing.',
    'Write it in Markdown with these sections:',
    '# <Company name> – what we offer',
    '## In one sentence',
    '## What we offer (products/services, how it works, pricing model if stated)',
    '## Ideal customers (industries, company size, geography, situations that trigger a need)',
    '## Buyer roles (job titles and seniority of the people who decide, use or influence the purchase)',
    '## Problems we solve and the outcomes customers get',
    '## Proof points (named customers, cases, numbers, certifications – only if on the website)',
    '## How we are different',
    '## Tone of voice',
    '## Keywords for finding prospects (job titles, industries and terms to search for on LinkedIn)',
    'Be concrete and concise (about 400–900 words).',
    languageInstruction(cfg.language),
  ].join('\n');
  const prompt = site.pages.map((p, i) => `--- Page ${i + 1}: ${p.url}\nTitle: ${p.title}\nDescription: ${p.description}\n\n${p.text}`).join('\n\n');
  const r = await ai.generateJSON({
    system, prompt, schema: DOC_SCHEMA, name: 'website_context',
    mockResult: () => ({ company: site.pages[0].title || site.host, markdown: `# ${site.pages[0].title || site.host} – what we offer\n\n## In one sentence\n${site.pages[0].description || 'Not stated on the website.'}\n\n## Keywords for finding prospects\n- Head of Sales\n- CEO\n` }),
  });
  const company = String(r.data.company || site.host).trim().slice(0, 80);
  const sources = site.pages.map((p) => `- ${p.url}`).join('\n');
  const content = `${String(r.data.markdown || '').trim()}\n\n---\n_Made from the website ${site.host} on ${new Date().toISOString().slice(0, 10)}. Pages read:_\n${sources}\n`;
  return { name: `${company} – offering (from ${site.host})`.slice(0, 120), content, pages: site.pages.length, provider: r.provider };
}

module.exports = { createWebsiteReader, websiteToContext, normalizeSiteUrl, htmlToText, isPrivateIp };
