// Klient för LinkupAPI v2 (https://docs.linkupapi.com).
// Alla anrop är POST mot /v2/<resurs> med { account_id, action, params } och headern x-api-key.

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

  async function call(resource, action, params) {
    const res = await fetchImpl(`${BASE_URL}/${resource}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ account_id: accountId, action, params }),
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

  return {
    mock: false,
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
    async searchPeople({ firstName, lastName, company, limit = 5 }) {
      const params = { limit };
      if (firstName) params.first_name = firstName;
      if (lastName) params.last_name = lastName;
      if (company) params.keyword = company;
      const data = await call('profiles', 'search_people', params);
      return data.profiles || [];
    },
  };
}

/**
 * Testläge: inget skickas till LinkedIn. Statusen härleds från profil-URL:en så att alla flöden
 * går att prova: URL som innehåller "connected" = connectad, "pending" = väntande inbjudan,
 * annars ej connectad. En skickad inbjudan "accepteras" vid nästa kontroll.
 */
function createMockClient({ log = console.log } = {}) {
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
  };
}

module.exports = { createLinkupClient, createMockClient, mapInvitationState, LinkupError };
