const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('./database');
const { publishTextPost, getActiveAccessToken } = require('./threads');
const { consultZuraForBump, isSystemPaused } = require('./zuraGatekeeper');

function getAdaptiveBumpConfig() {
  let urgentIds = [];
  let surgeThreshold = 45;
  let minTractionViews = null;
  let forceBioCatalogBump = false;
  try {
    const { readCeoDirectivesForKisahKomisi } = require('./zuraGatekeeper');
    const ceoDir = typeof readCeoDirectivesForKisahKomisi === 'function' ? readCeoDirectivesForKisahKomisi() : {};
    if (Number.isFinite(Number(ceoDir.surgeThresholdViews))) {
      surgeThreshold = Math.max(20, Math.min(250, Math.round(Number(ceoDir.surgeThresholdViews))));
    }
    if (Number.isFinite(Number(ceoDir.minBumpTractionViews))) {
      minTractionViews = Math.max(8, Math.min(80, Math.round(Number(ceoDir.minBumpTractionViews))));
    }
    if (typeof ceoDir.forceBioCatalogBump === 'boolean') {
      forceBioCatalogBump = ceoDir.forceBioCatalogBump;
    }
  } catch (e) {}
  const candidates = [
    process.env.ZURA_ADAPTIVE_CONFIG_PATH,
    '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
    path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
    path.join(__dirname, '../data/zura_adaptive_config.json')
  ].filter(Boolean);
  for (const cfgPath of candidates) {
    try {
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const secondCfg = parsed?.second_account || {};
        urgentIds = Array.isArray(secondCfg.urgent_bump_story_ids)
          ? secondCfg.urgent_bump_story_ids.map(Number).filter(Number.isFinite)
          : [];
        if (Number(secondCfg.surge_threshold_views) > 0 && surgeThreshold === 45) {
          surgeThreshold = Math.max(20, Math.min(250, Number(secondCfg.surge_threshold_views)));
        }
        break;
      }
    } catch (e) {}
  }
  const effectiveMinTraction = minTractionViews !== null
    ? minTractionViews
    : Math.max(10, Math.round(surgeThreshold * 0.25));
  return { urgentIds, surgeThreshold, minTractionViews: effectiveMinTraction, forceBioCatalogBump };
}

/**
 * Validasi ketat agar teks update tidak buntung / kepotong
 */
function isValidBump(text) {
  if (!text || typeof text !== 'string') return false;
  const clean = text.trim();
  if (clean.length < 40 || clean.length > 450) return false;
  if (clean.split(/\s+/).length < 6) return false;
  if (/^(update dikit|btw ada|barusan dapet|banyak yang salfok)\s*:?\s*$/i.test(clean)) return false;
  return true;
}

/**
 * Generate 1 slide update pendek via Zura Gatekeeper (Fail-Closed: tidak mem-bypass Zura/kill-switch)
 */
async function generateBumpUpdate(story) {
  if (process.env.EXPERIMENT_PAUSE_EXTRAS === 'true' || isSystemPaused()) {
    console.log('[ThreadBumper] Kill-switch atau pause aktif — skip generateBumpUpdate.');
    return null;
  }

  try {
    let rootPart = story.title;
    let lastPart = story.topic || '';
    if (story.slides_json) {
      try {
        const slides = JSON.parse(story.slides_json);
        if (Array.isArray(slides) && slides.length > 0) {
          rootPart = slides[0];
          lastPart = slides[slides.length - 1];
        }
      } catch (e) {}
    }

    const { surgeThreshold, minTractionViews, forceBioCatalogBump } = getAdaptiveBumpConfig();
    const views = Number(story.views || 0);
    const replies = Number(story.replies || 0);
    const likes = Number(story.likes || 0);
    const isSurgeAffiliate = views >= surgeThreshold || replies >= 3 || likes >= 5;
    const forceAffiliate = isSurgeAffiliate || Boolean(forceBioCatalogBump && (views >= minTractionViews || replies >= 1 || likes >= 2));
    if (forceAffiliate) {
      console.log(`[ThreadBumper] 🚀 SURGE KATALOG WEB AKTIF! views=${views} replies=${replies} likes=${likes}. Menyiapkan balasan pengarah opini...`);
    }

    const zuraBump = await consultZuraForBump({
      postTitle: story.title,
      topic: story.topic,
      rootPart,
      lastPart,
      views,
      replies,
      productName: story.product_name || '',
      productUrl: story.product_url || '',
      forceAffiliate
    });

    if (zuraBump && isValidBump(zuraBump)) {
      return zuraBump;
    }
    console.warn('[ThreadBumper] Zura tidak menghasilkan bump valid (offline/veto/paused). Fail-closed: membatalkan bump.');
    return null;
  } catch (e) {
    console.warn('[ThreadBumper] Zura bump error (fail-closed):', e.message);
    return null;
  }
}

/**
 * Mengecek dan mengeksekusi 1 bump cerdas untuk thread yang sedang melandai
 * WAJIB reply ke last_media_id agar terbit sebagai "Add to thread" bersambung, bukan comment reply biasa.
 */
async function executeThreadBump(userId) {
  if (isSystemPaused()) {
    console.log('[ThreadBumper] Kill-switch Zura aktif (system_paused = true), skip bump.');
    return null;
  }
  if (db.isMetaCircuitBreakerActive && db.isMetaCircuitBreakerActive()) {
    console.log('[ThreadBumper] Meta Circuit Breaker aktif, skip bump.');
    return null;
  }

  const token = getActiveAccessToken();
  if (!token || !userId) {
    console.log('[ThreadBumper] Kredensial Threads belum lengkap, skip.');
    return null;
  }

  const { urgentIds, surgeThreshold, minTractionViews } = getAdaptiveBumpConfig();
  const earlyCandidate = db.getLatestPublishedStoryUnbumped(0.25, 24.0);
  let targetStory = null;

  if (
    earlyCandidate &&
    (Number(earlyCandidate.views || 0) >= surgeThreshold || Number(earlyCandidate.replies || 0) >= 3 || Number(earlyCandidate.likes || 0) >= 5 || urgentIds.includes(Number(earlyCandidate.id)))
  ) {
    console.log(
      `[ThreadBumper] 🚀 VIRAL SPIKE OVERRIDE! Cerita #${earlyCandidate.id} (${earlyCandidate.views} views) disundul cepat (<1.5h wait bypassed)!`
    );
    targetStory = earlyCandidate;
  } else {
    targetStory = db.getLatestPublishedStoryUnbumped(1.5, 24.0);
  }

  if (!targetStory) {
    console.log('[ThreadBumper] Tidak ada thread yang memenuhi kriteria cooldown untuk di-bump saat ini.');
    return null;
  }

  const bumpViews = Number(targetStory.views || 0);
  const bumpReplies = Number(targetStory.replies || 0);
  const bumpLikes = Number(targetStory.likes || 0);
  if (bumpViews < minTractionViews && bumpReplies < 1 && bumpLikes < 2 && !urgentIds.includes(Number(targetStory.id))) {
    console.log(`[ThreadBumper] Skip bump Cerita #${targetStory.id} (views=${bumpViews}, replies=${bumpReplies}, likes=${bumpLikes} belum mencapai minimum traction ${minTractionViews} views / 1 reply / 2 likes).`);
    return null;
  }

  console.log(`[ThreadBumper] Mempersiapkan bump untuk Cerita #${targetStory.id}: "${targetStory.title}"...`);

  // Targetkan part terakhir agar Threads merendernya sebagai sambungan garis vertikal ("Add to thread")
  const parentPostId = targetStory.last_media_id || targetStory.threads_media_id;
  console.log(`[ThreadBumper] Target parent post untuk 'Add to thread': ${parentPostId} (Root: ${targetStory.threads_media_id})`);

  // Generate narasi update utuh
  const bumpText = await generateBumpUpdate(targetStory);
  if (!bumpText) {
    console.log('[ThreadBumper] Bump update dinonaktifkan atau kosong, lewati proses bump.');
    return null;
  }

  try {
    console.log(`[ThreadBumper] Mempublikasikan sambungan bump ke Threads di bawah parent ID: ${parentPostId}...`);
    const bumpPostId = await publishTextPost(userId, token, bumpText, parentPostId);

    // Tandai di database agar tidak pernah di-bump dua kali dan perbarui last_media_id
    db.markStoryBumped(targetStory.id);
    db.updateStoryLastMediaId(targetStory.id, bumpPostId);
    console.log(`[ThreadBumper] SUKSES! Thread #${targetStory.id} berhasil di-bump sambung (Post ID: ${bumpPostId})`);

    return {
      storyId: targetStory.id,
      title: targetStory.title,
      bumpText,
      bumpPostId,
      rootMediaId: targetStory.threads_media_id,
      parentPostId
    };
  } catch (err) {
    console.error(`[ThreadBumper] Gagal mempublikasikan bump untuk cerita #${targetStory.id}:`, err.message);
    return null;
  }
}

module.exports = {
  executeThreadBump,
  generateBumpUpdate,
  isValidBump
};
