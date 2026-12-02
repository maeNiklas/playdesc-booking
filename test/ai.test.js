const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createAiService, createSecretBox } = require('../src/ai');

const schema = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };

test('secret box encrypts and refuses a different secret', () => {
  const a = createSecretBox('one');
  const sealed = a.seal('sk-ant-123');
  assert.match(sealed, /^v1:/);
  assert.ok(!sealed.includes('sk-ant-123'));
  assert.equal(a.open(sealed), 'sk-ant-123');
  assert.equal(createSecretBox('two').open(sealed), null);
});

test('keys are stored encrypted and only shown masked', async () => {
  const db = await openDb();
  const ai = createAiService({ db, secret: 's', log: () => {} });
  await assert.rejects(ai.saveConfig({ anthropicKey: 'nope' }), /sk-ant-/);
  const pub = await ai.saveConfig({ anthropicKey: 'sk-ant-api03-abcdefghijklmnop', openaiKey: 'sk-proj-zzzzzzzz1234', openaiModel: 'gpt-5', language: 'sv' });
  assert.equal(pub.claude.configured, true);
  assert.equal(pub.claude.masked, 'sk-ant-…mnop');
  assert.equal(pub.openai.masked, 'sk-proj…1234');
  assert.equal(pub.language, 'sv');
  const raw = await db.get("SELECT value FROM settings WHERE key = 'ai_anthropic_key'");
  assert.ok(!raw.value.includes('abcdefgh'));
  await ai.saveConfig({ openaiKey: '' });
  assert.equal((await ai.publicConfig()).openai.configured, false);
});

test('Claude is used first, with structured output and server-side fallback', async () => {
  const db = await openDb();
  const calls = [];
  const anthropicFactory = (apiKey) => ({ beta: { messages: { create: async (params) => {
    calls.push({ apiKey, params });
    return { stop_reason: 'end_turn', model: 'claude-opus-5-5', content: [{ type: 'text', text: '{"text":"hej"}' }] };
  } } } });
  const fetchImpl = async () => { throw new Error('OpenAI must not be called'); };
  const ai = createAiService({ db, secret: 's', anthropicFactory, fetchImpl, log: () => {} });
  await ai.saveConfig({ anthropicKey: 'sk-ant-x1234', openaiKey: 'sk-y5678' });
  const r = await ai.generateJSON({ system: 'sys', prompt: 'p', schema });
  assert.deepEqual(r, { data: { text: 'hej' }, provider: 'claude', model: 'claude-opus-5-5' });
  const p = calls[0].params;
  assert.equal(calls[0].apiKey, 'sk-ant-x1234');
  assert.equal(p.model, 'claude-opus-5-5');
  assert.deepEqual(p.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(p.fallbacks, 'default');
  assert.deepEqual(p.output_config.format, { type: 'json_schema', schema });
  assert.equal(p.thinking, undefined, 'no thinking config on Opus 5.5 (adaptive by default)');
});

test('falls back to ChatGPT when Claude fails or is missing', async () => {
  const db = await openDb();
  const sent = [];
  const anthropicFactory = () => ({ beta: { messages: { create: async () => { throw new Error('overloaded'); } } } });
  const fetchImpl = async (url, init) => {
    sent.push({ url, init: { ...init, body: JSON.parse(init.body) } });
    return { ok: true, status: 200, json: async () => ({ model: 'gpt-5', choices: [{ message: { content: '{"text":"hello"}' } }] }) };
  };
  const ai = createAiService({ db, secret: 's', anthropicFactory, fetchImpl, log: () => {} });
  await ai.saveConfig({ anthropicKey: 'sk-ant-x1234', openaiKey: 'sk-y5678', openaiModel: 'gpt-5' });
  const r = await ai.generateJSON({ system: 'sys', prompt: 'p', schema, name: 'x' });
  assert.deepEqual(r, { data: { text: 'hello' }, provider: 'chatgpt', model: 'gpt-5' });
  assert.equal(sent[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(sent[0].init.headers.authorization, 'Bearer sk-y5678');
  assert.deepEqual(sent[0].init.body.response_format, { type: 'json_schema', json_schema: { name: 'x', schema, strict: true } });
  // Only ChatGPT configured
  await ai.saveConfig({ anthropicKey: '' });
  assert.equal((await ai.generateJSON({ system: 's', prompt: 'p', schema })).provider, 'chatgpt');
});

test('clear errors when nothing works, and test mode without keys', async () => {
  const db = await openDb();
  const ai = createAiService({ db, secret: 's', log: () => {} });
  await assert.rejects(ai.generateJSON({ system: 's', prompt: 'p', schema }), /Add a Claude or ChatGPT API key/);
  const fetchImpl = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'Incorrect API key' } }) });
  const ai2 = createAiService({ db, secret: 's', fetchImpl, log: () => {} });
  await ai2.saveConfig({ openaiKey: 'sk-bad' });
  await assert.rejects(ai2.generateJSON({ system: 's', prompt: 'p', schema }), /ChatGPT: OpenAI: Incorrect API key/);
  assert.deepEqual(await ai2.test('claude'), { ok: false, error: 'No Claude API key saved.' });
  const db3 = await openDb();
  const mock = createAiService({ db: db3, secret: 's', mock: true, log: () => {} });
  const r = await mock.generateJSON({ system: 's', prompt: 'p', schema, mockResult: () => ({ text: 'fake' }) });
  assert.equal(r.provider, 'mock');
});

test('workspace ID is sent with Claude requests, and the workspace error is explained', async () => {
  const db = await openDb();
  const seen = [];
  const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk');
  let fail = true;
  const anthropicFactory = (apiKey, workspaceId) => ({ beta: { messages: { create: async () => {
    seen.push(workspaceId);
    if (fail) throw new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header' } }, 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header', new Headers());
    return { stop_reason: 'end_turn', model: 'claude-opus-5-5', content: [{ type: 'text', text: '{"text":"ok"}' }] };
  } } } });
  const ai = createAiService({ db, secret: 's', anthropicFactory, log: () => {} });
  await ai.saveConfig({ anthropicKey: 'sk-ant-x1234' });
  await assert.rejects(ai.generateJSON({ system: 's', prompt: 'p', schema }), /isn't tied to a workspace\. Add the workspace ID under Settings/);
  const t = await ai.test('claude');
  assert.equal(t.ok, false);
  assert.match(t.error, /isn't tied to a workspace/);
  await assert.rejects(ai.saveConfig({ anthropicWorkspace: 'bad id!' }), /Invalid workspace ID/);
  const pub = await ai.saveConfig({ anthropicWorkspace: 'wrkspc_01ABCdef' });
  assert.equal(pub.claude.workspaceId, 'wrkspc_01ABCdef');
  fail = false;
  assert.equal((await ai.generateJSON({ system: 's', prompt: 'p', schema })).provider, 'claude');
  assert.equal(seen.at(-1), 'wrkspc_01ABCdef');
  assert.equal(seen[0], null);
});

test('an invalid workspace ID gets its own message', async () => {
  const db = await openDb();
  const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk');
  const anthropicFactory = () => ({ beta: { messages: { create: async () => {
    throw new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'anthropic-workspace-id header must be a valid workspace ID.' } }, 'anthropic-workspace-id header must be a valid workspace ID.', new Headers());
  } } } });
  const ai = createAiService({ db, secret: 's', anthropicFactory, log: () => {} });
  await ai.saveConfig({ anthropicKey: 'sk-ant-x1234', anthropicWorkspace: 'wrkspc_wrong' });
  assert.match((await ai.test('claude')).error, /workspace ID isn't valid/);
});
