// Minimal Stripe client (REST, form-encoded) – only what playdesc's billing needs.
// Without STRIPE_SECRET_KEY in test mode (LINKUP_MOCK=1) a fake client is used: checkout "pays" at once.

const crypto = require('node:crypto');

const API = 'https://api.stripe.com/v1';

/** Encodes nested objects and arrays the way Stripe expects (a[b][0][c]=…). */
function formEncode(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? formEncode(x, `${key}[${i}]`, out) : out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(x)}`)));
    else if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`);
  }
  return out;
}

class StripeError extends Error {
  constructor(message, status, code) { super(message); this.name = 'StripeError'; this.status = status; this.code = code; }
}

function createStripeClient({ secretKey, fetchImpl = fetch, timeoutMs = 20000 }) {
  async function call(method, path, params) {
    const body = params ? formEncode(params).join('&') : undefined;
    const url = method === 'GET' && body ? `${API}${path}?${body}` : `${API}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/x-www-form-urlencoded', 'stripe-version': '2024-06-20' },
      body: method === 'GET' ? undefined : body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data;
    try { data = await res.json(); } catch { throw new StripeError(`Stripe responded ${res.status} without JSON`, res.status); }
    if (!res.ok) throw new StripeError(data.error?.message || `Stripe error (${res.status})`, res.status, data.error?.code);
    return data;
  }
  return {
    configured: true,
    mock: false,
    createProduct: (p) => call('POST', '/products', p),
    createCustomer: (p) => call('POST', '/customers', p),
    createCheckout: (p) => call('POST', '/checkout/sessions', p),
    getCheckout: (id) => call('GET', `/checkout/sessions/${encodeURIComponent(id)}`, { expand: ['subscription'] }),
    getSubscription: (id) => call('GET', `/subscriptions/${encodeURIComponent(id)}`),
    updateSubscription: (id, p) => call('POST', `/subscriptions/${encodeURIComponent(id)}`, p),
    createSubscriptionItem: (p) => call('POST', '/subscription_items', p),
    updateSubscriptionItem: (id, p) => call('POST', `/subscription_items/${encodeURIComponent(id)}`, p),
    deleteSubscriptionItem: (id) => call('DELETE', `/subscription_items/${encodeURIComponent(id)}`, { proration_behavior: 'create_prorations' }),
    createPortal: (p) => call('POST', '/billing_portal/sessions', p),
    createWebhookEndpoint: (p) => call('POST', '/webhook_endpoints', p),
  };
}

/** Test mode: no money moves. Checkout goes straight back to the app as paid. */
function createMockStripe() {
  let n = 0;
  const subs = new Map();
  const sessions = new Map();
  const id = (p) => `${p}_mock${Date.now().toString(36)}${++n}`;
  return {
    configured: true,
    mock: true,
    async createProduct(p) { return { id: id('prod'), name: p.name }; },
    async createCustomer(p) { return { id: id('cus'), name: p.name }; },
    async createCheckout(p) {
      const sub = { id: id('sub'), status: p.subscription_data?.trial_end ? 'trialing' : 'active', customer: p.customer, metadata: p.subscription_data?.metadata || {},
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
        items: { data: p.line_items.map((li) => ({ id: id('si'), quantity: li.quantity, price: { product: li.price_data.product, unit_amount: li.price_data.unit_amount } })) } };
      const s = { id: id('cs'), client_reference_id: p.client_reference_id, customer: p.customer, status: 'complete', payment_status: 'paid', subscription: sub, metadata: p.metadata || {} };
      subs.set(sub.id, sub); sessions.set(s.id, s);
      return { ...s, url: p.success_url.replace('{CHECKOUT_SESSION_ID}', s.id) };
    },
    async getCheckout(sid) { const s = sessions.get(sid); if (!s) throw new StripeError('No such checkout session', 404); return s; },
    async getSubscription(sid) { const s = subs.get(sid); if (!s) throw new StripeError('No such subscription', 404); return s; },
    async updateSubscription(sid) { return subs.get(sid); },
    async createSubscriptionItem(p) { const s = subs.get(p.subscription); const it = { id: id('si'), quantity: p.quantity, price: { product: p.price_data.product, unit_amount: p.price_data.unit_amount } }; s.items.data.push(it); return it; },
    async updateSubscriptionItem(iid, p) { for (const s of subs.values()) { const it = s.items.data.find((x) => x.id === iid); if (it) { it.quantity = p.quantity; return it; } } throw new StripeError('No such item', 404); },
    async deleteSubscriptionItem(iid) { for (const s of subs.values()) s.items.data = s.items.data.filter((x) => x.id !== iid); return { deleted: true }; },
    async createPortal(p) { return { url: p.return_url }; },
    async createWebhookEndpoint() { return { id: id('we'), secret: 'whsec_mock' }; },
    _subs: subs,
  };
}

/** Verifies the Stripe-Signature header (t=…,v1=…) over "<t>.<raw body>". */
function verifyStripeSignature(secret, header, rawBody, { toleranceSeconds = 300, now = Date.now() } = {}) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(String(header).split(',').map((x) => x.split('=')).filter((x) => x.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const sigs = String(header).split(',').map((x) => x.trim()).filter((x) => x.startsWith('v1=')).map((x) => x.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

module.exports = { createStripeClient, createMockStripe, verifyStripeSignature, formEncode, StripeError };
