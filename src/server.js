// Local run: `npm start`. On Vercel, api/index.js is used instead.
const { createApp } = require('./app');
const { readConfig, makeContextFactory } = require('./config');

const config = readConfig();
const getCtx = makeContextFactory(config);
const app = createApp({ ...config, getCtx });
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Running on http://localhost:${port}${config.mock ? ' (TEST MODE – nothing is sent to LinkedIn)' : ''}${config.databaseUrl ? '' : ' with local database'}`));

// Locally the follow-up runs on an interval (on Vercel it is handled by the webhook + Vercel Cron).
const intervalMin = Math.max(Number(process.env.POLL_INTERVAL_MINUTES) || 30, 1);
let running = false;
const tick = async () => {
  if (running) return;
  running = true;
  try {
    const ctx = await getCtx();
    const q = await ctx.prospects.sendScheduled();
    if (q.sent || q.failed) console.log(`Sending schedule: ${q.sent} sent, ${q.failed} failed, ${q.waiting} waiting`);
    await ctx.outreach.deliverHeld();
    await ctx.inbox.sync({ ifStale: true }).catch((err) => console.error('Inbox sync:', err.message));
    const r = await ctx.outreach.processWaiting();
    if (r.checked) console.log(`Follow-up: ${r.checked} checked, ${r.sent} sent, ${r.expired} expired, ${r.errors} errors`);
  } catch (e) {
    console.error('Follow-up job failed:', e);
  } finally {
    running = false;
  }
};
setInterval(tick, intervalMin * 60000);
setTimeout(tick, 10000);
