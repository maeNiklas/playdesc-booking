// Version 2: outgoing webhooks. Every new contact in New Contacts is sent as JSON (POST) to the
// webhooks the admin has added. Requests are signed with HMAC-SHA256 and failed deliveries are
// retried (on the next sync, via the button in the app or the daily check).

const crypto = require('node:crypto');
const { httpError } = require('./outreach');

const MAX_ATTEMPTS = 6;
const TIMEOUT_MS = 8000;
const RETRY_DELAYS_MIN = [1, 5, 30, 120, 720]; // wait before attempts 2, 3, 4, 5, 6

function validateWebhookUrl(value, { allowHttp = false } = {}) {
  let u;
  try { u = new URL(String(value || '').trim()); } catch { throw httpError(400, 'Invalid URL. It should start with https://'); }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw httpError(400, 'The URL must start with https://');
  if (u.username || u.password) throw httpError(400, 'Do not put a username or password in the URL.');
  return u.toString();
}

/** Signature the receiver can verify: hex(HMAC-SHA256(secret, "<timestamp>.<body>")). */
function signPayload(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function contactPayload(row, { test = false } = {}) {
  return {
    event: 'new_contact',
    test,
    contact: {
      name: row.name,
      job_title: row.job_title,
      profile_url: row.profile_url,
      profile_picture: row.profile_picture || null,
    },
    linkedin_account: { id: row.account_id, name: row.account_name },
    source: row.source === 'webhook' ? 'accepted_invitation' : 'detected',
    detected_at: new Date(row.detected_at).toISOString(),
  };
}

function createOutgoingService({ db, fetchImpl = fetch, allowHttp = false, log = console.log }) {
  async function post(webhook, payload) {
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await fetchImpl(webhook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'playdesc-webhooks/1.0',
        'x-playdesc-event': payload.event,
        'x-playdesc-timestamp': ts,
        'x-playdesc-signature': `v1=${signPayload(webhook.secret, ts, body)}`,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let text = '';
    try { text = (await res.text()).slice(0, 300); } catch { /* ignored */ }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text };
  }

  /** Queues new contacts for all active webhooks that apply to their account, and sends right away. */
  async function dispatch(connectionIds = []) {
    if (!connectionIds.length) return { queued: 0, sent: 0, failed: 0 };
    const queued = await db.run(
      `INSERT INTO webhook_deliveries (webhook_id, connection_id)
       SELECT w.id, c.id FROM outgoing_webhooks w JOIN linkedin_connections c ON (w.account_id IS NULL OR w.account_id = c.account_id)
       WHERE w.enabled AND c.id = ANY($1::int[]) AND NOT c.baseline
       ON CONFLICT (webhook_id, connection_id) DO NOTHING`,
      [connectionIds]
    );
    const r = await deliverPending({ connectionIds });
    return { queued, ...r };
  }

  /** Sends queued and previously failed deliveries whose wait time has passed. */
  async function deliverPending({ connectionIds, limit = 50 } = {}) {
    const params = [MAX_ATTEMPTS, limit];
    let extra = '';
    if (connectionIds) { params.push(connectionIds); extra = ` AND d.connection_id = ANY($${params.length}::int[])`; }
    const rows = await db.all(
      `SELECT d.id AS delivery_id, d.attempts, w.id AS webhook_id, w.url, w.secret, c.*
       FROM webhook_deliveries d JOIN outgoing_webhooks w ON w.id = d.webhook_id JOIN linkedin_connections c ON c.id = d.connection_id
       WHERE d.status IN ('pending', 'retrying') AND d.attempts < $1 AND w.enabled AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())${extra}
       ORDER BY d.id LIMIT $2`, params);
    let sent = 0, failed = 0;
    for (const r of rows) {
      // Lock the delivery so two concurrent runs don't send the same contact twice.
      const claimed = await db.run("UPDATE webhook_deliveries SET status = 'sending', last_attempt_at = now() WHERE id = $1 AND status IN ('pending', 'retrying')", [r.delivery_id]);
      if (!claimed) continue;
      const attempts = r.attempts + 1;
      let result;
      try {
        result = await post({ url: r.url, secret: r.secret }, contactPayload(r));
      } catch (err) {
        result = { ok: false, status: null, text: err.name === 'TimeoutError' ? `No response within ${TIMEOUT_MS / 1000} s` : err.message };
      }
      if (result.ok) {
        sent++;
        await db.run("UPDATE webhook_deliveries SET status = 'sent', attempts = $2, response_status = $3, error = NULL, delivered_at = now() WHERE id = $1",
          [r.delivery_id, attempts, result.status]);
      } else {
        failed++;
        const giveUp = attempts >= MAX_ATTEMPTS;
        const delay = RETRY_DELAYS_MIN[Math.min(attempts - 1, RETRY_DELAYS_MIN.length - 1)];
        await db.run(
          `UPDATE webhook_deliveries SET status = $2, attempts = $3, response_status = $4, error = $5,
             next_attempt_at = now() + ($6 || ' minutes')::interval WHERE id = $1`,
          [r.delivery_id, giveUp ? 'failed' : 'retrying', attempts, result.status, (result.status ? `HTTP ${result.status} ` : '') + (result.text || ''), String(delay)]
        );
        log(`Webhook ${r.url}: delivery ${r.delivery_id} failed (${result.status || result.text})`);
      }
    }
    // Deliveries stuck in "sending" (interrupted function) are released after 5 minutes.
    await db.run("UPDATE webhook_deliveries SET status = 'retrying' WHERE status = 'sending' AND last_attempt_at < now() - interval '5 minutes'");
    return { sent, failed };
  }

  async function sendTest(webhookId) {
    const w = await db.get('SELECT * FROM outgoing_webhooks WHERE id = $1', [webhookId]);
    if (!w) throw httpError(404, 'Webhook not found.');
    const sample = { name: 'Test Testsson', job_title: 'CEO at Example Inc.', profile_url: 'https://www.linkedin.com/in/example', profile_picture: '',
      account_id: w.account_id || 'account-id', account_name: 'Your LinkedIn account', source: 'sync', detected_at: new Date() };
    try {
      const r = await post(w, contactPayload(sample, { test: true }));
      return { ok: r.ok, status: r.status, response: r.text };
    } catch (err) {
      return { ok: false, status: null, response: err.name === 'TimeoutError' ? `No response within ${TIMEOUT_MS / 1000} s` : err.message };
    }
  }

  // ---------- Administration ----------
  async function list() {
    const hooks = await db.all(`SELECT w.id, w.name, w.url, w.account_id, w.enabled, w.created_by, w.created_at,
        (SELECT COUNT(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'sent') AS sent_count,
        (SELECT COUNT(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status IN ('pending', 'retrying', 'sending')) AS pending_count,
        (SELECT COUNT(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed') AS failed_count
      FROM outgoing_webhooks w ORDER BY w.id`);
    const deliveries = await db.all(`SELECT d.id, d.webhook_id, d.status, d.attempts, d.response_status, d.error, d.created_at, d.delivered_at, d.next_attempt_at,
        c.name AS contact_name, c.profile_url, w.name AS webhook_name
      FROM webhook_deliveries d JOIN linkedin_connections c ON c.id = d.connection_id JOIN outgoing_webhooks w ON w.id = d.webhook_id
      ORDER BY d.id DESC LIMIT 50`);
    return { webhooks: hooks, deliveries };
  }

  async function create({ name, url, accountId, enabled = true, createdBy }) {
    const n = String(name || '').trim().slice(0, 80) || 'Webhook';
    const secret = 'whsec_' + crypto.randomBytes(24).toString('base64url');
    const row = await db.get(
      'INSERT INTO outgoing_webhooks (name, url, secret, account_id, enabled, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, url, account_id, enabled, secret',
      [n, validateWebhookUrl(url, { allowHttp }), secret, accountId || null, enabled !== false, createdBy || '']
    );
    return row;
  }

  async function update(id, { name, url, accountId, enabled }) {
    const w = await db.get('SELECT * FROM outgoing_webhooks WHERE id = $1', [id]);
    if (!w) throw httpError(404, 'Webhook not found.');
    const row = await db.get(
      'UPDATE outgoing_webhooks SET name = $2, url = $3, account_id = $4, enabled = $5 WHERE id = $1 RETURNING id, name, url, account_id, enabled',
      [id, name !== undefined ? String(name).trim().slice(0, 80) || 'Webhook' : w.name, url !== undefined ? validateWebhookUrl(url, { allowHttp }) : w.url,
        accountId !== undefined ? accountId || null : w.account_id, enabled !== undefined ? !!enabled : w.enabled]
    );
    return row;
  }

  async function rotateSecret(id) {
    const secret = 'whsec_' + crypto.randomBytes(24).toString('base64url');
    const row = await db.get('UPDATE outgoing_webhooks SET secret = $2 WHERE id = $1 RETURNING id, secret', [id, secret]);
    if (!row) throw httpError(404, 'Webhook not found.');
    return row;
  }

  async function remove(id) {
    await db.run('DELETE FROM outgoing_webhooks WHERE id = $1', [id]);
  }

  async function retry(deliveryId) {
    const n = await db.run("UPDATE webhook_deliveries SET status = 'retrying', attempts = 0, next_attempt_at = NULL WHERE id = $1 AND status IN ('failed', 'retrying')", [deliveryId]);
    if (!n) throw httpError(409, 'This delivery cannot be resent.');
    return deliverPending();
  }

  return { dispatch, deliverPending, sendTest, list, create, update, rotateSecret, remove, retry };
}

module.exports = { createOutgoingService, signPayload, validateWebhookUrl, contactPayload, MAX_ATTEMPTS };
