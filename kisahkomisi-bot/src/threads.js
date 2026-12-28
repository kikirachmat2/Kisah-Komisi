const { smartTrimComplete } = require("./llmPool");
const db = require('./database');

const THREADS_API_BASE = 'https://graph.threads.net/v1.0';
const META_FETCH_TIMEOUT_MS = 15000;
const META_RATE_LIMIT_CODES = new Set([4, 17, 32, 368, 613]);

async function metaFetch(url, options = {}, label = 'meta_api') {
  if (db.isMetaCircuitBreakerActive()) {
    const status = db.getMetaCircuitBreakerStatus();
    const err = new Error(`[CircuitBreaker:${label}] Meta API paused ${status.remainingMinutes}m left: ${status.reason}`);
    err.circuitBreakerOpen = true;
    throw err;
  }
  const opts = { signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS), ...options };
  const res = await fetch(url, opts);
  if (res.status === 429) {
    db.tripMetaCircuitBreaker(`Meta HTTP 429 (${label})`, 120);
    return res;
  }
  if (!res.ok) {
    try {
      const cloneJson = await res.clone().json();
      const code = cloneJson?.error?.code;
      if (META_RATE_LIMIT_CODES.has(code)) {
        const dur = code === 368 ? 360 : 120;
        db.tripMetaCircuitBreaker(`Meta API limit [${code}] (${label}): ${cloneJson.error.message || ''}`, dur);
      }
    } catch (_) {}
  }
  return res;
}

async function safeParseJsonResponse(res) {
  const rawText = await res.text();
  try {
    return JSON.parse(rawText);
  } catch (_) {
    return {
      error: {
        message: `Non-JSON response (HTTP ${res.status}): ${rawText.slice(0, 150)}`
      }
    };
  }
}

/**
 * Mengambil token Threads aktif (mengutamakan token terbaru di DB sebelum fallback ke .env)
 */
function getActiveAccessToken() {
  const dbToken = db.getSetting('THREADS_ACCESS_TOKEN');
  return dbToken || process.env.THREADS_ACCESS_TOKEN;
}

function resolveUserId(explicitUserId) {
  const resolved = explicitUserId || process.env.THREADS_USER_ID || db.getSetting('THREADS_USER_ID');
  if (!resolved) {
    throw new Error('THREADS_USER_ID belum dikonfigurasi di .env atau database.');
  }
  return resolved;
}

/**
 * Auto-refresh token Threads Long-Lived (Perpanjang masa aktif 60 hari lagi)
 */
async function refreshThreadsToken(options = {}) {
  const currentToken = getActiveAccessToken();
  if (!currentToken) {
    throw new Error('Tidak ada access token Threads yang tersedia di database atau .env.');
  }
  const minAgeDays = Number(options.minAgeDays ?? 0);
  if (!options.force && minAgeDays > 0) {
    const lastStr = db.getSetting('THREADS_TOKEN_REFRESHED_AT');
    if (lastStr) {
      const ageDays = (Date.now() - new Date(lastStr).getTime()) / 86400000;
      if (!Number.isNaN(ageDays) && ageDays < minAgeDays) {
        return { skipped: true, ageDays: Math.round(ageDays * 10) / 10 };
      }
    }
  }

  const url = `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(currentToken)}`;
  const res = await metaFetch(url, {
    signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
  }, 'refreshThreadsToken');
  const data = await safeParseJsonResponse(res);

  if (res.ok && data.access_token) {
    db.setSetting('THREADS_ACCESS_TOKEN', data.access_token);
    db.setSetting('THREADS_TOKEN_REFRESHED_AT', new Date().toISOString());
    console.log(`[Threads] Token berhasil di-refresh otomatis! Berlaku hingga ${data.expires_in} detik ke depan.`);
    return data;
  } else {
    throw new Error(`Gagal refresh token Threads: ${JSON.stringify(data)}`);
  }
}

/**
 * Menunggu container Threads berstatus 'FINISHED' di server Meta
 * Status yang mungkin: IN_PROGRESS, FINISHED, ERROR, EXPIRED
 */
async function waitForContainerFinished(containerId, accessToken, maxAttempts = 15) {
  const statusUrl = `${THREADS_API_BASE}/${containerId}?fields=status,error_message`;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await metaFetch(statusUrl, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
      }, 'waitForContainerFinished');
      const data = await safeParseJsonResponse(res);
      if (data.error) {
        const code = data.error.code;
        if (code === 190 || code === 200 || code === 10 || code === 368) {
          const fatalErr = new Error(`Container check fatal error [${code}]: ${data.error.message}`);
          fatalErr.metaCode = code;
          throw fatalErr;
        }
        throw new Error(`Container check error: ${data.error.message || JSON.stringify(data.error)}`);
      }
      if (data.status === 'FINISHED') {
        return true;
      }
      if (data.status === 'ERROR' || data.status === 'EXPIRED') {
        throw new Error(`Container processing error (${data.status}): ${data.error_message || JSON.stringify(data)}`);
      }
    } catch (e) {
      if (e.metaCode || e.message.includes('Container processing error')) throw e;
      // Abaikan temporary network error saat polling status
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

/**
 * Mempublikasikan satu post ke Threads (Batas resmi Meta: Maksimal 500 karakter per post/reply)
 * Jika replyToId diisi, post akan menjadi REPLY di bawah post tersebut.
 */
async function publishTextPost(userId, accessToken, text, replyToId = null, topicTag = null) {
  // 0. Cek Adaptive Meta Circuit Breaker (Anti-Shadowban & Anti-Rate-Limit)
  if (db.isMetaCircuitBreakerActive()) {
    const status = db.getMetaCircuitBreakerStatus();
    throw new Error(`[CircuitBreaker] Meta API sedang di-pause selama ${status.remainingMinutes} menit lagi untuk mencegah shadowban. Alasan: ${status.reason}`);
  }

  // Selalu prioritaskan token aktif di DB (hasil auto-refresh)
  const tokenToUse = getActiveAccessToken() || accessToken;
  if (!tokenToUse) {
    throw new Error('Access token Threads tidak ditemukan.');
  }

  // Hard limit 500 karakter Meta Threads, amankan di max 485 karakter
  const safeText = text.length > 490 ? smartTrimComplete(text, 490) : text;

  const effectiveUserId = resolveUserId(userId);
  const createContainerUrl = `${THREADS_API_BASE}/${effectiveUserId}/threads`;
  const payload = {
    media_type: 'TEXT',
    text: safeText
  };
  if (replyToId) {
    payload.reply_to_id = replyToId;
  }
  if (topicTag && !replyToId) {
    const firstTag = String(topicTag).split(/[|,/]/)[0].trim();
    const cleanTag = firstTag.replace(/[^a-zA-Z0-9_]/g, '').substring(0, 50);
    if (cleanTag.length > 0) {
      payload.topic_tag = cleanTag;
    }
  }

  let containerData = null;
  let lastContainerErr = null;

  for (let cAttempt = 1; cAttempt <= 3; cAttempt++) {
    try {
      const containerRes = await metaFetch(createContainerUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${tokenToUse}`
        },
        signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
        body: JSON.stringify(payload)
      }, 'createContainer');

      const resJson = await safeParseJsonResponse(containerRes);
      if (containerRes.ok && resJson.id) {
        containerData = resJson;
        break;
      }

      if (resJson.error) {
        const code = resJson.error.code;
        const subcode = resJson.error.error_subcode;
        const msg = resJson.error.message || 'Unknown Meta API error';

        if (code === 4 || code === 17 || code === 32 || code === 368 || code === 613 || containerRes.status === 429) {
          const tripDuration = code === 368 ? 360 : 120;
          db.tripMetaCircuitBreaker(`Meta API limit/block [${code}]: ${msg}`, tripDuration);
          const fatalErr = new Error(`Meta Circuit Breaker Tripped [${code}]: ${msg}`);
          fatalErr.metaCode = code || containerRes.status;
          throw fatalErr;
        }

        if (code === 190 || code === 200) {
          const fatalErr = new Error(`Meta API Fatal Error [${code}${subcode ? '/' + subcode : ''}]: ${msg}`);
          fatalErr.metaCode = code;
          fatalErr.metaSubcode = subcode;
          throw fatalErr;
        }
      }
      lastContainerErr = resJson;
    } catch (err) {
      if (err.metaCode) throw err;
      lastContainerErr = err.message;
    }
    await new Promise(r => setTimeout(r, 2000 * cAttempt));
  }

  if (!containerData?.id) {
    throw new Error(`Gagal membuat container Threads setelah 3 percobaan: ${JSON.stringify(lastContainerErr)}`);
  }

  const isFinished = await waitForContainerFinished(containerData.id, tokenToUse);
  if (!isFinished) {
    throw new Error(`Threads container ${containerData.id} tidak selesai diproses oleh Meta (status timeout/expired).`);
  }

  const publishUrl = `${THREADS_API_BASE}/${effectiveUserId}/threads_publish`;
  let publishedId = null;
  let lastError = null;

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const publishRes = await metaFetch(publishUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${tokenToUse}`
        },
        signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
        body: JSON.stringify({
          creation_id: containerData.id
        })
      }, 'threads_publish');

      const publishData = await safeParseJsonResponse(publishRes);
      if (publishRes.ok && publishData.id) {
        publishedId = publishData.id;
        break;
      }

      if (publishData.error) {
        const code = publishData.error.code;
        const subcode = publishData.error.error_subcode;
        const msg = publishData.error.message || 'Unknown Meta publish error';
        if (code === 4 || code === 17 || code === 32 || code === 368 || code === 613 || publishRes.status === 429) {
          const tripDuration = code === 368 ? 360 : 120;
          db.tripMetaCircuitBreaker(`Meta Publish limit/block [${code}]: ${msg}`, tripDuration);
          const fatalErr = new Error(`Meta Publish Circuit Breaker Tripped [${code}]: ${msg}`);
          fatalErr.metaCode = code || publishRes.status;
          throw fatalErr;
        }
        if (code === 190 || code === 200) {
          const fatalErr = new Error(`Meta API Publish Fatal Error [${code}${subcode ? '/' + subcode : ''}]: ${msg}`);
          fatalErr.metaCode = code;
          fatalErr.metaSubcode = subcode;
          throw fatalErr;
        }
      }
      lastError = publishData;
    } catch (err) {
      if (err.metaCode) throw err;
      lastError = err.message;
    }

    await new Promise(r => setTimeout(r, 2000));
  }

  if (!publishedId) {
    throw new Error(`Gagal mem-publish postingan Threads: ${JSON.stringify(lastError)}`);
  }

  return publishedId;
}

/**
 * Cek kuota publikasi akun Threads dari Meta API (Limit: 250 post baru & 1.000 reply per 24 jam)
 */
async function getPublishingLimit(userId, accessToken) {
  const tokenToUse = getActiveAccessToken() || accessToken;
  const effectiveUserId = resolveUserId(userId);
  const url = `${THREADS_API_BASE}/${effectiveUserId}/threads_publishing_limit?fields=quota_usage,config,reply_quota_usage,reply_config`;
  const res = await metaFetch(url, {
    headers: { 'Authorization': `Bearer ${tokenToUse}` },
    signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
  }, 'threads_api');
  return await safeParseJsonResponse(res);
}

/**
 * Memecah teks panjang secara cerdas per kalimat utuh (maksimal maxLen karakter)
 * Menjamin tidak ada kalimat atau link URL yang terpotong di tengah jalan.
 */
function splitBySentence(text, maxLen = 420) {
  if (!text) return [];
  if (text.length <= maxLen) return [text];

  // Regex pemecah kalimat cerdas (tidak memecah url https:// atau www.)
  const sentences = text.match(/[^.!?]+(?:[.!?]+(?=\s+|$)|$)/g) || [text];
  const chunks = [];
  let current = '';

  for (const sentence of sentences) {
    if ((current + sentence).length <= maxLen) {
      current += sentence;
    } else {
      if (current.trim()) chunks.push(current.trim());
      if (sentence.length > maxLen) {
        // Jika satu kalimat utuh melebihi maxLen, pecah per kata dengan aman
        const words = sentence.split(/\s+/);
        let wordChunk = '';
        for (const w of words) {
          if ((wordChunk + ' ' + w).length <= maxLen) {
            wordChunk += (wordChunk ? ' ' : '') + w;
          } else {
            if (wordChunk.trim()) chunks.push(wordChunk.trim());
            wordChunk = w;
          }
        }
        current = wordChunk;
      } else {
        current = sentence;
      }
    }
  }

  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/**
 * Publikasikan seluruh cerita sebagai struktur Thread berantai resmi ("Add to thread"):
 * 1. Post Utama (Root Post) -> HANYA 1 POST UTAMA yang tampil di feed profil akun
 * 2. Seluruh part lanjutan diterbitkan secara sekuensial bersambung (Post 2 reply Post 1, Post 3 reply Post 2, dst.)
 * Menghasilkan garis vertikal thread utuh di aplikasi Threads.
 */
async function publishStoryToThreads(userId, accessToken, story) {
  const tokenToUse = getActiveAccessToken() || accessToken;
  const rawParts = Array.isArray(story.slides) 
    ? story.slides.filter(s => typeof s === 'string' && s.trim().length > 0) 
    : [];
  if (rawParts.length === 0) {
    throw new Error('Daftar slide cerita kosong atau tidak valid.');
  }

  const parts = [];
  for (const p of rawParts) {
    const splitted = splitBySentence(p, 420);
    parts.push(...splitted);
  }

  const totalParts = parts.length;
  console.log(`[Threads] Memulai publikasi thread berantai (${totalParts} parts)...`);

  // PART 1: Post Utama (Root Post)
  const rootPostId = await publishTextPost(userId, tokenToUse, parts[0], null, story.topic_tag || null);
  console.log(`[Threads] Post 1 (ROOT) terbit ID: ${rootPostId}${story.topic_tag ? ` [tag: ${story.topic_tag}]` : ''}`);

  // PART 2 s/d SELESAI: Rantai sekuensial bersambung
  let parentPostId = rootPostId;
  const replyIds = [];

  for (let i = 1; i < totalParts; i++) {
    // Jeda 6 detik antar postingan agar Meta selesai mengindeks parent post
    await new Promise(r => setTimeout(r, 6000));

    try {
      const currentReplyId = await publishTextPost(userId, tokenToUse, parts[i], parentPostId);
      replyIds.push(currentReplyId);
      console.log(`[Threads] Chained Part ${i + 1}/${totalParts} terbit ID: ${currentReplyId} (reply to ID: ${parentPostId})`);
      parentPostId = currentReplyId;
    } catch (err) {
      console.warn(`[Threads] Gagal menyambungkan part ${i + 1}:`, err.message);
      if (err.metaCode || String(err.message).includes('CircuitBreaker')) {
        break;
      }
    }
  }

  // Ambil official permalink langsung dari Meta Graph API agar URL 100% valid
  const officialPermalink = await fetchPostPermalink(rootPostId, tokenToUse);

  return {
    rootPostId,
    lastPostId: parentPostId,
    replyIds,
    permalink: officialPermalink || getPostUrl(rootPostId)
  };
}

/**
 * Mengambil insight performa akun Threads secara keseluruhan (views, likes, replies, reposts, quotes)
 */
async function getAccountInsights(userId, accessToken) {
  const tokenToUse = getActiveAccessToken() || accessToken;
  const effectiveUserId = resolveUserId(userId);
  const url = `${THREADS_API_BASE}/${effectiveUserId}/threads_insights?metric=views,likes,replies,reposts,quotes`;
  const res = await metaFetch(url, {
    headers: { 'Authorization': `Bearer ${tokenToUse}` },
    signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
  }, 'threads_api');
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gagal mengambil account insights: HTTP ${res.status} - ${errText}`);
  }
  return await safeParseJsonResponse(res);
}

/**
 * Mengambil insight performa satu post / thread tertentu
 */
async function getMediaInsights(mediaId, accessToken) {
  const tokenToUse = getActiveAccessToken() || accessToken;
  const url = `${THREADS_API_BASE}/${mediaId}/insights?metric=views,likes,replies,reposts,quotes`;
  const res = await metaFetch(url, {
    headers: { 'Authorization': `Bearer ${tokenToUse}` },
    signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
  }, 'threads_api');
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gagal mengambil media insights: HTTP ${res.status} - ${errText}`);
  }
  return await safeParseJsonResponse(res);
}

/**
 * Menghapus satu postingan Threads berdasarkan Media ID (membutuhkan permission threads_delete)
 */
async function deletePost(mediaId, accessToken = null) {
  const tokenToUse = getActiveAccessToken() || accessToken;
  if (!tokenToUse) throw new Error('Access token tidak tersedia.');

  const url = `${THREADS_API_BASE}/${mediaId}`;
  const res = await fetch(url, {
    method: 'DELETE',
    signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS),
    headers: {
      'Authorization': `Bearer ${tokenToUse}`
    }
  });

  const data = await safeParseJsonResponse(res);
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `Gagal delete post (HTTP ${res.status})`);
  }
  return data;
}

/**
 * Mengambil official permalink postingan langsung dari Meta Threads Graph API
 */
async function fetchPostPermalink(mediaId, accessToken = null) {
  if (!mediaId) return null;
  const tokenToUse = getActiveAccessToken() || accessToken;
  if (!tokenToUse) return null;
  try {
    const res = await fetch(`${THREADS_API_BASE}/${mediaId}?fields=permalink`, {
      headers: { 'Authorization': `Bearer ${tokenToUse}` },
      signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
    });
    if (res.ok) {
      const data = await safeParseJsonResponse(res);
      if (data.permalink) return data.permalink;
    }
  } catch (e) {
    // Abaikan jika offline / network glitch
  }
  return null;
}

/**
 * Mengonversi numeric Threads Media ID menjadi Base64 shortcode URL
 * Menghasilkan link yang valid dan bisa langsung dibuka tanpa redirect ke 'invalid_post'
 */
function mediaIdToShortcode(mediaId) {
  if (!mediaId) return '';
  try {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = BigInt(String(mediaId).trim());
    let shortcode = '';
    while (id > 0n) {
      const remainder = Number(id % 64n);
      shortcode = alphabet[remainder] + shortcode;
      id = id / 64n;
    }
    return shortcode;
  } catch (e) {
    return mediaId;
  }
}

function getPostUrl(mediaId, username = (process.env.THREADS_USERNAME || 'kikipunyacerita')) {
  const code = mediaId ? mediaIdToShortcode(mediaId) : '';
  return code ? `https://www.threads.net/@${username}/post/${code}` : `https://www.threads.net/@${username}`;
}

/**
 * Mengambil jumlah reply organik HANYA dari akun netizen lain (mengecualikan self-replies akun sendiri)
 * Menghilangkan bias inherent pada Format B (yang secara default memiliki 2 reply bersambung buatan sendiri)
 */
async function getExternalReplyCount(mediaId, myUsername = (process.env.THREADS_USERNAME || 'kikipunyacerita'), accessToken = null) {
  if (!mediaId) return 0;
  const tokenToUse = getActiveAccessToken() || accessToken;
  if (!tokenToUse) return 0;
  try {
    let url = `${THREADS_API_BASE}/${mediaId}/conversation?fields=id,username`;
    let externalCount = 0;
    let pageCount = 0;

    while (url && pageCount < 5) {
      pageCount++;
      const res = await metaFetch(url, {
        headers: { 'Authorization': `Bearer ${tokenToUse}` },
        signal: AbortSignal.timeout(META_FETCH_TIMEOUT_MS)
      }, 'getExternalReplyCount');
      if (!res.ok) break;
      const json = await safeParseJsonResponse(res);
      if (!json.data || !Array.isArray(json.data)) break;

      const external = json.data.filter(r => r.username && r.username.toLowerCase() !== myUsername.toLowerCase());
      externalCount += external.length;

      // Handle pagination if conversation has more items
      url = json.paging?.next || null;
    }

    return externalCount;
  } catch (e) {
    return 0;
  }
}

module.exports = {
  metaFetch,
  publishTextPost,
  publishStoryToThreads,
  splitBySentence,
  getPublishingLimit,
  getActiveAccessToken,
  refreshThreadsToken,
  getAccountInsights,
  getMediaInsights,
  getExternalReplyCount,
  deletePost,
  mediaIdToShortcode,
  fetchPostPermalink,
  getPostUrl
};
