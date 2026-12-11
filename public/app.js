'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = { me: null, templates: [], selectedId: null, contact: null, dirty: false };

const STATUS = {
  connected: { label: 'Connected', cls: 'ok', explain: "You're connected on LinkedIn. The message is sent right away." },
  pending_sent: { label: 'Invite sent', cls: 'info', explain: 'A connection request is already waiting for a reply. The message is queued and sent automatically once the person accepts.' },
  pending_received: { label: 'Invited you', cls: 'warn', explain: 'This person has sent you a connection request. Accept it on LinkedIn – the message is queued and sent automatically once you are connected.' },
  not_connected: { label: 'Not connected', cls: 'bad', explain: "You're not connected. A connection request is sent first, and the message is sent automatically once the person accepts." },
  unknown: { label: 'Unknown status', cls: 'neutral', explain: "The status hasn't been checked. It is checked automatically before anything is sent." },
};
const OUTREACH_STATUS = {
  sent: ['Sent', 'ok'],
  waiting_for_accept: ['Waiting for accept', 'info'],
  failed: ['Failed', 'bad'],
  expired: ['Not accepted in time', 'warn'],
  cancelled: ['Cancelled', 'neutral'],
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
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Please log in again.'); }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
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
  return d.toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

// ---------------- Login ----------------
const VIEWS = ['#login-view', '#chooser-view', '#v2-view', '#v3-view', '#app-view'];
function showOnly(sel) { VIEWS.forEach((v) => ($(v).hidden = v !== sel)); }
function showLogin() { showOnly('#login-view'); }

// Vald version sparas för fliken så att en omladdning inte visar valet igen.
const VERSION_KEY = 'pd_version';
const getVersion = () => { try { return sessionStorage.getItem(VERSION_KEY); } catch { return null; } };
const setVersion = (v) => { try { v ? sessionStorage.setItem(VERSION_KEY, v) : sessionStorage.removeItem(VERSION_KEY); } catch { /* ignoreras */ } };

/** Efter inloggning: administratörer väljer version, användare går direkt till Version 3. */
function enterApp() {
  const v = getVersion();
  if (state.me.role !== 'admin') return v === 'v1' ? showApp() : showV3();
  if (v === 'v1') return showApp();
  if (v === 'v2') return showV2();
  if (v === 'v3') return showV3();
  showChooser();
}
function showChooser() {
  setVersion(null);
  $('.chooser-name').textContent = state.me.name.split(' ')[0];
  $$('.admin-only').forEach((el) => (el.hidden = state.me.role !== 'admin'));
  showOnly('#chooser-view');
}
function showV2() {
  if (state.me.role !== 'admin') return showV3();
  restoreV3Pages();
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
  if (tab === 'settings') { loadSettings(); loadAiSettings(); }
  if (tab === 'context') loadContext();
  if (tab === 'prospects') openProspects();
}
$$('[data-v2tab]').forEach((b) => b.addEventListener('click', () => switchV2Tab(b.dataset.v2tab)));

const LI_STATUS = {
  connected: ['Connected', 'ok'],
  checkpoint_required: ['Awaiting verification', 'warn'],
  disconnected: ['Disconnected', 'bad'],
};
const PLATFORM = { linkedin: 'LinkedIn', email: 'Email', whatsapp: 'WhatsApp', imessage: 'iMessage' };
async function loadLinkedinAccounts() {
  const body = $('#li-table tbody');
  body.innerHTML = '<tr><td colspan="7" class="empty-row">Fetching accounts from LinkupAPI…</td></tr>';
  try {
    const { accounts, total, activeAccountId } = await api('/v2/linkedin/accounts');
    const connected = accounts.filter((a) => a.status === 'connected').length;
    $('#li-count').textContent = `${total} ${total === 1 ? 'account' : 'accounts'} linked to LinkupAPI · ${connected} connected`;
    body.innerHTML = accounts.map((a) => {
      const [lbl, cls] = LI_STATUS[a.status] || [a.status, 'neutral'];
      const used = a.id === activeAccountId;
      const seats = [a.salesNav && 'Sales Navigator', a.recruiter && 'Recruiter'].filter(Boolean);
      return `<tr>
        <td><div class="name">${avatar(a.name, '')}<div>${esc(a.name || '(unnamed)')}${used ? ' <span class="chip info">Used by Meeting booked</span>' : ''}<div class="muted small">${esc(a.id)}</div></div></div></td>
        <td>${esc(PLATFORM[a.platform] || a.platform)}</td>
        <td><span class="chip ${cls}">${lbl}</span>${a.status === 'checkpoint_required' && a.checkpointType ? `<div class="muted small">via ${esc(a.checkpointType)}</div>` : ''}</td>
        <td>${esc(a.country)}</td>
        <td>${seats.length ? seats.map((s) => `<span class="chip neutral">${s}</span>`).join(' ') : '<span class="muted">–</span>'}</td>
        <td class="muted">${a.createdAt ? fmtDateTime(a.createdAt) : '–'}</td>
        <td class="muted">${a.updatedAt ? fmtDateTime(a.updatedAt) : '–'}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="empty-row">No accounts are linked to LinkupAPI.</td></tr>';
  } catch (err) {
    $('#li-count').textContent = 'Accounts connected to LinkupAPI.';
    body.innerHTML = `<tr><td colspan="7" class="empty-row error">Couldn't fetch the accounts: ${esc(err.message)}</td></tr>`;
  }
}
$('#li-refresh').addEventListener('click', loadLinkedinAccounts);

// ---------------- Version 2: New Contacts (timeline of new connections and activity) ----------------
const nc = { syncing: false };
const KIND_LABEL = { new_contact: 'New connection', post: 'Post', reshare: 'Reshare', comment: 'Comment', reaction: 'Reaction', activity: 'Activity' };
const KIND_CLASS = { new_contact: 'ok', post: 'info', reshare: 'neutral', comment: 'warn', reaction: 'neutral', activity: 'neutral' };
// '%' marks where the object ("Anna's post") goes; without it the object follows the verb.
const REACTION_LABEL = { LIKE: 'likes', CELEBRATE: 'celebrates', PRAISE: 'celebrates', SUPPORT: 'supports', APPRECIATION: 'supports', LOVE: 'loves', EMPATHY: 'loves', INSIGHTFUL: 'finds % insightful', INTEREST: 'finds % insightful', FUNNY: 'finds % funny', ENTERTAINMENT: 'finds % funny' };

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
    $('#nc-timeline').innerHTML = `<div class="tl-empty error">Couldn't fetch the timeline: ${esc(err.message)}</div>`;
  }
}
function renderNcAccounts(accounts) {
  const sel = $('#nc-account');
  const cur = sel.value;
  sel.innerHTML = '<option value="">All accounts</option>' + accounts.map((a) => `<option value="${esc(a.account_id)}">${esc(a.account_name || a.account_id)}</option>`).join('');
  sel.value = accounts.some((a) => a.account_id === cur) ? cur : '';
  const last = accounts.map((a) => a.last_sync_at).filter(Boolean).sort().pop();
  const total = accounts.reduce((n, a) => n + a.new_count, 0);
  $('#nc-sub').textContent = accounts.length
    ? `${total} ${total === 1 ? 'new connection' : 'new connections'} on ${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'} · ${nc.watchedCount || 0} watched${last ? ` · last checked ${fmtDateTime(last)}` : ''}`
    : 'New connections and their activity on the connected LinkedIn accounts.';
  const errors = accounts.filter((a) => a.last_error || a.feed_error);
  const fresh = accounts.filter((a) => a.baseline_at && !a.new_count && Date.now() - toDate(a.baseline_at) < 86400e3);
  const notes = [
    ...errors.map((a) => `<div><span class="chip bad">Error</span> ${esc(a.account_name || a.account_id)}: ${esc(a.last_error || a.feed_error)}</div>`),
    fresh.length ? `<div>Baseline saved for ${fresh.map((a) => esc(a.account_name || a.account_id)).join(', ')} (${fresh.reduce((n, a) => n + a.baseline_count, 0)} existing connections). Connections added from now on will appear in the timeline.</div>` : '',
    !nc.watchedCount ? '<div>Tip: <strong>watch</strong> contacts to also see their comments and reactions – click <em>Watch</em> in the timeline or go to <em>Watched</em>.</div>' : '',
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
  const who = tlLink(it.actor_profile_url, `<strong>${esc(it.actor_name || 'Unknown')}</strong>`);
  const author = it.post_author_name ? `${esc(it.post_author_name)}'s post` : 'a post';
  switch (it.kind) {
    case 'new_contact': return `${who} is a new connection of ${esc(it.account_name || it.account_id)}`;
    case 'post': return `${who} posted`;
    case 'reshare': return `${who} reshared ${author}`;
    case 'comment': return `${who} commented on ${author}`;
    case 'reaction': {
      const verb = REACTION_LABEL[it.reaction_type] || 'reacted to';
      const obj = it.header === 'comment' ? 'a comment on ' + author : author;
      return `${who} ${verb.includes('%') ? verb.replace('%', obj) : verb + ' ' + obj}`;
    }
    default: return `${who} ${esc(it.header || 'was active')}`;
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
    box.innerHTML = `<div class="tl-empty">${accounts.length ? 'Nothing here yet. New connections and activity show up as they are detected.' : 'Click <strong>Fetch new</strong> to start watching the connected LinkedIn accounts.'}</div>`;
    return;
  }
  const today = new Date().toDateString();
  const yesterday = new Date(Date.now() - 86400e3).toDateString();
  const groups = [];
  for (const it of items) {
    const d = toDate(it.at);
    const key = d.toDateString();
    const label = key === today ? 'Today' : key === yesterday ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    if (!groups.length || groups.at(-1).key !== key) groups.push({ key, label, items: [] });
    groups.at(-1).items.push(it);
  }
  box.innerHTML = groups.map((g) => `<div class="tl-day">${esc(g.label)}</div><div class="tl-list">${g.items.map((it) => {
    const d = toDate(it.at);
    const time = it.approx ? 'approx.' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const src = it.kind === 'new_contact'
      ? (it.source === 'webhook' ? '<span class="chip ok">Accepted request</span>' : '')
      : it.source === 'feed' ? `<span class="chip neutral">In feed · ${esc(it.account_name || '')}</span>` : '<span class="chip neutral">Watched contact</span>';
    const watchBtn = it.actor_profile_url && /\/in\//.test(it.actor_profile_url)
      ? (it.watched ? '<span class="chip info">Watching</span>' : `<button class="link small" data-watch="${esc(it.actor_profile_url)}" data-wname="${esc(it.actor_name || '')}" data-whead="${esc(it.actor_headline || '')}" data-wpic="${esc(it.actor_picture || '')}">Watch</button>`)
      : '';
    const open = it.post_url ? tlLink(it.post_url, 'View on LinkedIn') : '';
    return `<div class="tl-item k-${esc(it.kind)} ${it.source === 'webhook' ? 'webhook' : ''}">
      ${tlPicture(it)}
      <div class="tl-body">
        <div class="tl-head">${tlHeadline(it)}</div>
        ${tlBody(it)}
        <div class="tl-meta"><span class="chip ${KIND_CLASS[it.kind] || 'neutral'}">${KIND_LABEL[it.kind] || it.kind}</span>${src}${open ? `<span class="small">${open}</span>` : ''}${watchBtn}</div>
      </div>
      <div class="tl-time" title="${it.approx ? 'Approximate time – LinkedIn only gives the number of days ago' : it.kind === 'new_contact' ? 'When the connection was detected' : ''}">${time}</div>
    </div>`;
  }).join('')}</div>`).join('');
  $$('[data-watch]', box).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api('/v2/watched', { body: { profile_url: b.dataset.watch, name: b.dataset.wname, headline: b.dataset.whead, picture: b.dataset.wpic } });
      toast(`Now watching ${b.dataset.wname || 'the contact'} – activity will be fetched shortly`);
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
      nc.progress = `Fetching activity for watched contacts … ${r.remaining} left`;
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
  btn.disabled = true; btn.textContent = 'Fetching…';
  try {
    const { results, feeds, watched } = await api('/v2/new-contacts/sync', { body: { ifStale: auto } });
    const added = results.reduce((n, r) => n + (r.added || 0), 0);
    const acts = (feeds || []).reduce((n, r) => n + (r.added || 0), 0) + (watched?.added || 0);
    const failed = results.filter((r) => r.error);
    if (!auto || added || acts) {
      const msg = failed.length ? `Error for ${failed.length} ${failed.length === 1 ? 'account' : 'accounts'}: ${failed[0].error}`
        : [added ? `${added} ${added === 1 ? 'new connection' : 'new connections'}` : '', acts ? `${acts} ${acts === 1 ? 'new activity' : 'new activities'}` : ''].filter(Boolean).join(' and ') || 'Nothing new';
      toast(msg, !!failed.length);
    }
    await loadNewContacts();
    if (watched && watched.remaining && watched.scanned) scanWatchedLoop();
  } catch (err) {
    if (!auto) toast(err.message, true);
  }
  btn.disabled = false; btn.textContent = 'Fetch new';
  nc.syncing = false;
}
$('#nc-sync').addEventListener('click', () => syncNewContacts());
$('#nc-account').addEventListener('change', loadNewContacts);
$('#nc-kind').addEventListener('change', loadNewContacts);

// ---------------- Version 2: Company match ----------------
const fm = { open: null, filter: '' };
const FM_STATUS = { done: ['Done', 'ok'], processing: ['Searching…', 'info'], pending: ['Pending', 'neutral'], error: ['Error', 'bad'] };
const FM_METHOD = { linkedin_url: 'Matched by LinkedIn URL', domain: 'Verified against the domain', name: 'Name match on LinkedIn', company_name: 'Searched by company name', none: "Company couldn't be identified" };
// Without a name, use the domain or the readable part of the LinkedIn URL (".../company/acme-inc" -> "acme-inc").
const fmName = (l) => l.resolved_name || l.company_name || l.domain
  || ((l.company_url || l.linkedin_url || '').match(/\/(?:company|school|showcase)\/([^/?#]+)/) || [])[1] || 'Unknown company';

function avatarStack(names, total) {
  const shown = names.slice(0, 3).map((n) => { const [fn, ...rest] = String(n || '?').split(' '); return avatar(fn, rest.join(' ')); }).join('');
  const more = total > 3 ? `<span class="avatar more">+${total - 3}</span>` : '';
  return `<span class="avatar-stack">${shown}${more}</span>`;
}

async function loadCompanies() {
  try {
    const { lookups } = await api('/v2/companies');
    fm.lookups = lookups;
    if (fm.open && !lookups.some((l) => l.id === fm.open)) fm.open = null;
    $('#fm-list').innerHTML = lookups.map((l) => {
      const [lbl, cls] = FM_STATUS[l.status] || [l.status, 'neutral'];
      const name = fmName(l);
      const people = l.people_count ?? l.match_count;
      const right = l.status === 'done'
        ? (people ? `${avatarStack(l.preview || [], people)}<span class="fm-count">${people}</span>` : '<span class="muted small">No connections</span>')
        : `<span class="chip ${cls}">${lbl}</span>`;
      return `<button type="button" class="fm-item ${fm.open === l.id ? 'active' : ''}" data-fm="${l.id}">
        <span class="sq c-teal">${esc(name.slice(0, 2).toUpperCase())}</span>
        <span class="fm-item-body">
          <span class="fm-item-name">${esc(name)}</span>
          <span class="fm-item-meta">${[l.domain ? esc(l.domain) : '', fmtDateTime(l.last_received_at || l.received_at), l.source === 'webhook' ? 'Webhook' : 'Manual'].filter(Boolean).join(' · ')}</span>
          ${l.latest_signal ? `<span class="fm-item-signal">⚡ ${esc(l.latest_signal)}</span>` : ''}
        </span>
        <span class="fm-item-right">${right}</span>
      </button>`;
    }).join('') || '<div class="tl-empty">No companies received yet. Send one to the webhook URL (see Settings) or search above.</div>';
    $$('#fm-list [data-fm]').forEach((b) => b.addEventListener('click', () => { fm.open = Number(b.dataset.fm); fm.filter = ''; loadCompanies(); }));
    if (!fm.open && lookups.length && window.innerWidth > 900) fm.open = lookups[0].id, $(`#fm-list [data-fm="${fm.open}"]`)?.classList.add('active');
    if (fm.open) renderCompanyDetail(fm.open);
    else $('#fm-panel').innerHTML = '<p class="muted empty">Select a company to see who you know there.</p>';
  } catch (err) {
    $('#fm-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`;
  }
}

async function renderCompanyDetail(id) {
  const panel = $('#fm-panel');
  try {
    const { lookup: l, matches, signals = [] } = await api('/v2/companies/' + id);
    if (fm.open !== id) return;
    // Samma person kan vara kontakt till flera konton: visa personen en gång med alla konton.
    const people = new Map();
    for (const m of matches) {
      const key = (m.profile_url || m.name || '').toLowerCase();
      if (!people.has(key)) people.set(key, { ...m, accounts: [] });
      people.get(key).accounts.push(m.account_name || m.account_id);
    }
    const list = [...people.values()].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    const accounts = new Set(matches.map((m) => m.account_id));
    const li = l.company_url || l.linkedin_url;
    const [lbl, cls] = FM_STATUS[l.status] || [l.status, 'neutral'];
    const q = fm.filter.toLowerCase();
    const shown = q ? list.filter((p) => `${p.name} ${p.headline} ${p.location}`.toLowerCase().includes(q)) : list;
    panel.innerHTML = `
      <div class="fm-head">
        <span class="sq c-teal big">${esc(fmName(l).slice(0, 2).toUpperCase())}</span>
        <div class="fm-head-body">
          <h2>${esc(fmName(l))}</h2>
          <div class="muted small">${[l.domain ? esc(l.domain) : '', li ? tlLink(li, 'LinkedIn page') : ''].filter(Boolean).join(' · ')}</div>
          <div class="fm-tags">
            <span class="chip ${cls}">${lbl}</span>
            ${l.match_method && l.status === 'done' ? `<span class="chip neutral">${FM_METHOD[l.match_method] || l.match_method}</span>` : ''}
            <span class="chip neutral">${l.source === 'webhook' ? 'Webhook' : 'Manual · ' + esc(l.received_by)}</span>
            ${l.received_count > 1 ? `<span class="chip neutral">Received ${l.received_count} times</span>` : ''}
          </div>
        </div>
      </div>
      ${l.error ? `<div class="notice small"><span class="chip bad">Error</span> ${esc(l.error)}</div>` : ''}
      ${signals.length ? `<div class="fm-signal">
        <div class="fm-signal-head">Signal – why reach out <span>${fmtDateTime(signals[0].received_at)}${signals[0].source === 'manual' ? ' · ' + esc(signals[0].received_by) : ' · Webhook'}</span></div>
        <div class="fm-signal-text">${esc(signals[0].text)}</div>
        ${signals.length > 1 ? `<details><summary>${signals.length - 1} earlier ${signals.length - 1 === 1 ? 'signal' : 'signals'}</summary>${signals.slice(1).map((s) => `<div class="fm-signal-old">
          <div class="meta">${fmtDateTime(s.received_at)}${s.source === 'manual' ? ' · ' + esc(s.received_by) : ' · Webhook'}</div><div class="fm-signal-text">${esc(s.text)}</div></div>`).join('')}</details>` : ''}
        <details class="fm-signal-add"><summary>Add a signal</summary><textarea id="fm-signal-new" rows="3" placeholder="What happened and why is it relevant now?"></textarea><div class="row"><button type="button" id="fm-signal-save" class="primary small">Save signal</button></div></details>
      </div>` : `<details class="fm-signal-empty"><summary class="muted">No signal received – add one</summary><textarea id="fm-signal-new" rows="3" placeholder="What happened and why is it relevant now?"></textarea><div class="row"><button type="button" id="fm-signal-save" class="primary small">Save signal</button></div></details>`}
      <div class="fm-summary">
        <div><strong>${list.length}</strong><span>${list.length === 1 ? 'person' : 'people'} you know</span></div>
        <div><strong>${accounts.size}</strong><span>${accounts.size === 1 ? 'account' : 'accounts'} connected</span></div>
        <div><strong>${l.processed_at ? fmtDateTime(l.processed_at) : '–'}</strong><span>last searched</span></div>
      </div>
      ${list.length > 6 ? `<input type="search" id="fm-filter" class="fm-filter" placeholder="Filter people…" value="${esc(fm.filter)}">` : ''}
      <ul class="fm-people-list">${shown.map((p) => {
        const [fn, ...rest] = (p.name || '?').split(' ');
        const pic = p.profile_picture ? `<img class="tl-pic" src="${esc(p.profile_picture)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'tl-pic'}))">` : avatar(fn, rest.join(' '), 'lg');
        return `<li>
          ${pic}
          <div class="fm-p-body">
            <div class="fm-p-name">${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</div>
            <div class="fm-p-title">${esc(p.headline || '')}</div>
            <div class="fm-p-meta">${p.location ? `<span>📍 ${esc(p.location)}</span>` : ''}${p.accounts.map((a) => `<span class="chip info">Connected to ${esc(a)}</span>`).join('')}</div>
          </div>
          ${p.profile_url ? `<a class="fm-p-open" href="${esc(p.profile_url)}" target="_blank" rel="noopener" title="Open on LinkedIn">↗</a>` : ''}
        </li>`;
      }).join('')}</ul>
      ${!list.length ? `<p class="muted fm-none">${l.status === 'done' ? 'None of the connected LinkedIn accounts currently has a first-degree connection working at this company.' : l.status === 'error' ? 'The search failed – try searching again.' : 'Searching…'}</p>` : ''}
      ${q && !shown.length ? '<p class="muted fm-none">No people match the filter.</p>' : ''}
      <div class="fm-actions"><button type="button" id="fm-rerun">Search again</button><button type="button" id="fm-del" class="danger">Delete</button></div>`;
    $('#fm-filter')?.addEventListener('input', (e) => {
      fm.filter = e.target.value;
      const pos = e.target.selectionStart;
      renderCompanyDetail(id).then(() => { const f = $('#fm-filter'); if (f) { f.focus(); f.setSelectionRange(pos, pos); } });
    });
    $('#fm-signal-save')?.addEventListener('click', async (e) => {
      const text = $('#fm-signal-new').value.trim();
      if (!text) return toast('Write the signal first.', true);
      e.target.disabled = true;
      try { await api(`/v2/companies/${id}/signals`, { body: { text } }); toast('Signal saved'); } catch (err) { toast(err.message, true); }
      loadCompanies();
    });
    $('#fm-rerun').addEventListener('click', async (e) => {
      e.target.disabled = true; e.target.textContent = 'Searching…';
      try { const r = await api(`/v2/companies/${id}/rerun`, { body: {} }); toast(`${r.matches.length} ${r.matches.length === 1 ? 'connection' : 'connections'} found`); } catch (err) { toast(err.message, true); }
      loadCompanies();
    });
    $('#fm-del').addEventListener('click', async () => {
      if (!confirm(`Delete ${fmName(l)} and its results?`)) return;
      try { await api('/v2/companies/' + id, { method: 'DELETE' }); fm.open = null; } catch (err) { toast(err.message, true); }
      loadCompanies();
    });
  } catch (err) { panel.innerHTML = `<p class="small error">${esc(err.message)}</p>`; }
}

$('#fm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const body = { company_name: fd.get('company_name'), domain: fd.get('domain'), linkedin_url: fd.get('linkedin_url'), signal: fd.get('signal'), force: fd.get('force') === 'on' };
  const btn = $('#fm-search');
  btn.disabled = true; btn.textContent = 'Searching…';
  try {
    const r = await api('/v2/companies', { body });
    fm.open = r.lookup.id;
    const n = r.matches.length;
    toast(r.reused ? `Saved result from ${fmtDateTime(r.lookup.processed_at)}` : `${n} ${n === 1 ? 'connection' : 'connections'} found`);
    e.target.reset();
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Find contacts';
  loadCompanies();
});
$$('[data-goto-settings]').forEach((b) => b.addEventListener('click', () => goPage('settings')));

// ---------------- Version 2: AI settings ----------------
async function loadAiSettings() {
  try {
    const c = await api('/v2/ai');
    const status = (p) => p.configured ? `<span class="chip ok">Connected · ${esc(p.masked)}</span>` : p.unreadable ? '<span class="chip warn">Re-enter the key</span>' : '<span class="chip neutral">Not connected</span>';
    $('#ai-claude-status').innerHTML = status(c.claude);
    $('#ai-openai-status').innerHTML = status(c.openai);
    $('#ai-claude-model').textContent = `Model: ${c.claude.model}`;
    $('#ai-claude-workspace').value = c.claude.workspaceId || '';
    $('#ai-openai-model').value = c.openai.model || '';
    $('#ai-language').value = c.language;
  } catch (err) { toast(err.message, true); }
}
$$('[data-ai-save]').forEach((b) => b.addEventListener('click', async () => {
  const p = b.dataset.aiSave;
  const body = p === 'claude' ? { anthropicWorkspace: $('#ai-claude-workspace').value } : { openaiModel: $('#ai-openai-model').value };
  if (p === 'chatgpt' && $('#ai-openai-key').value.trim()) body.openaiKey = $('#ai-openai-key').value;
  if (p === 'claude' && $('#ai-claude-key').value.trim()) body.anthropicKey = $('#ai-claude-key').value;
  try { await api('/v2/ai', { method: 'PUT', body }); $('#ai-claude-key').value = ''; $('#ai-openai-key').value = ''; toast('Saved'); } catch (err) { toast(err.message, true); }
  loadAiSettings();
}));
$$('[data-ai-remove]').forEach((b) => b.addEventListener('click', async () => {
  const p = b.dataset.aiRemove;
  if (!confirm(`Remove the ${p === 'claude' ? 'Claude' : 'ChatGPT'} API key?`)) return;
  try { await api('/v2/ai', { method: 'PUT', body: p === 'claude' ? { anthropicKey: '' } : { openaiKey: '' } }); toast('Removed'); } catch (err) { toast(err.message, true); }
  loadAiSettings();
}));
$$('[data-ai-test]').forEach((b) => b.addEventListener('click', async () => {
  b.disabled = true; b.textContent = 'Testing…';
  try { const r = await api('/v2/ai/test', { body: { provider: b.dataset.aiTest } }); toast(r.ok ? `Works – answered by ${r.model}` : `Failed: ${r.error}`, !r.ok); } catch (err) { toast(err.message, true); }
  b.disabled = false; b.textContent = 'Test';
}));
$('#ai-language').addEventListener('change', async (e) => {
  try { await api('/v2/ai', { method: 'PUT', body: { language: e.target.value } }); toast('Saved'); } catch (err) { toast(err.message, true); }
});

// ---------------- Version 2: Context ----------------
const cx = { editing: null, expanded: new Set() };
/** Small, safe markdown renderer: the text is escaped first, then a few markdown patterns are turned into HTML. */
function mdToHtml(md) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  let list = null, inCode = false, code = [];
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(md || '').split('\n')) {
    if (/^```/.test(line)) { if (inCode) { out.push(`<pre>${esc(code.join('\n'))}</pre>`); code = []; inCode = false; } else { closeList(); inCode = true; } continue; }
    if (inCode) { code.push(line); continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { closeList(); const n = Math.min(m[1].length, 3); out.push(`<h${n}>${inline(m[2])}</h${n}>`); }
    else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^>\s?(.*)$/))) { closeList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); }
    else if (/^\s*(---|\*\*\*)\s*$/.test(line)) { closeList(); out.push('<hr>'); }
    else if (!line.trim()) { closeList(); }
    else { closeList(); out.push(`<p>${inline(line)}</p>`); }
  }
  if (inCode) out.push(`<pre>${esc(code.join('\n'))}</pre>`);
  closeList();
  return out.join('');
}
async function loadContext() {
  try {
    const { docs } = await api('/v2/context');
    renderContext(docs);
  } catch (err) { $('#cx-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
function renderContext(docs) {
  const editing = cx.editing;
  const editor = (d) => `<div class="cx-edit">
      <label>Name <input id="cx-name" value="${esc(d.name || '')}" placeholder="e.g. offer.md"></label>
      <label>Markdown <textarea id="cx-content" rows="16" placeholder="# What we do&#10;&#10;We help …">${esc(d.content || '')}</textarea></label>
      <div class="row"><button class="primary" id="cx-save">Save</button><button id="cx-cancel">Cancel</button><span class="muted small" id="cx-size"></span></div>
    </div>`;
  const items = docs.map((d) => editing === d.id ? `<div class="cx-doc">${editor(d)}</div>` : `
    <div class="cx-doc ${d.enabled ? '' : 'off'} ${cx.expanded.has(d.id) ? 'expanded' : ''}">
      <div class="cx-doc-head">
        <span class="sq c-indigo">MD</span>
        <span class="name">${esc(d.name)}</span>
        <span class="meta">${Number(d.size).toLocaleString('en')} characters · updated ${fmtDateTime(d.updated_at)}${d.updated_by ? ' by ' + esc(d.updated_by) : ''}</span>
        <label class="cx-toggle" title="Only active documents are used by the AI"><input type="checkbox" data-cx-toggle="${d.id}" ${d.enabled ? 'checked' : ''}> Active</label>
        <button class="small" data-cx-expand="${d.id}">${cx.expanded.has(d.id) ? 'Collapse' : 'Expand'}</button>
        <button class="small" data-cx-edit="${d.id}">Edit</button>
        <button class="small danger" data-cx-del="${d.id}">Delete</button>
      </div>
      <div class="cx-body md">${mdToHtml(d.content)}</div>
    </div>`).join('');
  const newEditor = editing === 'new' ? `<div class="cx-doc">${editor({})}</div>` : '';
  $('#cx-list').innerHTML = newEditor + items || '<div class="tl-empty">No context yet. Upload one or more <strong>.md</strong> files – for example your offer, ideal customer profile, case studies and tone of voice – or click <strong>+ New document</strong>.</div>';
  if (!docs.length && editing !== 'new') $('#cx-list').innerHTML = '<div class="tl-empty">No context yet. Upload one or more <strong>.md</strong> files – for example your offer, ideal customer profile, case studies and tone of voice – or click <strong>+ New document</strong>.</div>';
  $$('[data-cx-toggle]').forEach((c) => c.addEventListener('change', async () => {
    try { renderContext((await api('/v2/context/' + c.dataset.cxToggle, { method: 'PUT', body: { enabled: c.checked } })).docs); } catch (err) { toast(err.message, true); }
  }));
  $$('[data-cx-expand]').forEach((b) => b.addEventListener('click', () => { const id = Number(b.dataset.cxExpand); cx.expanded.has(id) ? cx.expanded.delete(id) : cx.expanded.add(id); renderContext(docs); }));
  $$('[data-cx-edit]').forEach((b) => b.addEventListener('click', () => { cx.editing = Number(b.dataset.cxEdit); renderContext(docs); }));
  $$('[data-cx-del]').forEach((b) => b.addEventListener('click', async () => {
    const d = docs.find((x) => x.id == b.dataset.cxDel);
    if (!confirm(`Delete "${d.name}"?`)) return;
    try { renderContext((await api('/v2/context/' + d.id, { method: 'DELETE' })).docs); } catch (err) { toast(err.message, true); }
  }));
  const ta = $('#cx-content');
  if (ta) {
    const size = () => { $('#cx-size').textContent = `${ta.value.length.toLocaleString('en')} characters`; };
    ta.addEventListener('input', size); size();
    $('#cx-cancel').addEventListener('click', () => { cx.editing = null; renderContext(docs); });
    $('#cx-save').addEventListener('click', async () => {
      const body = { name: $('#cx-name').value, content: ta.value };
      try {
        const r = editing === 'new' ? await api('/v2/context', { body }) : await api('/v2/context/' + editing, { method: 'PUT', body });
        cx.editing = null; toast('Saved'); renderContext(r.docs);
      } catch (err) { toast(err.message, true); }
    });
  }
}
$('#cx-new').addEventListener('click', async () => { cx.editing = 'new'; renderContext((await api('/v2/context')).docs); $('#cx-name')?.focus(); });
$('#cx-upload').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  let ok = 0;
  for (const f of files) {
    if (f.size > 2 * 1024 * 1024) { toast(`${f.name} is too large (max 2 MB).`, true); continue; }
    const buf = await f.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buf);
    if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
    try { await api('/v2/context', { body: { name: f.name, content: text } }); ok++; } catch (err) { toast(`${f.name}: ${err.message}`, true); }
  }
  if (ok) toast(`${ok} ${ok === 1 ? 'document' : 'documents'} uploaded`);
  loadContext();
});

// ---------------- Version 2: Prospects ----------------
const pr = { data: null, scoring: false, open: {} };
const prPending = (d) => (d.pending || 0) + (d.activity?.pending || 0) + (d.viewers?.pending || 0);
const scoreClass = (s) => (s == null ? 's-none' : s >= 75 ? 's-high' : s >= 50 ? 's-mid' : 's-low');
async function syncNetwork() {
  if (pr.networkSyncing) return;
  pr.networkSyncing = true;
  try {
    for (let i = 0; i < 6; i++) {
      const r = await api('/v2/linkedin/network-sync', { body: {} });
      if (r.results && r.results.some((x) => x.stored)) await loadProspects();
      if (r.done) break;
    }
  } catch { /* the page still works with what is stored */ }
  pr.networkSyncing = false;
}
async function syncViewers() {
  try {
    const r = await api('/v2/prospects/viewers/sync', { body: {} });
    if ((r.results || []).some((x) => x.added)) {
      await loadProspects();
      if (pr.data && prPending(pr.data) && pr.data.aiReady !== false) scoreProspects({ auto: true });
    }
  } catch { /* shown on next load */ }
}
async function openProspects() {
  syncNetwork();
  syncViewers();
  await loadProspects();
  if (pr.data && prPending(pr.data) && pr.data.aiReady !== false) scoreProspects({ auto: true });
}
async function loadProspects() {
  try {
    const data = await api('/v2/prospects?minScore=' + $('#pr-min').value);
    pr.data = data;
    renderProspects();
  } catch (err) { $('#pr-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
function renderProspects() {
  const d = pr.data;
  if (!d) return;
  const q = $('#pr-search').value.trim().toLowerCase();
  const companies = d.companies.map((c) => {
    if (!q || `${c.name} ${c.domain}`.toLowerCase().includes(q)) return c;
    const people = c.people.filter((p) => `${p.name} ${p.headline}`.toLowerCase().includes(q));
    return people.length ? { ...c, people } : null;
  }).filter(Boolean);
  const act = d.activity || { people: [], watched: 0, pending: 0 };
  const actPeople = act.people.filter((p) => !q || `${p.name} ${p.headline} ${p.activities.map((a) => `${a.text || ''} ${a.post_text || ''}`).join(' ')}`.toLowerCase().includes(q));
  const people = companies.reduce((n, c) => n + c.people.length, 0);
  const vw = d.viewers || { people: [], total: 0, pending: 0 };
  const vwPeople = vw.people.filter((p) => !q || `${p.name} ${p.headline} ${p.current_company || ''}`.toLowerCase().includes(q));
  const waiting = [d.pending ? `${d.pending} ${d.pending === 1 ? 'company' : 'companies'}` : '', act.pending ? `${act.pending} ${act.pending === 1 ? 'activity' : 'activities'}` : '',
    vw.pending ? `${vw.pending} profile ${vw.pending === 1 ? 'viewer' : 'viewers'}` : ''].filter(Boolean).join(', ');
  $('#pr-sub').textContent = `${actPeople.length} watched ${actPeople.length === 1 ? 'contact' : 'contacts'} with matching activity · ${vwPeople.length} profile ${vwPeople.length === 1 ? 'viewer' : 'viewers'} · ${people} ${people === 1 ? 'person' : 'people'} at ${companies.length} ${companies.length === 1 ? 'company' : 'companies'}${waiting ? ` · ${waiting} not scored yet` : ''}`;
  const notes = [];
  if (!d.contextDocs) notes.push('<div><span class="chip warn">No context</span> Add documents under <a href="#" data-goto="context">Context</a> so the AI knows what you do – scores and messages get much better.</div>');
  if (pr.progress) notes.push(`<div>${esc(pr.progress)}</div>`);
  if (pr.aiError) notes.push(`<div><span class="chip bad">AI scoring failed</span> ${esc(pr.aiError)} <a href="#" data-goto="settings">Open Settings</a></div>`);
  $('#pr-notice').innerHTML = notes.join('');
  $$('#pr-notice [data-goto]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); goPage(a.dataset.goto); }));
  const total = prPending(d);
  $('#pr-score').textContent = total ? `Score ${waiting}` : 'Nothing new to score';
  $('#pr-score').disabled = !total || pr.scoring;
  const accounts = d.accounts || [];
  const actEmpty = !act.watched ? 'You aren\'t watching anyone yet. Add people under <a href="#" data-goto="watched">Watched</a> – when they post, comment or react to something related to your Context, they show up here.'
    : act.pending && act.level > 1 ? `${act.pending} recent ${act.pending === 1 ? 'activity is' : 'activities are'} waiting to be scored by AI.`
    : act.people.length ? 'No activity matches the search.'
    : act.level <= 1 ? `None of your ${act.watched} watched ${act.watched === 1 ? 'contact has' : 'contacts have'} any activity in the last 45 days. New activity is fetched daily.`
    : `None of your ${act.watched} watched ${act.watched === 1 ? 'contact has' : 'contacts have'} done anything that matches your Context at level ${act.level} in the last 45 days. Lower the match level to see more.`;
  const vwEmpty = !vw.total ? 'Nobody has viewed your profiles yet (or LinkedIn hides who they are). New viewers are fetched when you open this page and daily.'
    : vw.people.length ? 'No profile viewers match the search.'
    : vw.pending ? `${vw.pending} profile ${vw.pending === 1 ? 'viewer is' : 'viewers are'} waiting to be scored by AI.`
    : 'No profile viewers reach this score – try "All people".';
  const vwHtml = `<h3 class="pr-section">Viewed your profile</h3>${vwPeople.length
    ? `<div class="pr-company">${vwPeople.map((p) => viewerRow(p, accounts)).join('')}</div>`
    : `<div class="tl-empty">${esc(vwEmpty)}</div>`}`;
  const actHtml = `<h3 class="pr-section">Activity from watched contacts</h3>${levelControl(act.level || 6)}${actPeople.length ? actPeople.map((p) => activityCard(p, accounts)).join('') : `<div class="tl-empty">${actEmpty}</div>`}` + vwHtml;
  if (!companies.length) {
    const t = d.totals || {};
    const why = !t.received ? 'No companies have come in yet. Companies are sent to the Company match webhook (see Settings) or searched under Company match.'
      : !t.with_people ? `${t.received} ${t.received === 1 ? 'company has' : 'companies have'} come in, but none of them has a first-degree connection of your LinkedIn accounts${t.failed ? ` (${t.failed} ${t.failed === 1 ? 'search' : 'searches'} failed – see Company match)` : ''}${t.searching ? ` · ${t.searching} still searching` : ''}.`
      : 'No people match the filter – try "All people".';
    $('#pr-list').innerHTML = `${actHtml}<h3 class="pr-section">Companies</h3><div class="tl-empty">${d.companies.length || q ? 'No people match the filter – try "All people" or clear the search.' : esc(why)}</div>`;
    bindProspectEvents();
    return;
  }
  $('#pr-list').innerHTML = actHtml + '<h3 class="pr-section">Companies</h3>' + companies.map((c) => {
    const sig = c.signals[0];
    return `<div class="pr-company" data-company="${c.id}">
      <div class="pr-head">
        <span class="sq c-teal big">${esc((c.name || '?').slice(0, 2).toUpperCase())}</span>
        <div class="pr-head-body">
          <h2>${esc(c.name)}</h2>
          <div class="muted small">${[c.domain ? esc(c.domain) : '', c.linkedin_url ? tlLink(c.linkedin_url, 'LinkedIn page') : '', c.scored_at ? `scored ${fmtDateTime(c.scored_at)}` : 'not scored yet'].filter(Boolean).join(' · ')}${c.stale ? ' · <span class="chip warn">Context changed</span>' : ''}</div>
          ${sig ? `<div class="pr-signal">⚡ ${esc(sig.text)}</div>` : '<div class="pr-signal muted">No signal received.</div>'}
        </div>
        <div class="pr-head-actions"><button class="small" data-pr-rescore="${c.id}">${c.scored_at ? 'Rescore' : 'Score'}</button></div>
      </div>
      ${c.people.map((p) => personRow(c, p, accounts)).join('')}
    </div>`;
  }).join('');
  bindProspectEvents();
}
function personRow(c, p, accounts) {
  const connectedIds = new Set(p.accounts.map((a) => a.id));
  const key = `${c.id}|${p.key}`;
  const chosen = pr.open[key] || (p.draft && p.draft.sender_account_id) || p.accounts[0]?.id || accounts[0]?.id;
  const isConnected = connectedIds.has(chosen);
  const senderSelect = accounts.length > 1 ? `<select data-pr-sender="${esc(key)}" title="Send from">${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === chosen ? 'selected' : ''}>From ${esc(a.name)}${connectedIds.has(a.id) ? ' (connected)' : ''}</option>`).join('')}</select>` : '';
  const draft = draftHtml(p.draft, `data-pr-gen="${esc(key)}"`);
  const sent = sentHtml(p.sent);
  const [fn, ...rest] = (p.name || '?').split(' ');
  return `<div class="pr-person">
    <div class="pr-score ${scoreClass(p.score)}" title="Relevance score">${p.score == null ? '–' : p.score}</div>
    <div>
      <div class="pr-name">${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</div>
      <div class="pr-title">${esc(p.headline || '')}${p.location ? ` · <span class="muted">${esc(p.location)}</span>` : ''}</div>
      ${p.reason ? `<div class="pr-reason">${esc(p.reason)}${p.angle ? ` <span class="angle">Angle: ${esc(p.angle)}</span>` : ''}</div>` : ''}
      <div class="pr-meta">${p.accounts.map((a) => `<span class="chip info">Connected to ${esc(a.name)}</span>`).join('')}</div>
      ${p.draft ? draft : `<div class="pr-actions">${senderSelect}<button class="small ${p.sent ? '' : 'primary'}" data-pr-gen="${esc(key)}">${isConnected ? 'Generate message' : 'Generate connection request'}</button></div>`}
      ${sent}
    </div>
  </div>`;
}
function viewerRow(p, accounts) {
  const connectedIds = new Set(p.accounts.map((a) => a.id));
  const key = `vw|${p.id}`;
  const chosen = pr.open[key] || (p.draft && p.draft.sender_account_id) || p.accounts[0]?.id || p.viewed_account.id || accounts[0]?.id;
  const isConnected = connectedIds.has(chosen);
  const senderSelect = accounts.length > 1 ? `<select data-pr-sender="${esc(key)}" title="Send from">${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === chosen ? 'selected' : ''}>From ${esc(a.name)}${connectedIds.has(a.id) ? ' (connected)' : ''}</option>`).join('')}</select>` : '';
  const role = [p.current_title, p.current_company].filter(Boolean).join(' at ');
  return `<div class="pr-person">
    <div class="pr-score ${scoreClass(p.score)}" title="${p.score == null ? 'Not scored by AI yet' : 'How relevant this person is to your Context (0-100)'}">${p.score == null ? '–' : p.score}</div>
    <div>
      <div class="pr-name">${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</div>
      <div class="pr-title">${esc(p.headline || role || '')}${p.location ? ` · <span class="muted">${esc(p.location)}</span>` : ''}</div>
      ${role && p.headline && !p.headline.includes(p.current_company || '¤') ? `<div class="small muted">${esc(role)}</div>` : ''}
      ${p.reason ? `<div class="pr-reason">${esc(p.reason)}${p.angle ? ` <span class="angle">Angle: ${esc(p.angle)}</span>` : ''}</div>` : ''}
      <div class="pr-meta"><span class="chip">👀 Viewed ${esc(p.viewed_account.name)}'s profile · ${fmtDateTime(p.first_seen_at)}</span>${p.accounts.map((a) => `<span class="chip info">Connected to ${esc(a.name)}</span>`).join('')}</div>
      ${p.draft ? draftHtml(p.draft, `data-vw-gen="${p.id}" data-vw-key="${esc(key)}"`)
        : `<div class="pr-actions">${senderSelect}<button class="small ${p.sent ? '' : 'primary'}" data-vw-gen="${p.id}" data-vw-key="${esc(key)}">${isConnected ? 'Generate message' : 'Generate connection request'}</button><button class="small ghost" data-vw-dismiss="${p.id}">Not relevant</button></div>`}
      ${sentHtml(p.sent)}
    </div>
  </div>`;
}
function draftHtml(dr, regenAttr) {
  if (!dr) return '';
  return `<div class="pr-draft">
      <div class="pr-draft-head">${dr.mode === 'message' ? 'LinkedIn message' : 'Connection request note'} from ${esc(dr.sender_account_name || '')}<span>${dr.provider === 'chatgpt' ? 'Written by ChatGPT' : dr.provider === 'mock' ? 'Test mode' : 'Written by Claude'}</span></div>
      <textarea rows="${dr.mode === 'message' ? 6 : 4}" data-pr-text="${dr.id}" data-limit="${dr.mode === 'invite' ? 300 : 1900}">${esc(dr.text)}</textarea>
      <div class="counter" data-pr-count="${dr.id}"></div>
      ${dr.error ? `<div class="small error">Last attempt failed: ${esc(dr.error)}</div>` : ''}
      <div class="row"><button class="primary small" data-pr-send="${dr.id}">${dr.mode === 'message' ? 'Send message' : 'Send connection request'}</button>
        <button class="small" ${regenAttr}>Regenerate</button><button class="small danger" data-pr-discard="${dr.id}">Discard</button></div>
    </div>`;
}
function sentHtml(m) {
  if (!m) return '';
  return `<div class="pr-sent"><span class="chip ok">${m.mode === 'message' ? 'Message sent' : 'Connection request sent'}</span> <span class="muted">${fmtDateTime(m.sent_at)} from ${esc(m.sender_account_name || '')}${m.sent_by ? ' by ' + esc(m.sent_by) : ''}</span><div class="txt">${esc(m.text)}</div></div>`;
}
const LEVEL_TEXT = ['', 'All activity counts – nothing is filtered out', 'Barely related', 'Loosely related', 'Somewhat related', 'Related',
  'Clearly related', 'Strongly related', 'Very strongly related', 'Direct match', 'Only very clear, direct matches with your Context'];
const levelText = (l) => LEVEL_TEXT[l] + (l > 1 ? ` (AI score ${(l - 1) * 10}+)` : '');
function levelControl(level) {
  return `<div class="pa-level">
    <label for="pa-level">Match with Context</label>
    <span class="pa-level-end">All</span>
    <input type="range" id="pa-level" min="1" max="10" step="1" value="${level}">
    <span class="pa-level-end">Exact</span>
    <strong id="pa-level-val">${level}/10</strong>
    <span class="muted small" id="pa-level-text">${esc(levelText(level))}</span>
  </div>`;
}
const ACT_ICON = { post: '✍️', reshare: '🔁', comment: '💬', reaction: '👍' };
function activityCard(p, accounts) {
  const connectedIds = new Set(p.accounts.map((a) => a.id));
  const key = `act|${p.key}`;
  const chosen = pr.open[key] || (p.draft && p.draft.sender_account_id) || p.accounts[0]?.id || accounts[0]?.id;
  const isConnected = connectedIds.has(chosen);
  const senderSelect = accounts.length > 1 ? `<select data-pr-sender="${esc(key)}" title="Send from">${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === chosen ? 'selected' : ''}>From ${esc(a.name)}${connectedIds.has(a.id) ? ' (connected)' : ''}</option>`).join('')}</select>` : '';
  const top = p.activities[0];
  const acts = p.activities.map((a) => {
    const quote = a.text || a.post_text || '';
    return `<div class="pa-item">
      <div class="pr-score ${scoreClass(a.score)}" title="${a.score == null ? 'Not scored by AI yet' : 'How well this activity matches your Context (0-100)'}">${a.score == null ? '–' : a.score}</div>
      <div class="pa-body">
        <div class="pa-what">${ACT_ICON[a.type] || '•'} ${esc(a.what[0].toUpperCase() + a.what.slice(1))} · <span class="muted">${a.approx ? '~' : ''}${fmtDateTime(a.at)}</span>${a.post_url ? ` · ${tlLink(a.post_url, 'View on LinkedIn')}` : ''}</div>
        ${quote ? `<div class="pa-quote">${esc(quote)}</div>` : ''}
        ${a.text && a.post_text ? `<div class="pa-quote sub">${a.post_author_name ? esc(a.post_author_name) + ': ' : ''}${esc(a.post_text)}</div>` : ''}
        ${a.reason ? `<div class="pr-reason">${esc(a.reason)}${a.angle ? ` <span class="angle">Angle: ${esc(a.angle)}</span>` : ''}</div>` : ''}
        <div class="pr-actions">${p.draft ? '' : `<button class="small" data-pa-gen="${a.id}" data-pa-key="${esc(key)}">${isConnected ? 'Write message about this' : 'Write connection request about this'}</button>`}<button class="small ghost" data-pa-dismiss="${a.id}" title="Hide this activity">Not relevant</button></div>
      </div>
    </div>`;
  }).join('');
  return `<div class="pr-company pa-card">
    <div class="pr-head">
      ${p.picture ? `<img class="pa-pic" src="${esc(p.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="sq c-blue big">${esc((p.name || '?').slice(0, 2).toUpperCase())}</span>`}
      <div class="pr-head-body">
        <h2>${tlLink(p.profile_url, esc(p.name || 'Unknown'))}</h2>
        <div class="pr-title">${esc(p.headline || '')}</div>
        <div class="pr-meta">${p.accounts.length ? p.accounts.map((a) => `<span class="chip info">Connected to ${esc(a.name)}</span>`).join('') : '<span class="chip">Not connected</span>'}</div>
      </div>
      <div class="pr-head-actions">${p.draft ? '' : `${senderSelect}<button class="small primary" data-pa-gen="${top.id}" data-pa-key="${esc(key)}">${isConnected ? 'Generate message' : 'Generate connection request'}</button>`}</div>
    </div>
    ${p.draft ? `<div class="pa-draft">${draftHtml(p.draft, `data-pa-gen="${p.draft.activity_id || top.id}" data-pa-key="${esc(key)}"`)}</div>` : ''}
    ${p.sent ? `<div class="pa-draft">${sentHtml(p.sent)}</div>` : ''}
    ${acts}
  </div>`;
}
function bindProspectEvents() {
  $$('[data-pr-rescore]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Scoring…';
    try { await api('/v2/prospects/score', { body: { lookupId: Number(b.dataset.prRescore) } }); } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('[data-pr-sender]').forEach((s) => s.addEventListener('change', () => { pr.open[s.dataset.prSender] = s.value; renderProspects(); }));
  $$('[data-pr-gen]').forEach((b) => b.addEventListener('click', async () => {
    const [lookupId, ...rest] = b.dataset.prGen.split('|');
    const personKey = rest.join('|');
    const sel = $(`[data-pr-sender="${CSS.escape(b.dataset.prGen)}"]`);
    b.disabled = true; b.textContent = 'Writing…';
    try {
      await api('/v2/prospects/generate', { body: { lookupId: Number(lookupId), personKey, senderAccountId: sel ? sel.value : (pr.open[b.dataset.prGen] || null) } });
    } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('[data-pa-gen]').forEach((b) => b.addEventListener('click', async () => {
    const sel = $(`[data-pr-sender="${CSS.escape(b.dataset.paKey)}"]`);
    $$(`[data-pa-key="${CSS.escape(b.dataset.paKey)}"]`).forEach((x) => { x.disabled = true; });
    b.textContent = 'Writing…';
    try {
      await api('/v2/prospects/activity/generate', { body: { activityId: Number(b.dataset.paGen), senderAccountId: sel ? sel.value : (pr.open[b.dataset.paKey] || null) } });
    } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  const lv = $('#pa-level');
  if (lv) {
    lv.addEventListener('input', () => {
      const l = Number(lv.value);
      $('#pa-level-val').textContent = `${l}/10`;
      $('#pa-level-text').textContent = levelText(l);
    });
    lv.addEventListener('change', async () => {
      try { await api('/v2/prospects/activity-level', { method: 'PUT', body: { level: Number(lv.value) } }); } catch (err) { toast(err.message, true); }
      loadProspects();
    });
  }
  $$('[data-vw-gen]').forEach((b) => b.addEventListener('click', async () => {
    const sel = $(`[data-pr-sender="${CSS.escape(b.dataset.vwKey)}"]`);
    b.disabled = true; b.textContent = 'Writing…';
    try {
      await api('/v2/prospects/viewers/generate', { body: { viewerId: Number(b.dataset.vwGen), senderAccountId: sel ? sel.value : (pr.open[b.dataset.vwKey] || null) } });
    } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('[data-vw-dismiss]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/v2/prospects/viewers/${b.dataset.vwDismiss}/dismiss`, { body: {} }); } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('[data-pa-dismiss]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/v2/prospects/activity/${b.dataset.paDismiss}/dismiss`, { body: {} }); } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('#pr-list [data-goto]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); goPage(a.dataset.goto); }));
  $$('[data-pr-text]').forEach((ta) => {
    const counter = $(`[data-pr-count="${ta.dataset.prText}"]`);
    const upd = () => { const n = ta.value.length; const lim = Number(ta.dataset.limit); counter.textContent = `${n} / ${lim}`; counter.classList.toggle('over', n > lim); };
    ta.addEventListener('input', upd); upd();
  });
  $$('[data-pr-send]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.prSend;
    const text = $(`[data-pr-text="${id}"]`).value;
    if (!confirm(`${b.textContent}?`)) return;
    b.disabled = true; b.textContent = 'Sending…';
    try { const r = await api(`/v2/prospects/messages/${id}/send`, { body: { text } }); toast(r.mode === 'message' ? 'Message sent ✔' : 'Connection request sent ✔'); } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
  $$('[data-pr-discard]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/v2/prospects/messages/${b.dataset.prDiscard}/discard`, { body: {} }); } catch (err) { toast(err.message, true); }
    loadProspects();
  }));
}
async function scoreProspects({ auto = false } = {}) {
  if (pr.scoring) return;
  pr.scoring = true;
  let rounds = 0;
  try {
    while (rounds++ < 25) {
      const left = pr.data ? prPending(pr.data) : '';
      pr.progress = `Scoring with AI … ${left} ${left === 1 ? 'item' : 'items'} left`;
      renderProspects();
      const r = await api('/v2/prospects/score', { body: {} });
      if (r.errors && r.errors.length) { pr.aiError = r.errors[0]; pr.data.aiReady = false; break; }
      pr.aiError = null;
      await loadProspects();
      if (!r.remaining || !r.scored) break;
    }
  } catch (err) { if (!auto) toast(err.message, true); }
  pr.progress = null;
  pr.scoring = false;
  renderProspects();
}
$('#pr-score').addEventListener('click', () => scoreProspects());
$('#pr-min').addEventListener('change', loadProspects);
$('#pr-search').addEventListener('input', renderProspects);

// ---------------- Version 3: tasks ----------------
const V3_TASKS = {
  all: { title: 'Who should I work on today?', empty: 'Nobody stands out right now. Add Context or watch more contacts – then try again.' },
  viewers: { title: 'Who viewed my profile?', empty: 'No relevant profile viewers in the last 30 days (only viewers the AI scored 40+ are included).' },
  activity: { title: 'Who is talking about what we do?', empty: 'No watched contact has done anything related to your Context in the last 30 days.' },
};
const v3 = { task: null, data: null, open: {}, building: false, writing: false };
function showV3() {
  setVersion('v3');
  const admin = state.me.role === 'admin';
  $('.v3-name').textContent = state.me.name;
  $('.v3-first').textContent = state.me.name.split(' ')[0];
  const [fn, ...rest] = state.me.name.split(' ');
  $('.v3-avatar').outerHTML = avatar(fn, rest.join(' '), 'sm').replace('class="avatar ', 'class="v3-avatar avatar ');
  $('.v3-mock').hidden = !state.me.mock;
  $('.v3-password').hidden = !state.me.canChangePassword;
  $$('#v3-view .admin-only').forEach((el) => (el.hidden = !admin));
  showOnly('#v3-view');
  let page = null; let task = null;
  try { page = sessionStorage.getItem('pd_v3page'); task = sessionStorage.getItem('pd_v3task'); } catch { /* ignoreras */ }
  if (admin && page && V3_PAGES[page]) return showV3Page(page);
  if (task && V3_TASKS[task]) openV3Task(task); else v3Home();
}
function v3Home() {
  v3.task = null;
  try { sessionStorage.removeItem('pd_v3task'); } catch { /* ignoreras */ }
  setV3Nav('home');
  $('#v3-home').hidden = false; $('#v3-task').hidden = true;
}

// Version 3 is self-contained: the setup and source pages are the same page sections as in
// Version 2 (same code, same data), moved into Version 3 while it is open and moved back for Version 2.
const V3_PAGES = {
  watched: { section: 'v2tab-watched', load: () => loadWatched() },
  newcontacts: { section: 'v2tab-newcontacts', load: () => openNewContacts() },
  context: { section: 'v2tab-context', load: () => loadContext() },
  linkedin: { section: 'v2tab-linkedin', load: () => loadLinkedinAccounts() },
  settings: { section: 'v2tab-settings', load: () => { loadSettings(); loadAiSettings(); } },
  webhooks: { section: 'v2tab-webhooks', load: () => loadWebhooks() },
  users: { section: 'tab-users', load: () => loadUsers() },
};
const v3Placeholders = {};
function restoreV3Pages() {
  for (const [id, ph] of Object.entries(v3Placeholders)) { ph.replaceWith($('#' + id)); delete v3Placeholders[id]; }
}
/** Highlights the sidebar item and the header for 'home', 'task-<source>' or a setup page. */
function setV3Nav(key) {
  const btn = $(`[data-v3-nav="${key}"]`) || $('[data-v3-nav="home"]');
  $$('[data-v3-nav]').forEach((b) => b.classList.toggle('active', b === btn));
  const sq = btn.querySelector('.sq');
  $('#v3-crumb-sq').className = sq.className;
  $('#v3-crumb-sq').textContent = sq.textContent;
  $('#v3-crumb-label').textContent = btn.lastChild.textContent.trim();
  const isPage = !!V3_PAGES[key];
  $('.v3-main').classList.toggle('wide', isPage);
  $('#v3-pages').hidden = !isPage;
  try { isPage ? sessionStorage.setItem('pd_v3page', key) : sessionStorage.removeItem('pd_v3page'); } catch { /* ignoreras */ }
}
function showV3Page(page) {
  if (page === 'home' || !V3_PAGES[page] || state.me.role !== 'admin') return v3Home();
  const def = V3_PAGES[page];
  const sec = $('#' + def.section);
  if (!v3Placeholders[def.section]) {
    const ph = document.createComment('v3:' + def.section);
    sec.before(ph);
    v3Placeholders[def.section] = ph;
    $('#v3-pages').appendChild(sec);
  }
  $$('#v3-pages > section').forEach((x) => (x.hidden = x !== sec));
  v3.task = null;
  $('#v3-home').hidden = true; $('#v3-task').hidden = true;
  setV3Nav(page);
  window.scrollTo(0, 0);
  def.load();
}
/** Opens a page in the version that is showing (links inside shared pages). */
function goPage(tab) {
  if (!$('#v3-view').hidden) return showV3Page(V3_PAGES[tab] ? tab : 'home');
  switchV2Tab(tab);
}
$$('[data-v3-nav]').forEach((b) => b.addEventListener('click', () => {
  const key = b.dataset.v3Nav;
  if (key === 'home') return v3Home();
  if (key.startsWith('task-')) return openV3Task(key.slice(5));
  showV3Page(key);
}));
$('.v3-password').addEventListener('click', () => $('#change-password').click());
async function openV3Task(task) {
  v3.task = task; v3.data = null;
  try { sessionStorage.setItem('pd_v3task', task); } catch { /* ignoreras */ }
  setV3Nav('task-' + task);
  $('#v3-home').hidden = true; $('#v3-task').hidden = false;
  $('#v3-title').textContent = V3_TASKS[task].title;
  $('#v3-sub').textContent = '';
  $('#v3-notice').innerHTML = '';
  $('#v3-list').innerHTML = '<div class="tl-empty">Loading…</div>';
  window.scrollTo(0, 0);
  try {
    const d = await api('/v3/today?source=' + task);
    if (v3.task !== task) return;
    v3.data = d;
    if (!d.list) return buildV3List();
    renderV3();
  } catch (err) { $('#v3-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; }
}
async function buildV3List() {
  if (v3.building) return;
  const task = v3.task;
  v3.building = true;
  $('#v3-refresh').disabled = true;
  $('#v3-bulk').hidden = true;
  setV3Step(1);
  $('#v3-sub').textContent = '';
  $('#v3-list').innerHTML = `<div class="v3-thinking"><span class="spinner"></span><div><strong>Going through everything we know…</strong><div class="muted small">Activity from watched contacts, profile viewers and new connections – and picking the people most worth your time. This takes up to a minute.</div></div></div>`;
  try {
    const d = await api('/v3/today/build', { body: { source: task } });
    if (v3.task === task) { v3.data = d; renderV3(); }
  } catch (err) {
    if (v3.task === task) {
      $('#v3-list').innerHTML = `<div class="tl-empty error">${esc(err.message)}${/AI provider|Settings/.test(err.message) ? (state.me.role === 'admin' ? ' <a href="#" data-v3-go="settings">Open Settings</a>' : ' Ask an admin to connect the AI.') : ''}</div>`;
      bindV3Links();
    }
  }
  v3.building = false;
  $('#v3-refresh').disabled = false;
}
function setV3Step(n) {
  $$('.v3-steps li').forEach((li) => { const s = Number(li.dataset.step); li.classList.toggle('done', s < n); li.classList.toggle('current', s === n); });
}
function renderV3() {
  const d = v3.data;
  if (!d || !d.list) return;
  const items = d.items;
  const drafts = items.filter((i) => i.draft).length;
  const sent = items.filter((i) => i.sent).length;
  const todo = items.filter((i) => !i.draft && !i.sent);
  setV3Step(!items.length ? 1 : todo.length === items.length ? 1 : drafts ? 3 : sent === items.length ? 3 : 2);
  $('#v3-sub').textContent = items.length
    ? `${items.length} ${items.length === 1 ? 'person' : 'people'} picked from ${d.list.candidate_count} with signals · made ${fmtDateTime(d.list.created_at)}${d.list.provider === 'fallback' ? ' (AI ranking failed – sorted by signal score)' : ''} · ${sent} sent`
    : `Made ${fmtDateTime(d.list.created_at)}`;
  $('#v3-bulk').hidden = !todo.length;
  $('#v3-write-all').textContent = `Write messages to ${todo.length === items.length ? 'all' : 'the remaining'} ${todo.length}`;
  $('#v3-write-all').disabled = v3.writing;
  if (!items.length) {
    $('#v3-list').innerHTML = `<div class="tl-empty">${esc(state.me.role === 'admin' ? V3_TASKS[v3.task].empty : 'Nobody stands out right now. Try again later – new signals come in during the day.')}</div>`;
    return;
  }
  const accounts = d.accounts || [];
  $('#v3-list').innerHTML = items.map((it) => v3Card(it, accounts)).join('');
  bindV3Events();
}
const V3_SIGNAL_ICON = { activity: '💬', viewer: '👀', company: '⚡', new_contact: '🤝' };
function v3Card(it, accounts) {
  const connectedIds = new Set(it.accounts.map((a) => a.id));
  const chosen = v3.open[it.id] || (it.draft && it.draft.sender_account_id) || it.accounts[0]?.id || accounts[0]?.id;
  const isConnected = connectedIds.has(chosen);
  const senderSelect = accounts.length > 1 ? `<select data-v3-sender="${it.id}" title="Send from">${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === chosen ? 'selected' : ''}>From ${esc(a.name)}${connectedIds.has(a.id) ? ' (connected)' : ''}</option>`).join('')}</select>` : '';
  const [fn, ...rest] = (it.name || '?').split(' ');
  const pic = it.picture ? `<img class="v3-pic" src="${esc(it.picture)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : avatar(fn, rest.join(' '));
  const signals = it.signals.map((s) => `<li>${V3_SIGNAL_ICON[s.type] || '•'} <strong>${esc(s.title)}</strong>${s.at ? ` <span class="muted">· ${fmtDate(s.at)}</span>` : ''}${s.text ? `<div class="v3-quote">${esc(s.text)}</div>` : ''}${s.url ? ` ${tlLink(s.url, 'View on LinkedIn')}` : ''}</li>`).join('');
  const dr = it.draft;
  const draft = dr ? `<div class="v3-draft">
      <div class="pr-draft-head">${dr.mode === 'message' ? 'LinkedIn message' : 'Connection request note'} from ${esc(dr.sender_account_name || '')}<span>${dr.provider === 'chatgpt' ? 'Written by ChatGPT' : dr.provider === 'mock' ? 'Test mode' : 'Written by Claude'}</span></div>
      <textarea rows="${dr.mode === 'message' ? 6 : 4}" data-v3-text="${dr.id}" data-limit="${dr.mode === 'invite' ? 300 : 1900}">${esc(dr.text)}</textarea>
      <div class="counter" data-v3-count="${dr.id}"></div>
      ${dr.error ? `<div class="small error">Last attempt failed: ${esc(dr.error)}</div>` : ''}
      <div class="row"><button class="primary" data-v3-send="${dr.id}" data-mode="${dr.mode}">${dr.mode === 'message' ? 'Send message' : 'Send connection request'}</button>
        <button class="small" data-v3-gen="${it.id}">Rewrite</button><button class="small danger" data-v3-discard="${dr.id}">Discard</button></div>
    </div>` : '';
  const sent = it.sent ? `<div class="pr-sent"><span class="chip ok">${it.sent.mode === 'message' ? 'Message sent' : 'Connection request sent'}</span> <span class="muted">${fmtDateTime(it.sent.sent_at)} from ${esc(it.sent.sender_account_name || '')}</span><div class="txt">${esc(it.sent.text)}</div></div>` : '';
  return `<article class="v3-card${it.sent ? ' is-sent' : ''}" data-v3-item="${it.id}">
    <div class="v3-card-head">
      <div class="v3-rank">${it.rank}</div>
      ${pic}
      <div class="v3-who">
        <div class="pr-name">${tlLink(it.profile_url, esc(it.name || 'Unknown'))}</div>
        <div class="pr-title">${esc(it.headline || '')}${it.company && !String(it.headline || '').includes(it.company) ? ` · ${esc(it.company)}` : ''}</div>
        <div class="pr-meta">${it.accounts.length ? it.accounts.map((a) => `<span class="chip info">Connected to ${esc(a.name)}</span>`).join('') : '<span class="chip neutral">Not connected</span>'}</div>
      </div>
      <div class="pr-score ${scoreClass(it.priority)}" title="Priority (0–100)">${it.priority}</div>
    </div>
    <div class="v3-why"><span class="v3-label">Why now</span>${esc(it.why)}${it.approach ? `<div class="muted small">Approach: ${esc(it.approach)}</div>` : ''}</div>
    <details class="v3-signals"><summary>${it.signals.length} ${it.signals.length === 1 ? 'signal' : 'signals'}</summary><ul>${signals}</ul></details>
    ${draft}${sent}
    ${dr || it.sent ? '' : `<div class="pr-actions">${senderSelect}<button class="small primary" data-v3-gen="${it.id}">${isConnected ? 'Write message' : 'Write connection request'}</button><button class="small ghost" data-v3-dismiss="${it.id}" title="Remove from the list for 30 days">Not now</button></div>`}
  </article>`;
}
function fmtDate(s) { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }
function bindV3Links() {
  $$('[data-v3-go]').forEach((a) => { if (a.dataset.bound) return; a.dataset.bound = '1'; a.addEventListener('click', (e) => { e.preventDefault(); showV3Page(a.dataset.v3Go); }); });
}
async function v3Generate(itemId) {
  const sel = $(`[data-v3-sender="${itemId}"]`);
  await api(`/v3/today/items/${itemId}/generate`, { body: { senderAccountId: sel ? sel.value : (v3.open[itemId] || null) } });
}
async function reloadV3() {
  if (!v3.data || !v3.data.list) return;
  const task = v3.task;
  const d = await api(`/v3/today?source=${task}&list=${v3.data.list.id}`);
  if (v3.task === task) { v3.data = d; renderV3(); }
}
function bindV3Events() {
  $$('[data-v3-sender]').forEach((s) => s.addEventListener('change', () => { v3.open[s.dataset.v3Sender] = s.value; renderV3(); }));
  $$('[data-v3-gen]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true; b.textContent = 'Writing…';
    try { await v3Generate(b.dataset.v3Gen); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-dismiss]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/v3/today/items/${b.dataset.v3Dismiss}/dismiss`, { body: {} }); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-text]').forEach((ta) => {
    const counter = $(`[data-v3-count="${ta.dataset.v3Text}"]`);
    const upd = () => { const n = ta.value.length; const lim = Number(ta.dataset.limit); counter.textContent = `${n} / ${lim}`; counter.classList.toggle('over', n > lim); };
    ta.addEventListener('input', upd); upd();
  });
  $$('[data-v3-send]').forEach((b) => b.addEventListener('click', async () => {
    const id = b.dataset.v3Send;
    const text = $(`[data-v3-text="${id}"]`).value;
    if (!confirm(`${b.textContent}?`)) return;
    b.disabled = true; b.textContent = 'Sending…';
    try { await api(`/v3/messages/${id}/send`, { body: { text } }); toast(b.dataset.mode === 'message' ? 'Message sent ✔' : 'Connection request sent ✔'); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
  $$('[data-v3-discard]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/v3/messages/${b.dataset.v3Discard}/discard`, { body: {} }); } catch (err) { toast(err.message, true); }
    reloadV3().catch((err) => toast(err.message, true));
  }));
}
async function writeAllV3() {
  if (v3.writing || !v3.data) return;
  v3.writing = true;
  const task = v3.task;
  const todo = v3.data.items.filter((i) => !i.draft && !i.sent);
  setV3Step(2);
  $('#v3-write-all').disabled = true;
  let done = 0;
  const errors = [];
  for (const it of todo) {
    if (v3.task !== task) break;
    $('#v3-progress').textContent = `Writing ${done + 1} of ${todo.length} – ${it.name}…`;
    const card = $(`[data-v3-item="${it.id}"]`);
    if (card) card.classList.add('is-writing');
    try { await v3Generate(it.id); } catch (err) { errors.push(`${it.name}: ${err.message}`); if (/AI provider|Settings/.test(err.message)) break; }
    done++;
    try { await reloadV3(); } catch { /* next round */ }
  }
  v3.writing = false;
  $('#v3-progress').textContent = '';
  $('#v3-notice').innerHTML = errors.length ? `<div><span class="chip bad">Some messages failed</span> ${esc(errors.slice(0, 3).join(' · '))}</div>` : '';
  renderV3();
}
$$('[data-v3-home]').forEach((b) => b.addEventListener('click', () => v3Home()));
$$('[data-v3-task]').forEach((b) => b.addEventListener('click', () => openV3Task(b.dataset.v3Task)));
$('#v3-refresh').addEventListener('click', () => {
  if (v3.data && v3.data.items.some((i) => i.draft) && !confirm('Make a new list? Unsent drafts stay saved on each person.')) return;
  buildV3List();
});
$('#v3-write-all').addEventListener('click', writeAllV3);
bindV3Links();

// ---------------- Version 2: Settings ----------------
async function loadSettings() {
  try {
    const { inboundUrl } = await api('/v2/companies');
    $('#fm-url').value = inboundUrl;
  } catch (err) { toast(err.message, true); }
}
$('#fm-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#fm-url').value); toast('URL copied'); } catch { $('#fm-url').select(); }
});
$('#fm-rotate').addEventListener('click', async () => {
  if (!confirm('Create a new webhook URL? The old one stops working immediately and must be replaced wherever it is used.')) return;
  try { const r = await api('/v2/companies/token', { body: {} }); $('#fm-url').value = r.inboundUrl; toast('New URL created'); } catch (err) { toast(err.message, true); }
});

// ---------------- Version 2: Watched contacts ----------------
async function loadWatched() {
  try {
    const { watched, autoWatch, meetingBookedCount } = await api('/v2/watched');
    $('#wa-auto').checked = autoWatch;
    $('#wa-mb').textContent = `Add everyone from Meeting booked (${meetingBookedCount})`;
    $('#wa-count').textContent = `${watched.length} ${watched.length === 1 ? 'contact watched' : 'contacts watched'} · approx. ${watched.length * 3} credits per day`;
    $('#wa-table tbody').innerHTML = watched.map((w) => {
      const [fn, ...rest] = (w.name || '?').split(' ');
      return `<tr>
        <td><div class="name">${avatar(fn, rest.join(' '))}<div>${tlLink(w.profile_url, esc(w.name || w.profile_url))}<div class="muted small">${esc(w.headline)}</div></div></div></td>
        <td class="muted small">${esc(w.added_by)}<div>${fmtDateTime(w.added_at)}</div></td>
        <td>${w.last_scan_at ? fmtDateTime(w.last_scan_at) : '<span class="chip neutral">Pending</span>'}${w.last_error ? `<div class="small error">${esc(w.last_error)}</div>` : ''}</td>
        <td>${w.activity_count}</td>
        <td><div class="actions"><button data-unwatch="${w.id}" class="danger">Stop watching</button></div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">No watched contacts yet.</td></tr>';
    $$('[data-unwatch]').forEach((b) => b.addEventListener('click', async () => {
      try { await api('/v2/watched/' + b.dataset.unwatch, { method: 'DELETE' }); } catch (err) { toast(err.message, true); }
      loadWatched();
    }));
  } catch (err) {
    $('#wa-table tbody').innerHTML = `<tr><td colspan="5" class="empty-row error">${esc(err.message)}</td></tr>`;
  }
}
async function addWatched(body) {
  try {
    const r = await api('/v2/watched', { body });
    toast(r.added ? `Now watching ${r.added} ${r.added === 1 ? 'contact' : 'contacts'}` : 'Nothing new – already watched');
    loadWatched();
    if (r.added) scanWatchedLoop().then(loadWatched);
  } catch (err) { toast(err.message, true); }
}
$('#wa-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('#wa-url').value.trim();
  if (!url) return;
  $('#wa-url').value = '';
  addWatched({ profile_url: url });
});
$('#wa-mb').addEventListener('click', () => {
  if (!confirm('Watch all contacts with a LinkedIn profile from Meeting booked? It costs approx. 3 credits per contact per day.')) return;
  addWatched({ from: 'meeting_booked' });
});
$('#wa-nc').addEventListener('click', () => addWatched({ from: 'new_contacts' }));
$('#wa-auto').addEventListener('change', async (e) => {
  try { await api('/v2/watched/settings', { method: 'PUT', body: { autoWatch: e.target.checked } }); toast(e.target.checked ? 'New connections are watched automatically' : 'Automatic watching turned off'); }
  catch (err) { toast(err.message, true); e.target.checked = !e.target.checked; }
});

// ---------------- Version 2: Webhooks ----------------
const wh = { hooks: [], accounts: null };
const DELIVERY_STATUS = { sent: ['Delivered', 'ok'], pending: ['Queued', 'neutral'], sending: ['Sending', 'info'], retrying: ['Retrying', 'warn'], failed: ['Failed', 'bad'] };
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
      <td>${w.account_id ? esc(accName(w.account_id)) : '<span class="muted">All accounts</span>'}</td>
      <td>${w.enabled ? '<span class="chip ok">Active</span>' : '<span class="chip neutral">Paused</span>'}</td>
      <td class="small">${w.sent_count} delivered${w.pending_count ? ` · <span class="chip warn">${w.pending_count} pending</span>` : ''}${w.failed_count ? ` · <span class="chip bad">${w.failed_count} failed</span>` : ''}</td>
      <td><div class="actions"><button data-whtest="${w.id}">Test</button><button data-whedit="${w.id}">Edit</button><button data-whdel="${w.id}" class="danger">Delete</button></div></td>
    </tr>`).join('') || '<tr><td colspan="6" class="empty-row">No webhooks yet. Click <strong>+ New webhook</strong> to add a URL.</td></tr>';
    $('#wh-deliveries tbody').innerHTML = deliveries.map((d) => {
      const [lbl, cls] = DELIVERY_STATUS[d.status] || [d.status, 'neutral'];
      return `<tr>
        <td class="muted">${fmtDateTime(d.delivered_at || d.created_at)}</td>
        <td>${esc(d.contact_name)}</td>
        <td>${esc(d.webhook_name)}</td>
        <td><span class="chip ${cls}">${lbl}</span>${d.attempts > 1 ? ` <span class="muted small">${d.attempts} attempts</span>` : ''}${d.error ? `<div class="muted small">${esc(d.error)}</div>` : ''}${d.status === 'retrying' && d.next_attempt_at ? `<div class="muted small">Next attempt no earlier than ${fmtDateTime(d.next_attempt_at)}</div>` : ''}</td>
        <td>${['failed', 'retrying'].includes(d.status) ? `<button data-whretry="${d.id}" class="small">Resend</button>` : ''}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-row">No deliveries yet. New connections are sent here when they appear in New Contacts.</td></tr>';
    $$('[data-whtest]').forEach((b) => b.addEventListener('click', () => testWebhook(b.dataset.whtest, b)));
    $$('[data-whedit]').forEach((b) => b.addEventListener('click', () => webhookDialog(wh.hooks.find((w) => w.id == b.dataset.whedit))));
    $$('[data-whdel]').forEach((b) => b.addEventListener('click', async () => {
      const w = wh.hooks.find((x) => x.id == b.dataset.whdel);
      if (!confirm(`Delete the webhook "${w.name}"? No more connections will be sent there.`)) return;
      try { await api('/v2/webhooks/' + w.id, { method: 'DELETE' }); toast('Webhook deleted'); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
    $$('[data-whretry]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true;
      try { const r = await api(`/v2/webhook-deliveries/${b.dataset.whretry}/retry`, { body: {} }); toast(r.sent ? 'Delivered' : 'Failed again', !r.sent); } catch (err) { toast(err.message, true); }
      loadWebhooks();
    }));
  } catch (err) {
    $('#wh-table tbody').innerHTML = `<tr><td colspan="6" class="empty-row error">Couldn't fetch webhooks: ${esc(err.message)}</td></tr>`;
  }
}
async function testWebhook(id, btn) {
  btn.disabled = true; btn.textContent = 'Sending…';
  try {
    const r = await api(`/v2/webhooks/${id}/test`, { body: {} });
    toast(r.ok ? `Test request succeeded (HTTP ${r.status})` : `Test request failed: ${r.status ? 'HTTP ' + r.status + ' ' : ''}${r.response || ''}`, !r.ok);
  } catch (err) { toast(err.message, true); }
  btn.disabled = false; btn.textContent = 'Test';
}
async function webhookDialog(w) {
  const accounts = await whAccounts();
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !w;
  w = w || { name: '', url: '', account_id: null, enabled: true };
  f.innerHTML = `<h2>${isNew ? 'New webhook' : 'Edit webhook'}</h2>
    <label>Name <input name="name" maxlength="80" value="${esc(w.name)}" placeholder="E.g. Zapier or HubSpot"></label>
    <label>URL (https) <input name="url" type="url" required value="${esc(w.url)}" placeholder="https://hooks.zapier.com/hooks/catch/…"></label>
    <label>Send new connections from <select name="account_id">
      <option value="">All connected LinkedIn accounts</option>
      ${accounts.map((a) => `<option value="${esc(a.id)}" ${a.id === w.account_id ? 'selected' : ''}>${esc(a.name || a.id)}</option>`).join('')}
    </select></label>
    <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="enabled" style="width:auto;margin:0" ${w.enabled ? 'checked' : ''}> Active</label>
    ${isNew ? '' : '<div class="row" style="margin-top:0"><button type="button" id="wh-rotate" class="link small">Create new secret key</button></div>'}
    <div class="row"><button value="ok" class="primary">${isNew ? 'Add' : 'Save'}</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  $('#wh-rotate')?.addEventListener('click', async () => {
    if (!confirm('Create a new secret key? The old one stops working immediately.')) return;
    try { const r = await api(`/v2/webhooks/${w.id}/secret`, { body: {} }); d.returnValue = 'cancel'; d.close(); showSecret(r.secret, 'New secret key'); } catch (err) { toast(err.message, true); }
  });
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const fd = new FormData(f);
    const body = { name: fd.get('name'), url: fd.get('url'), account_id: fd.get('account_id') || null, enabled: fd.get('enabled') === 'on' };
    try {
      const r = await api('/v2/webhooks' + (isNew ? '' : '/' + w.id), { method: isNew ? 'POST' : 'PUT', body });
      if (isNew) showSecret(r.webhook.secret, 'Webhook added');
      else toast('Saved');
    } catch (err) { toast(err.message, true); }
    loadWebhooks();
  };
  d.returnValue = ''; d.showModal();
}
function showSecret(secret, title) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>${esc(title)}</h2>
    <p class="small">Secret key for verifying the signature (<code>X-Playdesc-Signature</code>). Store it with the receiver – it is only shown now. If the receiver doesn't need to verify the signature, you can skip it.</p>
    <div class="secret-box"><input readonly value="${esc(secret)}" id="wh-secret"><button type="button" id="wh-copy">Copy</button></div>
    <p class="small muted">Tip: click <strong>Test</strong> in the list to send a test request right away.</p>
    <div class="row"><button value="ok" class="primary">Done</button></div>`;
  $('#wh-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(secret); toast('Copied'); } catch { $('#wh-secret').select(); }
  });
  d.onclose = () => {};
  d.returnValue = ''; d.showModal();
}
$('#wh-new').addEventListener('click', () => webhookDialog(null));
$$('.choice').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.version === 'v2') return showV2();
  if (b.dataset.version === 'v3') return showV3();
  setVersion('v1'); showApp();
}));
$$('[data-switch-version]').forEach((b) => b.addEventListener('click', () => {
  if (state.dirty && !confirm('You have an unsaved message. Switch version anyway?')) return;
  state.dirty = false;
  showChooser();
}));
$('[data-goto-v1]').addEventListener('click', () => { setVersion('v1'); showApp(); });
$$('[data-logout]').forEach((b) => b.addEventListener('click', () => $('#logout').click()));

async function showApp() {
  restoreV3Pages();
  setVersion('v1');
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

// ---------------- Tabs ----------------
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

// ---------------- Search ----------------
let searchTimer;
$('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 200); });
async function search() {
  const q = $('#search').value.trim();
  const { contacts, total } = await api('/contacts?q=' + encodeURIComponent(q));
  $('#search-meta').textContent = total === 0
    ? 'No people added yet – import a call list under Contacts.'
    : q ? `${contacts.length} ${contacts.length === 1 ? 'match' : 'matches'}` : `Recently added (of ${total} ${total === 1 ? 'person' : 'people'})`;
  $('#results').innerHTML = contacts.map((c) => `
    <li data-id="${c.id}" class="${c.id === state.selectedId ? 'selected' : ''}">
      ${avatar(c.first_name, c.last_name)}
      <div class="who"><div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong></div>
      <div class="muted small">${esc([c.title, c.company].filter(Boolean).join(' · ')) || '&nbsp;'}</div></div>
      ${c.linkedin_url ? statusBadge(c.connection_status) : '<span class="chip neutral">No LinkedIn</span>'}
    </li>`).join('');
}
$('#results').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) selectContact(Number(li.dataset.id));
});

// ---------------- Person + compose message ----------------
async function selectContact(id, { autoCheck = true } = {}) {
  if (state.dirty && state.selectedId !== id && !confirm('You have an unsaved message. Switch person anyway?')) return;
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
        <div class="small">${c.linkedin_url ? `<a href="${esc(c.linkedin_url)}" target="_blank" rel="noopener">${esc(c.linkedin_url.replace('https://www.', ''))}</a>` : '<span class="muted">No LinkedIn profile linked</span>'}
        ${c.email ? ` · ${esc(c.email)}` : ''}${c.phone ? ` · ${esc(c.phone)}` : ''}</div>
      </div></div>
      <div class="row" style="margin:0">
        <button id="edit-contact">Edit</button>
        <button id="delete-contact" class="danger">Delete</button>
      </div>
    </div>

    ${c.linkedin_url ? `
    <div class="status-box">
      <div class="row between">
        <span class="big" id="status-label">${statusBadge(c.connection_status)}</span>
        <button id="check-status" class="link small">Check again</button>
      </div>
      <div class="small" id="status-explain">${st.explain}</div>
      ${c.status_checked_at ? `<div class="small muted">Checked ${fmtDateTime(c.status_checked_at)}</div>` : ''}
    </div>` : `
    <div class="status-box">
      <div class="big">No LinkedIn profile</div>
      <p class="small">To send anything, the person needs to be linked to their LinkedIn profile.</p>
      <div class="row"><button id="find-linkedin" class="primary">Find on LinkedIn</button><button id="edit-contact-2">Paste URL</button></div>
      <div id="find-results"></div>
    </div>`}

    ${waiting ? `<div class="status-box"><strong>A message is already waiting</strong> for the person to accept (created ${fmtDateTime(waiting.created_at)} by ${esc(waiting.created_by)}).
      <div class="row"><button data-cancel="${waiting.id}" class="danger">Cancel pending message</button></div></div>` : ''}

    ${c.linkedin_url ? `<div class="convo-wrap"><div class="convo-head"><h3>LinkedIn conversation</h3><button id="convo-refresh" class="link small">Refresh</button></div><div id="convo" class="convo"></div></div>` : ''}

    ${c.linkedin_url && !waiting ? `
    <form id="compose">
      <h3>Send message</h3>
      <label>Template <select name="template_id"><option value="">– Choose template –</option>${options}</select></label>
      <div class="grid2">
        <label>Meeting date <input type="date" name="meeting_date"></label>
        <label>Meeting time <input type="time" name="meeting_time"></label>
      </div>
      <label id="invite-wrap" ${needsInvite ? '' : 'hidden'}>Connection request note (optional, max ${state.me.inviteNoteMax} characters)
        <textarea name="invite_note" rows="3"></textarea>
        <div class="counter" data-for="invite_note"></div>
      </label>
      <label>Message (sent once you're connected)
        <textarea name="message_text" rows="9" required></textarea>
        <div class="counter" data-for="message_text"></div>
      </label>
      <div class="row">
        <button type="submit" class="primary" id="send-btn">${sendLabel(c.connection_status)}</button>
      </div>
    </form>` : ''}

    ${state.history.length ? `<div class="history"><h3>Sent via the app</h3><ul class="small">${state.history.map((h) => {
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
      if (state.dirty && !confirm('Replace the text you have already written with the template?')) return;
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

const sendLabel = (s) => (s === 'connected' ? 'Send message'
  : s === 'pending_sent' || s === 'pending_received' ? 'Queue message'
  : 'Send connection request + queue message');

/** Placeholders: English keys plus the legacy Swedish keys so templates saved earlier keep working. */
function templateVars() {
  const c = state.contact;
  const f = $('#compose');
  let datum = '';
  if (f?.meeting_date.value) {
    datum = new Date(f.meeting_date.value + 'T12:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  }
  const name = `${c.first_name} ${c.last_name}`.trim();
  const time = f?.meeting_time.value || '';
  return {
    firstname: c.first_name, lastname: c.last_name, name, company: c.company, title: c.title,
    meetingdate: datum, meetingtime: time, booker: state.me.name,
    förnamn: c.first_name, fornamn: c.first_name, efternamn: c.last_name,
    namn: name, företag: c.company, foretag: c.company, titel: c.title,
    mötesdatum: datum, motesdatum: datum, mötestid: time, motestid: time,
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
  const len = f.message_text.value.length;
  $('[data-for=message_text]').textContent = `${len} ${len === 1 ? 'character' : 'characters'}`;
}

async function checkStatus() {
  const label = $('#status-label');
  if (label) label.innerHTML = '<span class="chip neutral">Checking…</span>';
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
  if (!msg) return toast('The message is empty.', true);
  const leftovers = [...new Set((msg + ' ' + note).match(/\{[^{}\s]+\}/g) || [])];
  if (leftovers.length && !confirm(`The text contains unfilled placeholders: ${leftovers.join(', ')}\n\nSend anyway?`)) return;
  const what = c.connection_status === 'connected'
    ? `Send the message to ${c.first_name} ${c.last_name} now?`
    : c.connection_status.startsWith('pending')
      ? `Queue the message to ${c.first_name} ${c.last_name}? It will be sent once you're connected.`
      : `Send a connection request to ${c.first_name} ${c.last_name}? The message is sent automatically once they accept.`;
  if (!confirm(what)) return;

  const btn = $('#send-btn');
  btn.disabled = true; btn.textContent = 'Sending…';
  const meetingAt = f.meeting_date.value ? `${f.meeting_date.value}${f.meeting_time.value ? 'T' + f.meeting_time.value : ''}` : null;
  try {
    const r = await api('/outreach', { body: {
      contact_id: c.id, template_id: f.template_id.value || null, message_text: msg, invite_note: note, meeting_at: meetingAt,
    } });
    toast({
      message_sent: 'Message sent ✔',
      invite_sent: 'Connection request sent. The message will be sent once the person accepts.',
      queued: "Message queued – it will be sent once you're connected.",
    }[r.action] || 'Done');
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
  if (!confirm('Cancel the pending message? The connection request stays on LinkedIn.')) return;
  try { await api(`/outreach/${id}/cancel`, { body: {} }); toast('Cancelled'); } catch (err) { toast(err.message, true); }
  if (state.contact) selectContact(state.contact.id, { autoCheck: false });
  if (!$('#tab-log').hidden) loadLog();
}

async function findLinkedin() {
  const box = $('#find-results');
  box.innerHTML = '<p class="muted small">Searching LinkedIn…</p>';
  try {
    const { profiles } = await api(`/contacts/${state.contact.id}/find-linkedin`, { body: {} });
    if (!profiles.length) { box.innerHTML = '<p class="small">No matches. Paste the URL manually instead.</p>'; return; }
    box.innerHTML = `<p class="small">Choose the right person:</p><ul class="results">${profiles.map((p, i) => `
      <li data-i="${i}"><div class="who"><div><strong>${esc(p.name)}</strong></div><div class="muted small">${esc(p.job_title)}${p.location ? ' · ' + esc(p.location) : ''}</div></div>
      <a href="${esc(p.profile_url)}" target="_blank" rel="noopener" class="small" onclick="event.stopPropagation()">View</a></li>`).join('')}</ul>`;
    $$('li[data-i]', box).forEach((li) => li.addEventListener('click', async () => {
      const p = profiles[Number(li.dataset.i)];
      try {
        await api('/contacts/' + state.contact.id, { method: 'PUT', body: { linkedin_url: p.profile_url } });
        toast('LinkedIn profile linked');
        selectContact(state.contact.id);
        search();
      } catch (err) { toast(err.message, true); }
    }));
  } catch (err) { box.innerHTML = ''; toast(err.message, true); }
}

// ---------------- LinkedIn conversation ----------------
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
  if (cv.loading) { box.innerHTML = '<p class="muted small convo-empty">Fetching messages from LinkedIn…</p>'; return; }
  if (cv.error && !cv.messages.length) { box.innerHTML = `<p class="small convo-empty error">Couldn't fetch the conversation: ${esc(cv.error)}</p>`; return; }
  if (!cv.messages.length) { box.innerHTML = '<p class="muted small convo-empty">No previous messages with this person on LinkedIn.</p>'; return; }
  // API:t ger nyast först – visa äldst överst, som i en chatt.
  const msgs = [...cv.messages].reverse();
  let lastDay = '';
  const items = msgs.map((m) => {
    const d = new Date(m.timestamp);
    const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    const sep = day !== lastDay ? `<div class="convo-day">${esc(day.charAt(0).toUpperCase() + day.slice(1))}</div>` : '';
    lastDay = day;
    const att = m.attachments.length ? `<div class="att">📎 ${m.attachments.map((a) => esc(a.name || a.type)).join(', ')}</div>` : '';
    const text = m.text ? esc(m.text) : (m.type === 'INVITATION' ? '<em>Connection request</em>' : '');
    return `${sep}<div class="msg ${m.isMe ? 'me' : 'them'}"><div class="bubble">${text}${att}</div>
      <div class="meta">${m.isMe ? 'You' : esc(m.sender)} · ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</div></div>`;
  }).join('');
  const older = cv.nextCursor ? `<div class="convo-older"><button id="convo-older" class="link small" ${cv.loadingOlder ? 'disabled' : ''}>${cv.loadingOlder ? 'Loading…' : 'Show older messages'}</button></div>` : '';
  box.innerHTML = older + items;
  $('#convo-older')?.addEventListener('click', () => loadConversation({ older: true }));
  if (!cv.loadingOlder && !cv.keepScroll) box.scrollTop = box.scrollHeight;
}

// ---------------- Add / edit person ----------------
function contactDialog(c, title) {
  return new Promise((resolve) => {
    const d = $('#dialog');
    const f = $('#dialog-form');
    const fld = (name, label, type = 'text') => `<label>${label}<input name="${name}" type="${type}" value="${esc(c[name] || '')}"></label>`;
    f.innerHTML = `<h2>${title}</h2>
      <div class="grid2">${fld('first_name', 'First name')}${fld('last_name', 'Last name')}${fld('company', 'Company')}${fld('title', 'Title')}</div>
      ${fld('linkedin_url', 'LinkedIn URL', 'url')}
      <div class="grid2">${fld('email', 'Email', 'email')}${fld('phone', 'Phone')}</div>
      <div class="row"><button value="ok" class="primary">Save</button><button value="cancel" formnovalidate>Cancel</button></div>`;
    d.onclose = () => resolve(d.returnValue === 'ok' ? Object.fromEntries(new FormData(f)) : null);
    d.returnValue = ''; d.showModal();
  });
}
async function editContact(c) {
  const data = await contactDialog(c, 'Edit person');
  if (!data) return;
  try {
    await api('/contacts/' + c.id, { method: 'PUT', body: data });
    toast('Saved');
    state.dirty = false;
    selectContact(c.id);
    search();
  } catch (err) { toast(err.message, true); }
}
$('#add-contact').addEventListener('click', async () => {
  const data = await contactDialog({}, 'Add person');
  if (!data) return;
  try {
    const { contact } = await api('/contacts', { body: data });
    toast('Person added');
    await search();
    selectContact(contact.id);
  } catch (err) { toast(err.message, true); }
});
async function deleteContact() {
  const c = state.contact;
  if (!confirm(`Delete ${c.first_name} ${c.last_name} and all history?`)) return;
  await api('/contacts/' + c.id, { method: 'DELETE' });
  state.contact = null; state.selectedId = null; state.dirty = false;
  $('#detail').innerHTML = '<p class="muted empty">Search for and select a person on the left.</p>';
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
  if (!csv.trim()) return toast('Choose a file or paste data first.', true);
  const btn = $('#import-btn');
  btn.disabled = true;
  try {
    const r = await api('/contacts/import', { body: { csv } });
    let html = `<strong>${r.created} new</strong>, ${r.updated} updated.`;
    if (r.withoutUrl) html += ` ${r.withoutUrl} without a LinkedIn URL.`;
    if (r.unknownHeaders.length) html += `<br><span class="small muted">Ignored columns: ${esc(r.unknownHeaders.join(', '))}</span>`;
    if (r.skipped.length) html += `<br><span class="small">${r.skipped.map((s) => `Row ${s.row}: ${esc(s.reason)}`).join('<br>')}</span>`;
    $('#import-result').innerHTML = html;
    loadContactsTable();
    $('#import-text').value = '';
    $('#import-file').value = '';
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});

// ---------------- Users ----------------
const ROLE_LABEL = { admin: ['Admin', 'info'], user: ['User', 'neutral'] };
async function loadUsers() {
  const { users, fixed, me } = await api('/users');
  const rows = [
    ...fixed.map((u) => ({ ...u, fixed: true })),
    ...users,
  ];
  $('#users-count').textContent = `${rows.length} ${rows.length === 1 ? 'person' : 'people'} can log in.`;
  $('#users-table tbody').innerHTML = rows.map((u) => {
    const [lbl, cls] = ROLE_LABEL[u.role] || [u.role, 'neutral'];
    const [fn, ...rest] = u.name.split(' ');
    const isMe = u.fixed ? me.fixed && me.name === u.name : me.id === u.id;
    return `<tr>
      <td><div class="name">${avatar(fn, rest.join(' '))}${esc(u.name)}${isMe ? ' <span class="muted small">(you)</span>' : ''}</div></td>
      <td><span class="chip ${cls}">${lbl}</span>${u.fixed ? ' <span class="chip neutral">Fixed</span>' : ''}</td>
      <td class="muted">${u.fixed ? '–' : u.last_login_at ? fmtDateTime(u.last_login_at) : 'Never'}</td>
      <td class="muted">${u.fixed ? 'Vercel' : `${fmtDateTime(u.created_at)}${u.created_by ? ' by ' + esc(u.created_by) : ''}`}</td>
      <td>${u.fixed ? '' : `<div class="actions"><button data-uedit="${u.id}">Edit</button>${isMe ? '' : `<button data-udel="${u.id}" class="danger">Delete</button>`}</div>`}</td>
    </tr>`;
  }).join('');
  $$('[data-uedit]').forEach((b) => b.addEventListener('click', () => userDialog(users.find((u) => u.id == b.dataset.uedit))));
  $$('[data-udel]').forEach((b) => b.addEventListener('click', async () => {
    const u = users.find((x) => x.id == b.dataset.udel);
    if (!confirm(`Delete ${u.name}? They are logged out immediately and can't log in again.`)) return;
    try { await api('/users/' + u.id, { method: 'DELETE' }); toast('User deleted'); } catch (err) { toast(err.message, true); }
    loadUsers();
  }));
}

function userDialog(u) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  const isNew = !u;
  u = u || { name: '', role: 'user' };
  f.innerHTML = `<h2>${isNew ? 'New user' : 'Edit ' + esc(u.name)}</h2>
    <label>Name (used to log in) <input name="name" required maxlength="80" value="${esc(u.name)}" autocomplete="off"></label>
    <label>${isNew ? 'Password' : 'New password (leave blank to keep)'}
      <input name="password" type="text" minlength="8" ${isNew ? 'required' : ''} autocomplete="new-password" placeholder="At least 8 characters"></label>
    <div class="row" style="margin-top:0"><button type="button" id="gen-pw" class="link small">Generate a password for me</button></div>
    <label>Role <select name="role">
      <option value="user" ${u.role === 'user' ? 'selected' : ''}>User – can import, search and send</option>
      <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin – can also manage users</option>
    </select></label>
    <p class="small muted">Give the person the name and password. They can then change their password via <em>Change password</em> in the menu.</p>
    <div class="row"><button value="ok" class="primary">${isNew ? 'Add' : 'Save'}</button><button value="cancel" formnovalidate>Cancel</button></div>`;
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
      toast(isNew ? `${body.name} can now log in` : 'Saved');
    } catch (err) { toast(err.message, true); }
    loadUsers();
  };
  d.returnValue = ''; d.showModal();
}
$('#new-user').addEventListener('click', () => userDialog(null));

$('#change-password').addEventListener('click', () => {
  const d = $('#dialog');
  const f = $('#dialog-form');
  f.innerHTML = `<h2>Change password</h2>
    <label>Current password <input name="current" type="password" required autocomplete="current-password"></label>
    <label>New password <input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label>
    <label>Repeat new password <input name="again" type="password" required minlength="8" autocomplete="new-password"></label>
    <div class="row"><button value="ok" class="primary">Change password</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const b = Object.fromEntries(new FormData(f));
    if (b.password !== b.again) return toast("The new passwords don't match.", true);
    try { await api('/me/password', { body: { current: b.current, password: b.password } }); toast('Password changed'); } catch (err) { toast(err.message, true); }
  };
  d.returnValue = ''; d.showModal();
});

// ---------------- Contacts (table) ----------------
let contactsTimer;
$('#contacts-search').addEventListener('input', () => { clearTimeout(contactsTimer); contactsTimer = setTimeout(loadContactsTable, 200); });
$('#contacts-status').addEventListener('change', loadContactsTable);
$('#toggle-import').addEventListener('click', () => { $('#import-panel').hidden = !$('#import-panel').hidden; });
async function loadContactsTable() {
  const q = $('#contacts-search').value.trim();
  const status = $('#contacts-status').value;
  const { contacts, total } = await api(`/contacts?limit=500&q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}`);
  $('#contacts-count').textContent = `${total} ${total === 1 ? 'contact' : 'contacts'}` + (q || status ? ` · ${contacts.length} shown` : '');
  $('#contacts-table tbody').innerHTML = contacts.map((c) => `
    <tr class="clickable" data-id="${c.id}">
      <td><div class="name">${avatar(c.first_name, c.last_name)}${esc(c.first_name)} ${esc(c.last_name)}</div></td>
      <td>${esc(c.company)}</td>
      <td>${c.linkedin_url ? statusBadge(c.connection_status) : '<span class="chip neutral">No LinkedIn</span>'}</td>
      <td class="muted">${esc(c.title)}</td>
    </tr>`).join('') || `<tr><td colspan="4" class="empty-row">${total ? 'No matches.' : 'No contacts yet – click Import call list.'}</td></tr>`;
}
$('#contacts-table').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  switchTab('send');
  selectContact(Number(tr.dataset.id));
});

// ---------------- Templates ----------------
async function loadTemplates() { state.templates = (await api('/templates')).templates; }
function renderTemplateList() {
  $('#template-list').innerHTML = state.templates.map((t) => `
    <div class="template">
      <div class="t-head"><span class="sq c-purple">T</span>${esc(t.name)}</div>
      <pre>${esc(t.body)}</pre>
      ${t.invite_note ? `<div class="note"><strong>Connection request note:</strong> ${esc(t.invite_note)}</div>` : ''}
      <div class="actions"><button data-edit="${t.id}">Edit</button><button data-del="${t.id}" class="danger">Delete</button></div>
    </div>`).join('') || '<p class="muted">No templates yet.</p>';
  $$('[data-edit]').forEach((b) => b.addEventListener('click', () => editTemplate(state.templates.find((t) => t.id == b.dataset.edit))));
  $$('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Delete the template?')) return;
    await api('/templates/' + b.dataset.del, { method: 'DELETE' });
    await loadTemplates(); renderTemplateList();
  }));
}
function editTemplate(t) {
  const d = $('#dialog');
  const f = $('#dialog-form');
  t = t || { name: '', body: '', invite_note: '' };
  f.innerHTML = `<h2>${t.id ? 'Edit template' : 'New template'}</h2>
    <label>Name <input name="name" required value="${esc(t.name)}"></label>
    <label>Message <textarea name="body" rows="9" required>${esc(t.body)}</textarea></label>
    <label>Connection request note (optional, max ${state.me.inviteNoteMax} characters after placeholders are filled in)
      <textarea name="invite_note" rows="3">${esc(t.invite_note)}</textarea></label>
    <p class="small muted">Placeholders: {firstname} {lastname} {name} {company} {title} {meetingdate} {meetingtime} {booker}</p>
    <div class="row"><button value="ok" class="primary">Save</button><button value="cancel" formnovalidate>Cancel</button></div>`;
  d.onclose = async () => {
    if (d.returnValue !== 'ok') return;
    const body = Object.fromEntries(new FormData(f));
    try {
      await api('/templates' + (t.id ? '/' + t.id : ''), { method: t.id ? 'PUT' : 'POST', body });
      await loadTemplates(); renderTemplateList(); toast('Template saved');
    } catch (err) { toast(err.message, true); }
  };
  d.returnValue = ''; d.showModal();
}
$('#new-template').addEventListener('click', () => editTemplate(null));

// ---------------- Log ----------------
function renderWebhookStatus() {
  const w = state.me.webhook;
  $('#webhook-status').innerHTML = w
    ? `<span class="chip ok">Active</span> LinkedIn notifies the app immediately when someone accepts (since ${fmtDateTime(w.since)}). <button id="webhook-btn" class="link small">Reconnect</button>`
    : `<span class="chip warn">Not activated</span> Messages are then only sent during the daily check or when you click the button. <button id="webhook-btn" class="primary small">Activate</button>`;
  $('#webhook-btn').addEventListener('click', async (e) => {
    if (w && !confirm('Register the webhook with LinkupAPI again?')) return;
    e.target.disabled = true;
    try {
      await api('/settings/webhook', { body: {} });
      state.me = await api('/me');
      toast('Automatic follow-up activated');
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
      <td>${o.status === 'waiting_for_accept' ? `<button data-cancel="${o.id}" class="danger small">Cancel</button>` : ''}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="empty-row">Nothing sent yet.</td></tr>';
  $$('#log-table [data-cancel]').forEach((b) => b.addEventListener('click', () => cancelOutreach(b.dataset.cancel)));
}
$('#process-now').addEventListener('click', async () => {
  const btn = $('#process-now');
  btn.disabled = true;
  try {
    const r = await api('/outreach/process', { body: {} });
    toast(`${r.checked} checked, ${r.sent} ${r.sent === 1 ? 'message' : 'messages'} sent${r.errors ? `, ${r.errors} ${r.errors === 1 ? 'error' : 'errors'}` : ''}`);
    loadLog();
  } catch (err) { toast(err.message, true); }
  btn.disabled = false;
});

window.addEventListener('beforeunload', (e) => { if (state.dirty) e.preventDefault(); });

// ---------------- Start ----------------
(async () => {
  try { state.me = await api('/me'); enterApp(); } catch { showLogin(); }
})();
