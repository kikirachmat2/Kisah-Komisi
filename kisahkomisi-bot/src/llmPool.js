'use strict';

/**
 * Shared Round-Robin Multi-Key LLM Pool for Kisah Komisi.
 * Rotates across all 4 Gemini + 5 Groq + 1 OpenRouter Free keys with per-key & per-model cooldowns.
 */

const _cooldowns = new Map();
let _geminiCursor = 0;
let _groqCursor = 0;
let _dailyCallDate = '';
let _dailyCallCount = 0;

function consumeDailyLlmBudget(limit = Number(process.env.MAX_DAILY_LLM_CALLS || 250)) {
  const today = new Date().toISOString().slice(0, 10);
  if (_dailyCallDate !== today) {
    _dailyCallDate = today;
    _dailyCallCount = 0;
  }
  if (_dailyCallCount >= limit) {
    console.warn(`[llmPool] component=budget error=daily_llm_ceiling_reached count=${_dailyCallCount} limit=${limit} next_auto_action=skip_llm`);
    return false;
  }
  _dailyCallCount += 1;
  return true;
}

const VERIFIED_GEMINI_MODELS = () => [
  process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
  'gemini-flash-lite-latest',
];

const VERIFIED_GROQ_MODELS = () => [
  'openai/gpt-oss-120b',
  process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
];

function collectNumberedKeys(prefix, multiEnv, maxSlots = 10) {
  const out = [];
  const rawMulti = process.env[multiEnv] || '';
  if (rawMulti) {
    for (const k of rawMulti.split(',')) {
      if (k.trim()) out.push(k.trim());
    }
  }
  for (let i = 1; i <= maxSlots; i++) {
    const name = i === 1 ? prefix : `${prefix}_${i}`;
    const val = (process.env[name] || '').trim();
    if (val) out.push(val);
  }
  return [...new Set(out)];
}

function isOnCooldown(bucket) {
  const until = _cooldowns.get(bucket) || 0;
  if (Date.now() < until) return true;
  _cooldowns.delete(bucket);
  return false;
}

function stripThinkAndFences(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
}

function _resetCooldownsForTest() {
  _cooldowns.clear();
  _geminiCursor = 0;
  _groqCursor = 0;
  _dailyCallDate = '';
  _dailyCallCount = 0;
}

function tripCooldown(bucket, status) {
  const secs = (status === 401 || status === 402 || status === 403 || status === 404)
    ? 3600
    : (status === 429 ? 600 : (status === 400 ? 120 : 180));
  _cooldowns.set(bucket, Date.now() + secs * 1000);
}

function orderedIndices(provider, n) {
  if (n <= 0) return [];
  let start = 0;
  if (provider === 'gemini') {
    start = _geminiCursor % n;
    _geminiCursor = (start + 1) % n;
  } else {
    start = _groqCursor % n;
    _groqCursor = (start + 1) % n;
  }
  return Array.from({ length: n }, (_, off) => (start + off) % n);
}

async function _callGeminiRR(prompt, opts = {}) {
  if (!consumeDailyLlmBudget()) return null;
  const keys = collectNumberedKeys('GEMINI_API_KEY', 'GEMINI_API_KEYS');
  const models = opts.models || VERIFIED_GEMINI_MODELS();
  const temp = opts.temperature ?? 0.7;
  const maxTokens = opts.maxTokens ?? 2048;
  const jsonMode = Boolean(opts.jsonMode);

  for (const idx of orderedIndices('gemini', keys.length)) {
    const bucket = `gemini:${idx}`;
    if (isOnCooldown(bucket)) continue;
    for (const model of models) {
      if (isOnCooldown(`model:${model}`) || isOnCooldown(`${bucket}:${model}`)) continue;
      try {
        const genCfg = { maxOutputTokens: maxTokens, temperature: temp };
        if (jsonMode) genCfg.responseMimeType = 'application/json';
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': keys[idx] },
          signal: AbortSignal.timeout(opts.timeoutMs || 12000),
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: genCfg }),
        });
        if (res.ok) {
          const data = await res.json();
          const candidate = data.candidates?.[0];
          if (candidate?.finishReason === 'MAX_TOKENS') {
            continue;
          }
          const parts = candidate?.content?.parts || [];
          const text = parts.filter(p => !p.thought && p.text).map(p => p.text).join('').trim();
          if (text) return { text: stripThinkAndFences(text), provider: `Gemini (${model}, key#${idx + 1})` };
          tripCooldown(`${bucket}:${model}`, 500);
        } else if (res.status === 404 || res.status === 400) {
          tripCooldown(`model:${model}`, res.status);
        } else if (res.status === 429) {
          tripCooldown(`${bucket}:${model}`, 429);
        } else if (res.status === 401 || res.status === 402 || res.status === 403) {
          tripCooldown(bucket, res.status);
          break;
        } else {
          tripCooldown(`${bucket}:${model}`, res.status);
        }
      } catch (err) {
        console.warn(`[llmPool] component=gemini bucket=${bucket} model=${model} error=${err.message}`);
        tripCooldown(`${bucket}:${model}`, 500);
        if (/abort|timeout/i.test(String(err.message || ''))) {
          _cooldowns.set(`model:${model}`, Date.now() + 90 * 1000);
        }
      }
    }
  }
  return null;
}

async function _callGroqRR(prompt, opts = {}) {
  if (!consumeDailyLlmBudget()) return null;
  const keys = collectNumberedKeys('GROQ_API_KEY', 'GROQ_API_KEYS');
  const models = opts.groqModels || VERIFIED_GROQ_MODELS();
  const temp = opts.temperature ?? 0.7;
  const jsonMode = Boolean(opts.jsonMode);

  const rawPrompt = String(prompt || '');
  const safePrompt = rawPrompt.length > 12000
    ? `${rawPrompt.slice(0, 9000)}\n...[trimmed]...\n${rawPrompt.slice(-2800)}`
    : rawPrompt;

  for (const idx of orderedIndices('groq', keys.length)) {
    const bucket = `groq:${idx}`;
    if (isOnCooldown(bucket)) continue;
    for (const model of models) {
      if (isOnCooldown(`model:${model}`) || isOnCooldown(`${bucket}:${model}`)) continue;
      try {
        const body = { model, messages: [{ role: 'user', content: safePrompt }], temperature: temp };
        if (jsonMode) body.response_format = { type: 'json_object' };
        if (model.includes('qwen')) body.reasoning_effort = 'none';
        let res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${keys[idx]}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(opts.timeoutMs || 12000),
          body: JSON.stringify(body),
        });
        if (res.status === 400 && jsonMode && body.response_format) {
          delete body.response_format;
          res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${keys[idx]}`, 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(opts.timeoutMs || 12000),
            body: JSON.stringify(body),
          });
        }
        if (res.ok) {
          const data = await res.json();
          const text = stripThinkAndFences(data.choices?.[0]?.message?.content || '');
          if (text) return { text, provider: `Groq (${model}, key#${idx + 1})` };
          tripCooldown(`${bucket}:${model}`, 500);
        } else if (res.status === 404 || res.status === 400) {
          tripCooldown(`model:${model}`, res.status);
        } else if (res.status === 429) {
          tripCooldown(`${bucket}:${model}`, 429);
        } else if (res.status === 401 || res.status === 402 || res.status === 403) {
          tripCooldown(bucket, res.status);
          break;
        } else {
          tripCooldown(`${bucket}:${model}`, res.status);
        }
      } catch (err) {
        console.warn(`[llmPool] component=groq bucket=${bucket} model=${model} error=${err.message}`);
        tripCooldown(`${bucket}:${model}`, 500);
      }
    }
  }
  return null;
}

async function _callOpenRouterFree(prompt, opts = {}) {
  const orKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!orKey || isOnCooldown('openrouter')) return null;
  try {
    const payload = {
      model: 'openrouter/free',
      messages: [{ role: 'user', content: opts.jsonMode ? `${prompt}\n\nBalas HANYA JSON valid tanpa markdown.` : prompt }],
      temperature: opts.temperature ?? 0.7,
    };
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${orKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const data = await res.json();
      const choice = data.choices?.[0];
      if (choice?.finish_reason === 'length') return null;
      const text = stripThinkAndFences(choice?.message?.content || '');
      if (text) return { text, provider: 'OpenRouter (free)' };
      tripCooldown('openrouter', 500);
    } else {
      tripCooldown('openrouter', res.status);
    }
  } catch (err) {
    console.warn(`[llmPool] component=openrouter error=${err.message}`);
    tripCooldown('openrouter', 500);
  }
  return null;
}

async function _callZuraLocalBroker(prompt, opts = {}) {
  if (!consumeDailyLlmBudget()) return null;
  const brokerUrl = (process.env.ZURA_BROKER_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  try {
    const res = await fetch(`${brokerUrl}/v1/llm/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(opts.timeoutMs || 12000),
      body: JSON.stringify({
        messages: [{ role: 'user', content: prompt }],
        lane: opts.lane || 'REFLEX',
        temperature: opts.temperature ?? 0.7,
        max_tokens: opts.maxTokens ?? 1200,
        json_mode: Boolean(opts.jsonMode),
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = stripThinkAndFences(data?.content || '');
    if (text) return { text, provider: `ZuraBroker (${data.provider || 'pool'}/${data.model || 'auto'})` };
  } catch (err) {
    console.warn(`[llmPool] component=zura_broker error=${err.message}`);
  }
  return null;
}

async function callSmartText(prompt, opts = {}) {
  return (await _callGeminiRR(prompt, { ...opts, models: VERIFIED_GEMINI_MODELS() }))
    || (await _callGroqRR(prompt, { ...opts, groqModels: VERIFIED_GROQ_MODELS() }))
    || (await _callZuraLocalBroker(prompt, { ...opts, lane: 'STRATEGIST' }))
    || (await _callOpenRouterFree(prompt, opts));
}

async function callFastText(prompt, opts = {}) {
  return (await _callGroqRR(prompt, { ...opts, groqModels: VERIFIED_GROQ_MODELS() }))
    || (await _callGeminiRR(prompt, { ...opts, models: VERIFIED_GEMINI_MODELS() }))
    || (await _callZuraLocalBroker(prompt, { ...opts, lane: 'REFLEX' }))
    || (await _callOpenRouterFree(prompt, opts));
}

async function callSmartJson(prompt, opts = {}) {
  const res = await callSmartText(prompt, { ...opts, jsonMode: true });
  if (!res || !res.text) return null;
  const cleaned = stripThinkAndFences(res.text);
  try {
    return { data: JSON.parse(cleaned), provider: res.provider };
  } catch (_) {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return { data: JSON.parse(m[0]), provider: res.provider };
      } catch (_2) {}
    }
    return null;
  }
}

function smartTrimComplete(text, maxChars = 480) {
  const s = String(text || '').trim();
  if (!s || s.length <= maxChars) return s;
  const slice = s.slice(0, maxChars);
  const lastPeriod = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '), slice.lastIndexOf('\n'));
  if (lastPeriod >= Math.floor(maxChars * 0.55)) {
    return slice.slice(0, lastPeriod + 1).trim();
  }
  const lastComma = slice.lastIndexOf(', ');
  if (lastComma >= Math.floor(maxChars * 0.65)) {
    return slice.slice(0, lastComma).trim() + '.';
  }
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = (lastSpace > 0 ? slice.slice(0, lastSpace) : slice).trim();
  return /[.!?]$/.test(trimmed) ? trimmed : trimmed + '.';
}

function isTruncatedOrIncomplete(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/(?:\.\.\.|…)$/.test(s)) return true;
  if (/\b(?:dan|atau|tapi|karena|yg|yang|di|ke|dari|buat|untuk|dengan|terus|bisa|jadi)\s*$/i.test(s)) return true;
  return false;
}

module.exports = {
  consumeDailyLlmBudget,
  collectNumberedKeys,
  callSmartText,
  callFastText,
  callSmartJson,
  stripThinkAndFences,
  smartTrimComplete,
  isTruncatedOrIncomplete,
  _resetCooldownsForTest,
};
