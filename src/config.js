// Läser inställningar från miljövariabler och skapar databas + LinkupAPI-klient (en gång per process).
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb } = require('./db');
const { createLinkupClient, createMockClient } = require('./linkup');
const { createOutreachService } = require('./outreach');

/** Tolkar APP_USERS, t.ex. "Niklas:hemligt;Lisa:annat". */
function parseUsers(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1 || i === pair.length - 1) throw new Error(`Ogiltig post i APP_USERS: "${pair.split(':')[0]}" – formatet är namn:lösenord`);
    return { name: pair.slice(0, i).trim(), password: pair.slice(i + 1) };
  });
}

function readConfig(env = process.env) {
  const users = parseUsers(env.APP_USERS);
  const appPassword = env.APP_PASSWORD || '';
  if (!users.length && !appPassword) throw new Error('APP_USERS (eller APP_PASSWORD) måste vara satt.');
  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) {
    if (env.VERCEL) throw new Error('SESSION_SECRET måste vara satt.');
    sessionSecret = crypto.randomBytes(32).toString('hex');
    console.warn('SESSION_SECRET saknas – använder en tillfällig nyckel (alla loggas ut vid omstart).');
  }
  const mock = env.LINKUP_MOCK === '1' || env.LINKUP_MOCK === 'true';
  const databaseUrl = env.DATABASE_URL || env.POSTGRES_URL || '';
  if (env.VERCEL && !databaseUrl) throw new Error('DATABASE_URL (Supabase) måste vara satt.');
  if (!mock && (!env.LINKUP_API_KEY || !env.LINKUP_ACCOUNT_ID)) {
    throw new Error('LINKUP_API_KEY och LINKUP_ACCOUNT_ID måste vara satta (eller LINKUP_MOCK=1 för testläge).');
  }
  return {
    users, appPassword, sessionSecret, mock, databaseUrl,
    cronSecret: env.CRON_SECRET || '',
    pgliteDir: env.PGLITE_DIR ?? path.join(__dirname, '..', 'data', 'pglite'),
    apiKey: env.LINKUP_API_KEY, accountId: env.LINKUP_ACCOUNT_ID,
    inviteExpiryDays: Number(env.INVITE_EXPIRY_DAYS) || 30,
  };
}

function makeContextFactory(config) {
  let promise;
  return function getCtx() {
    if (!promise) {
      promise = (async () => {
        const db = await openDb({ url: config.databaseUrl, pgliteDir: config.pgliteDir });
        const linkup = config.mock ? createMockClient() : createLinkupClient({ apiKey: config.apiKey, accountId: config.accountId });
        const outreach = createOutreachService({ db, linkup, inviteExpiryDays: config.inviteExpiryDays });
        return { db, linkup, outreach };
      })();
      promise.catch(() => { promise = undefined; }); // nytt försök vid nästa anrop om anslutningen misslyckades
    }
    return promise;
  };
}

module.exports = { parseUsers, readConfig, makeContextFactory };
