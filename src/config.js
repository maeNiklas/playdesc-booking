// Läser inställningar från miljövariabler och skapar databas + LinkupAPI-klient (en gång per process).
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb } = require('./db');
const { createLinkupClient, createMockClient } = require('./linkup');
const { createOutreachService } = require('./outreach');
const { createConnectionsService } = require('./connections');
const { createOutgoingService } = require('./outgoing');
const { createActivitiesService } = require('./activities');
const { createCompaniesService } = require('./companies');

/** Tolkar APP_USERS, t.ex. "Niklas:hemligt;Lisa:annat". */
function parseUsers(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1 || i === pair.length - 1) throw new Error(`Ogiltig post i APP_USERS: "${pair.split(':')[0]}" – formatet är namn:lösenord`);
    return { name: pair.slice(0, i).trim(), password: pair.slice(i + 1) };
  });
}

/**
 * Hittar databasens anslutningssträng. Vercels Supabase-integration kan lägga ett prefix på
 * variablerna (t.ex. PLAYDESC_BOOKING_POSTGRES_URL), så alla *_POSTGRES_URL godtas.
 */
function findDatabaseUrl(env) {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (env.POSTGRES_URL) return env.POSTGRES_URL;
  const key = Object.keys(env).sort().find((k) => /_POSTGRES_URL$/.test(k) && env[k]);
  return key ? env[key] : '';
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
  const databaseUrl = findDatabaseUrl(env);
  if (env.VERCEL && !databaseUrl) throw new Error('DATABASE_URL (Supabase) måste vara satt.');
  const missingLinkup = mock ? [] : ['LINKUP_API_KEY', 'LINKUP_ACCOUNT_ID'].filter((k) => !env[k]);
  return {
    users, appPassword, sessionSecret, mock, databaseUrl,
    cronSecret: env.CRON_SECRET || '',
    pgliteDir: env.PGLITE_DIR ?? path.join(__dirname, '..', 'data', 'pglite'),
    apiKey: env.LINKUP_API_KEY, accountId: env.LINKUP_ACCOUNT_ID, missingLinkup,
    inviteExpiryDays: Number(env.INVITE_EXPIRY_DAYS) || 30,
  };
}

/** LinkupAPI-nycklar saknas: appen fungerar i övrigt, men allt som rör LinkedIn ger ett tydligt fel. */
function createUnconfiguredClient(missing) {
  const fail = async () => {
    const e = new Error(`LinkupAPI är inte kopplat än – lägg in ${missing.join(' och ')} i Vercel (eller LINKUP_MOCK=1 för testläge).`);
    e.status = 503;
    throw e;
  };
  return { mock: false, unconfigured: missing, checkConnection: fail, invite: fail, sendMessage: fail, getConversation: fail, listAccounts: fail, listConnections: fail, getFeed: fail, searchPeopleFor: fail, searchCompanies: fail, getCompany: fail, getProfilePosts: fail, getProfileComments: fail, getProfileReactions: fail, searchPeople: fail, createWebhook: fail };
}

function makeContextFactory(config) {
  let promise;
  return function getCtx() {
    if (!promise) {
      promise = (async () => {
        const db = await openDb({ url: config.databaseUrl, pgliteDir: config.pgliteDir });
        const linkup = config.mock ? createMockClient()
          : config.missingLinkup.length ? createUnconfiguredClient(config.missingLinkup)
          : createLinkupClient({ apiKey: config.apiKey, accountId: config.accountId });
        const outreach = createOutreachService({ db, linkup, inviteExpiryDays: config.inviteExpiryDays });
        const outgoing = createOutgoingService({ db, allowHttp: !process.env.VERCEL });
        const activities = createActivitiesService({ db, linkup });
        const connections = createConnectionsService({
          db, linkup,
          onNewContacts: async (ids) => {
            await activities.onNewContacts(ids).catch((err) => console.error('Automatisk bevakning:', err));
            await outgoing.dispatch(ids);
          },
        });
        const companies = createCompaniesService({ db, linkup, listAccounts: () => connections.linkedinAccounts() });
        return { db, linkup, outreach, connections, outgoing, activities, companies };
      })();
      promise.catch(() => { promise = undefined; }); // nytt försök vid nästa anrop om anslutningen misslyckades
    }
    return promise;
  };
}

module.exports = { parseUsers, readConfig, makeContextFactory, findDatabaseUrl };
