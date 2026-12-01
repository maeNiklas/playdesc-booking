// Lokal körning: `npm start`. På Vercel används api/index.js i stället.
const { createApp } = require('./app');
const { readConfig, makeContextFactory } = require('./config');

const config = readConfig();
const getCtx = makeContextFactory(config);
const app = createApp({ ...config, getCtx });
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`Kör på http://localhost:${port}${config.mock ? ' (TESTLÄGE – inget skickas till LinkedIn)' : ''}${config.databaseUrl ? '' : ' med lokal databas'}`));

// Lokalt körs uppföljningen med ett intervall (på Vercel sköts den av webhook + Vercel Cron).
const intervalMin = Math.max(Number(process.env.POLL_INTERVAL_MINUTES) || 30, 1);
let running = false;
const tick = async () => {
  if (running) return;
  running = true;
  try {
    const r = await (await getCtx()).outreach.processWaiting();
    if (r.checked) console.log(`Uppföljning: ${r.checked} kontrollerade, ${r.sent} skickade, ${r.expired} utgångna, ${r.errors} fel`);
  } catch (e) {
    console.error('Uppföljningsjobbet misslyckades:', e);
  } finally {
    running = false;
  }
};
setInterval(tick, intervalMin * 60000);
setTimeout(tick, 10000);
