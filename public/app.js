'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { me: null, templates: [], selectedId: null, contact: null, dirty: false };

const STATUS = {
  connected: { label: 'Connectade', cls: 'ok', explain: 'Ni är connectade på LinkedIn. Meddelandet skickas direkt.' },
  pending_sent: { label: 'Inbjudan skickad', cls: 'info', explain: 'En connect-förfrågan väntar redan på svar. Meddelandet köas och skickas automatiskt när personen accepterat.' },
  pending_received: { label: 'Har bjudit in dig', cls: 'warn', explain: 'Personen har skickat en connect-förfrågan till dig. Acceptera den på LinkedIn – meddelandet köas och skickas automatiskt när ni är connectade.' },
  not_connected: { label: 'Ej connectade', cls: 'bad', explain: 'Ni är inte connectade. En connect-förfrågan skickas först, och meddelandet skickas automatiskt när personen accepterat.' },
  unknown: { label: 'Okänd status', cls: 'neutral', explain: 'Statusen har inte kontrollerats. Den kontrolleras automatiskt innan något skickas.' },
};
const OUTREACH_STATUS = {
  sent: ['Skickat', 'ok'],
  waiting_for_accept: ['Väntar på accept', 'info'],
  failed: ['Misslyckades', 'bad'],
  expired: ['Ej accepterad i tid', 'warn'],
  cancelled: ['Avbrutet', 'neutral'],
};
const AVATAR_COLORS = ['c-red', 'c-green', 'c-blue', 'c-orange', 'c-pink', 'c-teal', 'c-purple', 'c-cyan', 'c-indigo'];
function avatar(first, last, size = '') {
  const name = `${first || ''} ${last || ''}`.trim();
  const initials = (((first || '').trim()[0] || '') + ((last || '').trim()[0] || '')).toUpperCase() || '?';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `<span class="avatar ${size} ${AVATAR_COLORS[h % AVATAR_COLORS.length]}" aria-hidden="true">${esc(initials)}</span>`;
}
const statusBadge = (s) => { const st = STATUS[s] || STATUS.unknown; return `<span class="chip ${st.cls}">${st.label}</span>`; };

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Du behöver logga in igen.'); }
  if (!res.ok) throw new Error(data.error || `Fel ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 4000);
}

function toDate(s) {
  // Postgres ger ISO-tid med tidszon; äldre SQLite-format ("YYYY-MM-DD HH:MM:SS") tolkas som UTC.
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
}
function fmtDateTime(s) {
  if (!s) return '';
  const d = toDate(s);
  return d.toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
}

// ---------------- Inloggning ----------------
const VIEWS = ['#login-view', '#chooser-view', '#v2-view', '#app-view'];
function showOnly(sel) { VIEWS.forEach((v) => ($(v).hidden = v !== sel)); }
function showLogin() { showOnly('#login-view'); }

// Vald version sparas för fliken så att en omladdning inte visar valet igen.
const VERSION_KEY = 'pd_version';
const getVersion = () => { try { return sessionStorage.getItem(VERSION_KEY); } catch { return null; } };
const setVersion = (v) => { try { v ? sessionStorage.setItem(VERSION_KEY, v) : sessionStorage.removeItem(VERSION_KEY); } catch { /* ignoreras */ } };

/** Efter inloggning: administratörer väljer version, användare går direkt till Meeting booked. */
function enterApp() {
  if (state.me.role !== 'admin') return showApp();
  const v = getVersion();
  if (v === 'v1') return showApp();
  if (v === 'v2') return showV2();
  showChooser();
}
function showChooser() {
  setVersion(null);
  $('.chooser-name').textContent = state.me.name.split(' ')[0];
  showOnly('#chooser-view');
}
function showV2() {
  setVersion('v2');
  $('.v2-name').textContent = state.me.name;
  const [fn, ...rest] = state.me.name.split(' ');
  $('.v2-avatar').outerHTML = avatar(fn, rest.join(' '), 'sm').replace('class="avatar ', 'class="v2-avatar avatar ');
  showOnly('#v2-view');
  let tab = 'overview';
  try { tab = sessionStorage.getItem('pd_v2tab') || 'overview'; } catch { /* ignoreras */ }
  switchV2Tab(tab);
}

function switchV2Tab(tab) {
  const btn = $(`[data-v2tab="${tab}"]`) || $('[data-v2tab="overview"]');
  tab = btn.dataset.v2tab;
  $$('[data-v2tab]').forEach((b) => b.classList.toggle('active', b === btn));
  $$('.v2tab').forEach((s) => (s.hidden = s.id !== 'v2tab-' + tab));
  const sq = btn.querySelector('.sq');
  $('#v2-crumb-sq').className = sq.className;
  $('#v2-crumb-sq').textContent = sq.textContent;
  $('#v2-crumb-label').textContent = btn.lastChild.textContent.trim();
  try { sessionStorage.setItem('pd_v2tab', tab); } catch { /* ignoreras */ }
  if (tab === 'linkedin') loadLinkedinAccounts();
  if (tab === 'newcontacts') openNewContacts();
  if (tab === 'webhooks') loadWebhooks();
  if (tab === 'watched') loadWatched();
  if (tab === 'companies') loadCompanies();
}
$$('[data-v2tab]').forEach((b) => b.addEventListener('click', () => switchV2Tab(b.dataset.v2tab)));

const LI_STATUS = {
  connected: ['Ansluten', 'ok'],
  checkpoint_required: ['Väntar på verifiering', 'warn'],
  disconnected: ['Frånkopplad', 'bad'],
};
const PLATFORM = { linkedin: 'LinkedIn', email: 'E-post', whatsapp: 'WhatsApp', imessage: 'iMessage' };
async function loadLinkedinAccounts() {
  const body = $('#li-table tbody');
  body.innerHTML = '<tr><td colspan="7" class="empty-row">Hämtar konton från LinkupAPI…</td></tr>';
  try {
    const { accounts, total, activeAccountId } = await api('/v2/linkedin/accounts');
    const connected = accounts.filter((a) => a.status === 'connected').length;
    $('#li-count').textContent = `${total} ${total === 1 ? 'konto' : 'konton'} kopplade till LinkupAPI · ${connected} anslutna`;
    body.innerHTML = accounts.map((a) => {
      const [lbl, cls] = LI_STATUS[a.status] || [a.status, 'neutral'];
      const used = a.id === activeAccountId;
      const seats = [a.salesNav && 'Sales Navigator', a.recruiter && 'Recruiter'].filter(Boolean);
      return `<tr>
        <td><div class="name">${avatar(a.name, '')}<div>${esc(a.name || '(namnlöst)')}${used ? ' <span class="chip info">Används av Meeting booked</span>' : ''}<div class="muted small">${esc(a.id)}</div></div></div></td>
        <td>${esc(PLATFORM[a.platform] || a.platform)}</td>
        <td><span class="chip ${cls}">${lbl}</span>${a.status === 'checkpoint_required' && a.checkpointType ? `<div class="muted small">via ${esc(a.checkpointType)}</div>` : ''}</td>
        <td>${esc(a.country)}</td>
        <td>${seats.length ? seats.map((s) => `<span class="chip neutral">${s}</span>`).join(' ') : '<span class="muted">–</span>'}</td>
        <td class="muted">${a.createdAt ? fmtDateTime(a.createdAt) : '–'}</td>
        <td class="muted">${a.updatedAt ? fmtDateTime(a.updatedAt) : '–'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="empty-row">Inga konton är kopplade till LinkupAPI.</td></tr>';
  } catch (err) {
    $('#li-count').textContent = 'Konton som är kopplade till LinkupAPI.';
    body.innerHTML = `<tr><td colspan="7" class="empty-row error">Kunde inte hämta kontona: ${esc(err.message)}</td></tr>`;
  }
}
$('#li-refresh').addEventListener('click', loadLinkedinAccounts);

// ---------------- Version 2: New Contacts (tidslinje med nya kontakter och aktiviteter) ----------------
const nc = { syncing: false };
const KIND_LABEL = { new_contact: 'Ny kontakt', post: 'Inlägg', reshare: 'Delning', comment: 'Kommentar', reaction: 'Reaktion', activity: 'Aktivitet' };
const KIND_CLASS = { new_contact: 'ok', post: 'info', reshare: 'neutral', comment: 'warn', reaction: 'neutral', activity: 'neutral' };
const REACTION_LABEL = { LIKE: 'gillar', CELEBRATE: 'hyllar', PRAISE: 'hyllar', SUPPORT: 'stöttar', APPRECIATION: 'stöttar', LOVE: 'älskar', EMPATHY: 'älskar', INSIGHTFUL: 'tycker är insiktsfullt', INTEREST: 'tycker är insiktsfullt', FUNNY: 'tycker är roligt', ENTERTAINMENT: 'tycker är roligt' };

async function openNewContacts() {
  await loadNewContacts();
  // Hämta nytt automatiskt om det var mer än 10 minuter sedan (servern avgör per konto).
  syncNewContacts({ auto: true });
}
async function loadNewContacts() {
  const account = $('#nc-account').value;
  const kind = $('#nc-kind').value;
  const qs = new URLSearchParams();
  if (account) qs.set('account', account);
  if (kind) qs.set('kind', kind);
  try {
    const { items, accounts, watchedCount } = await api('/v2/new-contacts' + (qs.toString() ? '?' + qs : ''));
    nc.accounts = accounts;
    nc.watchedCount = watchedCount;
    renderNcAccounts(accounts, items);
    renderTimeline(items, accounts);
  } catch (err) {
    $('#nc-timeline').innerHTML = `<div class="tl-empty error">Kunde inte hämta tidslinjen: ${esc(err.message)}</div>`;
  }
}
function renderNcAccounts(accounts) {
  const sel = $('#nc-account');
  const cur = sel.value;
  sel.innerHTML = '<option value="">Alla konton</option>' + accounts.map((a) => `<option value="${esc(a.account_id)}">${esc(a.account_name || a.account_id)}</option>`).join('');
  sel.value = accounts.some((a) => a.account_id === cur) ? cur : '';
  const last = accounts.map((a) => a.last_sync_at).filter(Boolean).sort().pop();
  const total = accounts.reduce((n, a) => n + a.new_count, 0);
  $('#nc-sub').textContent = accounts.length
    ? `${total} ${total === 1 ? 'ny kontakt' : 'nya kontakter'} på ${accounts.length} ${accounts.length === 1 ? 'konto' : 'konton'} · ${nc.watchedCount || 0} bevakade${last ? ` · senast kontrollerat ${fmtDateTime(last)}` : ''}`
    : 'Nya kontakter och kontakternas aktivitet på de kopplade LinkedIn-kontona.';
  const errors = accounts.filter((a) => a.last_error || a.feed_error);
  const fresh = accounts.filter((a) => a.baseline_at && !a.new_count && Date.now() - toDate(a.baseline_at) < 86400e3);
  const notes = [
    ...errors.map((a) => `<div><span class="chip bad">Fel</span> ${esc(a.account_name || a.account_id)}: ${esc(a.last_error || a.feed_error)}</div>`),
    fresh.length ? `<div>Utgångsläget är sparat för ${fresh.map((a) => esc(a.account_name || a.account_id)).join(', ')} (${fresh.reduce((n, a) => n + a.baseline_count, 0)} befintliga kontakter). Kontakter som tillkommer härefter visas i tidslinjen.</div>` : '',
    !nc.watchedCount ? '<div>Tips: <strong>bevaka</strong> kontakter för att även se deras kommentarer och reaktioner – klicka på <em>Bevaka</em> i tidslinjen eller gå till <em>Bevakade</em>.</div>' : '',
  ];
  if (nc.progress) notes.unshift(`<div>${esc(nc.progress)}</div>`);
  $('#nc-notice').innerHTML = notes.join('');
}

function tlPicture(it) {
  const [fn, ...rest] = (it.actor_name || '?').split(' ');
  return it.actor_picture
    ? `<img class="tl-pic" src="${esc(it.actor_picture)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'tl-pic'}))">`
    : avatar(fn, rest.join(' '), 'lg');
}
function tlLink(url, text) {
  return url && /^https:\/\/([a-z]+\.)?linkedin\.com\//.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener">${text}</a>` : text;
}
function tlHeadline(it) {
  const who = tlLink(it.actor_profile_url, `<strong>${esc(it.actor_name || 'Okänd')}</strong>`);
  const author = it.post_author_name ? `${esc(it.post_author_name)}s inlägg` : 'ett inlägg';
  switch (it.kind) {
    case 'new_contact': return `${who} är ny kontakt till ${esc(it.account_name || it.account_id)}`;
    case 'post': return `${who} publicerade ett inlägg`;
    case 'reshare': return `${who} delade ${author === 'ett inlägg' ? 'ett inlägg' : author}`;
    case 'comment': return `${who} kommenterade ${author}`;
    case 'reaction': return `${who} ${REACTION_LABEL[it.reaction_type] || 'reagerade på'} ${it.header === 'comment' ? 'en kommentar på ' + author : author}`;
    default: return `${who} ${esc(it.header || 'var aktiv')}`;
  }
}
function tlBody(it) {
  const parts = [];
  if (it.kind === 'new_contact') {
    if (it.actor_headline) parts.push(`<div class="tl-title">${esc(it.actor_headline)}</div>`);
    return parts.join('');
  }
  if (it.text) parts.push(`<div class="tl-text">${esc(it.text)}</div>`);
  if (it.post_text && it.kind !== 'post') parts.push(`<blockquote class="tl-quote">${it.post_author_name ? `<strong>${esc(it.post_author_name)}:</strong> ` : ''}${esc(it.post_text)}</blockquote>`);
  return parts.join('');
}
function renderTimeline(items, accounts) {
  const box = $('#nc-timeline');
  if (!items.length) {
    box.innerHTML = `<div class="tl-empty">${accounts.length ? 'Inget här än. Nya kontakter och aktiviteter dyker upp när de upptäcks.' : 'Klicka på <strong>Hämta nya</strong> för att börja bevaka de kopplade LinkedIn-kontona.'}</div>`;
    return;
  }
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 86400e3).toDateString();
  const groups = [];
  for (const it of items) {
    const d = toDate(it.at);
    const key = d.toDateString();
    const label = key === today ? 'Idag' : key === yesterday ? 'Igår' : d.toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    if (!groups.length || groups.at(-1).key !== key) groups.push({ key, label, items: [] });
    groups.at(-1).items.push(it);
  }
  box.innerHTML = groups.map((g) => `<div class="tl-day">${esc(g.label)}</div><div class="tl-list">${g.items.map((it) => {
    const d = toDate(it.at);
    const time = it.approx ? 'ca' : d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
    const src = it.kind === 'new_contact'
      ? (it.source === 'webhook' ? '<span class="chip ok">Accepterade förfrågan</span>' : '')
      : it.source === 'feed' ? `<span class="chip neutral">I flödet · ${esc(it.account_name || '')}</span>` : '<span class="chip neutral">Bevakad kontakt</span>';
    const watchBtn = it.actor_profile_url && /\/in\//.test(it.actor_profile_url)
      ? (it.watched ? '<span class="chip info">Bevakas</span>' : `<button class="link small" data-watch="${esc(it.actor_profile_url)}" data-wname="${esc(it.actor_name || '')}" data-whead="${esc(it.actor_headline || '')}" data-wpic="${esc(it.actor_picture || '')}">Bevaka</button>`)
      : '';
    const open = it.post_url ? tlLink(it.post_url, 'Visa på LinkedIn') : '';
    return `<div class="tl-item k-${esc(it.kind)} ${it.source === 'webhook' ? 'webhook' : ''}">
      ${tlPicture(it)}
      <div class="tl-body">
        <div class="tl-head">${tlHeadline(it)}</div>
        ${tlBody(it)}
        <div class="tl-meta"><span class="chip ${KIND_CLASS[it.kind] || 'neutral'}">${KIND_LABEL[it.kind] || it.kind}</span>${src}${open ? `<span class="small">${open}</span>` : ''}${watchBtn}</div>
      </div>
      <div class="tl-time" title="${it.approx ? 'Ungefärlig tid – LinkedIn anger bara antal dagar sedan' : it.kind === 'new_contact' ? 'Tidpunkt då kontakten upptäcktes' : ''}">${time}</div>
    </div>`;
  }).join('')}</div>`).join('');
  $$('[data-watch]', box).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api('/v2/watched', { body: { profile_url: b.dataset.watch, name: b.dataset.wname, headline: b.dataset.whead, picture: b.dataset.wpic } });
      toast(`${b.dataset.wname || 'Kontakten'} bevakas nu – aktiviteten hämtas strax`);
      scanWatchedLoop();
    } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
}

/** Går igenom bevakade kontakter i omgångar så länge sidan är öppen. */
async function scanWatchedLoop(first) {
  if (nc.scanning) return;
  nc.scanning = true;
  let r = first || null;
  let rounds = 0;
  try {
    while (rounds < 40) {
      if (!r) r = await api('/v2/watched/scan', { body: {} });
      rounds++;
      if (!r.remaining || !r.scanned) break;
      nc.progress = `Hämtar aktivitet för bevakade kontakter … ${r.remaining} kvar`;
      await loadNewContacts();
      r = null;
    }
  } catch (err) { toast(err.message, true); }
  nc.progress = null;
  nc.scanning = false;
  await loadNewContacts();
}

async function syncNewContacts({ auto = false } = {}) {
  if (nc.syncing) return;
  nc.syncing = true;
  const btn = $('#nc-sync');
  btn.disabled = true; btn.textContent = 'Hämtar…';
  try {
    const { results, feeds, watched } = await api('/v2/new-contacts/sync', { body: { ifStale: auto } });
    const added = results.reduce((n, r) => n + (r.added || 0), 0);
    const acts = (feeds || []).reduce((n, r) => n + (r.added || 0), 0) + (watched?.added || 0);
    const failed = results.filter((r) => r.error);
    if (!auto || added || acts) {
      const msg = failed.length ? `Fel för ${failed.length} konto: ${failed[0].error}`
        : [added ? `${added} ${added === 1 ? 'ny kontakt' : 'nya kontakter'}` : '', acts ? `${acts} ${acts === 1 ? 'ny aktivitet' : 'nya aktiviteter'}` : ''].filter(Boolean).join(' och ') || 'Inget nytt';
      toast(msg, !!failed.length);
    }
    await loadNewContacts();
    if (watched && watched.remaining && watched.scanned) scanWatchedLoop();
  } catch (err) {
    if (!auto) toast(err.message, true);
  }
  btn.disabled = false; btn.textContent = 'Hämta nya';
  nc.syncing = false;
}
$('#nc-sync').addEventListener('click', () => syncNewContacts());
$('#nc-account').addEventListener('change', loadNewContacts);
$('#nc-kind').addEventListener('change', loadNewContacts);

// ---------------- Version 2: Företagsmatchning ----------------
const fm = { open: null };
const FM_STATUS = { done: ['Klar', 'ok'], processing: ['Söker…', 'info'], pending: ['Väntar', 'neutral'], error: ['Fel', 'bad'] };
const FM_METHOD = { linkedin_url: 'LinkedIn-adress', domain: 'verifierad mot domänen', name: 'namnträff på LinkedIn', company_name: 'sökt på företagsnamnet', none: 'kunde inte identifieras' };
async function loadCompanies() {
  try {
    const { lookups, inboundUrl } = await api('/v2/companies');
    $('#fm-url').value = inboundUrl;
    $('#fm-table tbody').innerHTML = lookups.map((l) => {
      const [lbl, cls] = FM_STATUS[l.status] || [l.status, 'neutral'];
      const name = l.resolved_name || l.company_name || l.domain || l.linkedin_url;
      const li = l.company_url || l.linkedin_url;
      return `<tr class="clickable ${fm.open === l.id ? 'open' : ''}" data-fm="${l.id}">
        <td class="muted">${fmtDateTime(l.last_received_at || l.received_at)}${l.received_count > 1 ? `<div class="small">${l.received_count} gånger</div>` : ''}</td>
        <td class="fm-company"><div class="name"><span class="sq c-teal">${esc((name || '?').slice(0, 2).toUpperCase())}</span><div><strong>${esc(name || '')}</strong>
          <div class="muted small">${[l.domain ? esc(l.domain) : '', li ? tlLink(li, 'LinkedIn') : ''].filter(Boolean).join(' · ')}</div></div></div></td>
        <td>${l.source === 'webhook' ? '<span class="chip neutral">Webhook</span>' : `<span class="chip neutral">Manuell</span><div class="muted small">${esc(l.received_by)}</div>`}</td>
        <td><span class="chip ${cls}">${lbl}</span>${l.match_method && l.status === 'done' ? `<div class="muted small">${FM_METHOD[l.match_method] || ''}</div>` : ''}${l.error ? `<div class="small error">${esc(l.error)}</div>` : ''}</td>
        <td><strong>${l.status === 'done' || l.match_count ? l.match_count : '–'}</strong></td>
        <td><div class="actions"><button class="small" data-fmrerun="${l.id}">Sök igen</button><button class="small danger" data-fmdel="${l.id}">Ta bort</button></div></td>
      </tr>${fm.open === l.id ? `<tr class="fm-detail"><td colspan="6" id="fm-detail-${l.id}"><p class="muted small">Hämtar…</p></td></tr>` : ''}`;
    }).join('') || '<tr><td colspan="6" class="empty-row">Inga företag mottagna ännu. Skicka ett företag till webhook-adressen eller sök manuellt.</td></tr>';
    $$('#fm-table tr[data-fm]').forEach((tr) => tr.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      const id = Number(tr.dataset.fm);
      fm.open = fm.open === id ? null : id;
      loadCompanies();
    }));
    $$('[data-fmrerun]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true; b.textContent = 'Söker…';
      try { const r = await api(`/v2/companies/${b.dataset.fmrerun}/rerun`, { body: {} }); fm.open = r.lookup.id; toast(`${r.matches.length} kontakter hittades`); } catch (err) { toast(err.message, true); }
      loadCompanies();
    }));
    $$('[data-fmdel]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Ta bort sökningen och dess resultat?')) return;
      try { await api('/v2/companies/' + b.dataset.fmdel, { method: 'DELETE' }); } catch (err) { toast(err.message, true); }
      loadCompanies();
    }));
    if (fm.open) renderCompanyDetail(fm.open);
  } catch (err) {
    $('#fm-table tbody').innerHTML = `<tr><td colspan="6" class="empty-row error">${esc(err.message)}</td></tr>`;
  }
}
async function renderCompanyDetail(id) {
  const cell = $(`#fm-detail-${id}`);
  if (!cell) return;
  try {
    const { lookup, matches } = await api('/v2/companies/' + id);
    if (!matches.length) {
      cell.innerHTML = `<p class="small">${lookup.status === 'done' ? 'Ingen av de anslutna LinkedIn-kontona har någon förstagradskontakt som jobbar på företaget just nu.' : esc(lookup.error || 'Ingen träff ännu.')}</p>`;
      return;
    }
    const byAccount = {};
    for (const m of matches) (byAccount[m.account_name || m.account_id] ||= []).push(m);
    cell.innerHTML = Object.entries(byAccount).map(([acc, people]) => `<div class="fm-acc">Kontakter till ${esc(acc)} (${people.length})</div>
      <div class="fm-people">${people.map((m) => {
        const [fn, ...rest] = (m.name || '?').split(' ');
        const pic = m.profile_picture ? `<img class="tl-pic" src="${esc(m.profile_picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : avatar(fn, rest.join(' '));
        return `<div class="fm-person">${pic}<div><div><strong>${tlLink(m.profile_url, esc(m.name || 'Okänd'))}</strong></div>
          <div class="small">${esc(m.headline || '')}</div><div class="muted small">${esc(m.location || '')}</div></div></div>`;
      }).join('')}</div>`).join('');
  } catch (err) { cell.innerHTML = `<p class="small error">${esc(err.message)}</p>`; }
}
$('#fm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const body = { company_name: fd.get('company_name'), domain: fd.get('domain'), linkedin_url: fd.get('linkedin_url'), force: fd.get('force') === 'on' };
  const btn = $('#fm-search');
  btn.disabled = true; btn.textContent = 'Söker…';
  try {
    const r = await api('/v2/companies', { body });
    fm.open = r.lookup.id;
    toast(r.reused ? `Sparat resultat från ${fmtDateTime(r.lookup.processed_at)}: ${r.matches.length} kontakter` : `${r.matches.length} ${r.matches.length === 1 ? 'kontakt' : 'kontakter'} hittades`);
    e.target.reset();
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Sök kontakter';
  loadCompanies();
});
$('#fm-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#fm-url').value); toast('Adressen är kopierad'); } catch { $('#fm-url').select(); }
});
$('#fm-rotate').addEventListener('click', async () => {
  if (!confirm('Skapa en ny webhook-adress? Den gamla slutar fungera direkt och måste bytas ut där den används.')) return;
  try { const r = await api('/v2/companies/token', { body: {} }); $('#fm-url').value = r.inboundUrl; toast('Ny adress skapad'); } catch (err) { toast(err.message, true); }
});

// ---------------- Version 2: Bevakade kontakter ----------------
async function loadWatched() {
  try {
    const { watched, autoWatch, meetingBookedCount } = await api('/v2/watched');
    $('#wa-auto').checked = autoWatch;
    $('#wa-mb').textContent = `Lägg till alla från Meeting booked (${meetingBookedCount})`;
    $('#wa-count').textContent = `${watched.length} ${watched.length === 1 ? 'kontakt bevakas' : 'kontakter bevakas'} · ca ${watched.length * 3} credits per dygn`;
    $('#wa-table tbody').innerHTML = watched.map((w) => {
      const [fn, ...rest] = (w.name || '?').split(' ');
      return `<tr>
        <td><div class="name">${avatar(fn, rest.join(' '))}<div>${tlLink(w.profile_url, esc(w.name || w.profile_url))}<div class="muted small">${esc(w.headline)}</div></div></div></td>
        <td class="muted small">${esc(w.added_by)}<div>${fmtDateTime(w.added_at)}</div></td>
        <td>${w.last_scan_at ? fmtDateTime(w.last_scan_at) : '<span class="chip neutral">Väntar</span>'}${w.last_error ? `<div class="small error">${esc(w.last_error)}</div>` : ''}</td>
        <td>${w.activity_count}</td>
        <td><div class="actions"><button data-unwatch="${w.id}" class="danger">Sluta bevaka</button></div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">Inga bevakade kontakter ännu.</td></tr>';
    $$('[data-unwatch]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/v2/watched/' + b.dataset.unwatch, { method: 'DELETE' }); } catch (err) { toast(err.message, true); }
      loadWatched();
    }));
  } catch (err) {
    $('#wa-table tbody').innerHTML = `<tr><td colspan="5" class="empty-row error">${esc(err.message)}</td></tr>`;
  }
}
async function addWatched(body, msg) {
  try {
    const r = await api('/v2/watched', { body });
    toast(r.added ? `${r.added} ${msg}` : 'Inga nya – de bevakas redan');
    loadWatched();
    if (r.added) scanWatchedLoop().then(loadWatched);
  } catch (err) { toast(err.message, true); }
}
$('#wa-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('#wa-url').value.trim();
  if (!url) return;
  $('#wa-url').value = '';
  addWatched({ profile_url: url }, 'kontakt bevakas nu');
});
$('#wa-mb').addEventListener('click', () => {
  if (!confirm('Bevaka alla kontakter med LinkedIn-profil från Meeting booked? Det kostar ca 3 credits per kontakt och dygn.')) return;
  addWatched({ from: 'meeting_booked' }, 'kontakter bevakas nu');
});
$('#wa-nc').addEventListener('click', () => addWatched({ from: 'new_contacts' }, 'kontakter bevakas nu'));
$('#wa-auto').addEventListener('change', async (e) => {
  try { await api('/v2/watched/settings', { method: 'PUT', body: { autoWatch: e.target.checked } }); toast(e.target.checked ? 'Nya kontakter bevakas automatiskt' : 'Automatisk bevakning avstängd'); }
  catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
});

// ---------------- Version 2: Webhooks ----------------
const wh = { hooks: [], accounts: null };
const DELIVERY_STATUS = { sent: ['Levererad', 'ok'], pending: ['Köad', 'neutral'], sending: ['Skickas', 'info'], retrying: ['Försöker igen', 'warn'], failed: ['Misslyckades', 'bad'] };
async function whAccounts() {
  if (wh.accounts) return wh.accounts;
  try { wh.accounts = (await api('/v2/linkedin/accounts')).accounts.filter((a) => a.platform === 'linkedin'); } catch { wh.accounts = []; }
  return wh.accounts;
}
async function loadWebhooks() {
  try {
    const [{ webhooks, deliveries }, accounts] = await Promise.all([api('/v2/webhooks'), whAccounts()]);
    wh.hooks = webhooks;
    const accName = (id) => (accounts.find((a) => a.id === id) || {}).name || id;
    $('#wh-table tbody').innerHTML = webhooks.map((w) => `<tr>
      <td><div class="name"><span class="sq c-orange">WH</span>${esc(w.name)}</div></td>
      <td class="wh-url">${esc(w.url)}</td>
      <td>${w.account_id ? esc(accName(w.account_id)) : '<span class="muted">Alla konton</span>'}</td>
      <td>${w.enabled ? '<span class="chip ok">Aktiv</span>' : '<span class="chip neutral">Pausad</span>'}</td>
      <td class="small">${w.sent_count} levererade${w.pending_count ? ` · <span class="chip warn">${w.pending_count} väntar</span>` : ''}${w.failed_count ? ` · <span class="chip bad">${w.failed_count} misslyckade</span>` : ''}</td>
      <td><div class="actions"><button data-whtest="${w.id}">Testa</button><button data-whedit="${w.id}">Redigera</button><button data-whdel="${w.id}" class="danger">Ta bort</button></div></td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty-row">Inga webhooks ännu. Klicka på <strong>+ Ny webhook</strong> för att lägga till en adress.</td></tr>';
    $('#wh-deliveries tbody').innerHTML = deliveries.map((d) => {
      const [lbl, cls] = DELIVERY_STATUS[d.status] || [d.status, 'neutral'];
      return `<tr>
        <td class="muted">${fmtDateTime(d.delivered_at || d.created_at)}</td>
        <td>${esc(d.contact_name)}</td>
        <td>${esc(d.webhook_name)}</td>
        <td><span class="chip ${cls}">${lbl}</span>${d.attempts > 1 ? ` <span class="muted small">${d.attempts} försök</span>` : ''}${d.error ? `<div class="muted small">${esc(d.error)}</div>` : ''}${d.status === 'retrying' && d.next_attempt_at ? `<div class="muted small">Nästa försök tidigast ${fmtDateTime(d.next_attempt_at)}</div>` : ''}</td>
        <td>${['failed', 'retrying'].includes(d.status) ? `<button data-whretry="${d.id}" class="small">Skicka igen</button>` : ''}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">Inga leveranser ännu. Nya kontakter skickas hit när de dyker upp i New Contacts.</td></tr>';
    $$('[data-whtest]').forEach((b) => b.addEventListener('click', () => testWebhook(b.dataset.whtest, b)));
    $$('[data-whedit]').forEach((b) => b.addEventListener('click', () => webhookDialog(wh.hooks.find((w) => w.id == b.dataset.whedit))));
    $$('[data-whdel]').forEach((b) => b.addEventListener('click', async () => {
      const w = wh.hooks.find((x) => x.id == b.dataset.whdel);
      if (!confirm(`Ta bort webhooken "${w.name}"? Inga fler kontakter skickas dit.`)) return;
      try { await api('/v2/webhooks/' + w.id, { method: 'DELETE' }); toast('Webhooken är borttagen'); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
    $$('[data-whretry]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await api(`/v2/webhook-deliveries/${b.dataset.whretry}/retry`, { body: {} }); toast(r.sent ? 'Levererad' : 'Misslyckades igen', !r.sent); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
  } catch (err) {
    $('#wh-table tbody').innerHTML = `<tr><td colspan="6" class="empty-row error">Kunde inte hämta webhooks: ${esc(err.message)}</td></tr>`;
  }
}
async function testWebhook(id, btn) {
  btn.disabled = true; btn.textContent = 'Skickar…';
  try {
    const r = await api(`/v2/webhooks/${id}/test`, { body: {} });
    toast(r.ok ? `Testanropet gick fram (HTTP ${r.status})` : `Testanropet misslyckades: ${r.status ? 'HTTP ' + r.status + ' ' : ''}${r.response || ''}`, !r.ok);
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Testa';
}
async function webhookDialog(w) {
  const accounts = await whAccounts();
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !w;
  w = w || { name: '', url: '', account_id: null, enabled: true };
  f.innerHTML = `<h2>${isNew ? 'Ny webhook' : 'Redigera webhook'}</h2>
    <label>Namn <input name="name" maxlength="80" value="${esc(w.name)}" placeholder="T.ex. Zapier eller HubSpot"></label>
    <label>Adress (https) <input name="url" type="url" required value="${esc(w.url)}" placeholder="https://hooks.zapier.com/hooks/catch/…"></label>
    <label>Skicka nya kontakter från <select name="account_id">
      <option value="">Alla anslutna LinkedIn-konton</option>
      ${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === w.account_id ? 'selected' : ''}>${esc(a.name || a.id)}</option>`).join('')}
    </select></label>
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="enabled" style="width:auto;margin:0" ${w.enabled ? 'checked' : ''}> Aktiv</label>
    ${isNew ? '' : '<div class="row" style="margin-top:0"><button type="button" id="wh-rotate" class="link small">Skapa ny hemlig nyckel</button></div>'}
    <div class="row"><button value="ok" class="primary">${isNew ? 'Lägg till' : 'Spara'}</button><button value="cancel" formnovalidate>Avbryt</button></div>`;
  $('#wh-rotate')?.addEventListener('click', async () => {
    if (!confirm('Skapa en ny hemlig nyckel? Den gamla slutar gälla direkt.')) return;
    try { const r = await api(`/v2/webhooks/${w.id}/secret`, { body: {} }); d.returnValue = 'cancel'; d.close(); showSecret(r.secret, 'Ny hemlig nyckel'); } catch (err) { toast(err.message, true); }
  });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const fd = new FormData(f);
    const body = { name: fd.get('name'), url: fd.get('url'), account_id: fd.get('account_id') || null, enabled: fd.get('enabled') === 'on' };
    try {
      const r = await api('/v2/webhooks' + (isNew ? '' : '/' + w.id), { method: isNew ? 'POST' : 'PUT', body });
      if (isNew) showSecret(r.webhook.secret, 'Webhooken är tillagd');
      else toast('Sparat');
    } catch (err) { toast(err.message, true); }
    loadWebhooks();
  };
  d.returnValue = ''; d.showModal();
}
function showSecret(secret, title) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>${esc(title)}</h2>
    <p class="small">Hemlig nyckel för att kontrollera signaturen (<code>X-Playdesc-Signature</code>). Spara den hos mottagaren – den visas bara nu. Behöver mottagaren inte kontrollera signaturen kan du hoppa över den.</p>
    <div class="secret-box"><input readonly value="${esc(secret)}" id="wh-secret"><button type="button" id="wh-copy">Kopiera</button></div>
    <p class="small muted">Tips: klicka på <strong>Testa</strong> i listan för att skicka ett testanrop direkt.</p>
    <div class="row"><button value="ok" class="primary">Klar</button></div>`;
  $('#wh-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(secret); toast('Kopierad'); } catch { $('#wh-secret').select(); }
  });
  d.onclose = () => {};
  d.returnValue = ''; d.showModal();
}
$('#wh-new').addEventListener('click', () => webhookDialog(null));
$$('.choice').forEach((b) => b.addEventListener('click', () => (b.dataset.version === 'v2' ? showV2() : (setVersion('v1'), showApp()))));
$$('[data-switch-version]').forEach((b) => b.addEventListener('click', () => {
  if (state.dirty && !confirm('Du har ett osparat meddelande. Byta version ändå?')) return;
  state.dirty = false;
  showChooser();
}));
$('[data-goto-v1]').addEventListener('click', () => { setVersion('v1'); showApp(); });
$$('[data-logout]').forEach((b) => b.addEventListener('click', () => $('#logout').click()));

async function showApp() {
  if (state.me.role === 'admin') setVersion('v1');
  showOnly('#app-view');
  $('#user-name').textContent = state.me.name;
  const [fn, ...rest] = state.me.name.split(' ');
  $('#user-avatar').outerHTML = avatar(fn, rest.join(' '), 'sm').replace('<span ', '<span id="user-avatar" ');
  $('#mock-badge').hidden = !state.me.mock;
  $$('.admin-only').forEach((el) => (el.hidden = state.me.role !== 'admin'));
  $('#change-password').hidden = !state.me.canChangePassword;
  await loadTemplates();
  switchTab('send');
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('/login', { body: { name: f.get('name'), password: f.get('password') } });
    state.me = await api('/me');
    setVersion(null);
    enterApp();
  } catch (err) { $('#login-error').textContent = err.message; }
});
$('#logout').addEventListener('click', async () => { await api('/logout', { body: {} }); setVersion(null); showLogin(); });

// ---------------- Flikar ----------------
function switchTab(tab) {
  const btn = $(`.nav button[data-tab="${tab}"]`);
  $$('.nav button[data-tab]').forEach((x) => x.classList.toggle('active', x === btn));
  $$('.tab').forEach((t) => (t.hidden = t.id !== 'tab-' + tab));
  const sq = btn.querySelector('.sq');
  $('#crumb-sq').className = sq.className;
  $('#crumb-sq').textContent = sq.textContent;
  $('#crumb-label').textContent = btn.lastChild.textContent.trim();
  if (tab === 'log') loadLog();
  if (tab === 'templates') renderTemplateList();
  if (tab === 'contacts') loadContactsTable();
  if (tab === 'send') search();
  if (tab === 'users') loadUsers();
}
$$('.nav button[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

// ---------------- Sök ----------------
let searchTimer;
$('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 200); });
async function search() {
  const q = $('#search').value.trim();
  const { contacts, total } = await api('/contacts?q=' + encodeURIComponent(q));
  $('#search-meta').textContent = total === 0
    ? 'Inga personer inlagda ännu – importera en ringlista under Kontakter.'
    : q ? `${contacts.length} träffar` : `Senast tillagda (av ${total} personer)`;
  $('#results').innerHTML = contacts.map((c) => `
    <li data-id="${c.id}" class="${c.id === state.selectedId ? 'selected' : ''}">
      ${avatar(c.first_name, c.last_name)}
      <div class="who"><div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong></div>
      <div class="muted small">${esc([c.title, c.company].filter(Boolean).join(' · ')) || '&nbsp;'}</div></div>
      ${c.linkedin_url ? statusBadge(c.connection_status) : '<span class="chip neutral">Saknar LinkedIn</span>'}
    </li>`).join('');
}
$('#results').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) selectContact(Number(li.dataset.id));
});

// ---------------- Person + skriv meddelande ----------------
async function selectContact(id, { autoCheck = true } = {}) {
  if (state.dirty && state.selectedId !== id && !confirm('Du har ett osparat meddelande. Byta person ändå?')) return;
  state.selectedId = id;
  state.dirty = false;
  $$('#results li').forEach((li) => li.classList.toggle('selected', Number(li.dataset.id) === id));
  const { contact, history } = await api('/contacts/' + id);
  state.contact = contact;
  state.history = history;
  state.convo = null;
  renderDetail();
  if (contact.linkedin_url) loadConversation();
  // Kolla status automatiskt om den är okänd eller äldre än 12 timmar (kostar 1 credit i LinkupAPI).
  const stale = !contact.status_checked_at || Date.now() - toDate(contact.status_checked_at) > 12 * 3600e3;
  if (autoCheck && contact.linkedin_url && stale) checkStatus();
}

function renderDetail() {
  const c = state.contact;
  const st = STATUS[c.connection_status] || STATUS.unknown;
  const waiting = state.history.find((h) => h.status === 'waiting_for_accept');
  const needsInvite = ['not_connected', 'unknown'].includes(c.connection_status);
  const options = state.templates.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');

  $('#detail').innerHTML = `
    <div class="person-head">
      <div class="person-id">${avatar(c.first_name, c.last_name, 'lg')}<div>
        <h2>${esc(c.first_name)} ${esc(c.last_name)}</h2>
        <div class="muted">${esc([c.title, c.company].filter(Boolean).join(' · '))}</div>
        <div class="small">${c.linkedin_url ? `<a href="${esc(c.linkedin_url)}" target="_blank" rel="noopener">${esc(c.linkedin_url.replace('https://www.', ''))}</a>` : '<span class="muted">Ingen LinkedIn-profil kopplad</span>'}
        ${c.email ? ` · ${esc(c.email)}` : ''}${c.phone ? ` · ${esc(c.phone)}` : ''}</div>
      </div></div>
      <div class="row" style="margin:0">
        <button id="edit-contact">Redigera</button>
        <button id="delete-contact" class="danger">Ta bort</button>
      </div>
    </div>

    ${c.linkedin_url ? `
    <div class="status-box">
      <div class="row between">
        <span class="big" id="status-label">${statusBadge(c.connection_status)}</span>
        <button id="check-status" class="link small">Kontrollera igen</button>
      </div>
      <div class="small" id="status-explain">${st.explain}</div>
      ${c.status_checked_at ? `<div class="small muted">Kontrollerad ${fmtDateTime(c.status_checked_at)}</div>` : ''}
    </div>` : `
    <div class="status-box">
      <div class="big">LinkedIn-profil saknas</div>
      <p class="small">För att kunna skicka något behöver personen kopplas till sin LinkedIn-profil.</p>
      <div class="row"><button id="find-linkedin" class="primary">Hitta på LinkedIn</button><button id="edit-contact-2">Klistra in URL</button></div>
      <div id="find-results"></div>
    </div>`}

    ${waiting ? `<div class="status-box"><strong>Ett meddelande väntar redan</strong> på att personen accepterar (skapat ${fmtDateTime(waiting.created_at)} av ${esc(waiting.created_by)}).
      <div class="row"><button data-cancel="${waiting.id}" class="danger">Avbryt väntande meddelande</button></div></div>` : ''}

    ${c.linkedin_url ? `<div class="convo-wrap"><div class="convo-head"><h3>Konversation på LinkedIn</h3><button id="convo-refresh" class="link small">Uppdatera</button></div><div id="convo" class="convo"></div></div>` : ''}

    ${c.linkedin_url && !waiting ? `
    <form id="compose">
      <h3>Skicka meddelande</h3>
      <label>Mall <select name="template_id"><option value="">– Välj mall –</option>${options}</select></label>
      <div class="grid2">
        <label>Mötesdatum <input type="date" name="meeting_date"></label>
        <label>Mötestid <input type="time" name="meeting_time"></label>
      </div>
      <label id="invite-wrap" ${needsInvite ? '' : 'hidden'}>Notis till connect-förfrågan (valfri, max ${state.me.inviteNoteMax} tecken)
        <textarea name="invite_note" rows="3"></textarea>
        <div class="counter" data-for="invite_note"></div>
      </label>
      <label>Meddelande (skickas när ni är connectade)
        <textarea name="message_text" rows="9" required></textarea>
        <div class="counter" data-for="message_text"></div>
      </label>
      <div class="row">
        <button type="submit" class="primary" id="send-btn">${sendLabel(c.connection_status)}</button>
      </div>
    </form>` : ''}

    ${state.history.length ? `<div class="history"><h3>Utskick via appen</h3><ul class="small">${state.history.map((h) => {
      const [lbl, cls] = OUTREACH_STATUS[h.status] || [h.status, 'neutral'];
      return `<li><span class="chip ${cls}">${lbl}</span> ${fmtDateTime(h.sent_at || h.created_at)} · ${esc(h.created_by)}${h.error ? ` · <span class="muted">${esc(h.error)}</span>` : ''}</li>`;
    }).join('')}</ul></div>` : ''}
  `;

  $('#edit-contact')?.addEventListener('click', () => editContact(c));
  $('#edit-contact-2')?.addEventListener('click', () => editContact(c));
  $('#delete-contact').addEventListener('click', deleteContact);
  $('#check-status')?.addEventListener('click', checkStatus);
  $('#find-linkedin')?.addEventListener('click', findLinkedin);
  $('#convo-refresh')?.addEventListener('click', () => loadConversation());
  if (state.convo) renderConversation();
  $$('[data-cancel]').forEach((b) => b.addEventListener('click', () => cancelOutreach(b.dataset.cancel)));

  const form = $('#compose');
  if (form) {
    form.template_id.addEventListener('change', () => {
      if (state.dirty && !confirm('Ersätta texten du redan skrivit med mallen?')) return;
      applyTemplate();
    });
    [form.meeting_date, form.meeting_time].forEach((el) => el.addEventListener('change', () => {
      if (!state.dirty) applyTemplate();
      else fillPlaceholdersInPlace();
    }));
    [form.message_text, form.invite_note].forEach((el) => el.addEventListener('input', () => { state.dirty = true; updateCounters(); }));
    form.addEventListener('submit', submitOutreach);
    if (state.templates.length) { form.template_id.value = state.templates[0].id; applyTemplate(); }
    updateCounters();
  }
}

const sendLabel = (s) => (s === 'connected' ? 'Skicka meddelande'
  : s === 'pending_sent' || s === 'pending_received' ? 'Köa meddelandet'
  : 'Skicka connect-förfrågan + köa meddelande');

function templateVars() {
  const c = state.contact;
  const f = $('#compose');
  let datum = '';
  if (f?.meeting_date.value) {
    datum = new Date(f.meeting_date.value + 'T12:00').toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'long' });
  }
  return {
    förnamn: c.first_name, fornamn: c.first_name, efternamn: c.last_name,
    namn: `${c.first_name} ${c.last_name}`.trim(), företag: c.company, foretag: c.company, titel: c.title,
    mötesdatum: datum, motesdatum: datum, mötestid: f?.meeting_time.value || '', motestid: f?.meeting_time.value || '',
    bokare: state.me.name,
  };
}
function render(text, vars) {
  return String(text || '').replace(/\{([^{}\s]+)\}/g, (m, k) => { const v = vars[k.toLowerCase()]; return v ? v : m; });
}
function applyTemplate() {
  const f = $('#compose');
  const t = state.templates.find((x) => String(x.id) === f.template_id.value);
  const vars = templateVars();
  f.message_text.value = t ? render(t.body, vars) : '';
  f.invite_note.value = t ? render(t.invite_note, vars) : '';
  state.dirty = false;
  updateCounters();
}
function fillPlaceholdersInPlace() {
  const f = $('#compose');
  const vars = templateVars();
  f.message_text.value = render(f.message_text.value, vars);
  f.invite_note.value = render(f.invite_note.value, vars);
  updateCounters();
}
function updateCounters() {
  const f = $('#compose');
  if (!f) return;
  const note = $('[data-for=invite_note]');
  const n = f.invite_note.value.length;
  note.textContent = `${n} / ${state.me.inviteNoteMax}`;
  note.classList.toggle('over', n > state.me.inviteNoteMax);
  $('[data-for=message_text]').textContent = `${f.message_text.value.length} tecken`;
}

async function checkStatus() {
  const label = $('#status-label');
  if (label) label.innerHTML = '<span class="chip neutral">Kontrollerar…</span>';
  try {
    await api(`/contacts/${state.contact.id}/check`, { body: {} });
    const keepDirty = state.dirty;
    const f = $('#compose');
    const saved = f ? { t: f.template_id.value, d: f.meeting_date.value, tm: f.meeting_time.value, m: f.message_text.value, n: f.invite_note.value } : null;
    const { contact, history } = await api('/contacts/' + state.contact.id);
    state.contact = contact; state.history = history;
    renderDetail();
    const nf = $('#compose');
    if (nf && saved) {
      nf.template_id.value = saved.t; nf.meeting_date.value = saved.d; nf.meeting_time.value = saved.tm;
      nf.message_text.value = saved.m; nf.invite_note.value = saved.n; state.dirty = keepDirty; updateCounters();
    }
    search();
  } catch (err) {
    if (label) label.innerHTML = statusBadge(state.contact.connection_status);
    toast(err.message, true);
  }
}

async function submitOutreach(e) {
  e.preventDefault();
  const f = e.target;
  const c = state.contact;
  const msg = f.message_text.value.trim();
  const note = f.invite_note.value.trim();
  if (!msg) return toast('Meddelandet är tomt.', true);
  const leftovers = [...new Set((msg + ' ' + note).match(/\{[^{}\s]+\}/g) || [])];
  if (leftovers.length && !confirm(`Texten innehåller ej ifyllda platshållare: ${leftovers.join(', ')}\n\nSkicka ändå?`)) return;
  const what = c.connection_status === 'connected'
    ? `Skicka meddelandet till ${c.first_name} ${c.last_name} nu?`
    : c.connection_status.startsWith('pending')
      ? `Köa meddelandet till ${c.first_name} ${c.last_name}? Det skickas när ni är connectade.`
      : `Skicka en connect-förfrågan till ${c.first_name} ${c.last_name}? Meddelandet skickas automatiskt när hen accepterat.`;
  if (!confirm(what)) return;

  const btn = $('#send-btn');
  btn.disabled = true; btn.textContent = 'Skickar…';
  const meetingAt = f.meeting_date.value ? `${f.meeting_date.value}${f.meeting_time.value ? 'T' + f.meeting_time.value : ''}` : null;
  try {
    const r = await api('/outreach', { body: {
      contact_id: c.id, template_id: f.template_id.value || null, message_text: msg, invite_note: note, meeting_at: meetingAt,
    } });
    toast({
      message_sent: 'Meddelandet är skickat ✔',
      invite_sent: 'Connect-förfrågan skickad. Meddelandet skickas när personen accepterat.',
      queued: 'Meddelandet är köat och skickas när ni är connectade.',
    }[r.action] || 'Klart');
    state.dirty = false;
    await selectContact(c.id, { autoCheck: false });
    search();
  } catch (err) {
    toast(err.message, true);
    btn.disabled = false; btn.textContent = sendLabel(c.connection_status);
    // Statusen kan ha ändrats – hämta den på nytt.
    const { contact, history } = await api('/contacts/' + c.id).catch(() => ({}));
    if (contact) { state.contact = contact; state.history = history; }
  }
}

async function cancelOutreach(id) {
  if (!confirm('Avbryta det väntande meddelandet? Connect-förfrågan ligger kvar på LinkedIn.')) return;
  try { await api(`/outreach/${id}/cancel`, { body: {} }); toast('Avbrutet'); } catch (err) { toast(err.message, true); }
  if (state.contact) selectContact(state.contact.id, { autoCheck: false });
  if (!$('#tab-log').hidden) loadLog();
}

async function findLinkedin() {
  const box = $('#find-results');
  box.innerHTML = '<p class="muted small">Söker på LinkedIn…</p>';
  try {
    const { profiles } = await api(`/contacts/${state.contact.id}/find-linkedin`, { body: {} });
    if (!profiles.length) { box.innerHTML = '<p class="small">Inga träffar. Klistra in URL:en manuellt i stället.</p>'; return; }
    box.innerHTML = `<p class="small">Välj rätt person:</p><ul class="results">${profiles.map((p, i) => `
      <li data-i="${i}"><div class="who"><div><strong>${esc(p.name)}</strong></div><div class="muted small">${esc(p.job_title)}${p.location ? ' · ' + esc(p.location) : ''}</div></div>
      <a href="${esc(p.profile_url)}" target="_blank" rel="noopener" class="small" onclick="event.stopPropagation()">Visa</a></li>`).join('')}</ul>`;
    $$('li[data-i]', box).forEach((li) => li.addEventListener('click', async () => {
      const p = profiles[Number(li.dataset.i)];
      try {
        await api('/contacts/' + state.contact.id, { method: 'PUT', body: { linkedin_url: p.profile_url } });
        toast('LinkedIn-profil kopplad');
        selectContact(state.contact.id);
        search();
      } catch (err) { toast(err.message, true); }
    }));
  } catch (err) { box.innerHTML = ''; toast(err.message, true); }
}

// ---------------- Konversation på LinkedIn ----------------
async function loadConversation({ older = false } = {}) {
  const id = state.contact.id;
  if (!older) state.convo = { loading: true, messages: [] };
  else state.convo.loadingOlder = true;
  renderConversation();
  try {
    const cursor = older && state.convo.nextCursor ? `?cursor=${encodeURIComponent(state.convo.nextCursor)}` : '';
    const r = await api(`/contacts/${id}/conversation${cursor}`);
    if (state.contact?.id !== id) return; // användaren har bytt person
    const prev = older ? state.convo.messages : [];
    state.convo = { messages: [...prev, ...r.messages], nextCursor: r.nextCursor, total: r.total };
  } catch (err) {
    if (state.contact?.id !== id) return;
    state.convo = { ...(state.convo || {}), loading: false, loadingOlder: false, error: err.message };
  }
  renderConversation();
}

function renderConversation() {
  const box = $('#convo');
  if (!box || !state.convo) return;
  const cv = state.convo;
  if (cv.loading) { box.innerHTML = '<p class="muted small convo-empty">Hämtar meddelanden från LinkedIn…</p>'; return; }
  if (cv.error && !cv.messages.length) { box.innerHTML = `<p class="small convo-empty error">Kunde inte hämta konversationen: ${esc(cv.error)}</p>`; return; }
  if (!cv.messages.length) { box.innerHTML = '<p class="muted small convo-empty">Inga tidigare meddelanden med personen på LinkedIn.</p>'; return; }
  // API:t ger nyast först – visa äldst överst, som i en chatt.
  const msgs = [...cv.messages].reverse();
  let lastDay = '';
  const items = msgs.map((m) => {
    const d = new Date(m.timestamp);
    const day = d.toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    const sep = day !== lastDay ? `<div class="convo-day">${esc(day.charAt(0).toUpperCase() + day.slice(1))}</div>` : '';
    lastDay = day;
    const att = m.attachments.length ? `<div class="att">📎 ${m.attachments.map((a) => esc(a.name || a.type)).join(', ')}</div>` : '';
    const text = m.text ? esc(m.text) : (m.type === 'INVITATION' ? '<em>Connect-förfrågan</em>' : '');
    return `${sep}<div class="msg ${m.isMe ? 'me' : 'them'}"><div class="bubble">${text}${att}</div>
      <div class="meta">${m.isMe ? 'Du' : esc(m.sender)} · ${d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' })}</div></div>`;
  }).join('');
  const older = cv.nextCursor ? `<div class="convo-older"><button id="convo-older" class="link small" ${cv.loadingOlder ? 'disabled' : ''}>${cv.loadingOlder ? 'Hämtar…' : 'Visa äldre meddelanden'}</button></div>` : '';
  box.innerHTML = older + items;
  $('#convo-older')?.addEventListener('click', () => loadConversation({ older: true }));
  if (!cv.loadingOlder && !cv.keepScroll) box.scrollTop = box.scrollHeight;
}

// ---------------- Lägg till / redigera person ----------------
function contactDialog(c, title) {
  return new Promise((resolve) => {
    const d = $('#dialog');
    const f = $('#dialog-form');
    const fld = (name, label, type = 'text') => `<label>${label}<input name="${name}" type="${type}" value="${esc(c[name] || '')}"></label>`;
    f.innerHTML = `<h2>${title}</h2>
      <div class="grid2">${fld('first_name', 'Förnamn')}${fld('last_name', 'Efternamn')}${fld('company', 'Företag')}${fld('title', 'Titel')}</div>
      ${fld('linkedin_url', 'LinkedIn-URL', 'url')}
      <div class="grid2">${fld('email', 'E-post', 'email')}${fld('phone', 'Telefon')}</div>
      <div class="row"><button value="ok" class="primary">Spara</button><button value="cancel" formnovalidate>Avbryt</button></div>`;
    d.onclose = () => resolve(d.returnValue === 'ok' ? Object.fromEntries(new FormData(f)) : null);
    d.returnValue = ''; d.showModal();
  });
}
async function editContact(c) {
  const data = await contactDialog(c, 'Redigera person');
  if (!data) return;
  try {
    await api('/contacts/' + c.id, { method: 'PUT', body: data });
    toast('Sparat');
    state.dirty = false;
    selectContact(c.id);
    search();
  } catch (err) { toast(err.message, true); }
}
$('#add-contact').addEventListener('click', async () => {
  const data = await contactDialog({}, 'Lägg till person');
  if (!data) return;
  try {
    const { contact } = await api('/contacts', { body: data });
    toast('Personen är tillagd');
    await search();
    selectContact(contact.id);
  } catch (err) { toast(err.message, true); }
});
async function deleteContact() {
  const c = state.contact;
  if (!confirm(`Ta bort ${c.first_name} ${c.last_name} och all historik?`)) return;
  await api('/contacts/' + c.id, { method: 'DELETE' });
  state.contact = null; state.selectedId = null; state.dirty = false;
  $('#detail').innerHTML = '<p class="muted empty">Sök och välj en person till vänster.</p>';
  search();
}

// ---------------- Import ----------------
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  // Excel på Windows sparar ofta CSV som Windows-1252 i stället för UTF-8.
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
  $('#import-text').value = text;
});
$('#import-btn').addEventListener('click', async () => {
  const csv = $('#import-text').value;
  if (!csv.trim()) return toast('Välj en fil eller klistra in data först.', true);
  const btn = $('#import-btn');
  btn.disabled = true;
  try {
    const r = await api('/contacts/import', { body: { csv } });
    let html = `<strong>${r.created} nya</strong>, ${r.updated} uppdaterade.`;
    if (r.withoutUrl) html += ` ${r.withoutUrl} saknar LinkedIn-URL.`;
    if (r.unknownHeaders.length) html += `<br><span class="small muted">Ignorerade kolumner: ${esc(r.unknownHeaders.join(', '))}</span>`;
    if (r.skipped.length) html += `<br><span class="small">${r.skipped.map((s) => `Rad ${s.row}: ${esc(s.reason)}`).join('<br>')}</span>`;
    $('#import-result').innerHTML = html;
    loadContactsTable();
    $('#import-text').value = '';
    $('#import-file').value = '';
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});

// ---------------- Användare ----------------
const ROLE_LABEL = { admin: ['Administratör', 'info'], user: ['Användare', 'neutral'] };
async function loadUsers() {
  const { users, fixed, me } = await api('/users');
  const rows = [
    ...fixed.map((u) => ({ ...u, fixed: true })),
    ...users,
  ];
  $('#users-count').textContent = `${rows.length} ${rows.length === 1 ? 'person' : 'personer'} kan logga in.`;
  $('#users-table tbody').innerHTML = rows.map((u) => {
    const [lbl, cls] = ROLE_LABEL[u.role] || [u.role, 'neutral'];
    const [fn, ...rest] = u.name.split(' ');
    const isMe = u.fixed ? me.fixed && me.name === u.name : me.id === u.id;
    return `<tr>
      <td><div class="name">${avatar(fn, rest.join(' '))}${esc(u.name)}${isMe ? ' <span class="muted small">(du)</span>' : ''}</div></td>
      <td><span class="chip ${cls}">${lbl}</span>${u.fixed ? ' <span class="chip neutral">Fast</span>' : ''}</td>
      <td class="muted">${u.fixed ? '–' : u.last_login_at ? fmtDateTime(u.last_login_at) : 'Aldrig'}</td>
      <td class="muted">${u.fixed ? 'Vercel' : `${fmtDateTime(u.created_at)}${u.created_by ? ' av ' + esc(u.created_by) : ''}`}</td>
      <td>${u.fixed ? '' : `<div class="actions"><button data-uedit="${u.id}">Redigera</button>${isMe ? '' : `<button data-udel="${u.id}" class="danger">Ta bort</button>`}</div>`}</td>
    </tr>`;
  }).join('');
  $$('[data-uedit]').forEach((b) => b.addEventListener('click', () => userDialog(users.find((u) => u.id == b.dataset.uedit))));
  $$('[data-udel]').forEach((b) => b.addEventListener('click', async () => {
    const u = users.find((x) => x.id == b.dataset.udel);
    if (!confirm(`Ta bort ${u.name}? Personen loggas ut direkt och kan inte logga in igen.`)) return;
    try { await api('/users/' + u.id, { method: 'DELETE' }); toast('Användaren är borttagen'); } catch (err) { toast(err.message, true); }
    loadUsers();
  }));
}

function userDialog(u) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !u;
  u = u || { name: '', role: 'user' };
  f.innerHTML = `<h2>${isNew ? 'Ny användare' : 'Redigera ' + esc(u.name)}</h2>
    <label>Namn (används vid inloggning) <input name="name" required maxlength="80" value="${esc(u.name)}" autocomplete="off"></label>
    <label>${isNew ? 'Lösenord' : 'Nytt lösenord (lämna tomt för att behålla)'}
      <input name="password" type="text" minlength="8" ${isNew ? 'required' : ''} autocomplete="new-password" placeholder="Minst 8 tecken"></label>
    <div class="row" style="margin-top:0"><button type="button" id="gen-pw" class="link small">Skapa ett lösenord åt mig</button></div>
    <label>Roll <select name="role">
      <option value="user" ${u.role === 'user' ? 'selected' : ''}>Användare – kan importera, söka och skicka</option>
      <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Administratör – kan även hantera användare</option>
    </select></label>
    <p class="small muted">Ge personen namnet och lösenordet. Hen kan sedan byta lösenord själv via <em>Byt lösenord</em> i menyn.</p>
    <div class="row"><button value="ok" class="primary">${isNew ? 'Lägg till' : 'Spara'}</button><button value="cancel" formnovalidate>Avbryt</button></div>`;
  $('#gen-pw').addEventListener('click', () => {
    const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const rnd = crypto.getRandomValues(new Uint32Array(12));
    f.password.value = Array.from(rnd, (n) => chars[n % chars.length]).join('');
  });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const body = Object.fromEntries(new FormData(f));
    if (!isNew && !body.password) delete body.password;
    try {
      await api('/users' + (isNew ? '' : '/' + u.id), { method: isNew ? 'POST' : 'PUT', body });
      toast(isNew ? `${body.name} kan nu logga in` : 'Sparat');
    } catch (err) { toast(err.message, true); }
    loadUsers();
  };
  d.returnValue = ''; d.showModal();
}
$('#new-user').addEventListener('click', () => userDialog(null));

$('#change-password').addEventListener('click', () => {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>Byt lösenord</h2>
    <label>Nuvarande lösenord <input name="current" type="password" required autocomplete="current-password"></label>
    <label>Nytt lösenord <input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="Minst 8 tecken"></label>
    <label>Upprepa nytt lösenord <input name="again" type="password" required minlength="8" autocomplete="new-password"></label>
    <div class="row"><button value="ok" class="primary">Byt lösenord</button><button value="cancel" formnovalidate>Avbryt</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const b = Object.fromEntries(new FormData(f));
    if (b.password !== b.again) return toast('De nya lösenorden matchar inte.', true);
    try { await api('/me/password', { body: { current: b.current, password: b.password } }); toast('Lösenordet är bytt'); } catch (err) { toast(err.message, true); }
  };
  d.returnValue = ''; d.showModal();
});

// ---------------- Kontakter (tabell) ----------------
let contactsTimer;
$('#contacts-search').addEventListener('input', () => { clearTimeout(contactsTimer); contactsTimer = setTimeout(loadContactsTable, 200); });
$('#contacts-status').addEventListener('change', loadContactsTable);
$('#toggle-import').addEventListener('click', () => { $('#import-panel').hidden = !$('#import-panel').hidden; });
async function loadContactsTable() {
  const q = $('#contacts-search').value.trim();
  const status = $('#contacts-status').value;
  const { contacts, total } = await api(`/contacts?limit=500&q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}`);
  $('#contacts-count').textContent = `${total} ${total === 1 ? 'kontakt' : 'kontakter'}` + (q || status ? ` · ${contacts.length} visas` : '');
  $('#contacts-table tbody').innerHTML = contacts.map((c) => `
    <tr class="clickable" data-id="${c.id}">
      <td><div class="name">${avatar(c.first_name, c.last_name)}${esc(c.first_name)} ${esc(c.last_name)}</div></td>
      <td>${esc(c.company)}</td>
      <td>${c.linkedin_url ? statusBadge(c.connection_status) : '<span class="chip neutral">Saknar LinkedIn</span>'}</td>
      <td class="muted">${esc(c.title)}</td>
    </tr>`).join('') || `<tr><td colspan="4" class="empty-row">${total ? 'Inga träffar.' : 'Inga kontakter ännu – klicka på Importera ringlista.'}</td></tr>`;
}
$('#contacts-table').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  switchTab('send');
  selectContact(Number(tr.dataset.id));
});

// ---------------- Mallar ----------------
async function loadTemplates() { state.templates = (await api('/templates')).templates; }
function renderTemplateList() {
  $('#template-list').innerHTML = state.templates.map((t) => `
    <div class="template">
      <div class="t-head"><span class="sq c-purple">M</span>${esc(t.name)}</div>
      <pre>${esc(t.body)}</pre>
      ${t.invite_note ? `<div class="note"><strong>Notis till connect-förfrågan:</strong> ${esc(t.invite_note)}</div>` : ''}
      <div class="actions"><button data-edit="${t.id}">Redigera</button><button data-del="${t.id}" class="danger">Ta bort</button></div>
    </div>`).join('') || '<p class="muted">Inga mallar ännu.</p>';
  $$('[data-edit]').forEach((b) => b.addEventListener('click', () => editTemplate(state.templates.find((t) => t.id == b.dataset.edit))));
  $$('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Ta bort mallen?')) return;
    await api('/templates/' + b.dataset.del, { method: 'DELETE' });
    await loadTemplates(); renderTemplateList();
  }));
}
function editTemplate(t) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  t = t || { name: '', body: '', invite_note: '' };
  f.innerHTML = `<h2>${t.id ? 'Redigera mall' : 'Ny mall'}</h2>
    <label>Namn <input name="name" required value="${esc(t.name)}"></label>
    <label>Meddelande <textarea name="body" rows="9" required>${esc(t.body)}</textarea></label>
    <label>Notis till connect-förfrågan (valfri, max ${state.me.inviteNoteMax} tecken efter att platshållarna fyllts i)
      <textarea name="invite_note" rows="3">${esc(t.invite_note)}</textarea></label>
    <p class="small muted">Platshållare: {förnamn} {efternamn} {namn} {företag} {titel} {mötesdatum} {mötestid} {bokare}</p>
    <div class="row"><button value="ok" class="primary">Spara</button><button value="cancel" formnovalidate>Avbryt</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const body = Object.fromEntries(new FormData(f));
    try {
      await api('/templates' + (t.id ? '/' + t.id : ''), { method: t.id ? 'PUT' : 'POST', body });
      await loadTemplates(); renderTemplateList(); toast('Mallen sparad');
    } catch (err) { toast(err.message, true); }
  };
  d.returnValue = ''; d.showModal();
}
$('#new-template').addEventListener('click', () => editTemplate(null));

// ---------------- Logg ----------------
function renderWebhookStatus() {
  const w = state.me.webhook;
  $('#webhook-status').innerHTML = w
    ? `<span class="chip ok">Aktiv</span> LinkedIn meddelar appen direkt när någon accepterar (sedan ${fmtDateTime(w.since)}). <button id="webhook-btn" class="link small">Koppla om</button>`
    : `<span class="chip warn">Inte aktiverad</span> Meddelanden skickas då bara vid den dagliga kontrollen eller när du klickar på knappen. <button id="webhook-btn" class="primary small">Aktivera</button>`;
  $('#webhook-btn').addEventListener('click', async (e) => {
    if (w && !confirm('Registrera webhooken på nytt hos LinkupAPI?')) return;
    e.target.disabled = true;
    try {
      await api('/settings/webhook', { body: {} });
      state.me = await api('/me');
      toast('Automatisk uppföljning aktiverad');
    } catch (err) { toast(err.message, true); }
    renderWebhookStatus();
  });
}

async function loadLog() {
  renderWebhookStatus();
  const { outreach } = await api('/outreach');
  $('#log-table tbody').innerHTML = outreach.map((o) => {
    const [lbl, cls] = OUTREACH_STATUS[o.status] || [o.status, 'neutral'];
    return `<tr>
      <td>${fmtDateTime(o.created_at)}</td>
      <td><div class="name">${avatar(o.first_name, o.last_name)}<div>${esc(o.first_name)} ${esc(o.last_name)}<div class="muted small">${esc(o.company)}</div></div></div></td>
      <td><span class="chip ${cls}">${lbl}</span>${o.sent_at ? `<div class="small muted">${fmtDateTime(o.sent_at)}</div>` : ''}${o.error ? `<div class="small muted">${esc(o.error)}</div>` : ''}</td>
      <td>${esc(o.created_by)}</td>
      <td class="msg">${esc(o.message_text.length > 160 ? o.message_text.slice(0, 160) + '…' : o.message_text)}</td>
      <td>${o.status === 'waiting_for_accept' ? `<button data-cancel="${o.id}" class="danger small">Avbryt</button>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="empty-row">Inga utskick ännu.</td></tr>';
  $$('#log-table [data-cancel]').forEach((b) => b.addEventListener('click', () => cancelOutreach(b.dataset.cancel)));
}
$('#process-now').addEventListener('click', async () => {
  const btn = $('#process-now');
  btn.disabled = true;
  try {
    const r = await api('/outreach/process', { body: {} });
    toast(`${r.checked} kontrollerade, ${r.sent} meddelanden skickade${r.errors ? `, ${r.errors} fel` : ''}`);
    loadLog();
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});

window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });

// ---------------- Start ----------------
(async () => {
  try { state.me = await api('/me'); enterApp(); } catch { showLogin(); }
})();
