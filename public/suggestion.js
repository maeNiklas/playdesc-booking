// The window that shows what a suggested inbox reply was based on, and lets the user run a new web search
// (ChatGPT) about the company and write a new suggestion with it.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('playdesc-reply') : null;
const st = { id: Number(new URLSearchParams(location.search).get('id')), data: null, poll: null, busy: false };

async function api(path, body) {
  const res = await fetch('/api' + path, { method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('You are logged out. Log in to playdesc in the other window and reload this page.');
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}
let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast' + (isError ? ' error' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), isError ? 7000 : 4000);
}
const linkify = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? `<a href="${esc(x.href)}" target="_blank" rel="noopener noreferrer">${esc(x.hostname.replace(/^www\./, ''))}</a>` : ''; } catch { return ''; } };

function researchHtml(r, d) {
  const company = d.company || 'the company';
  const intro = `<p class="muted small">A new search lets ChatGPT look on the web for what ${esc(company)} is working on right now that relates to your Context and to what you and ${esc((d.name || '').split(' ')[0] || 'they')} are talking about. It takes 1–3 minutes and uses your ChatGPT (OpenAI) key.</p>`;
  const runBtn = (label) => `<button type="button" class="${r ? '' : 'primary'}" id="sg-research"${st.busy ? ' disabled' : ''}>${label}</button>`;
  if (!r) return `${intro}<div class="sg-actions">${runBtn('Run a new ChatGPT search')}</div>`;
  if (r.status === 'running') {
    return `<div class="sg-running"><span class="spinner"></span><div><strong>Searching the web…</strong><div class="muted small">Started ${fmt(r.createdAt)}. Usually 1–3 minutes – you can keep this window open or come back later.</div></div></div>`;
  }
  if (r.status === 'failed') return `<div class="notice">The search failed: ${esc(r.error || 'unknown error')}</div>${intro}<div class="sg-actions">${runBtn('Try again')}</div>`;
  const res = r.result || {};
  const used = d.sections.find((s) => s.key === 'research')?.researchId === r.id;
  const findings = (res.findings || []).map((f) => `<li><strong>${esc(f.title)}</strong>${f.date ? ` <span class="muted small">${esc(f.date)}</span>` : ''}
      <div>${esc(f.detail)}</div>
      ${f.relevance ? `<div class="muted small">Why it matters: ${esc(f.relevance)}</div>` : ''}
      ${f.source_url ? `<div class="small">${linkify(f.source_url)}</div>` : ''}</li>`).join('');
  return `<div class="sg-research-meta muted small">Search from ${fmt(r.finishedAt || r.createdAt)}${r.createdBy ? ` by ${esc(r.createdBy)}` : ''} · identity match: ${esc(res.identity?.confidence || '?')}${res.identity?.confidence === 'low' && res.identity?.note ? ` – ${esc(res.identity.note)}` : ''}</div>
    ${res.summary ? `<p>${esc(res.summary)}</p>` : ''}
    ${res.company?.what_they_do ? `<p class="small"><strong>${esc(res.company.name || company)}</strong> – ${esc(res.company.what_they_do)} ${res.company.website ? linkify(res.company.website) : ''}</p>` : ''}
    ${findings ? `<ol class="sg-findings">${findings}</ol>` : '<p class="muted">The search found nothing worth using.</p>'}
    ${res.openers?.length ? `<div class="small"><strong>Ideas for what to say</strong><ul>${res.openers.map((o) => `<li>${esc(o)}</li>`).join('')}</ul></div>` : ''}
    ${used ? '<p class="muted small">This search was used for the suggestion above.</p>' : `<div class="notice info">This search is newer than the suggestion above. Write a new suggestion to use it.</div>`}
    <div class="sg-actions">${used ? '' : `<button type="button" class="primary" id="sg-again"${st.busy ? ' disabled' : ''}>Write a new suggestion with this search</button>`}${runBtn('Run a new search')}</div>`;
}

function render() {
  const d = st.data;
  $('#sg-when').textContent = `Suggested ${fmt(d.createdAt)}`;
  document.title = `Suggested reply to ${d.name || 'contact'} – playdesc`;
  const sections = d.sections.map((s) => {
    const empty = s.key === 'context' ? !s.docs?.length : !String(s.text || '').trim();
    const body = s.key === 'context'
      ? (s.docs?.length ? s.docs.map((doc) => `<details class="sg-doc"><summary>${esc(doc.name)}</summary><div class="sg-text">${esc(doc.content)}</div></details>`).join('') : '<p class="muted small">No Context documents are switched on.</p>')
      : (empty ? `<p class="muted small">${s.key === 'research' ? 'No web research was used – run a search above.' : 'Nothing known.'}</p>` : `<div class="sg-text">${esc(s.text)}</div>`);
    return `<details class="sg-sec"${['status', 'conversation'].includes(s.key) ? ' open' : ''}><summary><span>${esc(s.title)}</span>${empty ? '<span class="chip neutral">Nothing</span>' : '<span class="chip ok">Used</span>'}</summary>${body}</details>`;
  }).join('');
  $('#sg-root').innerHTML = `
    <h1>Suggested reply to ${esc(d.name || 'Unknown')}</h1>
    <p class="muted">${esc([d.headline, d.accountName ? `conversation with ${d.accountName}` : ''].filter(Boolean).join(' · '))}</p>
    <section class="card sg-card">
      <div class="sg-reply">${esc(d.text)}</div>
      ${d.note ? `<p class="muted small">${esc(d.note)}</p>` : ''}
      <div class="sg-actions"><button type="button" class="primary" id="sg-use">Put in the reply box</button><button type="button" id="sg-copy">Copy</button></div>
    </section>
    <section class="card sg-card">
      <h2>Web research about ${esc(d.company || 'the company')}</h2>
      <div id="sg-research-box">${researchHtml(d.research, d)}</div>
    </section>
    <section class="card sg-card">
      <h2>What the suggestion was based on</h2>
      <p class="muted small">Everything below was given to the AI${d.provider && d.provider !== 'mock' ? ` (${esc(d.provider)}${d.model ? `, ${esc(d.model)}` : ''})` : ''}, together with the rules for how to write a reply.</p>
      ${sections}
    </section>`;
  $('#sg-use').addEventListener('click', () => {
    if (!channel) { toast('Your browser cannot send it to the other window – use Copy instead.', true); return; }
    channel.postMessage({ type: 'use', threadId: d.threadId, suggestionId: d.id, text: d.text, note: d.note });
    toast('Put in the reply box in playdesc');
  });
  $('#sg-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(d.text); toast('Copied'); } catch { toast('Could not copy – select the text and copy it.', true); }
  });
  bindResearch();
}
function bindResearch() {
  const run = $('#sg-research');
  if (run) run.addEventListener('click', async () => {
    st.busy = true; run.disabled = true; run.textContent = 'Starting…';
    try { st.data.research = await api(`/v3/suggestions/${st.id}/research`, {}); }
    catch (err) { toast(err.message, true); }
    st.busy = false; renderResearch(); watch();
  });
  const again = $('#sg-again');
  if (again) again.addEventListener('click', async () => {
    st.busy = true; again.disabled = true; again.textContent = 'Writing…';
    try {
      const r = await api(`/v3/suggestions/${st.id}/again`, {});
      st.id = r.id;
      history.replaceState(null, '', `?id=${r.id}`);
      await load();
      toast('New suggestion written – put it in the reply box when you are happy with it');
    } catch (err) { toast(err.message, true); again.disabled = false; again.textContent = 'Write a new suggestion with this search'; }
    st.busy = false;
  });
}
function renderResearch() {
  $('#sg-research-box').innerHTML = researchHtml(st.data.research, st.data);
  bindResearch();
}
function watch() {
  clearTimeout(st.poll);
  const r = st.data.research;
  if (!r || r.status !== 'running') return;
  st.poll = setTimeout(async () => {
    try {
      st.data.research = await api(`/v3/research/${r.id}`);
      if (st.data.research.status !== 'running') { renderResearch(); toast(st.data.research.status === 'completed' ? 'The search is done' : 'The search failed', st.data.research.status !== 'completed'); }
    } catch { /* try again */ }
    watch();
  }, 5000);
}
async function load() {
  if (!st.id) { $('#sg-root').innerHTML = '<div class="tl-empty error">No suggestion given.</div>'; return; }
  try { st.data = await api(`/v3/suggestions/${st.id}`); } catch (err) { $('#sg-root').innerHTML = `<div class="tl-empty error">${esc(err.message)}</div>`; return; }
  render();
  watch();
}
load();
