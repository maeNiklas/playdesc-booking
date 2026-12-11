// Version 2: AI text generation. Claude is used first; ChatGPT (OpenAI) is the fallback when no Claude
// key is set or the Claude call fails. API keys are stored encrypted (AES-256-GCM) in the settings table.

const crypto = require('node:crypto');
const AnthropicModule = require('@anthropic-ai/sdk');
const { httpError } = require('./outreach');

const Anthropic = AnthropicModule.default || AnthropicModule;
const CLAUDE_MODEL = 'claude-opus-5-5';
const DEFAULT_OPENAI_MODEL = 'gpt-5';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

/** Text and cited web sources from an OpenAI Responses API result. */
function parseOpenAIResponse(body) {
  const texts = [];
  const sources = [];
  for (const item of body.output || []) {
    if (item.type !== 'message') continue;
    for (const c of item.content || []) {
      if (c.type === 'refusal') throw new Error('ChatGPT declined the request.');
      if (c.type !== 'output_text') continue;
      texts.push(c.text || '');
      for (const a of c.annotations || []) {
        if (a.type === 'url_citation' && a.url && !sources.some((s) => s.url === a.url)) sources.push({ url: a.url, title: a.title || '' });
      }
    }
  }
  const text = texts.join('').trim();
  if (!text) throw new Error('ChatGPT returned no answer.');
  return { data: JSON.parse(text), sources };
}

function createSecretBox(secret) {
  const key = crypto.createHash('sha256').update(`${secret}:ai-keys`).digest();
  return {
    seal(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
      return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${data.toString('base64')}`;
    },
    open(sealed) {
      const [v, iv, tag, data] = String(sealed || '').split(':');
      if (v !== 'v1' || !iv || !tag || !data) return null;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
      } catch { return null; } // e.g. SESSION_SECRET changed: the key has to be entered again
    },
  };
}

const mask = (k) => (k ? `${k.slice(0, 7)}…${k.slice(-4)}` : null);

function createAiService({ db, secret, fetchImpl = fetch, anthropicFactory, mock = false, log = console.log, sharedConfig = null }) {
  const box = createSecretBox(secret);
  // Keys that aren't scoped to a workspace need the anthropic-workspace-id header.
  const makeAnthropic = anthropicFactory || ((apiKey, workspaceId) => new Anthropic({
    apiKey, maxRetries: 1, timeout: 50000,
    ...(workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } } : {}),
  }));

  /** Turns Claude errors into a short, actionable message. */
  function claudeError(err) {
    const text = String(err && err.message || err);
    if (/must be a valid workspace ID/i.test(text)) {
      return "Claude: the workspace ID isn't valid. Copy it from the Claude Console (Settings → Workspaces) – it starts with wrkspc_.";
    }
    if (/not scoped to a workspace|must include the anthropic-workspace-id/i.test(text)) {
      return "Claude: your API key isn't tied to a workspace. Add the workspace ID under Settings → AI providers, or create a key inside a workspace in the Claude Console.";
    }
    if (/workspace/i.test(text) && err instanceof Anthropic.APIError && err.status === 404) return 'Claude: the workspace ID was not found for this API key.';
    if (err instanceof Anthropic.AuthenticationError) return 'Claude: the API key was rejected.';
    if (err instanceof Anthropic.PermissionDeniedError) return 'Claude: the API key does not have access to this model or workspace.';
    if (err instanceof Anthropic.RateLimitError) return 'Claude: rate limited – try again in a minute.';
    if (err instanceof Anthropic.APIError) return `Claude: ${err.error?.error?.message || text}`;
    return `Claude: ${text}`;
  }

  async function getSetting(key) { return (await db.get('SELECT value FROM settings WHERE key = $1', [key]))?.value ?? null; }
  async function setSetting(key, value) {
    if (value == null) return db.run('DELETE FROM settings WHERE key = $1', [key]);
    return db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value]);
  }

  /** This account's own keys; without any, playdesc's shared keys are used (sharedConfig). */
  async function config() {
    const own = await ownConfig();
    if (own.anthropicKey || own.openaiKey || !sharedConfig) return own;
    const shared = await sharedConfig().catch(() => null);
    if (!shared || (!shared.anthropicKey && !shared.openaiKey)) return own;
    return { ...own, anthropicKey: shared.anthropicKey, anthropicWorkspace: shared.anthropicWorkspace, openaiKey: shared.openaiKey, openaiModel: shared.openaiModel, shared: true };
  }

  async function ownConfig() {
    const anthropicKey = box.open(await getSetting('ai_anthropic_key'));
    const openaiKey = box.open(await getSetting('ai_openai_key'));
    return {
      anthropicKey, openaiKey,
      anthropicWorkspace: (await getSetting('ai_anthropic_workspace')) || null,
      openaiModel: (await getSetting('ai_openai_model')) || DEFAULT_OPENAI_MODEL,
      language: (await getSetting('ai_language')) || 'auto',
    };
  }

  /** Settings for the UI – keys are only ever shown masked. */
  async function publicConfig() {
    const c = await ownConfig();
    const effective = await config();
    const sealedA = await getSetting('ai_anthropic_key');
    const sealedO = await getSetting('ai_openai_key');
    return {
      claude: { configured: !!c.anthropicKey, masked: mask(c.anthropicKey), unreadable: !!sealedA && !c.anthropicKey, model: CLAUDE_MODEL, workspaceId: c.anthropicWorkspace },
      openai: { configured: !!c.openaiKey, masked: mask(c.openaiKey), unreadable: !!sealedO && !c.openaiKey, model: c.openaiModel },
      language: c.language,
      shared: !!effective.shared,
      mock: mock && !effective.anthropicKey && !effective.openaiKey,
    };
  }

  async function saveConfig({ anthropicKey, anthropicWorkspace, openaiKey, openaiModel, language }) {
    if (anthropicWorkspace !== undefined) {
      const w = String(anthropicWorkspace || '').trim();
      if (w && !/^[A-Za-z0-9_-]{4,100}$/.test(w)) throw httpError(400, 'Invalid workspace ID (it looks like wrkspc_…).');
      await setSetting('ai_anthropic_workspace', w || null);
    }
    if (anthropicKey !== undefined) {
      const k = String(anthropicKey || '').trim();
      if (k && !/^sk-ant-/.test(k)) throw httpError(400, 'A Claude API key starts with sk-ant-.');
      await setSetting('ai_anthropic_key', k ? box.seal(k) : null);
    }
    if (openaiKey !== undefined) {
      const k = String(openaiKey || '').trim();
      if (k && !/^sk-/.test(k)) throw httpError(400, 'A ChatGPT (OpenAI) API key starts with sk-.');
      await setSetting('ai_openai_key', k ? box.seal(k) : null);
    }
    if (openaiModel !== undefined) {
      const m = String(openaiModel || '').trim();
      if (m && !/^[a-zA-Z0-9._:-]{2,64}$/.test(m)) throw httpError(400, 'Invalid model name.');
      await setSetting('ai_openai_model', m || null);
    }
    if (language !== undefined) {
      if (!['auto', 'en', 'sv'].includes(language)) throw httpError(400, 'Invalid language.');
      await setSetting('ai_language', language);
    }
    return publicConfig();
  }

  async function callClaude(apiKey, { system, prompt, schema }, workspaceId) {
    const client = makeAnthropic(apiKey, workspaceId);
    const response = await client.beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default', // if Claude Opus 5.5 declines, Anthropic re-runs the request on a fallback model
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: prompt }],
    });
    if (response.stop_reason === 'refusal') throw new Error('Claude declined the request.');
    if (response.stop_reason === 'max_tokens') throw new Error('Claude ran out of output tokens.');
    const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { data: JSON.parse(text), provider: 'claude', model: response.model || CLAUDE_MODEL };
  }

  async function callOpenAI(apiKey, model, { system, prompt, schema, name }) {
    const res = await fetchImpl(OPENAI_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        response_format: { type: 'json_schema', json_schema: { name: name || 'result', schema, strict: true } },
      }),
      signal: AbortSignal.timeout(50000),
    });
    let body;
    try { body = await res.json(); } catch { throw new Error(`OpenAI responded ${res.status} without JSON`); }
    if (!res.ok) throw new Error(`OpenAI: ${body?.error?.message || `HTTP ${res.status}`}`);
    const msg = body.choices?.[0]?.message;
    if (msg?.refusal) throw new Error('ChatGPT declined the request.');
    return { data: JSON.parse(msg?.content || ''), provider: 'chatgpt', model: body.model || model };
  }

  /** Returns { data, provider, model }. Claude first, ChatGPT as fallback. */
  async function generateJSON({ system, prompt, schema, name, mockResult }) {
    const c = await config();
    if (!c.anthropicKey && !c.openaiKey) {
      if (mock && mockResult) return { data: mockResult(), provider: 'mock', model: 'test-mode' };
      throw httpError(400, 'No AI provider is connected. Add a Claude or ChatGPT API key under Settings.');
    }
    const errors = [];
    if (c.anthropicKey) {
      try { return await callClaude(c.anthropicKey, { system, prompt, schema }, c.anthropicWorkspace); } catch (err) {
        const msg = claudeError(err);
        errors.push(msg);
        log(`AI: ${msg}${c.openaiKey ? ' – falling back to ChatGPT' : ''}`);
      }
    }
    if (c.openaiKey) {
      try { return await callOpenAI(c.openaiKey, c.openaiModel, { system, prompt, schema, name }); } catch (err) { errors.push(`ChatGPT: ${err.message}`); }
    }
    throw httpError(502, `AI generation failed. ${errors.join(' ')}`);
  }

  // ---------- Web research (ChatGPT with web search, run in the background at OpenAI) ----------
  async function openaiRequest(apiKey, url, init = {}) {
    const res = await fetchImpl(url, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(25000),
    });
    let body;
    try { body = await res.json(); } catch { throw new Error(`OpenAI responded ${res.status} without JSON`); }
    if (!res.ok) throw httpError(res.status === 401 ? 400 : 502, `ChatGPT: ${body?.error?.message || `HTTP ${res.status}`}`);
    return body;
  }
  function researchResult(body, model) {
    if (body.status === 'completed') {
      const { data, sources } = parseOpenAIResponse(body);
      return { status: 'completed', data, sources, provider: 'chatgpt', model: body.model || model };
    }
    if (['failed', 'cancelled', 'incomplete'].includes(body.status)) {
      const why = body.error?.message || body.incomplete_details?.reason || body.status;
      return { status: 'failed', error: `ChatGPT: the research ${body.status === 'incomplete' ? 'stopped early' : 'failed'} (${why}).` };
    }
    return { status: 'running', responseId: body.id };
  }

  /**
   * Starts a web research with ChatGPT. Returns { status: 'running', responseId } (poll with researchPoll)
   * or, in test mode, the finished result right away. Needs an OpenAI key (own or shared).
   */
  async function researchStart({ instructions, input, schema, name, mockResult }) {
    const c = await config();
    if (!c.openaiKey) {
      if (mock && mockResult) {
        return { status: 'completed', data: mockResult(), sources: [{ url: 'https://example.com/news', title: 'Example news' }], provider: 'mock', model: 'test-mode' };
      }
      throw httpError(400, 'Research uses ChatGPT with web search. Add a ChatGPT (OpenAI) API key under Settings.');
    }
    const body = await openaiRequest(c.openaiKey, OPENAI_RESPONSES_URL, {
      method: 'POST',
      body: JSON.stringify({
        model: c.openaiModel,
        instructions,
        input,
        tools: [{ type: 'web_search' }],
        text: { format: { type: 'json_schema', name: name || 'research', schema, strict: true } },
        background: true,
        store: true,
      }),
    });
    return researchResult(body, c.openaiModel);
  }

  /** Checks a background research at OpenAI. */
  async function researchPoll(responseId) {
    const c = await config();
    if (!c.openaiKey) throw httpError(400, 'The ChatGPT (OpenAI) API key was removed.');
    const body = await openaiRequest(c.openaiKey, `${OPENAI_RESPONSES_URL}/${encodeURIComponent(responseId)}`);
    return researchResult(body, c.openaiModel);
  }

  /** Test one provider with a tiny request. */
  async function test(provider) {
    const c = await config();
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
    const args = { system: 'Reply with JSON only.', prompt: 'Return {"ok": true}.', schema, name: 'ping' };
    try {
      if (provider === 'claude') {
        if (!c.anthropicKey) throw new Error('No Claude API key saved.');
        const r = await callClaude(c.anthropicKey, args, c.anthropicWorkspace);
        return { ok: true, model: r.model };
      }
      if (!c.openaiKey) throw new Error('No ChatGPT API key saved.');
      const r = await callOpenAI(c.openaiKey, c.openaiModel, args);
      return { ok: true, model: r.model };
    } catch (err) {
      const msg = provider === 'claude' ? claudeError(err).replace(/^Claude: /, '') : err.message;
      return { ok: false, error: msg };
    }
  }

  return { generateJSON, publicConfig, saveConfig, test, config, ownConfig, researchStart, researchPoll };
}

module.exports = { createAiService, createSecretBox, CLAUDE_MODEL, parseOpenAIResponse };
