// Reads settings from environment variables and creates the database + LinkupAPI client (once per process).
const crypto = require('node:crypto');
const path = require('node:path');
const { openDb, ensureTenantSchema } = require('./db');
const { createTenantsService, scopeLinkup } = require('./tenants');
const { createMailer } = require('./email');
const { httpError } = require('./outreach');
const { createLinkupClient, createMockClient } = require('./linkup');
const { createOutreachService } = require('./outreach');
const { createConnectionsService } = require('./connections');
const { createOutgoingService } = require('./outgoing');
const { createActivitiesService } = require('./activities');
const { createCompaniesService } = require('./companies');
const { createAiService } = require('./ai');
const { createProspectsService } = require('./prospects');
const { createScheduleService } = require('./schedule');
const { createLimitsService } = require('./limits');
const { createInboxService } = require('./inbox');
const { createStripeClient, createMockStripe } = require('./stripe');
const { createBillingService } = require('./billing');
const { createViewersService } = require('./viewers');
const { createTodayService } = require('./today');
const { createLinkedinConnectService } = require('./linkedinConnect');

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
  // Only these fixed accounts (APP_USERS) may open the platform admin. Default: the first one.
  const platformAdmins = (env.PLATFORM_ADMINS ? env.PLATFORM_ADMINS.split(/[;,]/) : users.slice(0, 1).map((u) => u.name))
    .map((s) => s.trim().toLowerCase()).filter(Boolean);
  return {
    users, appPassword, sessionSecret, mock, databaseUrl, platformAdmins,
    cronSecret: env.CRON_SECRET || '',
    pgliteDir: env.PGLITE_DIR ?? path.join(__dirname, '..', 'data', 'pglite'),
    apiKey: env.LINKUP_API_KEY, accountId: env.LINKUP_ACCOUNT_ID, missingLinkup,
    inviteExpiryDays: Number(env.INVITE_EXPIRY_DAYS) || 30,
    // Invitation emails (Resend). APP_URL is the address used in the links (default: the request's host).
    mailer: createMailer({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM, mock }),
    appUrl: (env.APP_URL || '').replace(/\/+$/, ''),
    stripeKey: env.STRIPE_SECRET_KEY || '',
  };
}

/** LinkupAPI keys missing: the app otherwise works, but anything involving LinkedIn gives a clear error. */
function createUnconfiguredClient(missing, message) {
  const fail = async () => {
    const e = new Error(message || `LinkupAPI is not connected yet – add ${missing.join(' and ')} in Vercel (or set LINKUP_MOCK=1 for test mode).`);
    e.status = 503;
    throw e;
  };
  return { mock: false, unconfigured: missing, checkConnection: fail, invite: fail, sendMessage: fail, getConversation: fail, listAccounts: fail, listConnections: fail, getFeed: fail, checkConnectionFor: fail, sendMessageFor: fail, inviteFor: fail, getConversationFor: fail, searchPeopleFor: fail, searchCompanies: fail, getCompany: fail, getProfilePosts: fail, getProfileComments: fail, getProfileReactions: fail, searchPeople: fail, createWebhook: fail, getViewers: fail, getProfile: fail, getMe: fail, listInbox: fail };
}

/**
 * getCtx(tenantId = 1) returns the services for one customer: its own database schema, its own
 * LinkedIn accounts and its own AI settings. Everything is created once per process and customer.
 */
function makeContextFactory(config) {
  let rootPromise;
  const tenantCtx = new Map(); // tenantId -> { sig, promise }
  let mockClient;

  function root() {
    if (!rootPromise) {
      rootPromise = (async () => {
        const db = await openDb({ url: config.databaseUrl, pgliteDir: config.pgliteDir });
        const tenants = createTenantsService({ db, secret: config.sessionSecret });
        // Card payments: Stripe with STRIPE_SECRET_KEY; in test mode without a key, a fake Stripe where checkout pays at once.
        const stripe = config.stripeKey ? createStripeClient({ secretKey: config.stripeKey }) : config.mock ? createMockStripe() : null;
        const billing = createBillingService({ db, tenants, stripe, secret: config.sessionSecret });
        return { db, tenants, billing };
      })();
      rootPromise.catch(() => { rootPromise = undefined; }); // retry on the next call if the connection failed
    }
    return rootPromise;
  }

  /** A client on the customer's LinkupAPI key that needs no account (accounts list, connection links). Null without a key. */
  function keyClient(t, tenants) {
    if (config.mock) return (mockClient = mockClient || createMockClient());
    const apiKey = tenants.apiKeyOf(t) || config.apiKey;
    if (!apiKey) return null;
    return createLinkupClient({ apiKey, accountId: config.accountId || 'none' });
  }

  function baseLinkup(t, tenants) {
    if (config.mock) return (mockClient = mockClient || createMockClient());
    const apiKey = tenants.apiKeyOf(t) || config.apiKey;
    // The default account from Vercel only counts if it is one of this customer's accounts.
    const ownsDefault = !Array.isArray(t.account_ids) || t.account_ids.includes(config.accountId);
    const accountId = t.main_account_id || (t.id === 1 && ownsDefault ? config.accountId : null);
    if (t.id === 1 && config.missingLinkup.length && !t.linkup_api_key) return createUnconfiguredClient(config.missingLinkup);
    if (!apiKey) return createUnconfiguredClient(['LINKUP_API_KEY'], 'LinkupAPI is not connected for this account yet – contact playdesc.');
    if (!accountId) return createUnconfiguredClient(['account'], 'No LinkedIn account is connected to this account yet – contact playdesc.');
    return createLinkupClient({ apiKey, accountId });
  }

  async function build(t, rootCtx) {
    const { db: rootDb, tenants } = rootCtx;
    if (t.schema_name !== 'public') await ensureTenantSchema(rootDb, t.schema_name);
    const db = rootDb.scoped(t.schema_name);
    if (!Array.isArray(t.account_ids)) {
      // Old setup ("every account no one else has"): pin today's accounts so customers can never mix.
      try {
        const kc = keyClient(t, tenants);
        if (kc && !(t.id === 1 && config.missingLinkup.length && !t.linkup_api_key)) {
          const { items } = await kc.listAccounts();
          const ids = (items || []).filter((a) => (a.platform || 'linkedin') === 'linkedin').map((a) => a.account_id);
          t = await tenants.pinAccounts(t, ids, config.accountId);
        }
      } catch (err) { console.error(`Could not pin LinkedIn accounts for ${t.name}:`, err.message); }
    }
    if (t.id === 1 && !config.mock && Array.isArray(t.account_ids) && !t.account_ids.length) {
      // Mindwile gets its default (or only) connected account back – but never one another customer has.
      try {
        const { items } = await keyClient(t, tenants).listAccounts();
        const linkedin = (items || []).filter((a) => (a.platform || 'linkedin') === 'linkedin').map((a) => a.account_id);
        const pick = linkedin.includes(config.accountId) ? config.accountId : linkedin.length === 1 ? linkedin[0] : null;
        if (pick) t = await tenants.reclaimDefault(t, pick);
      } catch (err) { console.error('Reclaim default account:', err.message); }
    }
    const allowed = async () => tenants.allowedAccounts((await tenants.get(t.id)) || t);
    const linkup = scopeLinkup(baseLinkup(t, tenants), allowed, t.main_account_id);
    const schedule = createScheduleService({ db });
    const outreach = createOutreachService({ db, linkup, inviteExpiryDays: config.inviteExpiryDays, schedule });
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
    // Customers without their own AI keys use playdesc's (customer 1) – the keys are never shown to them.
    const sharedConfig = t.id === 1 ? null : async () => (await getCtx(1)).ai.ownConfig();
    const ai = createAiService({ db, secret: config.sessionSecret, mock: config.mock, sharedConfig });
    const limits = createLimitsService({ db, linkup, schedule, listAccounts: () => connections.linkedinAccounts() });
    const noteMax = (accountId) => limits.noteMax(accountId);
    const prospects = createProspectsService({ db, linkup, ai, schedule, noteMax, listAccounts: () => connections.linkedinAccounts() });
    const inbox = createInboxService({ db, linkup, prospects, listAccounts: () => connections.linkedinAccounts() });
    const viewers = createViewersService({ db, linkup, ai, noteMax, contextText: () => prospects.contextText(), listAccounts: () => connections.linkedinAccounts() });
    const linkedin = createLinkedinConnectService({
      db, client: keyClient(t, tenants), tenants, tenant: async () => (await tenants.get(t.id, { fresh: true })) || t,
      defaultAccountId: t.id === 1 ? config.accountId || null : null,
    });
    const today = createTodayService({ db, linkup, ai, contextText: () => prospects.contextText(), listAccounts: () => connections.linkedinAccounts(),
      activityMinScore: () => prospects.activityMinScore(), noteMax, excludedKeys: (keys) => inbox.excludedKeys(keys) });
    return { db, rootDb, tenants, tenant: t, linkup, outreach, connections, outgoing, activities, companies, ai, prospects, viewers, today, linkedin, schedule, limits, inbox };
  }

  async function getCtx(tenantId = 1) {
    const rootCtx = await root();
    const t = await rootCtx.tenants.get(tenantId);
    if (!t) throw httpError(401, 'This account no longer exists.');
    const sig = `${t.schema_name}|${t.main_account_id || ''}|${t.linkup_api_key || ''}`;
    const hit = tenantCtx.get(t.id);
    if (hit && hit.sig === sig) return hit.promise.then((c) => ({ ...c, tenant: t }));
    const promise = build(t, rootCtx);
    tenantCtx.set(t.id, { sig, promise });
    promise.catch(() => tenantCtx.delete(t.id));
    return promise;
  }
  getCtx.root = root;
  /** Every LinkedIn account on the LinkupAPI key a customer uses (for the admin, unfiltered). */
  getCtx.accountsOnKey = async (t) => {
    const { tenants } = await root();
    const base = keyClient(t, tenants);
    if (!base) throw httpError(503, 'No LinkupAPI key – add LINKUP_API_KEY in Vercel or a key for this customer.');
    const { items } = await base.listAccounts();
    return (items || []).map((a) => ({
      id: a.account_id, name: a.account_name || a.account_id, platform: a.platform || 'linkedin',
      status: a.status || (a.is_active ? 'connected' : 'disconnected'),
    }));
  };
  return getCtx;
}

module.exports = { parseUsers, readConfig, makeContextFactory, findDatabaseUrl };
