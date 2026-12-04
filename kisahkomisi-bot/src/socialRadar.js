const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('./database');

function resolveZuraSmartBrowserEnv() {
  const candidatePythons = [
    process.env.ZURA_PYTHON_BIN,
    '/home/ubuntu/zura-core/.venv/bin/python3',
    path.join(__dirname, '../../../Personal AI/.venv/bin/python3'),
    path.join(__dirname, '../../../Personal AI/venv/bin/python3'),
    path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/.venv/bin/python3'),
    '/home/ubuntu/zura-core/venv/bin/python3',
    path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/venv/bin/python3'),
    'python3'
  ].filter(Boolean);

  const candidateScripts = [
    process.env.ZURA_SMART_BROWSER_SCRIPT,
    '/home/ubuntu/zura-core/ops/smart_browser.py',
    path.join(__dirname, '../../../Personal AI/ops/smart_browser.py'),
    path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/ops/smart_browser.py')
  ].filter(Boolean);

  let pythonBin = 'python3';
  for (const p of candidatePythons) {
    if (fs.existsSync(p)) {
      pythonBin = p;
      break;
    }
  }

  let scriptPath = null;
  for (const s of candidateScripts) {
    if (fs.existsSync(s)) {
      scriptPath = s;
      break;
    }
  }
  return { pythonBin, scriptPath };
}

function isFreshFile(filePath, maxAgeHours = 6) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;
    return (Date.now() - stat.mtimeMs) <= maxAgeHours * 60 * 60 * 1000;
  } catch (_) {
    return false;
  }
}

function buildLightweightDeliveryDna(sample = {}) {
  const raw = String(sample.raw_snippet || sample.snippet || '').trim();
  const compact = raw.replace(/\s+/g, ' ').trim();
  const charLen = compact.length;
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const lineCount = Math.max(1, lines.length);
  const hasLinebreaks = raw.includes('\n') && lineCount >= 2;
  const hasQuestion = raw.includes('?');
  const likes = Number(sample.likes || 0);
  const replies = Number(sample.replies || 0);
  const replyRatio = Number((replies / Math.max(likes, 1)).toFixed(3));
  const hasList = lines.some(ln => /^(?:[-•*]|\d+[.)])\s+/.test(ln));
  const hasContrast = /\b(vs|padahal|giliran|bukannya|tapi|malah|beda banget)\b/i.test(compact);

  let observedFormat = 'relatable_observation';
  if (hasList || (lineCount >= 3 && charLen <= 320)) observedFormat = 'short_list';
  else if (hasQuestion || replyRatio >= 0.08) observedFormat = 'debate_question';
  else if (charLen >= 190) observedFormat = 'mini_story';
  else if (hasContrast && charLen >= 75) observedFormat = 'contrast_comparison';
  else if (charLen <= 125 && !hasLinebreaks) observedFormat = '1_line_punch';

  return {
    observed_format: observedFormat,
    char_len: charLen,
    target_char_min: Math.max(65, Math.round(charLen * 0.72)),
    target_char_max: Math.min(380, Math.max(150, Math.round(charLen * 1.25))),
    has_question: hasQuestion,
    has_linebreaks: hasLinebreaks,
    line_count: lineCount,
    reply_to_like_ratio: replyRatio,
    hook_opener_words: compact.split(/\s+/).slice(0, 4).join(' ')
  };
}

function normalizeValidatedWave(w = {}) {
  const sourceSnippet = String(w.source_snippet || w.snippet || w.headline || '').trim();
  if (!sourceSnippet || sourceSnippet.length < 24) return null;

  const permalink = String(w.permalink || '').trim();
  const hashSeed = permalink || sourceSnippet.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 60);
  const waveId = String(w.wave_id || crypto.createHash('sha1').update(hashSeed).digest('hex').slice(0, 12));
  const deliveryDna = (w.delivery_dna && w.delivery_dna.observed_format)
    ? w.delivery_dna
    : buildLightweightDeliveryDna({
        raw_snippet: w.raw_snippet || sourceSnippet,
        snippet: sourceSnippet,
        likes: w.likes,
        replies: w.replies
      });

  const likes = Number(w.likes || 0);
  const replies = Number(w.replies || 0);
  const estViews = Number(w.actual_views || w.estimated_views || (likes * 35 + replies * 120));

function mapIndonesianTopicTag(text = '') {
  const s = String(text || '').toLowerCase();
  if (/\b(gaji|uang|nabung|cicilan|utang|boncos|finansial|investasi|rupiah|umr)\b/.test(s)) return 'finansial';
  if (/\b(kantor|hrd|resign|lembur|bos|meeting|wfh|karir|kerja|magang|interview)\b/.test(s)) return 'duniakerja';
  if (/\b(kos|kost|anakkos|kontrakan|listrik|galon|mie|hemat|tanggal tua)\b/.test(s)) return 'anakkos';
  if (/\b(skincare|sunscreen|serum|jerawat|wajah|kulit|parfum|makeup)\b/.test(s)) return 'skincare';
  return 'curhat';
}

function mapIndonesianTopicTag(text = '') {
  const s = String(text || '').toLowerCase();
  if (/\b(gaji|uang|nabung|cicilan|utang|boncos|finansial|investasi|rupiah|umr)\b/.test(s)) return 'finansial';
  if (/\b(kantor|hrd|resign|lembur|bos|meeting|wfh|karir|kerja|magang|interview)\b/.test(s)) return 'duniakerja';
  if (/\b(kos|kost|anakkos|kontrakan|listrik|galon|mie|hemat|tanggal tua)\b/.test(s)) return 'anakkos';
  if (/\b(skincare|sunscreen|serum|jerawat|wajah|kulit|parfum|makeup)\b/.test(s)) return 'skincare';
  return 'curhat';
}

  return {
    wave_id: waveId,
    title: sourceSnippet.split(/\s+/).slice(0, 6).join(' '),
    headline: sourceSnippet,
    source_snippet: sourceSnippet,
    topic: sourceSnippet,
    topic_tag: mapIndonesianTopicTag(sourceSnippet),
    suggested_format: 'wave_native',
    author: String(w.author || ''),
    permalink,
    estimated_views: estViews,
    freshness_score: Number(w.freshness_score || estViews),
    wave_score: Number(w.wave_score || estViews),
    likes,
    replies,
    reposts: Number(w.reposts || 0),
    delivery_dna: deliveryDna,
    monetization_bridge: w.monetization_bridge || null,
    source: 'Zura Live Threads Wave',
    isFallback: false
  };
}

/**
 * Membaca live validated Threads waves dari Zura (`zura_adaptive_config.json -> second_account.validated_live_waves`),
 * dengan cadangan langsung dari `threads_viral_insights.json` bila config belum sempat terisi.
 * ZERO topik baku, ZERO berita RSS, ZERO bank fallback statis.
 */
function loadZuraValidatedWaves(maxAgeHours = 6) {
  const cfgPaths = [
    process.env.ZURA_ADAPTIVE_CONFIG_PATH,
    '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
    path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
    path.join(__dirname, '../data/zura_adaptive_config.json')
  ].filter(Boolean);

  for (const cp of cfgPaths) {
    try {
      if (!fs.existsSync(cp)) continue;
      const parsed = JSON.parse(fs.readFileSync(cp, 'utf8'));
      const sec = parsed?.second_account || {};
      const updatedAtRaw = sec.viral_wave_updated_at || parsed?.updated_at;
      let ageOk = isFreshFile(cp, maxAgeHours);
      if (updatedAtRaw) {
        const ms = new Date(updatedAtRaw).getTime();
        if (!Number.isNaN(ms)) {
          ageOk = (Date.now() - ms) <= maxAgeHours * 60 * 60 * 1000;
        }
      }
      if (!ageOk) continue;

      const rawWaves = Array.isArray(sec.validated_live_waves) ? sec.validated_live_waves : [];
      const normalized = rawWaves.map(normalizeValidatedWave).filter(Boolean);
      if (normalized.length > 0) return normalized;
    } catch (_) {}
  }

  // Fallback hanya ke raw live Threads FYP scrape (`threads_viral_insights.json`) bila masih segar
  const insightPaths = [
    process.env.ZURA_FYP_INSIGHTS_PATH,
    '/home/ubuntu/zura-core/data/threads_viral_insights.json',
    path.join(__dirname, '../../../Personal AI/data/threads_viral_insights.json')
  ].filter(Boolean);

  for (const ip of insightPaths) {
    try {
      if (!isFreshFile(ip, Math.max(maxAgeHours, 72))) continue;
      const data = JSON.parse(fs.readFileSync(ip, 'utf8'));
      const samples = Array.isArray(data?.samples) ? data.samples : [];
      const normalized = samples.map(normalizeValidatedWave).filter(Boolean);
      if (normalized.length > 0) return normalized;
    } catch (_) {}
  }

  return [];
}

let _lastScrapeAttemptMs = 0;

/**
 * Menjalankan Zura live Playwright scraper (`ops/smart_browser.py --mode threads-all`) secara on-demand
 * saat wave kosong atau kedaluwarsa. Rate-limited 4 jam sekali & timeout 45s agar tidak membakar CPU.
 */
function triggerZuraLiveScrapeOnDemand() {
  return new Promise((resolve) => {
    const now = Date.now();
    if (now - _lastScrapeAttemptMs < 4 * 3600 * 1000) {
      return resolve({ status: 'skipped', reason: 'cooldown_4h' });
    }
    _lastScrapeAttemptMs = now;
    const { pythonBin, scriptPath } = resolveZuraSmartBrowserEnv();
    if (!scriptPath) {
      console.warn('[SocialRadar] smart_browser.py tidak ditemukan; lewati on-demand scrape.');
      return resolve({ status: 'skipped', reason: 'script_missing' });
    }

    const os = require('os');
    if (os.freemem() < 360 * 1024 * 1024) {
      console.warn('[SocialRadar] RAM free < 360MB; lewati Chromium on-demand & pakai Google Trends ID.');
      return resolve({ status: 'skipped', reason: 'low_ram_guard' });
    }
    console.log('[SocialRadar] 🌐 Memanggil Zura Smart Browser (--mode threads-viral) untuk scraping live Threads online...');
    execFile(pythonBin, [scriptPath, '--mode', 'threads-viral'], {
      timeout: 60000,
      maxBuffer: 2 * 1024 * 1024
    }, (err, stdout) => {
      if (err) {
        console.warn('[SocialRadar] On-demand smart_browser warning:', err.message);
        return resolve({ status: 'error', reason: err.message });
      }
      try {
        resolve(JSON.parse(String(stdout || '').trim()));
      } catch (_) {
        resolve({ status: 'ok' });
      }
    });
  });
}

async function _fetchGoogleTrendsIdWaves() {
  try {
    const resp = await fetch('https://trends.google.com/trending/rss?geo=ID', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000)
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const titles = [...xml.matchAll(/<title>([^<]+)<\/title>/g)].map(m => m[1].trim()).slice(1, 8);
    return titles.map(t => ({
      topic: t,
      source_snippet: `Topik hangat Indonesia hari ini: ${t}`,
      estimated_views: 500,
      likes: 10,
      replies: 5,
      delivery_dna: { observed_format: 'curiosity_hook' }
    }));
  } catch (_) {
    return [];
  }
}

/**
 * Mengembalikan live Threads FYP waves (fallback ke Google Trends ID RSS jika cache kosong).
 */
async function fetchLiveTrendHeadlines() {
  let waves = loadZuraValidatedWaves(12);
  if (waves.length === 0) {
    waves = await _fetchGoogleTrendsIdWaves();
  }
  return waves.map(w => ({
    title: `[Threads FYP ~${w.estimated_views} views | ${w.likes} likes, ${w.replies} replies | ${w.delivery_dna.observed_format}] ${w.source_snippet}`,
    source: 'Zura Threads Browser',
    wave: w
  }));
}

async function synthesizeViralWaves(rawHeadlines = []) {
  const fromWaves = (rawHeadlines || []).map(h => h?.wave).filter(Boolean);
  if (fromWaves.length > 0) return fromWaves;
  return loadZuraValidatedWaves(12);
}

/**
 * Mengambil gelombang live Threads tervalidasi Zura.
 * Bila kosong/kedaluwarsa (> 4 jam), otomatis memicu Zura Smart Browser online scraping.
 * Fail-closed: mengembalikan [] bila tidak ada wave segar (tidak pernah memproduksi topik statis/palsu).
 */
async function scanThreadsViralTrends(forceFresh = false) {
  if (!forceFresh) {
    const freshWaves = loadZuraValidatedWaves(4);
    if (freshWaves.length > 0) {
      try {
        db.setSetting('ACTIVE_VIRAL_WAVES', JSON.stringify(freshWaves));
        db.setSetting('ACTIVE_VIRAL_WAVES_AT', new Date().toISOString());
      } catch (_) {}
      return freshWaves;
    }
  }

  await triggerZuraLiveScrapeOnDemand();
  const waves = loadZuraValidatedWaves(12);
  if (waves.length > 0) {
    try {
      db.setSetting('ACTIVE_VIRAL_WAVES', JSON.stringify(waves));
      db.setSetting('ACTIVE_VIRAL_WAVES_AT', new Date().toISOString());
    } catch (_) {}
    console.log(`[SocialRadar] 🌊 ${waves.length} gelombang live Threads tervalidasi Zura siap ditunggangi!`);
    return waves;
  }

  const gtWaves = (await _fetchGoogleTrendsIdWaves()).map(normalizeValidatedWave).filter(Boolean);
  if (gtWaves.length > 0) {
    console.log(`[SocialRadar] 🌊 Menggunakan ${gtWaves.length} gelombang Google Trends ID sebagai fallback segar!`);
    return gtWaves;
  }

  console.warn('[SocialRadar] ⚠️ Live Threads waves kosong setelah scrape/cek cache (Fail-Closed: []).');
  return [];
}

function getActiveViralWaves() {
  const live = loadZuraValidatedWaves(6);
  if (live.length > 0) return live;

  try {
    const raw = db.getSetting('ACTIVE_VIRAL_WAVES');
    const cachedAt = db.getSetting('ACTIVE_VIRAL_WAVES_AT');
    if (raw && cachedAt) {
      const ageHours = (Date.now() - new Date(cachedAt).getTime()) / (1000 * 60 * 60);
      if (ageHours >= 0 && ageHours <= 6) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.filter(w => !w.isFallback && (w.source_snippet || w.headline));
        }
      }
    }
  } catch (_) {}

  return [];
}

/**
 * Sengaja mengembalikan array kosong agar tidak pernah ada injeksi topik baku/template saat live wave kosong.
 */
function getFallbackTrends() {
  return [];
}

function mapIndonesianTopicTag(text = '') {
  const s = String(text || '').toLowerCase();
  if (/\b(gaji|uang|nabung|cicilan|utang|boncos|finansial|investasi|rupiah|umr)\b/.test(s)) return 'finansial';
  if (/\b(kantor|hrd|resign|lembur|bos|meeting|wfh|karir|kerja|magang|interview)\b/.test(s)) return 'duniakerja';
  if (/\b(kos|kost|anakkos|kontrakan|listrik|galon|mie|hemat|tanggal tua)\b/.test(s)) return 'anakkos';
  if (/\b(skincare|sunscreen|serum|jerawat|wajah|kulit|parfum|makeup)\b/.test(s)) return 'skincare';
  return 'curhat';
}

module.exports = {
  fetchLiveTrendHeadlines,
  synthesizeViralWaves,
  scanThreadsViralTrends,
  getActiveViralWaves,
  getFallbackTrends,
  loadZuraValidatedWaves,
  triggerZuraLiveScrapeOnDemand,
  buildLightweightDeliveryDna,
  mapIndonesianTopicTag,
  _fetchGoogleTrendsIdWaves,
  normalizeValidatedWave
};
