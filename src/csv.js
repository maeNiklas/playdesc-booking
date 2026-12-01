// Simple CSV parsing for call lists. Handles comma, semicolon (Swedish Excel) and tab,
// quotes, line breaks inside quotes and BOM.

function detectDelimiter(firstLine) {
  const counts = { ';': 0, ',': 0, '\t': 0 };
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return n > 0 ? best : ',';
}

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const delimiter = detectDelimiter(text.split(/\r?\n/, 1)[0] || '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const HEADER_ALIASES = {
  first_name: ['förnamn', 'fornamn', 'first name', 'firstname', 'first_name', 'given name', 'first'],
  last_name: ['efternamn', 'last name', 'lastname', 'last_name', 'surname', 'family name', 'last'],
  full_name: ['namn', 'name', 'full name', 'fullname', 'full_name', 'kontakt', 'kontaktperson', 'contact', 'contact name', 'contact person'],
  company: ['företag', 'foretag', 'bolag', 'company', 'organisation', 'organization', 'company name', 'company_name', 'employer'],
  title: ['titel', 'title', 'roll', 'befattning', 'job title', 'job_title', 'jobtitle', 'position', 'role'],
  linkedin_url: ['linkedin', 'linkedin url', 'linkedin_url', 'linkedin-url', 'linkedin profil', 'linkedin-profil', 'profile url', 'profile_url', 'profil', 'profile', 'linkedin profile', 'linkedin profile url', 'url'],
  email: ['e-post', 'epost', 'email', 'e-mail', 'mail', 'email address', 'e-mail address'],
  phone: ['telefon', 'tel', 'phone', 'mobil', 'mobile', 'telefonnummer', 'phone number', 'mobile phone', 'telephone'],
};

function mapHeader(header) {
  const h = header.trim().toLowerCase();
  for (const [key, aliases] of Object.entries(HEADER_ALIASES)) if (aliases.includes(h)) return key;
  return null;
}

/** Normalizes a LinkedIn profile URL to https://www.linkedin.com/in/<slug>. Returns null if invalid. */
function normalizeLinkedinUrl(value) {
  if (!value) return null;
  let v = String(value).trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) {
    if (/linkedin\.com/i.test(v)) v = 'https://' + v;
    else if (/^[a-z0-9\-_%]+$/i.test(v)) return `https://www.linkedin.com/in/${v}`;
    else return null;
  }
  let u;
  try { u = new URL(v); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(in|sales\/lead)\/([^/?#]+)/i);
  if (!m) return null;
  if (m[1].toLowerCase() === 'in') return `https://www.linkedin.com/in/${decodeURIComponent(m[2]).toLowerCase()}`;
  return `https://www.linkedin.com${u.pathname.replace(/\/$/, '')}`;
}

/** Parses CSV text into contact objects. Returns { contacts, skipped, unknownHeaders }. */
function csvToContacts(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return { contacts: [], skipped: [], unknownHeaders: [] };
  const headers = rows[0].map(mapHeader);
  const unknownHeaders = rows[0].filter((_, i) => !headers[i]).map((h) => h.trim()).filter(Boolean);
  if (!headers.some(Boolean)) {
    throw new Error('No recognized column headers found. The first row must contain e.g. First name, Last name, Company, LinkedIn.');
  }
  const contacts = [];
  const skipped = [];
  rows.slice(1).forEach((cells, idx) => {
    const rec = {};
    headers.forEach((key, i) => { if (key) rec[key] = (cells[i] || '').trim(); });
    let first = rec.first_name || '';
    let last = rec.last_name || '';
    if (!first && !last && rec.full_name) {
      const parts = rec.full_name.split(/\s+/);
      first = parts.shift() || '';
      last = parts.join(' ');
    }
    if (!first && !last) { skipped.push({ row: idx + 2, reason: 'Name is missing' }); return; }
    const rawUrl = rec.linkedin_url || '';
    const linkedin_url = normalizeLinkedinUrl(rawUrl);
    if (rawUrl && !linkedin_url) skipped.push({ row: idx + 2, reason: `Invalid LinkedIn URL "${rawUrl}" – the contact was imported without a URL` });
    contacts.push({
      first_name: first,
      last_name: last,
      company: rec.company || '',
      title: rec.title || '',
      linkedin_url,
      email: rec.email || '',
      phone: rec.phone || '',
    });
  });
  return { contacts, skipped, unknownHeaders };
}

module.exports = { parseCsv, csvToContacts, normalizeLinkedinUrl };
