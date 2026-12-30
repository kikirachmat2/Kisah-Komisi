const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('./database');
const { publishTextPost, getActiveAccessToken } = require('./threads');
const { consultZuraForReply, isSystemPaused } = require('./zuraGatekeeper');
const { callFastText, smartTrimComplete, isTruncatedOrIncomplete } = require('./llmPool');

const THREADS_API_BASE = 'https://graph.threads.net/v1.0';

const MAX_DAILY_REPLIES = 4;
const MAX_REPLIES_PER_POST = 2;
const MAX_REPLIES_PER_RUN = 1;
const USER_COOLDOWN_HOURS = 72;
const MIN_GAP_BETWEEN_REPLIES_MINUTES = 40;
const MAX_COMMENT_AGE_HOURS = 12;

const TOXIC_KEYWORDS = [
  'judi', 'slot', 'gacor', 'togel', 'bokep', 'porn', 'open bo', 'vcs',
  'anjing', 'anjg', 'ajg', 'babi', 'kontol', 'memek', 'ngentot', 'bangsat',
  'tolol', 'goblok', 'bego', 'idiot', 'sampah', 'jancok', 'asu'
];

const SPAM_LINK_KEYWORDS = [
  'http://', 'https://', 'www.', '.com', '.id', '.co', '.net', '.org', '.xyz', '.top', '.online', '.link', '.app',
  'shopee', 's.shopee', 'shope.ee', 'tokopedia', 'tokped', 'lazada', 'tiktok.com', 'wa.me', 't.me', 'bit.ly',
  'linktr.ee', 'lynk.id', 's.id', 'cek bio', 'link bio', 'link di bio', 'keranjang kuning',
  'ready stock', 'open order', 'open po', 'nitip lapak', 'izin promo', 'numpang promo', 'numpang jualan',
  'dm untuk', 'dm me', 'check my bio', 'followback', 'follback', 'mutualan', 'f4f', 'l4l',
  'promo', 'diskon', 'gratis ongkir', 'jasa', 'joki', 'rekber', 'pinjol', 'dana kaget',
  'maxwin', 'judol', 'sinyal crypto', 'cuan harian', 'passive income', 'loker', 'whatsapp me'
];
const SPAM_WORD_BOUNDARY_RE = /\b(depo|wd|deposit judi|togel|cod)\b/i;
const PHONE_WA_RE = /(?:\+?62|0)8\d{7,11}/;
const SPAM_HANDLE_RE = /(?:store|shop|olshop|official|promo|jual|jasa|joki|slot|gacor|cuan|pinjol|crypto|forex|vip|bot|agency|admin|cs_)$/i;

const PROMPT_INJECTION_KEYWORDS = [
  'ignore previous', 'ignore all', 'system prompt', 'lupakan instruksi',
  'abaikan instruksi', 'sekarang kamu adalah', 'act as', 'jailbreak',
  'developer mode', 'override', 'reveal your prompt', 'print your rules',
  'siapa pembuatmu', 'siapa developer', 'sebagai ai'
];

const BOT_ACCUSATION_RE = /\b(bot|ai|chatgpt|gpt|robot|palsu|karangan|fiktif|halu|ngarang|hoax|tipu)\b/i;
const LOW_EFFORT_FILLER_RE = /^(?:wkwk+|haha+|hehe+|iya|betul|setuju|bener|valid|relate|real|mantap|keren|nice|good|bagus|gas+|up|first|sip|oke|ok|noted|thanks|makasih|nyimak|sama|true|facts|agreed|\s|[!?.])+$/i;

function isWithinActiveHoursWib(date = new Date()) {
  const wibParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const hh = Number(wibParts.find(p => p.type === 'hour')?.value || 0);
  const mm = Number(wibParts.find(p => p.type === 'minute')?.value || 0);
  const totalMin = hh * 60 + mm;
  return totalMin >= (8 * 60) && totalMin <= (22 * 60 + 30);
}

function getDeterministicMinAgeMinutes(commentId) {
  let h = 0;
  const s = String(commentId || '');
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return 15 + (Math.abs(h) % 31); // 15..45 minutes
}

function isCommentSafe(text, username = '') {
  if (!text || text.length < 3 || text.length > 500) return false;
  const lower = text.toLowerCase();
  const handle = String(username || '').toLowerCase().replace(/^@/, '').trim();
  if (handle && SPAM_HANDLE_RE.test(handle)) return false;

  for (const word of TOXIC_KEYWORDS) {
    if (new RegExp(`\\b${word}\\b`, 'i').test(lower)) return false;
  }
  for (const word of SPAM_LINK_KEYWORDS) {
    if (lower.includes(word)) return false;
  }
  if (SPAM_WORD_BOUNDARY_RE.test(lower)) return false;
  if (PHONE_WA_RE.test(lower)) return false;

  for (const word of PROMPT_INJECTION_KEYWORDS) {
    if (lower.includes(word)) return false;
  }
  return true;
}

function isAskingAboutBot(text) {
  if (!text) return false;
  return BOT_ACCUSATION_RE.test(text);
}

/**
 * Filter ketat: Menjamin balasan 100% manusia asli, zero jualan/URL,
 * zero pertanyaan wawancara, dan bebas pengulangan pembuka.
 */
function sanitizeReply(text, recentReplies = [], opts = {}) {
  if (!text) return null;
  const allowBioCatalog = Boolean(opts && opts.allowBioCatalog);
  let clean = String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/^["']|["']$/g, '')
    .trim();

  const forbiddenPatterns = [
    /saya (adalah )?(sebuah )?(ai|bot|robot|model|asisten|program)/i,
    /bantuan ai/i,
    /cerita(nya)? (ini )?(adalah )?(fiksi|fiktif|karangan|rekaan)/i,
    /ditulis (oleh|dengan) ai/i,
    /dibuat (oleh|dengan) ai/i,
    /sebagai (seorang )?(ai|model|asisten virtual|bot)/i,
    /as an? (ai|bot|robot|language model|artificial intelligence)/i,
    /i am an? (ai|bot|robot|language model|artificial intelligence)/i,
    /i don'?t have (personal|feelings|real life|a body)/i,
    /kecerdasan buatan/i,
    /bahasa model/i,
    /prompt (saya|anda)/i,
    /\bfiksi\b/i,
    /\bfiktif\b/i,
    /(https?:\/\/|shopee|keranjang\s*kuning|wa\.me|t\.me)/i,
  ];
  if (!allowBioCatalog) {
    forbiddenPatterns.push(/(jualan-gue|cek\s*bio|link\s*bio)/i);
  }

  for (const pat of forbiddenPatterns) {
    if (pat.test(clean)) {
      console.warn(`[AutoReply] Sanitizer menolak balasan: "${clean}"`);
      return null;
    }
  }

  clean = clean.replace(/[\u{1F62D}\u{1F97A}\u{1F64F}\u{2728}\u{1F917}\u{1F605}\u{1F642}]/gu, '').trim();

  const interrogativeRegex = /(\?|\b(kamu|lu|lo|kau)\s+sendiri\b|\bmenurut\s+(kamu|lu|lo|kalian)\b|\bpernah\s+(ngalamin|ngerasa|gitu)\b|\bgimana\s+menurut\b|\bkalau\s+(kamu|lu|lo)\s+gimana\b)/i;
  if (interrogativeRegex.test(clean)) {
    const sentences = clean.split(/(?<=[.!\n])\s+/);
    const nonQuestionSentences = sentences.filter(s => !interrogativeRegex.test(s) && !s.includes('?'));
    if (nonQuestionSentences.length > 0) {
      clean = nonQuestionSentences.join(' ').trim();
    } else {
      return null;
    }
  }

  clean = clean.replace(/\?+/g, '').replace(/!{2,}/g, '!').trim();
  if (!clean) return null;

  if (clean.length > 200) {
    clean = smartTrimComplete(clean, 200);
  }
  if (isTruncatedOrIncomplete(clean)) {
    return null;
  }

  const op2 = clean.toLowerCase().split(/\s+/).slice(0, 2).join(' ');
  if (op2 && Array.isArray(recentReplies)) {
    for (const prev of recentReplies.slice(0, 8)) {
      const prevOp = String(prev || '').toLowerCase().trim().split(/\s+/).slice(0, 2).join(' ');
      if (prevOp && prevOp === op2) return null;
    }
  }

  return clean;
}

function detectCommentArchetype(text) {
  const lower = (text || '').toLowerCase();

  if (/beli\s*di\s*mana|belidimana|spill\s*(link|toko|produk|barang|merk|dong)|link(nya)?\s*(dong|mana|kak|bang|min|ada)|ada\s*link(nya)?|minta\s*link|merk\s*apa|pak(e|ai)\s*merk\s*apa|yg\s*dipak(e|ai)\s*apa|nama\s*(produk|barang|toko)nya|tokonya\s*apa|harganya\s*(berapa|brp)|katalog|cek\s*di\s*mana|checkout\s*di\s*mana|rekomendasi\s*link/i.test(lower)) {
    return 'PRODUCT_INQUIRY';
  }
  if (/ujung|jualan|promo|shopee|affiliate|iklan|komisi|endorse|dagang/i.test(lower)) {
    return 'AFFILIATE_CRITIC';
  }
  if (/(gaji\s*(ku|gw|gue|aku|saya)\s*\d|\d+\s*jt|\d+\s*juta)/i.test(lower)) {
    return 'CURHAT_SHARING';
  }
  if (/(spill\s*kos|kos(an)?\s*(daerah|mana|di\s*mana)|daerah\s*mana|ada\s*yg\s*kosong)/i.test(lower)) {
    return 'ASK_LOCATION';
  }
  if (/(gaji|duit|uang|sisa|hilang|skincare|jajan|nongki|ngitung|kurang|salah hitung|biaya|cicilan|meta\.ai)/i.test(lower)) {
    return 'AUDITOR_EXPENSE';
  }
  if (/(gaji\s*(ku|gw|gue|aku|saya)?\s*\d|umr|\d+\s*jt|\d+\s*juta|bersyukur|kos|kontrakan|pas-pasan|cilandak|jakarta|depok|bekasi|tangerang)/i.test(lower)) {
    return 'CURHAT_SHARING';
  }
  if (/(kos|daerah|mana\s*(nih|kak|bang)|jakpus|jaksel|jakbar|jaktim|spill|dimana)/i.test(lower)) {
    return 'ASK_LOCATION';
  }
  if (/(nabung|nikah|ortu|sandwich|merantau|resign|lembur|cape|capek|survive|masa depan)/i.test(lower)) {
    return 'SOCIAL_DILEMMA';
  }
  if (isAskingAboutBot(lower)) {
    return 'BOT_ACCUSATION';
  }
  return 'GENERAL_WARGANET';
}

/**
 * Menghasilkan balasan super natural ala Kiki Rachmat (@kikipunyacerita)
 * Zero jualan, topic-adaptive, declarative only (no ?).
 */
async function generateEngagementReply(storyTitle, netizenComment, authorUsername, postContentOrOpts = '', recentReplies = []) {
  const postContent = typeof postContentOrOpts === 'string' ? postContentOrOpts : '';
  const archetype = detectCommentArchetype(netizenComment);

  let archetypeGuideline = '';
  switch (archetype) {
    case 'PRODUCT_INQUIRY':
      archetypeGuideline = 'Netizen nanya produk/link. Jawab nama barang yang relevan dan arahkan singkat ke web katalog bio jualan-gue.vercel.app (TANPA URL Shopee mentah, nada santai bukan CS).';
      break;
    case 'AFFILIATE_CRITIC':
      archetypeGuideline = 'Netizen nyindir soal jualan/promo. Balas cuek santai tanpa defensif dan tanpa promosi link apa pun.';
      break;
    case 'AUDITOR_EXPENSE':
      archetypeGuideline = 'Netizen ngitung detail pengeluaran atau kejanggalan angka. Tanggapi santai sesuai konteks postingannya.';
      break;
    case 'CURHAT_SHARING':
      archetypeGuideline = 'Netizen curhat pengalaman atau angka hidup mereka sendiri. Beri reaksi spontan yang nyambung dengan cerita mereka.';
      break;
    case 'ASK_LOCATION':
      archetypeGuideline = 'Netizen nanya konteks lokasi/daerah. Jawab singkat dan santai sesuai konteks postingan.';
      break;
    case 'SOCIAL_DILEMMA':
      archetypeGuideline = 'Netizen bahas dilema hidup/kerjaan. Beri tanggapan realistis dan empatik tanpa menggurui.';
      break;
    case 'BOT_ACCUSATION':
      archetypeGuideline = 'Netizen menduga bot. Tanggapi santai dan singkat tanpa mengaku AI/bot/fiksi.';
      break;
    default:
      archetypeGuideline = 'Tanggapi langsung poin spesifik komentar netizen dengan gaya santai sehari-hari.';
      break;
  }

  const recentBlock = Array.isArray(recentReplies) && recentReplies.length > 0
    ? `\nBALASAN TERAKHIR (DILARANG mengulang 2 kata pembuka yang sama):\n${recentReplies.slice(0, 8).map((r, i) => `${i + 1}. "${r}"`).join('\n')}`
    : '';

  const prompt = `
Kamu adalah Kiki Rachmat (@kikipunyacerita), pemilik akun Threads.
Gaya ngetik: santai, ringkas, huruf kecil, bahasa sehari-hari ("gue", "lu", "kak", "wkwk", "haha") tanpa kesan CS atau robot.

Judul/Topik Postingan: "${storyTitle}"
${postContent ? `Isi Postingan: "${postContent.slice(0, 420)}"` : ''}
Komentar Netizen (@${authorUsername}):
"${netizenComment}"

ARKETIPE: ${archetype}
PANDUAN: ${archetypeGuideline}
${recentBlock}

TUGAS: Tuliskan SATU (1) BALASAN SINGKAT (4 - 14 KATA).
ATURAN MUTLAK:
1. WAJIB nyambung dengan isi postingan & komentarnya. Jangan paksakan topik kosan/gaji jika postingannya bukan tentang itu.
2. DILARANG bertanya balik (TANPA tanda tanya "?").
3. ${archetype === 'PRODUCT_INQUIRY' ? 'Boleh menyebut katalog bio jualan-gue.vercel.app (TANPA http/https dan TANPA URL/nama toko Shopee mentah).' : 'DILARANG menyisipkan link, URL, nama toko, atau promosi produk apa pun.'}
4. DILARANG gaya CS atau mengaku AI/bot/fiksi.
5. Output HANYA kalimat balasan langsung tanpa tanda kutip. Huruf kecil santai.
`;

  const aiRes = await callFastText(prompt, { temperature: 0.7, maxTokens: 1024, timeoutMs: 10000 });
  if (aiRes && aiRes.text) {
    const reply = sanitizeReply(aiRes.text, recentReplies, { allowBioCatalog: archetype === 'PRODUCT_INQUIRY' });
    if (reply && reply.length >= 10 && reply.split(/\s+/).length >= 3) {
      return reply;
    }
  }
  return null;
}

async function fetchPostComments(mediaId, accessToken) {
  try {
    const url = `${THREADS_API_BASE}/${mediaId}/conversation?fields=id,text,timestamp,username,replied_to,is_reply_owned_by_me,hide_status`;
    const res = await fetch(url, {
      headers: { 'Authorization': `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      console.warn(`[AutoReply] HTTP ${res.status} saat fetch comments media ${mediaId}`);
      return [];
    }
    const data = await res.json();
    return data.data || [];
  } catch (e) {
    console.warn(`[AutoReply] Gagal fetch comments untuk media ${mediaId}:`, e.message);
    return [];
  }
}

let isScanningReplies = false;

/**
 * Scan postingan aktif dan balas maksimal 1 komentar terbaik per run (zero jualan, zero spam, quiet hours)
 */
async function runAutoEngagementScan(userId) {
  if (isSystemPaused()) {
    console.log('[AutoReply] Kill-switch Zura aktif (system_paused = true), skip scan.');
    return { repliedCount: 0, scannedPosts: 0, skipped: true };
  }
  if (db.isMetaCircuitBreakerActive && db.isMetaCircuitBreakerActive()) {
    console.log('[AutoReply] Meta Circuit Breaker aktif, skip scan.');
    return { repliedCount: 0, scannedPosts: 0, skipped: true };
  }
  if (!isWithinActiveHoursWib()) {
    return { repliedCount: 0, scannedPosts: 0, quietHours: true };
  }
  if (isScanningReplies) {
    console.log('[AutoReply] Scan komentar sedang berjalan di latar belakang, skip duplikasi.');
    return { repliedCount: 0, scannedPosts: 0, skipped: true };
  }

  isScanningReplies = true;

  try {
    const lastSentMs = db.getLastAutoReplyTimestamp ? db.getLastAutoReplyTimestamp() : 0;
    if (lastSentMs > 0 && (Date.now() - lastSentMs) < MIN_GAP_BETWEEN_REPLIES_MINUTES * 60 * 1000) {
      return { repliedCount: 0, scannedPosts: 0, gapCooldown: true };
    }

    const dailyCount = db.getDailyAutoReplyCount();
    if (dailyCount >= MAX_DAILY_REPLIES) {
      console.log(`[AutoReply] Kuota harian penuh (${dailyCount}/${MAX_DAILY_REPLIES}).`);
      return { repliedCount: 0, scannedPosts: 0, limitReached: true };
    }

    const token = await getActiveAccessToken();
    if (!token) {
      console.warn('[AutoReply] THREADS_ACCESS_TOKEN tidak ditemukan.');
      return { repliedCount: 0, scannedPosts: 0 };
    }

    const recentStories = db.db.prepare(`
      SELECT s.id, s.title, s.topic, s.slides_json, s.threads_media_id
      FROM stories s
      WHERE s.status = 'published'
        AND s.threads_media_id IS NOT NULL
        AND datetime(s.published_at) >= datetime('now', '-48 hours')
      ORDER BY s.published_at DESC
      LIMIT 6
    `).all();

    if (recentStories.length === 0) {
      return { repliedCount: 0, scannedPosts: 0 };
    }

    const selfUsername = (process.env.THREADS_USERNAME || 'kikipunyacerita').toLowerCase();
    const ignoredUsernames = [selfUsername, 'kikipunyacerita', 'ceritakikiii', 'kisahkomisi', 'meta.ai', 'meta', 'threads'];
    const recentReplies = db.getRecentAutoReplies ? db.getRecentAutoReplies(12) : [];
    const candidatePool = [];
    const now = Date.now();

    for (const story of recentStories) {
      const postReplyCount = db.getAutoReplyCountForMedia(story.threads_media_id);
      if (postReplyCount >= MAX_REPLIES_PER_POST) continue;

      const comments = await fetchPostComments(story.threads_media_id, token);

      for (const comment of comments) {
        if (!comment.id || !comment.username) continue;
        if (comment.hide_status === 'HIDDEN' || comment.hide_status === 'HIDED') continue;
        if (comment.is_reply_owned_by_me === true) continue;
        if (comment.replied_to?.id && String(comment.replied_to.id) !== String(story.threads_media_id)) continue;

        const author = comment.username.toLowerCase().trim();
        if (ignoredUsernames.includes(author) || author.includes('meta.ai')) continue;

        const textTrim = (comment.text || '').trim();
        if (!textTrim || /^@meta(\.ai)?\b/i.test(textTrim)) continue;

        if (db.isCommentReplied(comment.id)) continue;
        if (db.isCommentSkipped && db.isCommentSkipped(comment.id)) continue;
        if (db.hasRepliedToUserInMedia(story.threads_media_id, comment.username)) continue;
        if (db.hasRepliedToUserRecently && db.hasRepliedToUserRecently(comment.username, USER_COOLDOWN_HOURS)) continue;

        const archetype = detectCommentArchetype(textTrim);
        const isWarmBuyer = archetype === 'PRODUCT_INQUIRY';
        const commentTime = new Date(comment.timestamp).getTime();
        if (Number.isNaN(commentTime)) continue;
        const ageMinutes = (now - commentTime) / (1000 * 60);
        const minAge = isWarmBuyer ? 5 : getDeterministicMinAgeMinutes(comment.id);
        if (ageMinutes < minAge || ageMinutes > (MAX_COMMENT_AGE_HOURS * 60)) continue;

        const hasSpamUrl = /(?:https?:\/\/|www\.|\.(?:com|id|co\.id|ly|me)\/)/i.test(textTrim);
        const isWarmBuyerSafe = isWarmBuyer && !hasSpamUrl && !TOXIC_KEYWORDS.some(w => new RegExp(`\\b${w}\\b`, 'i').test(textTrim.toLowerCase())) && !PROMPT_INJECTION_KEYWORDS.some(w => textTrim.toLowerCase().includes(w)) && !PHONE_WA_RE.test(textTrim) && !SPAM_HANDLE_RE.test(String(comment.username || '').toLowerCase().replace(/^@/, ''));
        if (!isWarmBuyerSafe && !isCommentSafe(textTrim, comment.username)) {
          if (db.logSkippedComment) db.logSkippedComment({ commentId: comment.id, threadsMediaId: story.threads_media_id, authorUsername: comment.username, reason: 'unsafe_or_spam' });
          continue;
        }

        const alphaOnly = textTrim
          .replace(/[\uFE0E\uFE0F\u200D]/g, '')
          .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')
          .replace(/[^a-zA-Z0-9\s]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const words = alphaOnly ? alphaOnly.split(' ').filter(Boolean) : [];
        const minAlpha = isWarmBuyer ? 6 : 15;
        const minWords = isWarmBuyer ? 2 : 4;
        if (alphaOnly.length < minAlpha || words.length < minWords || (!isWarmBuyer && LOW_EFFORT_FILLER_RE.test(alphaOnly))) {
          if (db.logSkippedComment) db.logSkippedComment({ commentId: comment.id, threadsMediaId: story.threads_media_id, authorUsername: comment.username, reason: 'low_effort' });
          continue;
        }

        if (archetype === 'BOT_ACCUSATION') {
          if (db.logSkippedComment) db.logSkippedComment({ commentId: comment.id, threadsMediaId: story.threads_media_id, authorUsername: comment.username, reason: `ignored_${archetype.toLowerCase()}` });
          continue;
        }

        let score = 0;
        if (archetype === 'PRODUCT_INQUIRY') score += 16;
        else if (archetype === 'AUDITOR_EXPENSE') score += 15;
        else if (archetype === 'CURHAT_SHARING') score += 14;
        else if (archetype === 'SOCIAL_DILEMMA') score += 12;
        else if (archetype === 'ASK_LOCATION') score += 10;
        else score += 5;

        if (textTrim.length >= 25 && textTrim.length <= 240 && words.length >= 5) score += 6;
        if (score < 10) {
          if (db.logSkippedComment) db.logSkippedComment({ commentId: comment.id, threadsMediaId: story.threads_media_id, authorUsername: comment.username, reason: 'low_score' });
          continue;
        }

        candidatePool.push({ story, comment, archetype, score });
      }
    }

    candidatePool.sort((a, b) => b.score - a.score);
    let totalRepliedThisRun = 0;

    for (const item of candidatePool) {
      if (totalRepliedThisRun >= MAX_REPLIES_PER_RUN) break;
      if (dailyCount + totalRepliedThisRun >= MAX_DAILY_REPLIES) break;
      if (isSystemPaused() || (db.isMetaCircuitBreakerActive && db.isMetaCircuitBreakerActive())) break;

      const { story, comment, archetype, score } = item;
      console.log(`[AutoReply] Memproses komentar terpilih @${comment.username} [Arketipe: ${archetype}, Score: ${score}]: "${comment.text.substring(0, 45)}..."`);

      let postContent = story.topic || story.title;
      try {
        if (story.slides_json) {
          const parsed = JSON.parse(story.slides_json);
          if (Array.isArray(parsed) && parsed.length > 0) postContent = parsed.join('\n');
        }
      } catch (e) {}

      let replyText = null;
      const hc = require('./humanizerCritic');
      for (let attempt = 1; attempt <= 2; attempt++) {
        const draftReply = await generateEngagementReply(story.title, comment.text, comment.username, postContent, recentReplies);
        if (!draftReply) continue;

        const hcRes = await hc.critiqueAndHumanize(draftReply, recentReplies, { coldStartMode: archetype !== 'PRODUCT_INQUIRY' });
        if (hcRes && hcRes.blocked) {
          console.warn(`[AutoReply] Blocked by humanizerCritic for @${comment.username}`);
          continue;
        }
        const humanizedDraft = (hcRes && hcRes.text) ? hcRes.text : draftReply;
        const zuraApproved = await consultZuraForReply({
          postTitle: story.title,
          postContent,
          commenter: comment.username,
          commentText: comment.text,
          draftReply: humanizedDraft,
          allowBioCatalog: archetype === 'PRODUCT_INQUIRY',
          archetype
        });
        if (zuraApproved) {
          const finalClean = sanitizeReply(zuraApproved, recentReplies, { allowBioCatalog: archetype === 'PRODUCT_INQUIRY' });
          if (finalClean) {
            replyText = finalClean;
            break;
          }
        }
        console.log(`[AutoReply] 🔄 Balasan ke @${comment.username} ditolak Zura/Sanitizer (Attempt ${attempt}/2)...`);
      }

      if (!replyText) {
        if (db.logSkippedComment) db.logSkippedComment({ commentId: comment.id, threadsMediaId: story.threads_media_id, authorUsername: comment.username, reason: 'zura_or_qc_rejected' });
        continue;
      }

      try {
        console.log(`[AutoReply] Menerbitkan balasan ke @${comment.username}: "${replyText}"`);
        const replyMediaId = await publishTextPost(userId, token, replyText, comment.id);

        db.logAutoReply({
          threadsMediaId: story.threads_media_id,
          commentId: comment.id,
          authorUsername: comment.username,
          commentText: comment.text,
          replyText,
          replyMediaId
        });

        totalRepliedThisRun++;
        console.log(`[AutoReply] Sukses membalas komentar #${comment.id} (Reply ID: ${replyMediaId})`);
      } catch (err) {
        console.error(`[AutoReply] Gagal membalas komentar #${comment.id}:`, err.message);
        if (err.metaCode || String(err.message).includes('CircuitBreaker')) break;
      }
    }

    return {
      repliedCount: totalRepliedThisRun,
      scannedPosts: recentStories.length
    };
  } finally {
    isScanningReplies = false;
  }
}

module.exports = {
  runAutoEngagementScan,
  isCommentSafe,
  isAskingAboutBot,
  generateEngagementReply,
  sanitizeReply,
  detectCommentArchetype,
  isWithinActiveHoursWib
};
