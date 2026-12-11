// Reads settings from environment variables and creates the database + LinkupAPI client (once per process).
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb } = require('./db');
const { createLinkupClient, createMockClient } = require('./linkup');
const { createOutreachService } = require('./outreach');
const { createConnectionsService } = require('./connections');
const { createOutgoingService } = require('./outgoing');
const { createActivitiesService } = require('./activities');
const { createCompaniesService } = require('./companies');
const { createAiService } = require('./ai');
const { createProspectsService } = require('./prospects');
const { createViewersService } = require('./viewers');
const { createTodayService } = require('./today');

/** Parses APP_USERS, e.g. "Niklas:secret;Lisa:other". */
function parseUsers(value) {
  return String(value || '').split(';').map((s) => s.trim()).filter(Boolean).map((pair) => {
    const i = pair.indexOf(':');
    if (i < 1 || i === pair.length - 1) throw new Error(`Invalid entry in APP_USERS: "${pair.split(':')[0]}" – the format is name:password`);
    return { name: pair.slice(0, i).trim(), password: pair.slice(i + 1) };
  });
}

/**
 * Finds the database connection string. Vercel's Supabase integration may prefix the
 * variables (e.g. PLAYDESC_BOOKING_POSTGRES_URL), so any *_POSTGRES_URL is accepted.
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
  if (!users.length && !appPassword) throw new Error('APP_USERS (or APP_PASSWORD) must be set.');
  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret) {
    if (env.VERCEL) throw new Error('SESSION_SECRET must be set.');
    sessionSecret = crypto.randomBytes(32).toString('hex');
    console.warn('SESSION_SECRET is not set – using a temporary key (everyone is logged out on restart).');
  }
  const mock = env.LINKUP_MOCK === '1' || env.LINKUP_MOCK === 'true';
  const databaseUrl = findDatabaseUrl(env);
  if (env.VERCEL && !databaseUrl) throw new Error('DATABASE_URL (Supabase) must be set.');
  const missingLinkup = mock ? [] : ['LINKUP_API_KEY', 'LINKUP_ACCOUNT_ID'].filter((k) => !env[k]);
  return {
    users, appPassword, sessionSecret, mock, databaseUrl,
    cronSecret: env.CRON_SECRET || '',
    pgliteDir: env.PGLITE_DIR ?? path.join(__dirname, '..', 'data', 'pglite'),
    apiKey: env.LINKUP_API_KEY, accountId: env.LINKUP_ACCOUNT_ID, missingLinkup,
    inviteExpiryDays: Number(env.INVITE_EXPIRY_DAYS) || 30,
  };
}

/** LinkupAPI keys missing: the app otherwise works, but anything involving LinkedIn gives a clear error. */
function createUnconfiguredClient(missing) {
  const fail = async () => {
    const e = new Error(`LinkupAPI is not connected yet – add ${missing.join(' and ')} in Vercel (or set LINKUP_MOCK=1 for test mode).`);
    e.status = 503;
    throw e;
  };
  return { mock: false, unconfigured: missing, checkConnection: fail, invite: fail, sendMessage: fail, getConversation: fail, listAccounts: fail, listConnections: fail, getFeed: fail, checkConnectionFor: fail, sendMessageFor: fail, inviteFor: fail, searchPeopleFor: fail, searchCompanies: fail, getCompany: fail, getProfilePosts: fail, getProfileComments: fail, getProfileReactions: fail, searchPeople: fail, createWebhook: fail };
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
            await activities.onNewContacts(ids).catch((err) => console.error('Auto-watch:', err));
            await outgoing.dispatch(ids);
          },
        });
        const companies = createCompaniesService({ db, linkup, listAccounts: () => connections.linkedinAccounts() });
        const ai = createAiService({ db, secret: config.sessionSecret, mock: config.mock });
        const prospects = createProspectsService({ db, linkup, ai, listAccounts: () => connections.linkedinAccounts() });
        const viewers = createViewersService({ db, linkup, ai, contextText: () => prospects.contextText(), listAccounts: () => connections.linkedinAccounts() });
        const today = createTodayService({ db, linkup, ai, contextText: () => prospects.contextText(), listAccounts: () => connections.linkedinAccounts() });
        return { db, linkup, outreach, connections, outgoing, activities, companies, ai, prospects, viewers, today };
      })();
      promise.catch(() => { promise = undefined; }); // retry on the next call if the connection failed
    }
    return promise;
  };
}

module.exports = { parseUsers, readConfig, makeContextFactory, findDatabaseUrl };
