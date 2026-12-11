// LinkedIn's sending limits per account and how much each connected account has sent.
// The numbers follow LinkupAPI's platform best practices (LinkedIn enforces them; LinkupAPI does not).

const PLANS = {
  premium: {
    label: 'Premium / paid LinkedIn',
    invites: [{ period: 'day', limit: 100, label: 'today' }, { period: 'week', limit: 200, label: 'last 7 days' }],
    messages: [{ period: 'day', limit: 50, label: 'today' }],
    note: 'Up to 80–100 connection requests a day and about 200 a week. Notes up to 300 characters.',
    noteMax: 300,
  },
  free: {
    label: 'Free LinkedIn',
    invites: [{ period: 'month', limit: 5, label: 'last 30 days (with a note)' }, { period: 'week', limit: 150, label: 'last 7 days' }],
    messages: [{ period: 'day', limit: 50, label: 'today' }],
    note: 'A free account can send only about 5 connection requests with a note a month (about 150 a week without a note). Notes up to 200 characters.',
    noteMax: 200,
  },
};
const SETTING_KEY = 'linkedin_plans';
const RECHECK_DAYS = 7; // the plan is read from LinkedIn again after a week
const RETRY_HOURS = 12; // after a failed check

/** Midnight today in a time zone, as a Date. */
function startOfDay(now, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const sinceMidnight = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - sinceMidnight);
}

function createLimitsService({ db, linkup, listAccounts, schedule, log = console.log }) {
  // Stored per LinkedIn account: { plan, source: 'linkedin' | 'manual', subscription, checkedAt, error }
  async function plans() {
    const row = await db.get('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    let p = {};
    try { p = row ? JSON.parse(row.value) : {}; } catch { p = {}; }
    for (const [k, v] of Object.entries(p)) if (typeof v === 'string') p[k] = { plan: v, source: 'manual' }; // older format
    return p;
  }
  async function savePlans(p) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [SETTING_KEY, JSON.stringify(p)]);
  }
  async function ownAccount(accountId) {
    const accounts = await listAccounts();
    if (!accounts.some((a) => a.id === accountId)) { const e = new Error("That LinkedIn account isn't connected to this account."); e.status = 404; throw e; }
  }

  /** Reads the account's LinkedIn plan (free or paid) from LinkedIn via LinkupAPI. */
  async function detect(accountId) {
    try {
      const me = await linkup.getMe(accountId, { includeSubscription: true });
      const plan = me && me.is_premium ? 'premium' : 'free';
      return { plan, source: 'linkedin', subscription: (me && me.subscription && me.subscription.plan) || null, checkedAt: new Date().toISOString() };
    } catch (err) {
      log(`Could not read the LinkedIn plan of ${accountId}: ${err.message}`);
      return { error: err.message, checkedAt: new Date().toISOString() };
    }
  }
  const stale = (e, now) => {
    if (!e) return true;
    if (e.source === 'manual' && !e.error) return false; // a manual choice is kept until someone checks again
    const age = now - new Date(e.checkedAt || 0).getTime();
    return e.error ? age > RETRY_HOURS * 3600e3 : age > RECHECK_DAYS * 86400e3;
  };

  /** Checks the plan of every connected account that hasn't been checked lately (or all, with force). */
  async function syncPlans({ force = false, only = null, now = Date.now() } = {}) {
    const accounts = (await listAccounts()).filter((a) => !only || a.id === only);
    const p = await plans();
    const todo = accounts.filter((a) => force || stale(p[a.id], now));
    if (!todo.length) return p;
    const results = await Promise.all(todo.map((a) => detect(a.id)));
    todo.forEach((a, i) => {
      const r = results[i];
      // On an error, keep what we knew and just note the error (and when to try again).
      p[a.id] = r.error ? { ...(p[a.id] || {}), error: r.error, checkedAt: r.checkedAt } : r;
    });
    await savePlans(p);
    return p;
  }

  /** Manual choice – used if LinkedIn can't be read. */
  async function setPlan(accountId, plan) {
    if (!PLANS[plan]) { const e = new Error('Choose free or premium.'); e.status = 400; throw e; }
    await ownAccount(accountId);
    const p = await plans();
    p[accountId] = { plan, source: 'manual', checkedAt: new Date().toISOString() };
    await savePlans(p);
  }
  async function recheck(accountId) {
    await ownAccount(accountId);
    const p = await syncPlans({ force: true, only: accountId });
    if (p[accountId] && p[accountId].error && p[accountId].source !== 'linkedin') { const e = new Error(`Could not read the plan from LinkedIn: ${p[accountId].error}`); e.status = 502; throw e; }
  }
  const planOf = (e) => (e && PLANS[e.plan] ? e.plan : 'free');

  /** Max length of a connection-request note from this account: 300 with a paid LinkedIn plan, otherwise 200. */
  async function noteMax(accountId) {
    let p = await plans();
    if (!p[accountId]) p = await syncPlans({ only: accountId }).catch(() => p);
    return PLANS[planOf(p[accountId])].noteMax;
  }

  /** Usage per connected LinkedIn account against its plan's limits. */
  async function usage({ now = new Date() } = {}) {
    const [accounts, p, sched] = await Promise.all([listAccounts(), syncPlans().catch(() => plans()), schedule.get()]);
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
      plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { label: v.label, note: v.note, noteMax: v.noteMax }])),
      accounts: accounts.map((a) => {
        const e = p[a.id] || {};
        const plan = planOf(e);
        const inv = get(a.id, 'invite'); const msg = get(a.id, 'message');
        return {
          id: a.id, name: a.name, plan, noteMax: PLANS[plan].noteMax,
          planSource: e.plan ? e.source : null, subscription: e.subscription || null, checkedAt: e.checkedAt || null, checkError: e.error || null,
          invites: { meters: meter(inv, PLANS[plan].invites), scheduled: inv.scheduled },
          messages: { meters: meter(msg, PLANS[plan].messages), scheduled: msg.scheduled },
        };
      }),
    };
  }
  return { usage, setPlan, recheck, syncPlans, noteMax, plans };
}

module.exports = { createLimitsService, PLANS, startOfDay };
