const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { csvToContacts, normalizeLinkedinUrl } = require('../src/csv');
const { openDb } = require('../src/db');
const { createOutreachService, renderTemplate } = require('../src/outreach');
const { mapInvitationState, createLinkupClient, verifyWebhookSignature } = require('../src/linkup');
const { parseUsers } = require('../src/config');

test('normaliserar LinkedIn-URL:er', () => {
  assert.equal(normalizeLinkedinUrl('linkedin.com/in/Anna-S/'), 'https://www.linkedin.com/in/anna-s');
  assert.equal(normalizeLinkedinUrl('https://se.linkedin.com/in/anna-s?trk=x'), 'https://www.linkedin.com/in/anna-s');
  assert.equal(normalizeLinkedinUrl('anna-s'), 'https://www.linkedin.com/in/anna-s');
  assert.equal(normalizeLinkedinUrl('https://example.com/in/x'), null);
  assert.equal(normalizeLinkedinUrl(''), null);
});

test('läser svensk Excel-CSV med semikolon och citat', () => {
  const csv = '﻿Förnamn;Efternamn;Företag;LinkedIn;Okänd\nAnna;Svensson;"Bolag; AB";linkedin.com/in/anna\nBo;Ek;X;inte en url\n;;;;\n';
  const r = csvToContacts(csv);
  assert.equal(r.contacts.length, 2);
  assert.equal(r.contacts[0].company, 'Bolag; AB');
  assert.equal(r.contacts[0].linkedin_url, 'https://www.linkedin.com/in/anna');
  assert.equal(r.contacts[1].linkedin_url, null);
  assert.equal(r.skipped.length, 1);
  assert.deepEqual(r.unknownHeaders, ['Okänd']);
});

test('delar upp Namn-kolumn', () => {
  const r = csvToContacts('Name,Company\nKarl Erik Larsson,Acme\n');
  assert.equal(r.contacts[0].first_name, 'Karl');
  assert.equal(r.contacts[0].last_name, 'Erik Larsson');
});

test('fyller i mallar', () => {
  assert.equal(renderTemplate('Hej {förnamn}, ses {mötesdatum} {okänd}', { förnamn: 'Anna', mötesdatum: '' }), 'Hej Anna, ses {mötesdatum} {okänd}');
});

test('tolkar check_invitation', () => {
  assert.equal(mapInvitationState({ invitation_state: 'ACCEPTED' }), 'connected');
  assert.equal(mapInvitationState({ invitation_state: 'PENDING', invitation_type: 'SENT' }), 'pending_sent');
  assert.equal(mapInvitationState({ invitation_state: 'PENDING', invitation_type: 'RECEIVED' }), 'pending_received');
  assert.equal(mapInvitationState({ invitation_state: 'NO_INVITATION' }), 'not_connected');
});

test('tolkar APP_USERS', () => {
  assert.deepEqual(parseUsers('Niklas:a:b; Lisa:x'), [{ name: 'Niklas', password: 'a:b' }, { name: 'Lisa', password: 'x' }]);
  assert.throws(() => parseUsers('Niklas'), /namn:lösenord/);
});

test('verifierar webhook-signatur', () => {
  const body = Buffer.from('{"a":1}');
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = 'v1=' + crypto.createHmac('sha256', 's3').update(`${ts}.`).update(body).digest('hex');
  assert.equal(verifyWebhookSignature('s3', { 'x-linkup-timestamp': ts, 'x-linkup-signature': sig }, body), true);
  assert.equal(verifyWebhookSignature('fel', { 'x-linkup-timestamp': ts, 'x-linkup-signature': sig }, body), false);
  assert.equal(verifyWebhookSignature('s3', { 'x-linkup-timestamp': '1000', 'x-linkup-signature': sig }, body), false);
  assert.equal(verifyWebhookSignature(undefined, {}, body), false);
});

function fakeLinkup(initial) {
  const calls = [];
  const status = { ...initial };
  return {
    calls, status,
    async checkConnection(url) { calls.push(['check', url]); return { status: status[url] }; },
    async invite(url, msg) { calls.push(['invite', url, msg]); status[url] = 'pending_sent'; return { profile_urn: 'urn:li:fsd_profile:X' + url.slice(-1) }; },
    async sendMessage(url, text) { calls.push(['send', url, text]); return {}; },
  };
}

async function setup(initial) {
  const db = await openDb(); // PGlite i minnet
  const linkup = fakeLinkup(initial);
  const svc = createOutreachService({ db, linkup, log: () => {} });
  const add = async (url) => (await db.get("INSERT INTO contacts (first_name, last_name, linkedin_url) VALUES ('A', 'B', $1) RETURNING id", [url])).id;
  return { db, linkup, svc, add };
}

test('mallar läggs in vid första start', async () => {
  const db = await openDb();
  assert.equal((await db.all('SELECT * FROM templates')).length, 3);
});

test('connectad: meddelandet skickas direkt', async () => {
  const url = 'https://www.linkedin.com/in/a';
  const { linkup, svc, add } = await setup({ [url]: 'connected' });
  const r = await svc.startOutreach({ contactId: await add(url), messageText: 'Hej', createdBy: 'Lisa' });
  assert.equal(r.action, 'message_sent');
  assert.equal(r.outreach.status, 'sent');
  assert.deepEqual(linkup.calls.map((c) => c[0]), ['check', 'send']);
});

test('ej connectad: connect-förfrågan först, meddelandet efter accept (kontroll)', async () => {
  const url = 'https://www.linkedin.com/in/b';
  const { linkup, svc, add, db } = await setup({ [url]: 'not_connected' });
  const id = await add(url);
  const r = await svc.startOutreach({ contactId: id, messageText: 'Hej', inviteNote: 'Notis', createdBy: 'Lisa' });
  assert.equal(r.action, 'invite_sent');
  assert.equal(r.outreach.status, 'waiting_for_accept');
  assert.deepEqual(linkup.calls.map((c) => c[0]), ['check', 'invite']);
  assert.equal(linkup.calls[1][2], 'Notis');

  let p = await svc.processWaiting();
  assert.equal(p.sent, 0);

  linkup.status[url] = 'connected';
  p = await svc.processWaiting();
  assert.equal(p.sent, 1);
  assert.equal((await db.get('SELECT status FROM outreach')).status, 'sent');
  assert.equal(linkup.calls.at(-1)[0], 'send');
  assert.equal((await db.get('SELECT connection_status FROM contacts WHERE id = $1', [id])).connection_status, 'connected');

  p = await svc.processWaiting();
  assert.equal(p.checked, 0);
});

test('webhook accepted_invitation skickar köat meddelande, en gång', async () => {
  const url = 'https://www.linkedin.com/in/maria-x';
  const { linkup, svc, add, db } = await setup({ [url]: 'not_connected' });
  const id = await add(url);
  await svc.startOutreach({ contactId: id, messageText: 'Hej Maria' });
  const payload = [{ profile_url: 'https://www.linkedin.com/in/Maria-X/', member_urn: 'urn:li:fsd_profile:annat', name: 'Maria' }, { profile_url: 'https://www.linkedin.com/in/okand/' }];
  const r = await svc.handleAcceptedConnections(payload);
  assert.deepEqual(r, { matched: 1, sent: 1, errors: 0 });
  assert.equal((await db.get('SELECT status FROM outreach')).status, 'sent');
  assert.equal(linkup.calls.filter((c) => c[0] === 'send').length, 1);
  // Samma händelse igen (at-least-once) ska inte skicka igen
  const again = await svc.handleAcceptedConnections(payload);
  assert.equal(again.sent, 0);
  assert.equal(linkup.calls.filter((c) => c[0] === 'send').length, 1);
});

test('webhook matchar även på profile_urn från inbjudan', async () => {
  const url = 'https://www.linkedin.com/in/q';
  const { svc, add, db } = await setup({ [url]: 'not_connected' });
  await svc.startOutreach({ contactId: await add(url), messageText: 'Hej' });
  const r = await svc.handleAcceptedConnections([{ profile_url: 'https://www.linkedin.com/in/ACoAAbcdef', member_urn: 'urn:li:fsd_profile:Xq' }]);
  assert.equal(r.sent, 1);
  assert.equal((await db.get('SELECT status FROM outreach')).status, 'sent');
});

test('misslyckat utskick lämnas kvar i kön med felmeddelande', async () => {
  const url = 'https://www.linkedin.com/in/e';
  const { linkup, svc, add, db } = await setup({ [url]: 'pending_sent' });
  await svc.startOutreach({ contactId: await add(url), messageText: 'Hej' });
  linkup.sendMessage = async () => { throw new Error('LinkedIn nere'); };
  const r = await svc.handleAcceptedConnections([{ profile_url: url }]);
  assert.equal(r.errors, 1);
  const o = await db.get('SELECT status, error FROM outreach');
  assert.equal(o.status, 'waiting_for_accept');
  assert.match(o.error, /LinkedIn nere/);
});

test('väntande inbjudan: köas utan ny förfrågan, och dubbletter stoppas', async () => {
  const url = 'https://www.linkedin.com/in/c';
  const { linkup, svc, add } = await setup({ [url]: 'pending_sent' });
  const id = await add(url);
  const r = await svc.startOutreach({ contactId: id, messageText: 'Hej' });
  assert.equal(r.action, 'queued');
  assert.ok(!linkup.calls.some((c) => c[0] === 'invite'));
  await assert.rejects(svc.startOutreach({ contactId: id, messageText: 'Igen' }), /väntar/);
});

test('för lång notis avvisas innan något skickas', async () => {
  const url = 'https://www.linkedin.com/in/d';
  const { linkup, svc, add } = await setup({ [url]: 'not_connected' });
  await assert.rejects(svc.startOutreach({ contactId: await add(url), messageText: 'Hej', inviteNote: 'x'.repeat(301) }), /300/);
  assert.equal(linkup.calls.length, 0);
});

test('LinkupAPI-klienten skickar rätt anrop', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { invitation_state: 'ACCEPTED', invitation_type: 'CONNECTED' } }) };
  };
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  const r = await c.checkConnection('https://www.linkedin.com/in/x');
  assert.equal(r.status, 'connected');
  assert.equal(sent[0].url, 'https://api.linkupapi.com/v2/network');
  assert.equal(sent[0].headers['x-api-key'], 'k');
  assert.deepEqual(sent[0].body, { account_id: 'acc', action: 'check_invitation', params: { profile_url: 'https://www.linkedin.com/in/x' } });
  await c.sendMessage('u', 'hej');
  assert.equal(sent[1].url, 'https://api.linkupapi.com/v2/messages');
  assert.deepEqual(sent[1].body.params, { profile_url: 'u', message_text: 'hej' });
  await c.createWebhook('https://app/api/webhooks/linkup');
  assert.equal(sent[2].url, 'https://api.linkupapi.com/v2/webhooks');
  assert.deepEqual(sent[2].body, { account_id: 'acc', url: 'https://app/api/webhooks/linkup', events: ['accepted_invitation'], enable_signature: true });
});

test('LinkupAPI-fel med CANT_RESEND_YET tolkas', async () => {
  const fetchImpl = async () => ({ ok: false, status: 422, json: async () => ({ success: false, error: { code: 'CHANNEL_ERROR', message: 'nej', sub_code: 'CANT_RESEND_YET' } }) });
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  await assert.rejects(c.invite('u'), (e) => e.subCode === 'CANT_RESEND_YET' && e.status === 422);
});

test('hittar Supabase-URL även med prefix från Vercel-integrationen', () => {
  const { findDatabaseUrl } = require('../src/config');
  assert.equal(findDatabaseUrl({ PLAYDESC_BOOKING_POSTGRES_URL_NON_POOLING: 'b', PLAYDESC_BOOKING_POSTGRES_URL: 'a' }), 'a');
  assert.equal(findDatabaseUrl({ POSTGRES_URL: 'p', DATABASE_URL: 'd' }), 'd');
  assert.equal(findDatabaseUrl({}), '');
});

test('hämtar konversation utan att markera som läst, och tom historik vid 404', async () => {
  const sent = [];
  let reply = { ok: true, status: 200, body: { success: true, data: { messages: [{ text: 'Hej', timestamp: 1, sender_info: { is_me: true } }], next_cursor: '123', total_message_count: 5 } } };
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: reply.ok, status: reply.status, json: async () => reply.body };
  };
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  const r = await c.getConversation('https://www.linkedin.com/in/x', { cursor: '999' });
  assert.deepEqual(sent[0], { account_id: 'acc', action: 'get_conversation', params: { profile_url: 'https://www.linkedin.com/in/x', count: 20, cursor: '999' } });
  assert.equal(r.messages.length, 1);
  assert.equal(r.nextCursor, '123');
  assert.equal(r.total, 5);
  reply = { ok: false, status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: 'Conversation not found' } } };
  assert.deepEqual(await c.getConversation('u'), { messages: [], nextCursor: null, total: 0 });
  reply = { ok: false, status: 500, body: { success: false, error: { code: 'CHANNEL_ERROR', message: 'LinkedIn nere' } } };
  await assert.rejects(c.getConversation('u'), /LinkedIn nere/);
});

test('listar kopplade konton med GET /v2/accounts', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, method: init.method || 'GET', headers: init.headers });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { items: [{ account_id: 'a1' }], total: 1 } }) };
  };
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  const r = await c.listAccounts();
  assert.equal(sent[0].url, 'https://api.linkupapi.com/v2/accounts?count=500');
  assert.equal(sent[0].method, 'GET');
  assert.equal(sent[0].headers['x-api-key'], 'k');
  assert.deepEqual(r, { items: [{ account_id: 'a1' }], total: 1 });
  assert.equal(c.accountId, 'acc');
});
