const db = require('./database');
const { generateStory, TOPICS } = require('./aiStory');
const { buildCognitiveTuningContext, getAdaptivePriorityTopics } = require('./growthEngine');
const { getActiveViralWaves, scanThreadsViralTrends } = require('./socialRadar');
const { consultZuraForStory } = require('./zuraGatekeeper');
const { callSmartJson, smartTrimComplete } = require('./llmPool');

// Mutex lock agar proses pengisian stok tidak tumpang tindih
let isReplenishing = false;

/**
 * Menghitung Jaccard Similarity (Unigram & Bigram) antara dua string teks
 * Mengukur tingkat kemiripan leksikal dan struktur kalimat secara holistik
 */
function calculateJaccardSimilarity(textA, textB) {
  if (!textA || !textB) return { unigram: 0, bigram: 0, combined: 0 };

  const tokenize = (t) => {
    return t.toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2);
  };

  const wordsA = tokenize(textA);
  const wordsB = tokenize(textB);

  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  const uInter = new Set([...setA].filter(x => setB.has(x)));
  const uUnion = new Set([...setA, ...setB]);
  const unigram = uUnion.size === 0 ? 0 : uInter.size / uUnion.size;

  let bigram = 0;
  if (wordsA.length >= 2 && wordsB.length >= 2) {
    const bgA = new Set();
    for (let i = 0; i < wordsA.length - 1; i++) bgA.add(`${wordsA[i]}_${wordsA[i + 1]}`);
    const bgB = new Set();
    for (let i = 0; i < wordsB.length - 1; i++) bgB.add(`${wordsB[i]}_${wordsB[i + 1]}`);
    const bInter = new Set([...bgA].filter(x => bgB.has(x)));
    const bUnion = new Set([...bgA, ...bgB]);
    bigram = bUnion.size === 0 ? 0 : bInter.size / bUnion.size;
  }

  const combined = Number((0.5 * unigram + 0.5 * bigram).toFixed(3));
  return { unigram, bigram, combined };
}

function calculateJaccardBigramSimilarity(textA, textB) {
  return calculateJaccardSimilarity(textA, textB).bigram;
}

/**
 * Engine Deduplikasi Konten Leksikal & Semantik (Anti-Kecolongan Konten Kembar)
 * Memeriksa riwayat 30 postingan terakhir:
 * 1. Menolak topik atau opening hook yang mirip
 * 2. Menolak nominal gaji kembar
 * 3. Menolak punchline klise terlarang
 * 4. Menolak frasa DM ("masuk dm") & label fiksi ("cerita fiksi")
 */
function checkContentDeduplication(draft, recentStories = []) {
  const newSlides = draft.slides || [];
  const newFullText = newSlides.join('\n');
  const newFormat = draft.format_type || draft.formatType || 'story_affiliate';

  // 1. Filter label fiksi terlarang (Data insight menunjukkan konten relatable jauh lebih tembus)
  if (/(\[|\()?\s*(cerita fiksi|fiksi|fiktif|buatan ai)\s*(\]|\))?/i.test(newFullText)) {
    return {
      passed: false,
      reason: 'Mengandung label fiksi/AI terlarang. Konten wajib 100% relatable tanpa label fiksi.'
    };
  }

  // 2. Filter frasa DM terlarang (Kecuali format resmi Cerita DM Anonim Warganet)
  const isAnonymousDm = draft.origin === 'community_dm' || draft.format_type === 'anonymous_curhat_story' || draft.format_type === 'community_menfess';
  if (!isAnonymousDm && /(masuk\s*dm|kiriman\s*dm|spill\s*di\s*dm)/i.test(newFullText)) {
    return {
      passed: false,
      reason: 'Mengandung frasa DM terlarang untuk format reguler. Wajib gunakan framing kurator: "denger dari obrolan sana-sini".'
    };
  }

  // 3. Ekstraksi nominal gaji hanya jika ada satuan uang eksplisit (jt/juta/ribu/rb)
  let newIncomeJt = null;
  if (newFormat === 'financial_breakdown' || /gaji/i.test(newFullText)) {
    const m = newFullText.match(/(?:gaji|income)\s*(?:sebesar)?\s*(\d+[,\.]?\d*)\s*(jt|juta|ribu|rb)\b/i);
    if (m && m[1]) {
      let val = parseFloat(m[1].replace(',', '.'));
      const unit = (m[2] || '').toLowerCase();
      if (unit === 'ribu' || unit === 'rb') {
        val = val / 1000;
      }
      newIncomeJt = Number(val.toFixed(1));
    }
  }

  // 4. Cek klise punchline terlarang & bahasa AI try-hard / self-call bug
  const bannedCliches = /(ngajak nongkrong.*(senopati|cafe|500rb).*pura-pura|kopi susu 40.*ongkir|mending gue pura-pura (pingsan|tipes|amnesia|mati)|pura-pura (pingsan|tipes)|boncamatan|ngelap dosa dompet|tipis tipis manis|ya ki[!.\?]|dong ki[!.\?])/i;
  if (bannedCliches.test(newFullText)) {
    return {
      passed: false,
      reason: 'Mengandung punchline klise terlarang atau bahasa AI halusinasi (ngajak nongkrong/senopati/pura-pura pingsan/tipes/self-call Ki).'
    };
  }

  // 5. Jendela 30 postingan terakhir (Anti-Repetisi Window)
  const windowStories = recentStories.slice(0, 30);

  for (const prev of windowStories) {
    if (prev.id && draft.id && prev.id === draft.id) continue;

    const prevSlides = prev.slides || [];
    const prevFullText = prevSlides.join('\n');

    // Rule A: Jika format finansial, DILARANG SAMA SEKALI nominal gaji kembar dalam 30 post terakhir!
    if (newIncomeJt !== null && newIncomeJt > 0 && (prev.format_type === 'financial_breakdown' || /gaji/i.test(prevFullText))) {
      const prevM = prevFullText.match(/(?:gaji|income)\s*(?:sebesar)?\s*(\d+[,\.]?\d*)\s*(jt|juta|ribu|rb)\b/i);
      if (prevM && prevM[1]) {
        let prevVal = parseFloat(prevM[1].replace(',', '.'));
        const prevUnit = (prevM[2] || '').toLowerCase();
        if (prevUnit === 'ribu' || prevUnit === 'rb') {
          prevVal = prevVal / 1000;
        }
        const prevIncomeJt = Number(prevVal.toFixed(1));

        if (prevIncomeJt > 0 && prevIncomeJt === newIncomeJt) {
          return {
            passed: false,
            reason: `Nominal gaji ${newIncomeJt}jt persis sama dengan postingan #${prev.id || 'antrean'} ("${prev.title}"). Wajib rotasi nominal.`
          };
        }
      }
    }

    // Rule B: Topik Overlap (Tolak jika topik terlalu mirip >= 40%)
    if (draft.topic && prev.topic) {
      const topicSim = calculateJaccardSimilarity(draft.topic, prev.topic);
      if (topicSim.combined >= 0.38 || topicSim.unigram >= 0.40) {
        return {
          passed: false,
          reason: `Topik ("${draft.topic.slice(0, 35)}...") terlalu mirip (${(topicSim.unigram * 100).toFixed(0)}%) dengan postingan #${prev.id || 'antrean'}. Wajib rotasi topik.`
        };
      }
    }

    // Rule C: Opening Hook Overlap (Tolak jika kalimat/frasa pembuka mirip >= 38%)
    const isFinancial = (newFormat === 'financial_breakdown') && (prev.format_type === 'financial_breakdown');
    if (!isFinancial) {
      const newHook = (newSlides[0] || '').slice(0, 65).toLowerCase();
      const prevHook = (prevSlides[0] || '').slice(0, 65).toLowerCase();
      if (newHook.length > 20 && prevHook.length > 20) {
        const hookSim = calculateJaccardSimilarity(newHook, prevHook);
        if (hookSim.combined >= 0.35 || hookSim.unigram >= 0.38) {
          return {
            passed: false,
            reason: `Hook pembuka mirip (${(hookSim.unigram * 100).toFixed(0)}%) dengan postingan #${prev.id || 'antrean'}. Wajib variasi angle pembuka.`
          };
        }
      }
    }

    // Rule D: Jaccard Text Similarity (Tolak jika kemiripan kata >= 38% atau bigram >= 22% atau combined >= 28%)
    const sim = calculateJaccardSimilarity(newFullText, prevFullText);
    const unigramThreshold = isFinancial ? 0.55 : 0.38;
    const combinedThreshold = isFinancial ? 0.42 : 0.28;
    if (sim.combined >= combinedThreshold || sim.unigram >= unigramThreshold || (!isFinancial && sim.bigram >= 0.22)) {
      return {
        passed: false,
        reason: `Tingkat kemiripan teks terlalu tinggi (Unigram ${(sim.unigram * 100).toFixed(0)}%, Bigram ${(sim.bigram * 100).toFixed(0)}%) dengan postingan #${prev.id || 'antrean'} ("${prev.title}"). Potensi duplikasi konten.`
      };
    }
  }

  return { passed: true };
}

/**
 * Stage 2: Chief Editor / QC Kurator
 * Menilai cerita menfess yang dibuat Creator berdasarkan 4 pilar engagement Threads.
 */
async function evaluateStoryWithQC(story) {
  const slides = story.slides || [];
  const hookSlide = slides[0] || '';
  const intermezzoSlide = slides.find(s => s.includes('http') || s.includes('shope.ee') || s.includes('shopee.co.id')) || '(Tanpa Iklan)';
  const endingSlide = slides[slides.length - 1] || '';

  // Pre-check 1: Deteksi frasa esai / jargon formal yang memicu esai daripada dialog
  const allText = slides.join(' ').toLowerCase();
  const essayJargon = ['faktanya', 'logikanya', 'dalam literatur', 'secara psikologis', 'berdasarkan survei', 'esensi dari', 'menurut pasal'];
  const foundJargon = essayJargon.find(j => allText.includes(j));
  if (foundJargon) {
    return {
      provider: 'Pre-QC Filter',
      approved: false,
      total_score: 4.0,
      scores: { realism: 4, human_tone: 3, format_pacing: 7, affiliate: 10, debate: 4 },
      curator_note: `Ditolak: Mengandung gaya esai formal/jargon ("${foundJargon}"). Wajib adegan konkret percakapan warganet.`
    };
  }

  // Pre-check 2: Tolak jika ada label disclaimer fiksi/AI apapun di seluruh slide
  const allSlidesText = slides.join(' ');
  if (/(\[|\()?\s*(cerita fiksi|fiksi|fiktif|karangan|buatan ai)\s*(\]|\))?/i.test(allSlidesText) || /disclaimer\s*:/i.test(allSlidesText)) {
    return {
      provider: 'Pre-QC Filter',
      approved: false,
      total_score: 3.0,
      scores: { realism: 3, human_tone: 3, format_pacing: 5, affiliate: 10, debate: 3 },
      curator_note: `Ditolak: Terdeteksi label disclaimer fiksi/AI. Postingan wajib 100% alami manusia tanpa label fiksi/AI.`
    };
  }

  const cognitiveContext = buildCognitiveTuningContext ? buildCognitiveTuningContext(story.format_type) : '';

  const evaluationPrompt = `
Kamu adalah Chief Editor & Kepala Kurator akun Threads viral @kikipunyacerita.
Tugasmu adalah menguji dan mengurasi draf cerita menfess sebelum dijadwalkan tayang ke publik.
${cognitiveContext}
DATA DRAF CERITA:
Topik: ${story.topic || '-'}
Format Variant: ${story.variant || 'A'}
Produk: ${story.product_name || 'Murni Cerita (Nol Iklan)'}
Link: ${story.product_url || '-'}

SLIDES:
${slides.map((s, idx) => `[Part ${idx + 1}]: ${s}`).join('\n\n')}

KRITERIA PENILAIAN (Skala 1 - 10):
1. realism_score: Apakah ini adegan/isu konkret relatable yang dialami orang dewasa/pekerja/warganet Indonesia (kantor, kerjaan, kosan, keluarga, lifestyle, relasi, isu viral publik)? TOLAK (skor <6) HANYA jika terasa seperti esai opini formal kaku, brosur marketing, atau sinetron fiksi lebay.
2. human_tone_score: Apakah gaya bahasa 100% natural warganet Threads Indonesia (lu-gue/aku-kamu, ceplas-ceplos, santai, berani, ekspresif)? TOLAK HANYA jika tercium gaya kaku korporat, memanggil diri sendiri "Ki" seperti bot, atau format AI kaku.
3. format_pacing_score: Apakah alur cerita ringkas dan padat (slide 1 hook menarik tanpa link, slide lanjutan mengalir)?
4. affiliate_score: Apakah penempatan rekomendasi produk Shopee (jika ada) terasa natural dan tidak merusak alur? Jika cerita tanpa link bernilai 10, jika ada produk halus bernilai 10.
5. debate_score: Apakah memancing netizen untuk berdebat, nimbrung, quote, atau curhat di kolom reply tanpa template bot "kalian tim A atau B? spill!"?

Berikan output HANYA berupa JSON valid persis seperti format ini:
{
  "approved": true,
  "total_score": 8.5,
  "scores": {
    "realism": 9,
    "human_tone": 9,
    "format_pacing": 8,
    "affiliate": 10,
    "debate": 8
  },
  "curator_note": "Ringkasan penilaian kurator dalam 1-2 kalimat"
}

Syarat Lolos (approved = true): total_score >= 7.0 dan human_tone >= 6.5. Berikan kebebasan berekspresi penuh bagi suara manusia yang berani, jujur, dan emosional.
`;

  const res = await callSmartJson(evaluationPrompt, { temperature: 0.3, timeoutMs: 12000 });
  if (res && res.data) {
    const parsed = res.data;
    return {
      provider: res.provider,
      approved: Boolean(parsed.approved && Number(parsed.total_score) >= 7.0 && Number(parsed.scores?.human_tone ?? 7) >= 6.5),
      total_score: Number(parsed.total_score) || 8.0,
      scores: parsed.scores || {},
      curator_note: parsed.curator_note || 'Lolos kurasi standar editorial.'
    };
  }

  // Fallback Heuristik Lokal: fail-closed (tidak auto-approve jika semua LLM QC gagal)
  console.warn('[EditorialBoard] Semua LLM QC gagal; menunda approval (fail-closed).');
  return {
    provider: 'Local Heuristics (Fail-Closed)',
    approved: false,
    total_score: 0,
    scores: {},
    curator_note: 'Ditunda: semua AI QC sedang sibuk, tidak auto-approve tanpa kurasi.'
  };
}

function getUsedWaveIdSet() {
  try {
    const raw = db.getSetting('USED_LIVE_WAVE_IDS');
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function getActiveSecondExperiment() {
  const fs = require('fs');
  const path = require('path');
  const candidates = [
    process.env.ZURA_ADAPTIVE_CONFIG_PATH,
    '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
    path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
    path.join(__dirname, '../data/zura_adaptive_config.json')
  ].filter(Boolean);
  for (const cp of candidates) {
    try {
      if (!fs.existsSync(cp)) continue;
      const parsed = JSON.parse(fs.readFileSync(cp, 'utf8'));
      const sec = parsed?.second_account || {};
      const exp = sec.active_experiment;
      if (exp && exp.status === 'ACTIVE') return exp;
      if (Array.isArray(sec.preferred_delivery_formats) || sec.wave_selection_mode) {
        return {
          experiment_id: 'ACTIVE_LEVERS',
          preferred_delivery_formats: sec.preferred_delivery_formats || [],
          wave_selection_mode: sec.wave_selection_mode || 'peak_velocity'
        };
      }
      break;
    } catch (_) {}
  }
  return null;
}

function rankWavesByExperiment(waves = [], activeExp = null) {
  const mode = activeExp?.wave_selection_mode || 'peak_velocity';
  const prefFmts = new Set(Array.isArray(activeExp?.preferred_delivery_formats) ? activeExp.preferred_delivery_formats : []);
  const scoreWave = (w) => {
    const dna = w.delivery_dna || {};
    const estViews = Number(w.estimated_views || 0);
    const ratio = Number(dna.reply_to_like_ratio || (Number(w.replies || 0) / Math.max(1, Number(w.likes || 0))));
    let baseScore;
    if (mode === 'high_reply_ratio') {
      baseScore = (ratio * 100) * Math.log10(estViews + 10);
    } else if (mode === 'fresh_breakout') {
      baseScore = Number(w.freshness_score || estViews);
    } else {
      baseScore = Number(w.wave_score || estViews);
    }
    const fmtBoost = prefFmts.has(dna.observed_format) ? 1.4 : 1.0;
    return baseScore * fmtBoost;
  };
  return [...waves].sort((a, b) => scoreWave(b) - scoreWave(a));
}

function recordUsedWaveId(waveId) {
  if (!waveId) return;
  try {
    const prev = getUsedWaveIdSet().filter(id => id !== waveId);
    const updated = [waveId, ...prev].slice(0, 50);
    db.setSetting('USED_LIVE_WAVE_IDS', JSON.stringify(updated));
  } catch (_) {}
}

/**
 * Menghasilkan 1 konten terkurasi (@kikipunyacerita) berbasis 100% live Threads wave tervalidasi Zura.
 * Zero topik baku, zero materi statis, fail-closed jika tidak ada wave segar.
 */
async function produceCuratedStory(options = null) {
  let storyOpts = {};
  if (typeof options === 'string') {
    storyOpts = { topic: options };
  } else if (typeof options === 'object' && options !== null) {
    storyOpts = { ...options };
  }

  let formatType = storyOpts.formatType || storyOpts.format_type || 'wave_native';
  // Enforce zero-topic live wave mode unless caller explicitly supplies a non-wave manual topic/format for legacy testing
  const useZeroTopicLiveWave = (formatType === 'wave_native') || (!storyOpts.topic && !storyOpts.manualFormatLock && formatType !== 'micro_affiliate');
  if (useZeroTopicLiveWave) {
    formatType = 'wave_native';
  }

  const recentStories = [
    ...(storyOpts.inMemoryRecent || []),
    ...(db.getRecentStoriesForDeduplication ? db.getRecentStoriesForDeduplication(40) : [])
  ];

  if (formatType === 'wave_native') {
    const { generateMixedPost } = require('./contentMixer');
    let waves = getActiveViralWaves ? getActiveViralWaves() : [];
    if (!waves || waves.length === 0) {
      waves = await scanThreadsViralTrends(false);
    }

    const usedIds = new Set(getUsedWaveIdSet());
    const recentTopics = db.getRecentStoryTopics ? db.getRecentStoryTopics(25) : [];

    const filterFreshWaves = (pool) => (pool || []).filter(w => {
      if (!w || !(w.source_snippet || w.headline)) return false;
      if (w.wave_id && usedIds.has(w.wave_id)) return false;
      const waveText = String(w.source_snippet || w.headline || '');
      const dupTopic = recentTopics.some(rt => calculateJaccardSimilarity(waveText, rt).unigram >= 0.40);
      const dupStory = recentStories.some(st => {
        const stText = `${st.title || ''} ${st.topic || ''}`;
        const sim = calculateJaccardSimilarity(waveText, stText);
        return sim.combined >= 0.36 || sim.unigram >= 0.40;
      });
      return !dupTopic && !dupStory;
    });

    let freshWaves = filterFreshWaves(waves);
    if (freshWaves.length === 0) {
      console.log('[EditorialBoard] Semua live waves sudah terpakai/kosong; memicu refresh live Threads scraping...');
      const refreshed = await scanThreadsViralTrends(true);
      freshWaves = filterFreshWaves(refreshed);
    }

    if (freshWaves.length === 0) {
      const { _fetchGoogleTrendsIdWaves, normalizeValidatedWave } = require('./socialRadar');
      if (typeof _fetchGoogleTrendsIdWaves === 'function') {
        const gtRaw = await _fetchGoogleTrendsIdWaves();
        freshWaves = gtRaw.map(normalizeValidatedWave).filter(Boolean);
      }
    }

    if (freshWaves.length === 0) {
      throw new Error('NO_FRESH_LIVE_WAVES: Belum ada gelombang live Threads segar dari Zura (Fail-Closed: tolak topik statis).');
    }

    const activeExp = getActiveSecondExperiment();
    freshWaves = rankWavesByExperiment(freshWaves, activeExp);
    if (activeExp) {
      console.log(`[EditorialBoard] 🧪 Active Strategy Experiment ${activeExp.experiment_id}: mode=${activeExp.wave_selection_mode || 'peak_velocity'}, prefer=${(activeExp.preferred_delivery_formats || []).join(',')}`);
    }

    const maxAttempts = Math.min(3, freshWaves.length);
    for (let att = 1; att <= maxAttempts; att++) {
      // Pilih dari top waves segar tanpa mengulang kandidat gagal di loop ini
      const wavePool = freshWaves.slice(0, Math.min(3, freshWaves.length));
      const pickedIdx = (att === 1 && wavePool.length > 1 && Math.random() < 0.7) ? 0 : Math.floor(Math.random() * wavePool.length);
      const pickedWave = wavePool[pickedIdx];
      freshWaves = freshWaves.filter(w => w !== pickedWave);

      const obsFmt = pickedWave.delivery_dna?.observed_format || 'relatable_observation';
      console.log(`[EditorialBoard] 🌊 Menunggangi Live Wave [${obsFmt} | ~${Number(pickedWave.estimated_views || 0).toLocaleString('id-ID')} est.views] percobaan ${att}/${maxAttempts}...`);

      try {
        const mixed = await generateMixedPost('wave_native', {
          ...storyOpts,
          viralWave: pickedWave,
          avoidPlagiarism: att > 1
        });

        const dedupCheck = checkContentDeduplication(mixed, recentStories);
        if (!dedupCheck.passed) {
          console.warn(`[EditorialBoard] Draf wave_native percobaan ${att} ditolak dedup: ${dedupCheck.reason}`);
          continue;
        }

        const zuraVerdict = await consultZuraForStory({
          topic: mixed.topic || mixed.title,
          formatType: 'wave_native',
          productName: mixed.product_name || null,
          productUrl: mixed.product_url || null,
          slides: mixed.slides,
          city: mixed.city || '',
          waveSnippet: pickedWave.source_snippet || '',
          observedFormat: obsFmt,
          targetCharMax: pickedWave.delivery_dna?.target_char_max || 320
        });

        if (zuraVerdict && zuraVerdict.isApproved === false) {
          console.warn(`[EditorialBoard] ⛔ Draf wave_native diveto Zura: ${zuraVerdict.notes}`);
          continue;
        }

        if (pickedWave.wave_id && !storyOpts.dryRun) {
          recordUsedWaveId(pickedWave.wave_id);
        }

        return {
          ...mixed,
          product_name: zuraVerdict?.productName || mixed.product_name || null,
          product_url: zuraVerdict?.productUrl || mixed.product_url || null,
          slides: (zuraVerdict && zuraVerdict.slides && zuraVerdict.slides.length > 0) ? zuraVerdict.slides : mixed.slides,
          qcScore: 9.4,
          qcNotes: `[LiveWave Native (${obsFmt}) + Zura] ${zuraVerdict?.notes || 'Lolos otorisasi Zura.'}`
        };
      } catch (genErr) {
        console.warn(`[EditorialBoard] Gagal wave_native percobaan ${att}:`, genErr.message);
      }
    }

    throw new Error('Semua percobaan wave_native ditolak dedup / Zura Gatekeeper.');
  }

  // Micro-affiliate 1-slide root (tanpa URL) + 1 reply natural berisi bio catalog link
  if (formatType === 'micro_affiliate') {
    if (typeof db.syncCatalogFromZuraAdaptiveConfig === 'function') {
      try { db.syncCatalogFromZuraAdaptiveConfig(); } catch (_) {}
    }
    const product = typeof db.getRandomProduct === 'function'
      ? db.getRandomProduct()
      : null;
    const pUrl = product ? String(product.affiliate_url || product.product_url || '').trim() : '';
    if (product && pUrl) {
      const pName = String(product.name || product.product_name || 'barang ini').trim();
      let rootSlide = '';
      let replySlide = '';

      try {
        const prompt = (
          `Buat 1 pasang copy Threads Indonesia yang sangat natural untuk masalah sehari-hari yang relevan dengan "${pName}" (kategori: ${product.category || 'umum'}).\n` +
          `Aturan STRICT:\n` +
          `1. root_slide: maksimal 240 karakter, gaya curhat/frustrasi kecil sehari-hari warga Threads Indonesia (huruf kecil santai). DILARANG menyebut nama produk/merk, DILARANG URL, DILARANG review/iklan.\n` +
          `2. reply_slide: 1 kalimat santai problem-solver yang menyebut "${pName}" dan mengarahkan ke katalog bio jualan-gue.vercel.app (DILARANG URL Shopee mentah atau http/https).\n` +
          `Kembalikan JSON SAJA: {"root_slide": "...", "reply_slide": "..."}`
        );
        const llmRes = await callSmartJson(prompt);
        const parsed = (llmRes && llmRes.data && typeof llmRes.data === 'object') ? llmRes.data : llmRes;
        if (parsed && typeof parsed.root_slide === 'string' && typeof parsed.reply_slide === 'string') {
          rootSlide = smartTrimComplete(parsed.root_slide.replace(/https?:\/\/\S+/gi, '').trim(), 260);
          replySlide = parsed.reply_slide.trim();
        }
      } catch (err) {
        console.warn('[EditorialBoard] LLM micro_affiliate fallback:', err.message);
      }

      if (!rootSlide || !replySlide) {
        const fallbacks = [
          `sering kejadian: udah nyari ke mana-mana, ternyata yang beneran kepake tiap hari malah ${pName}.`,
          `dulu mikir semua barang sama aja, sampai nyobain ${pName} dan baru kerasa bedanya di pemakaian harian.`,
          `salah satu keputusan paling nggak nyesel bulan ini: ganti ke ${pName}, simpel tapi ngaruh banget.`,
        ];
        const idx = Math.floor(Math.random() * fallbacks.length);
        rootSlide = smartTrimComplete(String(product.hook || fallbacks[idx]).replace(/https?:\/\/\S+/gi, '').trim(), 260);
        replySlide = `buat yang nyari "${pName}", detail lengkapnya udah kutaruh di katalog bio jualan-gue.vercel.app.`;
      }

      const cleanNoShopee = (s) => String(s || '').replace(/https?:\/\/(?:s\.shopee\.co\.id|shope\.ee|shopee\.co\.id)\S*/gi, '').replace(/\s{2,}/g, ' ').trim();
      const safeRoot = smartTrimComplete(cleanNoShopee(rootSlide), 260);
      const safeReply = cleanNoShopee(replySlide || `Buat yang nyari "${pName}", detail lengkapnya udah kutaruh di web katalog bio (jualan-gue.vercel.app).`);
      const finalReply = safeReply.includes('jualan-gue.vercel.app')
        ? safeReply
        : `${safeReply} (detail di jualan-gue.vercel.app)`.trim();

      const draftMicro = {
        title: `${pName} (Micro Affiliate)`,
        topic: pName,
        format_type: 'micro_affiliate',
        product_name: pName,
        product_url: pUrl,
        topic_tag: product.category || 'rekomendasi',
        slides: [safeRoot, finalReply],
      };

      const dedupMicro = checkContentDeduplication(draftMicro, recentStories);
      if (dedupMicro.passed) {
        const zuraMicro = await consultZuraForStory({
          topic: draftMicro.topic,
          formatType: 'micro_affiliate',
          productName: pName,
          productUrl: pUrl,
          slides: draftMicro.slides,
          city: '',
        });
        if (zuraMicro && zuraMicro.isApproved !== false) {
          const zSlides = (Array.isArray(zuraMicro.slides) && zuraMicro.slides.length > 0)
            ? zuraMicro.slides.map(cleanNoShopee).filter(Boolean)
            : draftMicro.slides;
          return {
            ...draftMicro,
            slides: zSlides,
            qcScore: 9.2,
            qcNotes: `[MicroAffiliate + Zura] Bio catalog funnel (zero raw Shopee URL in body). ${zuraMicro.notes || ''}`.trim(),
          };
        }
        console.warn('[EditorialBoard] micro_affiliate diveto oleh Zura, fallback ke hot_take.');
      } else {
        console.warn('[EditorialBoard] micro_affiliate ditolak dedup:', dedupMicro.reason);
      }
    }
    // Fallback ke hot_take jika product_bank kosong
    formatType = 'hot_take';
  }

  // Legacy explicit-topic path (only if explicitly invoked by a manual topic/format test)
  if (formatType && formatType !== 'story_affiliate') {
    const { generateMixedPost } = require('./contentMixer');
    const maxMixedAttempts = 3;

    for (let att = 1; att <= maxMixedAttempts; att++) {
      const mixed = await generateMixedPost(formatType, storyOpts);
      const dedupCheck = checkContentDeduplication(mixed, recentStories);

      if (!dedupCheck.passed) {
        console.warn(`[EditorialBoard] Format ${formatType} percobaan ${att}/${maxMixedAttempts} ditolak deduplikasi: ${dedupCheck.reason}`);
        continue;
      }

      const zuraVerdict = await consultZuraForStory({
        topic: mixed.topic || mixed.title,
        formatType: mixed.format_type || formatType,
        productName: mixed.product_name || mixed.productName,
        productUrl: mixed.product_url || mixed.productUrl,
        slides: mixed.slides,
        city: mixed.city || ''
      });

      if (zuraVerdict && zuraVerdict.isApproved === false) {
        console.warn(`[EditorialBoard] ⛔ Postingan (${formatType}) diveto oleh Zura: ${zuraVerdict.notes}`);
        continue;
      }

      return {
        ...mixed,
        product_name: zuraVerdict?.productName || mixed.product_name || mixed.productName || null,
        product_url: zuraVerdict?.productUrl || mixed.product_url || mixed.productUrl || null,
        slides: (zuraVerdict && zuraVerdict.slides && zuraVerdict.slides.length > 0) ? zuraVerdict.slides : mixed.slides,
        qcScore: 9.2,
        qcNotes: `[ContentMixer + Zura] ${zuraVerdict?.notes || 'Lolos uji orisinalitas & otorisasi Zura.'}`
      };
    }

    throw new Error(`Semua ${maxMixedAttempts} percobaan format ${formatType} ditolak deduplikasi atau Zura Gatekeeper.`);
  }

  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`[EditorialBoard] Memproduksi draf cerita (Percobaan ${attempt}/${maxAttempts})...`);
    const draft = await generateStory(storyOpts);
    draft.format_type = 'story_affiliate';

    const dedupCheck = checkContentDeduplication(draft, recentStories);
    if (!dedupCheck.passed) {
      console.warn(`[EditorialBoard] Draf percobaan ${attempt} ditolak filter deduplikasi: ${dedupCheck.reason}`);
      continue;
    }

    // Unified single QC pass via Zura Gatekeeper (eliminates redundant double LLM QC per attempt)
    const zuraVerdict = await consultZuraForStory({
      topic: draft.topic,
      formatType: draft.format_type || 'story',
      productName: draft.product_name || draft.productName,
      productUrl: draft.product_url || draft.productUrl,
      slides: draft.slides,
      city: draft.city || ''
    });

    if (zuraVerdict && zuraVerdict.isApproved === false) {
      console.warn(`[EditorialBoard] ⛔ Draf percobaan ${attempt} diveto oleh Zura: ${zuraVerdict.notes}. Mengulang generasi draf baru...`);
      continue;
    }

    return {
      ...draft,
      product_name: zuraVerdict?.productName || draft.product_name || draft.productName || null,
      product_url: zuraVerdict?.productUrl || draft.product_url || draft.productUrl || null,
      slides: (zuraVerdict && zuraVerdict.slides && zuraVerdict.slides.length > 0) ? zuraVerdict.slides : draft.slides,
      qcScore: Number(zuraVerdict?.score || zuraVerdict?.qcScore || 8.5),
      qcNotes: `[Zura Unified QC] ${zuraVerdict?.notes || 'Lolos filter deduplikasi & Zura Gatekeeper.'}`
    };
  }

  throw new Error(`Draf story_affiliate ditolak setelah ${maxAttempts} percobaan (deduplikasi/QC/Zura).`);
}

/**
 * Pengisi Stok Otomatis (Autonomous Stockpile Replenisher)
 * Memastikan minimal ada TARGET_BUFFER konten siap tayang di antrean database.
 * Default 18 konten (~3 hari buffer untuk 6x posting sehari).
 */
async function replenishStockBuffer(targetBuffer = 18) {
  // Default to 'node' so autonomous stockpile replenishment works without external Zura trigger
  const generationOwner = process.env.STORY_GENERATION_OWNER || 'node';
  if (generationOwner !== 'node') {
    console.log(`[EditorialBoard] Autonomous story generation delegated to '${generationOwner}'. Node generation bypassed.`);
    return { status: 'delegated_to_zura', added: 0, currentCount: db.getQueuedStoriesCount() };
  }

  if (isReplenishing) {
    console.log('[EditorialBoard] Proses replenish sedang berjalan di background, skip panggilan ganda.');
    return { status: 'busy', added: 0, currentCount: db.getQueuedStoriesCount() };
  }

  isReplenishing = true;
  try {
    const currentCount = db.getQueuedStoriesCount();
    console.log(`[EditorialBoard] Cek stok antrean: Ada ${currentCount} konten (Target buffer: ${targetBuffer}).`);

    if (currentCount >= targetBuffer) {
      return { status: 'full', added: 0, currentCount };
    }

    const needed = targetBuffer - currentCount;
    // Batasi maksimal 3 cerita per run agar tidak terkena rate limit
    const toCreate = Math.min(needed, 3);
    console.log(`[EditorialBoard] Memulai pembuatan ${toCreate} konten terkurasi baru...`);

    // Cek komposisi antrean yang sudah ada
    const breakdown = db.getQueuedFormatBreakdown ? db.getQueuedFormatBreakdown() : {};
    const affiliateCount = breakdown['story_affiliate'] || 0;
    const viralCount = (breakdown['hot_take'] || 0) + 
      (breakdown['menfess_spill'] || 0) + 
      (breakdown['receh_daily'] || 0) + 
      (breakdown['random_hobbies'] || 0) + 
      (breakdown['serialized_story'] || 0) + 
      (breakdown['financial_breakdown'] || 0);

    // Rotasi format berbasis DATA EMPIRIS:
    // 1. financial_breakdown (Avg 13.711 views, Max 73.280 views) - 50% alokasi
    // 2. hot_take (Avg 630 views, Max 3.506 views) - 25% alokasi
    // 3. menfess_spill (Debat komunitas) - 25% alokasi
    const provenViralRotation = [
      'micro_affiliate',
      'hot_take',
      'menfess_spill',
      'micro_affiliate',
      'single_life_update',
      'receh_daily'
    ];

    const inMemoryBatch = [];
    let addedCount = 0;
    for (let i = 0; i < toCreate; i++) {
      try {
        const chosenFormat = provenViralRotation[(currentCount + i) % provenViralRotation.length];

        // Terbuka mengikuti gelombang tren Threads Indonesia lintas niche
        const targetNicheType = 'wave_open';

        const story = await produceCuratedStory({ 
          formatType: chosenFormat,
          targetNicheType,
          inMemoryRecent: inMemoryBatch
        });

        inMemoryBatch.unshift(story); // update deduplication memory buffer

        // Pastikan slide 100% bersih dari label [Cerita Fiksi] / (Cerita Fiksi)
        const cleanSlides = (story.slides || []).map(s => 
          String(s)
            .replace(/\[\s*(Cerita Fiksi|Kiriman Warganet|Kisah Fiksi|Fiksi|Fiktif)\s*\]/gi, '')
            .replace(/\(\s*(Cerita Fiksi|Kiriman Warganet|Kisah Fiksi|Fiksi|Fiktif)\s*\)/gi, '')
            .trim()
        );

        const id = db.addStoryToQueue({
          title: story.title,
          topic: story.topic,
          slides: cleanSlides,
          productName: story.product_name,
          productUrl: story.product_url,
          scheduledFor: new Date().toISOString(),
          qcScore: story.qcScore,
          qcNotes: story.qcNotes,
          topicTag: story.topic_tag || story.topicTag || 'curhat',
          variant: story.variant || 'B',
          origin: story.origin || 'curation',
          formatType: story.format_type || chosenFormat
        });
        addedCount++;
        console.log(`[EditorialBoard] Konten #${id} (${story.format_type || chosenFormat}: "${story.title}") berhasil dikurasi & dimasukkan ke antrean!`);
        // Jeda 2 detik antar pembuatan
        await new Promise(r => setTimeout(r, 2000));
      } catch (err) {
        console.error(`[EditorialBoard] Gagal memproduksi konten ke-${i + 1}:`, err.message);
      }
    }

    const newTotal = db.getQueuedStoriesCount();
    console.log(`[EditorialBoard] Selesai replenish: Menambahkan ${addedCount} cerita. Total stok sekarang: ${newTotal}.`);
    return { status: 'success', added: addedCount, currentCount: newTotal };
  } finally {
    isReplenishing = false;
  }
}

/**
 * Autonomous Affiliate Link Health Patrol
 * Memeriksa semua link Shopee aktif di database.
 * Jika ada link toko yang tutup / error 404, nonaktifkan otomatis agar pembaca tidak kecewa.
 */
async function auditAffiliateLinks() {
  const products = db.getAllProducts();
  const deactivated = [];
  let failCounts = {};
  try {
    failCounts = JSON.parse(db.getSetting('AFFILIATE_AUDIT_FAILS', '{}'));
  } catch (_) {}

  for (const prod of products) {
    try {
      const res = await fetch(prod.affiliate_url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
        }
      });
      const finalUrl = res.url || '';
      // Abaikan HTTP 403 / 429 (tantangan anti-bot datacenter Shopee), hanya hitung 404/410/error_page nyata
      const isConfirmedDead = res.status === 404 || res.status === 410 || finalUrl.includes('error_page');
      if (isConfirmedDead) {
        const prevCount = Number(failCounts[prod.id] || 0) + 1;
        failCounts[prod.id] = prevCount;
        if (prevCount >= 2) {
          db.db.prepare('UPDATE product_bank SET active = 0 WHERE id = ?').run(prod.id);
          deactivated.push(prod.name);
          delete failCounts[prod.id];
          console.warn(`[AffiliatePatrol] Produk "${prod.name}" dinonaktifkan setelah ${prevCount}x error 404/error_page: ${finalUrl}`);

          try {
            const queuedWithProd = db.db.prepare(`
              SELECT id, slides_json FROM stories 
              WHERE status = 'queued' AND product_name = ?
            `).all(prod.name);

            for (const qs of queuedWithProd) {
              const rawSlides = JSON.parse(qs.slides_json);
              const cleanSlides = rawSlides.filter(s => !s.includes(prod.affiliate_url) && !s.includes('belinya di mana'));
              if (cleanSlides.length > 0) {
                db.db.prepare(`
                  UPDATE stories 
                  SET slides_json = ?, product_name = NULL, product_url = NULL 
                  WHERE id = ?
                `).run(JSON.stringify(cleanSlides), qs.id);
              } else {
                db.db.prepare(`UPDATE stories SET product_name = NULL, product_url = NULL WHERE id = ?`).run(qs.id);
              }
            }
          } catch (cleanErr) {
            console.warn('[AffiliatePatrol] Gagal membersihkan antrean:', cleanErr.message);
          }
        }
      } else if (res.ok || res.status === 403 || res.status === 429) {
        delete failCounts[prod.id];
      }
    } catch (e) {
      // Abaikan timeout sementara agar tidak salah menonaktifkan
    }
  }

  try {
    db.setSetting('AFFILIATE_AUDIT_FAILS', JSON.stringify(failCounts));
  } catch (_) {}

  return deactivated;
}

module.exports = {
  calculateJaccardSimilarity,
  calculateJaccardBigramSimilarity,
  checkContentDeduplication,
  evaluateStoryWithQC,
  produceCuratedStory,
  replenishStockBuffer,
  auditAffiliateLinks
};
