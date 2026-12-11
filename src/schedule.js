// Sending schedule: on which weekdays and between which times (in the customer's time zone)
// messages and connection requests may leave playdesc. Messages can be written at any time;
// outside the schedule they wait and are sent when the next sending window opens.

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const SETTING_KEY = 'send_schedule';
const DEFAULT_TZ = 'Europe/Stockholm';

function defaultSchedule() {
  const days = {};
  for (const d of DAYS) days[d] = { on: !['sat', 'sun'].includes(d), from: '08:00', to: '17:00' };
  return { enabled: false, timezone: DEFAULT_TZ, days };
}

function validTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMin = (t) => { const m = TIME_RE.exec(t); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const fromMin = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

/** Validates and normalises a schedule from the UI. Throws a 400 error on bad input. */
function cleanSchedule(input) {
  const base = defaultSchedule();
  const s = input && typeof input === 'object' ? input : {};
  const out = { enabled: !!s.enabled, timezone: s.timezone == null ? base.timezone : String(s.timezone).trim(), days: {} };
  if (!validTimezone(out.timezone)) throw badRequest(`Unknown time zone "${out.timezone}".`);
  for (const d of DAYS) {
    const v = (s.days && s.days[d]) || base.days[d];
    const day = { on: !!v.on, from: String(v.from || base.days[d].from), to: String(v.to || base.days[d].to) };
    if (day.to === '24:00') day.to = '23:59';
    const a = toMin(day.from); const b = toMin(day.to);
    if (a == null || b == null) throw badRequest(`Use the format HH:MM for ${DAY_NAMES[d]}.`);
    if (day.on && b <= a) throw badRequest(`On ${DAY_NAMES[d]} the end time must be after the start time.`);
    out.days[d] = day;
  }
  if (out.enabled && !DAYS.some((d) => out.days[d].on)) throw badRequest('Pick at least one weekday when messages may be sent.');
  return out;
}

/** Weekday key and minute of the day for a date in a time zone. */
function localParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { day: get('weekday').toLowerCase().slice(0, 3), minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** True when a message may be sent at `date` (always true when the schedule is off). */
function isOpen(schedule, date = new Date()) {
  if (!schedule || !schedule.enabled) return true;
  const { day, minute } = localParts(date, schedule.timezone);
  const d = schedule.days[day];
  if (!d || !d.on) return false;
  return minute >= toMin(d.from) && minute < toMin(d.to);
}

/** The next moment (at or after `date`) when the schedule is open, or null if it never opens. */
function nextOpen(schedule, date = new Date()) {
  if (isOpen(schedule, date)) return date;
  if (!DAYS.some((d) => schedule.days[d].on)) return null;
  // Walk forward minute by minute in steps that are cheap enough (max 8 days ≈ 11 520 checks, normally far fewer).
  let t = new Date(Math.floor(date.getTime() / 60000) * 60000 + 60000);
  const end = date.getTime() + 8 * 86400000;
  while (t.getTime() <= end) {
    const { day, minute } = localParts(t, schedule.timezone);
    const d = schedule.days[day];
    if (d.on && minute >= toMin(d.from) && minute < toMin(d.to)) return t;
    // Jump straight to today's start time when it is still ahead, otherwise to the next local midnight.
    const start = toMin(d.from);
    const step = d.on && minute < start ? start - minute : 1440 - minute;
    t = new Date(t.getTime() + step * 60000);
  }
  return null;
}

/** "Monday 08:00 (Europe/Stockholm)" */
function describeTime(date, tz) {
  const s = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  return `${s} (${tz})`;
}

function createScheduleService({ db }) {
  async function get() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    if (!row) return defaultSchedule();
    try { return cleanSchedule(JSON.parse(row.value)); } catch { return defaultSchedule(); }
  }
  async function save(input) {
    const s = cleanSchedule(input);
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SETTING_KEY, JSON.stringify(s)]);
    return s;
  }
  /** { open, next } for now – `next` is when the next window opens (null when open or never). */
  async function status(date = new Date()) {
    const s = await get();
    const open = isOpen(s, date);
    const next = open ? null : nextOpen(s, date);
    return { schedule: s, open, next: next ? next.toISOString() : null, nextText: next ? describeTime(next, s.timezone) : null };
  }
  return { get, save, status, isOpen: async (date) => isOpen(await get(), date) };
}

function badRequest(message) { const e = new Error(message); e.status = 400; return e; }

module.exports = { createScheduleService, cleanSchedule, defaultSchedule, isOpen, nextOpen, describeTime, validTimezone, DAYS, fromMin };
