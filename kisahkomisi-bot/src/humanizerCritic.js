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

module.exports = {
  detectSlop,
  jaccardSimilarity,
  checkSimilarityGuard,
  evaluateWhatIfRisk,
  evaluateCooldownMode,
  writeBotBusStatus,
};
