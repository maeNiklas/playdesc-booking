// Databaslager för Postgres (Supabase i drift). Utan DATABASE_URL används PGlite, en inbyggd
// Postgres, så att appen och testerna kan köras lokalt utan Supabase.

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

  -- Version 2: kontakter som upptäckts på de kopplade LinkedIn-kontona (för tidslinjen New Contacts)
  CREATE TABLE IF NOT EXISTS linkedin_connections (
    id SERIAL PRIMARY KEY,
    account_id TEXT NOT NULL,
    account_name TEXT NOT NULL DEFAULT '',
    profile_url TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    job_title TEXT NOT NULL DEFAULT '',
    profile_picture TEXT NOT NULL DEFAULT '',
    member_urn TEXT,
    -- true = fanns redan vid första hämtningen (utgångsläge, visas inte i tidslinjen)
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

  -- Version 2: kontakternas aktiviteter (flöde och bevakade kontakter)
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

  -- Version 2: företagsmatchning (företag in via webhook -> vilka kontakter jobbar där)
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

  -- Version 2: utgående webhooks för nya kontakter
  CREATE TABLE IF NOT EXISTS outgoing_webhooks (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL DEFAULT 'Webhook',
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    -- NULL = alla LinkedIn-konton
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
`;

/** Gemensamt gränssnitt: all(sql, params), get(sql, params), run(sql, params) -> antal påverkade rader. */
function wrap(queryFn, closeFn) {
  return {
    async all(sql, params = []) { return (await queryFn(sql, params)).rows; },
    async get(sql, params = []) { return (await queryFn(sql, params)).rows[0]; },
    async run(sql, params = []) { const r = await queryFn(sql, params); return r.rowCount ?? r.affectedRows ?? 0; },
    close: closeFn,
  };
}

async function connectPostgres(url) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  // Supabase kräver SSL. sslmode i URL:en tas bort så att SSL-inställningen nedan gäller.
  const connectionString = url.replace(/([?&])sslmode=[^&]*&?/, '$1').replace(/[?&]$/, '');
  const pool = new Pool({
    connectionString,
    ssl: local ? false : { rejectUnauthorized: false },
    max: Number(process.env.DB_POOL_MAX) || 3,
    idleTimeoutMillis: 10000,
  });
  return wrap((sql, params) => pool.query(sql, params), () => pool.end());
}

async function connectPglite(dataDir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  return wrap((sql, params) => db.query(sql, params), () => db.close());
}

/**
 * Öppnar databasen och skapar tabellerna om de saknas.
 * url: Postgres-URL (Supabase) eller tom för PGlite. pgliteDir: katalog för lokal PGlite, tom = i minnet.
 */
async function openDb({ url, pgliteDir } = {}) {
  const db = url ? await connectPostgres(url) : await connectPglite(pgliteDir);
  for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await db.run(stmt);
  const { n } = await db.get('SELECT COUNT(*)::int AS n FROM templates');
  if (n === 0) await seedTemplates(db);
  return db;
}

async function seedTemplates(db) {
  const rows = [
    [
      'Bekräftelse på bokat möte',
      'Hej {förnamn}!\n\nTack för att du tog dig tid att prata med {bokare} – jag ser fram emot vårt möte {mötesdatum} kl. {mötestid}.\n\nHör gärna av dig här om något dyker upp innan dess.\n\nVänliga hälsningar',
      'Hej {förnamn}! Vi har ett möte inbokat {mötesdatum} – ser fram emot att ses. Connectar gärna här i förväg.',
    ],
    [
      'Kort hälsning inför mötet',
      'Hej {förnamn}, kul att vi ska ses {mötesdatum}! Säg till om det är något särskilt du vill att vi tar upp.',
      'Hej {förnamn}! Ser fram emot vårt möte {mötesdatum}.',
    ],
    [
      'Möte med agenda',
      'Hej {förnamn}!\n\nVi ses {mötesdatum} kl. {mötestid}. Mitt förslag på agenda:\n\n1. Kort om {företag} och era utmaningar\n2. Hur vi kan hjälpa till\n3. Nästa steg\n\nLägg gärna till något om du vill.\n\nHälsningar',
      '',
    ],
  ];
  let i = 1;
  for (const [name, body, note] of rows) {
    await db.run('INSERT INTO templates (name, body, invite_note, sort_order) VALUES ($1, $2, $3, $4)', [name, body, note, i++]);
  }
}

module.exports = { openDb };
