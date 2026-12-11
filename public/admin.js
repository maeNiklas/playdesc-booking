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
const fmtYmd = (d) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { dateStyle: 'medium' }) : '');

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
  body.innerHTML = '<tr><td colspan="9" class="empty-row">Loading…</td></tr>';
  try {
    const { tenants, pricing } = await api('/admin/tenants');
    loadStripeStatus();
    setOwnName(tenants.find((t) => t.own)?.name);
    const paying = tenants.filter((t) => t.billing && t.status === 'active');
    const mrr = paying.reduce((n, t) => n + t.billing.monthly, 0);
    $('#ad-count').textContent = `${tenants.length} ${tenants.length === 1 ? 'customer' : 'customers'} · ${paying.length} paying, ${kr(mrr)} per month in total`
      + (pricing ? ` (${kr(pricing.base)}/month incl. ${pricing.included} LinkedIn accounts, ${kr(pricing.extra)}/month per extra account).` : '.')
      + ' Each has its own copy of the app: its own users, Context, contacts, LinkedIn accounts and settings.';
    body.innerHTML = tenants.map((t) => {
      const [lbl, cls] = STATUS[t.status] || [t.status, 'neutral'];
      return `<tr class="ad-row" data-id="${t.id}">
        <td><strong>${esc(t.name)}</strong>${t.own ? ' <span class="chip info">You</span>' : ''}<div class="muted small">${t.contactName || t.contactEmail ? esc([t.contactName, t.contactEmail].filter(Boolean).join(' · ')) : `Added ${esc(fmtDay(t.createdAt))}`}</div></td>
        <td>${planChip(t)}</td>
        <td>${priceCell(t)}</td>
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
    body.innerHTML = `<tr><td colspan="9" class="empty-row">${esc(err.message)}</td></tr>`;
  }
}
/** Is Stripe ready: key in Vercel, webhook registered? */
async function loadStripeStatus() {
  const box = $('#ad-stripe');
  try {
    const s = await api('/admin/stripe');
    box.innerHTML = !s.configured
      ? '<span class="chip warn">Stripe not connected</span> Card payments need <code>STRIPE_SECRET_KEY</code> in Vercel (Settings → Environment Variables). Until then, customers that must pay by card see "contact playdesc".'
      : `<span class="chip ${s.mock ? 'warn' : 'ok'}">${s.mock ? 'Stripe test mode (fake)' : 'Stripe connected'}</span> `
        + (s.webhook ? 'Webhook active – renewals, failed payments and cancellations update access automatically.'
          : 'Payments work, but register the webhook so renewals, failed payments and cancellations update access automatically. <button class="small primary" id="ad-stripe-hook">Register webhook</button>');
    const b = $('#ad-stripe-hook');
    if (b) b.addEventListener('click', async () => { b.disabled = true; try { await api('/admin/stripe/webhook', { body: {} }); toast('Stripe webhook registered'); loadStripeStatus(); } catch (err) { toast(err.message, true); b.disabled = false; } });
  } catch (err) { box.textContent = `Stripe: ${err.message}`; }
}
$('[data-ad-nav="list"]').addEventListener('click', showList);
$('#ad-back').addEventListener('click', showList);

const kr = (n) => `${Number(n).toLocaleString('sv-SE')} kr`;
/** The monthly price: base fee incl. N accounts, plus each extra account. */
function priceCell(t) {
  if (!t.billing) return '<span class="muted">–</span>';
  const b = t.billing;
  return `<strong>${kr(b.monthly)}</strong><div class="muted small">${b.extraAccounts ? `${kr(b.base)} + ${b.extraAccounts} × ${kr(b.extra)}` : `up to ${b.included} accounts`}</div>`;
}
const ACCESS_CHIP = {
  trial: (t) => `<span class="chip warn" title="Free until then – after that the customer must pay by card">Free until ${esc(fmtYmd(t.paidFrom))}</span>${t.access.subscribed ? ' <span class="chip ok">Card added</span>' : ''}`,
  subscribed: (t) => `<span class="chip ok">Paid · card</span>${t.access.pastDue ? ' <span class="chip bad">Payment failed</span>' : ''}`,
  payment_required: () => '<span class="chip bad" title="The customer\'s users only see the payment page">Locked – not paid</span>',
};
const planChip = (t) => (t.access && ACCESS_CHIP[t.access.state] ? ACCESS_CHIP[t.access.state](t) : planChipBase(t));
const planChipBase = (t) => (t.own ? '<span class="muted">–</span>' : t.plan === 'free' ? '<span class="chip neutral">Free</span>' : '<span class="chip ok">Paid</span>');

// ---------- New customer / edit details (one form) ----------
let custEditing = null; // the customer being edited, or null for a new one
let custCreated = null;
function openCustomerForm(t = null) {
  custEditing = t;
  const f = $('#ad-cust-form');
  f.reset();
  f.hidden = false;
  $('#ad-cust-done').hidden = true;
  $('#ad-cust-error').textContent = '';
  $('#ad-cust-title').textContent = t ? `Edit ${t.name}` : 'New customer';
  $('#ad-cust-submit').textContent = t ? 'Save' : 'Create customer';
  $('#ad-cust-send-row').hidden = !!t;
  // Your own company has no contact person or plan to set.
  const own = !!t?.own;
  $$('[name=contactName], [name=contactEmail]', f).forEach((i) => { i.required = !t; i.closest('label').hidden = own; });
  $('.ad-plan', f).hidden = own;
  if (t) {
    f.name.value = t.name;
    f.contactName.value = t.contactName || '';
    f.contactEmail.value = t.contactEmail || '';
    f.notes.value = t.notes || '';
    $(`[name=plan][value=${t.plan === 'free' ? 'free' : 'paid'}]`, f).checked = true;
    f.paidFrom.value = t.paidFrom || '';
    f.billingMethod.value = t.billingMethod || 'invoice';
  }
  syncPlanFields();
  $('#ad-cust-dialog').showModal();
  f.name.focus();
}
/** Free accounts can get a date when they become paid; paid accounts pick invoice or card. */
function syncPlanFields() {
  const f = $('#ad-cust-form');
  const free = $('[name=plan]:checked', f)?.value === 'free';
  $('#ad-paidfrom-row').hidden = !free;
  $('#ad-method-row').hidden = free;
}
$$('#ad-cust-form [name=plan]').forEach((r) => r.addEventListener('change', syncPlanFields));
$('#ad-new').addEventListener('click', () => openCustomerForm(null));
$('#ad-cust-cancel').addEventListener('click', () => $('#ad-cust-dialog').close());
$('#ad-cust-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = {
    name: f.name.value.trim(), contactName: f.contactName.value.trim(), contactEmail: f.contactEmail.value.trim(),
    plan: $('[name=plan]:checked', f)?.value || 'paid', notes: f.notes.value.trim(),
  };
  if (body.plan === 'free') body.paidFrom = f.paidFrom.value || '';
  else { body.billingMethod = f.billingMethod.value; body.paidFrom = ''; }
  const btn = $('#ad-cust-submit');
  btn.disabled = true;
  $('#ad-cust-error').textContent = '';
  try {
    if (custEditing) {
      if (custEditing.own) { delete body.contactName; delete body.contactEmail; delete body.plan; delete body.paidFrom; delete body.billingMethod; }
      await api(`/admin/tenants/${custEditing.id}`, { method: 'PUT', body });
      $('#ad-cust-dialog').close();
      toast('Saved');
      openCustomer(custEditing.id);
      return;
    }
    const r = await api('/admin/tenants', { body: { ...body, sendInvite: f.sendInvite.checked } });
    custCreated = r.tenant;
    const inv = r.invitation;
    f.hidden = true;
    $('#ad-cust-done').hidden = false;
    $('#ad-cust-done-title').textContent = `${r.tenant.name} is created`;
    const showLink = inv && !inv.email.sent;
    $('#ad-cust-done-linkbox').hidden = !showLink;
    if (showLink) $('#ad-cust-done-link').value = inv.link;
    $('#ad-cust-done-text').innerHTML = !inv ? 'No invitation was created.'
      : inv.email.sent ? `✓ An invitation was emailed to <strong>${esc(inv.email.to)}</strong>. When ${esc((r.tenant.contactName || 'they').split(' ')[0])} has chosen a login, they can invite their colleagues under <em>Users</em>.`
        : inv.email.skipped ? 'No email was sent. Send this link to the contact person yourself:'
          : `<span class="error">The email could not be sent: ${esc(inv.email.error)}</span><br>Send this link to the contact person yourself:`;
  } catch (err) {
    $('#ad-cust-error').textContent = err.message;
  } finally { btn.disabled = false; }
});
$('#ad-cust-done-copy').addEventListener('click', () => copyText($('#ad-cust-done-link')));
$('#ad-cust-done-open').addEventListener('click', () => {
  const t = custCreated;
  custCreated = null;
  $('#ad-cust-dialog').close();
  if (t) openCustomer(t.id);
});
// Closed with Esc after creating: refresh the list so the new customer shows up.
$('#ad-cust-dialog').addEventListener('close', () => { if (custCreated) { custCreated = null; if (!current) showList(); } });
async function copyText(input) {
  try { await navigator.clipboard.writeText(input.value); toast('Link copied'); } catch { input.select(); toast('Select the link and copy it'); }
}
const emailState = (i) => (!i.email ? '' : i.email_sent_at ? `<div class="muted small">Emailed ${fmt(i.email_sent_at)}</div>`
  : i.email_error ? `<div class="small error" title="${esc(i.email_error)}">Email not sent</div>` : '');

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
    : [`${t.access?.state === 'trial' ? `Free until ${fmtYmd(t.paidFrom)}, then paid by card` : t.access?.state === 'payment_required' ? 'Locked until the customer pays by card' : t.access?.state === 'subscribed' ? 'Paid by card (Stripe)' : t.plan === 'free' ? 'Free' : 'Paid (invoice)'} account${t.billing ? ` – ${kr(t.billing.monthly)}/month (${t.billing.accounts} LinkedIn ${t.billing.accounts === 1 ? 'account' : 'accounts'})` : ''}`, [t.contactName, t.contactEmail].filter(Boolean).join(', '),
      `added ${fmtDay(t.createdAt)}${t.createdBy ? ' by ' + t.createdBy : ''}`].filter(Boolean).join(' · ') + (t.notes ? ` · ${t.notes}` : '');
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
        <td><span class="chip ${cls}">${lbl}</span> <span class="muted small">${open ? 'expires ' + fmtDay(i.expires_at) : ''}</span>${emailState(i)}</td>
        <td class="muted">${fmtDay(i.created_at)}</td>
        <td>${!i.revoked_at ? `<div class="actions">${i.email ? `<button data-resend="${i.id}">Send again</button>` : ''}${open ? `<button data-revoke="${i.id}" class="danger">Revoke</button>` : ''}</div>` : ''}</td></tr>`;
    }),
  ];
  $('#ad-people tbody').innerHTML = rows.length ? rows.join('') : '<tr><td colspan="5" class="empty-row">No one yet – invite someone above.</td></tr>';
  $$('[data-resend]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await api(`/admin/invites/${b.dataset.resend}/resend`, { body: {} });
      await openCustomer(t.id);
      showInviteResult(r);
    } catch (err) { toast(err.message, true); b.disabled = false; }
  }));
  $$('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Revoke this invitation? The link stops working.')) return;
    try { await api(`/admin/invites/${b.dataset.revoke}`, { method: 'DELETE' }); toast('Invitation revoked'); } catch (err) { toast(err.message, true); }
    openCustomer(t.id);
  }));

  renderLinkedin(d);
  renderMcp(t.id);
}

// ---------------- MCP connector ----------------
function mcpRows(list, attr) {
  if (!list.length) return '<p class="small muted">No connector links yet.</p>';
  const when = (d) => (d ? new Date(d).toLocaleString() : 'never');
  return `<table class="grid"><thead><tr><th>Name</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${list.map((c) => `
    <tr><td>${esc(c.name)}</td><td class="small">${esc(when(c.createdAt))}${c.createdBy ? ` · ${esc(c.createdBy)}` : ''}</td><td class="small">${esc(when(c.lastUsedAt))}</td>
    <td><button type="button" class="small danger" ${attr}="${c.id}">Revoke</button></td></tr>`).join('')}</tbody></table>`;
}

async function renderMcp(tenantId) {
  $('#ad-mcp-result').hidden = true;
  $('#ad-mcp').dataset.tenant = tenantId;
  try {
    const { connectors } = await api(`/admin/tenants/${tenantId}/mcp`);
    $('#ad-mcp-list').innerHTML = mcpRows(connectors, 'data-ad-mcp-revoke');
    document.querySelectorAll('[data-ad-mcp-revoke]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Revoke this connector link? It stops working straight away.')) return;
      try { await api(`/admin/tenants/${tenantId}/mcp/${b.dataset.adMcpRevoke}`, { method: 'DELETE' }); toast('Connector revoked'); } catch (err) { toast(err.message, true); }
      renderMcp(tenantId);
    }));
  } catch (err) { $('#ad-mcp-list').innerHTML = `<p class="small error">${esc(err.message)}</p>`; }
}
$('#ad-mcp-new').addEventListener('click', async () => {
  const tenantId = $('#ad-mcp').dataset.tenant;
  const name = prompt('Name for the connector (e.g. who uses it):', 'Claude');
  if (name === null) return;
  try {
    const r = await api(`/admin/tenants/${tenantId}/mcp`, { body: { name } });
    await renderMcp(tenantId);
    $('#ad-mcp-link').value = r.url;
    $('#ad-mcp-result').hidden = false;
  } catch (err) { toast(err.message, true); }
});
$('#ad-mcp-copy').addEventListener('click', () => { $('#ad-mcp-link').select(); navigator.clipboard?.writeText($('#ad-mcp-link').value); toast('Link copied'); });

function renderLinkedin(d) {
  const t = d.tenant;
  const all = false; // every customer has its own explicit list of accounts
  $('#ad-li-all-row').hidden = true;
  $('#ad-li-form').elements.all.checked = all;
  $('#ad-key-state').textContent = t.ownLinkupKey ? 'Set' : 'Not set – uses the default key';
  $('#ad-key-clear').hidden = !t.ownLinkupKey;
  $('#ad-li-error').textContent = d.accountsError || '';
  if (!d.accounts.length) {
    $('#ad-li-list').innerHTML = `<p class="muted small">${d.accountsError ? '' : 'No LinkedIn accounts on this LinkupAPI key yet.'}</p>`;
    return;
  }
  const mine = new Set(all ? [] : t.accountIds);
  const row = (a) => {
    const elsewhere = a.usedBy.filter((n) => n !== t.name && !n.startsWith(t.name + ' ('));
    return `<tr>
      <td><label class="ad-check"><input type="checkbox" name="acc" value="${esc(a.id)}" ${mine.has(a.id) ? 'checked' : ''}> <span><strong>${esc(a.name || '(unnamed)')}</strong><span class="muted small"> · ${esc(a.id)}</span></span></label></td>
      <td><input type="radio" name="main" value="${esc(a.id)}" ${t.mainAccountId === a.id ? 'checked' : ''} aria-label="Main account"></td>
      <td><span class="chip ${a.status === 'connected' ? 'ok' : 'warn'}">${esc(a.status || '–')}</span></td>
      <td class="muted small">${elsewhere.length ? esc(elsewhere.join(', ')) : '–'}</td>
      <td>${mine.has(a.id) || (all && !elsewhere.length) ? `<button type="button" class="small danger" data-ad-disconnect="${esc(a.id)}" data-name="${esc(a.name || a.id)}">Disconnect</button>` : ''}</td></tr>`;
  };
  const table = (list, head) => `<table class="grid ad-li"><thead><tr><th>${head}</th><th>Main</th><th>Status</th><th>Now used by</th><th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table>`;
  const bindDisconnect = () => $$('[data-ad-disconnect]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Disconnect ${b.dataset.name} from ${t.name}?\n\nThe LinkedIn account is logged out of LinkupAPI and removed from ${t.name}. Nothing can be sent from it until someone connects it again. Contacts and history are kept.`)) return;
    b.disabled = true;
    try {
      await api(`/admin/tenants/${t.id}/linkedin/${encodeURIComponent(b.dataset.adDisconnect)}/disconnect`, { body: {} });
      toast(`${b.dataset.name} disconnected`);
    } catch (err) { toast(err.message, true); }
    openCustomer(t.id);
  }));
  if (t.own) {
    $('#ad-li-desc').textContent = 'Pick which LinkedIn accounts (connected in LinkupAPI) belong to your company. The main account is used for searches and messages.';
    $('#ad-li-list').innerHTML = table(d.accounts, `Belongs to ${esc(t.name)}`);
    $('#ad-li-save').hidden = false;
    syncAllToggle();
    bindDisconnect();
    return;
  }
  // Another customer: only its own accounts. Accounts of other customers (e.g. yours) stay out of sight
  // unless you explicitly want to move one over.
  const own = d.accounts.filter((a) => mine.has(a.id));
  const others = d.accounts.filter((a) => !mine.has(a.id));
  const who = (t.contactName || '').split(' ')[0] || 'the customer';
  $('#ad-li-desc').textContent = `The LinkedIn accounts ${t.name} uses. Each person at ${t.name} connects their own LinkedIn as the first step after logging in, and it shows up here automatically. The main account is used for searches.`;
  $('#ad-li-list').innerHTML = (own.length ? table(own, `${esc(t.name)}'s accounts`)
    : `<p class="muted small ad-li-empty">No LinkedIn account yet. When ${esc(who)} logs in, the first step is to connect their own LinkedIn – it then appears here.</p>`)
    + (others.length ? `<details class="ad-li-move"><summary class="small">Move an account from another customer (${others.length})</summary>
        <p class="muted small">Only if an account that belongs to someone else should be used by ${esc(t.name)} instead. Ticking it takes it away from where it's used now.</p>
        ${table(others, 'Account')}</details>` : '');
  $('#ad-li-save').hidden = !own.length;
  bindDisconnect();
  const move = $('.ad-li-move');
  if (move) move.addEventListener('toggle', () => { $('#ad-li-save').hidden = !own.length && !move.open; });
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
  const all = false;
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
    const r = await api(`/admin/tenants/${current.tenant.id}/invites`, {
      body: { email: f.get('email'), name: f.get('name'), role: f.get('role') },
    });
    e.target.reset();
    await openCustomer(current.tenant.id);
    showInviteResult(r);
  } catch (err) { toast(err.message, true); }
});
function showInviteResult(r) {
  $('#ad-invite-link').value = r.link;
  $('#ad-invite-status').innerHTML = r.email.sent ? `✓ Emailed to <strong>${esc(r.email.to)}</strong>. You can also send the link yourself:`
    : r.email.skipped ? '<strong>Send this link to the person</strong> (email, LinkedIn, Slack …):'
      : `<span class="error">The email could not be sent: ${esc(r.email.error)}</span> Send this link yourself:`;
  $('#ad-invite-result').hidden = false;
  if (r.email.sent) toast(`Invitation emailed to ${r.email.to}`);
}
$('#ad-invite-copy').addEventListener('click', () => copyText($('#ad-invite-link')));

$('#ad-d-open').addEventListener('click', () => openApp(current.tenant.id));
$('#ad-d-edit').addEventListener('click', () => openCustomerForm(current.tenant));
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
