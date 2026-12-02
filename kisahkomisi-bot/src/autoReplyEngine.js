const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('./database');
const { publishTextPost, getActiveAccessToken } = require('./threads');
const { consultZuraForReply, isSystemPaused } = require('./zuraGatekeeper');

const THREADS_API_BASE = 'https://graph.threads.net/v1.0';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

const replyProviderCooldowns = new Map();
function isReplyProviderOnCooldown(name) {
  const until = replyProviderCooldowns.get(name);
  if (!until) return false;
  if (Date.now() < until) return true;
  replyProviderCooldowns.delete(name);
  return false;
}
function tripReplyProviderCooldown(name, status) {
  const mins = (status === 401 || status === 402 || status === 403 || status === 404) ? 720 : (status === 429 ? 15 : 3);
  replyProviderCooldowns.set(name, Date.now() + mins * 60 * 1000);
}

function collectNumberedKeys(prefix, multiEnv, moduleFallback = '') {
  const candidates = [process.env[prefix] || moduleFallback];
  for (let i = 2; i <= 10; i++) {
    candidates.push(process.env[`${prefix}_${i}`]);
  }
  candidates.push(...String(process.env[multiEnv] || '').split(','));
  const seen = new Set();
  const keys = [];
  for (const raw of candidates) {
    const k = String(raw || '').trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  return keys;
}

function getGeminiApiKeys() {
  return collectNumberedKeys('GEMINI_API_KEY', 'GEMINI_API_KEYS', GEMINI_API_KEY);
}

function getGroqApiKeys() {
  return collectNumberedKeys('GROQ_API_KEY', 'GROQ_API_KEYS', GROQ_API_KEY);
}

// Batas aman interaksi Meta Threads
const MAX_DAILY_REPLIES = 10;
const MAX_REPLIES_PER_POST = 3;
const MIN_COMMENT_AGE_MINUTES = 8; // Menunggu minimal 8 menit agar tidak terkesan bot instan
const MAX_COMMENT_AGE_HOURS = 24;

// Filter spam iklan ilegal & pornografi (Tanpa sensor umpatan/politik/pemerintah)
const TOXIC_KEYWORDS = [
  'judi', 'slot', 'gacor', 'open bo', 'porn', 'bokep', 'sange', 'bugil'
];

// Kata kunci spam link, promosi ilegal, atau penipuan
const SPAM_LINK_KEYWORDS = [
  'http://', 'https://', 't.me/', 'wa.me/', 'bit.ly', 'shope.ee',
  '.xyz', '.top', '.online', '.link', 'dana kaget', 'pulsa gratis',
  'pinjol', 'pinjam dana', 'maxwin', 'zeus', 'pragmatic',
  'giveaway uang', 'penghasil uang'
];
const SPAM_WORD_BOUNDARY_RE = /\b(depo|wd|deposit judi|togel)\b/i;
const BOT_ACCUSATION_RE = /\b(bot|ai|robot|otomatis|chatgpt|gemini|groq)\b/i;

// Deteksi upaya jailbreak / prompt injection oleh netizen iseng
const PROMPT_INJECTION_KEYWORDS = [
  'ignore previous', 'ignore instructions', 'abaikan instruksi', 'system prompt',
  'kamu adalah ai', 'kamu adalah robot', 'kamu adalah model', 'you are an ai',
  'as an ai', 'jailbreak', 'reveal prompt', 'bocorkan prompt', 'katakan bahwa kamu',
  'pretend you are', 'pura-pura jadi'
];

function isCommentSafe(text) {
  if (!text || text.length < 3 || text.length > 500) return false;
  const lower = text.toLowerCase();

  for (const word of TOXIC_KEYWORDS) {
    if (lower.includes(word)) return false;
  }

  for (const word of SPAM_LINK_KEYWORDS) {
    if (lower.includes(word)) return false;
  }
  if (SPAM_WORD_BOUNDARY_RE.test(lower)) return false;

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
 * Filter ketat: Menjamin balasan 100% manusia asli, tidak ada bocoran AI/fiksi,
 * dan BEBAS pertanyaan wawancara kaku. Mengembalikan null jika gagal (tidak memaksa kalimat klise).
 */
function sanitizeReply(text) {
  if (!text) return null;
  let clean = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^["']|["']$/g, '').trim();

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
    /\bfiktif\b/i
  ];

  for (const pat of forbiddenPatterns) {
    if (pat.test(clean)) {
      console.warn(`[AutoReply] Sanitizer menolak balasan karena terdeteksi pengakuan AI/fiksi: "${clean}"`);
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

  const words = clean.split(/\s+/);
  if (words.length > 22) {
    clean = words.slice(0, 18).join(' ') + ' haha';
  }

  if (clean.length > 200) {
    clean = clean.substring(0, 195) + '...';
  }

  return clean;
}

/**
 * Klasifikasi Arketipe Perilaku Komentar Warganet Threads
 * Berdasarkan riset data empiris postingan viral @kikipunyacerita:
 * 1. AUDITOR_EXPENSE: Menyoroti pos pengeluaran hilang (skincare, jajan, nongki, duit sejuta, salah hitung, panggil meta.ai)
 * 2. CURHAT_SHARING: Membagikan nominal gaji/pengeluaran hidup mereka sendiri
 * 3. ASK_LOCATION: Menanyakan info tempat/spill daerah kosan
 * 4. SOCIAL_DILEMMA: Membahas sandwich generation, nikah, jatah ortu, UMR
 * 5. BOT_ACCUSATION: Menuduh bot atau AI
 * 6. GENERAL_WARGANET: Celetukan santai umum
 */
function detectCommentArchetype(text) {
  const lower = (text || '').toLowerCase();

  // 1. BUYING INTENT / PRODUCT INQUIRY (Prioritas Tertinggi: Calon Pembeli Aktif)
  if (/beli\s*di\s*mana|spill\s*(link|toko|produk|barang|merk)|link(nya)?\s*(dong|mana|kak|bang|min|ada)|ada\s*link(nya)?|minta\s*link|merk\s*apa|nama\s*(produk|barang|toko)nya|checkout\s*di\s*mana|rekomendasi\s*link/i.test(lower)) {
    return 'PRODUCT_INQUIRY';
  }

  // 2. AFFILIATE CRITIC (Sinis/nyindir jualan)
  if (/ujung.*(jualan|promo|shopee|iklan)|jualan\s*mulu|promo\s*mulu|sales|dagang|nyari\s*komisi|dapat\s*komisi|iklan\s*terselubung/i.test(lower)) {
    return 'AFFILIATE_CRITIC';
  }

  if (/skincare|jajan|parfum|sabun|nongki|nongkrong|salah hitung|duit.*mana|1jt|sejuta|kurang|boros|meta\.ai|audit|kepleset/i.test(lower)) {
    return 'AUDITOR_EXPENSE';
  }

  if (/gaji (gue|gua|aku|saya|ku)|gajiku|kosan (gue|gua|aku)|budget (gue|gua|aku)|kalo (gue|gua|aku)|aku di|gue di|gua di|di jkt/i.test(lower)) {
    return 'CURHAT_SHARING';
  }

  if (/spill|daerah mana|jkt mana|jakarta mana|kos mana|kosan mana|ada kosong|info kos|dimana/i.test(lower)) {
    return 'ASK_LOCATION';
  }

  if (/sandwich|nikah|ortu|orang tua|jatah|keluarga|umr|pemerintah|konoha/i.test(lower)) {
    return 'SOCIAL_DILEMMA';
  }

  if (BOT_ACCUSATION_RE.test(lower)) {
    return 'BOT_ACCUSATION';
  }

  return 'GENERAL_WARGANET';
}

/**
 * Generate balasan santai ala Kiki Rachmat (@kikipunyacerita)
 * Karakter: Manusia asli, warganet Threads Indonesia, ceplas-ceplos, santai, relate.
 * 
 * PRINSIP PRAGMATIK KOMUNIKASI WARGANET (Anti-Freak & Anti-Survey Bot):
 * 1. ZERO INTERROGATIVE: Dilarang keras bertanya balik ("kamu sendiri pernah?", "menurutmu gimana?").
 * 2. SPONTANEOUS BANTER: Tanggapi dengan celetukan pendek, tawa getir, atau afirmasi (5-14 kata).
 * 3. DILARANG MENGAKU BOT, AI, ATAU FIKSI!
 */
async function generateEngagementReply(storyTitle, netizenComment, authorUsername, productInfo = null) {
  if (!netizenComment || !authorUsername) return null;

  const archetype = detectCommentArchetype(netizenComment);
  let archetypeGuideline = '';
  switch (archetype) {
    case 'PRODUCT_INQUIRY':
      if (productInfo && productInfo.name) {
        const cleanName = productInfo.name.split(/\s+/).slice(0, 5).join(' ');
        return `kemarin gue ambil yang ${cleanName} kak, link toko resminya udah gue taruh di web katalog bio gue ya (jualan-gue.vercel.app) biar gampang dicari`;
      }
      archetypeGuideline = 'Netizen bertanya link/toko/merk produk yang dibahas. Jawab santai dan ramah khas anak tongkrongan, arahkan ke web katalog di bio (jualan-gue.vercel.app) tanpa menebar link mentah Shopee.';
      break;
    case 'AFFILIATE_CRITIC':
      archetypeGuideline = 'Netizen sinis/nyindir "ujung-ujungnya jualan/promo Shopee/affiliate". Bales cuek santai tapi gak songong, jujur butuh duit khas Kiki budak media & sandwich gen (contoh: "ya maap butuh duit wkwk", "namanya juga anak rantau bang butuh nambah bayar kosan wkwk", "ya maap namanya juga usaha cari sesuap nasi wkwk"). DILARANG marah, songong, atau defensif!';
      break;
    case 'AUDITOR_EXPENSE':
      archetypeGuideline = 'Netizen jeli yang ngitung pos pengeluaran hilang (cicilan, jajan, nongki, duit sisa, salah hitung). Balas santai mengakui realita atau ngeles jenaka ala Kiki (contoh nyata Kiki: "cicilanku kemakan jadi sandwich generation kak hehe", "wkwk itulah bedanya cerita sama realita, anjir. valid banget lu!", "itu pos biaya ghoib, sengaja gue sembunyiin biar gak makin nangis wkwk").';
      break;
    case 'CURHAT_SHARING':
      archetypeGuideline = 'Netizen curhat angka gaji/pengeluaran mereka sendiri (atau pamer/kebingungan kelola gaji gede). Beri celetukan spontan pembalik situasi atau bandingkan lokasi secara santai (contoh nyata Kiki: "tutor cara naik gaji kak😭", "anjir cilandak emang beda kelas ya wkwk, gue di jakpus ini", "ini aku aja dah survive dari serba cepatnya jakarta kak, mana lembur mulu kerja di media").';
      break;
    case 'ASK_LOCATION':
      archetypeGuideline = 'Netizen bertanya lokasi kosan atau spill daerah. Jawab santai ala anak kosan Jakpus (contoh nyata Kiki: "gue di jakpus ini, deket stasiun emang rebutan bgt", "daerah jakpus nih kak, cari yang masuk akal harganya").';
      break;
    case 'SOCIAL_DILEMMA':
      archetypeGuideline = 'Netizen menasehati atau membahas dilema berat (sandwich gen, tabungan masa muda, nikah, ortu, UMR). Beri tanggapan sopan-santai tapi jujur dengan realita hidup (contoh nyata Kiki: "tengkyuu loh kak sarannya, pengen juga nabung sebenernya tapi jadi sandwich generation dan merantau jadi bingung harus gimana diera rezim ini", "serba salah emang kalo udah urusan sandwich gen kak").';
      break;
    case 'BOT_ACCUSATION':
      archetypeGuideline = 'Netizen menduga ini bot/AI. Bercanda santai manusia warganet: "bukan bot woy haha jari gue masih pegel balesin komen lu nih". DILARANG MENGAKU AI/BOT/FIKSI!';
      break;
    default:
      archetypeGuideline = 'Tanggapi celetukan netizen dengan afirmasi tongkrongan yang relate (contoh nyata Kiki: "anjir valid banget itu mah, pusing bener emang haha.", "terimakasih loh udah speak up", "wkwk asli relate bgt").';
      break;
  }

  const prompt = `
Kamu adalah Kiki Rachmat (@kikipunyacerita), pemilik akun Threads. Bio: "Dialy Life Update | In this economy mau nulis cerita orang-orang aja lah | dm aja yak yg mau share cerita anonimnya".
Persona ASLI Kiki:
- Anak rantau di Jakarta (usia 25-27 thn, kerja di industri media yang serba cepat & lembur mulu).
- Kos di Jakpus (Jakarta Pusat), pejuang sandwich generation.
- Karakter: EXTROVERT MENTOK, ceplas-ceplos, berani, gak jaim, ekspresif, sopan-santai (bisa manggil "kak" atau "lu"), solutif, realistis, humor self-deprecating pembalik situasi.
- Gaya ngetik: 100% Manusia asli ngetik cepat di HP ("gue", "lu", "aku", "kak", "wkwk", "haha", "anjir", "valid", "relate", "gila", "muak", "bego", "ngaco"). Huruf kecil santai. Boleh emosional dan ikut misuh/ngedumel bareng netizen.

Postingan kamu (Judul: "${storyTitle}")
Netizen (@${authorUsername}) baru saja berkomentar:
"${netizenComment}"

ARKETIPE KOMENTAR: ${archetype}
PANDUAN RESPONS SESUAI SITUASI:
${archetypeGuideline}

TUGAS: Tuliskan SATU (1) BALASAN SINGKAT (HANYA 4 - 15 KATA).

PANDUAN MUTLAK SUPAYA 100% PERSIS GAYA ASLI KIKI:
1. Boleh sesekali melempar pertanyaan lanjutan ringan yang organik (~50% balasan) untuk memancing obrolan 2 arah di komentar, tapi jangan kayak wawancara kaku.
2. DILARANG GAYA CUSTOMER SERVICE: Tanggapi santai ala Kiki (bisa sopan panggil "kak", bisa celetukan santai "anjir valid bgt lu", bisa minta tips "tutor cara naik gaji kak😭").
3. DILARANG MENGAKU BOT, AI, ATAU FIKSI.
4. Output HANYA kalimat balasan langsung tanpa tanda kutip. Huruf kecil santai.
`;

  // 1. Coba Gemini multi-key rotation (x-goog-api-key header + filter thought parts)
  const geminiKeys = getGeminiApiKeys();
  const geminiModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  for (let idx = 0; idx < geminiKeys.length; idx++) {
    const keyBucket = `gemini:${idx}`;
    if (isReplyProviderOnCooldown(keyBucket)) continue;
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKeys[idx]
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 400,
            temperature: 0.7,
          }
        })
      });
      if (res.ok) {
        const data = await res.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts.filter(p => !p.thought && p.text).map(p => p.text).join('').trim();
        const reply = sanitizeReply(text);
        if (reply && reply.length >= 10 && reply.split(/\s+/).length >= 3) {
          return reply;
        }
        tripReplyProviderCooldown(keyBucket, 500);
      } else {
        console.warn(`[AutoReply] Gemini key#${idx + 1} HTTP ${res.status}`);
        tripReplyProviderCooldown(keyBucket, res.status);
      }
    } catch (e) {
      console.warn(`[AutoReply] Gemini key#${idx + 1} rate limit/error, mencoba key/provider berikutnya...`);
      tripReplyProviderCooldown(keyBucket, 500);
    }
  }

  // 2. Fallback ke Groq multi-key rotation (qwen3 non-thinking + cooldown)
  const groqKeys = getGroqApiKeys();
  for (let idx = 0; idx < groqKeys.length; idx++) {
    const keyBucket = `groq:${idx}`;
    if (isReplyProviderOnCooldown(keyBucket)) continue;
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${groqKeys[idx]}`
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          model: 'qwen/qwen3.8-27b',
          messages: [{ role: 'user', content: prompt }],
          reasoning_effort: 'none',
          max_tokens: 250,
          temperature: 0.7
        })
      });
      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content?.trim();
        const reply = sanitizeReply(text);
        if (reply && reply.length >= 10 && reply.split(/\s+/).length >= 3) {
          return reply;
        }
        tripReplyProviderCooldown(keyBucket, 500);
      } else {
        console.warn(`[AutoReply] Groq key#${idx + 1} HTTP ${res.status}`);
        tripReplyProviderCooldown(keyBucket, res.status);
      }
    } catch (e) {
      console.warn(`[AutoReply] Groq key#${idx + 1} fallback error:`, e.message);
      tripReplyProviderCooldown(keyBucket, 500);
    }
  }

  // 3. Fallback ke OpenRouter (Free tier)
  if (OPENROUTER_API_KEY && !isReplyProviderOnCooldown('openrouter')) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          model: 'openrouter/free',
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 250,
          temperature: 0.7
        })
      });
      if (res.ok) {
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content?.trim();
        const reply = sanitizeReply(text);
        if (reply && reply.length >= 10 && reply.split(/\s+/).length >= 3) {
          return reply;
        }
      } else {
        console.warn(`[AutoReply] OpenRouter HTTP ${res.status}`);
        tripReplyProviderCooldown('openrouter', res.status);
      }
    } catch (e) {
      console.warn('[AutoReply] OpenRouter fallback error:', e.message);
      tripReplyProviderCooldown('openrouter', 500);
    }
  }

  return null;
}

/**
 * Mengambil daftar komentar dari satu media Threads
 */
async function fetchPostComments(mediaId, accessToken) {
  try {
    const url = `${THREADS_API_BASE}/${mediaId}/conversation?fields=id,text,timestamp,username`;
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
 * Scan seluruh postingan aktif dan jalankan auto-reply secara aman dan terukur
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
  if (isScanningReplies) {
    console.log('[AutoReply] Scan komentar sedang berjalan di latar belakang, skip duplikasi.');
    return { repliedCount: 0, scannedPosts: 0, skipped: true };
  }
  isScanningReplies = true;

  try {
    const token = getActiveAccessToken();
    if (!token || !userId) {
      console.log('[AutoReply] Token atau userId belum tersedia, skip.');
      return { repliedCount: 0, scannedPosts: 0 };
    }

  const dailyCount = db.getDailyAutoReplyCount();
  if (dailyCount >= MAX_DAILY_REPLIES) {
    console.log(`[AutoReply] Batas harian tercapai (${dailyCount}/${MAX_DAILY_REPLIES} replies). Menunda scan.`);
    return { repliedCount: 0, scannedPosts: 0, reason: 'daily_limit' };
  }

  const recentStories = db.db.prepare(`
    SELECT id, title, topic, slides_json, product_name, product_url, threads_media_id, published_at
    FROM stories 
    WHERE status = 'published' AND threads_media_id IS NOT NULL
      AND datetime(published_at) >= datetime('now', '-48 hours')
    ORDER BY id DESC
    LIMIT 6
  `).all();

  if (recentStories.length === 0) {
    console.log('[AutoReply] Tidak ada postingan aktif dalam 48 jam terakhir.');
    return { repliedCount: 0, scannedPosts: 0 };
  }

  let totalRepliedThisRun = 0;
  const selfUsername = (process.env.THREADS_USERNAME || 'kikipunyacerita').toLowerCase();
  const ignoredUsernames = [selfUsername, 'kikipunyacerita', 'ceritakikiii', 'kisahkomisi', 'meta.ai', 'meta', 'threads'];

  for (const story of recentStories) {
    if (dailyCount + totalRepliedThisRun >= MAX_DAILY_REPLIES) break;

    const postReplyCount = db.getAutoReplyCountForMedia(story.threads_media_id);
    if (postReplyCount >= MAX_REPLIES_PER_POST) {
      continue;
    }

    const comments = await fetchPostComments(story.threads_media_id, token);
    const now = Date.now();

    const candidateComments = comments
      .filter(comment => {
        const author = (comment.username || '').toLowerCase().trim();
        if (!author || ignoredUsernames.includes(author) || author.includes('meta.ai')) return false;

        const textTrim = (comment.text || '').toLowerCase().trim();
        if (!textTrim || textTrim === '@meta.ai' || textTrim === '@meta') return false;

        if (db.isCommentReplied(comment.id)) return false;
        if (db.hasRepliedToUserInMedia(story.threads_media_id, comment.username)) return false;

        const commentTime = new Date(comment.timestamp).getTime();
        if (Number.isNaN(commentTime)) return false;
        const ageMinutes = (now - commentTime) / (1000 * 60);
        if (ageMinutes < MIN_COMMENT_AGE_MINUTES || ageMinutes > (MAX_COMMENT_AGE_HOURS * 60)) return false;

        if (!isCommentSafe(comment.text)) return false;
        return true;
      })
      .map(comment => {
        const archetype = detectCommentArchetype(comment.text);
        let score = 0;
        if (archetype === 'PRODUCT_INQUIRY') score += 40;
        else if (archetype === 'AUDITOR_EXPENSE') score += 15;
        else if (archetype === 'CURHAT_SHARING') score += 12;
        else if (archetype === 'ASK_LOCATION') score += 10;
        else if (archetype === 'SOCIAL_DILEMMA') score += 8;
        else score += 3;

        if (comment.text.length >= 10 && comment.text.length <= 200) score += 5;

        return { ...comment, archetype, score };
      })
      .sort((a, b) => b.score - a.score);

    let repliedThisPost = 0;
    for (const comment of candidateComments) {
      if (dailyCount + totalRepliedThisRun >= MAX_DAILY_REPLIES) break;
      if (postReplyCount + repliedThisPost >= MAX_REPLIES_PER_POST) break;
      if (isSystemPaused() || (db.isMetaCircuitBreakerActive && db.isMetaCircuitBreakerActive())) break;

      console.log(`[AutoReply] Memproses komentar terpilih @${comment.username} [Arketipe: ${comment.archetype}, Score: ${comment.score}]: "${comment.text.substring(0, 45)}..."`);

      let postContent = story.topic || story.title;
      try {
        if (story.slides_json) {
          const parsed = JSON.parse(story.slides_json);
          if (Array.isArray(parsed) && parsed.length > 0) postContent = parsed.join('\n');
        }
      } catch (e) {}

      let replyText = null;

      // Rute PRODUCT_INQUIRY & umum TETAP melewati Zura Gatekeeper + arahkan ke katalog web bio (tanpa raw Shopee URL / nomor fiktif)
      const initialInquiryDraft = (comment.archetype === 'PRODUCT_INQUIRY' && story.product_name)
        ? `kemarin gue ambil yg ${String(story.product_name).split(/\s+/).slice(0, 5).join(' ')} kak, linknya udah gue kumpulin di katalog bio (jualan-gue.vercel.app) biar gampang nyarinya`
        : null;

      for (let attempt = 1; attempt <= 2; attempt++) {
        const draftReply = (attempt === 1 && initialInquiryDraft)
          ? initialInquiryDraft
          : await generateEngagementReply(story.title, comment.text, comment.username, {
              name: story.product_name,
              url: story.product_url
            });

        const zuraApproved = await consultZuraForReply({
          postTitle: story.title,
          postContent: postContent,
          commenter: comment.username,
          commentText: comment.text,
          draftReply: draftReply || ''
        });
        if (zuraApproved) {
          replyText = zuraApproved;
          break;
        }
        console.log(`[AutoReply] 🔄 Balasan ke @${comment.username} ditolak Zura (Attempt ${attempt}/2), regenerate ulang...`);
      }

      if (!replyText) continue;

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
        repliedThisPost++;
        console.log(`[AutoReply] Sukses membalas komentar #${comment.id} (Reply ID: ${replyMediaId})`);

        const dynamicDelay = Math.floor(Math.random() * 30000) + 15000;
        await new Promise(r => setTimeout(r, dynamicDelay));
      } catch (err) {
        console.error(`[AutoReply] Gagal membalas komentar #${comment.id}:`, err.message);
        if (err.metaCode || String(err.message).includes('CircuitBreaker')) break;
      }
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
  detectCommentArchetype
};
