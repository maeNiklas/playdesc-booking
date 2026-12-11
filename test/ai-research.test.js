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
  await ai.saveConfig({ openaiKey: 'sk-test-123456789' });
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
