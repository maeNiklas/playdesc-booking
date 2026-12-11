// playdesc's price: a monthly fee that includes a number of LinkedIn accounts, plus a fee per extra account.

const PRICING = { currency: 'SEK', base: 1495, included: 3, extra: 250 };

/** The monthly price (kr) for a customer with `accounts` LinkedIn accounts. */
function monthlyPrice(accounts, p = PRICING) {
  const n = Math.max(0, Number(accounts) || 0);
  return p.base + Math.max(0, n - p.included) * p.extra;
}

/** What a paying customer pays – null for playdesc's own company and free accounts. */
function billingFor(t, p = PRICING, now = new Date()) {
  if (!t || t.id === 1) return null;
  // A free account with a date becomes paid that day (Swedish date).
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' }).format(now);
  if ((t.plan || 'paid') === 'free' && !(t.paid_from && t.paid_from <= today)) return null;
  const accounts = Array.isArray(t.account_ids) ? t.account_ids.length : 0;
  return { ...p, accounts, extraAccounts: Math.max(0, accounts - p.included), monthly: monthlyPrice(accounts, p) };
}

module.exports = { PRICING, monthlyPrice, billingFor };
