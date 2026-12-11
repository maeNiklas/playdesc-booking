// Billing: who may use playdesc, and paying by card via Stripe.
//
// - playdesc's own company (customer 1) never pays.
// - A free account stays free – or, with a date set (paid_from), becomes paid that day.
// - A paid account pays by invoice (handled outside the app) or by card via Stripe. An account that became paid
//   from its date always pays via Stripe. Without an active Stripe subscription such an account is locked:
//   its admins only see the payment page.
// - The subscription follows the price: a base fee incl. N LinkedIn accounts, plus each extra account.

const { httpError } = require('./outreach');
const { PRICING } = require('./pricing');
const { createSecretBox } = require('./ai');

const PAYING = new Set(['active', 'trialing', 'past_due']);
const MIN_TRIAL_SECONDS = 2 * 86400 + 600; // Stripe wants a trial end at least 48 hours ahead

/** Today's date (YYYY-MM-DD) in Sweden. */
const swedishDate = (now = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(now);
/** Midnight (Swedish time) at the start of a date, as a Date. */
function swedishMidnight(date) {
  const noonUtc = new Date(`${date}T12:00:00Z`);
  const offsetH = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Stockholm', hour: '2-digit', hourCycle: 'h23' }).format(noonUtc)) - 12;
  return new Date(Date.parse(`${date}T00:00:00Z`) - offsetH * 3600e3);
}

/** What a customer's access looks like right now. */
function accessFor(t, now = new Date()) {
  if (!t || t.id === 1) return { state: 'own', locked: false };
  const paidFrom = t.paid_from || null;
  const status = t.subscription_status || null;
  const subscribed = PAYING.has(status);
  const base = { paidFrom, subscriptionStatus: status, subscribed, periodEnd: t.subscription_period_end || null };
  if ((t.plan || 'paid') === 'free') {
    if (!paidFrom) return { ...base, state: 'free', locked: false };
    if (paidFrom > swedishDate(now)) return { ...base, state: 'trial', locked: false, stripe: true };
  } else if ((t.billing_method || 'invoice') !== 'stripe') {
    return { ...base, state: 'invoice', locked: false };
  }
  return { ...base, state: subscribed ? 'subscribed' : 'payment_required', locked: !subscribed, stripe: true, pastDue: status === 'past_due' };
}

function createBillingService({ db, tenants, stripe, secret, pricing = PRICING, log = console.log }) {
  const box = createSecretBox(`${secret}:stripe`);
  const accountsOf = (t) => (Array.isArray(t.account_ids) ? t.account_ids.length : 0);
  const extraOf = (t) => Math.max(0, accountsOf(t) - pricing.included);

  async function kvGet(key) { return (await db.get('SELECT value FROM platform.kv WHERE key = $1', [key]))?.value || null; }
  async function kvSet(key, value) {
    await db.run(`INSERT INTO platform.kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value]);
  }
  const requireStripe = () => {
    if (!stripe) throw httpError(503, 'Card payments are not set up yet. Contact playdesc.');
  };

  /** The two Stripe products (base fee and extra account) – created once. */
  async function products() {
    const key = stripe.mock ? 'stripe_products_mock' : 'stripe_products';
    const saved = await kvGet(key);
    if (saved) return JSON.parse(saved);
    const base = await stripe.createProduct({ name: `playdesc – up to ${pricing.included} LinkedIn accounts`, metadata: { kind: 'base' } });
    const extra = await stripe.createProduct({ name: 'playdesc – extra LinkedIn account', metadata: { kind: 'extra' } });
    const out = { base: base.id, extra: extra.id };
    await kvSet(key, JSON.stringify(out));
    return out;
  }
  const priceData = (product, amountKr) => ({ currency: pricing.currency.toLowerCase(), product, unit_amount: Math.round(amountKr * 100), recurring: { interval: 'month' } });

  async function saveSubscription(tenantId, sub) {
    await db.run(`UPDATE platform.tenants SET stripe_subscription_id = $2, subscription_status = $3, subscription_period_end = $4,
        stripe_customer_id = COALESCE($5, stripe_customer_id) WHERE id = $1`,
    [tenantId, sub.id, sub.status, sub.current_period_end ? new Date(sub.current_period_end * 1000) : null, typeof sub.customer === 'string' ? sub.customer : sub.customer?.id || null]);
    tenants.invalidate();
  }

  /** Starts Stripe Checkout for a customer. Before the paid date, the card is saved now and charged from that date. */
  async function checkout(tenantId, { origin, email, now = new Date() } = {}) {
    requireStripe();
    const t = await tenants.get(tenantId, { fresh: true });
    const access = accessFor(t, now);
    if (!access.stripe) throw httpError(400, 'This account does not pay by card.');
    if (access.subscribed) throw httpError(409, 'The subscription is already active.');
    const prod = await products();
    let customer = t.stripe_customer_id;
    if (!customer) {
      customer = (await stripe.createCustomer({ name: t.name, email: email || t.contact_email || undefined, metadata: { tenant_id: String(t.id) } })).id;
      await db.run('UPDATE platform.tenants SET stripe_customer_id = $2 WHERE id = $1', [t.id, customer]);
      tenants.invalidate();
    }
    const lineItems = [{ price_data: priceData(prod.base, pricing.base), quantity: 1 }];
    if (extraOf(t)) lineItems.push({ price_data: priceData(prod.extra, pricing.extra), quantity: extraOf(t) });
    const trialEnd = access.state === 'trial' ? Math.floor(swedishMidnight(access.paidFrom).getTime() / 1000) : null;
    const session = await stripe.createCheckout({
      mode: 'subscription',
      customer,
      client_reference_id: String(t.id),
      line_items: lineItems,
      success_url: `${origin}/?billing=done&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/?billing=cancel`,
      billing_address_collection: 'required',
      customer_update: { name: 'auto', address: 'auto' },
      tax_id_collection: { enabled: true },
      allow_promotion_codes: true,
      metadata: { tenant_id: String(t.id) },
      subscription_data: {
        metadata: { tenant_id: String(t.id) },
        trial_end: trialEnd && trialEnd - now.getTime() / 1000 > MIN_TRIAL_SECONDS ? trialEnd : undefined,
      },
    });
    log(`Stripe checkout started for ${t.name}`);
    return { url: session.url };
  }

  /** After Checkout: reads the session so access opens at once, even before Stripe's webhook arrives. */
  async function confirm(tenantId, sessionId) {
    requireStripe();
    const s = await stripe.getCheckout(String(sessionId || ''));
    if (String(s.client_reference_id) !== String(tenantId)) throw httpError(403, 'This payment belongs to another account.');
    const sub = typeof s.subscription === 'string' ? await stripe.getSubscription(s.subscription) : s.subscription;
    if (!sub) throw httpError(409, 'The payment is not finished yet.');
    await saveSubscription(tenantId, { ...sub, customer: sub.customer || s.customer });
    await db.run('UPDATE platform.tenants SET subscription_extra_qty = $2 WHERE id = $1', [tenantId, extraOf(await tenants.get(tenantId, { fresh: true }))]);
    tenants.invalidate();
    return accessFor(await tenants.get(tenantId, { fresh: true }));
  }

  /** Stripe's customer portal: change card, see receipts, cancel. */
  async function portal(tenantId, { origin }) {
    requireStripe();
    const t = await tenants.get(tenantId, { fresh: true });
    if (!t.stripe_customer_id) throw httpError(400, 'No card payment has been set up yet.');
    const p = await stripe.createPortal({ customer: t.stripe_customer_id, return_url: `${origin}/` });
    return { url: p.url };
  }

  /** Keeps the number of extra accounts on the subscription in line with the customer's LinkedIn accounts. */
  async function syncQuantity(tenantId) {
    if (!stripe) return { skipped: 'no stripe' };
    const t = await tenants.get(tenantId, { fresh: true });
    if (!t?.stripe_subscription_id || !PAYING.has(t.subscription_status)) return { skipped: 'no subscription' };
    const want = extraOf(t);
    if (t.subscription_extra_qty === want) return { unchanged: want };
    const prod = await products();
    const sub = await stripe.getSubscription(t.stripe_subscription_id);
    const item = (sub.items?.data || []).find((i) => (i.price?.product?.id || i.price?.product) === prod.extra);
    if (item && want) await stripe.updateSubscriptionItem(item.id, { quantity: want, proration_behavior: 'create_prorations' });
    else if (item && !want) await stripe.deleteSubscriptionItem(item.id);
    else if (!item && want) await stripe.createSubscriptionItem({ subscription: sub.id, price_data: priceData(prod.extra, pricing.extra), quantity: want, proration_behavior: 'create_prorations' });
    await db.run('UPDATE platform.tenants SET subscription_extra_qty = $2 WHERE id = $1', [t.id, want]);
    tenants.invalidate();
    log(`Stripe: ${t.name} now has ${want} extra LinkedIn account(s) on the subscription`);
    return { updated: want };
  }
  async function syncAllQuantities() {
    const out = {};
    for (const t of await tenants.all({ fresh: true })) {
      if (!t.stripe_subscription_id) continue;
      try { out[t.name] = await syncQuantity(t.id); } catch (err) { out[t.name] = { error: err.message }; }
    }
    return out;
  }

  // ---------- Webhook ----------
  async function webhookSecret() {
    if (process.env.STRIPE_WEBHOOK_SECRET) return process.env.STRIPE_WEBHOOK_SECRET;
    const sealed = await kvGet('stripe_webhook_secret');
    return sealed ? box.open(sealed) : null;
  }
  /** Registers playdesc's webhook in Stripe and keeps its signing secret (encrypted). */
  async function setupWebhook(url) {
    requireStripe();
    const ep = await stripe.createWebhookEndpoint({ url, enabled_events: ['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'] });
    if (!ep.secret) throw httpError(502, 'Stripe returned no signing secret for the webhook.');
    await kvSet('stripe_webhook_secret', box.seal(ep.secret));
    await kvSet('stripe_webhook_url', url);
    return { url };
  }
  async function status() {
    return { configured: !!stripe, mock: !!stripe?.mock, webhook: !!(await webhookSecret()), webhookUrl: await kvGet('stripe_webhook_url') };
  }

  async function tenantForStripe(obj) {
    const meta = obj.metadata?.tenant_id || obj.client_reference_id;
    if (meta) return tenants.get(Number(meta), { fresh: true });
    const all = await tenants.all({ fresh: true });
    const cust = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
    return all.find((t) => (obj.object === 'subscription' && t.stripe_subscription_id === obj.id) || (cust && t.stripe_customer_id === cust)) || null;
  }
  async function handleEvent(ev) {
    const obj = ev.data?.object || {};
    if (ev.type === 'checkout.session.completed') {
      const t = await tenantForStripe(obj);
      if (!t || !obj.subscription) return { ignored: 'no customer or subscription' };
      const sub = typeof obj.subscription === 'string' ? await stripe.getSubscription(obj.subscription) : obj.subscription;
      await saveSubscription(t.id, { ...sub, customer: sub.customer || obj.customer });
      return { tenant: t.id, status: sub.status };
    }
    if (/^customer\.subscription\./.test(ev.type)) {
      const t = await tenantForStripe(obj);
      if (!t) return { ignored: 'unknown subscription' };
      // An old, replaced subscription must not overwrite the current one.
      if (t.stripe_subscription_id && t.stripe_subscription_id !== obj.id && ev.type !== 'customer.subscription.created') return { ignored: 'not the current subscription' };
      await saveSubscription(t.id, { ...obj, status: ev.type === 'customer.subscription.deleted' ? 'canceled' : obj.status });
      log(`Stripe: ${t.name} subscription ${obj.status}`);
      return { tenant: t.id, status: obj.status };
    }
    return { ignored: ev.type };
  }

  return { checkout, confirm, portal, syncQuantity, syncAllQuantities, setupWebhook, webhookSecret, status, handleEvent };
}

module.exports = { createBillingService, accessFor, swedishDate, swedishMidnight, PAYING };
