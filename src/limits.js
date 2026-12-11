// LinkedIn's sending limits per account and how much each connected account has sent.
// The numbers follow LinkupAPI's platform best practices (LinkedIn enforces them; LinkupAPI does not).

const PLANS = {
  premium: {
    label: 'Premium / paid LinkedIn',
    invites: [{ period: 'day', limit: 100, label: 'today' }, { period: 'week', limit: 200, label: 'last 7 days' }],
    messages: [{ period: 'day', limit: 50, label: 'today' }],
    note: 'Up to 80–100 connection requests a day and about 200 a week. Notes up to 300 characters.',
  },
  free: {
    label: 'Free LinkedIn',
    invites: [{ period: 'month', limit: 5, label: 'last 30 days (with a note)' }, { period: 'week', limit: 150, label: 'last 7 days' }],
    messages: [{ period: 'day', limit: 50, label: 'today' }],
    note: 'A free account can send only about 5 connection requests with a note a month (about 150 a week without a note).',
  },
};
const SETTING_KEY = 'linkedin_plans';

/** Midnight today in a time zone, as a Date. */
function startOfDay(now, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const sinceMidnight = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - sinceMidnight);
}

function createLimitsService({ db, listAccounts, schedule }) {
  async function plans() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
  }
  async function setPlan(accountId, plan) {
    if (!PLANS[plan]) { const e = new Error('Choose free or premium.'); e.status = 400; throw e; }
    const accounts = await listAccounts();
    if (!accounts.some((a) => a.id === accountId)) { const e = new Error("That LinkedIn account isn't connected to this account."); e.status = 404; throw e; }
    const p = await plans();
    p[accountId] = plan;
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SETTING_KEY, JSON.stringify(p)]);
  }

  /** Usage per connected LinkedIn account against its plan's limits. */
  async function usage({ now = new Date() } = {}) {
    const [accounts, p, sched] = await Promise.all([listAccounts(), plans(), schedule.get()]);
    const tz = sched.timezone;
    const since = { day: startOfDay(now, tz), week: new Date(now - 7 * 86400000), month: new Date(now - 30 * 86400000) };
    const rows = await db.all(`SELECT sender_account_id AS id, mode,
        COUNT(*) FILTER (WHERE status = 'sent' AND sent_at >= $1)::int AS day,
        COUNT(*) FILTER (WHERE status = 'sent' AND sent_at >= $2)::int AS week,
        COUNT(*) FILTER (WHERE status = 'sent' AND sent_at >= $3)::int AS month,
        COUNT(*) FILTER (WHERE status = 'scheduled')::int AS scheduled
      FROM prospect_messages WHERE sender_account_id = ANY($4::text[]) AND status IN ('sent', 'scheduled') AND COALESCE(sent_at, now()) >= $3
      GROUP BY sender_account_id, mode`, [since.day, since.week, since.month, accounts.map((a) => a.id)]);
    const get = (id, mode) => rows.find((r) => r.id === id && r.mode === mode) || { day: 0, week: 0, month: 0, scheduled: 0 };
    const meter = (counts, limits) => limits.map((l) => ({ ...l, used: counts[l.period], left: Math.max(0, l.limit - counts[l.period]) }));
    return {
      timezone: tz,
      plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { label: v.label, note: v.note }])),
      accounts: accounts.map((a) => {
        const plan = PLANS[p[a.id]] ? p[a.id] : 'free';
        const inv = get(a.id, 'invite'); const msg = get(a.id, 'message');
        return {
          id: a.id, name: a.name, plan, planChosen: !!p[a.id],
          invites: { meters: meter(inv, PLANS[plan].invites), scheduled: inv.scheduled },
          messages: { meters: meter(msg, PLANS[plan].messages), scheduled: msg.scheduled },
        };
      }),
    };
  }
  return { usage, setPlan, plans };
}

module.exports = { createLimitsService, PLANS, startOfDay };
