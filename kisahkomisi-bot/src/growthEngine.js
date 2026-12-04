const fs = require('fs');
const path = require('path');
const db = require('./database');
const { getAccountInsights, getMediaInsights, getActiveAccessToken } = require('./threads');
const { TOPICS } = require('./aiStory');
const { reportStoryOutcome } = require('./zuraGatekeeper');

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const SELF_USERNAME = (process.env.THREADS_USERNAME || 'kikipunyacerita').toLowerCase();

/**
 * Metrik `replies` dari Meta ikut menghitung part thread berantai & bump milik kita sendiri.
 * Fungsi ini menghitung balasan ASLI dari akun lain via endpoint conversation.
 * Return null jika gagal (agar tidak menimpa data dengan angka palsu).
 */
async function countRealReplies(mediaId, token) {
  try {
    const res = await fetch(`https://graph.threads.net/v1.0/${mediaId}/conversation?fields=username`, {
      headers: { 'Authorization': `Bearer ${token}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!Array.isArray(json.data)) return null;
    return json.data.filter(c => c.username && c.username.toLowerCase() !== SELF_USERNAME).length;
  } catch (e) {
    return null;
  }
}

/**
 * Mengambil dan menyimpan insight performa akun dan postingan ke database SQLite
 */
async function trackAllInsights() {
  const userId = process.env.THREADS_USER_ID;
  const token = getActiveAccessToken();

  if (!userId || !token) {
    throw new Error('Kredensial Threads API belum lengkap.');
  }

  const results = {
    account: null,
    postsTracked: 0,
    errors: []
  };

  // 1. Ambil & Simpan Account Insights
  try {
    const rawAccount = await getAccountInsights(userId, token);
    const metricsMap = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };

    if (rawAccount?.data) {
      for (const item of rawAccount.data) {
        const name = item.name;
        if (item.total_value && typeof item.total_value.value === 'number') {
          metricsMap[name] = item.total_value.value;
        } else if (Array.isArray(item.values) && item.values.length > 0) {
          // Ambil value hari terakhir
          const latestVal = item.values[item.values.length - 1];
          metricsMap[name] = latestVal.value || 0;
        }
      }
    }

    const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    db.upsertAccountInsight(todayDate, metricsMap, rawAccount);
    results.account = metricsMap;
    console.log(`[GrowthEngine] Account insights tersimpan untuk tanggal ${todayDate}:`, metricsMap);
  } catch (err) {
    if (err.message && (err.message.includes('API access blocked') || err.message.includes('code":200'))) {
      console.warn('[GrowthEngine] Meta Graph API memblokir endpoint insights. Akun Meta App saat ini belum memiliki izin threads_manage_insights.');
      results.errors.push('Permission threads_manage_insights belum aktif di Meta App.');
    } else {
      console.warn('[GrowthEngine] Gagal sinkronisasi account insights:', err.message);
      results.errors.push(`Account: ${err.message}`);
    }
  }

  // 2. Ambil & Simpan Post Insights untuk 25 cerita terbaru yang sudah tayang (feedback Zura dieksekusi sekuensial agar anti-OOM)
  const publishedStories = db.getRecentPublishedStories ? db.getRecentPublishedStories(25) : db.getAllPublishedStoriesWithMediaId();
  let feedbackSent = false;
  for (const story of publishedStories) {
    try {
      const rawPost = await getMediaInsights(story.threads_media_id, token);
      const postMetrics = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };

      if (rawPost?.data) {
        for (const item of rawPost.data) {
          const val = item.values?.[0]?.value || 0;
          if (item.name === 'views') postMetrics.views = val;
          if (item.name === 'likes') postMetrics.likes = val;
          if (item.name === 'replies' || item.name === 'thread_replies') postMetrics.replies = val;
          if (item.name === 'reposts') postMetrics.reposts = val;
          if (item.name === 'quotes') postMetrics.quotes = val;
        }
      }

      const realReplies = await countRealReplies(story.threads_media_id, token);
      if (realReplies !== null) postMetrics.replies = realReplies;

      db.upsertStoryInsight(story.id, story.threads_media_id, postMetrics);
      results.postsTracked++;

      if (!feedbackSent && (postMetrics.views > 0 || postMetrics.likes > 0)) {
        feedbackSent = true;
        await reportStoryOutcome({
          storyId: story.id,
          title: story.title,
          views: postMetrics.views,
          likes: postMetrics.likes,
          replies: postMetrics.replies,
          formatType: story.format_type || 'wave_native'
        });
      }
    } catch (err) {
      const msg = String(err?.message || err || '');
      results.errors.push(`story#${story.id}: ${msg.slice(0, 120)}`);
      if (/\[190\]|Session has expired|Error validating access token/i.test(msg)) {
        console.error('[GrowthEngine] 🚨 Meta Access Token expired saat tracking post insights:', msg);
        break;
      }
    }
  }

  console.log(`[GrowthEngine] Sukses tracking performa untuk ${results.postsTracked} postingan.`);

  // 3. Sinkronisasi performa per niche & jalankan evaluasi adaptive locking
  try {
    await syncNicheAnalytics();
    const lockEval = await evaluateAndLockWinningNiches();
    results.nicheEvolution = lockEval;
  } catch (neErr) {
    console.warn('[GrowthEngine] Gagal evaluasi niche locking:', neErr.message);
  }

  return results;
}

/**
 * Membangun memori kognitif dinamis (In-Context Empirical Learning) dari performa nyata di database.
 * Dipakai langsung oleh semua generator konten (aiStory, dailyLifeEngine, contentMixer) dan QC Kurator
 * agar sistem otomatis meniru pola pemenang (73rb views) dan menghindari pola yang flop (<15 views).
 */
function buildCognitiveTuningContext(targetFormat = null) {
  try {
    const allWinners = db.getWinningStoryExamples ? db.getWinningStoryExamples(8) : [];
    const flops = db.getUnderperformingStoryExamples ? db.getUnderperformingStoryExamples(3) : [];
    const formatStats = db.getFormatPerformanceStats ? db.getFormatPerformanceStats() : [];

    // Filter exemplars agar format non-gaji TIDAK diracuni contoh "Gaji X juta:"
    const filteredWinners = (targetFormat && targetFormat !== 'financial_breakdown')
      ? allWinners.filter(w => w.format_type !== 'financial_breakdown' && !/^\s*gaji\s+\d/i.test(w.firstSlide || ''))
      : allWinners;

    let dynamicRules = [];
    try {
      const rawRules = db.getSetting('DYNAMIC_TUNING_DIRECTIVES');
      if (rawRules) {
        const parsed = JSON.parse(rawRules);
        if (Array.isArray(parsed)) {
          dynamicRules = (targetFormat && targetFormat !== 'financial_breakdown')
            ? parsed.filter(r => !/gaji\s+x\s+juta|financial_breakdown\s+wajib/i.test(String(r)))
            : parsed;
        }
      }
    } catch (e) {}

    if (dynamicRules.length === 0) {
      dynamicRules = [
        'Tulis 100% seperti ketikan manusia asli warga Threads Indonesia: huruf kecil santai, kalimat mengalir alami, tidak kaku seperti berita atau laporan AI.',
        'Eksplor berbagai tema kehidupan urban, tren viral Threads, relasi, kebiasaan harian, dan kerja secara natural — JANGAN memaksakan topik gaji di setiap postingan.',
        'Jangan gunakan penutup template survei bot ("kalian tim A atau tim B? spill!"); tutup dengan celetukan jujur atau pertanyaan obrolan yang alami.'
      ];
    }

    let block = `\n=== MEMORI KOGNITIF AUTO-ADAPT (AKUN @kikipunyacerita) ===\n`;
    block += `ATURAN SELF-TUNING AKTIF:\n`;
    dynamicRules.slice(0, 4).forEach((r, idx) => {
      block += `${idx + 1}. ${r}\n`;
    });

    if (filteredWinners.length > 0) {
      block += `\nCONTOH POSTINGAN PEMENANG (TIRU ALUR NATURAL & HOOK MEMANCING OBROLAN, JANGAN COPY TEKSNYA):\n`;
      filteredWinners.slice(0, 2).forEach((w, idx) => {
        const snippet = (w.firstSlide || '').replace(/\s+/g, ' ').slice(0, 220);
        block += `- Winner #${idx + 1} (${w.views} views, ${w.replies} replies, format: ${w.format_type || 'story'}): "${snippet}"\n`;
      });
    }

    if (flops.length > 0) {
      block += `\nANTI-EXAMPLE / CONTOH FLOP (SEPI <15 VIEWS - HINDARI GAYA ABSTRAK/CRINGE SEPERTI INI):\n`;
      flops.slice(0, 2).forEach((f, idx) => {
        const snippet = (f.firstSlide || '').replace(/\s+/g, ' ').slice(0, 180);
        block += `- Flop #${idx + 1} (${f.views} views): "${snippet}"\n`;
      });
    }

    if (!targetFormat && formatStats.length > 0) {
      const topFmt = formatStats[0];
      block += `\nFORMAT PERFORMA TERTINGGI SAAT INI: ${topFmt.format_type} (Rata-rata ${topFmt.avg_views} views).\n`;
    }
    block += `=====================================================================\n`;
    return block;
  } catch (err) {
    console.warn('[GrowthEngine] Gagal menyusun cognitive tuning context:', err.message);
    return '';
  }
}

/**
 * Mengambil daftar topik prioritas gabungan (hasil sintesis AI + topik prioritas dari bank topik)
 */
function getAdaptivePriorityTopics() {
  const result = {
    generatedTopics: [],
    priorityBankTopics: [],
    winningFormats: []
  };
  try {
    const genRaw = db.getSetting('DYNAMIC_GENERATED_TOPICS');
    if (genRaw) {
      const parsed = JSON.parse(genRaw);
      if (Array.isArray(parsed)) result.generatedTopics = parsed.filter(Boolean);
    }
  } catch (e) {}

  try {
    const prioRaw = db.getSetting('PRIORITY_TOPICS');
    if (prioRaw) {
      const parsed = JSON.parse(prioRaw);
      if (Array.isArray(parsed)) result.priorityBankTopics = parsed.filter(Boolean);
    }
  } catch (e) {}

  try {
    const fmtRaw = db.getSetting('WINNING_FORMATS_RANK');
    if (fmtRaw) {
      const parsed = JSON.parse(fmtRaw);
      if (Array.isArray(parsed)) result.winningFormats = parsed.filter(Boolean);
    }
  } catch (e) {}

  return result;
}

/**
 * Menganalisis data performa nyata akun dan menyusun strategi pertumbuhan otomatis
 * (Self-Evolving Cognitive Loop: membandingkan post pemenang vs post flop, membaca komentar netizen,
 * merumuskan aturan penulisan baru, dan menciptakan topik baru berpotensi viral).
 */
async function analyzePerformanceAndStrategize() {
  const topStories = db.getWinningStoryExamples ? db.getWinningStoryExamples(5) : db.getTopPerformingStories(5);
  const flopStories = db.getUnderperformingStoryExamples ? db.getUnderperformingStoryExamples(5) : [];
  const formatStats = db.getFormatPerformanceStats ? db.getFormatPerformanceStats() : [];
  const recentComments = db.getRecentNetizenCommentsForIdeation ? db.getRecentNetizenCommentsForIdeation(8) : [];
  const latestAccount = db.getLatestAccountInsight() || { views: 0, likes: 0, replies: 0 };

  const prompt = `
Kamu adalah Cognitive Self-Tuning Engine & Chief Growth Strategist untuk akun Threads Indonesia @kikipunyacerita.
Tugasmu adalah melakukan bedah empiris (data-driven) antara postingan yang MELEDAK vs postingan yang FLOP (sepi), lalu memprogram ulang aturan penulisan AI dan melahirkan topik-topik baru yang memicu debat & perhitungan nyata warganet.

1. DATA AKUN TERKINI:
- Views Akun: ${latestAccount.views || 0} | Likes: ${latestAccount.likes || 0} | Replies: ${latestAccount.replies || 0}

2. PERFORMA PER FORMAT KONTEN:
${formatStats.map(f => `- Format "${f.format_type}": ${f.total_posts} post | Avg Views: ${f.avg_views} | Max Views: ${f.max_views} | Avg Replies: ${f.avg_replies}`).join('\n') || '- Belum ada data format'}

3. POSTINGAN PEMENANG (TERBUKTI VIRAL / VIEWS TERTINGGI):
${topStories.map((s, idx) => `${idx + 1}. [${s.format_type || 'story'}] Views: ${s.views} | Replies: ${s.replies} | Hook: "${(s.firstSlide || s.title || '').replace(/\s+/g, ' ').slice(0, 200)}"`).join('\n') || '- Belum ada post pemenang'}

4. POSTINGAN FLOP / GAGAL (VIEWS <= 15, SEPI INTERAKSI):
${flopStories.map((s, idx) => `${idx + 1}. [${s.format_type || 'story'}] Views: ${s.views} | Hook: "${(s.firstSlide || s.title || '').replace(/\s+/g, ' ').slice(0, 180)}"`).join('\n') || '- Tidak ada sampel flop'}

5. KOMENTAR ASLI NETIZEN TERBARU (Bahan Ideasi Topik Baru):
${recentComments.map((c, idx) => `- @${c.author_username}: "${String(c.comment_text).replace(/\s+/g, ' ').slice(0, 140)}"`).join('\n') || '- Belum ada komentar baru'}

6. DAFTAR BANK TOPIK STATIS:
${TOPICS.map(t => `  - ${t}`).join('\n')}

TUGAS KOGNITIF KAMU (TARGET KPI: EKSPLORASI MULTI-NICHE & INTERAKSI ALAMI):
1. Bandingkan secara tajam: Kenapa Postingan Pemenang bisa memancing diskusi sedangkan Postingan Flop sepi? (Perhatikan gaya ketikan manusia asli, kejelasan situasi, dan relevansi dengan tren Threads Indonesia terbaru).
2. PENTING (ANTI-STAGNASI NICHE): Akun @kikipunyacerita TIDAK BOLEH terkunci di 1 tema gaji/finansial saja! Cari sudut obrolan yang lagi ramai di Threads Indonesia (lifestyle, hubungan/kencan, drama sosial, budaya nongkrong/kafe, komuter/kota, dinamika kerja, hobi/olahraga, kebiasaan digital).
3. Rumuskan TEPAT 3 aturan instruksi gaya bahasa umum ("dynamic_prompt_rules") yang membuat tulisan terasa seperti curhatan/obrolan santai manusia di HP. DILARANG membuat aturan yang memaksa semua postingan memakai format "Gaji X juta di [Kota]:"!
4. Ciptakan 5 TOPIK BARU SPESIFIK ("generated_new_topics") LINTAS NICHE (maksimal 1 topik soal uang/gaji, 4 lainnya WAJIB tema non-gaji yang dekat sama keseharian audiens urban & tren sosmed; dilarang isu politik/kriminal).
5. Pilih 3-5 "recommended_priority_topics" dari Daftar Bank Topik Statis di atas yang beragam (bukan gaji semua).
6. Urutkan 3 format terbaik di "winning_formats" dengan menjaga keberagaman format.

Keluarkan HANYA JSON valid persis sesuai struktur ini:
{
  "summary": "Analisis tajam 1-2 kalimat membandingkan pola pemenang vs pola yang flop",
  "key_learnings": [
    "Observasi empiris 1",
    "Observasi empiris 2"
  ],
  "actionable_strategy": "Langkah adaptasi konkret yang langsung diterapkan sistem hari ini",
  "dynamic_prompt_rules": [
    "Aturan wajib 1 untuk penulis AI (gaya manusia santai & beragam)",
    "Aturan wajib 2 untuk penulis AI",
    "Aturan wajib 3 untuk penulis AI"
  ],
  "generated_new_topics": [
    "Topik baru spesifik 1 (non-gaji: gaya hidup / tren / budaya kerja)",
    "Topik baru spesifik 2 (relasi / kebiasaan sosial / urban)",
    "Topik baru spesifik 3 (kos / lingkungan / hobi / hiburan)",
    "Topik baru spesifik 4 (fenomena fyp / teknologi sehari-hari)",
    "Topik baru spesifik 5"
  ],
  "winning_formats": [
    "hot_take",
    "menfess_spill",
    "single_life_update"
  ],
  "recommended_priority_topics": [
    "Nama Topik dari Bank Statis 1",
    "Nama Topik dari Bank Statis 2"
  ]
}
`;

  let strategyData = null;
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

  // 1. Coba analisis via Groq 120B (Reasoning cepat & tajam)
  if (GROQ_API_KEY) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(18000),
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          temperature: 0.45
        })
      });

      if (res.ok) {
        const json = await res.json();
        const content = json.choices?.[0]?.message?.content;
        if (content) {
          strategyData = JSON.parse(content);
        }
      }
    } catch (e) {
      console.warn('[GrowthEngine] Groq strategy error:', e.message);
    }
  }

  // 2. Fallback ke Gemini
  if (!strategyData && GEMINI_API_KEY) {
    try {
      const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': GEMINI_API_KEY
        },
        signal: AbortSignal.timeout(18000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.45 }
        })
      });
      if (res.ok) {
        const json = await res.json();
        const parts = json.candidates?.[0]?.content?.parts || [];
        const content = parts.filter(p => !p.thought && p.text).map(p => p.text).join('');
        if (content) {
          strategyData = JSON.parse(content.replace(/```json/gi, '').replace(/```/g, '').trim());
        }
      }
    } catch (e) {
      console.warn('[GrowthEngine] Gemini strategy error:', e.message);
    }
  }

  // 3. Fallback ke OpenRouter
  if (!strategyData && OPENROUTER_API_KEY) {
    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          model: 'openrouter/free',
          messages: [{ role: 'user', content: prompt + '\n\nBalas HANYA string JSON.' }],
          temperature: 0.45
        })
      });

      if (res.ok) {
        const json = await res.json();
        const content = json.choices?.[0]?.message?.content;
        if (content) {
          const clean = content.replace(/```json/gi, '').replace(/```/g, '').trim();
          strategyData = JSON.parse(clean);
        }
      }
    } catch (e) {
      console.warn('[GrowthEngine] OpenRouter strategy error:', e.message);
    }
  }

  if (!strategyData) {
    strategyData = {
      summary: 'Akun terus mengeksplorasi isu viral FYP Threads lintas niche dengan bahasa percakapan alami yang memicu obrolan di kolom komentar.',
      key_learnings: [
        'Variasi topik harian (kerja, kosan, lifestyle, budaya urban) menjaga audiens tidak bosan dengan template gaji berulang.',
        'Kalimat pembuka spontan satu adegan konkret mendapat respons lebih baik daripada esai abstrak.'
      ],
      actionable_strategy: 'Ikuti tren real-time FYP Threads lintas niche dengan gaya tulisan kasual tanpa mengunci 1 topik terus-menerus.',
      dynamic_prompt_rules: [
        'Tulis 100% seperti ketikan manusia asli warga Threads Indonesia: huruf kecil santai, mengalir, jangan merangkum berita atau menjejalkan banyak angka kaku seperti robot.',
        'Tulis dengan sudut pandang yang jujur dan relatable lintas topik (lifestyle, kerja, hubungan, kosan, tren viral) tanpa memanggil diri sendiri Ki.',
        'Hindari penutup template "kalian tim A atau B? spill!"; gunakan pertanyaan debat natural atau celetukan jujur.'
      ],
      generated_new_topics: [
        'Kebiasaan nongkrong di coffee shop berjam-jam kerja remote modal satu kopi tapi colokan dipake tiga device',
        'Rekan kerja kirim chat jam 9 malam diawali "maaf ganggu" padahal besok pagi juga masih bisa dibahas',
        'FOMO ikut trend lari/olahraga weekend mahal dari outfit sampai sepatu tapi baru sebulan sepatunya pensiun',
        'Teman satu kontrakan yang AC kamarnya nyala 24 jam tapi giliran token bunyi minta patungan dibagi rata',
        'Kondangan di akhir bulan pas jadwal acara teman numpuk di satu minggu yang sama'
      ],
      winning_formats: [
        'hot_take',
        'menfess_spill',
        'single_life_update'
      ],
      recommended_priority_topics: [
        'Drama Token Listrik Jebol di Kontrakan (Teman sekamar nyalain AC 24 jam tapi maunya patungan listrik rata)',
        'Spill Kebiasaan Kerja Unik di Kantor yang Bikin Geleng-Geleng'
      ]
    };
  }

  // Simpan hasil strategi ke database
  db.recordStrategyLog(strategyData.summary, strategyData.actionable_strategy, strategyData.recommended_priority_topics);

  // 1. Simpan Dynamic Prompt Rules (filter aturan paksaan format Gaji X juta global)
  if (Array.isArray(strategyData.dynamic_prompt_rules) && strategyData.dynamic_prompt_rules.length > 0) {
    const cleanRules = strategyData.dynamic_prompt_rules
      .map(r => String(r).trim())
      .filter(r => r && !/gaji\s+x\s+juta|wajib dimulai dengan format/i.test(r))
      .slice(0, 5);
    if (cleanRules.length > 0) {
      db.setSetting('DYNAMIC_TUNING_DIRECTIVES', JSON.stringify(cleanRules));
      console.log('[GrowthEngine] 🧠 Dynamic Prompt Directives diperbarui otomatis:', cleanRules);
    }
  }

  // 2. Simpan Generated New Topics (Tanpa filter/guardrail topik)
  if (Array.isArray(strategyData.generated_new_topics) && strategyData.generated_new_topics.length > 0) {
    const cleanGenTopics = strategyData.generated_new_topics
      .map(t => String(t).trim())
      .filter(t => t.length >= 15)
      .slice(0, 8);
    if (cleanGenTopics.length > 0) {
      db.setSetting('DYNAMIC_GENERATED_TOPICS', JSON.stringify(cleanGenTopics));
      console.log('[GrowthEngine] 💡 Topik baru hasil sintesis AI disimpan:', cleanGenTopics);
    }
  }

  // 3. Simpan Winning Formats Rank
  if (Array.isArray(strategyData.winning_formats) && strategyData.winning_formats.length > 0) {
    db.setSetting('WINNING_FORMATS_RANK', JSON.stringify(strategyData.winning_formats));
  }

  // 4. Simpan Priority Topics (dukung match parsial ke TOPICS + terima topik AI yang bersih)
  const validTopics = Array.isArray(strategyData.recommended_priority_topics)
    ? strategyData.recommended_priority_topics
        .map(rec => String(rec || '').trim())
        .filter(rec => rec.length >= 10)
        .map(rec => TOPICS.find(t => t.toLowerCase() === rec.toLowerCase() || t.toLowerCase().includes(rec.toLowerCase().slice(0, 24))) || rec)
        .slice(0, 5)
    : [];
  strategyData.recommended_priority_topics = validTopics;
  if (validTopics.length > 0) {
    db.setSetting('PRIORITY_TOPICS', JSON.stringify(validTopics));
    console.log('[GrowthEngine] 🎯 Rekomendasi topik prioritas disinkronkan:', strategyData.recommended_priority_topics);
  }

  db.setSetting('LAST_COGNITIVE_TUNING_AT', new Date().toISOString());
  return strategyData;
}

/**
 * Normalisasi tag niche ke pilar standar
 */
function normalizeNicheTag(rawTag) {
  if (!rawTag) return 'curhat';
  const clean = String(rawTag).toLowerCase().split(/[|,/]/)[0].trim().replace(/[^a-z0-9_]/g, '');
  if (clean.includes('remote') || clean.includes('wfh') || clean.includes('tech') || clean.includes('freelance')) return 'remote_tech';
  if (clean.includes('setup') || clean.includes('meja') || clean.includes('ergonomic') || clean.includes('mouse') || clean.includes('monitor')) return 'workplace_setup';
  if (clean.includes('dilema') || clean.includes('politik') || clean.includes('promosi') || clean.includes('hrd')) return 'corporate_dilemma';
  if (clean.includes('digital') || clean.includes('fomo') || clean.includes('medsos') || clean.includes('paylater') || clean.includes('iphone')) return 'kultur_digital';
  if (clean.includes('taboo') || clean.includes('warisan') || clean.includes('resepsi') || clean.includes('nikah') || clean.includes('mertua')) return 'adulting_taboo';
  if (clean.includes('etika') || clean.includes('nepotisme') || clean.includes('firing') || clean.includes('bos') || clean.includes('tenggo')) return 'etika_karier';
  if (clean.includes('rantau') || clean.includes('perantauan') || clean.includes('daerah') || clean.includes('mudik') || clean.includes('bali')) return 'perantauan_daerah';
  if (clean.includes('finansial') || clean.includes('gaji') || clean.includes('ekonomi')) return 'finansial';
  if (clean.includes('krl') || clean.includes('komuter') || clean.includes('transportasi') || clean.includes('ojol')) return 'krl';
  if (clean.includes('kerja') || clean.includes('kantor') || clean.includes('lembur')) return 'duniakerja';
  if (clean.includes('kos') || clean.includes('kontrakan') || clean.includes('kamar')) return 'anakkos';
  if (clean.includes('relasi') || clean.includes('kencan') || clean.includes('pacar') || clean.includes('jodoh')) return 'relasi';
  if (clean.includes('tangga') || clean.includes('tetangga') || clean.includes('komplek')) return 'rumahtangga';
  if (clean.includes('belanja') || clean.includes('shopee') || clean.includes('lifestyle')) return 'lifestyle_belanja';
  if (clean.includes('radar') || clean.includes('viral') || clean.includes('tren')) return 'radar_viral';
  return clean || 'curhat';
}

/**
 * Sinkronisasi data analitik per niche dari data insight postingan nyata
 */
async function syncNicheAnalytics() {
  try {
    const rawData = db.db.prepare(`
      SELECT 
        s.topic_tag,
        COUNT(s.id) as post_count,
        COALESCE(SUM(si.views), 0) as sum_views,
        COALESCE(SUM(si.likes), 0) as sum_likes,
        COALESCE(SUM(si.replies), 0) as sum_replies
      FROM stories s
      LEFT JOIN story_insights si ON s.id = si.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
      GROUP BY s.topic_tag
    `).all();

    const nicheMap = {};
    for (const row of rawData) {
      const tag = normalizeNicheTag(row.topic_tag);
      if (!nicheMap[tag]) {
        nicheMap[tag] = { posts: 0, views: 0, likes: 0, replies: 0 };
      }
      nicheMap[tag].posts += row.post_count;
      nicheMap[tag].views += row.sum_views;
      nicheMap[tag].likes += row.sum_likes;
      nicheMap[tag].replies += row.sum_replies;
    }

    const upsertNiche = db.db.prepare(`
      INSERT INTO niche_analytics (niche_tag, category_label, total_posts, total_views, total_likes, total_replies, avg_views, avg_replies, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(niche_tag) DO UPDATE SET
        total_posts = excluded.total_posts,
        total_views = excluded.total_views,
        total_likes = excluded.total_likes,
        total_replies = excluded.total_replies,
        avg_views = excluded.avg_views,
        avg_replies = excluded.avg_replies,
        updated_at = CURRENT_TIMESTAMP
    `);

    for (const [tag, m] of Object.entries(nicheMap)) {
      const posts = Math.max(m.posts, 1);
      const avgViews = Number((m.views / posts).toFixed(1));
      const avgReplies = Number((m.replies / posts).toFixed(1));
      const label = tag.charAt(0).toUpperCase() + tag.slice(1);
      upsertNiche.run(tag, label, m.posts, m.views, m.likes, m.replies, avgViews, avgReplies);
    }

    console.log(`[GrowthEngine] Niche analytics tersinkronisasi untuk ${Object.keys(nicheMap).length} pilar niche.`);
    return nicheMap;
  } catch (err) {
    console.warn('[GrowthEngine] Gagal sync niche analytics:', err.message);
    return {};
  }
}

/**
 * Anti-Lock Exploration Mode untuk Akun Kedua:
 * Menjaga akun tetap terbuka terhadap eksplorasi lintas niche dan tren FYP Threads (Max Locked = 0),
 * sekaligus membuka kunci niche lama agar tidak terjebak echo chamber 1 tema.
 */
async function evaluateAndLockWinningNiches() {
  const allNiches = db.getAllNiches();
  if (allNiches.length === 0) return { locked: [], exploring: [] };

  const newlyUnlocked = [];
  for (const n of allNiches) {
    if (n.is_locked) {
      db.setNicheLock(n.niche_tag, false, 'Open Exploration Policy: Anti-Lock Lintas Niche Aktif');
      newlyUnlocked.push(n.niche_tag);
      console.log(`[GrowthEngine] 🔓 Membuka kunci niche "${n.niche_tag}" demi eksplorasi lintas tren Threads.`);
    }
  }

  const currentLocked = db.getLockedNiches();
  const currentExploring = db.getExploringNiches();

  return {
    newlyLocked: [],
    newlyUnlocked,
    currentLocked,
    currentExploring
  };
}

/**
 * KPI TARGET: minimal views per postingan (default 1000, bisa diubah lewat app_settings VIEW_TARGET)
 */
function getViewTarget() {
  const raw = Number(db.getSetting('VIEW_TARGET'));
  return Number.isFinite(raw) && raw > 0 ? raw : 1000;
}

/**
 * Hit-rate per format terhadap target views berbasis rolling window 14 hari (fallback 30d / all-time jika sampel < 5).
 * Skor Bayesian (hits+1)/(posts+2) agar postingan lama tidak memonopoli format selamanya.
 */
function getFormatHitRates(target = getViewTarget()) {
  try {
    let rows = db.db.prepare(`
      SELECT COALESCE(s.format_type, 'story_affiliate') as format_type,
             COUNT(s.id) as posts,
             SUM(CASE WHEN COALESCE(i.views, 0) >= ? THEN 1 ELSE 0 END) as hits,
             ROUND(AVG(COALESCE(i.views, 0)), 1) as avg_views
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
        AND datetime(s.published_at) >= datetime('now', '-14 days')
        AND datetime(s.published_at) <= datetime('now', '-6 hours')
      GROUP BY COALESCE(s.format_type, 'story_affiliate')
    `).all(target);

    const totalRecent = rows.reduce((acc, r) => acc + (r.posts || 0), 0);
    if (totalRecent < 5) {
      rows = db.db.prepare(`
        SELECT COALESCE(s.format_type, 'story_affiliate') as format_type,
               COUNT(s.id) as posts,
               SUM(CASE WHEN COALESCE(i.views, 0) >= ? THEN 1 ELSE 0 END) as hits,
               ROUND(AVG(COALESCE(i.views, 0)), 1) as avg_views
        FROM stories s
        LEFT JOIN story_insights i ON s.id = i.story_id
        WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
          AND datetime(s.published_at) <= datetime('now', '-6 hours')
        GROUP BY COALESCE(s.format_type, 'story_affiliate')
      `).all(target);
    }

    const map = {};
    for (const r of rows) {
      map[r.format_type] = {
        posts: r.posts,
        hits: r.hits || 0,
        avg_views: r.avg_views,
        score: ((r.hits || 0) + 1) / (r.posts + 2)
      };
    }
    return map;
  } catch (e) {
    return {};
  }
}

/**
 * Bandit Allocator berimbang: eksplor 35% + tanpa bias permanen ke 1 format gaji.
 */
function chooseAdaptiveFormat(candidates, fallback) {
  if (!Array.isArray(candidates) || candidates.length === 0) return fallback;
  const rates = getFormatHitRates();

  if (Math.random() < 0.35) {
    return candidates[Math.floor(Math.random() * candidates.length)];
  }
  let best = fallback;
  let bestScore = -1;
  for (const f of candidates) {
    const r = rates[f] || { score: 0.5, posts: 0 };
    const noise = (Math.random() - 0.5) * (1 / Math.sqrt((r.posts || 0) + 1)) * 0.35;
    const s = r.score + noise;
    if (s > bestScore) {
      bestScore = s;
      best = f;
    }
  }
  return best;
}

/**
 * Progress KPI 7 hari terakhir: berapa post yang tembus target views.
 */
function getKpiProgress(days = 7) {
  const target = getViewTarget();
  try {
    const rows = db.db.prepare(`
      SELECT s.id, s.title, s.format_type, COALESCE(i.views, 0) as views
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
        AND s.published_at >= datetime('now', '-' || ? || ' days')
      ORDER BY views DESC
    `).all(days);
    const hits = rows.filter(r => r.views >= target);
    return {
      target,
      days,
      total: rows.length,
      hits: hits.length,
      hitRate: rows.length > 0 ? Math.round((hits.length / rows.length) * 100) : 0,
      best: rows[0] || null,
      worst: rows[rows.length - 1] || null
    };
  } catch (e) {
    return { target, days, total: 0, hits: 0, hitRate: 0, best: null, worst: null };
  }
}

/**
 * Format laporan ringkas untuk dikirim ke Telegram admin
 */
async function generateInsightReportMarkdown() {
  const latestAccount = db.getLatestAccountInsight() || { views: 0, likes: 0, replies: 0 };
  const topStories = db.getTopPerformingStories(3);
  const latestStrategy = db.getLatestStrategyLog();
  const allNiches = db.getAllNiches();

  const currentUsername = process.env.THREADS_USERNAME || 'kikipunyacerita';
  let msg = `📊 *LAPORAN INSIGHT & PERFORMA THREADS (@${currentUsername})*\n`;
  msg += `📅 _Data Sinkronisasi Meta Threads API_\n\n`;

  msg += `📈 *Metrik Akun Terkini:*\n`;
  msg += `• Total Penayangan (*Views*): *${latestAccount.views || 0} tayangan*\n`;
  msg += `• Total Interaksi (*Likes*): *${latestAccount.likes || 0} likes*\n`;
  msg += `• Total Diskusi (*Replies*): *${latestAccount.replies || 0} balasan*\n\n`;

  const kpi = getKpiProgress(7);
  msg += `🎯 *KPI Target ${kpi.target} Views/Post (7 Hari):*\n`;
  msg += `• Tembus target: *${kpi.hits}/${kpi.total} post* (${kpi.hitRate}%)\n`;
  if (kpi.best) msg += `• Terbaik: ${kpi.best.views} views (${kpi.best.format_type || 'story'})\n`;
  msg += `\n`;

  if (topStories.length > 0 && topStories[0].views > 0) {
    msg += `🏆 *Top Cerita Paling Banyak Dilihat:*\n`;
    topStories.forEach((s, idx) => {
      msg += `${idx + 1}. *${s.title}*\n`;
      msg += `   👀 ${s.views} views | ❤️ ${s.likes} likes | 💬 ${s.replies} replies\n`;
    });
    msg += `\n`;
  }

  // Dashboard Algoritma Multi-Niche & Wave-Riding
  if (allNiches.length > 0) {
    const locked = allNiches.filter(n => n.is_locked);
    const exploring = allNiches.filter(n => !n.is_locked);

    msg += `🎯 *Algoritma Multi-Niche & Wave-Riding:*\n`;
    msg += `🔒 *Pilar Viral Terkunci (50% Slot):*\n`;
    if (locked.length > 0) {
      locked.forEach(n => {
        msg += `• \`#${n.niche_tag}\` (${n.avg_views} avg views, ${n.total_posts} posts) ${n.lock_reason ? `- _${n.lock_reason}_` : ''}\n`;
      });
    } else {
      msg += `_Belum ada niche terkunci._\n`;
    }

    msg += `\n🌊 *Eksplorasi Gelombang Baru (50% Slot):*\n`;
    if (exploring.length > 0) {
      exploring.slice(0, 5).forEach(n => {
        msg += `• \`#${n.niche_tag}\` (${n.avg_views} avg views, ${n.total_posts} uji tayang)\n`;
      });
    } else {
      msg += `_Semua niche sedang terkunci._\n`;
    }
    msg += `\n`;
  }

  if (latestStrategy) {
    msg += `💡 *Strategi Optimasi Otomatis (Cognitive Self-Tuning):*\n`;
    msg += `• *Evaluasi*: ${latestStrategy.summary}\n`;
    msg += `• *Rencana Aksi*: ${latestStrategy.recommendations}\n`;
  }

  try {
    const rawRules = db.getSetting('DYNAMIC_TUNING_DIRECTIVES');
    if (rawRules) {
      const rules = JSON.parse(rawRules);
      if (Array.isArray(rules) && rules.length > 0) {
        msg += `\n🧠 *Aturan Self-Tuning Aktif (Disuntik ke Prompt AI):*\n`;
        rules.slice(0, 3).forEach((r, idx) => {
          msg += `${idx + 1}. _${r}_\n`;
        });
      }
    }
  } catch (e) {}

  msg += `\n_Sistem autopilot belajar dari data nyata (Winner vs Flop) dan memperbarui instruksi penulisan secara otomatis._`;
  return msg;
}

/**
 * Menghitung kuota & hak tayang affiliate adaptif per hari berdasarkan traksi algoritma & views nyata.
 * 
 * Filosofi:
 * - Baseline (Tier 1: BASELINE): 1 slot affiliate/hari (Slot 5 Malam Santai). 5 slot lainnya 100% organik link-free
 *   untuk meloloskan akun dari penalti de-ranking link eksternal Meta Threads.
 * - Naik ke 2 slot/hari (Tier 2: MOMENTUM): Terbuka untuk Slot 3 (Makan Siang) + Slot 5 (Malam Santai) jika
 *   akun menunjukkan momentum sehat (views postingan baru >= 250, atau ada postingan hari ini >= 75 views, atau replies >= 5).
 * - Naik ke 3 slot/hari (Tier 3: SURGE): Terbuka untuk Slot 3, 5, dan 6 jika akun sedang VIRAL (ada postingan >= 1.000 views
 *   sesuai target KPI, atau total daily views akun >= 1.000).
 */
function getAdaptiveAffiliateStatus() {
  try {
    const manualQuota = db.getSetting('MANUAL_AFFILIATE_QUOTA');
    if (manualQuota && ['1', '2', '3'].includes(String(manualQuota))) {
      const q = parseInt(manualQuota, 10);
      const allowed = q === 3 ? [1, 2, 3] : (q === 2 ? [2, 3] : [3]);
      return {
        tier: 'MANUAL_OVERRIDE',
        quota: q,
        allowedSlots: allowed,
        reason: `Ditetapkan manual oleh user: ${q} slot affiliate/hari.`,
        metrics: {}
      };
    }

    const recentStories = db.getRecentPublishedStoriesWithInsights ? db.getRecentPublishedStoriesWithInsights(12) : [];
    const latestInsight = db.getLatestAccountInsight ? db.getLatestAccountInsight() : null;

    const maxRecentViews = recentStories.length ? Math.max(...recentStories.map(s => Number(s.views || 0))) : 0;
    const avgRecentViews = recentStories.length ? Math.round(recentStories.reduce((acc, s) => acc + Number(s.views || 0), 0) / recentStories.length) : 0;
    const maxRecentReplies = recentStories.length ? Math.max(...recentStories.map(s => Number(s.replies || 0))) : 0;
    const accountDailyViews = latestInsight ? Number(latestInsight.views || 0) : 0;

    const latestPost = recentStories[0] || null;
    const latestPostViews = latestPost ? Number(latestPost.views || 0) : 0;
    const latestPostReplies = latestPost ? Number(latestPost.replies || 0) : 0;

    // TIER 3: VIRAL SURGE (Slot 2 & 3 diarahkan ke web katalog jualan-gue.vercel.app)
    if (maxRecentViews >= 1000) {
      return {
        tier: 'SURGE',
        quota: 2,
        allowedSlots: [2, 3],
        reason: `Viral surge aktif! Postingan terbaru tembus >= 1.000 views (Max: ${maxRecentViews}, Akun: ${accountDailyViews}). Slot 2 & 3 dibuka untuk giring opini ke web katalog jualan-gue.vercel.app (Slot 1 tetap 100% organik kejar insight).`,
        metrics: { maxRecentViews, avgRecentViews, maxRecentReplies, accountDailyViews, latestPostViews }
      };
    }

    // TIER 2: MOMENTUM (1 Slot: Slot 3 Malam Prime Time)
    if (maxRecentViews >= 500 || avgRecentViews >= 250 || maxRecentReplies >= 8) {
      return {
        tier: 'MOMENTUM',
        quota: 1,
        allowedSlots: [3],
        reason: `Traksi momentum mulai kebentuk (Max views: ${maxRecentViews}, Avg: ${avgRecentViews}, Replies: ${maxRecentReplies}). Kuota 1 slot (Slot 3 Malam) untuk giring opini halus ke web katalog jualan-gue.vercel.app.`,
        metrics: { maxRecentViews, avgRecentViews, maxRecentReplies, accountDailyViews, latestPostViews }
      };
    }

    // TIER 1: BASELINE (Insight-First Mode: 0 slot jualan di utas utama)
    return {
      tier: 'BASELINE',
      quota: 0,
      allowedSlots: [],
      reason: `Mode Kejar Insight Dulu (Max views: ${maxRecentViews} < 500). 100% slot fokus kejar views & interaksi organik tanpa jualan di utas utama. Produk tetap disiapkan untuk susulan (bump/reply) kalau views naik menuju web katalog jualan-gue.vercel.app.`,
      metrics: { maxRecentViews, avgRecentViews, maxRecentReplies, accountDailyViews, latestPostViews }
    };
  } catch (err) {
    return {
      tier: 'BASELINE',
      quota: 0,
      allowedSlots: [],
      reason: `Fallback fail-safe tanpa iklan: ${err.message}`,
      metrics: {}
    };
  }
}

module.exports = {
  trackAllInsights,
  analyzePerformanceAndStrategize,
  generateInsightReportMarkdown,
  countRealReplies,
  syncNicheAnalytics,
  evaluateAndLockWinningNiches,
  normalizeNicheTag,
  buildCognitiveTuningContext,
  getAdaptivePriorityTopics,
  getViewTarget,
  getFormatHitRates,
  chooseAdaptiveFormat,
  getKpiProgress,
  getAdaptiveAffiliateStatus
};
