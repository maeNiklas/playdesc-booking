// MCP connector per customer (Model Context Protocol, Streamable HTTP, stateless JSON responses).
// Each customer gets its own secret connector URL: /mcp/<token>. The token decides the customer, and every
// tool only reads that customer's own schema and LinkedIn accounts – a token can never reach another customer.
const { accessFor } = require('./billing');
const crypto = require('node:crypto');
const { normalizeLinkedinUrl } = require('./csv');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TOKEN_PREFIX = 'pdmcp_';
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Connector tokens, stored hashed in platform.mcp_tokens. */
function createMcpTokens(rootDb) {
  const COLS = 'id, tenant_id, name, created_by, created_at, last_used_at';
  return {
    async list(tenantId) {
      return rootDb.all(`SELECT ${COLS} FROM platform.mcp_tokens WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY id`, [tenantId]);
    },
    async create(tenantId, { name, by }) {
      const token = TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
      const n = String(name || '').trim().slice(0, 80) || 'Claude';
      const row = await rootDb.get(`INSERT INTO platform.mcp_tokens (tenant_id, token_hash, name, created_by) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
        [tenantId, hashToken(token), n, by || '']);
      return { connector: row, token };
    },
    async revoke(tenantId, id) {
      const r = await rootDb.get('UPDATE platform.mcp_tokens SET revoked_at = now() WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING id', [id, tenantId]);
      return !!r;
    },
    async get(id) {
      return rootDb.get(`SELECT ${COLS}, revoked_at FROM platform.mcp_tokens WHERE id = $1`, [id]);
    },
    /** The connector a token belongs to, or null. */
    async resolve(token) {
      if (!token || !String(token).startsWith(TOKEN_PREFIX)) return null;
      const row = await rootDb.get(`SELECT ${COLS} FROM platform.mcp_tokens WHERE token_hash = $1 AND revoked_at IS NULL`, [hashToken(token)]);
      if (row) await rootDb.run('UPDATE platform.mcp_tokens SET last_used_at = now() WHERE id = $1', [row.id]).catch(() => {});
      return row || null;
    },
  };
}

const clamp = (v, def, max) => Math.max(1, Math.min(max, Number.parseInt(v, 10) || def));
const like = (q) => `%${String(q || '').trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const iso = (d) => (d ? new Date(d).toISOString() : null);

/** The tools. Each gets the customer's own context (ctx) only. */
const TOOLS = [
  {
    name: 'search_people',
    description: 'Search the customer\'s LinkedIn network (connections of its own LinkedIn accounts) and booked-meeting contacts by name, title or company. Returns profile URLs to use with get_person.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Name, title or company (empty = most recent)' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, { query, limit }) {
      const n = clamp(limit, 25, 100);
      const q = like(query);
      const conns = await ctx.db.all(
        `SELECT name, job_title, profile_url, account_name, detected_at, baseline FROM linkedin_connections
         WHERE name ILIKE $1 OR job_title ILIKE $1 ORDER BY detected_at DESC LIMIT $2`, [q, n]);
      const contacts = await ctx.db.all(
        `SELECT first_name, last_name, company, title, linkedin_url, connection_status FROM contacts
         WHERE (first_name || ' ' || last_name) ILIKE $1 OR company ILIKE $1 OR title ILIKE $1 ORDER BY updated_at DESC LIMIT $2`, [q, n]);
      return {
        network: conns.map((c) => ({ name: c.name, title: c.job_title, profile_url: c.profile_url, connected_via: c.account_name, new_connection: !c.baseline, detected_at: iso(c.detected_at) })),
        meeting_contacts: contacts.map((c) => ({ name: `${c.first_name} ${c.last_name}`.trim(), company: c.company, title: c.title, profile_url: c.linkedin_url, connection_status: c.connection_status })),
      };
    },
  },
  {
    name: 'get_person',
    description: 'Everything the customer has on one person: which of its LinkedIn accounts are connected to them, outreach and drafted messages, recent LinkedIn activity, today\'s suggestion and web research.',
    inputSchema: { type: 'object', properties: { profile_url: { type: 'string', description: 'LinkedIn profile URL, e.g. https://www.linkedin.com/in/name' } }, required: ['profile_url'] },
    annotations: { readOnlyHint: true },
    async run(ctx, { profile_url }) {
      const url = normalizeLinkedinUrl(profile_url);
      if (!url) throw new Error('Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
      const db = ctx.db;
      const contact = await db.get('SELECT * FROM contacts WHERE linkedin_url = $1', [url]);
      const connections = await db.all('SELECT account_name, name, job_title, detected_at FROM linkedin_connections WHERE profile_url = $1', [url]);
      const outreach = contact ? await db.all('SELECT message_text, status, created_by, created_at, sent_at FROM outreach WHERE contact_id = $1 ORDER BY id DESC LIMIT 20', [contact.id]) : [];
      const messages = await db.all('SELECT person_name, sender_account_name, mode, text, status, created_at, sent_at FROM prospect_messages WHERE profile_url = $1 ORDER BY id DESC LIMIT 20', [url]);
      const activities = await db.all(
        `SELECT type, text, post_url, post_author_name, post_text, reaction_type, COALESCE(occurred_at, detected_at) AS at FROM linkedin_activities
         WHERE actor_profile_url = $1 ORDER BY at DESC LIMIT 15`, [url]);
      const today = await db.get('SELECT person_key, name, headline, company, priority, why, approach FROM today_items WHERE profile_url = $1 ORDER BY id DESC LIMIT 1', [url]);
      const research = today ? await db.get("SELECT status, result, created_at FROM person_research WHERE person_key = $1 ORDER BY id DESC LIMIT 1", [today.person_key]) : null;
      const watched = await db.get('SELECT added_at, activity_count FROM watched_contacts WHERE profile_url = $1', [url]);
      const name = connections[0]?.name || today?.name || (contact ? `${contact.first_name} ${contact.last_name}`.trim() : '') || messages[0]?.person_name || '';
      if (!contact && !connections.length && !messages.length && !activities.length && !today && !watched) return { profile_url: url, found: false, note: 'This person is not in the customer\'s data yet.' };
      return {
        profile_url: url, found: true, name,
        title: connections[0]?.job_title || today?.headline || contact?.title || '',
        company: today?.company || contact?.company || '',
        connected_via: connections.map((c) => ({ account: c.account_name, since: iso(c.detected_at) })),
        watched: watched ? { since: iso(watched.added_at), activities: watched.activity_count } : null,
        meeting_contact: contact ? { email: contact.email, phone: contact.phone, connection_status: contact.connection_status } : null,
        outreach: outreach.map((o) => ({ status: o.status, text: o.message_text, by: o.created_by, created_at: iso(o.created_at), sent_at: iso(o.sent_at) })),
        messages: messages.map((m) => ({ from: m.sender_account_name, kind: m.mode, status: m.status, text: m.text, created_at: iso(m.created_at), sent_at: iso(m.sent_at) })),
        recent_activity: activities.map((a) => ({ type: a.type, at: iso(a.at), text: a.text || a.post_text || '', reaction: a.reaction_type, post_url: a.post_url, post_author: a.post_author_name })),
        today_suggestion: today ? { priority: today.priority, why: today.why, approach: today.approach } : null,
        research: research && research.status === 'completed' ? (typeof research.result === 'string' ? JSON.parse(research.result) : research.result) : null,
      };
    },
  },
  {
    name: 'todays_list',
    description: 'The customer\'s latest "Today" list: the people most worth contacting now, ranked, with why and a suggested approach.',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, { limit }) {
      const list = await ctx.db.get('SELECT id, source, created_by, created_at FROM today_lists ORDER BY id DESC LIMIT 1');
      if (!list) return { list: null, note: 'No Today list has been made yet.' };
      const items = await ctx.db.all('SELECT rank, name, headline, company, profile_url, priority, why, approach FROM today_items WHERE list_id = $1 AND NOT dismissed ORDER BY rank LIMIT $2', [list.id, clamp(limit, 20, 50)]);
      return { created_at: iso(list.created_at), created_by: list.created_by, people: items };
    },
  },
  {
    name: 'recent_activity',
    description: 'Recent LinkedIn activity (posts, comments, reactions) from people in the customer\'s feeds and watch list.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90 }, query: { type: 'string', description: 'Optional filter on person or text' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, { days, query, limit }) {
      const rows = await ctx.db.all(
        `SELECT type, source, actor_name, actor_profile_url, actor_headline, text, post_url, post_author_name, post_text, reaction_type,
                COALESCE(occurred_at, detected_at) AS at FROM linkedin_activities
         WHERE COALESCE(occurred_at, detected_at) > now() - ($1 || ' days')::interval
           AND ($2 = '%%' OR actor_name ILIKE $2 OR text ILIKE $2 OR post_text ILIKE $2)
         ORDER BY at DESC LIMIT $3`, [String(clamp(days, 14, 90)), like(query), clamp(limit, 30, 100)]);
      return rows.map((a) => ({ person: a.actor_name, profile_url: a.actor_profile_url, headline: a.actor_headline, type: a.type, source: a.source, at: iso(a.at),
        text: a.text || '', post_author: a.post_author_name, post_text: (a.post_text || '').slice(0, 600), reaction: a.reaction_type, post_url: a.post_url }));
    },
  },
  {
    name: 'new_connections',
    description: 'People who recently became connected to one of the customer\'s LinkedIn accounts.',
    inputSchema: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365 }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, { days, limit }) {
      const rows = await ctx.db.all(
        `SELECT name, job_title, profile_url, account_name, detected_at FROM linkedin_connections
         WHERE NOT baseline AND detected_at > now() - ($1 || ' days')::interval ORDER BY detected_at DESC LIMIT $2`, [String(clamp(days, 30, 365)), clamp(limit, 30, 100)]);
      return rows.map((c) => ({ name: c.name, title: c.job_title, profile_url: c.profile_url, connected_via: c.account_name, at: iso(c.detected_at) }));
    },
  },
  {
    name: 'companies',
    description: 'Companies the customer has received (e.g. via webhook) and how many of its connections work there.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    annotations: { readOnlyHint: true },
    async run(ctx, { query, limit }) {
      const rows = await ctx.db.all(
        `SELECT id, COALESCE(resolved_name, company_name) AS name, domain, company_url, status, match_count, last_received_at, received_at FROM company_lookups
         WHERE $1 = '%%' OR company_name ILIKE $1 OR resolved_name ILIKE $1 OR domain ILIKE $1 ORDER BY COALESCE(last_received_at, received_at) DESC LIMIT $2`,
        [like(query), clamp(limit, 25, 100)]);
      const out = [];
      for (const r of rows) {
        const people = await ctx.db.all('SELECT DISTINCT person_name, profile_url, sender_account_name FROM prospect_messages WHERE lookup_id = $1 LIMIT 10', [r.id]).catch(() => []);
        out.push({ name: r.name, domain: r.domain, linkedin: r.company_url, status: r.status, connections_there: r.match_count, received_at: iso(r.last_received_at || r.received_at),
          messaged: people.map((p) => ({ name: p.person_name, profile_url: p.profile_url, from: p.sender_account_name })) });
      }
      return out;
    },
  },
  {
    name: 'watch_list',
    description: 'The people the customer watches on LinkedIn.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const { watched } = await ctx.activities.listWatched();
      return watched.map((w) => ({ name: w.name, headline: w.headline, profile_url: w.profile_url, added_by: w.added_by, auto: w.auto, since: iso(w.added_at), activities: w.activity_count }));
    },
  },
  {
    name: 'add_to_watch_list',
    description: 'Start watching a person\'s LinkedIn activity for this customer.',
    inputSchema: { type: 'object', properties: { profile_url: { type: 'string' }, name: { type: 'string' } }, required: ['profile_url'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async run(ctx, { profile_url, name }, { connector }) {
      const url = normalizeLinkedinUrl(profile_url);
      if (!url) throw new Error('Invalid LinkedIn URL. It should look like https://www.linkedin.com/in/name');
      const added = await ctx.activities.addWatched([{ profile_url: url, name: name || url.split('/in/')[1] }], { addedBy: `MCP: ${connector.name}` });
      return { profile_url: url, added: added > 0, note: added ? 'Now watched.' : 'Already on the watch list.' };
    },
  },
  {
    name: 'linkedin_accounts',
    description: 'The LinkedIn accounts connected to this customer (the only accounts the data above comes from).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    async run(ctx) {
      const accounts = await ctx.connections.linkedinAccounts().catch(() => []);
      return accounts;
    },
  },
];

/** Express handler for /mcp and /mcp/:token. */
function createMcpHandler({ getCtx, tokens, metadataUrl = null, log = console.log }) {
  const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function handleOne(msg, auth) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid request');
    const isNotification = msg.id === undefined || msg.id === null;
    const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'playdesc', title: `playdesc – ${auth.tenant.name}`, version: '1.0.0' },
          instructions: `LinkedIn outreach data for ${auth.tenant.name} in playdesc: its network, contacts, activity, Today list, companies and watch list. Only ${auth.tenant.name}'s own data and LinkedIn accounts are available.`,
        });
      }
      case 'ping': return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })) });
      case 'tools/call': {
        const tool = TOOLS.find((t) => t.name === msg.params?.name);
        if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${msg.params?.name}`);
        try {
          const ctx = await getCtx(auth.tenant.id);
          const data = await tool.run(ctx, msg.params?.arguments || {}, auth);
          return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: Array.isArray(data) ? { items: data } : data });
        } catch (err) {
          return ok({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
        }
      }
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  return async function mcpHandler(req, res) {
    const hasToken = !!(req.params.token || req.headers.authorization);
    if (req.method === 'GET' && !hasToken && metadataUrl) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl(req)}"`);
      return res.status(401).json(rpcError(null, -32001, 'Sign in to playdesc to connect.'));
    }
    if (req.method === 'GET' || req.method === 'DELETE') return res.status(405).set('Allow', 'POST').json(rpcError(null, -32000, 'Use POST.'));
    if (req.method !== 'POST') return res.status(405).end();
    const token = req.params.token || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    let auth = null;
    try {
      const connector = await tokens.resolve(token);
      if (connector) {
        const { tenants } = await getCtx.root();
        const tenant = await tenants.get(connector.tenant_id);
        if (tenant && tenant.status === 'active' && !accessFor(tenant).locked) auth = { connector, tenant };
      }
    } catch (err) { log(`MCP auth failed: ${err.message}`); }
    if (!auth) {
      // Tells OAuth-capable clients (ChatGPT, Claude …) where to sign in.
      if (metadataUrl && !req.params.token) res.set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl(req)}"`);
      return res.status(401).json(rpcError(null, -32001, token ? 'Invalid or revoked connector link.' : 'Sign in to playdesc to connect.'));
    }
    const body = req.body;
    const batch = Array.isArray(body);
    const out = (await Promise.all((batch ? body : [body]).map((m) => handleOne(m, auth)))).filter(Boolean);
    if (!out.length) return res.status(202).end();
    res.json(batch ? out : out[0]);
  };
}

module.exports = { createMcpTokens, createMcpHandler, TOOLS, TOKEN_PREFIX };
