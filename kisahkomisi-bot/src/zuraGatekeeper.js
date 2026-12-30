/**
 * src/zuraGatekeeper.js - Zura Autonomous Gatekeeper & Advisory Client
 * 
 * Jembatan wajib antara Kisah Komisi Engine dengan Zura (Personal AI Orchestrator).
 * Memastikan:
 * 1. Setiap postingan baru wajib dievaluasi Zura (logika realistis, anti-plot-hole, 100% manusiawi).
 * 2. Jika ada cacat logika (seperti Surabaya KRL atau sewa kontrakan + KPR), Zura merombak otomatis.
 * 3. Setiap balasan komentar netizen wajib dikirim bersama konteks lengkap postingan agar 100% nyambung.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

let supabaseFleet = null;
try {
  supabaseFleet = require('./supabaseFleet');
} catch (e) {
  // Graceful fallback if pg or supabaseFleet is missing
}

function startFleetHeartbeat(intervalMs = 60000) {
  if (supabaseFleet && typeof supabaseFleet.startHeartbeat === 'function') {
    supabaseFleet.startHeartbeat(intervalMs);
  }
}

async function stopFleetHeartbeat() {
  if (supabaseFleet && typeof supabaseFleet.stopHeartbeat === 'function') {
    await supabaseFleet.stopHeartbeat();
  }
}

// Kandidat path Python virtualenv Zura
const CANDIDATE_PYTHONS = [
  process.env.ZURA_PYTHON_BIN,
  '/home/ubuntu/zura-core/.venv/bin/python3',
  path.join(__dirname, '../../../Personal AI/.venv/bin/python3'),
  path.join(__dirname, '../../../Personal AI/venv/bin/python3'),
  path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/.venv/bin/python3'),
  '/home/ubuntu/zura-core/venv/bin/python3',
  path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/venv/bin/python3'),
  '/usr/local/bin/python3',
  '/usr/bin/python3',
  'python3'
].filter(Boolean);

// Kandidat script zura_advisory.py
const CANDIDATE_SCRIPTS = [
  process.env.ZURA_ADVISORY_SCRIPT,
  '/home/ubuntu/zura-core/scripts/zura_advisory.py',
  path.join(__dirname, '../../../Personal AI/scripts/zura_advisory.py'),
  path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/scripts/zura_advisory.py')
].filter(Boolean);

function resolveZuraEnv() {
  let pythonBin = 'python3';
  for (const p of CANDIDATE_PYTHONS) {
    if (fs.existsSync(p)) {
      pythonBin = p;
      break;
    }
  }

  let scriptPath = null;
  for (const s of CANDIDATE_SCRIPTS) {
    if (fs.existsSync(s)) {
      scriptPath = s;
      break;
    }
  }

  return { pythonBin, scriptPath };
}

function isSystemPaused() {
  const candidatePaths = [
    process.env.ZURA_ADAPTIVE_CONFIG_PATH,
    '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
    path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
    path.join(__dirname, '../data/zura_adaptive_config.json')
  ].filter(Boolean);

  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (data.system_paused) return true;
      }
    } catch (e) {}
  }
  return false;
}

/**
 * Menjalankan zura_advisory.py secara asinkron
 */
function invokeZuraCLI(mode, payload) {
  return new Promise((resolve) => {
    if (isSystemPaused()) {
      console.warn('[ZuraGatekeeper] Kill-switch aktif (system_paused = true). Eksekusi ditolak.');
      return resolve(null);
    }
    const { pythonBin, scriptPath } = resolveZuraEnv();
    if (!scriptPath) {
      console.warn('[ZuraGatekeeper] Script zura_advisory.py tidak ditemukan, lewati advisory.');
      return resolve(null);
    }

    const payloadStr = JSON.stringify(payload);
    execFile(pythonBin, [scriptPath, mode, payloadStr], {
      timeout: 35000,
      maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error) {
        console.warn(`[ZuraGatekeeper] Gagal menjalankan advisory (${mode}):`, error.message);
        return resolve(null);
      }

      const rawOut = String(stdout || '').trim();
      try {
        resolve(JSON.parse(rawOut));
      } catch (_) {
        // Toleran jika ada warning log sebelum/sesudah blok JSON (single-line atau multi-line balanced)
        const lines = rawOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
            try {
              return resolve(JSON.parse(lines[i]));
            } catch (_) {}
          }
        }
        const firstBrace = rawOut.indexOf('{');
        const lastBrace = rawOut.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          try {
            return resolve(JSON.parse(rawOut.slice(firstBrace, lastBrace + 1)));
          } catch (_) {}
        }
        console.warn(`[ZuraGatekeeper] Gagal parse output JSON Zura: ${rawOut.substring(0, 120)}...`);
        resolve(null);
      }
    });
  });
}

/**
 * Konsultasi & Review Cerita/Thread ke Zura sebelum di-queue atau di-publish
 * @param {Object} storyData - { topic, formatType, productName, productUrl, slides, city }
 * @returns {Promise<Object>} verdict Zura
 */
async function consultZuraForStory(storyData) {
  console.log(`[ZuraGatekeeper] 🧐 Menyerahkan draf cerita ke Zura untuk QC Eksekutif (Local Primary)...`);

  const payload = {
    topic: storyData.topic || '',
    format_type: storyData.formatType || 'story',
    product_name: storyData.productName || '',
    product_url: storyData.productUrl || '',
    slides: storyData.slides || [],
    city: storyData.city || '',
    wave_snippet: storyData.waveSnippet || '',
    observed_format: storyData.observedFormat || '',
    target_char_max: storyData.targetCharMax || 320
  };

  // 1. PRIMARY PATH: Local Zura Advisory Engine (Zero-Latency, 100% Offline-capable)
  const advisoryPromise = invokeZuraCLI('--story', payload);

  // 2. BACKUP / ALTERNATIVE MIRROR: Supabase Cloud (Non-blocking Asynchronous Shadow Write)
  if (supabaseFleet) {
    supabaseFleet.stageThreadsPost(storyData).then((stagingId) => {
      if (stagingId) {
        advisoryPromise.then((v) => {
          if (v) {
            const hasRev = Array.isArray(v.revised_slides) && v.revised_slides.length >= 1;
            const finalS = (v.recommended_action === 'USE_REVISED' && hasRev) ? v.revised_slides : storyData.slides;
            const isAppr = v.is_approved !== false && v.recommended_action !== 'REJECT';
            supabaseFleet.updateStagingVerdict(stagingId, isAppr, v.critique || '', finalS).catch(() => {});
          }
        }).catch(() => {});
      }
    }).catch(() => {});
  }

  const verdict = await advisoryPromise;
  if (!verdict) {
    console.warn('[ZuraGatekeeper] Rule 0 Fail-Closed: Zura tidak merespons atau timeout. Menahan draf cerita demi integritas narasi.');
    return {
      isApproved: false,
      slides: [],
      notes: 'Zura advisory offline/timeout - Fail-Closed enforced'
    };
  }

  console.log(`[ZuraGatekeeper] 📢 Keputusan Zura: [Action: ${verdict.recommended_action}] - Critique: "${verdict.critique ? verdict.critique.substring(0, 80) : ''}..."`);

  if (verdict.logic_flaws && verdict.logic_flaws.length > 0) {
    console.log(`[ZuraGatekeeper] ⚠️ Plot holes ditemukan Zura:`, verdict.logic_flaws);
  }

  const hasRevisedSlides = Array.isArray(verdict.revised_slides) && verdict.revised_slides.length >= 1;
  const healedProductName = verdict.healed_affiliate?.product_name || verdict.product_name || storyData.productName || null;
  const healedProductUrl = verdict.healed_affiliate?.product_url || verdict.product_url || storyData.productUrl || null;

  // Jika Zura merekomendasikan revisi atau menolak karena cacat logika, gunakan revised_slides Zura jika ada!
  if (verdict.recommended_action === 'USE_REVISED' && hasRevisedSlides) {
    console.log(`[ZuraGatekeeper] ✨ Menggunakan versi naskah yang sudah dirombak total oleh Zura (${verdict.revised_slides.length} slide).`);
    return {
      isApproved: true,
      slides: verdict.revised_slides,
      productName: healedProductName,
      productUrl: healedProductUrl,
      notes: verdict.critique || 'Dirombak oleh Zura',
      logicFlaws: verdict.logic_flaws || []
    };
  }

  if (verdict.recommended_action === 'REJECT') {
    console.warn(`[ZuraGatekeeper] ⛔ Zura MEM-VETO draf cerita (recommended_action=REJECT). Draf ditolak!`);
    return {
      isApproved: false,
      slides: storyData.slides,
      notes: verdict.critique || 'Ditolak total oleh Zura (REJECT)',
      logicFlaws: verdict.logic_flaws || []
    };
  }

  // Jika Zura menolak keras dan tidak ada naskah revisi yang valid, VETO TOTAL!
  if (verdict.is_approved === false) {
    if (hasRevisedSlides) {
      console.log(`[ZuraGatekeeper] ✨ Draf awal ditolak, tapi Zura menyediakan naskah revisi valid. Menggunakan revisi Zura.`);
      return {
        isApproved: true,
        slides: verdict.revised_slides,
        productName: healedProductName,
        productUrl: healedProductUrl,
        notes: verdict.critique || 'Draf awal ditolak, diganti revisi Zura',
        logicFlaws: verdict.logic_flaws || []
      };
    }
    console.warn(`[ZuraGatekeeper] ⛔ Zura MEM-VETO draf cerita (tanpa revisi otomatis). Draf ditolak demi menjaga reputasi akun!`);
    return {
      isApproved: false,
      slides: storyData.slides,
      notes: verdict.critique || 'Ditolak total oleh Zura (Cacat Logika/Hitung)',
      logicFlaws: verdict.logic_flaws || []
    };
  }

  return {
    isApproved: true,
    slides: storyData.slides,
    productName: healedProductName,
    productUrl: healedProductUrl,
    notes: verdict.critique || 'Disetujui Zura',
    logicFlaws: verdict.logic_flaws || []
  };
}

/**
 * Konsultasi & Review Balasan Komentar Netizen ke Zura
 * @param {Object} replyData - { postTitle, postContent, commenter, commentText, draftReply }
 * @returns {Promise<string>} balasan yang 100% nyambung dan disetujui Zura
 */
async function consultZuraForReply(replyData) {
  console.log(`[ZuraGatekeeper] 💬 Meminta Zura mengevaluasi balasan komentar @${replyData.commenter}: "${replyData.commentText.substring(0, 40)}..."`);
  
  const payload = {
    post_title: replyData.postTitle || '',
    post_content: replyData.postContent || '',
    commenter: replyData.commenter || 'warganet',
    comment_text: replyData.commentText || '',
    draft_reply: replyData.draftReply || '',
    allow_bio_catalog: Boolean(replyData.allowBioCatalog),
    archetype: replyData.archetype || ''
  };

  const verdict = await invokeZuraCLI('--reply', payload);
  if (!verdict || !verdict.approved_reply || verdict.is_relevant === false) {
    console.warn(`[ZuraGatekeeper] ⚠️ Zura menolak balasan komentar (tidak relevan / AI offline). Membatalkan balasan demi integritas konten.`);
    return null;
  }

  console.log(`[ZuraGatekeeper] 🎯 Zura menyetujui balasan kontekstual: "${verdict.approved_reply}"`);
  return verdict.approved_reply;
}

/**
 * Konsultasi & Pembuatan Thread Bumper Susulan ke Zura (Mendukung Surge Affiliate)
 * @param {Object} bumpData - { postTitle, topic, rootPart, lastPart, views, productName, productUrl }
 * @returns {Promise<string|null>} teks bumper spontan yang disetujui Zura
 */
async function consultZuraForBump(bumpData) {
  console.log(`[ZuraGatekeeper] 🧵 Meminta Zura menyusun update susulan (${bumpData.views || 0} views) untuk: "${bumpData.postTitle}"...`);
  const payload = {
    post_title: bumpData.postTitle || '',
    topic: bumpData.topic || '',
    root_part: bumpData.rootPart || '',
    last_part: bumpData.lastPart || '',
    views: Number(bumpData.views || 0),
    replies: Number(bumpData.replies || 0),
    product_name: bumpData.productName || '',
    product_url: bumpData.productUrl || '',
    force_affiliate: Boolean(bumpData.forceAffiliate)
  };

  const verdict = await invokeZuraCLI('--bump', payload);
  if (!verdict || !verdict.bump_text) {
    return null;
  }

  console.log(`[ZuraGatekeeper] 🎯 Zura menyetujui update susulan: "${verdict.bump_text}"`);
  return verdict.bump_text;
}

/**
 * Mengirimkan laporan performa riil postingan ke Zura (Closed Feedback Loop)
 * @param {Object} outcomeData - { storyId, title, views, likes, replies, formatType }
 */
async function reportStoryOutcome(outcomeData) {
  try {
    const payload = {
      story_id: outcomeData.storyId,
      title: outcomeData.title,
      views: Number(outcomeData.views || 0),
      likes: Number(outcomeData.likes || 0),
      replies: Number(outcomeData.replies || 0),
      format_type: outcomeData.formatType || 'story'
    };

    // Sync to Supabase
    if (supabaseFleet) {
      supabaseFleet.updatePostMetrics(
        payload.story_id,
        payload.views,
        payload.likes,
        payload.replies
      ).catch(() => {});
    }

    await invokeZuraCLI('--feedback', payload);
  } catch (e) {
    // Non-blocking telemetry
  }
}

function readCeoDirectivesForKisahKomisi(overridePath = null) {
  const paths = [
    overridePath,
    process.env.ZURA_CEO_DIRECTIVES_PATH,
    '/var/lib/lazarus-bus/zura-out/ceo_directives_live.json',
    '/home/ubuntu/zura-core/data/ceo_directives_live.json',
    path.join(__dirname, '../../../Personal AI/data/ceo_directives_live.json')
  ].filter(Boolean);
  for (const dp of paths) {
    try {
      if (!fs.existsSync(dp)) continue;
      const doc = JSON.parse(fs.readFileSync(dp, 'utf8'));
      if (!doc || typeof doc !== 'object') continue;
      const ts = Number(doc.ts || 0);
      const depts = doc.departments && typeof doc.departments === 'object' ? doc.departments : {};
      const dirs = doc.directives && typeof doc.directives === 'object' ? doc.directives : {};
      const merged = {};
      for (const layer of [dirs.all, dirs.second_account, dirs.vera, dirs.kisahkomisi, depts.kisahkomisi]) {
        if (!layer || typeof layer !== 'object') continue;
        const flat = layer.config_patch && typeof layer.config_patch === 'object'
          ? { ...layer, ...layer.config_patch }
          : layer;
        Object.assign(merged, flat);
      }
      const ttlHours = Math.max(1, Math.min(72, Number(merged.ttl_hours || 48)));
      if (ts > 0 && ((Date.now() / 1000) - ts) > ttlHours * 3600) {
        return {};
      }
      const out = {};
      const clampInt = (val, lo, hi) => {
        const n = Number(val);
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : undefined;
      };
      const mp = clampInt(merged.max_daily_posts ?? merged.maxPostsPerDay, 1, 3);
      if (mp !== undefined) out.maxPostsPerDay = mp;
      const aq = clampInt(merged.affiliate_quota ?? merged.affiliateQuota, 1, 2);
      if (aq !== undefined) out.affiliateQuota = aq;
      const cad = clampInt(merged.micro_affiliate_cadence_days ?? merged.microAffiliateCadenceDays, 1, 5);
      if (cad !== undefined) out.microAffiliateCadenceDays = cad;
      const st = clampInt(merged.surge_threshold_views ?? merged.surgeThresholdViews, 20, 250);
      if (st !== undefined) out.surgeThresholdViews = st;
      const mb = clampInt(merged.min_bump_traction_views ?? merged.minBumpTractionViews, 8, 80);
      if (mb !== undefined) out.minBumpTractionViews = mb;
      if (typeof (merged.force_bio_catalog_bump ?? merged.forceBioCatalogBump) === 'boolean') {
        out.forceBioCatalogBump = Boolean(merged.force_bio_catalog_bump ?? merged.forceBioCatalogBump);
      }
      if (typeof (merged.zero_topic_lock ?? merged.zeroTopicLock) === 'boolean') {
        out.zeroTopicLock = Boolean(merged.zero_topic_lock ?? merged.zeroTopicLock);
      }
      return out;
    } catch (_) {
      return {};
    }
  }
  return {};
}

module.exports = {
  consultZuraForStory,
  consultZuraForReply,
  consultZuraForBump,
  reportStoryOutcome,
  resolveZuraEnv,
  readCeoDirectivesForKisahKomisi,
  isSystemPaused,
  startFleetHeartbeat,
  stopFleetHeartbeat
};

