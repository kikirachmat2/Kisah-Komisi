'use strict';

const fs = require('fs');
const path = require('path');

const SLOP_PATTERNS = [
  /di era digital/i,
  /in today'?s fast-paced/i,
  /mari kita bahas/i,
  /sebagai kesimpulan/i,
  /tidak dapat dipungkiri/i,
  /tentunya sangat penting/i,
  /^micro\s+affiliate\b/i,
  /^story\s*#?\d+/i,
  /^untitled/i,
];

function detectSlop(text = '') {
  const hits = [];
  for (const re of SLOP_PATTERNS) {
    if (re.test(text)) hits.push(re.source);
  }
  const emojiCount = (text.match(/[\u{1F300}-\u{1FAFF}]/gu) || []).length;
  if (emojiCount > 6) hits.push(`excessive_emoji:${emojiCount}`);
  return { isSlop: hits.length > 0, hits };
}

function jaccardSimilarity(a = '', b = '') {
  const tok = (s) => new Set(String(s).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean));
  const sa = tok(a);
  const sb = tok(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

function checkSimilarityGuard(draft, recentTexts = [], threshold = 0.45) {
  let maxSim = 0;
  for (const t of recentTexts) {
    const sim = jaccardSimilarity(draft, t);
    if (sim > maxSim) maxSim = sim;
  }
  return { duplicate: maxSim > threshold, maxSimilarity: Number(maxSim.toFixed(3)) };
}

function evaluateWhatIfRisk(text = '', recentLinkCount = 0) {
  let score = 0;
  if (/https?:\/\//i.test(text) && recentLinkCount >= 2) score += 5;
  if (/beli sekarang|cek keranjang|buruan|klik link/i.test(text)) score += 3;
  if (detectSlop(text).isSlop) score += 3;
  return { riskScore: Math.min(10, score), stripLink: score >= 7, hold: score >= 9 };
}

function evaluateCooldownMode(recentViews = []) {
  if (!Array.isArray(recentViews) || recentViews.length < 4) return { cooldownActive: false, median: 0 };
  const sorted = [...recentViews.slice(0, 10)].map(Number).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  if (median < 50) return { cooldownActive: false, median };
  const latest3 = recentViews.slice(0, 3).map(Number);
  const allDropped = latest3.every((v) => v < median * 0.3);
  return { cooldownActive: allDropped, median, durationHours: allDropped ? 48 : 0 };
}

function writeBotBusStatus(botName, payload = {}, busDir = '/var/lib/lazarus-bus/bots-out') {
  if (!fs.existsSync(busDir)) return false;
  const target = path.join(busDir, `${botName}.json`);
  const tmp = path.join(busDir, `.${botName}.${process.pid}.tmp`);
  const data = { ...payload, bot: botName, updated_at: Date.now() / 1000 };
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o640 });
  fs.renameSync(tmp, target);
  return true;
}

function readSocialStrategy(strategyPath = '/var/lib/lazarus-bus/zura-out/social_strategy.json') {
  try {
    if (fs.existsSync(strategyPath)) return JSON.parse(fs.readFileSync(strategyPath, 'utf-8'));
  } catch (_) {}
  return { champion: { format: 'tech_radar_story', allocation_pct: 70 }, challenger: { format: 'micro_affiliate', allocation_pct: 30 } };
}

async function critiqueAndHumanize(draftText = '', recentTexts = [], context = {}) {
  const slop = detectSlop(draftText);
  const similarity = checkSimilarityGuard(draftText, recentTexts, 0.45);
  const risk = evaluateWhatIfRisk(draftText, context.recentLinkCount || 0);
  const strategy = readSocialStrategy();
  let text = String(draftText || '');
  let rewritten = false;

  if (context.coldStartMode || risk.stripLink) {
    text = text.replace(/https?:\/\/\S+/gi, '').replace(/\s{2,}/g, ' ').trim();
    rewritten = true;
  }

  if (slop.isSlop || similarity.duplicate || risk.riskScore >= 7) {
    const apiKey = (process.env.GEMINI_API_KEY || '').split(',')[0].trim();
    if (apiKey && typeof fetch === 'function') {
      const models = ['gemini-3.5-flash-lite', 'gemini-3.7-flash', 'gemini-flash-latest'];
      for (const model of models) {
        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
              signal: AbortSignal.timeout(10000),
              body: JSON.stringify({
                contents: [{ parts: [{ text: `Rewrite naturally in Indonesian without AI clichés or hard-sell tone. Keep it concise:\n\n${text}` }] }],
              }),
            }
          );
          if (!res.ok) continue;
          const data = await res.json();
          const out = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (out) {
            text = out;
            rewritten = true;
            break;
          }
        } catch (_) {}
      }
    }
    if (!rewritten) {
      text = text.replace(/di era digital|mari kita bahas|sebagai kesimpulan|tidak dapat dipungkiri/gi, '').replace(/\s{2,}/g, ' ').trim();
      rewritten = true;
    }
  }
  return { text, rewritten, slop, similarity, risk, coldStartMode: Boolean(context.coldStartMode), strategy };
}


function validateTitleAndDraft(title = "", text = "") {
  const cleanTitle = String(title || "").trim();
  const reasons = [];
  if (!cleanTitle || cleanTitle.length < 6) reasons.push("title_too_short");
  if (/^micro\s+affiliate\b|^story\s*#?\d+|^untitled/i.test(cleanTitle)) {
    reasons.push("placeholder_title");
  }
  const slop = detectSlop(`${cleanTitle} ${text}`);
  if (slop.isSlop) reasons.push(...slop.hits);
  return { valid: reasons.length === 0, reasons };
}


function deterministicCleanDraft(title = '', text = '', options = {}) {
  const stripLinks = options.stripLinks !== false;
  let cleanText = String(text || '');
  for (const re of SLOP_PATTERNS) {
    cleanText = cleanText.replace(new RegExp(re.source, 'gi'), '');
  }
  if (stripLinks) {
    cleanText = cleanText.replace(/https?:\/\/\S+/gi, '');
  }
  const emojis = cleanText.match(/[\u{1F300}-\u{1FAFF}]/gu) || [];
  if (emojis.length > 3) {
    let kept = 0;
    cleanText = cleanText.replace(/[\u{1F300}-\u{1FAFF}]/gu, (m) => (++kept <= 3 ? m : ''));
  }
  cleanText = cleanText.replace(/\s{2,}/g, ' ').trim();
  if (cleanText.length > 480) {
    cleanText = cleanText.slice(0, 477).trim() + '...';
  }

  let cleanTitle = String(title || '').trim();
  if (!cleanTitle || cleanTitle.length < 6 || /^micro\s+affiliate\b|^story\s*#?\d+|^untitled/i.test(cleanTitle)) {
    const firstSentence = cleanText.split(/[.!?\n]/)[0] || cleanText;
    cleanTitle = firstSentence.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Cerita Harian';
  }
  return {
    title: cleanTitle,
    text: cleanText,
    changed: cleanTitle !== String(title || '').trim() || cleanText !== String(text || '').trim(),
  };
}

module.exports = {
  detectSlop,
  jaccardSimilarity,
  checkSimilarityGuard,
  evaluateWhatIfRisk,
  evaluateCooldownMode,
  writeBotBusStatus,
  readSocialStrategy,
  critiqueAndHumanize,
  validateTitleAndDraft,
  deterministicCleanDraft,
};
