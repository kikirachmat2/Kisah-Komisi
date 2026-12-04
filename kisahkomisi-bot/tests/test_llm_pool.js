'use strict';

const assert = require('assert');
const {
  collectNumberedKeys,
  callSmartText,
  callFastText,
  callSmartJson,
  stripThinkAndFences,
  _resetCooldownsForTest,
} = require('../src/llmPool');

async function run() {
  _resetCooldownsForTest();
  assert.strictEqual(stripThinkAndFences('<think>abc</think>```json\n{"ok":true}\n```'), '{"ok":true}');

  process.env.GEMINI_API_KEY = 'gem_k1';
  process.env.GEMINI_API_KEY_2 = 'gem_k2';
  process.env.GROQ_API_KEY = 'groq_k1';
  process.env.GROQ_API_KEY_2 = 'groq_k2';
  process.env.OPENROUTER_API_KEY = 'or_k1';

  assert.deepStrictEqual(collectNumberedKeys('GEMINI_API_KEY', 'GEMINI_API_KEYS'), ['gem_k1', 'gem_k2']);
  assert.deepStrictEqual(collectNumberedKeys('GROQ_API_KEY', 'GROQ_API_KEYS'), ['groq_k1', 'groq_k2']);

  const origFetch = global.fetch;
  const seenAuths = [];

  // 1. Round-Robin rotation across Gemini keys
  global.fetch = async (url, opts) => {
    seenAuths.push(opts.headers['x-goog-api-key'] || opts.headers['Authorization']);
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":1}' }] } }] }),
    };
  };
  await callSmartJson('hi');
  await callSmartJson('hi');
  assert.strictEqual(seenAuths[0], 'gem_k1');
  assert.strictEqual(seenAuths[1], 'gem_k2');

  // 2. 429 on Groq key#1 rotates to Groq key#2, strips <think>
  _resetCooldownsForTest();
  let calls = 0;
  global.fetch = async (url, opts) => {
    calls++;
    if (calls === 1) return { ok: false, status: 429 };
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: '<think>hmm</think>mantap' } }] }),
    };
  };
  const fastRes = await callFastText('test');
  assert.strictEqual(fastRes.text, 'mantap');
  assert.strictEqual(calls, 2);

  global.fetch = origFetch;
  console.log('KISAH_KOMISI_LLM_POOL_TESTS_PASSED');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
