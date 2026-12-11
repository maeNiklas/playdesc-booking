const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createAiService } = require('../src/ai');

test('research request: Responses API, web search, background, strict JSON; polling parses text and citations', async () => {
  const db = await openDb();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'resp_9', status: 'queued' }) };
    return { ok: true, status: 200, json: async () => ({ id: 'resp_9', status: 'completed', model: 'gpt-5-2025', output: [
      { type: 'web_search_call', status: 'completed' },
      { type: 'message', content: [{ type: 'output_text', text: '{"summary":"ok"}', annotations: [{ type: 'url_citation', url: 'https://a.se', title: 'A' }, { type: 'url_citation', url: 'https://a.se', title: 'A' }] }] },
    ] }) };
  };
  const ai = createAiService({ db, secret: 's', fetchImpl, log: () => {} });
  await ai.saveConfig({ openaiKey: 'sk-test-123456789', openaiModel: 'gpt-5' });
  const r = await ai.researchStart({ instructions: 'I', input: 'In', schema: { type: 'object' }, name: 'prospect_research' });
  assert.deepEqual(r, { status: 'running', responseId: 'resp_9' });
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.tools, [{ type: 'web_search' }]);
  assert.equal(body.background, true);
  assert.equal(body.text.format.type, 'json_schema');
  assert.equal(body.text.format.strict, true);
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test-123456789');
  const done = await ai.researchPoll('resp_9');
  assert.equal(calls[1].url, 'https://api.openai.com/v1/responses/resp_9');
  assert.deepEqual(done, { status: 'completed', data: { summary: 'ok' }, sources: [{ url: 'https://a.se', title: 'A' }], provider: 'chatgpt', model: 'gpt-5-2025' });
});

test('research needs an OpenAI key', async () => {
  const db = await openDb();
  const ai = createAiService({ db, secret: 's', fetchImpl: async () => { throw new Error('no'); }, log: () => {} });
  await assert.rejects(ai.researchStart({ instructions: '', input: '', schema: {} }), /Add a ChatGPT \(OpenAI\) API key/);
});

test('a retired OpenAI model is replaced by the newest GPT model, also for research', async () => {
  const { pickNewestGpt, isModelGone } = require('../src/ai');
  assert.equal(pickNewestGpt(['gpt-4o', 'gpt-5', 'gpt-5.2', 'gpt-5.2-mini', 'gpt-5.2-2026-01-10', 'gpt-5.1', 'o3', 'gpt-realtime']), 'gpt-5.2');
  assert.equal(pickNewestGpt(['gpt-6-mini', 'gpt-5.4', 'gpt-6']), 'gpt-6');
  assert.ok(isModelGone('The model `gpt-5` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations'));
  assert.ok(!isModelGone('Rate limit reached'));

  const db = await openDb();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-5' }, { id: 'gpt-5.2' }, { id: 'gpt-5.2-mini' }] }) };
    const model = JSON.parse(init.body).model;
    if (model === 'gpt-5') return { ok: true, status: 200, json: async () => ({ id: 'resp_old', status: 'failed', error: { message: 'The model `gpt-5` has been deprecated.' } }) };
    return { ok: true, status: 200, json: async () => ({ id: 'resp_new', status: 'queued' }) };
  };
  const ai = createAiService({ db, secret: 's', fetchImpl, log: () => {} });
  await ai.saveConfig({ openaiKey: 'sk-test-123456789', openaiModel: 'gpt-5' });
  const r = await ai.researchStart({ instructions: 'I', input: 'In', schema: { type: 'object' }, name: 'prospect_research' });
  assert.deepEqual(r, { status: 'running', responseId: 'resp_new' });
  assert.deepEqual(calls.filter((c) => c.body).map((c) => c.body.model), ['gpt-5', 'gpt-5.2']);
  // Next time the retired model isn't tried at all.
  calls.length = 0;
  await ai.researchStart({ instructions: 'I', input: 'In', schema: { type: 'object' }, name: 'prospect_research' });
  assert.deepEqual(calls.filter((c) => c.body).map((c) => c.body.model), ['gpt-5.2']);
});

test('model "auto" (the default) uses the newest GPT model the key has', async () => {
  const db = await openDb();
  const models = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: 'gpt-4.1' }, { id: 'gpt-5.1' }] }) };
    models.push(JSON.parse(init.body).model);
    return { ok: true, status: 200, json: async () => ({ model: 'gpt-5.1', choices: [{ message: { content: '{"ok":true}' } }] }) };
  };
  const ai = createAiService({ db, secret: 's', fetchImpl, log: () => {} });
  await ai.saveConfig({ openaiKey: 'sk-test-123456789' });
  assert.equal((await ai.publicConfig()).openai.model, 'auto');
  assert.deepEqual(await ai.test('chatgpt'), { ok: true, model: 'gpt-5.1' });
  assert.deepEqual(models, ['gpt-5.1']);
});
