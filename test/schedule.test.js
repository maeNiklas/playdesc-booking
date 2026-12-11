const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { makeContextFactory } = require('../src/config');
const { createMailer } = require('../src/email');
const { cleanSchedule, defaultSchedule, isOpen, nextOpen } = require('../src/schedule');

const weekdays = (tz = 'Europe/Stockholm') => ({ ...defaultSchedule(), enabled: true, timezone: tz });

test('the sending window follows weekdays, times and the time zone', () => {
  const s = weekdays();
  // Friday 11 Dec 2026, 10:00 in Stockholm (UTC+1) – open
  assert.equal(isOpen(s, new Date('2026-12-11T09:00:00Z')), true);
  // Friday 18:00 in Stockholm – closed, next window Monday 08:00 Stockholm = 07:00 UTC
  assert.equal(isOpen(s, new Date('2026-12-11T17:00:00Z')), false);
  assert.equal(nextOpen(s, new Date('2026-12-11T17:00:00Z')).toISOString(), '2026-12-14T07:00:00.000Z');
  // Early Friday morning – opens later the same day
  assert.equal(nextOpen(s, new Date('2026-12-11T05:12:00Z')).toISOString(), '2026-12-11T07:00:00.000Z');
  // 17:00 is the end – not included
  assert.equal(isOpen(s, new Date('2026-12-11T16:00:00Z')), false);
  // Saturday is off
  assert.equal(isOpen(s, new Date('2026-12-12T10:00:00Z')), false);
  // The same moment is open in New York (Friday 12:00 there)
  assert.equal(isOpen(weekdays('America/New_York'), new Date('2026-12-11T17:00:00Z')), true);
  // Summer time starts in the weekend of 28–29 March 2026: Monday 08:00 CEST = 06:00 UTC
  assert.equal(nextOpen(s, new Date('2026-03-27T17:00:00Z')).toISOString(), '2026-03-30T06:00:00.000Z');
  // Off = always open
  assert.equal(isOpen({ ...s, enabled: false }, new Date('2026-12-12T03:00:00Z')), true);
});

test('the schedule is validated', () => {
  assert.throws(() => cleanSchedule({ ...weekdays(), timezone: 'Mars/Olympus' }), /Unknown time zone/);
  const d = defaultSchedule().days;
  assert.throws(() => cleanSchedule({ ...weekdays(), days: { ...d, mon: { on: true, from: '17:00', to: '08:00' } } }), /end time must be after/);
  assert.throws(() => cleanSchedule({ ...weekdays(), days: { ...d, tue: { on: true, from: '8', to: '17:00' } } }), /HH:MM/);
  const none = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, { ...v, on: false }]));
  assert.throws(() => cleanSchedule({ ...weekdays(), days: none }), /at least one weekday/);
  assert.equal(cleanSchedule({ ...weekdays(), timezone: 'Asia/Tokyo' }).timezone, 'Asia/Tokyo');
});

async function startServer() {
  const getCtx = makeContextFactory({ mock: true, pgliteDir: '', sessionSecret: 's', missingLinkup: [], inviteExpiryDays: 30 });
  const app = createApp({ getCtx, users: [{ name: 'Niklas', password: 'adminpass' }], sessionSecret: 's', cronSecret: 'cron', serveStatic: false, mailer: createMailer({ mock: true, log: () => {} }) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (path, { method, body, cookie, headers } = {}) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], body: await r.json() };
  };
  const cookie = (await call('/api/login', { body: { name: 'Niklas', password: 'adminpass' } })).cookie;
  return { server, call, cookie, getCtx };
}

/** A schedule that is closed right now: only the day after tomorrow (UTC) is open. */
function closedNow() {
  const s = { ...defaultSchedule(), enabled: true, timezone: 'UTC' };
  const keys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const other = keys[(new Date().getUTCDay() + 2) % 7];
  s.days = Object.fromEntries(Object.entries(s.days).map(([k, v]) => [k, { ...v, on: k === other }]));
  return s;
}

test('outside the sending schedule a message is scheduled, not sent – and goes out when the window opens', async () => {
  const { server, call, cookie, getCtx } = await startServer();
  try {
    const { db } = await getCtx(1);
    const add = async (name) => (await db.get(`INSERT INTO prospect_messages (person_key, person_name, profile_url, sender_account_id, sender_account_name, mode, text, status)
      VALUES ($1, $2, $1, 'mock-account', 'Niklas', 'invite', 'Hi, would be great to connect.', 'draft') RETURNING id`, [`https://www.linkedin.com/in/${name}`, name])).id;
    const first = await add('anna');
    const second = await add('erik');

    let r = await call('/api/v3/schedule', { cookie });
    assert.equal(r.body.schedule.enabled, false);
    assert.equal(r.body.open, true);

    r = await call('/api/v3/schedule', { cookie, method: 'PUT', body: { ...closedNow(), timezone: 'Mars/Olympus' } });
    assert.equal(r.status, 400);
    r = await call('/api/v3/schedule', { cookie, method: 'PUT', body: closedNow() });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.open, false);
    assert.ok(r.body.next && r.body.nextText);

    r = await call(`/api/v3/messages/${first}/send`, { cookie, body: { text: 'Hi Anna, would be great to connect.' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.scheduled, true);
    assert.equal(r.body.status, 'scheduled');
    assert.equal(r.body.text, 'Hi Anna, would be great to connect.');
    assert.equal(r.body.sent_at, null);
    await call(`/api/v3/messages/${second}/send`, { cookie, body: {} });

    // Sending again or the cron outside the window does nothing
    assert.equal((await call(`/api/v3/messages/${first}/send`, { cookie, body: {} })).status, 409);
    assert.equal((await call('/api/cron/send')).status, 401);
    r = await call('/api/cron/send', { headers: { authorization: 'Bearer cron' } });
    assert.equal(r.body.customers.Mindwile.messages.sent, 0);
    assert.equal(r.body.customers.Mindwile.messages.waiting, 2);
    assert.equal((await call('/api/v3/scheduled', { cookie })).body.messages.length, 2);

    // Cancel one: back to a draft
    r = await call(`/api/v3/messages/${second}/unschedule`, { cookie, body: {} });
    assert.equal(r.body.status, 'draft');

    // Opening the schedule sends the queue straight away
    r = await call('/api/v3/schedule', { cookie, method: 'PUT', body: { ...closedNow(), enabled: false } });
    assert.equal(r.body.open, true);
    assert.equal(r.body.sent.messages.sent, 1);
    assert.equal(r.body.waiting, 0);
    const row = await db.get('SELECT status, sent_at, text FROM prospect_messages WHERE id = $1', [first]);
    assert.equal(row.status, 'sent');
    assert.ok(row.sent_at);
    assert.equal((await db.get('SELECT status FROM prospect_messages WHERE id = $1', [second])).status, 'draft');
  } finally { server.close(); }
});

test('the old outreach flow also respects the sending schedule', async () => {
  const { server, call, cookie, getCtx } = await startServer();
  try {
    const { db } = await getCtx(1);
    const c = await db.get("INSERT INTO contacts (first_name, last_name, linkedin_url) VALUES ('Karin', 'Berg', 'https://www.linkedin.com/in/karin') RETURNING id");
    await call('/api/v3/schedule', { cookie, method: 'PUT', body: closedNow() });
    const r = await call('/api/outreach', { cookie, body: { contact_id: c.id, message_text: 'Hello Karin' } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /Outside the sending schedule/);
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM outreach')).n, 0);
  } finally { server.close(); }
});
