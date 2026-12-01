const test = require('node:test');
const assert = require('node:assert/strict');
const { csvToContacts, normalizeLinkedinUrl } = require('../src/csv');
const { openDb } = require('../src/db');
const { createOutreachService, renderTemplate } = require('../src/outreach');
const { mapInvitationState, createLinkupClient } = require('../src/linkup');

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

function fakeLinkup(initial) {
  const calls = [];
  const status = { ...initial };
  return {
    calls, status,
    async checkConnection(url) { calls.push(['check', url]); return { status: status[url] }; },
    async invite(url, msg) { calls.push(['invite', url, msg]); status[url] = 'pending_sent'; return {}; },
    async sendMessage(url, text) { calls.push(['send', url, text]); return {}; },
  };
}

function setup(initial) {
  const db = openDb(':memory:');
  const linkup = fakeLinkup(initial);
  const svc = createOutreachService({ db, linkup, log: () => {} });
  const add = (url) => Number(db.prepare("INSERT INTO contacts (first_name, last_name, linkedin_url) VALUES ('A', 'B', ?)").run(url).lastInsertRowid);
  return { db, linkup, svc, add };
}

test('connectad: meddelandet skickas direkt', async () => {
  const url = 'https://www.linkedin.com/in/a';
  const { linkup, svc, add } = setup({ [url]: 'connected' });
  const r = await svc.startOutreach({ contactId: add(url), messageText: 'Hej', createdBy: 'Lisa' });
  assert.equal(r.action, 'message_sent');
  assert.equal(r.outreach.status, 'sent');
  assert.deepEqual(linkup.calls.map((c) => c[0]), ['check', 'send']);
});

test('ej connectad: connect-förfrågan först, meddelandet efter accept', async () => {
  const url = 'https://www.linkedin.com/in/b';
  const { linkup, svc, add, db } = setup({ [url]: 'not_connected' });
  const id = add(url);
  const r = await svc.startOutreach({ contactId: id, messageText: 'Hej', inviteNote: 'Notis', createdBy: 'Lisa' });
  assert.equal(r.action, 'invite_sent');
  assert.equal(r.outreach.status, 'waiting_for_accept');
  assert.deepEqual(linkup.calls.map((c) => c[0]), ['check', 'invite']);
  assert.equal(linkup.calls[1][2], 'Notis');

  // Inte accepterad ännu
  let p = await svc.processWaiting();
  assert.equal(p.sent, 0);

  // Personen accepterar
  linkup.status[url] = 'connected';
  p = await svc.processWaiting();
  assert.equal(p.sent, 1);
  assert.equal(db.prepare('SELECT status FROM outreach').get().status, 'sent');
  assert.equal(linkup.calls.at(-1)[0], 'send');
  assert.equal(db.prepare('SELECT connection_status FROM contacts WHERE id = ?').get(id).connection_status, 'connected');

  // Inget skickas två gånger
  p = await svc.processWaiting();
  assert.equal(p.checked, 0);
});

test('väntande inbjudan: köas utan ny förfrågan, och dubbletter stoppas', async () => {
  const url = 'https://www.linkedin.com/in/c';
  const { linkup, svc, add } = setup({ [url]: 'pending_sent' });
  const id = add(url);
  const r = await svc.startOutreach({ contactId: id, messageText: 'Hej' });
  assert.equal(r.action, 'queued');
  assert.ok(!linkup.calls.some((c) => c[0] === 'invite'));
  await assert.rejects(svc.startOutreach({ contactId: id, messageText: 'Igen' }), /väntar/);
});

test('för lång notis avvisas innan något skickas', async () => {
  const url = 'https://www.linkedin.com/in/d';
  const { linkup, svc, add } = setup({ [url]: 'not_connected' });
  await assert.rejects(svc.startOutreach({ contactId: add(url), messageText: 'Hej', inviteNote: 'x'.repeat(301) }), /300/);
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
});

test('LinkupAPI-fel med CANT_RESEND_YET tolkas', async () => {
  const fetchImpl = async () => ({ ok: false, status: 422, json: async () => ({ success: false, error: { code: 'CHANNEL_ERROR', message: 'nej', sub_code: 'CANT_RESEND_YET' } }) });
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  await assert.rejects(c.invite('u'), (e) => e.subCode === 'CANT_RESEND_YET' && e.status === 422);
});
