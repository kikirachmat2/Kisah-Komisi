const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const db = require('./database');
const { generateStory, getAutoTopicTag, appendSubId, cleanProductName } = require('./aiStory');
const { scanThreadsViralTrends } = require('./socialRadar');

/**
 * Membaca konfigurasi adaptif Zura (`zura_adaptive_config.json`) secara real-time (Hot-Reload)
 * Jika insight turun, Zura otomatis mengubah persona_takeout_active, format, dan prompt directives di file JSON ini.
 */
function loadZuraAdaptiveConfig() {
  const candidates = [
    process.env.ZURA_ADAPTIVE_CONFIG_PATH,
    '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
    path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
    path.join(__dirname, '../data/zura_adaptive_config.json')
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      }
    } catch (e) {}
  }
  return null;
}

function getZuraPersonaDirective() {
  const cfg = loadZuraAdaptiveConfig();
  const sec = cfg?.second_account;
  const extraRules = Array.isArray(sec?.dynamic_prompt_directives) && sec.dynamic_prompt_directives.length > 0
    ? '\nATURAN ADAPTIF ZURA:\n' + sec.dynamic_prompt_directives.map((r, i) => `${i + 1}. ${r}`).join('\n')
    : '';
  const basePersona = sec?.persona_directive
    || 'Kamu adalah warganet aktif Indonesia (@kikipunyacerita) yang tajam, realistis, dan bebas membahas topik viral apa saja demi memancing diskusi tertinggi.';
  return `${basePersona}${extraRules}`;
}

function getHumanStyleExemplarsBlock() {
  const cfg = loadZuraAdaptiveConfig();
  const exemplars = cfg?.second_account?.human_style_exemplars;
  if (!Array.isArray(exemplars) || exemplars.length === 0) return '';
  const lines = exemplars.slice(0, 4).map((ex) => {
    const views = Number(ex.actual_views || ex.estimated_views || 0).toLocaleString('id-ID');
    return `- (~${views} views, ${ex.likes || 0} likes, ${ex.replies || 0} replies): "${String(ex.text || '').slice(0, 180)}"`;
  });
  return `\nCONTOH RITME TULISAN VIRAL MANUSIA THREADS INDONESIA (TIRU GAYA NGOBROLNYA, BUKAN FORMAT KAKU BOT):\n${lines.join('\n')}\n`;
}

/**
 * Trojan Horse Monetization Helper:
 * Menyiapkan metadata produk Shopee kontekstual untuk postingan viral 1-slide (financial_breakdown, hot_take, menfess_spill).
 * Slide 1 tetap 100% BEBAS LINK agar algoritma Meta Threads mendistribusikan ke For You (20rb-73rb views),
 * sementara product_name & product_url disimpan di DB untuk ditembakkan oleh Thread Bumper ("Add to thread" Slide 2) saat views naik!
 */
function curateContextualProductMetadata(contextText = '', formatTag = 'viral') {
  try {
    const lower = String(contextText || '').toLowerCase();
    let preferredCategories = ['Kantor', 'Kerja', 'Kosan', 'Rekomendasi'];
    if (/kopi|jajan|makan|warteg|minum|tumbler|bekal|boncos/i.test(lower)) {
      preferredCategories = ['Botol', 'Tumbler', 'Dapur', 'Kosan', 'Rekomendasi'];
    } else if (/listrik|ac|gerah|panas|kamar|kos|tidur/i.test(lower)) {
      preferredCategories = ['Kosan', 'Elektronik', 'Kamar', 'Rekomendasi'];
    } else if (/laptop|kerja|lembur|coding|mata|meja|wfh|remote|kantor/i.test(lower)) {
      preferredCategories = ['Kerja', 'Kantor', 'Elektronik', 'Meja', 'Rekomendasi'];
    } else if (/krl|commute|stasiun|ojol|hujan|baterai|charger/i.test(lower)) {
      preferredCategories = ['Elektronik', 'Gadget', 'Tas', 'Rekomendasi'];
    }

    const prod = db.getRandomProduct ? db.getRandomProduct(preferredCategories) : null;
    if (!prod || !prod.affiliate_url) {
      return { product_name: null, product_url: null };
    }

    const trackedUrl = appendSubId
      ? appendSubId(prod.affiliate_url, {
          sub_id1: 'threads_ceritakiki',
          sub_id2: formatTag,
          sub_id3: `prod_${prod.id || 0}`
        })
      : prod.affiliate_url;

    const cleanName = cleanProductName ? cleanProductName(prod.name) : prod.name;
    return {
      product_name: cleanName,
      product_url: trackedUrl
    };
  } catch (e) {
    return { product_name: null, product_url: null };
  }
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

// Kategori format konten
const FORMAT_TYPES = {
  WAVE_NATIVE: 'wave_native',
  STORY_AFFILIATE: 'story_affiliate',
  HOT_TAKE: 'hot_take',
  MENFESS_SPILL: 'menfess_spill',
  FINANCIAL_BREAKDOWN: 'financial_breakdown',
  RECEH_DAILY: 'receh_daily',
  RANDOM_HOBBIES: 'random_hobbies',
  SERIALIZED_STORY: 'serialized_story',
  SINGLE_LIFE_UPDATE: 'single_life_update',
  ANONYMOUS_CURHAT_STORY: 'anonymous_curhat_story'
};

// Bank tema Menfess Spill (Crowdsourcing reply bait - Obrolan Komunitas)
const MENFESS_SPILL_THEMES = [
  'Kelakuan paling di luar nalar dari mantan teman sekamar kosan',
  'Aturan gak tertulis di kantor yang kalau dilanggar bakal dijauhin satu divisi',
  'Pengalaman barang atau makanan di kulkas kantor/kosan raib tanpa jejak',
  'Momen disuruh ngerjain tugas di luar jobdesk oleh atasan tapi pas sukses gak dimention',
  'Hal paling zonk pas kencan pertama pas giliran split bill makanan',
  'Kelakuan rekan kerja satu tim yang hobi lempar revisian pas udah jam 5 sore',
  'Alasan paling gak masuk akal pas atasan nolak pengajuan cuti tahunan',
  'Momen dititipin oleh-oleh pas liburan sama temen kantor tapi duitnya gak pernah diganti',
  'Pengalaman diajak temen lama reuni taunya diprospek jualan asuransi atau MLM',
  'Kelakuan tetangga komplek/kontrakan paling bikin ngelus dada soal parkir mobil',
  'Hari ini di kantor atau kerjaan lu ada drama apa lagi? Drop ceritanya di reply',
  'Sebutin 1 pengeluaran paling boncos minggu ini yang sebenernya gak penting tapi tetep lu beli',
  'Momen paling bikin lu pengen langsung logout laptop dan pura-pura amnesia pas jam kerja',
  'Sebutin 1 kebohongan paling sering lu ucapin ke atasan pas lagi WFH atau izin kerja',
  'Rekor lembur paling gak masuk akal yang pernah lu jalanin demi gaji yang gak seberapa',
  'Hal paling bikin ilfil pas pertama kali main ke kosan atau rumah gebetan',
  'Kelakuan teman yang kalau diajak patungan kado selalu ngilang pas ditagih transfer',
  'Momen sadar kalau circle pertemanan lu ternyata isinya cuma saling manfaatin doang',
  'Pengalaman dikasih janji manis promosi jabatan tapi ujungnya cuma nambah beban kerja',
  'Hal paling absurd yang pernah dilarang sama ibu kos dengan alasan gak masuk akal',
  'Momen ditanya kapan nikah sama saudara yang rumah tangganya sendiri berantakan',
  'Sebutin 1 barang di kamar kos lu yang dibeli karena lapar mata tapi sekarang jadi pajangan doang',
  'Pengalaman dighosting klien freelance padahal revisian udah kelar 3 ronde'
];

// Bank tema Hal Receh Sehari-hari (Absurditas & Kerecehan Urban)
const RECEH_DAILY_THEMES = [
  'Drama ditarik parkir 2 ribu pas cuma beli permen di minimarket tanpa karcis',
  'Shower kosan mendadak mati pas kepala udah berbusa sampo',
  'Headset mati sebelah pas naik KRL jam pulang kerja di stasiun Manggarai',
  'Sandal jepit putus pas lagi nyebrang jalan protokol Sudirman-Kuningan',
  'Laptop freeze pas revisi dokumen seharian belum sempat di-save',
  'Charger laptop ketinggalan di kosan padahal baterai sisa 11 persen pas meeting',
  'Momen pasrah pesen ojol motor pas mendadak hujan badai tanpa jas hujan cadangan',
  'Beli kopi estetik 45 ribu tanpa mikir tapi ongkir makanan 10 ribu dipikirin 20 menit',
  'Ketiduran di KRL stasiun akhir kelewatan pas bangun udah di Depok jam 11 malam',
  'Niat hemat bawa bekal kantor pas dibuka kuahnya tumpah membanjiri totebag laptop',
  'Tutup botol tumbler kurang rapet di ransel bikin dokumen penting basah kuyup',
  'Lampu kamar mandi kos putus pas malam hari terpaksa mandi pakai senter HP',
  'Salah masuk lift gedung kantor pas jam sibuk malah kebawa ke lantai basemen parkiran',
  'Beli barang diskon di ecommerce pas nyampe ukuran aslinya sekecil gantungan kunci'
];

// Bank tema Hobi Random & Adulting Dilemmas
const RANDOM_HOBBIES_THEMES = [
  'FOMO main padel atau running GBK beli jersey 2 juta larinya cuma 400 meter',
  'Tiba-tiba pengen melihara tanaman hias monstera estetik seminggu kemudian layu',
  'Ritual nyeduh kopi V60 pake timbangan digital 20 menit tiap pagi padahal telat finger print',
  'Ngerakit lego atau gundam di umur 26 tahun demi nyembuhin inner child tapi boncos',
  'Thrift shop pasar senen niat hemat dapet baju vintage bau apek dan ongkos cuci lebih mahal',
  'Beli buku self-improvement di pameran tebal 400 halaman yang dibaca cuma bab 1 doang',
  'Mendadak daftar gym tahunan bayar 4 juta cuma datang 2 kali pas foto cermin pertama',
  'Beli perlengkapan baking kue lengkap pas dicoba kuenya gosong dan bantat total',
  'FOMO main keyboard mekanik custom ganti switch 3 kali ujungnya cuma buat ngetik chat Slack',
  'Beli sepeda lipat niat gowes b2w ke kantor seminggu kemudian berdebu di pojokan kamar kos'
];

// Bank tema Cerita Berseri (Obrolan Sana-Sini Multi-Slide)
const SERIALIZED_STORY_THEMES = [
  'Denger dari obrolan sana-sini soal audit dadakan divisi sebelah yang bikin manajer panik',
  'Obrolan warung kopi soal temen satu kosan yang paketnya numpuk tapi gak pernah keluar kamar',
  'Cerita dari obrolan kantor soal rekan kerja yang mendadak resign tanpa pamit pas dapet proyek gede',
  'Denger obrolan tongkrongan soal drama pembagian warisan keluarga yang awalnya adem ayem',
  'Dapet cerita dari obrolan warkop soal anak magang yang berani marahin direktur pas salah kirim email',
  'Cerita dari tongkrongan anak kos soal tetangga sebelah yang tiap malam berisik live jualan baju',
  'Denger obrolan pantry soal karyawan senior yang diam-diam buka usaha saingan pakai database kantor',
  'Obrolan kawan perantauan soal dilema mertua yang maksa ikut pindah ke rumah kontrakan sempit'
];

// Bank tema Financial Breakdown (In this economy reality check - Variasi Lengkap & Dibatasi)
const FINANCIAL_THEMES = [
  'Realitas gaji fresh grad UMR vs biaya kos sepetak, makan warteg, dan KRL',
  'Breakdown biaya hidup staff 2 tahun di Jakarta: sandwich gen kirim ortu vs tabungan darurat',
  'Simulasi cash flow anak agensi SCBD: lembur marathon, coffee run harian, dan reimburse nombok',
  'Pengeluaran riil remote / tech worker: biaya listrik AC 24 jam, wifi kenceng, dan sewa kosan',
  'Simulasi biaya pasangan muda baru nikah sewa kontrakan vs target nabung DP rumah',
  'Realitas gaji dua digit di Jakarta: potongan PPh 21, BPJS, dan ilusi gaya hidup naik kelas',
  'Biaya komuter harian Bintaro - Sudirman vs pengeluaran makan siang kantor',
  'Simulasi belanja bulanan & dana darurat gaji 7 jutaan di tengah inflasi harga bahan pokok'
];

// Bank tema Hot Takes Sarkasme (Anak Muda Corporate Jaksel & Realitas Warganet)
const HOT_TAKE_THEMES = [
  'Orang yang hobi bales chat kerjaan pas weekend itu bukan loyal tapi gak punya kehidupan pribadi',
  'Normalisasi gak ikut patungan kado nikahan teman kantor yang gak pernah nyapa di pantry',
  'Pekerja loyal 4 tahun gajinya kalah sama karyawan baru yang jago nego pas interview',
  'Istilah loyalitas perusahaan itu cuma dongeng HRD pas giliran efisiensi karyawan',
  'Makin dewasa lingkaran pertemanan mengecil bukan karena sombong tapi sama-sama capek dan gak ada bandwidth',
  'Kerja lembur tiap hari bukan tanda produktif tapi tanda manajemen timeline atasan yang berantakan',
  'Meeting marathon 2 jam bahas hal yang sebenernya bisa selesai di 3 baris pesan Slack',
  'FOMO upgrade HP boba tiap tahun dengan paylater 24 bulan itu bukan investasi tapi perbudakan gaya hidup',
  'Budaya kekeluargaan di kantor itu red flag terbesar buat nutupin minimnya transparansi kompensasi',
  'Split bill kencan pertama itu normal, yang aneh tuh kalau biaya parkir 2 ribu ikut ditagih ke kalkulator',
  'Karier lu gak bakal ancur cuma gara-gara gak ikut nongkrong sepulang kerja sama geng manajer',
  'Minta maaf ke atasan pas ambil hak cuti tahunan adalah bukti rusaknya budaya kerja korporat modern',
  'Flexing saldo rekening di medsos itu antara pamer kekayaan semu atau cari mangsa buat pinjol',
  'Nasihat orang tua zaman dulu soal beli rumah di umur 25 udah kadaluarsa di tengah inflasi properti hari ini'
];

const mixerProviderCooldowns = new Map();
function isMixerProviderOnCooldown(name) {
  const until = mixerProviderCooldowns.get(name);
  if (!until) return false;
  if (Date.now() < until) return true;
  mixerProviderCooldowns.delete(name);
  return false;
}
function tripMixerProviderCooldown(name, status) {
  const mins = (status === 401 || status === 402 || status === 403 || status === 404) ? 720 : (status === 429 ? 15 : 3);
  mixerProviderCooldowns.set(name, Date.now() + mins * 60 * 1000);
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

/**
 * Panggil AI dengan hierarki multi-provider: Gemini (rotasi multi-key) -> Groq -> OpenRouter
 */
async function callAiWithFallback(prompt, temperature = 0.7) {
  const geminiKeys = getGeminiApiKeys();
  const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  for (let idx = 0; idx < geminiKeys.length; idx++) {
    const keyBucket = `gemini:${idx}`;
    if (isMixerProviderOnCooldown(keyBucket)) continue;
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKeys[idx]
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 900,
            temperature,
          }
        })
      });
      if (res.ok) {
        const data = await res.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const text = parts.filter(p => !p.thought && p.text).map(p => p.text).join('').trim();
        if (text.length > 0) return text;
        tripMixerProviderCooldown(keyBucket, 500);
      } else {
        const errSnippet = await res.text().catch(() => '');
        console.warn(`[ContentMixer] Gemini key#${idx + 1} HTTP ${res.status}: ${errSnippet.slice(0, 120)}`);
        tripMixerProviderCooldown(keyBucket, res.status);
      }
    } catch (e) {
      console.warn(`[ContentMixer] Gemini key#${idx + 1} error:`, e.message);
      tripMixerProviderCooldown(keyBucket, 500);
    }
  }

  const groqKeys = getGroqApiKeys();
  const groqModels = [process.env.GROQ_MODEL || 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
  for (let idx = 0; idx < groqKeys.length; idx++) {
    const keyBucket = `groq:${idx}`;
    if (isMixerProviderOnCooldown(keyBucket)) continue;
    for (const gModel of groqModels) {
      try {
        const bodyObj = {
          model: gModel,
          messages: [{ role: 'user', content: prompt }],
          temperature
        };
        if (gModel.includes('qwen')) bodyObj.reasoning_effort = 'none';
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${groqKeys[idx]}`,
            'Content-Type': 'application/json'
          },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify(bodyObj)
        });
        if (res.ok) {
          const data = await res.json();
          const text = (data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
          if (text.length > 0) return text;
        } else {
          const errSnippet = await res.text().catch(() => '');
          console.warn(`[ContentMixer] Groq key#${idx + 1} (${gModel}) HTTP ${res.status}: ${errSnippet.slice(0, 120)}`);
          if (res.status === 429 || res.status === 401 || res.status === 402 || res.status === 403) {
            tripMixerProviderCooldown(keyBucket, res.status);
            break;
          }
        }
      } catch (e) {
        console.warn(`[ContentMixer] Groq key#${idx + 1} (${gModel}) error:`, e.message);
      }
    }
  }

  const orKey = process.env.OPENROUTER_API_KEY || OPENROUTER_API_KEY;
  if (orKey && !isMixerProviderOnCooldown('openrouter')) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${orKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({
          model: 'openrouter/free',
          messages: [{ role: 'user', content: prompt }],
          temperature
        })
      });
      if (res.ok) {
        const data = await res.json();
        const text = (data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        if (text.length > 0) return text;
      } else {
        const errSnippet = await res.text().catch(() => '');
        console.warn(`[ContentMixer] OpenRouter HTTP ${res.status}: ${errSnippet.slice(0, 120)}`);
        tripMixerProviderCooldown('openrouter', res.status);
      }
    } catch (e) {
      console.warn('[ContentMixer] OpenRouter error:', e.message);
      tripMixerProviderCooldown('openrouter', 500);
    }
  }

  return null;
}

/**
 * Generate 1 Hot Take Sarkasme Realitas (Format 1-Liner untuk Repost & Quotes)
 */
async function generateHotTake(options = {}) {
  const viralWave = options.viralWave;
  const theme = viralWave?.suggested_hook || viralWave?.topic || options.theme || options.topic || HOT_TAKE_THEMES[Math.floor(Math.random() * HOT_TAKE_THEMES.length)];
  const topicTag = options.topicTag || viralWave?.topic_tag || getAutoTopicTag(theme);

  let cognitiveContext = '';
  try {
    const { buildCognitiveTuningContext } = require('./growthEngine');
    if (buildCognitiveTuningContext) cognitiveContext = buildCognitiveTuningContext('hot_take');
  } catch (e) {}

  const waveContext = viralWave ? `
ISU / TREN YANG LAGI RAME DI THREADS:
Headline: "${viralWave.headline || viralWave.title}"
Sudut Pandang: "${viralWave.topic}"
${viralWave.suggested_hook ? `Referensi Hook: "${viralWave.suggested_hook}"` : ''}
Samber langsung isu ini dengan gaya warga Threads asli (jangan merangkum berita kayak koran/AI!).
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${cognitiveContext}
${waveContext}
Gaya ngetik: Ketikan manusia asli warga Threads Indonesia. Huruf kecil semua (lowercase), kalimat pendek mengalir (1-2 kalimat, 80-170 karakter).
Bebas berekspresi, ceplas-ceplos, berani, sarkas, nyelekit, boleh ngedumel pedes atau misuh layaknya warga Threads yang lagi gregetan. Gak usah jaim atau sok sopan!

TOPIK / ISU:
"${theme}"

ATURAN BIAR GAK KELIHATAN BOT AI:
1. DILARANG sapaan basi (Guys, Halo) dan DILARANG memanggil diri sendiri "Ki" atau "Kiki".
2. DILARANG HASHTAG (#) apapun.
3. JANGAN merangkum berita kayak pembaca berita TV, dan JANGAN menjejalkan banyak angka/persentase/jam kayak robot kalkulator!
4. Output HANYA teks postingan langsung tanpa tanda kutip, huruf kecil semua (lowercase).
`;

  let text = await callAiWithFallback(prompt, 0.8);
  if (!text || text.length < 30) {
    throw new Error('ContentMixer: semua AI provider gagal menghasilkan hot_take.');
  }

  // Bersihkan kutip, markdown asterisks, hashtag, paksa lowercase natural
  text = text.replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim().toLowerCase();
  if (text.length > 480) text = text.substring(0, 475) + '...';

  const prodMeta = curateContextualProductMetadata(`${theme} ${text}`, 'hot_take');

  return {
    title: `Sarkasme: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.HOT_TAKE,
    topic_tag: topicTag,
    product_name: prodMeta.product_name,
    product_url: prodMeta.product_url,
    slides: [text],
    variant: 'A',
    origin: 'opinion'
  };
}

/**
 * Generate 1 Menfess Spill (Crowdsourcing Reply Magnet - Obrolan Komunitas)
 */
async function generateMenfessSpill(options = {}) {
  const viralWave = options.viralWave;
  const theme = viralWave?.suggested_hook || viralWave?.topic || options.theme || options.topic || MENFESS_SPILL_THEMES[Math.floor(Math.random() * MENFESS_SPILL_THEMES.length)];
  const topicTag = options.topicTag || viralWave?.topic_tag || getAutoTopicTag(theme);

  let cognitiveContext = '';
  try {
    const { buildCognitiveTuningContext } = require('./growthEngine');
    if (buildCognitiveTuningContext) cognitiveContext = buildCognitiveTuningContext('menfess_spill');
  } catch (e) {}

  const waveContext = viralWave ? `
ISU / TREN YANG LAGI RAME DI THREADS:
Headline: "${viralWave.headline || viralWave.title}"
Konteks: "${viralWave.topic}"
Lempar pancingan diskusi/debat santai soal isu ini supaya warganet ramai-ramai cerita di kolom komentar.
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${cognitiveContext}
${waveContext}
Tuliskan SATU (1) POSTINGAN PANCINGAN DISKUSI PENDEK (panjang 90-175 karakter) untuk memancing warganet Threads berdebat atau berbagi cerita di reply.

TOPIK PANCINGAN:
"${theme}"

ATURAN BIAR GAK KELIHATAN BOT AI:
1. DILARANG sapaan basi (Guys, Halo) dan DILARANG memanggil diri sendiri "Ki" atau "Kiki".
2. DILARANG HASHTAG (#) apapun.
3. Tulis mengalir seperti orang ngajak ribut / debat santai di tongkrongan Threads. Bebas emosional, ceplas-ceplos, pedes, dan gak usah jaim!
4. DILARANG MENGGUNAKAN FRASA "masuk DM", "kiriman DM", atau "kalian tim A atau tim B? spill!". Gunakan pertanyaan manusia biasa yang memancing cerita/debat di reply.
5. Output HANYA teks postingan langsung tanpa tanda kutip, huruf kecil semua (lowercase).
`;

  let text = await callAiWithFallback(prompt, 0.8);
  if (!text || text.length < 30) {
    throw new Error('ContentMixer: semua AI provider gagal menghasilkan menfess_spill.');
  }

  // Bersihkan kutip, markdown asterisks, hashtag, paksa lowercase natural
  text = text.replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim().toLowerCase();
  if (text.length > 480) text = text.substring(0, 475) + '...';

  const prodMeta = curateContextualProductMetadata(`${theme} ${text}`, 'menfess_spill');

  return {
    title: `Spill Warganet: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.MENFESS_SPILL,
    topic_tag: topicTag,
    product_name: prodMeta.product_name,
    product_url: prodMeta.product_url,
    slides: [text],
    variant: 'A',
    origin: 'crowdsource'
  };
}

/**
 * Generate 1 Hal Receh Sehari-hari (Absurditas & Kerecehan Kehidupan Urban)
 */
async function generateRecehDaily(options = {}) {
  const viralWave = options.viralWave;
  const theme = viralWave?.suggested_hook || viralWave?.topic || options.theme || options.topic || RECEH_DAILY_THEMES[Math.floor(Math.random() * RECEH_DAILY_THEMES.length)];
  const topicTag = options.topicTag || viralWave?.topic_tag || getAutoTopicTag(theme);

  let cognitiveContext = '';
  try {
    const { buildCognitiveTuningContext } = require('./growthEngine');
    if (buildCognitiveTuningContext) cognitiveContext = buildCognitiveTuningContext('receh_daily');
  } catch (e) {}

  const waveContext = viralWave ? `
ISU / TREN YANG LAGI RAME DI THREADS:
Headline: "${viralWave.headline || viralWave.title}"
Konteks: "${viralWave.topic}"
Samber sisi absurd/receh dari fenomena ini ala warga Threads sehari-hari.
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${cognitiveContext}
${waveContext}
Tuliskan SATU (1) POSTINGAN HAL RECEH SEHARI-HARI (panjang 100-210 karakter) tentang absurditas/kesialan kecil sehari-hari yang relate banget di Indonesia.

TOPIK RECEH:
"${theme}"

ATURAN KETAT:
1. DILARANG sapaan basi (Guys, Halo, Selamat Pagi) dan DILARANG menyebut diri sendiri "Ki" atau "Kiki".
2. DILARANG HASHTAG (#) apapun.
3. DILARANG label fiksi atau AI apapun. Tulis murni celetukan manusiawi.
4. Gaya ngetik warganet Threads: Huruf kecil semua (lowercase), santai, nada pasrah/self-deprecating (wkwk, capek bgt, parah sih, asli).
5. Output HANYA teks postingan langsung tanpa tanda kutip, huruf kecil semua.
`;

  let text = await callAiWithFallback(prompt, 0.8);
  if (!text || text.length < 30) {
    throw new Error('ContentMixer: semua AI provider gagal menghasilkan receh_daily.');
  }

  text = text.replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim().toLowerCase();
  if (text.length > 480) text = text.substring(0, 475) + '...';

  return {
    title: `Receh: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.RECEH_DAILY,
    topic_tag: topicTag,
    product_name: null,
    product_url: null,
    slides: [text],
    variant: 'A',
    origin: 'observation'
  };
}

/**
 * Generate 1 Hobi Random & Adulting Dilemmas
 */
async function generateRandomHobbies(options = {}) {
  const viralWave = options.viralWave;
  const theme = viralWave?.suggested_hook || viralWave?.topic || options.theme || options.topic || RANDOM_HOBBIES_THEMES[Math.floor(Math.random() * RANDOM_HOBBIES_THEMES.length)];
  const topicTag = options.topicTag || viralWave?.topic_tag || getAutoTopicTag(theme);

  let cognitiveContext = '';
  try {
    const { buildCognitiveTuningContext } = require('./growthEngine');
    if (buildCognitiveTuningContext) cognitiveContext = buildCognitiveTuningContext('random_hobbies');
  } catch (e) {}

  const waveContext = viralWave ? `
ISU / TREN HOBI / LIFESTYLE YANG LAGI RAME DI THREADS:
Headline: "${viralWave.headline || viralWave.title}"
Konteks: "${viralWave.topic}"
Bahas tren/hobi ini pakai gaya observasi santai warga Threads.
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${cognitiveContext}
${waveContext}
Tuliskan SATU (1) POSTINGAN HOBI RANDOM / LIFESTYLE / ADULTING DILEMMAS (panjang 100-210 karakter).

TOPIK HOBI:
"${theme}"

ATURAN KETAT:
1. DILARANG sapaan basi, HASHTAG (#), dan DILARANG menyebut nama "Ki" atau "Kiki".
2. Menertawakan fenomena impulsif / FOMO hobi atau keseharian (FOMO olahraga, beli printilan, hobi dadakan, ngulik sesuatu pas lagi penat).
3. Gaya santai warganet Threads Indonesia (huruf kecil semua / lowercase, mengalir, natural, anti-kaku).
4. Output HANYA teks postingan langsung tanpa tanda kutip.
`;

  let text = await callAiWithFallback(prompt, 0.8);
  if (!text || text.length < 30) {
    throw new Error('ContentMixer: semua AI provider gagal menghasilkan random_hobbies.');
  }

  text = text.replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim().toLowerCase();
  if (text.length > 480) text = text.substring(0, 475) + '...';

  return {
    title: `Hobi: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.RANDOM_HOBBIES,
    topic_tag: topicTag,
    product_name: null,
    product_url: null,
    slides: [text],
    variant: 'A',
    origin: 'observation'
  };
}

/**
 * Generate 1 Cerita Berseri (Obrolan Sana-Sini Multi-Slide)
 */
async function generateSerializedStory(options = {}) {
  const viralWave = options.viralWave;
  const theme = viralWave?.suggested_hook || viralWave?.topic || options.theme || options.topic || SERIALIZED_STORY_THEMES[Math.floor(Math.random() * SERIALIZED_STORY_THEMES.length)];
  const topicTag = options.topicTag || viralWave?.topic_tag || getAutoTopicTag(theme);

  const waveContext = viralWave ? `
ISU / CERITA YANG LAGI RAME DI THREADS:
Headline: "${viralWave.headline || viralWave.title}"
Konteks: "${viralWave.topic}"
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${waveContext}
Tuliskan SATU (1) UTAS CERITA PENDEK TEPAT 2 SLIDE berdasarkan obrolan nyata warganet / fenomena sosial Indonesia.

TOPIK CERITA:
"${theme}"

STRUKTUR 2 SLIDE:
- SLIDE 1 (Hook Awal Menggantung):
  * WAJIB gunakan framing alami obrolan: "denger dari obrolan sana-sini...", "cerita dari tongkrongan kemarin...", atau "tadi pas ngopi denger obrolan...".
  * DILARANG KERAS menggunakan frasa "masuk DM", "kiriman DM", "spill di DM", atau menyebut "Ki"/"Kiki"!
  * DILARANG penomoran "Part 1" atau "[Cerita Fiksi]".
  * Panjang: 120-180 karakter. Huruf kecil semua (lowercase).
- SLIDE 2 (Eskalasi & Penutup Tuntas):
  * Kelanjutan fakta yang bikin geleng-geleng kepala + celetukan penutup atau pancingan diskusi warganet.
  * DILARANG KERAS MENGGANTUNGKAN KALIMAT DENGAN TITIK-TITIK ("...") DI AKHIR! Kalimat penutup WAJIB tuntas dengan tanda titik atau tanda tanya.
  * Panjang: 140-220 karakter. Huruf kecil semua (lowercase).

Keluarkan HANYA JSON:
{
  "title": "Judul Cerita Berseri (Maksimal 6 kata)",
  "slides": [
    "slide 1 hook obrolan alami...",
    "slide 2 kelanjutan fakta dan penutup tuntas."
  ]
}
`;

  let slides = null;
  const rawResponse = await callAiWithFallback(prompt, 0.8);
  if (rawResponse) {
    try {
      const cleanJson = rawResponse.replace(/```json/gi, '').replace(/```/gi, '').trim();
      const parsed = JSON.parse(cleanJson);
      if (parsed && Array.isArray(parsed.slides) && parsed.slides.length >= 2) {
        slides = parsed.slides.slice(0, 2).map(s => {
          let cleaned = String(s).replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim().toLowerCase();
          if (cleaned.length > 480) cleaned = cleaned.substring(0, 475) + '...';
          return cleaned;
        }).filter(s => s.length >= 20);
      }
    } catch (e) {}
  }

  if (!slides || slides.length < 2) {
    throw new Error('ContentMixer: gagal menghasilkan 2 slide valid untuk serialized_story.');
  }

  return {
    title: `Cerita: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.SERIALIZED_STORY,
    topic_tag: topicTag,
    product_name: null,
    product_url: null,
    slides,
    variant: 'B',
    origin: 'curation'
  };
}

/**
 * Format nominal rupiah ke string singkat (cth: 1.8 -> '1,8 jt', 0.5 -> '500 rb')
 */
function formatRupiahJt(jt) {
  if (jt <= 0) return '0 rupiah';
  if (jt < 1) {
    const rb = Math.round(jt * 1000);
    return `${rb} rb`;
  }
  const formatted = jt % 1 === 0 ? jt.toFixed(0) : jt.toString().replace('.', ',');
  return `${formatted} jt`;
}

/**
 * Bank celetukan penutup (punchlines) realistis anak muda korporat Jaksel
 * Anti-klise: Dilarang keras formula basi 'ngajak nongkrong senopati mending pura-pura pingsan/tipes'!
 */
const AUTHENTIC_CORPORATE_PUNCHLINES = [
  'reimburse kantor 1.4jt belum cair udah kayak gue yg jadi angel investor perusahaan.',
  'tiap mau checkout kopi mikir dulu: ini setara jam kerja 45 menit di depan laptop.',
  'gaji numpang napas 3 hari di m-banking terus balik mode survival sampe tanggal 25.',
  'pas ditanya resolusi karir: survive satu quarter ke depan tanpa kena mental dulu.',
  'sisa tabungan segitu tipis kesenggol biaya servis laptop dikit langsung wassalam.',
  'potongan pajak sama bpjs naik tiap tahun tapi fasilitas krl tetep dempet-dempetan.',
  'tiap liat kalender tanggal 18 rasanya pengen skip langsung ke tanggal gajian.',
  'mau healing tapi pas liat sisa saldo malah nambah beban pikiran.',
  'kerja keras bagai kuda, pas liat sisa saldo cuma cukup buat beli koyo sama tolak angin.',
  'meeting seharian bahas efisiensi perusahaan, padahal gaji sendiri yang paling efisien.',
  'sisa tabungan receh mau investasi saham rasanya kayak ngasih makan dinosaurus pake biskuit.',
  'nombok belanja keperluan kantor berasa kayak founder startup bakar duit pribadi.'
];

function sanitizePunchline(punchline) {
  let clean = (punchline || '').replace(/#\w+/g, '').replace(/[*_~`]/g, '').trim();
  // Filter klise basi yang dilarang keras
  const bannedCliches = /(ngajak nongkrong.*(senopati|cafe|500rb).*pura-pura|kopi susu 40.*ongkir|mending gue pura-pura (pingsan|tipes|amnesia|mati)|pura-pura (pingsan|tipes))/i;
  if (!clean || bannedCliches.test(clean) || clean.length < 15) {
    clean = AUTHENTIC_CORPORATE_PUNCHLINES[Math.floor(Math.random() * AUTHENTIC_CORPORATE_PUNCHLINES.length)];
  }
  if (clean.length > 150) clean = clean.substring(0, 145) + '...';
  return clean;
}

/**
 * Merakit teks postingan financial breakdown dengan kalkulasi matematika 100% presisi.
 * Menghitung Total Pengeluaran dan Sisa Tabungan dalam kode JavaScript (Zero Hallucination).
 */
function buildFinancialBreakdownText({ incomeJt, location, items, punchline, headerStyle }) {
  const totalExpense = Number(items.reduce((sum, it) => sum + it.amountJt, 0).toFixed(2));
  const sisaJt = Number((incomeJt - totalExpense).toFixed(2));

  let sisaLine;
  if (sisaJt > 0) {
    sisaLine = `sisa ${formatRupiahJt(sisaJt)} buat tabungan darurat.`;
  } else if (sisaJt === 0) {
    sisaLine = `sisa 0 rupiah alias pas-pasan banget.`;
  } else {
    sisaLine = `defisit ${formatRupiahJt(Math.abs(sisaJt))} alias minus ditambal paylater.`;
  }

  const safePunchline = sanitizePunchline(punchline);

  const cleanHeader = String(headerStyle || '').replace(/^["']|["']$/g, '').replace(/[*_~`]/g, '').replace(/#\w+/g, '').trim();
  const shortLocation = String(location || 'Jakarta').replace(/\s*\(.*?\)\s*/g, '').trim() || 'Jakarta';
  const incomeLabel = incomeJt % 1 === 0 ? `${incomeJt} juta` : `${String(incomeJt).replace('.', ',')} juta`;
  const header = cleanHeader.length >= 8 ? cleanHeader : `Gaji ${incomeLabel} di ${shortLocation}:`;

  const lines = [
    header,
    ...items.map(it => `• ${it.label}: ${formatRupiahJt(it.amountJt)}`),
    sisaLine,
    safePunchline
  ];

  let fullText = lines.join('\n');
  if (fullText.length > 480) {
    fullText = fullText.substring(0, 475) + '...';
  }
  return fullText;
}

/**
 * Bank template anggaran riil tervalidasi 100% akurat secara matematis (Zero Hallucination)
 * Mencakup variasi nominal gaji dan lokasi yang berbeda-beda agar tidak pernah kembar.
 */
const VERIFIED_BUDGETS = [
  {
    incomeJt: 5.2,
    location: 'Kuningan (Jaksel)',
    headerStyle: 'denger dari obrolan sana-sini, ini rincian gaji 5.2jt di kuningan:',
    items: [
      { label: 'Kos sepetak jalan kaki ke kantor', amountJt: 1.5 },
      { label: 'Makan warteg siang & malam', amountJt: 1.4 },
      { label: 'Ongkos ojol pas ujan & darurat', amountJt: 0.4 },
      { label: 'Kirim adik/ortu', amountJt: 0.8 },
      { label: 'Kuota & keperluan mandi', amountJt: 0.3 }
    ],
    punchline: 'reimburse kantor 1.2jt belum cair udah kayak gue yg invest modal di perusahaan.'
  },
  {
    incomeJt: 7.2,
    location: 'Setiabudi (Jaksel)',
    headerStyle: 'obrolan anak kos setiabudi soal survive gaji 7.2jt:',
    items: [
      { label: 'Kos AC + wifi', amountJt: 2.1 },
      { label: 'Makan sehari-hari + kopi kantor', amountJt: 1.8 },
      { label: 'KRL & ojol commute', amountJt: 0.6 },
      { label: 'Kirim ortu kampung', amountJt: 1.2 },
      { label: 'Cicilan motor / paylater', amountJt: 0.6 },
      { label: 'Kuota & streaming', amountJt: 0.2 }
    ],
    punchline: 'tiap mau checkout kopi mikir dulu: ini setara jam kerja 45 menit di depan laptop.'
  },
  {
    incomeJt: 8.5,
    location: 'SCBD / Sudirman',
    headerStyle: 'denger rincian cash flow anak agensi scbd (gaji 8.5jt):',
    items: [
      { label: 'Sewa studio kos Benhil', amountJt: 2.5 },
      { label: 'Makan delivery & coffee run lembur', amountJt: 2.2 },
      { label: 'MRT & transport harian', amountJt: 0.6 },
      { label: 'Kirim keluarga', amountJt: 1.5 },
      { label: 'Laundry & printilan kos', amountJt: 0.4 },
      { label: 'Paket data & cloud storage', amountJt: 0.25 }
    ],
    punchline: 'gaji numpang napas 3 hari di m-banking terus balik mode survival sampe tanggal 25.'
  },
  {
    incomeJt: 6.5,
    location: 'Bintaro - Sudirman',
    headerStyle: 'kemarin denger obrolan komuter bintaro - sudirman (gaji 6.5jt):',
    items: [
      { label: 'Kos / kontrakan Bintaro', amountJt: 1.7 },
      { label: 'Makan hemat + jajan pantry', amountJt: 1.5 },
      { label: 'KRL bulanan + ojol stasiun', amountJt: 0.5 },
      { label: 'Kirim orang tua', amountJt: 1.0 },
      { label: 'Cicilan HP / laptop kerja', amountJt: 0.7 },
      { label: 'Kuota internet', amountJt: 0.2 }
    ],
    punchline: 'pas ditanya resolusi karir: survive satu quarter ke depan tanpa kena mental dulu.'
  },
  {
    incomeJt: 9.8,
    location: 'Tebet (Jaksel)',
    headerStyle: 'obrolan warkop tebet soal pengeluaran riil tech worker gaji 9.8jt:',
    items: [
      { label: 'Sewa apartemen studio / kos eksklusif', amountJt: 2.8 },
      { label: 'Makan + ngopi wfh', amountJt: 2.3 },
      { label: 'Listrik AC & internet kenceng', amountJt: 0.7 },
      { label: 'Kirim keluarga', amountJt: 1.8 },
      { label: 'Asuransi kesehatan mandiri', amountJt: 0.6 },
      { label: 'Gym & lifestyle', amountJt: 0.4 }
    ],
    punchline: 'sisa tabungan segitu tipis kesenggol biaya servis laptop dikit langsung wassalam.'
  },
  {
    incomeJt: 12.0,
    location: 'Jakarta Selatan',
    headerStyle: 'denger obrolan anak jaksel soal realita sisa gaji 12jt:',
    items: [
      { label: 'Kos eksklusif / cicilan KPR', amountJt: 3.5 },
      { label: 'Makan & transport kerja', amountJt: 2.8 },
      { label: 'Kirim keluarga sandwich gen', amountJt: 2.5 },
      { label: 'Tabungan nikah / dana darurat', amountJt: 1.5 },
      { label: 'Investasi & asuransi', amountJt: 0.8 }
    ],
    punchline: 'potongan pajak sama bpjs naik tiap tahun tapi fasilitas krl tetep dempet-dempetan.'
  },
  {
    incomeJt: 4.8,
    location: 'Cilandak (Jaksel)',
    headerStyle: 'obrolan survive anak kos cilandak gaji 4.8jt:',
    items: [
      { label: 'Kos non-AC gang senggol', amountJt: 1.2 },
      { label: 'Makan warteg 2x sehari', amountJt: 1.3 },
      { label: 'Ongkos KRL & jalan kaki', amountJt: 0.35 },
      { label: 'Kirim adik sekolah', amountJt: 0.8 },
      { label: 'Kebutuhan mandi & sabun', amountJt: 0.25 },
      { label: 'Kuota hemat', amountJt: 0.15 }
    ],
    punchline: 'tiap liat kalender tanggal 18 rasanya pengen skip langsung ke tanggal gajian.'
  }
];

function getRandomVerifiedFinancialBudget(excludedIncomes = new Set()) {
  const eligible = VERIFIED_BUDGETS.filter(b => !excludedIncomes.has(b.incomeJt));
  if (eligible.length > 0) {
    return eligible[Math.floor(Math.random() * eligible.length)];
  }
  return VERIFIED_BUDGETS[Math.floor(Math.random() * VERIFIED_BUDGETS.length)];
}

/**
 * Generate 1 Financial Breakdown ("In this economy" Reality Check)
 * Menjamin 100% akurasi matematis tanpa halusinasi angka.
 * Terintegrasi matriks rotasi dinamis & deduplikasi agar nominal & lokasi tidak pernah kembar.
 */
async function generateFinancialBreakdown(options = {}) {
  const topicTag = options.topicTag || 'finansial';

  // 1. Ekstraksi riwayat nominal gaji dan lokasi terakhir dari database (Cegah Duplikasi)
  const recentFinancials = db.getRecentFinancialDetails ? db.getRecentFinancialDetails(14) : [];
  const usedIncomes = new Set(recentFinancials.map(f => f.incomeJt).filter(Boolean));
  const recentLocations = recentFinancials.slice(0, 3).map(f => (f.location || '').toLowerCase());

  // 2. Tentukan nominal gaji yang belum pernah dipakai dalam rolling 14 hari
  const ALL_INCOMES = [4.5, 4.8, 5.2, 5.5, 5.8, 6.0, 6.5, 6.8, 7.0, 7.2, 7.5, 8.0, 8.5, 9.2, 9.8, 10.5, 11.5, 12.0];
  let availableIncomes = ALL_INCOMES.filter(inc => !usedIncomes.has(inc));
  if (availableIncomes.length === 0) availableIncomes = ALL_INCOMES;
  const targetIncome = availableIncomes[Math.floor(Math.random() * availableIncomes.length)];

  // 3. Tentukan lokasi kota/area kerja yang fresh
  const ALL_LOCATIONS = [
    'Jakarta',
    'Jakarta Selatan',
    'Tangerang',
    'Bekasi',
    'Depok',
    'Bogor',
    'Bandung',
    'Surabaya',
    'Semarang',
    'Yogyakarta',
    'Malang',
    'Denpasar'
  ];
  let availableLocations = ALL_LOCATIONS.filter(loc => !recentLocations.some(rl => rl.includes(loc.split(' ')[0].toLowerCase())));
  if (availableLocations.length === 0) availableLocations = ALL_LOCATIONS;
  const targetLocation = availableLocations[Math.floor(Math.random() * availableLocations.length)];

  // 4. Pilih arketipe pekerja korporat
  const ARCHETYPES = [
    { role: 'Fresh Grad / Junior Staff', focus: 'Survive masa probation, kos sepetak, makan warteg, KRL desak-desakan' },
    { role: 'Staff 2-3 Tahun (Sandwich Gen)', focus: 'Kirim adik/ortu, cicilan motor, sisa tabungan receh' },
    { role: 'Anak Agensi / Start-up Hustler', focus: 'Lembur marathon, taksi ujan, coffee run harian, reimburse nombok' },
    { role: 'Tech / Hybrid Worker', focus: 'Listrik AC 24 jam, wifi kenceng, langganan cloud/tools, lifestyle creep' },
    { role: 'Pasangan Muda Baru Menikah', focus: 'Sewa kontrakan, split bill belanja bulanan, tabungan DP rumah' },
    { role: 'Senior Specialist / Lead', focus: 'Gaji dua digit tapi dipotong pajak PPh 21, BPJS, dan overhead gaya hidup' }
  ];
  const chosenArchetype = ARCHETYPES[Math.floor(Math.random() * ARCHETYPES.length)];

  const viralWave = options.viralWave;
  const rawWaveText = `${viralWave?.headline || ''} ${viralWave?.title || ''} ${viralWave?.topic || ''}`.toLowerCase();
  const isNoisyWave = /\b(dpr|ruu|komisi ii|menteri|partai|pilkada|politisi|capres|wapres|koalisi|tambang|napi|penjara|polisi|tersangka|korupsi|bencana|gubernur|bupati|walikota|kasus|prabs|prabowo|gibran|jokowi|ktt asean|istana|kabinet)\b/i.test(rawWaveText);
  const safeViralWave = isNoisyWave ? null : viralWave;

  const theme = safeViralWave?.topic || options.theme || options.topic || `Realitas gaji ${targetIncome}jt di ${targetLocation} (${chosenArchetype.role})`;

  let cognitiveContext = '';
  try {
    const { buildCognitiveTuningContext } = require('./growthEngine');
    if (buildCognitiveTuningContext) cognitiveContext = buildCognitiveTuningContext('financial_breakdown');
  } catch (e) {}

  const waveContext = safeViralWave ? `
KONTEKS EKONOMI / GELOMBANG VIRAL TERKINI:
"${safeViralWave.headline || safeViralWave.title}": ${safeViralWave.topic}
WAJIB: Selipkan 1 pos pengeluaran atau punchline yang mencerminkan realitas isu ini (misal kenaikan beras/listrik/tagihan/ongkos).
` : '';

  const prompt = `
${getZuraPersonaDirective()}
${getHumanStyleExemplarsBlock()}
${cognitiveContext}
${waveContext}
Tugas: Buat rincian data pengeluaran bulanan yang realistis dan relatable untuk ${chosenArchetype.role} (${chosenArchetype.focus}).

TARGET PARAMETER WAJIB:
- Nominal Gaji: ${targetIncome} juta
- Lokasi: "${targetLocation}"
- Nominal yang SUDAH PERNAH DIPAKAI (DILARANG DIPAKAI LAGI): [${Array.from(usedIncomes).join(', ')}]

Berikan output HANYA berupa JSON valid persis seperti ini:
{
  "incomeJt": ${targetIncome},
  "location": "${targetLocation}",
  "headerStyle": "realita gaji ${targetIncome}jt di ${targetLocation.toLowerCase()}:",
  "items": [
    { "label": "Kos / Kontrakan", "amountJt": 1.8 },
    { "label": "Makan sehari-hari", "amountJt": 1.5 },
    { "label": "KRL & transport harian", "amountJt": 0.5 },
    { "label": "Kirim ortu / keluarga", "amountJt": 1.0 },
    { "label": "Kuota & keperluan kos", "amountJt": 0.3 }
  ],
  "punchline": "tulis celetukan sinis-realistis khas anak korporat jaksel (lowercase, tanpa hashtag)"
}

ATURAN KETAT ANTI-DUPLIKASI & LOGIKA REALITAS KOTA (ANTI-BEGO):
1. LOGIKA GEOGRAFIS & TRANSPORTASI:
   - KRL HANYA ADA DI JABODETABEK & JOGJA-SOLO. Jika lokasi adalah Surabaya, Bandung, dll, WAJIB gunakan "Bensin motor & parkir harian" atau "Transport ojol/angkot", DILARANG KERAS TULIS KRL!
2. LOGIKA KEUANGAN MASUK AKAL:
   - DILARANG campur "Sewa Kos/Kontrakan" dengan "Cicilan KPR" sekaligus, kecuali dijelaskan spesifik (misal KPR rumah subsidi ortu di kampung). Jangan bikin skenario ganjil yang bikin netizen bingung!
3. Maksimal buat 5 s/d 6 item pengeluaran utama saja agar ringkas, mudah di-scan mata, dan tidak terpotong batas karakter Threads!
4. Total pengeluaran items HARUS lebih kecil dari ${targetIncome} (sisakan 400rb - 1.2jt untuk sisa tabungan).
5. DILARANG menghitung sisa sendiri dalam JSON, sistem kode yang akan menghitung sisa secara eksak.
6. DILARANG PUNCHLINE KLISE BASI seperti: "ngajak nongkrong di senopati... mending pura-pura pingsan/tipes" atau "kopi 40rb vs ongkir 8rb". Buat celetukan segar tentang nasib kerjaan, reimburse kantor, potongan pajak, atau tabungan tipis.
7. Output HANYA JSON murni tanpa markdown, tanpa teks pengantar.
`;

  let budgetData = null;
  const rawResponse = await callAiWithFallback(prompt, 0.7);

  if (rawResponse) {
    try {
      const cleanJson = rawResponse.replace(/```json/gi, '').replace(/```/gi, '').trim();
      const parsed = JSON.parse(cleanJson);
      if (parsed && typeof parsed.incomeJt === 'number' && Array.isArray(parsed.items) && parsed.items.length >= 3) {
        let validIncome = Number(Number(parsed.incomeJt).toFixed(1));

        // Paksa nominal sesuai target rotasi (cegah AI halusinasi ke nominal lain)
        if (validIncome !== targetIncome) {
          validIncome = targetIncome;
        }

        let validItems = parsed.items.map(it => ({
          label: String(it.label || 'Kebutuhan lain').replace(/^[•\-\*]\s*/, '').trim(),
          amountJt: Number(Number(it.amountJt).toFixed(2))
        })).filter(it => it.amountJt > 0).slice(0, 6);

        // Pertahankan nominal rotasi targetIncome; jika totalExpense >= validIncome, blok normalisasi di bawah akan menskalakan pos pengeluaran ke 88-95% gaji.
        budgetData = {
          incomeJt: validIncome,
          location: parsed.location || targetLocation,
          headerStyle: parsed.headerStyle || `realita gaji ${formatRupiahJt(validIncome)} di ${targetLocation}:`,
          items: validItems,
          punchline: sanitizePunchline(parsed.punchline)
        };
      }
    } catch (e) {
      console.warn('[ContentMixer] Gagal parse JSON AI financial breakdown, menggunakan budget terverifikasi:', e.message);
    }
  }

  // Jika AI gagal / parsing error, gunakan template terverifikasi 100% akurat yang belum pernah dipakai
  if (!budgetData) {
    budgetData = getRandomVerifiedFinancialBudget(usedIncomes);
  }

  // Normalisasi realisme: sisa harus tipis (5-12% gaji) — sisa besar terasa palsu & tidak memancing debat.
  // Mencegah AI menyalin angka contoh prompt mentah-mentah (mis. gaji 8.5jt sisa 3.4jt).
  {
    const income = budgetData.incomeJt;
    const total = budgetData.items.reduce((s, it) => s + it.amountJt, 0);
    const sisaRatio = income > 0 ? (income - total) / income : 0;
    if (total > 0 && (sisaRatio > 0.15 || sisaRatio < 0)) {
      const targetTotal = income * (0.88 + Math.random() * 0.07);
      const factor = targetTotal / total;
      budgetData.items = budgetData.items.map(it => ({
        ...it,
        // bulatkan ke kelipatan 50rb agar terlihat seperti hitungan manusia
        amountJt: Math.max(0.05, Math.round((it.amountJt * factor) / 0.05) * 0.05)
      })).map(it => ({ ...it, amountJt: Number(it.amountJt.toFixed(2)) }));
    }
  }

  // Bangun teks dengan kalkulasi matematika eksak via JavaScript
  const text = buildFinancialBreakdownText(budgetData);
  const prodMeta = curateContextualProductMetadata(`${theme} ${text}`, 'financial_breakdown');

  return {
    title: `Finansial: ${theme.slice(0, 30)}...`,
    topic: theme,
    format_type: FORMAT_TYPES.FINANCIAL_BREAKDOWN,
    topic_tag: topicTag,
    product_name: prodMeta.product_name,
    product_url: prodMeta.product_url,
    slides: [text],
    variant: 'A',
    origin: 'opinion'
  };
}

function hasSixGramPlagiarismOverlap(candidateText, sourceText) {
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const srcWords = norm(sourceText);
  const candWords = norm(candidateText);
  if (srcWords.length < 6 || candWords.length < 6) return false;
  const srcSixGrams = new Set();
  for (let i = 0; i <= srcWords.length - 6; i++) {
    srcSixGrams.add(srcWords.slice(i, i + 6).join(' '));
  }
  for (let i = 0; i <= candWords.length - 6; i++) {
    if (srcSixGrams.has(candWords.slice(i, i + 6).join(' '))) return true;
  }
  return false;
}

function parseWaveNativeJson(rawText) {
  const cleaned = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s !== -1 && e !== -1) {
    try {
      return JSON.parse(cleaned.slice(s, e + 1));
    } catch (_) {}
  }
  return null;
}

/**
 * Mode Zero-Topic Total Takeover:
 * Menunggangi topik & meniru format penyampaian ASLI dari live Threads wave hasil scraping Zura.
 * Zero tema/materi baku. Slide 1 = 100% murni organik untuk menaikkan insight & reply.
 */
async function generateWaveNativePost(options = {}) {
  const viralWave = options.viralWave;
  const sourceSnippet = String(viralWave?.source_snippet || viralWave?.headline || viralWave?.topic || '').trim();
  if (!sourceSnippet || sourceSnippet.length < 20) {
    throw new Error('generateWaveNativePost wajib menerima live viralWave dari Zura (Fail-Closed: no static topic).');
  }

  const cfg = loadZuraAdaptiveConfig();
  const activeExp = cfg?.second_account?.active_experiment?.status === 'ACTIVE' ? cfg.second_account.active_experiment : null;
  const dna = viralWave.delivery_dna || {};
  const expPreferred = Array.isArray(activeExp?.preferred_delivery_formats) ? activeExp.preferred_delivery_formats : [];
  const observedFormat = dna.observed_format || expPreferred[0] || 'relatable_observation';
  const charMin = Math.max(60, Number(dna.target_char_min || 80));
  const expCharMax = Number(activeExp?.max_root_chars || cfg?.second_account?.max_root_chars || 0);
  const rawMax = expCharMax >= 110 ? Math.min(Number(dna.target_char_max || 320), expCharMax) : Number(dna.target_char_max || 240);
  const charMax = Math.min(360, Math.max(120, rawMax));
  const estViews = Number(viralWave.estimated_views || 0);
  const likes = Number(viralWave.likes || 0);
  const replies = Number(viralWave.replies || 0);
  const exemplarBlock = getHumanStyleExemplarsBlock();
  const experimentBlock = activeExp
    ? `\n[EKSPERIMEN STRATEGI AKTIF ZURA (#${activeExp.experiment_id})]:\n- Hipotesis: ${activeExp.hypothesis}\n- Target format prioritas: ${(activeExp.preferred_delivery_formats || []).join(', ') || observedFormat}\n`
    : '';

  const formatGuideMap = {
    '1_line_punch': 'Tulis 1 kalimat menohok/spontan pendek (maks ~125 karakter), langsung ke punchline tanpa basa-basi.',
    'debate_question': 'Tulis opini/pengamatan singkat yang memancing pro-kontra nyata lalu akhiri dengan pertanyaan natural spesifik soal isu ini.',
    'short_list': 'Gunakan susunan baris pendek/poin singkat (2-4 baris dengan newline \\n) yang gampang dibaca sekilas.',
    'contrast_comparison': 'Pakai kontras situasi/realita dua sisi yang nyelekit tapi relevan banget dengan isu wave ini.',
    'mini_story': 'Ceritain sudut pandang atau kejadian singkat relatable yang nyambung langsung sama fenomena di wave ini.',
    'relatable_observation': 'Tulis celetukan observasi santai sehari-hari kayak warga Threads lagi nongkrong di timeline.'
  };
  const formatInstruction = formatGuideMap[observedFormat] || formatGuideMap.relatable_observation;

  const extraAntiCopyHint = options.avoidPlagiarism ? '\nPERINGATAN: Percobaan sebelumnya terlalu mirip teks sumber! Gunakan diksi dan sudut pandang reaksi yang benar-benar segar.\n' : '';
  const prompt = `
${getZuraPersonaDirective()}
${experimentBlock}${exemplarBlock}
=== GELOMBANG VIRAL LIVE THREADS INDONESIA YANG HARUS DITUNGGANGI ===
Postingan Viral Asli di Timeline (~${estViews.toLocaleString('id-ID')} est. views | ${likes} likes, ${replies} replies):
"${sourceSnippet}"

FORMAT PENYAMPAIAN ASLI YANG LAGI WORK DI THREADS SEKARANG:
- Pola Format Terdeteksi: "${observedFormat}"
- Instruksi Struktur: ${formatInstruction}
- Target Panjang Alami: ${charMin} - ${charMax} karakter (maks mutlak 360 karakter)
- Menggunakan baris baru (newline): ${dna.has_linebreaks ? 'Ya, pisah baris santai agar enak dibaca' : '1 paragraf mengalir natural'}
${extraAntiCopyHint}
ATURAN WAJIB AKUN @kikipunyacerita (ZERO TOPIK BAKU, NAIKIN INSIGHT DULU):
1. Ikuti TOPIK & OBROLAN dari postingan viral di atas dengan reaksi/pengamatan baru yang 100% ORISINAL dari sudut pandangmu sendiri.
2. DILARANG KERAS menyalin ulang / plagiat frasa panjang (>= 6 kata berurutan) dari postingan sumber! Jangan merangkum berita kayak reporter TV atau konsultan.
3. JANGAN pernah membelokkan ke topik gaji/rincian duit kalau wave aslinya bukan soal itu!
4. 100% ORGANIK DI SLIDE 1: DILARANG menyebut nama produk, brand toko, Shopee, "jualan-gue.vercel.app", "cek bio", atau CTA jualan di Slide 1!
5. Bahasa: Ketikan santai manusia asli Indonesia di Threads ("gw/gue", "lu", "yg", "gak", "bgt", "sih", huruf kecil wajar, nol hashtag #).
6. WAJIB BERDIRI SENDIRI (SELF-CONTAINED): DILARANG pakai kata tunjuk menggantung yang butuh gambar/video/konteks asli ("model gini", "video ini", "foto di atas", "berita ini", "kejadian barusan") tanpa menyebut secara jelas kejadian atau situasinya di dalam kalimatmu sendiri.

Balas HANYA JSON VALID tanpa teks lain:
{
  "title": "ringkasan topik wave maks 6 kata",
  "slide": "teks 1 slide utuh siap tayang di Threads",
  "topic_tag": "live_wave"
}
`;

  let raw = await callAiWithFallback(prompt, 0.85);
  let parsed = parseWaveNativeJson(raw);
  let slide = String(parsed?.slide || '').replace(/#\w+/g, '').replace(/[*_~`]/g, '').trim();

  // Retry once with explicit paraphrase warning if accidental 6-gram copy occurred
  if ((!slide || hasSixGramPlagiarismOverlap(slide, sourceSnippet)) && !options.avoidPlagiarism) {
    raw = await callAiWithFallback(prompt + '\nULANGI: Dilarang menyalin frasa dari sumber, bikin reaksi baru yg beda kata-katanya!', 0.92);
    parsed = parseWaveNativeJson(raw);
    slide = String(parsed?.slide || '').replace(/#\w+/g, '').replace(/[*_~`]/g, '').trim();
  }

  if (!slide || slide.length < 35) {
    throw new Error('generateWaveNativePost gagal menghasilkan slide yang valid dari LLM.');
  }
  if (hasSixGramPlagiarismOverlap(slide, sourceSnippet)) {
    throw new Error('Draf wave_native masih terlalu mirip (>= 6 kata berurutan) dengan teks sumber.');
  }
  if (/(shopee|jualan-gue\.vercel\.app|link\s*bio|checkout sekarang)/i.test(slide)) {
    throw new Error('Draf wave_native mengandung konten iklan/link di Slide 1.');
  }
  if (slide.length > 380) {
    slide = slide.slice(0, 375).trimEnd();
  }

  // Soft-sell Slide 2 metadata ONLY when Zura's catalog_sync found an honest semantic bridge
  const bridge = viralWave.monetization_bridge;
  let productName = null;
  let productUrl = null;
  if (bridge && bridge.product_name && bridge.affiliate_url) {
    productName = cleanProductName ? cleanProductName(bridge.product_name) : bridge.product_name;
    productUrl = appendSubId
      ? appendSubId(bridge.affiliate_url, {
          sub_id1: 'threads_ceritakiki',
          sub_id2: 'wave_native',
          sub_id3: `wave_${viralWave.wave_id || 'live'}`
        })
      : bridge.affiliate_url;
  }

  return {
    title: String(parsed?.title || viralWave.title || 'Obrolan Hangat Hari Ini').replace(/[*_~`#]/g, '').trim().slice(0, 80),
    topic: sourceSnippet.slice(0, 220),
    format_type: FORMAT_TYPES.WAVE_NATIVE,
    topic_tag: (typeof require('./socialRadar').mapIndonesianTopicTag === 'function') ? require('./socialRadar').mapIndonesianTopicTag(parsed.slides[0]) : 'curhat',
    observed_format: observedFormat,
    wave_id: viralWave.wave_id || null,
    wave_snippet: sourceSnippet,
    target_char_max: charMax,
    product_name: productName,
    product_url: productUrl,
    slides: [slide],
    variant: 'W',
    origin: 'live_threads_wave'
  };
}

/**
 * Generate postingan berdasarkan format yang diminta
 */
async function generateMixedPost(formatType, options = {}) {
  switch (formatType) {
    case FORMAT_TYPES.WAVE_NATIVE:
      return await generateWaveNativePost(options);
    case FORMAT_TYPES.SINGLE_LIFE_UPDATE: {
      const { generateDailyLifeUpdate } = require('./dailyLifeEngine');
      return await generateDailyLifeUpdate(options);
    }
    case FORMAT_TYPES.ANONYMOUS_CURHAT_STORY: {
      const { generateAnonymousCurhatStory } = require('./dailyLifeEngine');
      return await generateAnonymousCurhatStory(options);
    }
    case FORMAT_TYPES.HOT_TAKE:
      return await generateHotTake(options);
    case FORMAT_TYPES.MENFESS_SPILL:
      return await generateMenfessSpill(options);
    case FORMAT_TYPES.RECEH_DAILY:
      return await generateRecehDaily(options);
    case FORMAT_TYPES.RANDOM_HOBBIES:
      return await generateRandomHobbies(options);
    case FORMAT_TYPES.SERIALIZED_STORY:
      return await generateSerializedStory(options);
    case FORMAT_TYPES.FINANCIAL_BREAKDOWN:
      return await generateFinancialBreakdown(options);
    case 'cliffhanger_story': {
      if (options.singleSlideOnly) {
        const { generateDailyLifeUpdate } = require('./dailyLifeEngine');
        return await generateDailyLifeUpdate(options);
      }
      return await generateSerializedStory(options);
    }
    case FORMAT_TYPES.STORY_AFFILIATE:
    default: {
      // Panggil aiStory dengan afiliasi aktif & arketipe High-Conversion Honest Problem Solver
      const withProduct = options.withProduct !== false;
      const story = await generateStory({ variant: 'B', withProduct, ...options });
      return {
        ...story,
        format_type: FORMAT_TYPES.STORY_AFFILIATE
      };
    }
  }
}

/**
 * Menentukan format default yang seimbang antar-slot harian (tidak terkunci di financial_breakdown).
 */
function getFormatForSlotNumber(slotNumber) {
  switch (Number(slotNumber)) {
    case 1:
      return FORMAT_TYPES.HOT_TAKE;
    case 2:
      return FORMAT_TYPES.MENFESS_SPILL;
    case 3:
      return FORMAT_TYPES.SINGLE_LIFE_UPDATE;
    case 4:
      return FORMAT_TYPES.RECEH_DAILY;
    case 5:
      return FORMAT_TYPES.HOT_TAKE;
    case 6:
      return FORMAT_TYPES.MENFESS_SPILL;
    default:
      return FORMAT_TYPES.HOT_TAKE;
  }
}

module.exports = {
  FORMAT_TYPES,
  generateWaveNativePost,
  hasSixGramPlagiarismOverlap,
  generateHotTake,
  generateMenfessSpill,
  generateRecehDaily,
  generateRandomHobbies,
  generateSerializedStory,
  generateFinancialBreakdown,
  generateMixedPost,
  getFormatForSlotNumber
};
