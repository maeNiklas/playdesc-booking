// Client for LinkupAPI v2 (https://docs.linkupapi.com).
// All calls are POST to /v2/<resource> with { account_id, action, params } and the x-api-key header.

const crypto = require('node:crypto');

const BASE_URL = 'https://api.linkupapi.com/v2';

class LinkupError extends Error {
  constructor(message, { status, code, subCode } = {}) {
    super(message);
    this.name = 'LinkupError';
    this.status = status;
    this.code = code;
    this.subCode = subCode;
  }
}

/** Maps the check_invitation response to the app's own status values. */
function mapInvitationState(data) {
  if (!data) return 'unknown';
  if (data.invitation_state === 'ACCEPTED') return 'connected';
  if (data.invitation_state === 'PENDING') return data.invitation_type === 'RECEIVED' ? 'pending_received' : 'pending_sent';
  if (data.invitation_state === 'NO_INVITATION') return 'not_connected';
  return 'unknown';
}

function createLinkupClient({ apiKey, accountId, fetchImpl = fetch, timeoutMs = 60000 }) {
  if (!apiKey || !accountId) throw new Error('LINKUP_API_KEY and LINKUP_ACCOUNT_ID must be set (or LINKUP_MOCK=1).');

  async function call(resource, action, params, rawBody) {
    const res = await fetchImpl(`${BASE_URL}/${resource}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(rawBody || { account_id: accountId, action, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body;
    try {
      body = await res.json();
    } catch {
      throw new LinkupError(`LinkupAPI responded ${res.status} without JSON`, { status: res.status });
    }
    if (!res.ok || body.success === false) {
      const err = body.error || {};
      throw new LinkupError(err.message || `LinkupAPI error (${res.status})`, {
        status: res.status,
        code: err.code,
        subCode: err.sub_code,
      });
    }
    return body.data;
  }

  /** GET (or DELETE) request to LinkupAPI (e.g. /accounts). */
  async function get(path, method = 'GET') {
    const res = await fetchImpl(`${BASE_URL}${path}`, {
      method,
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body;
    try { body = await res.json(); } catch { throw new LinkupError(`LinkupAPI responded ${res.status} without JSON`, { status: res.status }); }
    if (!res.ok || body.success === false) {
      const err = body.error || {};
      throw new LinkupError(err.message || `LinkupAPI error (${res.status})`, { status: res.status, code: err.code, subCode: err.sub_code });
    }
    return body.data;
  }

  return {
    mock: false,
    accountId,
    /** Connections for any linked account, most recently added first. 1 credit per 50. */
    async listConnections(forAccountId, { count = 100, offset = 0, useCache = false } = {}) {
      const params = useCache ? { count, offset, use_cache: true } : { count, offset };
      const data = await call('network', null, null, { account_id: forAccountId, action: 'list_connections', params });
      return { connections: data.connections || [], hasMore: !!data.pagination?.has_more, total: data.total_available_results ?? null,
        cacheSynced: data.cache_synced ?? null };
    },
    /** People search with any account and filters (e.g. network: 'F', company_url). 1 credit per 10 results. */
    async searchPeopleFor(forAccountId, params) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'search_people', params });
      return data.profiles || [];
    },
    /** Company search. 1 credit per 10 results. */
    async searchCompanies(forAccountId, keyword, { count = 5 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'search_companies', params: { keyword, count } });
      return data.companies || [];
    },
    /** Company page (name, website, size …). 1 credit. */
    async getCompany(forAccountId, companyUrl) {
      return call('profiles', null, null, { account_id: forAccountId, action: 'get_company', params: { company_url: companyUrl } });
    },
    /** The account's home feed. 1 credit per 10 posts. */
    async getFeed(forAccountId, { count = 30 } = {}) {
      const data = await call('content', null, null, { account_id: forAccountId, action: 'get_feed', params: { count } });
      return data.Feed || data.feed || data.posts || [];
    },
    /** A person's posts; with includeReshares also reshares and posts they liked/commented on. 1 credit per 10. */
    async getProfilePosts(forAccountId, profileUrl, { count = 10, includeReshares = true } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_posts', params: { profile_url: profileUrl, count, include_reshares: includeReshares } });
      return data.posts || [];
    },
    /** Comments a person has written. 1 credit per 10. */
    async getProfileComments(forAccountId, profileUrl, { count = 10 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_comments', params: { profile_url: profileUrl, count } });
      return data.comments || [];
    },
    /** The connected account's own profile, incl. is_premium and (optionally) the exact LinkedIn plan. 1 credit. */
    async getMe(forAccountId, { includeSubscription = true } = {}) {
      return call('profiles', null, null, { account_id: forAccountId, action: 'get_me', params: { include_subscription: includeSubscription } });
    },
    /** Who viewed the account's profile (name + profile link only). */
    async getViewers(forAccountId, { count = 50, offset = 0 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_viewers', params: { count, offset } });
      return data.viewers || [];
    },
    /** A person's full profile (headline, experience, relationship to the account …). */
    async getProfile(forAccountId, profileUrl) {
      return call('profiles', null, null, { account_id: forAccountId, action: 'get', params: { profile_url: profileUrl } });
    },
    /** Reactions a person has made. 1 credit per 10. */
    async getProfileReactions(forAccountId, profileUrl, { count = 10 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_reactions', params: { profile_url: profileUrl, count } });
      return data.reactions || [];
    },
    /** A single-use page on LinkupAPI where a user connects their own LinkedIn (sign-in and 2FA there). Free. */
    async createConnectLink(params) {
      return call('accounts/connect-link', null, null, params);
    },
    /** Status of a connection link: pending | checkpoint | used | expired, with account_id once connected. */
    async getConnectLink(linkId) {
      return get(`/accounts/connect-link/${encodeURIComponent(linkId)}`);
    },
    /** One account's details and status. Free. */
    async getAccount(id) {
      return get(`/accounts/${encodeURIComponent(id)}`);
    },
    /** Disconnects a LinkedIn account from LinkupAPI (ends its session). It has to be connected again to be used. */
    async deleteAccount(id) {
      return get(`/accounts/${encodeURIComponent(id)}`, 'DELETE');
    },
    /** All accounts (LinkedIn, email, WhatsApp …) linked to the API key. Free call. */
    async listAccounts() {
      const data = await get('/accounts?count=500');
      return { items: data.items || [], total: data.total ?? (data.items || []).length };
    },
    /** Connection status between a given connected account and a profile. 1 credit. */
    async checkConnectionFor(forAccountId, profileUrl) {
      const data = await call('network', null, null, { account_id: forAccountId, action: 'check_invitation', params: { profile_url: profileUrl } });
      return { status: mapInvitationState(data), raw: data };
    },
    /** Direct message from a given connected account. */
    async sendMessageFor(forAccountId, profileUrl, messageText) {
      return call('messages', null, null, { account_id: forAccountId, action: 'send', params: { profile_url: profileUrl, message_text: messageText } });
    },
    /** Connection request (with optional note) from a given connected account. */
    async inviteFor(forAccountId, profileUrl, message) {
      const params = { profile_url: profileUrl };
      if (message) params.message = message;
      return call('network', null, null, { account_id: forAccountId, action: 'invite', params });
    },
    async checkConnection(profileUrl) {
      const data = await call('network', 'check_invitation', { profile_url: profileUrl });
      return { status: mapInvitationState(data), raw: data };
    },
    async invite(profileUrl, message) {
      const params = { profile_url: profileUrl };
      if (message) params.message = message;
      return call('network', 'invite', params);
    },
    async sendMessage(profileUrl, messageText) {
      return call('messages', 'send', { profile_url: profileUrl, message_text: messageText });
    },
    /** Messages between a given connected account and the person, newest first. Never marks as read. */
    async getConversationFor(forAccountId, profileUrl, { count = 20 } = {}) {
      try {
        const data = await call('messages', null, null, { account_id: forAccountId, action: 'get_conversation', params: { profile_url: profileUrl, count } });
        return { messages: data.messages || [], nextCursor: data.next_cursor || null, total: data.total_message_count ?? null };
      } catch (err) {
        if (err.status === 404 || /NOT_FOUND|no conversation|not found/i.test(`${err.code} ${err.subCode} ${err.message}`)) {
          return { messages: [], nextCursor: null, total: 0 };
        }
        throw err;
      }
    },
    /** Messages with the person, newest first. Never marks as read. Costs 1 credit per 10 messages. */
    async getConversation(profileUrl, { count = 20, cursor } = {}) {
      const params = { profile_url: profileUrl, count };
      if (cursor) params.cursor = cursor;
      try {
        const data = await call('messages', 'get_conversation', params);
        return { messages: data.messages || [], nextCursor: data.next_cursor || null, total: data.total_message_count ?? null };
      } catch (err) {
        // No conversation with the person yet: treat as empty history.
        if (err.status === 404 || /NOT_FOUND|no conversation|not found/i.test(`${err.code} ${err.subCode} ${err.message}`)) {
          return { messages: [], nextCursor: null, total: 0 };
        }
        throw err;
      }
    },
    /** Inbox conversations, newest first. With `since` (ms) only conversations that moved since then. 1 credit per 10. */
    async listInbox(forAccountId, { count = 25, since, cursor } = {}) {
      const params = { count };
      if (since) params.since = Math.floor(since);
      if (cursor) params.cursor = cursor;
      const data = await call('messages', null, null, { account_id: forAccountId, action: 'list_inbox', params });
      return { conversations: data.conversations || [], nextCursor: data.next_cursor || null, truncated: !!data.truncated };
    },
    async searchPeople({ firstName, lastName, company, limit = 5 }) {
      const params = { limit };
      if (firstName) params.first_name = firstName;
      if (lastName) params.last_name = lastName;
      if (company) params.keyword = company;
      const data = await call('profiles', 'search_people', params);
      return data.profiles || [];
    },
    /** Registers a webhook that posts "accepted_invitation" and "message_received" to url. Returns { webhook_id, secret }. */
    async createWebhook(url) {
      return call('webhooks', null, null, { account_id: accountId, url, events: ['accepted_invitation', 'message_received'], enable_signature: true });
    },
  };
}

/** Verifies LinkupAPI's HMAC signature (X-Linkup-Signature: v1=<hex>) over "<timestamp>.<raw body>". */
function verifyWebhookSignature(secret, headers, rawBody, { maxSkewSeconds = 300 } = {}) {
  const ts = headers['x-linkup-timestamp'] || '';
  const sig = headers['x-linkup-signature'] || '';
  if (!secret || !sig.startsWith('v1=') || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > maxSkewSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.`).update(rawBody).digest('hex');
  const given = sig.slice(3);
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/**
 * Test mode: nothing is sent to LinkedIn. The status is derived from the profile URL so every flow
 * can be tried: a URL containing "connected" = connected, "pending" = pending invitation,
 * otherwise not connected. A sent invitation is "accepted" at the next check.
 */
function createMockClient({ log = console.log } = {}) {
  const mockStartedAt = Date.now();
  const mockConnections = {};
  const mockCalls = {};
  const accepted = new Set();
  const invited = new Set();
  // Test mode: accounts and connection links made with the hosted connection page.
  const mockAccounts = [
    { account_id: 'mock-account', platform: 'linkedin', account_name: 'niklas@example.com', is_active: true, status: 'connected', country: 'SE',
      created_at: '2026-11-26T08:27:15Z', updated_at: '2026-11-26T08:28:01Z', sales_nav: { connected: false }, recruiter: { connected: false }, proxy: { mode: 'managed' } },
    { account_id: 'mock-account-2', platform: 'linkedin', account_name: 'colleague@example.com', is_active: false, status: 'disconnected', country: 'SE',
      created_at: '2026-10-01T10:00:00Z', updated_at: '2026-11-20T09:00:00Z', sales_nav: { connected: true }, recruiter: { connected: false }, proxy: { mode: 'managed' } },
  ];
  const mockLinks = new Map();
  const mockReplies = {};
  const mockReply = (forAccountId, url, text) => {
    if (!/reply/i.test(url) || mockReplies[url]) return; // they answer once
    const name = (url.split('/in/')[1] || 'Contact').split(/[-_]/).filter((x) => !/^(reply|\d+)$/i.test(x)).map((x) => x[0].toUpperCase() + x.slice(1)).join(' ') || 'Contact';
    mockReplies[url] = { account: forAccountId, name, sent: text, text: 'Thanks for reaching out! Tell me more – how does it work?', time: Date.now() + 2000 };
  };
  return {
    mock: true,
    async checkConnectionFor(forAccountId, url) { return this.checkConnection(url); },
    async sendMessageFor(forAccountId, url, text) { log(`[MOCK] Message from ${forAccountId}`); mockReply(forAccountId, url, text); return this.sendMessage(url, text); },
    async inviteFor(forAccountId, url, message) { log(`[MOCK] Connection request from ${forAccountId}`); mockReply(forAccountId, url, message); return this.invite(url, message); },
    async checkConnection(url) {
      if (/connected/i.test(url) || accepted.has(url)) return { status: 'connected' };
      if (invited.has(url)) {
        accepted.add(url); // the next check sees it as accepted
        return { status: 'pending_sent' };
      }
      if (/pending/i.test(url)) return { status: 'pending_sent' };
      return { status: 'not_connected' };
    },
    async invite(url, message) {
      log(`[MOCK] Connection request to ${url}${message ? ` with note: "${message}"` : ''}`);
      invited.add(url);
      return { invitation_urn: 'urn:li:invitation:mock' };
    },
    async sendMessage(url, text) {
      log(`[MOCK] Message to ${url}:\n${text}`);
      return { status: 'success' };
    },
    accountId: 'mock-account',
    // Test mode: every fetch after the first adds a new made-up connection at the top.
    async listConnections(forAccountId, { count = 100, offset = 0, useCache = false } = {}) {
      if (useCache) {
        const all = [...(mockConnections[forAccountId] || []), ...Array.from({ length: 30 }, (_, i) => ({ name: `Old contact ${i + 1}`, job_title: 'Long-time connection', profile_url: `https://www.linkedin.com/in/${forAccountId}-old-${i + 1}/` }))];
        return { connections: all.slice(offset, offset + count), hasMore: offset + count < all.length, total: all.length, cacheSynced: true };
      }
      mockConnections[forAccountId] ||= Array.from({ length: 5 }, (_, i) => ({
        name: `Existing contact ${i + 1}`, job_title: 'Existing connection', profile_url: `https://www.linkedin.com/in/${forAccountId}-existing-${i + 1}/`,
      }));
      const list = mockConnections[forAccountId];
      if (mockCalls[forAccountId] && offset === 0) {
        const n = list.length + 1;
        const names = ['Sara Lind', 'Johan Ek', 'Maja Holm', 'Erik Berg', 'Ida Strand', 'Oskar Nord'];
        list.unshift({ name: names[n % names.length], job_title: ['CEO at Nordbyte AB', 'CFO, Greenline', 'Head of Sales @ Kvadrat'][n % 3], profile_url: `https://www.linkedin.com/in/${forAccountId}-new-${n}/` });
      }
      mockCalls[forAccountId] = (mockCalls[forAccountId] || 0) + 1;
      return { connections: list.slice(offset, offset + count), hasMore: offset + count < list.length, total: list.length };
    },
    async searchCompanies(forAccountId, keyword) {
      const slug = String(keyword).toLowerCase().replace(/[^a-z0-9]+/g, '');
      return [
        { company_name: `${keyword} Group`, company_url: `https://www.linkedin.com/company/${slug}-group/` },
        { company_name: keyword, company_url: `https://www.linkedin.com/company/${slug}/` },
      ];
    },
    async getCompany(forAccountId, url) {
      const slug = url.split('/company/')[1].replace(/\/$/, '');
      return { name: slug, websiteUrl: slug.endsWith('-group') ? `https://${slug}.com` : `https://www.${slug}.se/` };
    },
    async searchPeopleFor(forAccountId, params) {
      if (params.title && !params.company_url && !params.company_name) {
        const slug = String(params.title).toLowerCase().replace(/[^a-z]+/g, '-');
        return [
          { name: `Anna ${params.title}`, job_title: `${params.title} at Nordbyte AB`, connection_level: '2nd degree', location: params.location || 'Stockholm', profile_url: `https://www.linkedin.com/in/anna-${slug}` },
          { name: `Erik ${params.title}`, job_title: `${params.title} at Greenline`, connection_level: '3rd+ degree', location: params.location || 'Malmö', profile_url: `https://www.linkedin.com/in/erik-${slug}` },
          { name: 'Already Connected', job_title: `${params.title} at Old Friend AB`, connection_level: '1st degree', location: 'Stockholm', profile_url: 'https://www.linkedin.com/in/already-connected' },
        ];
      }
      const company = params.company_url ? params.company_url.split('/company/')[1].replace(/\/$/, '') : params.company_name;
      if (/missing|none/i.test(company)) return [];
      return [
        { name: 'Karin Ström', job_title: `Head of Marketing at ${company}`, connection_level: '1st degree', location: 'Stockholm', profile_url: 'https://www.linkedin.com/in/karin-strom' },
        { name: 'Peter Wall', job_title: `CTO, ${company}`, connection_level: '1st degree', location: 'Gothenburg', profile_url: 'https://www.linkedin.com/in/peter-wall' },
      ];
    },
    async getFeed(forAccountId) {
      const now = mockStartedAt; // fixed so the same mock post gets the same id every time
      const id = (minsAgo) => (BigInt(now - minsAgo * 60000) << 22n).toString();
      return [
        { type: 'regular', actor: { name: 'Sara Lind', description: 'CEO at Nordbyte AB', image_url: '', profile_url: 'https://www.linkedin.com/in/sara-lind' },
          commentary: 'Proud of the team – we just launched our new platform! 🚀', reshared: false, url: `https://www.linkedin.com/posts/sara-lind_launch-activity-${id(45)}-abcd`, content: { type: 'image' } },
        { type: 'reshared', actor: { name: 'Johan Ek', description: 'CFO, Greenline', image_url: '', profile_url: 'https://www.linkedin.com/in/johan-ek' },
          commentary: 'Worth a read on sustainable finance.', reshared: true, url: `https://www.linkedin.com/posts/greenline_finance-activity-${id(200)}-efgh` },
        { type: 'sponsored', actor: { name: 'Advertiser', profile_url: 'https://www.linkedin.com/company/advertiser' }, commentary: 'Buy now!', url: 'https://www.linkedin.com/posts/x' },
        { type: 'regular', actor: { name: 'Company Page AB', profile_url: 'https://www.linkedin.com/company/company-page' }, commentary: "We're hiring", url: `https://www.linkedin.com/posts/f-activity-${id(30)}-x` },
      ].map((x) => ({ ...x, _account: forAccountId }));
    },
    async getMe(forAccountId) {
      // Test mode: the second account has a paid plan.
      const paid = forAccountId === 'mock-account-2';
      return { public_id: forAccountId, first_name: 'Test', last_name: 'User', is_premium: paid, subscription: paid ? { plan: 'Sales Navigator Core', renewal: null } : { plan: null, renewal: null } };
    },
    async getProfilePosts(forAccountId, profileUrl) {
      const now = mockStartedAt; // fixed so the same mock post gets the same id every time
      const id = (h) => (BigInt(now - h * 3600e3) << 22n).toString();
      const slug = profileUrl.split('/in/')[1] || 'contact';
      return [
        { activity_id: id(5), shareUrl: `https://www.linkedin.com/posts/${slug}_activity-${id(5)}-a`, text: 'Exciting day at Nordic Sales Summit today!',
          actor_name: 'Watched Contact', actor_description: 'Head of Sales', actor_profile_url: profileUrl, created_time: Math.floor((now - 5 * 3600e3) / 1000), is_reshare: false },
        { activity_id: id(30), shareUrl: `https://www.linkedin.com/posts/other_activity-${id(30)}-b`, text: 'Five lessons from our first year.',
          actor_name: 'Maja Holm', actor_profile_url: 'https://www.linkedin.com/in/maja-holm', activity_header: 'Watched Contact likes this', is_reshare: false },
      ];
    },
    async getProfileComments(forAccountId, profileUrl) {
      return [{ comment_urn: `urn:li:comment:(ugcPost:1,${profileUrl.length})`, comment_content: 'Congratulations, well deserved!', created_time: Date.now() - 26 * 3600e3,
        commenter: { name: 'Watched Contact', profile_url: profileUrl }, post: { url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:1', content: 'I started a new job!', author: { name: 'Erik Berg' } } }];
    },
    async getViewers() {
      return [
        { title: 'Sara Lind', profile_url: 'https://www.linkedin.com/in/ACoAAMockSara', cta_action: 'Profile', image_url: null },
        { title: 'Peter Holm', profile_url: 'https://www.linkedin.com/in/ACoAAMockPeter', cta_action: 'Profile', image_url: null },
        { title: 'Someone at Acme', profile_url: null, cta_action: 'Search', image_url: null },
      ];
    },
    async getProfile(forAccountId, profileUrl) {
      const sara = /Sara/.test(profileUrl);
      return sara
        ? { first_name: 'Sara', last_name: 'Lind', profile_url: 'https://www.linkedin.com/in/sara-lind', headline: 'CEO at Nordbyte AB', location: 'Stockholm, Sweden', industry: 'Software Development',
          experience: [{ title: 'CEO', company: 'Nordbyte AB', start_date: '1/2020', end_date: '' }], relationship: '2nd degree', summary: 'Building B2B SaaS.' }
        : { first_name: 'Peter', last_name: 'Holm', profile_url: 'https://www.linkedin.com/in/peter-holm', headline: 'Student at KTH', location: 'Uppsala, Sweden', industry: 'Education',
          experience: [], relationship: '3rd degree', summary: '' };
    },
    async getProfileReactions(forAccountId, profileUrl) {
      return [{ reaction_id: `urn:li:fsd_update:(urn:li:activity:2,${profileUrl.length})`, reaction_type: 'CELEBRATE', reaction_target: 'POST', reaction_time_days: 2,
        reactor: { name: 'Watched Contact', profile_url: profileUrl }, post: { url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:2', content: 'We just closed a new investment round!', author: { name: 'Ida Strand' } } }];
    },
    async listAccounts() {
      return { total: mockAccounts.length, items: mockAccounts.map((a) => ({ ...a })) };
    },
    async createConnectLink(params) {
      const id = `mocklink${mockLinks.size + 1}${Date.now().toString(36)}`;
      const origin = (() => { try { return new URL(params.success_url).origin; } catch { return 'http://localhost'; } })();
      mockLinks.set(id, { ...params, status: 'pending', account_id: null });
      log(`[MOCK] Connection link for ${params.name || '?'}`);
      return { link_id: id, url: `${origin}/api/linkup-mock/connect/${id}`, expires_at: new Date(Date.now() + 3600e3).toISOString() };
    },
    async getConnectLink(id) {
      const l = mockLinks.get(id);
      if (!l) throw new LinkupError('Connection link not found', { status: 404 });
      return { link_id: id, status: l.status, platform: 'linkedin', account_id: l.account_id };
    },
    async getAccount(id) {
      const a = mockAccounts.find((x) => x.account_id === id);
      if (!a) throw new LinkupError('Account not found', { status: 404 });
      return { ...a };
    },
    async deleteAccount(id) {
      const i = mockAccounts.findIndex((x) => x.account_id === id);
      if (i < 0) throw new LinkupError('Account not found', { status: 404 });
      mockAccounts.splice(i, 1);
      log(`[MOCK] LinkedIn account disconnected: ${id}`);
      return { deleted: true };
    },
    /** Test mode only: what the hosted page does when the user signs in. Returns where to send the user. */
    mockCompleteConnectLink(id, accountName) {
      const l = mockLinks.get(id);
      if (!l || l.status !== 'pending') return l ? l.failure_url || null : null;
      let accId = l.account_id;
      if (l.account_id) {
        const a = mockAccounts.find((x) => x.account_id === l.account_id);
        if (a) Object.assign(a, { status: 'connected', is_active: true, updated_at: new Date().toISOString() });
      } else {
        accId = `mock-li-${mockAccounts.length + 1}`;
        mockAccounts.push({ account_id: accId, platform: 'linkedin', account_name: l.account_name || accountName || `${l.name || 'user'}@example.com`,
          is_active: true, status: 'connected', country: 'SE', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          sales_nav: { connected: false }, recruiter: { connected: false }, proxy: { mode: 'managed' } });
      }
      Object.assign(l, { status: 'used', account_id: accId });
      return l.success_url || null;
    },
    async getConversationFor(forAccountId, url) { return this.getConversation(url); },
    /** Test mode: a reply arrives from everyone who got a message or accepted an invitation (URL with "reply" replies at once). */
    async listInbox(forAccountId, { since } = {}) {
      const conversations = Object.entries(mockReplies).filter(([, r]) => r.account === forAccountId && (!since || r.time > since)).map(([url, r]) => ({
        conversation_id: `urn:li:msg_conversation:mock-${url.split('/in/')[1] || url.length}`,
        participant: { name: r.name, headline: 'Head of Sales', profile_url: url, profile_picture: '' },
        last_message: { text: r.text, time: r.time, sender: { name: r.name, profile_url: url, is_me: false } },
        unread: 1, type: 'normal',
      }));
      return { conversations, nextCursor: null, truncated: false };
    },
    async getConversation(url) {
      const r = mockReplies[url];
      if (r) {
        return { messages: [
          { text: r.text, timestamp: r.time, sender: r.name, sender_info: { is_me: false }, attachments: [] },
          { text: r.sent || 'Hi! Would be great to connect.', timestamp: r.time - 3600e3, sender: 'You', sender_info: { is_me: true }, attachments: [] },
        ], nextCursor: null, total: 2 };
      }
      if (!/connected/i.test(url) && !accepted.has(url)) return { messages: [], nextCursor: null, total: 0 };
      const now = mockStartedAt; // fixed so the same mock post gets the same id every time
      return {
        messages: [
          { text: 'Thanks, see you then!', timestamp: now - 3600e3, sender: 'Contact', sender_info: { is_me: false }, attachments: [] },
          { text: 'Hi! Looking forward to our meeting next week.', timestamp: now - 2 * 86400e3, sender: 'You', sender_info: { is_me: true }, attachments: [] },
        ],
        nextCursor: null,
        total: 2,
      };
    },
    async searchPeople({ firstName, lastName, company }) {
      const slug = `${firstName}-${lastName}`.toLowerCase().replace(/[^a-z0-9-]/g, '');
      return [
        {
          name: `${firstName} ${lastName}`.trim(),
          job_title: company ? `CEO at ${company}` : 'Example profile',
          connection_level: '2nd degree',
          location: 'Stockholm, Sweden',
          profile_url: `https://www.linkedin.com/in/${slug || 'example'}`,
          profile_picture: '',
        },
      ];
    },
    async createWebhook(url) {
      log(`[MOCK] Webhook registered: ${url}`);
      return { webhook_id: 'mock-webhook', secret: 'mock-secret' };
    },
  };
}

module.exports = { createLinkupClient, createMockClient, mapInvitationState, verifyWebhookSignature, LinkupError };
