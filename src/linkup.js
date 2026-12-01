// Klient för LinkupAPI v2 (https://docs.linkupapi.com).
// Alla anrop är POST mot /v2/<resurs> med { account_id, action, params } och headern x-api-key.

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

/** Översätter svaret från check_invitation till appens egna statusvärden. */
function mapInvitationState(data) {
  if (!data) return 'unknown';
  if (data.invitation_state === 'ACCEPTED') return 'connected';
  if (data.invitation_state === 'PENDING') return data.invitation_type === 'RECEIVED' ? 'pending_received' : 'pending_sent';
  if (data.invitation_state === 'NO_INVITATION') return 'not_connected';
  return 'unknown';
}

function createLinkupClient({ apiKey, accountId, fetchImpl = fetch, timeoutMs = 60000 }) {
  if (!apiKey || !accountId) throw new Error('LINKUP_API_KEY och LINKUP_ACCOUNT_ID måste vara satta (eller LINKUP_MOCK=1).');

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
      throw new LinkupError(`LinkupAPI svarade ${res.status} utan JSON`, { status: res.status });
    }
    if (!res.ok || body.success === false) {
      const err = body.error || {};
      throw new LinkupError(err.message || `LinkupAPI-fel (${res.status})`, {
        status: res.status,
        code: err.code,
        subCode: err.sub_code,
      });
    }
    return body.data;
  }

  /** GET-anrop mot LinkupAPI (t.ex. /accounts). */
  async function get(path) {
    const res = await fetchImpl(`${BASE_URL}${path}`, {
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body;
    try { body = await res.json(); } catch { throw new LinkupError(`LinkupAPI svarade ${res.status} utan JSON`, { status: res.status }); }
    if (!res.ok || body.success === false) {
      const err = body.error || {};
      throw new LinkupError(err.message || `LinkupAPI-fel (${res.status})`, { status: res.status, code: err.code, subCode: err.sub_code });
    }
    return body.data;
  }

  return {
    mock: false,
    accountId,
    /** Kontakterna för ett valfritt kopplat konto, senast tillagda först. 1 credit per 50. */
    async listConnections(forAccountId, { count = 100, offset = 0 } = {}) {
      const data = await call('network', null, null, { account_id: forAccountId, action: 'list_connections', params: { count, offset } });
      return { connections: data.connections || [], hasMore: !!data.pagination?.has_more, total: data.total_available_results ?? null };
    },
    /** Personsökning med valfritt konto och filter (t.ex. network: 'F', company_url). 1 credit per 10 träffar. */
    async searchPeopleFor(forAccountId, params) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'search_people', params });
      return data.profiles || [];
    },
    /** Företagssök. 1 credit per 10 träffar. */
    async searchCompanies(forAccountId, keyword, { count = 5 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'search_companies', params: { keyword, count } });
      return data.companies || [];
    },
    /** Företagssida (namn, webbplats, storlek …). 1 credit. */
    async getCompany(forAccountId, companyUrl) {
      return call('profiles', null, null, { account_id: forAccountId, action: 'get_company', params: { company_url: companyUrl } });
    },
    /** Kontots hemflöde. 1 credit per 10 poster. */
    async getFeed(forAccountId, { count = 30 } = {}) {
      const data = await call('content', null, null, { account_id: forAccountId, action: 'get_feed', params: { count } });
      return data.Feed || data.feed || data.posts || [];
    },
    /** En persons inlägg; med includeReshares även delningar och inlägg hen gillat/kommenterat. 1 credit per 10. */
    async getProfilePosts(forAccountId, profileUrl, { count = 10, includeReshares = true } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_posts', params: { profile_url: profileUrl, count, include_reshares: includeReshares } });
      return data.posts || [];
    },
    /** Kommentarer en person skrivit. 1 credit per 10. */
    async getProfileComments(forAccountId, profileUrl, { count = 10 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_comments', params: { profile_url: profileUrl, count } });
      return data.comments || [];
    },
    /** Reaktioner en person gjort. 1 credit per 10. */
    async getProfileReactions(forAccountId, profileUrl, { count = 10 } = {}) {
      const data = await call('profiles', null, null, { account_id: forAccountId, action: 'get_reactions', params: { profile_url: profileUrl, count } });
      return data.reactions || [];
    },
    /** Alla konton (LinkedIn, e-post, WhatsApp …) som är kopplade till API-nyckeln. Gratis anrop. */
    async listAccounts() {
      const data = await get('/accounts?count=500');
      return { items: data.items || [], total: data.total ?? (data.items || []).length };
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
    /** Meddelanden med personen, nyast först. Markerar aldrig som läst. Kostar 1 credit per 10 meddelanden. */
    async getConversation(profileUrl, { count = 20, cursor } = {}) {
      const params = { profile_url: profileUrl, count };
      if (cursor) params.cursor = cursor;
      try {
        const data = await call('messages', 'get_conversation', params);
        return { messages: data.messages || [], nextCursor: data.next_cursor || null, total: data.total_message_count ?? null };
      } catch (err) {
        // Ingen konversation med personen än: behandla som tom historik.
        if (err.status === 404 || /NOT_FOUND|no conversation|not found/i.test(`${err.code} ${err.subCode} ${err.message}`)) {
          return { messages: [], nextCursor: null, total: 0 };
        }
        throw err;
      }
    },
    async searchPeople({ firstName, lastName, company, limit = 5 }) {
      const params = { limit };
      if (firstName) params.first_name = firstName;
      if (lastName) params.last_name = lastName;
      if (company) params.keyword = company;
      const data = await call('profiles', 'search_people', params);
      return data.profiles || [];
    },
    /** Registrerar en webhook som postar "accepted_invitation" till url. Returnerar { webhook_id, secret }. */
    async createWebhook(url) {
      return call('webhooks', null, null, { account_id: accountId, url, events: ['accepted_invitation'], enable_signature: true });
    },
  };
}

/** Verifierar LinkupAPI:s HMAC-signatur (X-Linkup-Signature: v1=<hex>) över "<timestamp>.<rå body>". */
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
 * Testläge: inget skickas till LinkedIn. Statusen härleds från profil-URL:en så att alla flöden
 * går att prova: URL som innehåller "connected" = connectad, "pending" = väntande inbjudan,
 * annars ej connectad. En skickad inbjudan "accepteras" vid nästa kontroll.
 */
function createMockClient({ log = console.log } = {}) {
  const mockConnections = {};
  const mockCalls = {};
  const accepted = new Set();
  const invited = new Set();
  return {
    mock: true,
    async checkConnection(url) {
      if (/connected/i.test(url) || accepted.has(url)) return { status: 'connected' };
      if (invited.has(url)) {
        accepted.add(url); // nästa kontroll ser den som accepterad
        return { status: 'pending_sent' };
      }
      if (/pending/i.test(url)) return { status: 'pending_sent' };
      return { status: 'not_connected' };
    },
    async invite(url, message) {
      log(`[MOCK] Connect-förfrågan till ${url}${message ? ` med notis: "${message}"` : ''}`);
      invited.add(url);
      return { invitation_urn: 'urn:li:invitation:mock' };
    },
    async sendMessage(url, text) {
      log(`[MOCK] Meddelande till ${url}:\n${text}`);
      return { status: 'success' };
    },
    accountId: 'mock-account',
    // Testläge: varje hämtning efter den första ger en ny påhittad kontakt överst.
    async listConnections(forAccountId, { count = 100, offset = 0 } = {}) {
      mockConnections[forAccountId] ||= Array.from({ length: 5 }, (_, i) => ({
        name: `Befintlig kontakt ${i + 1}`, job_title: 'Kontakt sedan tidigare', profile_url: `https://www.linkedin.com/in/${forAccountId}-befintlig-${i + 1}/`,
      }));
      const list = mockConnections[forAccountId];
      if (mockCalls[forAccountId] && offset === 0) {
        const n = list.length + 1;
        const names = ['Sara Lind', 'Johan Ek', 'Maja Holm', 'Erik Berg', 'Ida Strand', 'Oskar Nord'];
        list.unshift({ name: names[n % names.length], job_title: ['VD på Nordbyte AB', 'CFO, Greenline', 'Head of Sales @ Kvadrat'][n % 3], profile_url: `https://www.linkedin.com/in/${forAccountId}-ny-${n}/` });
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
      const company = params.company_url ? params.company_url.split('/company/')[1].replace(/\/$/, '') : params.company_name;
      if (/saknas|ingen/i.test(company)) return [];
      return [
        { name: 'Karin Ström', job_title: `Marknadschef på ${company}`, connection_level: '1st degree', location: 'Stockholm', profile_url: 'https://www.linkedin.com/in/karin-strom' },
        { name: 'Peter Wall', job_title: `CTO, ${company}`, connection_level: '1st degree', location: 'Göteborg', profile_url: 'https://www.linkedin.com/in/peter-wall' },
      ];
    },
    async getFeed(forAccountId) {
      const now = Date.now();
      const id = (minsAgo) => (BigInt(now - minsAgo * 60000) << 22n).toString();
      return [
        { type: 'regular', actor: { name: 'Sara Lind', description: 'VD på Nordbyte AB', image_url: '', profile_url: 'https://www.linkedin.com/in/sara-lind' },
          commentary: 'Stolt över teamet – vi har precis lanserat vår nya plattform! 🚀', reshared: false, url: `https://www.linkedin.com/posts/sara-lind_lansering-activity-${id(45)}-abcd`, content: { type: 'image' } },
        { type: 'reshared', actor: { name: 'Johan Ek', description: 'CFO, Greenline', image_url: '', profile_url: 'https://www.linkedin.com/in/johan-ek' },
          commentary: 'Läsvärt om hållbar finansiering.', reshared: true, url: `https://www.linkedin.com/posts/greenline_finans-activity-${id(200)}-efgh` },
        { type: 'sponsored', actor: { name: 'Annonsör', profile_url: 'https://www.linkedin.com/company/annons' }, commentary: 'Köp!', url: 'https://www.linkedin.com/posts/x' },
        { type: 'regular', actor: { name: 'Företagssida AB', profile_url: 'https://www.linkedin.com/company/foretag' }, commentary: 'Vi anställer', url: `https://www.linkedin.com/posts/f-activity-${id(30)}-x` },
      ].map((x) => ({ ...x, _account: forAccountId }));
    },
    async getProfilePosts(forAccountId, profileUrl) {
      const now = Date.now();
      const id = (h) => (BigInt(now - h * 3600e3) << 22n).toString();
      const slug = profileUrl.split('/in/')[1] || 'kontakt';
      return [
        { activity_id: id(5), shareUrl: `https://www.linkedin.com/posts/${slug}_activity-${id(5)}-a`, text: 'Spännande dag på Nordic Sales Summit idag!',
          actor_name: 'Bevakad Kontakt', actor_description: 'Säljchef', actor_profile_url: profileUrl, created_time: Math.floor((now - 5 * 3600e3) / 1000), is_reshare: false },
        { activity_id: id(30), shareUrl: `https://www.linkedin.com/posts/annan_activity-${id(30)}-b`, text: 'Fem lärdomar från vårt första år.',
          actor_name: 'Maja Holm', actor_profile_url: 'https://www.linkedin.com/in/maja-holm', activity_header: 'Bevakad Kontakt likes this', is_reshare: false },
      ];
    },
    async getProfileComments(forAccountId, profileUrl) {
      return [{ comment_urn: `urn:li:comment:(ugcPost:1,${profileUrl.length})`, comment_content: 'Grattis, välförtjänt!', created_time: Date.now() - 26 * 3600e3,
        commenter: { name: 'Bevakad Kontakt', profile_url: profileUrl }, post: { url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:1', content: 'Jag har fått nytt jobb!', author: { name: 'Erik Berg' } } }];
    },
    async getProfileReactions(forAccountId, profileUrl) {
      return [{ reaction_id: `urn:li:fsd_update:(urn:li:activity:2,${profileUrl.length})`, reaction_type: 'CELEBRATE', reaction_target: 'POST', reaction_time_days: 2,
        reactor: { name: 'Bevakad Kontakt', profile_url: profileUrl }, post: { url: 'https://www.linkedin.com/feed/update/urn:li:ugcPost:2', content: 'Vi har fått en ny investering!', author: { name: 'Ida Strand' } } }];
    },
    async listAccounts() {
      return {
        total: 2,
        items: [
          { account_id: 'mock-account', platform: 'linkedin', account_name: 'niklas@exempel.se', is_active: true, status: 'connected', country: 'SE',
            created_at: '2026-11-26T08:27:15Z', updated_at: '2026-11-26T08:28:01Z', sales_nav: { connected: false }, recruiter: { connected: false }, proxy: { mode: 'managed' } },
          { account_id: 'mock-account-2', platform: 'linkedin', account_name: 'kollega@exempel.se', is_active: false, status: 'disconnected', country: 'SE',
            created_at: '2026-10-01T10:00:00Z', updated_at: '2026-11-20T09:00:00Z', sales_nav: { connected: true }, recruiter: { connected: false }, proxy: { mode: 'managed' } },
        ],
      };
    },
    async getConversation(url) {
      if (!/connected/i.test(url) && !accepted.has(url)) return { messages: [], nextCursor: null, total: 0 };
      const now = Date.now();
      return {
        messages: [
          { text: 'Tack, vi ses då!', timestamp: now - 3600e3, sender: 'Kontakten', sender_info: { is_me: false }, attachments: [] },
          { text: 'Hej! Ser fram emot vårt möte nästa vecka.', timestamp: now - 2 * 86400e3, sender: 'Du', sender_info: { is_me: true }, attachments: [] },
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
          job_title: company ? `VD på ${company}` : 'Exempelprofil',
          connection_level: '2nd degree',
          location: 'Stockholm, Sverige',
          profile_url: `https://www.linkedin.com/in/${slug || 'exempel'}`,
          profile_picture: '',
        },
      ];
    },
    async createWebhook(url) {
      log(`[MOCK] Webhook registrerad: ${url}`);
      return { webhook_id: 'mock-webhook', secret: 'mock-secret' };
    },
  };
}

module.exports = { createLinkupClient, createMockClient, mapInvitationState, verifyWebhookSignature, LinkupError };
