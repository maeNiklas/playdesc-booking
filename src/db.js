// Database layer for Postgres (Supabase in production). Without DATABASE_URL, PGlite (an embedded
// Postgres) is used so the app and the tests can run locally without Supabase.

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS contacts (
    id SERIAL PRIMARY KEY,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    linkedin_url TEXT UNIQUE,
    profile_urn TEXT,
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    -- connected | pending_sent | pending_received | not_connected | unknown
    connection_status TEXT NOT NULL DEFAULT 'unknown',
    status_checked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS templates (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    invite_note TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS outreach (
    id SERIAL PRIMARY KEY,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    template_id INTEGER REFERENCES templates(id) ON DELETE SET NULL,
    message_text TEXT NOT NULL,
    invite_note TEXT NOT NULL DEFAULT '',
    meeting_at TEXT,
    -- sent | waiting_for_accept | sending | failed | expired | cancelled
    status TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    invite_sent_at TIMESTAMPTZ,
    sent_at TIMESTAMPTZ,
    last_checked_at TIMESTAMPTZ,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS outreach_status ON outreach(status);
  CREATE INDEX IF NOT EXISTS outreach_contact ON outreach(contact_id);

  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    -- admin | user
    role TEXT NOT NULL DEFAULT 'user',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_name_lower ON users (lower(name));

  -- Version 2: connections detected on the linked LinkedIn accounts (for the New Contacts timeline)
  CREATE TABLE IF NOT EXISTS linkedin_connections (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL DEFAULT '',
    profile_url TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    job_title TEXT NOT NULL DEFAULT '',
    profile_picture TEXT NOT NULL DEFAULT '',
    member_urn TEXT,
    -- true = already existed at the first sync (baseline, not shown in the timeline)
    baseline BOOLEAN NOT NULL DEFAULT false,
    -- sync | webhook
    source TEXT NOT NULL DEFAULT 'sync',
    detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, profile_url)
  );
  CREATE INDEX IF NOT EXISTS linkedin_connections_timeline ON linkedin_connections (baseline, detected_at DESC);

  CREATE TABLE IF NOT EXISTS linkedin_sync (
    account_id TEXT PRIMARY KEY,
    account_name TEXT NOT NULL DEFAULT '',
    baseline_at TIMESTAMPTZ,
    last_sync_at TIMESTAMPTZ,
    last_error TEXT
  );

  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS feed_synced_at TIMESTAMPTZ;
  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS feed_error TEXT;
  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS full_synced_at TIMESTAMPTZ;
  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS full_sync_offset INTEGER;
  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS full_sync_total INTEGER;
  ALTER TABLE linkedin_sync ADD COLUMN IF NOT EXISTS full_sync_error TEXT;

  -- Version 2: contacts' activities (feed and watched contacts)
  CREATE TABLE IF NOT EXISTS linkedin_activities (
    id SERIAL PRIMARY KEY,
    activity_key TEXT NOT NULL UNIQUE,
    -- post | reshare | comment | reaction | activity
    type TEXT NOT NULL,
    -- feed | watch
    source TEXT NOT NULL,
    account_id TEXT,
    account_name TEXT NOT NULL DEFAULT '',
    actor_name TEXT NOT NULL DEFAULT '',
    actor_profile_url TEXT,
    actor_headline TEXT NOT NULL DEFAULT '',
    actor_picture TEXT NOT NULL DEFAULT '',
    text TEXT,
    post_url TEXT,
    post_author_name TEXT,
    post_text TEXT,
    reaction_type TEXT,
    header TEXT,
    media_type TEXT,
    occurred_at TIMESTAMPTZ,
    occurred_approx BOOLEAN NOT NULL DEFAULT false,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS linkedin_activities_time ON linkedin_activities ((COALESCE(occurred_at, detected_at)) DESC);

  CREATE TABLE IF NOT EXISTS watched_contacts (
    id SERIAL PRIMARY KEY,
    profile_url TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    picture TEXT NOT NULL DEFAULT '',
    added_by TEXT NOT NULL DEFAULT '',
    auto BOOLEAN NOT NULL DEFAULT false,
    added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_scan_at TIMESTAMPTZ,
    last_error TEXT,
    activity_count INTEGER NOT NULL DEFAULT 0
  );

  -- Version 2: company matching (company in via webhook -> which connections work there)
  CREATE TABLE IF NOT EXISTS company_lookups (
    id SERIAL PRIMARY KEY,
    -- webhook | manual
    source TEXT NOT NULL DEFAULT 'webhook',
    received_by TEXT NOT NULL DEFAULT '',
    company_name TEXT,
    domain TEXT,
    linkedin_url TEXT,
    raw TEXT,
    -- pending | processing | done | error
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    company_url TEXT,
    resolved_name TEXT,
    -- linkedin_url | domain | name | company_name | none
    match_method TEXT,
    match_count INTEGER NOT NULL DEFAULT 0,
    received_count INTEGER NOT NULL DEFAULT 1,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_received_at TIMESTAMPTZ,
    started_at TIMESTAMPTZ,
    processed_at TIMESTAMPTZ
  );

  -- Signals: free text about why the company is relevant to contact. One row per received signal.
  CREATE TABLE IF NOT EXISTS company_signals (
    id SERIAL PRIMARY KEY,
    lookup_id INTEGER NOT NULL REFERENCES company_lookups(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'webhook',
    received_by TEXT NOT NULL DEFAULT '',
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS company_signals_lookup ON company_signals (lookup_id, received_at DESC);

  ALTER TABLE company_lookups ADD COLUMN IF NOT EXISTS scored_at TIMESTAMPTZ;
  ALTER TABLE company_lookups ADD COLUMN IF NOT EXISTS scored_context_hash TEXT;
  ALTER TABLE company_lookups ADD COLUMN IF NOT EXISTS scored_signal_count INTEGER;

  -- Version 2: context documents (markdown) describing what we do, used by the AI
  CREATE TABLE IF NOT EXISTS context_docs (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    content TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_by TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS company_lookup_matches (
    id SERIAL PRIMARY KEY,
    lookup_id INTEGER NOT NULL REFERENCES company_lookups(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    account_name TEXT,
    name TEXT,
    headline TEXT,
    location TEXT,
    profile_url TEXT,
    profile_picture TEXT
  );
  CREATE INDEX IF NOT EXISTS company_lookup_matches_lookup ON company_lookup_matches (lookup_id);

  -- Version 2: AI relevance score per person at a matched company
  CREATE TABLE IF NOT EXISTS prospect_scores (
    id SERIAL PRIMARY KEY,
    lookup_id INTEGER NOT NULL REFERENCES company_lookups(id) ON DELETE CASCADE,
    person_key TEXT NOT NULL,
    score INTEGER NOT NULL,
    reason TEXT,
    angle TEXT,
    provider TEXT,
    model TEXT,
    context_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (lookup_id, person_key)
  );

  -- Version 2: AI-written LinkedIn messages / connection-request notes
  CREATE TABLE IF NOT EXISTS prospect_messages (
    id SERIAL PRIMARY KEY,
    lookup_id INTEGER NOT NULL REFERENCES company_lookups(id) ON DELETE CASCADE,
    person_key TEXT NOT NULL,
    person_name TEXT,
    profile_url TEXT,
    sender_account_id TEXT NOT NULL,
    sender_account_name TEXT,
    -- message | invite
    mode TEXT NOT NULL,
    text TEXT NOT NULL,
    -- draft | sending | sent | discarded
    status TEXT NOT NULL DEFAULT 'draft',
    provider TEXT,
    model TEXT,
    error TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    sent_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS prospect_messages_lookup ON prospect_messages (lookup_id, person_key);

  -- Version 2: AI relevance of watched contacts' activities (posts, comments, reactions) to the Context
  CREATE TABLE IF NOT EXISTS activity_scores (
    activity_id INTEGER PRIMARY KEY REFERENCES linkedin_activities(id) ON DELETE CASCADE,
    score INTEGER NOT NULL,
    reason TEXT,
    angle TEXT,
    provider TEXT,
    model TEXT,
    context_hash TEXT,
    dismissed BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE prospect_messages ALTER COLUMN lookup_id DROP NOT NULL;
  ALTER TABLE prospect_messages ADD COLUMN IF NOT EXISTS activity_id INTEGER REFERENCES linkedin_activities(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS prospect_messages_person ON prospect_messages (person_key) WHERE lookup_id IS NULL;

  -- Version 2: people who viewed the connected accounts' profiles (prospects, scored against the Context)
  CREATE TABLE IF NOT EXISTS profile_viewers (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL DEFAULT '',
    viewer_url TEXT NOT NULL,
    public_url TEXT,
    name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    picture TEXT NOT NULL DEFAULT '',
    current_title TEXT,
    current_company TEXT,
    industry TEXT NOT NULL DEFAULT '',
    experience TEXT,
    summary TEXT NOT NULL DEFAULT '',
    relationship TEXT NOT NULL DEFAULT '',
    enriched_at TIMESTAMPTZ,
    enrich_error TEXT,
    score INTEGER,
    reason TEXT,
    angle TEXT,
    provider TEXT,
    model TEXT,
    scored_at TIMESTAMPTZ,
    dismissed BOOLEAN NOT NULL DEFAULT false,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, viewer_url)
  );
  ALTER TABLE prospect_messages ADD COLUMN IF NOT EXISTS viewer_id INTEGER REFERENCES profile_viewers(id) ON DELETE SET NULL;

  -- Version 3: "Who should I work on today?" lists
  CREATE TABLE IF NOT EXISTS today_lists (
    id SERIAL PRIMARY KEY,
    -- all | activity | viewers | companies
    source TEXT NOT NULL DEFAULT 'all',
    created_by TEXT NOT NULL DEFAULT '',
    candidate_count INTEGER NOT NULL DEFAULT 0,
    provider TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS today_items (
    id SERIAL PRIMARY KEY,
    list_id INTEGER NOT NULL REFERENCES today_lists(id) ON DELETE CASCADE,
    rank INTEGER NOT NULL,
    person_key TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    picture TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    profile_url TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    why TEXT NOT NULL DEFAULT '',
    approach TEXT NOT NULL DEFAULT '',
    signals JSONB NOT NULL DEFAULT '[]',
    dismissed BOOLEAN NOT NULL DEFAULT false
  );
  CREATE INDEX IF NOT EXISTS today_items_list ON today_items (list_id, rank);
  CREATE TABLE IF NOT EXISTS today_dismissed (
    person_key TEXT PRIMARY KEY,
    until TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS person_profiles (
    profile_url TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    fetched_by TEXT,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE prospect_messages ADD COLUMN IF NOT EXISTS today_item_id INTEGER REFERENCES today_items(id) ON DELETE SET NULL;
  -- What earlier contact between sender and recipient the AI took into account when writing the draft
  ALTER TABLE prospect_messages ADD COLUMN IF NOT EXISTS history_note TEXT;
  -- Sending schedule: when a message written outside the sending hours goes out (status = scheduled)
  ALTER TABLE prospect_messages ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

  -- Inbox: LinkedIn conversations (one row per account + conversation), kept up to date from list_inbox
  CREATE TABLE IF NOT EXISTS inbox_threads (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    profile_url TEXT,
    picture TEXT NOT NULL DEFAULT '',
    last_text TEXT NOT NULL DEFAULT '',
    last_at TIMESTAMPTZ,
    last_from_me BOOLEAN NOT NULL DEFAULT false,
    last_inbound_at TIMESTAMPTZ,
    unread BOOLEAN NOT NULL DEFAULT false,
    archived BOOLEAN NOT NULL DEFAULT false,
    -- person_key of the playdesc outreach the conversation belongs to (null = an ordinary conversation)
    outreach_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (account_id, conversation_id)
  );
  CREATE INDEX IF NOT EXISTS inbox_threads_recent ON inbox_threads (last_at DESC);
  ALTER TABLE inbox_threads ADD COLUMN IF NOT EXISTS last_inbound_text TEXT;
  -- Suggested inbox replies and exactly what each was based on (shown to the user)
  CREATE TABLE IF NOT EXISTS reply_suggestions (
    id SERIAL PRIMARY KEY,
    thread_id INTEGER,
    person_key TEXT NOT NULL DEFAULT '',
    person_name TEXT NOT NULL DEFAULT '',
    headline TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    account_name TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    sections JSONB NOT NULL DEFAULT '[]',
    provider TEXT,
    model TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  -- People taken out of cool down by hand (they may show up in the lists again)
  CREATE TABLE IF NOT EXISTS cooldown_released (
    person_key TEXT PRIMARY KEY,
    released_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Version 2: outgoing webhooks for new contacts
  CREATE TABLE IF NOT EXISTS outgoing_webhooks (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL DEFAULT 'Webhook',
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    -- NULL = all LinkedIn accounts
    account_id TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id SERIAL PRIMARY KEY,
    webhook_id INTEGER NOT NULL REFERENCES outgoing_webhooks(id) ON DELETE CASCADE,
    connection_id INTEGER NOT NULL REFERENCES linkedin_connections(id) ON DELETE CASCADE,
    -- pending | sending | retrying | sent | failed
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    response_status INTEGER,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_attempt_at TIMESTAMPTZ,
    next_attempt_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    UNIQUE (webhook_id, connection_id)
  );
  CREATE INDEX IF NOT EXISTS webhook_deliveries_status ON webhook_deliveries (status);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  -- Web research on a person and their company (ChatGPT with web search), run in the background at OpenAI.
  CREATE TABLE IF NOT EXISTS person_research (
    id SERIAL PRIMARY KEY,
    person_key TEXT NOT NULL,
    person_name TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    -- running | completed | failed
    status TEXT NOT NULL DEFAULT 'running',
    response_id TEXT,
    result JSONB,
    sources JSONB,
    error TEXT,
    provider TEXT,
    model TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS person_research_person ON person_research (person_key, id DESC);

  -- Which user a LinkedIn account belongs to, and the hosted connection links users start.
  CREATE TABLE IF NOT EXISTS linkedin_owners (
    account_id TEXT PRIMARY KEY,
    user_key TEXT NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    account_name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS linkedin_owners_user ON linkedin_owners (user_key);
  CREATE TABLE IF NOT EXISTS linkedin_connect_links (
    link_id TEXT PRIMARY KEY,
    user_key TEXT NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    reconnect_account_id TEXT,
    account_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS linkedin_connect_links_user ON linkedin_connect_links (user_key, created_at DESC);
`;

/** Platform tables (customers, logins, invites) – shared by all customers, always schema-qualified. */
const PLATFORM_SCHEMA = `
  CREATE SCHEMA IF NOT EXISTS platform;
  CREATE TABLE IF NOT EXISTS platform.tenants (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    schema_name TEXT NOT NULL UNIQUE,
    -- active | paused
    status TEXT NOT NULL DEFAULT 'active',
    -- LinkupAPI: own API key (encrypted, NULL = playdesc's key), the LinkedIn accounts the customer may use
    -- (NULL = every account on the key that no other customer has) and the default sender
    linkup_api_key TEXT,
    account_ids JSONB,
    main_account_id TEXT,
    schema_version TEXT,
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS platform.logins (
    name_lower TEXT PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS logins_tenant ON platform.logins (tenant_id, user_id);
  CREATE TABLE IF NOT EXISTS platform.mcp_tokens (
    id SERIAL PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
  );
  -- OAuth for the MCP connector (ChatGPT, Claude …): registered apps, one-time codes, refresh tokens
  CREATE TABLE IF NOT EXISTS platform.oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL DEFAULT '',
    redirect_uris TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS platform.oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    tenant_id INTEGER NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
  );
  CREATE TABLE IF NOT EXISTS platform.oauth_refresh (
    token_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    tenant_id INTEGER NOT NULL,
    mcp_token_id INTEGER NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
  );
  CREATE TABLE IF NOT EXISTS platform.invites (
    id SERIAL PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES platform.tenants(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'admin',
    created_by TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    used_by TEXT,
    revoked_at TIMESTAMPTZ
  );
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'paid';
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS contact_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS contact_email TEXT NOT NULL DEFAULT '';
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
  -- Billing: a free account can become paid on a date (YYYY-MM-DD). Paid accounts pay by invoice or by card via Stripe
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS paid_from TEXT;
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS billing_method TEXT NOT NULL DEFAULT 'invoice';
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS subscription_status TEXT;
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS subscription_period_end TIMESTAMPTZ;
  ALTER TABLE platform.tenants ADD COLUMN IF NOT EXISTS subscription_extra_qty INTEGER;
  CREATE TABLE IF NOT EXISTS platform.kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE platform.invites ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMPTZ;
  ALTER TABLE platform.invites ADD COLUMN IF NOT EXISTS email_error TEXT
`;

const SCHEMA_VERSION = require('node:crypto').createHash('sha256').update(SCHEMA).digest('hex').slice(0, 16);
const SCHEMA_NAME_RE = /^(public|t_[0-9]+)$/;

/**
 * Common interface: all(sql, params), get(sql, params), run(sql, params) -> number of affected rows.
 * scoped(schema) returns the same interface where every query runs with search_path = that schema only,
 * so a customer's queries can only ever reach the customer's own tables.
 */
function wrap(queryFn, closeFn, scopedQueryFn, scopedExecFn) {
  const api = (q) => ({
    async all(sql, params = []) { return (await q(sql, params)).rows; },
    async get(sql, params = []) { return (await q(sql, params)).rows[0]; },
    async run(sql, params = []) { const r = await q(sql, params); return r.rowCount ?? r.affectedRows ?? 0; },
  });
  const root = { ...api(queryFn), close: closeFn };
  const cache = new Map();
  root.scoped = (schema) => {
    if (!SCHEMA_NAME_RE.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
    if (schema === 'public') return root;
    if (!cache.has(schema)) cache.set(schema, { ...api((sql, params) => scopedQueryFn(schema, sql, params)), schema, exec: (sql) => scopedExecFn(schema, sql) });
    return cache.get(schema);
  };
  return root;
}

async function connectPostgres(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  // Supabase requires SSL. sslmode is removed from the URL so the SSL setting below applies.
  const connectionString = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
  const pool = new Pool({
    connectionString,
    ssl: local ? false : { rejectUnauthorized: false },
    max: Number(process.env.DB_POOL_MAX) || 3,
    idleTimeoutMillis: 10000,
  });
  // SET LOCAL inside a transaction also works through Supabase's transaction pooler.
  const inSchema = async (schema, fn) => {
    const c = await pool.connect();
    try {
      await c.query(`BEGIN; SET LOCAL search_path TO "${schema}"`);
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { c.release(); }
  };
  return wrap((sql, params) => pool.query(sql, params), () => pool.end(),
    (schema, sql, params) => inSchema(schema, (c) => c.query(sql, params)),
    (schema, sql) => inSchema(schema, (c) => c.query(sql)));
}

async function connectPglite(dataDir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  const inSchema = (schema, fn) => db.transaction(async (tx) => { await tx.exec(`SET LOCAL search_path TO "${schema}"`); return fn(tx); });
  return wrap((sql, params) => db.query(sql, params), () => db.close(),
    (schema, sql, params) => inSchema(schema, (tx) => tx.query(sql, params)),
    (schema, sql) => inSchema(schema, (tx) => tx.exec(sql)));
}

/**
 * Opens the database and creates the tables if they are missing.
 * url: Postgres URL (Supabase) or empty for PGlite. pgliteDir: directory for local PGlite, empty = in memory.
 */
async function openDb({ url, pgliteDir } = {}) {
  const db = url ? await connectPostgres(url) : await connectPglite(pgliteDir);
  for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await db.run(stmt);
  const { n } = await db.get('SELECT COUNT(*)::int AS n FROM templates');
  if (n === 0) await seedTemplates(db);
  // Platform: the existing data in "public" is the first customer (playdesc's own).
  for (const stmt of PLATFORM_SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await db.run(stmt);
  await db.run("INSERT INTO platform.tenants (id, name, schema_name, schema_version) VALUES (1, 'Mindwile', 'public', $1) ON CONFLICT (id) DO UPDATE SET schema_version = EXCLUDED.schema_version", [SCHEMA_VERSION]);
  // The first customer was called "playdesc" at first; it is Mindwile (renaming it in the admin later sticks).
  await db.run("UPDATE platform.tenants SET name = 'Mindwile' WHERE id = 1 AND name = 'playdesc'");
  await db.run("SELECT setval(pg_get_serial_sequence('platform.tenants', 'id'), GREATEST((SELECT MAX(id) FROM platform.tenants), 1))");
  await db.run('INSERT INTO platform.logins (name_lower, tenant_id, user_id) SELECT lower(name), 1, id FROM public.users ON CONFLICT (name_lower) DO NOTHING');
  return db;
}

/** Creates (or upgrades) a customer's tables in its own schema – one round trip. */
async function ensureTenantSchema(db, schemaName) {
  if (!/^t_[0-9]+$/.test(schemaName)) throw new Error(`Invalid schema name: ${schemaName}`);
  const row = await db.get('SELECT schema_version FROM platform.tenants WHERE schema_name = $1', [schemaName]);
  if (row && row.schema_version === SCHEMA_VERSION) return false;
  await db.run(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
  await db.scoped(schemaName).exec(SCHEMA);
  await db.run('UPDATE platform.tenants SET schema_version = $1 WHERE schema_name = $2', [SCHEMA_VERSION, schemaName]);
  return true;
}

async function seedTemplates(db) {
  const rows = [
    [
      'Meeting confirmation',
      "Hi {firstname},\n\nThanks for taking the time to talk with {booker} – I'm looking forward to our meeting on {meetingdate} at {meetingtime}.\n\nFeel free to message me here if anything comes up before then.\n\nBest regards",
      'Hi {firstname}! We have a meeting booked on {meetingdate} – looking forward to it. Would be great to connect here beforehand.',
    ],
    [
      'Quick hello before the meeting',
      "Hi {firstname}, great that we're meeting on {meetingdate}! Let me know if there's anything in particular you'd like us to cover.",
      'Hi {firstname}! Looking forward to our meeting on {meetingdate}.',
    ],
    [
      'Meeting with agenda',
      "Hi {firstname},\n\nSee you on {meetingdate} at {meetingtime}. Here's my suggested agenda:\n\n1. A quick look at {company} and your current challenges\n2. How we can help\n3. Next steps\n\nFeel free to add anything you'd like to discuss.\n\nBest regards",
      "Hi {firstname}! Looking forward to our meeting on {meetingdate} – I'd like to connect here so I can share the agenda.",
    ],
  ];
  let i = 1;
  for (const [name, body, note] of rows) {
    await db.run('INSERT INTO templates (name, body, invite_note, sort_order) VALUES ($1, $2, $3, $4)', [name, body, note, i++]);
  }
}

module.exports = { openDb, ensureTenantSchema, SCHEMA_VERSION };
