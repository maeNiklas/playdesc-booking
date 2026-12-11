'use strict';

// playdesc admin: customers (each its own copy of the app) and invitations.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let me = null;
let current = null; // the customer being looked at

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'content-type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { show('#ad-login'); throw new Error('Please log in again.'); }
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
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

const toDate = (s) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
const fmt = (s) => (s ? toDate(s).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '');
const fmtDay = (s) => (s ? toDate(s).toLocaleDateString('en-GB', { dateStyle: 'medium' }) : '');

function show(sel) { ['#ad-login', '#ad-denied', '#ad-view'].forEach((v) => ($(v).hidden = v !== sel)); }

async function start() {
  try { me = await api('/me'); } catch { show('#ad-login'); return; }
  if (!me.platformAdmin) {
    $('#ad-denied-name').textContent = me.name;
    show('#ad-denied');
    return;
  }
  $('#ad-name').textContent = me.name;
  $('#ad-avatar').textContent = (me.name || '?').slice(0, 1).toUpperCase();
  $('#ad-avatar').className = 'avatar sm c-blue';
  show('#ad-view');
  const id = Number(new URLSearchParams(location.search).get('customer'));
  if (id) openCustomer(id); else showList();
}

$('#ad-login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#ad-login-error').textContent = '';
  try {
    await api('/login', { body: { name: f.get('name'), password: f.get('password') } });
    e.target.reset();
    start();
  } catch (err) { $('#ad-login-error').textContent = err.message; }
});
async function logout() {
  await api('/logout', { body: {} }).catch(() => {});
  me = null;
  show('#ad-login');
}
$('#ad-logout').addEventListener('click', logout);
$('#ad-denied-logout').addEventListener('click', logout);

// ---------- Opening a customer's app (as the platform admin) ----------
async function openApp(id) {
  try {
    await api(`/admin/tenants/${id}/open`, { body: {} });
    location.href = '/';
  } catch (err) { toast(err.message, true); }
}
$$('[data-ad-open]').forEach((b) => b.addEventListener('click', () => openApp(b.dataset.adOpen)));

// ---------- Customer list ----------
const STATUS = { active: ['Active', 'ok'], paused: ['Paused', 'warn'] };
function linkedinCell(t) {
  if (t.accountIds == null) return '<span class="muted">All other accounts</span>';
  if (!t.accountIds.length) return '<span class="chip warn">None yet</span>';
  return `${t.accountIds.length} ${t.accountIds.length === 1 ? 'account' : 'accounts'}${t.ownLinkupKey ? ' <span class="chip neutral">Own key</span>' : ''}`;
}

/** Your own company (customer 1) – its name is used in a few labels. */
let ownName = '';
function setOwnName(name) {
  if (!name) return;
  ownName = name;
  $('#ad-own-label').textContent = `Open ${name}'s app`;
  $('#ad-own-sq').textContent = name.slice(0, 1).toUpperCase();
  $$('.ad-own-name').forEach((el) => (el.textContent = name));
}

async function showList() {
  current = null;
  history.replaceState(null, '', '/admin');
  $('#ad-list').hidden = false;
  $('#ad-detail').hidden = true;
  $('#ad-crumb').textContent = 'Customers';
  const body = $('#ad-table tbody');
  body.innerHTML = '<tr><td colspan="7" class="empty-row">Loading…</td></tr>';
  try {
    const { tenants } = await api('/admin/tenants');
    setOwnName(tenants.find((t) => t.own)?.name);
    $('#ad-count').textContent = `${tenants.length} ${tenants.length === 1 ? 'customer' : 'customers'}. Each has its own copy of the app: its own users, Context, contacts, LinkedIn accounts and settings.`;
    body.innerHTML = tenants.map((t) => {
      const [lbl, cls] = STATUS[t.status] || [t.status, 'neutral'];
      return `<tr class="ad-row" data-id="${t.id}">
        <td><strong>${esc(t.name)}</strong>${t.own ? ' <span class="chip info">You</span>' : ''}<div class="muted small">Added ${esc(fmtDay(t.createdAt))}</div></td>
        <td><span class="chip ${cls}">${lbl}</span></td>
        <td>${t.users}</td>
        <td>${t.pendingInvites || '<span class="muted">–</span>'}</td>
        <td>${linkedinCell(t)}</td>
        <td class="muted">${t.lastLogin ? fmt(t.lastLogin) : 'Never'}</td>
        <td><div class="actions"><button data-open-app="${t.id}">Open app</button><button data-manage="${t.id}" class="primary">Manage</button></div></td>
      </tr>`;
    }).join('');
    $$('[data-manage]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openCustomer(Number(b.dataset.manage)); }));
    $$('[data-open-app]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); openApp(b.dataset.openApp); }));
    $$('.ad-row').forEach((r) => r.addEventListener('click', () => openCustomer(Number(r.dataset.id))));
  } catch (err) {
    body.innerHTML = `<tr><td colspan="7" class="empty-row">${esc(err.message)}</td></tr>`;
  }
}
$('[data-ad-nav="list"]').addEventListener('click', showList);
$('#ad-back').addEventListener('click', showList);

$('#ad-new').addEventListener('click', async () => {
  const name = prompt('Name of the new customer (e.g. the company name):');
  if (!name || !name.trim()) return;
  try {
    const { tenant } = await api('/admin/tenants', { body: { name: name.trim() } });
    toast(`${tenant.name} created`);
    openCustomer(tenant.id);
  } catch (err) { toast(err.message, true); }
});

// ---------- One customer ----------
async function openCustomer(id) {
  $('#ad-list').hidden = true;
  $('#ad-detail').hidden = false;
  $('#ad-invite-result').hidden = true;
  history.replaceState(null, '', `/admin?customer=${id}`);
  let d;
  try { d = await api(`/admin/tenants/${id}`); } catch (err) { toast(err.message, true); showList(); return; }
  current = d;
  const t = d.tenant;
  if (t.own) setOwnName(t.name);
  $('#ad-crumb').textContent = t.name;
  $('#ad-d-name').innerHTML = `${esc(t.name)} <span class="chip ${(STATUS[t.status] || [])[1] || 'neutral'}">${(STATUS[t.status] || [t.status])[0]}</span>`;
  $('#ad-d-meta').textContent = t.own
    ? `This is ${t.name}, your own company – your own copy of the app.`
    : `Added ${fmtDay(t.createdAt)}${t.createdBy ? ' by ' + t.createdBy : ''}.`;
  $('#ad-d-status').textContent = t.status === 'paused' ? 'Activate' : 'Pause';
  $('#ad-d-status').hidden = t.own;
  $('#ad-danger').hidden = t.own;

  // AI
  $('#ad-d-ai').innerHTML = !d.ai ? '<span class="chip bad">Unknown</span>'
    : d.ai.own ? '<span class="chip ok">Own key</span> The customer uses its own AI key.'
      : d.ai.shared ? `<span class="chip info">Shared key</span> The customer uses ${esc(ownName || 'your company')}'s AI key.`
        : `<span class="chip warn">No key</span> No AI key – add one in ${esc(ownName || 'your company')}'s Settings or in the customer's app.`;

  // People: users and invitations
  const now = Date.now();
  const inviteState = (i) => (i.used_at ? ['Accepted', 'ok'] : i.revoked_at ? ['Revoked', 'neutral']
    : toDate(i.expires_at).getTime() < now ? ['Expired', 'neutral'] : ['Invited', 'warn']);
  const rows = [
    ...d.users.map((u) => `<tr>
      <td><strong>${esc(u.name)}</strong>${u.fixed ? ' <span class="chip neutral">Fixed</span>' : ''}</td>
      <td>${u.role === 'admin' ? 'Admin' : 'User'}</td>
      <td class="muted">${u.fixed ? 'Fixed account (Vercel)' : u.last_login_at ? 'Last login ' + fmt(u.last_login_at) : 'Never logged in'}</td>
      <td class="muted">${u.fixed ? '–' : fmtDay(u.created_at)}</td><td></td></tr>`),
    ...d.invites.filter((i) => !i.used_at).map((i) => {
      const [lbl, cls] = inviteState(i);
      const open = lbl === 'Invited';
      return `<tr>
        <td>${esc(i.name || i.email || '(no name)')}${i.name && i.email ? `<div class="muted small">${esc(i.email)}</div>` : ''}</td>
        <td>${i.role === 'admin' ? 'Admin' : 'User'}</td>
        <td><span class="chip ${cls}">${lbl}</span> <span class="muted small">${open ? 'expires ' + fmtDay(i.expires_at) : ''}</span></td>
        <td class="muted">${fmtDay(i.created_at)}</td>
        <td>${open ? `<div class="actions"><button data-revoke="${i.id}" class="danger">Revoke</button></div>` : ''}</td></tr>`;
    }),
  ];
  $('#ad-people tbody').innerHTML = rows.length ? rows.join('') : '<tr><td colspan="5" class="empty-row">No one yet – invite someone above.</td></tr>';
  $$('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Revoke this invitation? The link stops working.')) return;
    try { await api(`/admin/invites/${b.dataset.revoke}`, { method: 'DELETE' }); toast('Invitation revoked'); } catch (err) { toast(err.message, true); }
    openCustomer(t.id);
  }));

  renderLinkedin(d);
}

function renderLinkedin(d) {
  const t = d.tenant;
  const all = t.accountIds == null;
  $('#ad-li-all-row').hidden = !t.own;
  $('#ad-li-form').elements.all.checked = all;
  $('#ad-key-state').textContent = t.ownLinkupKey ? 'Set' : 'Not set – uses the default key';
  $('#ad-key-clear').hidden = !t.ownLinkupKey;
  $('#ad-li-error').textContent = d.accountsError || '';
  if (!d.accounts.length) {
    $('#ad-li-list').innerHTML = `<p class="muted small">${d.accountsError ? '' : 'No LinkedIn accounts on this LinkupAPI key yet.'}</p>`;
    return;
  }
  const mine = new Set(all ? [] : t.accountIds);
  $('#ad-li-list').innerHTML = `<table class="grid ad-li"><thead><tr><th>Belongs to ${esc(t.name)}</th><th>Main</th><th>Status</th><th>Now used by</th></tr></thead><tbody>${
    d.accounts.map((a) => {
      const elsewhere = a.usedBy.filter((n) => n !== t.name && !n.startsWith(t.name + ' ('));
      return `<tr>
        <td><label class="ad-check"><input type="checkbox" name="acc" value="${esc(a.id)}" ${mine.has(a.id) ? 'checked' : ''}> <span><strong>${esc(a.name || '(unnamed)')}</strong><span class="muted small"> · ${esc(a.id)}</span></span></label></td>
        <td><input type="radio" name="main" value="${esc(a.id)}" ${t.mainAccountId === a.id ? 'checked' : ''} aria-label="Main account"></td>
        <td><span class="chip ${a.status === 'connected' ? 'ok' : 'warn'}">${esc(a.status || '–')}</span></td>
        <td class="muted small">${elsewhere.length ? esc(elsewhere.join(', ')) : '–'}</td></tr>`;
    }).join('')}</tbody></table>`;
  syncAllToggle();
}
function syncAllToggle() {
  const all = $('#ad-li-form').elements.all.checked && current?.tenant.own;
  $$('#ad-li-list input').forEach((i) => (i.disabled = !!all));
}
$('#ad-li-form').elements.all.addEventListener('change', syncAllToggle);

$('#ad-li-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = current.tenant;
  const f = e.target;
  const all = t.own && f.elements.all.checked;
  const accountIds = all ? null : $$('input[name=acc]:checked', f).map((i) => i.value);
  const main = $('input[name=main]:checked', f)?.value || null;
  const mainAccountId = all ? main : (accountIds.includes(main) ? main : accountIds[0] || null);
  try {
    await api(`/admin/tenants/${t.id}`, { method: 'PUT', body: { accountIds, mainAccountId } });
    toast('LinkedIn accounts saved');
    openCustomer(t.id);
  } catch (err) { toast(err.message, true); }
});

$('#ad-key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = e.target.elements.key.value.trim();
  if (!key) return;
  try {
    await api(`/admin/tenants/${current.tenant.id}`, { method: 'PUT', body: { linkupApiKey: key } });
    e.target.reset();
    toast('LinkupAPI key saved');
    openCustomer(current.tenant.id);
  } catch (err) { toast(err.message, true); }
});
$('#ad-key-clear').addEventListener('click', async () => {
  if (!confirm('Remove the customer\'s own LinkupAPI key? It will use the default key instead.')) return;
  try {
    await api(`/admin/tenants/${current.tenant.id}`, { method: 'PUT', body: { linkupApiKey: '' } });
    toast('Key removed');
    openCustomer(current.tenant.id);
  } catch (err) { toast(err.message, true); }
});

$('#ad-invite-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const { link } = await api(`/admin/tenants/${current.tenant.id}/invites`, {
      body: { email: f.get('email'), name: f.get('name'), role: f.get('role') },
    });
    e.target.reset();
    const id = current.tenant.id;
    await openCustomer(id);
    $('#ad-invite-link').value = link;
    $('#ad-invite-result').hidden = false;
    $('#ad-invite-link').select();
  } catch (err) { toast(err.message, true); }
});
$('#ad-invite-copy').addEventListener('click', async () => {
  const v = $('#ad-invite-link').value;
  try { await navigator.clipboard.writeText(v); toast('Link copied'); } catch { $('#ad-invite-link').select(); toast('Select the link and copy it'); }
});

$('#ad-d-open').addEventListener('click', () => openApp(current.tenant.id));
$('#ad-d-rename').addEventListener('click', async () => {
  const name = prompt('New name:', current.tenant.name);
  if (!name || !name.trim() || name.trim() === current.tenant.name) return;
  try { await api(`/admin/tenants/${current.tenant.id}`, { method: 'PUT', body: { name: name.trim() } }); toast('Renamed'); } catch (err) { toast(err.message, true); }
  openCustomer(current.tenant.id);
});
$('#ad-d-status').addEventListener('click', async () => {
  const t = current.tenant;
  const pause = t.status !== 'paused';
  if (pause && !confirm(`Pause ${t.name}? Its users are logged out and can't log in, and nothing runs for it until you activate it again.`)) return;
  try { await api(`/admin/tenants/${t.id}`, { method: 'PUT', body: { status: pause ? 'paused' : 'active' } }); toast(pause ? 'Paused' : 'Activated'); } catch (err) { toast(err.message, true); }
  openCustomer(t.id);
});
$('#ad-d-delete').addEventListener('click', async () => {
  const t = current.tenant;
  const typed = prompt(`This deletes ${t.name} and all of its data for good.\n\nType the customer's name to confirm:`);
  if (typed == null) return;
  try {
    await api(`/admin/tenants/${t.id}`, { method: 'DELETE', body: { confirm: typed } });
    toast(`${t.name} deleted`);
    showList();
  } catch (err) { toast(err.message, true); }
});

start();
