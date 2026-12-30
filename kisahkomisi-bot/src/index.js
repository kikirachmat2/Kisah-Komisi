const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const fs = require('fs');
const { Telegraf } = require('telegraf');
const cron = require('node-cron');
const humanizerCritic = require('./humanizerCritic');
const db = require('./database');

// ==========================================
// INBOX WATCHER: SINGLE WRITER PATTERN FOR ZURA
// ==========================================
async function processInboxCandidates() {
  const inboxDir = path.resolve(__dirname, "../inbox");
  if (!fs.existsSync(inboxDir)) return;

  try {
    const { checkContentDeduplication } = require('./editorialBoard');
    const files = fs.readdirSync(inboxDir).filter(f => f.endsWith(".json"));
    for (const file of files) {
      const filePath = path.join(inboxDir, file);
      try {
        const raw = fs.readFileSync(filePath, "utf8");
        const candidate = JSON.parse(raw);
        if (candidate.title && candidate.slides) {
          const formatType = candidate.formatType || candidate.format_type || "hot_take";
          const topic = candidate.topic || candidate.title;
          const topicTag = candidate.topicTag || candidate.topic_tag || "threads";
          const dedup = checkContentDeduplication({
            title: candidate.title,
            topic,
            format_type: formatType,
            slides: candidate.slides
          });
          if (!dedup.passed) {
            console.warn(`[InboxWatcher] Melewati kandidat duplikat ${file}: ${dedup.reason}`);
            fs.unlinkSync(filePath);
            continue;
          }
          const storyId = db.addStoryToQueue({
            title: candidate.title,
            topic,
            slides: candidate.slides,
            productName: candidate.productName || null,
            productUrl: candidate.productUrl || null,
            scheduledFor: candidate.scheduledFor || "Slot Terjadwal",
            qcScore: candidate.qcScore || 95.0,
            qcNotes: candidate.qcNotes || "Ingested from Zura inbox candidate",
            origin: candidate.origin || "ZURA_AUTO",
            topicTag,
            variant: candidate.variant || "A",
            formatType
          });
          console.log(`[InboxWatcher] Sukses memindahkan kandidat cerita ${file} ke database sebagai Story #${storyId} (${formatType})`);
          fs.unlinkSync(filePath);
        }
      } catch (err) {
        console.error(`[InboxWatcher] Gagal memproses file ${file}:`, err.message);
        try { fs.renameSync(filePath, filePath + ".bad"); } catch (e) {}
      }
    }
  } catch (err) {
    console.error("[InboxWatcher] Error saat membaca inbox:", err.message);
  }
}

const { generateStory, processAnonymousStory } = require('./aiStory');
const { replenishStockBuffer, produceCuratedStory, auditAffiliateLinks } = require('./editorialBoard');
const { scanThreadsViralTrends, getActiveViralWaves } = require('./socialRadar');
const { startFleetHeartbeat, stopFleetHeartbeat, isSystemPaused, consultZuraForStory } = require('./zuraGatekeeper');
const growthEngine = require('./growthEngine');
const {
  trackAllInsights,
  analyzePerformanceAndStrategize,
  generateInsightReportMarkdown,
  syncNicheAnalytics,
  evaluateAndLockWinningNiches,
  chooseAdaptiveFormat,
  getKpiProgress,
  getFormatHitRates,
  getAdaptiveAffiliateStatus
} = growthEngine;
const { 
  publishStoryToThreads,
  publishTextPost,
  getPublishingLimit, 
  getActiveAccessToken, 
  refreshThreadsToken,
  deletePost,
  getPostUrl,
  getExternalReplyCount
} = require('./threads');
const { runAutoEngagementScan } = require('./autoReplyEngine');
const { executeThreadBump } = require('./threadBumper');
const { executeHotTake } = require('./hotTakesEngine');
const { executeDatabaseBackup } = require('./backupManager');
const { isSupabaseConfigured, syncStoriesToSupabase, generateSupabaseSchemaSql } = require('./supabaseSync');
const { processShopeeConversionReport } = require('./shopeeReconciler');
const { generateFinancialCardSvg, saveFinancialCard } = require('./cardGenerator');

const token = process.env.BOT_TOKEN;
const THREADS_USERNAME = process.env.THREADS_USERNAME || 'kikipunyacerita';

if (!token) {
  console.error('FATAL ERROR: BOT_TOKEN belum diset di file .env');
  process.exit(1);
}

const bot = new Telegraf(token);

// Middleware whitelist user (mendukung user ID angka maupun username @username, fail-closed jika kosong)
const allowedUsers = (process.env.ALLOWED_USERS || '')
  .split(',')
  .map(s => s.trim().replace(/^@/, '').toLowerCase())
  .filter(Boolean);

const fallbackAdminIds = [
  process.env.TELEGRAM_ADMIN_CHAT_ID,
  process.env.TELEGRAM_CHAT_ID,
  process.env.TELEGRAM_GROUP_CHAT_ID
]
  .filter(Boolean)
  .map(s => String(s).trim().toLowerCase());

bot.use(async (ctx, next) => {
  const fromId = ctx.from ? String(ctx.from.id).toLowerCase() : null;
  const chatId = ctx.chat ? String(ctx.chat.id).toLowerCase() : null;
  const username = ctx.from && ctx.from.username ? ctx.from.username.toLowerCase() : null;
  const effectiveAllowlist = allowedUsers.length > 0 ? allowedUsers : fallbackAdminIds;

  const isAllowed = effectiveAllowlist.length > 0 && (
    (fromId && effectiveAllowlist.includes(fromId)) ||
    (chatId && effectiveAllowlist.includes(chatId)) ||
    (username && effectiveAllowlist.includes(username))
  );

  if (!isAllowed) {
    console.warn(`[Security] Unauthorized access attempt from ID: ${fromId} chat=${chatId} (@${ctx.from?.username || 'no_username'})`);
    return ctx.reply('⚠️ Maaf, Anda tidak memiliki akses ke bot Kisah Komisi ini.');
  }

  // Simpan ID chat admin aktif terakhir agar cron job terjadwal bisa mengirim notifikasi
  if (ctx.chat?.id) {
    db.setSetting('LAST_ADMIN_CHAT_ID', ctx.chat.id);
  }

  return next();
});

// Format mata uang Rupiah
function formatRupiah(number) {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(number);
}

// Kirim notifikasi / alert ke Telegram War Room Group (Return boolean status)
// STRICT GUARD: DILARANG PC / DM ke akun pribadi Bos Kiki.
// Semua laporan, alert, naskah posting, dan metrik WAJIB masuk ke grup War Room saja menggunakan akun bot sendiri!
async function sendAdminAlert(text, extra = {}) {
  const targetChat = process.env.TELEGRAM_GROUP_CHAT_ID || '-5329037538';
  try {
    await bot.telegram.sendMessage(targetChat, text, { parse_mode: 'Markdown', ...extra });
    return true;
  } catch (e) {
    try {
      const plain = text.replace(/[*_`\[\]()]/g, '');
      const cleanExtra = { ...extra };
      delete cleanExtra.parse_mode;
      await bot.telegram.sendMessage(targetChat, plain, cleanExtra);
      return true;
    } catch (err2) {
      console.warn('[Telegram Group Alert] Gagal kirim pesan ke grup:', err2.message);
      return false;
    }
  }
}


// Helper untuk mengirim pesan markdown dengan aman (fallback plain text jika ada formatting error)
async function safeReplyMarkdown(ctx, text, extra = {}) {
  try {
    return await ctx.replyWithMarkdown(text, extra);
  } catch (err) {
    console.warn('[Telegram] Gagal replyWithMarkdown, fallback ke plain text:', err.message);
    const plain = text.replace(/[*_`\[\]()]/g, '');
    const cleanExtra = { ...extra };
    delete cleanExtra.parse_mode;
    return await ctx.reply(plain, cleanExtra);
  }
}

/**
 * Filter pra-publikasi: Membersihkan 100% label fiksi/AI dan delimiter tag sebelum dikirim ke Meta API
 */
function sanitizeStoryBeforePublish(story) {
  let parsedSlides = [];
  try {
    parsedSlides = typeof story.slides_json === 'string' ? JSON.parse(story.slides_json) : (story.slides || []);
  } catch (e) {
    parsedSlides = story.slides || [];
  }

  // Bersihkan segala bentuk label [Cerita Fiksi], (Cerita Fiksi), disclaimer fiksi/AI, dan frasa DM di semua slide
  const cleanSlides = parsedSlides.map(slide => {
    return (slide || '')
      .replace(/\[\s*(Cerita Fiksi|Kiriman Warganet|Kisah Fiksi|Fiksi|Fiktif)\s*\]/gi, '')
      .replace(/\(\s*(Cerita Fiksi|Kiriman Warganet|Kisah Fiksi|Fiksi|Fiktif)\s*\)/gi, '')
      .replace(/^.*?(disclaimer|catatan|peringatan)\s*:\s*.*?(fiksi|fiktif|karangan|buatan ai).*$/gim, '')
      .replace(/cerita ini (hanya )?(fiksi|rekaan|karangan|buatan ai)/gi, '')
      .replace(/\b(masuk\s*dm|kiriman\s*dm|spill\s*di\s*dm)\b/gi, 'denger dari obrolan sana-sini')
      .replace(/^[\s\n\r*_-]+/, '')
      .trim();
  }).filter(Boolean);

  // Bersihkan topic_tag dari delimiter pipe, koma, spasi
  let cleanTopicTag = null;
  if (story.topic_tag) {
    const firstTag = String(story.topic_tag).split(/[|,/]/)[0].trim();
    cleanTopicTag = firstTag.replace(/[^a-zA-Z0-9_]/g, '').substring(0, 50) || null;
  }

  return {
    ...story,
    slides: cleanSlides,
    topic_tag: cleanTopicTag
  };
}

// Kirim backup file database SQLite ke Telegram War Room Group
async function sendDatabaseBackup(targetChatId = null) {
  const res = await executeDatabaseBackup(bot, targetChatId);
  return res.success;
}

// Command: /start & /help
function renderHelpMenu(name = 'Kawan') {
  return (
    `👋 Halo *${name}*! Selamat datang di *Kisah Komisi Autopilot Engine*.\n\n` +
    `🚀 *Strategi Autopilot (6 Post/Hari + Jitter Alami):*\n` +
    `• *3 Slot Insight Organik*: Hot Take, Menfess Spill, Financial Breakdown (0% link, dongkrak jangkauan & repost)\n` +
    `• *3 Slot Shopee Affiliate*: Cerita kontekstual, anchoring under 50rb, 2-kubu closing bait\n\n` +
    `🤖 *Kontrol Otomatisasi Threads:*\n` +
    `• \`/radar\` : Intai gelombang viral terkini (Detik Finance, Trends ID, Comments)\n` +
    `• \`/target\` : Cek & atur KPI target minimal views/post (saat ini 1000 views)\n` +
    `• \`/autotune\` : Evaluasi performa winner vs flop & perbarui instruksi AI otomatis\n` +
    `• \`/insight\` : Cek analitik penayangan & evaluasi tren terkini\n` +
    `• \`/veto\` : Batalkan penerbitan draf dalam 3-jam deliberation window\n` +
    `• \`/bikin_cerita\` : AI buat 1 cerita menfess viral (Lolos Kurasi QC)\n` +
    `• \`/isi_stok\` : Trigger otomatis isi buffer stok (Target 18 konten / 3 hari)\n` +
    `• \`/stok\` : Cek status & komposisi buffer stok (Affiliate vs Viral)\n` +
    `• \`/post_sekarang\` : Terbitkan 1 konten antrean ke Threads sekarang\n` +
    `• \`/cek_limit\` : Cek sisa kuota posting & replies Meta Threads\n` +
    `• \`/status\` : Cek kesehatan sistem, token, & database\n\n` +
    `🔄 *Pemeliharaan & Keamanan:*\n` +
    `• \`/refresh_token\` : Perpanjang masa aktif token Threads (60 hari lagi)\n` +
    `• \`/backup\` : Download backup database SQLite langsung ke chat\n\n` +
    `🛍️ *Manajemen Link Shopee Affiliate:*\n` +
    `• \`/list_produk\` : Lihat semua link affiliate yang aktif\n` +
    `• \`/tambah_produk <Nama> | <Link>\` : Tambahkan link affiliate Shopee\n\n` +
    `💰 *Pencatatan Keuangan Manual:*\n` +
    `• \`/catat <proyek> | <nominal> | [klien]\` : Catat komisi manual\n` +
    `• \`/rekap\` : Lihat ringkasan pendapatan komisi`
  );
}

bot.start((ctx) => {
  const name = ctx.from?.first_name || 'Kawan';
  safeReplyMarkdown(ctx, renderHelpMenu(name));
});

bot.help((ctx) => {
  const name = ctx.from?.first_name || 'Kawan';
  safeReplyMarkdown(ctx, renderHelpMenu(name));
});

// Command: /status
bot.command('status', async (ctx) => {
  try {
    const queueCount = db.getQueuedStoriesCount();
    const productsCount = db.getAllProducts().length;
    const lastRefresh = db.getSetting('THREADS_TOKEN_REFRESHED_AT', 'Belum pernah di-refresh');
    const uptimeSec = Math.floor(process.uptime());
    const uptimeHours = Math.floor(uptimeSec / 3600);
    const uptimeMin = Math.floor((uptimeSec % 3600) / 60);

    let msg = `⚙️ *STATUS SISTEM KISAH KOMISI:*\n\n`;
    msg += `🟢 *Status Bot*: Aktif & Berjalan Normal\n`;
    msg += `⏱️ *Uptime Server*: ${uptimeHours} jam ${uptimeMin} menit\n`;
    msg += `📦 *Antrean Stok Cerita*: *${queueCount} cerita*\n`;
    msg += `🛍️ *Produk Affiliate*: *${productsCount} produk (100% Beku / Frozen selama Eksperimen)*\n`;
    msg += `🔑 *Terakhir Token Di-refresh*: ${lastRefresh}\n`;
    msg += `🛡️ *Jitter Posting*: Dinonaktifkan (0s - Presisi Waktu Eksperimen Paired A/B)\n`;
    msg += `⏳ *Deliberation Window*: Aktif (Preview draf staging dikirim 3 jam sebelum jam tayang)\n`;
    msg += `\n⏰ *Jadwal 3 Slot Harian + Delayed Cliffhanger (WIB):*\n• Slot 1: 07:30 WIB (Pagi Punchy - Staging: 04:30 WIB)\n• Slot 2: 12:15 WIB (Siang Financial - Staging: 09:15 WIB)\n• Slot 3: 19:45 WIB (Malam Cliffhanger - Staging: 16:45 WIB)\n• Fase 2: 21:00 WIB (Payoff Ending + Shopee Chained Reply)`;

    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error status:', err);
    ctx.reply(`❌ Gagal membaca status: ${err.message}`);
  }
});

// Command: /refresh_token
bot.command('refresh_token', async (ctx) => {
  await ctx.reply('⏳ Sedang menghubungi server Meta untuk me-refresh Access Token Threads...');
  try {
    const res = await refreshThreadsToken();
    const daysLeft = Math.round((res.expires_in || 5184000) / 86400);
    ctx.replyWithMarkdown(
      `🎉 *Token Threads Berhasil Diperpanjang!*\n\n` +
      `📅 *Masa Aktif*: Ditambah ~*${daysLeft} hari* ke depan\n` +
      `🔐 *Penyimpanan*: Token otomatis tersimpan aman di database SQLite dan akan digunakan untuk semua postingan berikutnya.`
    );
  } catch (err) {
    console.error('Error refresh_token command:', err);
    ctx.reply(`❌ Gagal refresh token: ${err.message}`);
  }
});

// Command: /set_token <token>
bot.command('set_token', async (ctx) => {
  const parts = ctx.message.text.split(/\s+/).filter(Boolean);
  const newToken = parts[1];
  if (!newToken) {
    return safeReplyMarkdown(ctx, '⚠️ Masukkan access token Threads yang baru.\nContoh: `/set_token THAAY...`');
  }

  db.setSetting('THREADS_ACCESS_TOKEN', newToken);
  db.setSetting('THREADS_TOKEN_REFRESHED_AT', new Date().toISOString());
  await safeReplyMarkdown(ctx, '✅ *Access Token Threads berhasil diperbarui di database!*\n\nCoba ketik `/status` atau `/post_sekarang` untuk memverifikasi.');
});

// Command: /hapus_post <mediaId>
bot.command('hapus_post', async (ctx) => {
  const parts = ctx.message.text.split(' ').filter(Boolean);
  const mediaId = parts[1];
  if (!mediaId) {
    return ctx.reply('⚠️ Masukkan Media ID postingan Threads yang ingin dihapus.\nContoh: `/hapus_post 18218227525358737`', { parse_mode: 'Markdown' });
  }

  await ctx.reply(`⏳ Menghapus postingan ID ${mediaId} dari Threads...`);
  try {
    await deletePost(mediaId);
    ctx.reply(`✅ Postingan Threads ID ${mediaId} berhasil dihapus dari akun!`);
  } catch (err) {
    console.error('Error hapus_post:', err.message);
    ctx.reply(`❌ Gagal menghapus postingan: ${err.message}\n\nCatatan: Jika error permission, token Anda perlu di-authorize ulang dengan scope threads_delete.`);
  }
});

// Command: /backup
bot.command('backup', async (ctx) => {
  await ctx.reply('⏳ Menyiapkan file backup terkompresi database SQLite (Kisah Komisi & Zura)...');
  const res = await executeDatabaseBackup(bot, ctx.chat.id);
  if (!res.success) {
    ctx.reply(`❌ Gagal membuat backup database: ${res.error || res.reason}`);
  }
});

// Command: /circuit (Cek status Meta API Circuit Breaker)
bot.command('circuit', (ctx) => {
  const status = db.getMetaCircuitBreakerStatus();
  if (status.active) {
    ctx.replyWithMarkdown(
      `🚨 *META CIRCUIT BREAKER: AKTIF (PAUSED)*\n\n` +
      `• *Sisa Waktu*: ${status.remainingMinutes} menit lagi\n` +
      `• *Berlaku Sampai*: ${status.until}\n` +
      `• *Penyebab*: \`${status.reason}\`\n\n` +
      `_Sistem menahan postingan dan auto-reply agar akun tidak terkena shadowban Meta._\n` +
      `Ketik \`/reset_circuit\` jika ingin membuka paksa.`
    );
  } else {
    ctx.replyWithMarkdown(`🟢 *META CIRCUIT BREAKER: NORMAL*\n\nTidak ada batasan rate limit atau spam block dari Meta Threads.`);
  }
});

// Command: /reset_circuit (Buka kunci paksa)
bot.command('reset_circuit', (ctx) => {
  db.clearMetaCircuitBreaker();
  ctx.reply('✅ Meta Circuit Breaker berhasil di-reset. Seluruh operasi normal kembali.');
});

// Command: /sync_supabase
bot.command('sync_supabase', async (ctx) => {
  await ctx.reply('⏳ Memeriksa koneksi & sinkronisasi Supabase Cloud...');
  const res = await syncStoriesToSupabase(30);
  if (!res.configured) {
    ctx.replyWithMarkdown(
      `ℹ️ *SUPABASE BELUM DIKONFIGURASI*\n\n` +
      `Untuk menghubungkan Web Studio / Cloud PostgreSQL:\n` +
      `1. Buat project baru di [supabase.com](https://supabase.com)\n` +
      `2. Buka SQL Editor & jalankan query schema.\n` +
      `3. Isi \`SUPABASE_URL\` & \`SUPABASE_KEY\` di file \`.env\`.\n\n` +
      `Ketik \`/supabase_schema\` untuk melihat script SQL DDL-nya.`
    );
  } else if (res.success === false) {
    ctx.reply(`⚠️ Gagal sync ke Supabase: ${res.error}`);
  } else {
    ctx.replyWithMarkdown(`✅ *Sinkronisasi Supabase Sukses!*\n\n• ${res.syncedCount} postingan berhasil di-mirror ke cloud.\n• Waktu: ${res.syncedAt}`);
  }
});

// Command: /supabase_schema
bot.command('supabase_schema', (ctx) => {
  const sql = generateSupabaseSchemaSql();
  ctx.replyWithMarkdown(`📋 *SUPABASE POSTGRESQL DDL:*\n\`\`\`sql\n${sql}\n\`\`\``);
});

// Command: /card_preview (Uji coba kartu visual SVG)
bot.command('card_preview', async (ctx) => {
  try {
    const cardRes = saveFinancialCard({
      title: 'Realita Gaji 6jt di Jakpus',
      salaryText: 'Gaji Bersih Rp 6.000.000 / Bulan',
      city: 'Jakarta Pusat',
      items: [
        { label: 'Kosan & Listrik', amount: 'Rp 1.800.000', pct: 30 },
        { label: 'Makan & Minum', amount: 'Rp 2.000.000', pct: 33 },
        { label: 'Transport KRL/Ojol', amount: 'Rp 500.000', pct: 8 },
        { label: 'Kirim Orang Tua', amount: 'Rp 1.000.000', pct: 17 },
        { label: 'Sisa Tabungan / Darurat', amount: 'Rp 700.000', pct: 12 }
      ],
      dilemaNote: 'Sisa 700rb buat bertahan hidup atau masih bisa mikirin investasi?'
    });

    await ctx.replyWithDocument({
      source: cardRes.path,
      filename: 'financial_breakdown_card.svg'
    }, {
      caption: '🎨 *Visual Card Preview (1080x1080)*\nFormat kartu grafis siap pakai untuk Carousel Meta Threads.'
    });
  } catch (e) {
    ctx.reply(`❌ Gagal render visual card: ${e.message}`);
  }
});

// Command: /render_card [id] (Render kartu visual SVG berdasarkan ID cerita atau draf finansial terbaru)
bot.command('render_card', async (ctx) => {
  try {
    const text = ctx.message.text || '';
    const args = text.split(/\s+/).slice(1);
    let storyId = args[0] ? parseInt(args[0], 10) : null;
    let story = null;

    if (storyId && !isNaN(storyId)) {
      story = db.getStoryById(storyId);
    } else {
      const allStories = db.getAllStories ? db.getAllStories(10) : [];
      story = allStories.find(s => s.financial_items_json || (s.format && s.format.includes('financial'))) || allStories[0];
    }

    let cardData = {
      title: story ? story.title : 'Breakdown Realita Gaji Jakarta',
      salaryText: 'Gaji Bersih Rp 6.000.000 / Bulan',
      city: 'Jakarta Pusat',
      items: [
        { label: 'Kosan & Listrik', amount: 'Rp 1.800.000', pct: 30 },
        { label: 'Makan & Minum', amount: 'Rp 2.000.000', pct: 33 },
        { label: 'Transport KRL/Ojol', amount: 'Rp 500.000', pct: 8 },
        { label: 'Kirim Orang Tua', amount: 'Rp 1.000.000', pct: 17 },
        { label: 'Sisa Tabungan / Darurat', amount: 'Rp 700.000', pct: 12 }
      ],
      dilemaNote: 'Sisa 700rb buat bertahan hidup atau masih bisa mikirin investasi?'
    };

    if (story && story.financial_items_json) {
      try {
        const parsed = JSON.parse(story.financial_items_json);
        if (parsed.items && Array.isArray(parsed.items)) cardData.items = parsed.items;
        if (parsed.salaryText) cardData.salaryText = parsed.salaryText;
        if (parsed.city) cardData.city = parsed.city;
        if (parsed.dilemaNote) cardData.dilemaNote = parsed.dilemaNote;
      } catch (e) {}
    }

    const cardRes = saveFinancialCard(cardData);
    await ctx.replyWithDocument({
      source: cardRes.path,
      filename: `financial_card_${story ? story.id : 'preview'}.svg`
    }, {
      caption: `🎨 *Visual Card Rendered (1080x1080)*\n` +
               `📖 *Story*: #${story ? story.id : 'Demo'} - ${cardData.title}\n` +
               `💰 *Salary*: ${cardData.salaryText}\n` +
               `📍 *City*: ${cardData.city}`
    });
  } catch (err) {
    ctx.reply(`❌ Gagal render card: ${err.message}`);
  }
});

// Upload listener: Dokumen CSV Shopee Affiliate Report
bot.on('document', async (ctx) => {
  const doc = ctx.message.document;
  const fileName = (doc.file_name || '').toLowerCase();

  if (fileName.endsWith('.csv')) {
    await ctx.reply(`📊 Mendeteksi file CSV: \`${doc.file_name}\`. Mengunduh & memproses rekonsiliasi komisi Shopee...`);
    try {
      const link = await ctx.telegram.getFileLink(doc.file_id);
      const res = await fetch(link.href);
      const text = await res.text();
      const report = processShopeeConversionReport(text);

      if (!report.success) {
        return ctx.reply(`⚠️ Gagal proses laporan: ${report.reason}`);
      }

      let summary = `🎉 *REKONSILIASI SHOPEE AFFILIATE SUKSES!*\n\n`;
      summary += `• *Total Transaksi*: ${report.totalOrders} pesanan\n`;
      summary += `• *Pesanan Selesai*: ${report.completedOrders} pesanan\n`;
      summary += `• *Total Komisi Cair*: *Rp ${report.totalCommissionIdr.toLocaleString('id-ID')}*\n`;
      if (report.pendingCommissionIdr > 0) {
        summary += `• *Komisi Pending*: Rp ${report.pendingCommissionIdr.toLocaleString('id-ID')}\n`;
      }
      summary += `\n🏆 *Top 3 Produk Penghasil Cuan:*\n`;
      report.topProducts.slice(0, 3).forEach((p, idx) => {
        summary += `${idx + 1}. *${p.name}* -> Rp ${p.commission.toLocaleString('id-ID')}\n`;
      });
      summary += `\n_Data komisi berhasil diserap ke memori analitik!_`;

      await safeReplyMarkdown(ctx, summary);
    } catch (e) {
      ctx.reply(`❌ Gagal membaca dokumen CSV: ${e.message}`);
    }
  }
});

// Command: /bikin_cerita
bot.command('bikin_cerita', async (ctx) => {
  await ctx.reply('⏳ Sedang memproduksi & mengurasi cerita menfess viral (Creator Gemini + QC Kurator Groq)...');
  try {
    const story = await produceCuratedStory();
    const id = db.addStoryToQueue({
      title: story.title,
      topic: story.topic,
      slides: story.slides,
      productName: story.product_name,
      productUrl: story.product_url,
      scheduledFor: new Date().toISOString(),
      qcScore: story.qcScore,
      qcNotes: story.qcNotes
    });

    let preview = `✅ *Cerita Baru Berhasil Dibuat & Lolos Kurasi!*\n\n`;
    preview += `🆔 *ID Antrean*: #${id}\n`;
    preview += `📖 *Judul*: ${story.title}\n`;
    preview += `🏷️ *Topik*: ${story.topic}\n`;
    preview += `⭐ *QC Score*: *${story.qcScore}/10*\n`;
    preview += `🧐 *Catatan Kurator*: _${story.qcNotes}_\n`;
    if (story.product_name) {
      preview += `🛍️ *Produk*: ${story.product_name}\n`;
      preview += `🔗 *Link*: ${story.product_url}\n`;
    } else {
      preview += `🛍️ *Produk*: _Murni Cerita (Tanpa Iklan)_\n`;
    }
    preview += `\n*Post Utama (Hook):*\n_"${story.slides[0]}"_\n\n`;
    preview += `*Total Bagian*: ${story.slides.length} Bagian (Chained Sequential)\n\n`;
    preview += `Gunakan \`/post_sekarang\` jika ingin langsung menerbitkan ke Threads sekarang!`;

    safeReplyMarkdown(ctx, preview);
  } catch (err) {
    console.error('Error bikin_cerita:', err);
    ctx.reply(`❌ Gagal membuat cerita: ${err.message}`);
  }
});

// Command: /curhat atau /submit_cerita (Olah DM warganet jadi thread berantai otomatis)
bot.command(['curhat', 'submit_cerita', 'dm'], async (ctx) => {
  const rawText = ctx.message.text.replace(/^\/(curhat|submit_cerita|dm)\s*/i, '').trim();

  if (!rawText || rawText.length < 15) {
    return ctx.reply(
      '💡 *Format Olah Curhat / Cerita DM Anonim:*\n\n' +
      'Ketik:\n`/curhat <isi cerita warganet dari DM>`\n\n' +
      'Contoh:\n' +
      '`/curhat Temen kantor gue mendadak dapet perpanjangan magang 3 bulan lagi padahal janjinya officer...`\n\n' +
      '🤖 *Sistem akan otomatis:*\n' +
      '1. Membaca & menyusun jadi thread bersambung (3-4 slide berantai).\n' +
      '2. Menuliskan hook menggantung & pertanyaan debat warganet.\n' +
      '3. Menaruh credit anonim di paling ujung slide terakhir:\n' +
      '   _"(cerita anonim dari obrolan warganet)"_\n' +
      '4. Masuk ke antrean stok siap tayang!',
      { parse_mode: 'Markdown' }
    );
  }

  await ctx.reply('⏳ Sedang membaca & mengolah cerita warganet jadi thread berantai (Add to thread)...');

  try {
    const story = await processAnonymousStory(rawText, { withProduct: false });

    const id = db.addStoryToQueue({
      title: story.title,
      topic: story.topic,
      slides: story.slides,
      productName: story.product_name,
      productUrl: story.product_url,
      scheduledFor: new Date().toISOString(),
      qcScore: 9.5,
      qcNotes: 'Cerita anonim kiriman warganet/DM diolah otomatis dengan credit di akhir',
      origin: 'community',
      topicTag: story.topicTag,
      variant: 'B',
      formatType: 'community_story'
    });

    let preview = `✅ *Cerita DM Warganet Berhasil Diolah & Masuk Antrean!*\n\n`;
    preview += `🆔 *ID Antrean*: #${id}\n`;
    preview += `📖 *Judul*: ${story.title}\n`;
    preview += `🏷️ *Topik*: ${story.topic}\n`;
    preview += `🧵 *Total Slide*: ${story.slides.length} Part (Add to thread berurutan)\n\n`;
    preview += `*Slide 1 (Hook Utama):*\n"${story.slides[0]}"\n\n`;
    preview += `*Slide Terakhir (Paling Ujung Belakang):*\n"${story.slides[story.slides.length - 1]}"\n\n`;
    preview += `Gunakan \`/post_sekarang\` jika ingin langsung menerbitkan ke Threads sekarang!`;

    safeReplyMarkdown(ctx, preview);
  } catch (err) {
    console.error('Error /curhat:', err);
    ctx.reply(`❌ Gagal mengolah cerita warganet: ${err.message}`);
  }
});

// Command: /isi_stok
bot.command('isi_stok', async (ctx) => {
  await ctx.reply('⏳ Menjalankan pengisian stok buffer otomatis (Target: 18 konten / 3 hari)...');
  try {
    const res = await replenishStockBuffer(18);
    if (res.status === 'full') {
      safeReplyMarkdown(ctx, `✅ *Stok Antrean Sudah Penuh!*\n\nSaat ini sudah ada *${res.currentCount} konten* terkurasi yang siap tayang.`);
    } else if (res.status === 'busy') {
      ctx.reply('⏳ Proses kurasi stok sedang berjalan di background, silakan tunggu sebentar.');
    } else {
      safeReplyMarkdown(ctx, `🎉 *Pengisian Stok Selesai!*\n\nBerhasil menambahkan *${res.added} konten baru* yang telah lolos QC.\nTotal stok siap tayang sekarang: *${res.currentCount} konten*.`);
    }
  } catch (err) {
    console.error('Error isi_stok:', err);
    ctx.reply(`❌ Gagal mengisi stok: ${err.message}`);
  }
});

// Command: /stok
bot.command('stok', (ctx) => {
  try {
    const count = db.getQueuedStoriesCount();
    const upcoming = db.getUpcomingStories(6);
    const breakdown = db.getQueuedFormatBreakdown ? db.getQueuedFormatBreakdown() : {};

    const affCount = breakdown['story_affiliate'] || 0;
    const hotCount = breakdown['hot_take'] || 0;
    const menfessCount = breakdown['menfess_spill'] || 0;
    const finCount = breakdown['financial_breakdown'] || 0;
    const viralCount = hotCount + menfessCount + finCount;

    let msg = `📦 *Status Buffer Stok Konten Autopilot:*\n`;
    msg += `Total Konten Siap Tayang: *${count} Konten* (Target: 18 / 3 Hari)\n`;
    msg += `Status Buffer: *${count >= 18 ? '🟢 PENUH & AMAN (3 Hari)' : (count >= 6 ? '🟡 CUKUP (1-2 Hari)' : '🔴 PERLU REPLENISH (Auto-Restock Aktif)')}*\n\n`;

    msg += `📊 *Komposisi Format:*\n`;
    msg += `• 🛍️ Shopee Affiliate Story: *${affCount}*\n`;
    msg += `• 🔥 Hot Takes (Organik): *${hotCount}*\n`;
    msg += `• 🗣️ Menfess Spill (Organik): *${menfessCount}*\n`;
    msg += `• 💸 Financial Breakdown (Organik): *${finCount}*\n`;
    msg += `_Rasio: ${affCount} Affiliate : ${viralCount} Viral Insight_\n\n`;

    if (upcoming.length > 0) {
      msg += `📋 *6 Konten Terdekat Siap Tayang:*\n`;
      upcoming.forEach(s => {
        let icon = '📖';
        if (s.format_type === 'hot_take') icon = '🔥';
        else if (s.format_type === 'menfess_spill') icon = '🗣️';
        else if (s.format_type === 'financial_breakdown') icon = '💸';

        const scoreTag = s.qc_score ? ` ⭐ ${s.qc_score}/10` : '';
        const prodTag = s.product_name ? ` [Shopee: ${s.product_name.slice(0, 15)}...]` : ' [0% Ad]';
        msg += `• ${icon} *#${s.id}* - ${s.title.slice(0, 32)}...${scoreTag}${prodTag}\n`;
      });
      msg += `\n⏰ *Jadwal Tayang (6x Sehari WIB - Rundown 50/50 Seimbang):*\n`;
      msg += `• 07:15 WIB: ☕ Life Update Kiki (0% Ad)\n`;
      msg += `• 10:00 WIB: ☕ Life Update Kiki (0% Ad)\n`;
      msg += `• 12:30 WIB: 📩 Cerita DM Anonim + Shopee Affiliate\n`;
      msg += `• 16:30 WIB: ☕ Life Update Kiki (0% Ad)\n`;
      msg += `• 19:30 WIB: 🛍️ Story + Shopee Affiliate\n`;
      msg += `• 21:45 WIB: 📩 Cerita DM Anonim + Shopee Affiliate\n\n`;
      msg += `_Setiap postingan memiliki random human jitter 10-30 menit (anti-ban Meta)._`;
    } else {
      msg += `_Antrean sedang kosong. Sistem autopilot akan segera mengisi otomatis di background, atau ketik \`/isi_stok\`!_`;
    }

    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error getStok:', err);
    ctx.reply('❌ Gagal memeriksa stok antrean.');
  }
});

// Command: /insight & /statistik
bot.command(['insight', 'statistik'], async (ctx) => {
  await ctx.reply('⏳ Menarik data analitik terbaru langsung dari Meta Threads API...');
  try {
    await trackAllInsights();
    await analyzePerformanceAndStrategize();
    const report = await generateInsightReportMarkdown();
    safeReplyMarkdown(ctx, report);
  } catch (err) {
    console.error('Error command insight:', err);
    ctx.reply(`❌ Gagal mengambil insight Threads: ${err.message}`);
  }
});

// Command: /target [angka] (Cek / ubah KPI minimal views per postingan)
bot.command('target', (ctx) => {
  try {
    const arg = Number(ctx.message.text.replace('/target', '').trim());
    if (Number.isFinite(arg) && arg > 0) {
      db.setSetting('VIEW_TARGET', String(Math.round(arg)));
    }
    const kpi = getKpiProgress(7);
    const rates = getFormatHitRates(kpi.target);

    let msg = `🎯 *KPI TARGET: ${kpi.target} VIEWS / POSTINGAN*\n\n`;
    msg += `📅 *7 Hari Terakhir:* ${kpi.hits}/${kpi.total} post tembus (${kpi.hitRate}%)\n`;
    if (kpi.best) msg += `🏆 Terbaik: *${kpi.best.views} views* — ${kpi.best.title}\n`;
    msg += `\n📊 *Hit-Rate per Format (semua waktu):*\n`;
    Object.entries(rates)
      .sort((a, b) => b[1].score - a[1].score)
      .forEach(([fmt, r]) => {
        msg += `• \`${fmt}\`: ${r.hits}/${r.posts} tembus | avg ${r.avg_views} views\n`;
      });
    msg += `\n_Bandit Allocator otomatis memberi slot organik lebih banyak ke format dengan hit-rate tertinggi._\n`;
    msg += `Ubah target: \`/target 1500\``;
    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    ctx.reply(`❌ Gagal membaca KPI: ${err.message}`);
  }
});

// Command: /affiliate & /monetisasi (Status & kuota affiliate adaptif)
bot.command(['affiliate', 'monetisasi'], (ctx) => {
  try {
    const { getAdaptiveAffiliateStatus } = require('./growthEngine');
    const status = getAdaptiveAffiliateStatus();
    const manual = db.getSetting('MANUAL_AFFILIATE_QUOTA');

    let msg = `🛍️ *MONETISASI ADAPTIF: ${status.quota} SLOT AFFILIATE / HARI*\n\n`;
    msg += `🎯 *Mode / Tier Saat Ini*: *${status.tier}* ${manual ? '_(Manual Override)_' : '_(Auto-Adaptive)_'}\n`;
    msg += `🛒 *Slot Affiliate Aktif*: ${status.allowedSlots.map(s => `Slot ${s}`).join(', ')}\n`;
    msg += `🌱 *Slot Organik (0% Link)*: ${[1, 2, 3, 4, 5, 6].filter(s => !status.allowedSlots.includes(s)).map(s => `Slot ${s}`).join(', ')}\n\n`;

    msg += `📊 *Kondisi & Indikator Algoritma:*\n`;
    msg += `• Max Views Post Terbaru: *${status.metrics.maxRecentViews || 0}*\n`;
    msg += `• Rata-rata Views Terbaru: *${status.metrics.avgRecentViews || 0}*\n`;
    msg += `• Views Akun Harian: *${status.metrics.accountDailyViews || 0}*\n`;
    msg += `• Post Terakhir: *${status.metrics.latestPostViews || 0} views*\n\n`;

    msg += `💡 *Logika Adaptasi:*\n_${status.reason}_\n\n`;
    msg += `🚦 *Ambang Batas Naik Slot Otomatis:*\n`;
    msg += `• *Tier 1 (1 Slot)*: Baseline pelindung jangkauan (<250 views).\n`;
    msg += `• *Tier 2 (2 Slot)*: Terbuka otomatis jika ada post >= 250 views atau post pagi >= 75 views.\n`;
    msg += `• *Tier 3 (3 Slot)*: Terbuka otomatis jika ada post >= 1.000 views (KPI meledak) atau views akun >= 1.000.\n\n`;
    msg += `⚙️ *Ubah Mode*: \`/setaffiliate auto\` (kembali otomatis), \`/setaffiliate 1\`, \`/setaffiliate 2\`, atau \`/setaffiliate 3\``;
    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    ctx.reply(`❌ Gagal membaca status affiliate: ${err.message}`);
  }
});

// Command: /setaffiliate [auto|1|2|3]
bot.command('setaffiliate', (ctx) => {
  try {
    const val = ctx.message.text.replace('/setaffiliate', '').trim().toLowerCase();
    if (val === 'auto' || val === 'reset') {
      db.setSetting('MANUAL_AFFILIATE_QUOTA', '');
      return ctx.reply('✅ Mode affiliate dikembalikan ke AUTO-ADAPTIF (Menyesuaikan views & performa algoritma secara dinamis). Ketik /affiliate untuk cek.');
    }
    if (['1', '2', '3'].includes(val)) {
      db.setSetting('MANUAL_AFFILIATE_QUOTA', val);
      return ctx.reply(`✅ Kuota affiliate berhasil dikunci manual ke ${val} slot per hari. Ketik /affiliate untuk cek.`);
    }
    ctx.reply('⚠️ Format salah. Gunakan:\n/setaffiliate auto (otomatis adaptif)\n/setaffiliate 1 (1 slot/hari)\n/setaffiliate 2 (2 slot/hari)\n/setaffiliate 3 (3 slot/hari)');
  } catch (err) {
    ctx.reply(`❌ Gagal mengubah kuota affiliate: ${err.message}`);
  }
});

// Command: /autotune & /evolve (Trigger & Inspeksi Otak Self-Tuning Kognitif)
bot.command(['autotune', 'evolve'], async (ctx) => {
  await ctx.reply('🧠 Menjalankan Cognitive Self-Tuning Engine (Menganalisis Winner vs Flop & Memperbarui Aturan Prompt AI)...');
  try {
    try { await trackAllInsights(); } catch (e) {}
    const strategy = await analyzePerformanceAndStrategize();
    const formatStats = db.getFormatPerformanceStats ? db.getFormatPerformanceStats() : [];

    let msg = `🧠 *COGNITIVE SELF-TUNING ENGINE ACTIVE*\n\n`;
    msg += `📊 *Evaluasi Empiris:*\n_${strategy.summary || '-'}_\n\n`;
    msg += `🎯 *Langkah Adaptasi:*\n_${strategy.actionable_strategy || '-'}_\n\n`;

    if (Array.isArray(strategy.dynamic_prompt_rules) && strategy.dynamic_prompt_rules.length > 0) {
      msg += `⚡ *Aturan Prompt Dinamis (Langsung Disuntik ke AI Generator):*\n`;
      strategy.dynamic_prompt_rules.forEach((r, i) => {
        msg += `${i + 1}. ${r}\n`;
      });
      msg += `\n`;
    }

    if (Array.isArray(strategy.generated_new_topics) && strategy.generated_new_topics.length > 0) {
      msg += `💡 *Topik Baru Hasil Sintesis Data Viral:*\n`;
      strategy.generated_new_topics.slice(0, 4).forEach((t, i) => {
        msg += `• ${t}\n`;
      });
      msg += `\n`;
    }

    if (formatStats.length > 0) {
      msg += `📈 *Ranking Format Berdasarkan Rata-rata Views:*\n`;
      formatStats.slice(0, 4).forEach((f, i) => {
        msg += `${i + 1}. \`${f.format_type}\`: *${f.avg_views} avg views* (max ${f.max_views}, ${f.total_posts} post)\n`;
      });
    }

    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error command autotune:', err);
    ctx.reply(`❌ Gagal menjalankan autotune: ${err.message}`);
  }
});

// Command: /radar & /ombak (Algorithmic Wave-Chaser Radar Real-time)
bot.command(['radar', 'ombak'], async (ctx) => {
  const text = (ctx.message?.text || '').toLowerCase();
  const isForce = text.includes('fresh') || text.includes('sync') || text.includes('update') || text.includes('scan');
  await ctx.reply(isForce ? '🌊 Mengintai radar isu real-time Indonesia (Detik Finance, Google Trends ID, Comments)...' : '🌊 Membaca gelombang tren Threads Indonesia terkini...');
  try {
    const { scanThreadsViralTrends, getActiveViralWaves } = require('./socialRadar');
    const waves = isForce ? await scanThreadsViralTrends(true) : getActiveViralWaves();

    if (!waves || waves.length === 0) {
      return ctx.reply('⚠️ Belum ada gelombang tren yang terdeteksi. Gunakan `/radar fresh` untuk force scan.');
    }

    let msg = `🌊 *ALGORITHMIC WAVE-CHASER RADAR*\n`;
    msg += `_Menunggangi isu & drama yang sedang naik daun di Threads Indonesia:_\n\n`;

    waves.forEach((w, i) => {
      msg += `*${i + 1}. ${w.title}*\n`;
      if (w.headline) msg += `📰 _Headline_: ${w.headline}\n`;
      msg += `📌 _Skenario_: ${w.topic}\n`;
      if (w.suggested_hook) msg += `🪝 _Hook_: \`${w.suggested_hook}\`\n`;
      msg += `🎯 _Format_: \`${w.suggested_format || 'financial_breakdown'}\` | _Niche_: \`#${w.topic_tag || 'finansial'}\`\n\n`;
    });

    msg += `_💡 Semua slot konten berikutnya otomatis mengutamakan gelombang ini._\n`;
    msg += `_Ketik \`/radar fresh\` untuk memindai ulang berita detik ini._`;

    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error command radar:', err);
    ctx.reply(`❌ Gagal membaca radar tren: ${err.message}`);
  }
});

// Command: /cek_limit
bot.command('cek_limit', async (ctx) => {
  const userId = process.env.THREADS_USER_ID;
  const token = getActiveAccessToken();
  if (!userId || !token) {
    return ctx.reply('⚠️ Kredensial Threads API belum lengkap di server!');
  }

  try {
    const limits = await getPublishingLimit(userId, token);
    const data = limits.data?.[0];
    if (!data) {
      return ctx.reply('❌ Gagal membaca limit Threads: ' + JSON.stringify(limits));
    }
    const postUsed = data.quota_usage || 0;
    const postMax = data.config?.quota_total || 250;
    const replyUsed = data.reply_quota_usage || 0;
    const replyMax = data.reply_config?.quota_total || 1000;

    let msg = `📊 *Status Kuota Meta Threads API (Rolling 24 Jam):*\n\n`;
    msg += `📝 *Post Utama (Feed)*:\n• Terpakai: *${postUsed}* dari max ${postMax}\n• Sisa Slot: *${postMax - postUsed} post*\n\n`;
    msg += `💬 *Replies (Lanjutan Cerita)*:\n• Terpakai: *${replyUsed}* dari max ${replyMax}\n• Sisa Slot: *${replyMax - replyUsed} replies*\n\n`;
    msg += `_Aturan Meta: 1 cerita hanya menghabiskan 1 slot Post Utama, sedangkan seluruh lanjutannya masuk ke kuota Replies._`;
    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error cek_limit:', err);
    ctx.reply(`❌ Gagal mengambil limit Threads: ${err.message}`);
  }
});

// Command: /list_produk
bot.command('list_produk', (ctx) => {
  try {
    const products = db.getAllProducts();
    if (products.length === 0) {
      return ctx.reply('⚠️ Belum ada produk affiliate di database. Gunakan /tambah_produk.');
    }
    let msg = `🛍️ *Daftar Produk Affiliate Shopee di Database:*\n\n`;
    products.forEach((p, idx) => {
      msg += `${idx + 1}. *${p.name}* (${p.category || 'Umum'})\n🔗 [Link Produk](${p.affiliate_url})\n\n`;
    });
    msg += `_Tambahkan link baru dengan cara:_\n\`/tambah_produk Nama Barang | https://s.shopee.co.id/xxx\``;
    safeReplyMarkdown(ctx, msg, { disable_web_page_preview: true });
  } catch (err) {
    console.error('Error list_produk:', err);
    ctx.reply('❌ Gagal mengambil daftar produk.');
  }
});

// Command: /tambah_produk <Nama Produk> | <Link Affiliate>
bot.command('tambah_produk', (ctx) => {
  const text = ctx.message.text.replace('/tambah_produk', '').trim();
  if (!text.includes('|')) {
    return safeReplyMarkdown(
      ctx,
      '⚠️ *Format salah!*\n\n' +
      'Gunakan format:\n' +
      '`/tambah_produk Nama Produk | Link Shopee Affiliate`\n\n' +
      'Contoh:\n' +
      '`/tambah_produk Sandal Slop Empuk Pria Wanita | https://s.shopee.co.id/abcxyz`'
    );
  }

  const [name, link] = text.split('|').map(s => s.trim());
  if (!name || !link) {
    return ctx.reply('⚠️ Nama produk dan link affiliate tidak boleh kosong!');
  }

  try {
    const newId = db.addProduct(name, link);
    safeReplyMarkdown(
      ctx,
      `✅ *Produk Affiliate Berhasil Ditambahkan!*\n\n` +
      `🆔 *ID*: #${newId}\n` +
      `📦 *Nama*: ${name}\n` +
      `🔗 *Link*: \`${link}\`\n\n` +
      `Produk ini akan otomatis diputar AI sebagai iklan selingan di cerita-cerita berikutnya!`
    );
  } catch (err) {
    console.error('Error tambah_produk:', err);
    ctx.reply(`❌ Gagal menambah produk: ${err.message}`);
  }
});

// Command: /niche (Dashboard Pilar Viral Terkunci & Eksplorasi)
bot.command('niche', (ctx) => {
  try {
    const allNiches = db.getAllNiches();
    const locked = allNiches.filter(n => n.is_locked);
    const exploring = allNiches.filter(n => !n.is_locked);

    let msg = `🎯 *STATUS ALGORITMA MULTI-NICHE & WAVE-RIDING*\n\n`;

    msg += `🔒 *Pilar Viral Terkunci (Slot Prioritas 50%):*\n`;
    if (locked.length > 0) {
      locked.forEach((n, idx) => {
        msg += `${idx + 1}. *#${n.niche_tag}* (${n.category_label})\n`;
        msg += `   👀 Avg: *${n.avg_views} views* | 📝 Total: ${n.total_posts} post | 💬 Avg: ${n.avg_replies} reply\n`;
        if (n.lock_reason) msg += `   📌 _Alasan: ${n.lock_reason}_\n`;
        msg += `\n`;
      });
    } else {
      msg += `_Belum ada niche terkunci._\n\n`;
    }

    msg += `🌊 *Pilar Eksplorasi Gelombang Baru (Slot Riset 50%):*\n`;
    if (exploring.length > 0) {
      exploring.forEach((n, idx) => {
        msg += `${idx + 1}. *#${n.niche_tag}* (${n.category_label})\n`;
        msg += `   👀 Avg: *${n.avg_views} views* | 📝 Diuji: ${n.total_posts} kali\n`;
      });
    } else {
      msg += `_Semua niche sedang terkunci._\n`;
    }

    msg += `\n💡 *Perintah Kontrol Owner:*\n`;
    msg += `• \`/lock <tag>\` : Kunci niche secara manual (misal: \`/lock krl\`)\n`;
    msg += `• \`/unlock <tag>\` : Buka kunci niche ke eksplorasi\n`;
    msg += `• \`/sync_niche\` : Jalankan sinkronisasi data analitik & evaluasi auto-lock sekarang`;

    safeReplyMarkdown(ctx, msg);
  } catch (err) {
    console.error('Error command /niche:', err);
    ctx.reply('❌ Gagal mengambil status niche.');
  }
});

// Command: /lock <tag>
bot.command('lock', (ctx) => {
  const tag = ctx.message.text.replace('/lock', '').trim().toLowerCase().replace(/^#/, '');
  if (!tag) {
    return ctx.reply('⚠️ Format salah! Gunakan: /lock <niche_tag> (contoh: /lock krl)');
  }

  try {
    const res = db.setNicheLock(tag, true, 'Manual Lock by Owner');
    if (res.changes > 0) {
      safeReplyMarkdown(ctx, `🔒 *Sukses!* Niche \`#${tag}\` berhasil DIKUNCI sebagai pilar viral tetap.`);
    } else {
      ctx.reply(`⚠️ Niche #${tag} tidak ditemukan di database analitik.`);
    }
  } catch (err) {
    ctx.reply(`❌ Gagal mengunci niche: ${err.message}`);
  }
});

// Command: /unlock <tag>
bot.command('unlock', (ctx) => {
  const tag = ctx.message.text.replace('/unlock', '').trim().toLowerCase().replace(/^#/, '');
  if (!tag) {
    return ctx.reply('⚠️ Format salah! Gunakan: /unlock <niche_tag> (contoh: /unlock rumahtangga)');
  }

  try {
    const res = db.setNicheLock(tag, false, 'Manual Unlock by Owner');
    if (res.changes > 0) {
      safeReplyMarkdown(ctx, `🌊 *Sukses!* Niche \`#${tag}\` dibuka kuncinya dan kembali ke rotasi eksplorasi gelombang baru.`);
    } else {
      ctx.reply(`⚠️ Niche #${tag} tidak ditemukan di database analitik.`);
    }
  } catch (err) {
    ctx.reply(`❌ Gagal membuka kunci niche: ${err.message}`);
  }
});

// Command: /sync_niche
bot.command('sync_niche', async (ctx) => {
  await ctx.reply('⏳ Menyinkronkan performa seluruh niche dari postingan nyata...');
  try {
    await syncNicheAnalytics();
    const evalResult = await evaluateAndLockWinningNiches();

    let reply = `✅ *Sinkronisasi Niche Selesai!*\n\n`;
    if (evalResult.newlyLocked && evalResult.newlyLocked.length > 0) {
      reply += `🚀 *Niche yang Baru Saja Terkunci Otomatis (Viral):*\n`;
      evalResult.newlyLocked.forEach(t => reply += `• \`#${t}\`\n`);
      reply += `\n`;
    }
    if (evalResult.newlyUnlocked && evalResult.newlyUnlocked.length > 0) {
      reply += `🌊 *Niche yang Mereda (Kembali ke Eksplorasi):*\n`;
      evalResult.newlyUnlocked.forEach(t => reply += `• \`#${t}\`\n`);
      reply += `\n`;
    }

    reply += `🔒 *Total Niche Terkunci Saat Ini*: ${evalResult.currentLocked.length}\n`;
    reply += `🌊 *Total Niche Eksplorasi*: ${evalResult.currentExploring.length}\n\n`;
    reply += `Ketik \`/niche\` untuk melihat tabel lengkap.`;

    safeReplyMarkdown(ctx, reply);
  } catch (err) {
    console.error('Error sync_niche:', err);
    ctx.reply(`❌ Gagal sinkronisasi niche: ${err.message}`);
  }
});

// Flag mutex untuk mencegah balapan (race condition) antar postingan
let isPostingInProgress = false;

// Command: /post_sekarang (Trigger Manual)
bot.command('post_sekarang', async (ctx) => {
  if (isPostingInProgress) {
    return ctx.reply('⏳ Sedang ada proses posting lain yang berjalan di background. Mohon tunggu.');
  }

  const userId = process.env.THREADS_USER_ID;
  const token = getActiveAccessToken();

  if (!userId || !token) {
    return ctx.reply('⚠️ Kredensial Threads API belum lengkap di server!');
  }

  const story = db.getNextQueuedStory();
  if (!story) {
    return ctx.reply('⚠️ Tidak ada cerita di antrean! Ketik /bikin_cerita dulu.');
  }

  isPostingInProgress = true;
  await ctx.reply(`🚀 Sedang mem-publish cerita: "${story.title}" ke akun Threads @${THREADS_USERNAME}...`);

  try {
    const cleanStory = sanitizeStoryBeforePublish(story);
    const parsedSlides = cleanStory.slides;
    const publishResult = await publishStoryToThreads(userId, token, {
      title: cleanStory.title,
      slides: parsedSlides,
      product_name: cleanStory.product_name,
      product_url: cleanStory.product_url,
      topic_tag: cleanStory.topic_tag || null
    });
    const postId = typeof publishResult === 'object' ? publishResult.rootPostId : publishResult;
    const lastId = typeof publishResult === 'object' ? publishResult.lastPostId : postId;
    const permalink = typeof publishResult === 'object' ? publishResult.permalink : `https://www.threads.net/@${THREADS_USERNAME}`;

    db.markStoryPublished(story.id, postId, lastId, permalink);

    safeReplyMarkdown(
      ctx,
      `🎉 *BERHASIL TAYANG DI THREADS!*\n\n` +
      `📖 *Judul*: ${story.title}\n` +
      `🆔 *Threads Post ID*: \`${postId}\`\n` +
      `🛒 *Struktur*: 1 Post Utama + ${parsedSlides.length - 1} Replies Berantai\n\n` +
      `🔗 [Buka Postingan Threads](${permalink})\n` +
      `Akun: *@${THREADS_USERNAME}*`
    );

    // Isi ulang stok di background
    replenishStockBuffer(9).catch(e => console.warn('[ManualPost] Auto-replenish error:', e.message));
  } catch (err) {
    console.error('Error post_sekarang:', err);
    db.markStoryFailed(story.id, err.message);
    ctx.reply(`❌ Gagal mem-publish ke Threads: ${err.message}`);
  } finally {
    isPostingInProgress = false;
  }
});

// Command: /catat
bot.command('catat', (ctx) => {
  const text = ctx.message.text.replace('/catat', '').trim();
  if (!text) {
    return ctx.reply('⚠️ Format: /catat Proyek | 500000 | Klien');
  }

  const parts = text.split('|').map(p => p.trim());
  const projectName = parts[0];
  const amount = Number(parts[1]?.replace(/[^0-9]/g, ''));
  const clientName = parts[2] || '-';

  if (!projectName || !amount || isNaN(amount)) {
    return ctx.reply('⚠️ Masukkan nama proyek dan nominal yang valid!');
  }

  const id = db.addCommission({
    userId: ctx.from.id,
    username: ctx.from.username || ctx.from.first_name,
    projectName,
    clientName,
    amount
  });

  safeReplyMarkdown(ctx, `✅ *Komisi #${id} Dicatat:* ${projectName} (${formatRupiah(amount)})`);
});

// Command: /rekap
bot.command('rekap', (ctx) => {
  const summary = db.getSummaryByUser(ctx.from.id);
  let total = 0;
  summary.forEach(s => total += s.total_amount);
  safeReplyMarkdown(ctx, `📊 *Rekap Komisi:* Total *${formatRupiah(total)}*`);
});

// Command: /veto (Veto Window Controller untuk 6 Slot Harian)
bot.command('veto', async (ctx) => {
  const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  const nowWIB = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' }));
  const currentHour = nowWIB.getHours();
  const currentMin = nowWIB.getMinutes();
  const currentTimeVal = currentHour * 60 + currentMin;

  const SLOTS = [
    { time: '07:30', vetoTime: '04:30', label: 'SLOT 1 - PAGI PUNCHY (07:30 WIB)' },
    { time: '12:15', vetoTime: '09:15', label: 'SLOT 2 - SIANG FINANCIAL (12:15 WIB)' },
    { time: '19:45', vetoTime: '16:45', label: 'SLOT 3 - MALAM CLIFFHANGER (19:45 WIB)' }
  ];

  let targetSlot = null;
  let targetLabel = '';

  // 1. Cek apakah saat ini berada dalam jendela veto aktif (vetoTime s/d postTime + 10 menit)
  for (const s of SLOTS) {
    const [vh, vm] = s.vetoTime.split(':').map(Number);
    const [ph, pm] = s.time.split(':').map(Number);
    const vetoVal = vh * 60 + vm;
    const postVal = ph * 60 + pm;

    if (currentTimeVal >= vetoVal && currentTimeVal <= postVal + 10) {
      targetSlot = s.time;
      targetLabel = s.label;
      break;
    }
  }

  // 2. Jika di luar jendela aktif, cari slot mendatang berikutnya hari ini
  if (!targetSlot) {
    for (const s of SLOTS) {
      const [ph, pm] = s.time.split(':').map(Number);
      const postVal = ph * 60 + pm;
      if (currentTimeVal < postVal) {
        targetSlot = s.time;
        targetLabel = s.label;
        break;
      }
    }
  }

  if (!targetSlot) {
    return safeReplyMarkdown(ctx, '⚠️ Tidak ada slot postingan hari ini yang masih pending untuk diveto.');
  }

  const vetoKey = `VETO_SLOT_${dateStr}_${targetSlot}`;
  db.setSetting(vetoKey, 'vetoed');

  safeReplyMarkdown(
    ctx,
    `🛑 *VETO BERHASIL DIAKTIFKAN!*\n\n` +
    `Slot tayang *${targetLabel}* (${dateStr}) telah *DIBATALKAN*.\n` +
    `Bot TIDAK akan memposting konten ini ke Threads.`
  );
});

// ==========================================
// 💬 COMMAND /bantu_komen (HUMAN-IN-THE-LOOP COMMENT ASSISTANT)
// Guardrails ketat: DILARANG mengarang pengalaman pribadi palsu atas nama owner!
// ==========================================
bot.command('bantu_komen', async (ctx) => {
  const input = ctx.message.text.replace('/bantu_komen', '').trim();
  if (!input) {
    return safeReplyMarkdown(
      ctx,
      '⚠️ *Format salah!*\n\n' +
      'Ketik `/bantu_komen <isi postingan warganet atau konteks curhat>`\n\n' +
      'Contoh:\n' +
      '`/bantu_komen Temen sekamar kosan suka minjem motor tapi bensin ga pernah diganti.`'
    );
  }

  await ctx.reply('✍️ Menyusun 2 draf komentar bernilai tambah (dengan guardrails pengalaman asli)...');

  const commentPrompt = `
Kamu adalah asisten komentar Threads untuk akun @${THREADS_USERNAME} (milik Kiki Rachmat).
Tugasmu adalah menyusun DUA (2) opsi draf balasan komentar yang bernilai tambah, santai, dan memancing percakapan balik warganet.

POSTINGAN SASARAN:
"${input}"

ATURAN GUARDRAILS KETAT (AMANAH OWNER):
1. DILARANG KERAS MENGARANG PENGALAMAN PRIBADI PALSU (seperti mengarang nama teman, pekerjaan fiktif, atau kejadian palsu), karena owner memposting atas nama dirinya sendiri.
2. Gunakan sudut pandang penanya yang penasaran, empati wajar, atau sudut pandang pihak ketiga.
3. JIKA memerlukan konteks pengalaman pribadi nyata, sediakan placeholder bertanda kurung siku seperti "[tambah pengalaman asli lo pas di kosan]" atau "[sebut nominal bensin]" agar diisi sendiri oleh owner sebelum diposting.
4. Gaya bahasa: santai, ceplas-ceplos warganet Threads Indonesia (lu-gue/aku-kamu, singkat, padat, tanpa penomoran).

Keluarkan HANYA JSON:
{
  "opsi_1": "Draf komentar 1 (fokus empati / pertanyaan penasaran)...",
  "opsi_2": "Draf komentar 2 (fokus tanggapan santai + placeholder pengalaman asli lo)..."
}
`;

  try {
    const { callSmartJson } = require('./llmPool');
    const llmRes = await callSmartJson(commentPrompt, { temperature: 0.7, timeoutMs: 10000 });
    const resultJson = llmRes ? llmRes.data : null;

    if (!resultJson || (!resultJson.opsi_1 && !resultJson.opsi_2)) {
      return ctx.reply('❌ Gagal menyusun komentar otomatis saat ini. Coba lagi sebentar.');
    }

    let replyMsg = `💬 *Draf Rekomendasi Komentar Threads:*\n\n`;
    if (resultJson.opsi_1) {
      replyMsg += `*Opsi 1 (Pertanyaan/Empati):*\n\`${resultJson.opsi_1}\`\n\n`;
    }
    if (resultJson.opsi_2) {
      replyMsg += `*Opsi 2 (Santai + Placeholder):*\n\`${resultJson.opsi_2}\`\n\n`;
    }
    replyMsg += `_Tips: Salin salah satu teks di atas, sesuaikan bagian [tanda kurung] dengan pengalaman aslimu sebelum membalas di Threads!_`;

    safeReplyMarkdown(ctx, replyMsg);
  } catch (err) {
    console.error('Error /bantu_komen:', err);
    ctx.reply(`❌ Terjadi error: ${err.message}`);
  }
});

// ==========================================
// 📸 JOB PERIODIC SNAPSHOTS VIEWS POSTINGAN
// Interval evaluasi: 1h, 6h, 24h, 72h
// ==========================================
function parseUtcTimestamp(dateStr) {
  if (!dateStr) return NaN;
  if (typeof dateStr !== 'string') return new Date(dateStr).getTime();
  if (dateStr.includes('Z') || dateStr.includes('+')) return new Date(dateStr).getTime();
  return new Date(dateStr.replace(' ', 'T') + 'Z').getTime();
}

async function recordPeriodicSnapshots() {
  const userId = process.env.THREADS_USER_ID;
  const token = getActiveAccessToken();
  if (!userId || !token) return;

  const published = db.getPublishedStoriesForSnapshots(80, 25);
  const now = Date.now();

  for (const story of published) {
    if (!story.threads_media_id) continue;
    let pubTime = parseUtcTimestamp(story.published_at);
    if (isNaN(pubTime)) {
      // Fallback: ambil timestamp terbit langsung dari Graph API Threads
      try {
        const metaRes = await (require('./threads').metaFetch)(`https://graph.threads.net/v1.0/${story.threads_media_id}?fields=timestamp`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000)
        }, 'snapshot_timestamp');
        if (metaRes.ok) {
          const metaJson = await metaRes.json();
          if (metaJson.timestamp) {
            const parsedDate = new Date(metaJson.timestamp);
            if (!isNaN(parsedDate.getTime())) {
              pubTime = parsedDate.getTime();
              db.db.prepare('UPDATE stories SET published_at = ? WHERE id = ?').run(parsedDate.toISOString(), story.id);
            }
          }
        }
      } catch (e) {}
    }
    if (isNaN(pubTime)) continue;

    const ageHours = (now - pubTime) / (1000 * 60 * 60);

    // KETAT SESUAI PROTOKOL: Jendela presisi interval ±15 menit (0.25 jam) dari WAKTU TERBIT AKTUAL
    // DILARANG MENULIS INTERVAL YANG SUDAH LEWAT! Jika terlewat, jangan tulis retroaktif.
    const intervalsToCheck = [];
    if (ageHours >= 0.75 && ageHours <= 1.25 && !db.hasPostSnapshot(story.threads_media_id, '1h')) {
      intervalsToCheck.push('1h');
    }
    if (ageHours >= 5.75 && ageHours <= 6.25 && !db.hasPostSnapshot(story.threads_media_id, '6h')) {
      intervalsToCheck.push('6h');
    }
    if (ageHours >= 23.75 && ageHours <= 24.25 && !db.hasPostSnapshot(story.threads_media_id, '24h')) {
      intervalsToCheck.push('24h');
    }
    if (ageHours >= 71.75 && ageHours <= 72.25 && !db.hasPostSnapshot(story.threads_media_id, '72h')) {
      intervalsToCheck.push('72h');
    }

    if (intervalsToCheck.length > 0) {
      try {
        const insUrl = `https://graph.threads.net/v1.0/${story.threads_media_id}/insights?metric=views,likes,replies,reposts,quotes`;
        const res = await (require('./threads').metaFetch)(insUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000)
        }, 'snapshot_insights');
        if (!res.ok) {
          const errSnippet = await res.text().catch(() => '');
          console.warn(`[Snapshot] Skip simpan snapshot #${story.id}: Graph API HTTP ${res.status}: ${errSnippet.slice(0, 120)}`);
          continue;
        }
        const json = await res.json();
        if (json.error || !Array.isArray(json.data)) {
          console.warn(`[Snapshot] Skip simpan snapshot #${story.id}: response insights tidak valid.`);
          continue;
        }
        let views = 0, likes = 0, replies = 0, reposts = 0, quotes = 0;
        json.data.forEach(m => {
          if (m.name === 'views') views = m.values?.[0]?.value || 0;
          if (m.name === 'likes') likes = m.values?.[0]?.value || 0;
          if (m.name === 'replies') replies = m.values?.[0]?.value || 0;
          if (m.name === 'reposts') reposts = m.values?.[0]?.value || 0;
          if (m.name === 'quotes') quotes = m.values?.[0]?.value || 0;
        });

        let externalReplies = 0;
        try {
          externalReplies = await getExternalReplyCount(story.threads_media_id, THREADS_USERNAME, token);
        } catch (ere) {
          console.warn(`[Snapshot] Gagal fetch external replies untuk ${story.threads_media_id}:`, ere.message);
        }

        for (const interval of intervalsToCheck) {
          db.recordPostSnapshot(story.id, story.threads_media_id, interval, views, likes, replies, reposts, quotes, externalReplies, 0);
          console.log(`[Snapshot] Tersimpan interval presisi ${interval} untuk cerita #${story.id} (${views} views, ${likes} likes, ${replies} replies, ${externalReplies} ext replies)`);
        }
      } catch (err) {
        console.warn(`[Snapshot] Gagal fetch insights untuk ${story.threads_media_id}:`, err.message);
      }
    }
  }
}

// ==========================================
// 🛡️ PENGINGAT KEDALUWARSA TOKEN META THREADS
// Alert dikirim harian jika umur token >= 50 hari (masa aktif tersisa <= 10 hari)
// ==========================================
async function checkTokenExpiryReminder() {
  let refreshedAtStr = db.getSetting('THREADS_TOKEN_REFRESHED_AT');
  if (!refreshedAtStr) {
    refreshedAtStr = new Date().toISOString();
    db.setSetting('THREADS_TOKEN_REFRESHED_AT', refreshedAtStr);
    console.log(`[TokenCheck] Menginisialisasi THREADS_TOKEN_REFRESHED_AT = ${refreshedAtStr}`);
    return;
  }
  const refreshedAt = new Date(refreshedAtStr).getTime();
  if (isNaN(refreshedAt)) {
    db.setSetting('THREADS_TOKEN_REFRESHED_AT', new Date().toISOString());
    return;
  }
  const elapsedDays = (Date.now() - refreshedAt) / (1000 * 86400);
  const remainingDays = Math.max(0, Math.round(60 - elapsedDays));

  if (elapsedDays >= 50 || remainingDays <= 10) {
    await sendAdminAlert(
      `⚠️ *[PENGINGAT TOKEN THREADS]*\n\n` +
      `Masa aktif token tersisa *${remainingDays} hari lagi* (Refreshed: ${refreshedAtStr.slice(0, 10)}).\n` +
      `Sistem akan mencoba auto-refresh terjadwal, namun pantau terus dashboard untuk memastikan tidak ada auth error.`
    );
  }
}

// ==========================================
// 📅 JADWAL 3 SLOT HARIAN BERBASIS TREN VIRAL THREADS + TROJAN HORSE AFFILIATE
// Seluruh slot mengeksplorasi topik viral lintas niche (tanpa dikunci 1 niche) & dibatasi anti-repetisi 48 jam
// ==========================================
const DAILY_SLOTS = [
  { slotNumber: 1, time: '07:30', vetoTime: '04:30', label: 'SLOT 1 - PAGI LIVE WAVE (07:30 WIB)', defaultFormat: 'wave_native', targetNicheType: 'live_wave_only', hasAffiliate: false },
  { slotNumber: 2, time: '12:15', vetoTime: '09:15', label: 'SLOT 2 - SIANG LIVE WAVE (12:15 WIB)', defaultFormat: 'wave_native', targetNicheType: 'live_wave_only', hasAffiliate: false },
  { slotNumber: 3, time: '19:45', vetoTime: '16:45', label: 'SLOT 3 - MALAM PRIME WAVE (19:45 WIB)', defaultFormat: 'wave_native', targetNicheType: 'live_wave_only', hasAffiliate: true }
];

function getSecondAccountAdaptiveLimits() {
  let maxPostsPerDay = 2;
  let enforcedSlideCount = 1;
  let zeroTopicLock = true;
  let microAffiliateCadenceDays = 2;
  try {
    const cfgPaths = [
      process.env.ZURA_ADAPTIVE_CONFIG_PATH,
      '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
      path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json')
    ].filter(Boolean);
    for (const cp of cfgPaths) {
      if (fs.existsSync(cp)) {
        const parsedCfg = JSON.parse(fs.readFileSync(cp, 'utf8'));
        const cap = Number(parsedCfg?.second_account?.max_posts_per_day);
        if (Number.isFinite(cap) && cap >= 1 && cap <= 3) maxPostsPerDay = cap;
        const slides = Number(parsedCfg?.second_account?.enforced_slide_count);
        if (Number.isFinite(slides) && slides >= 1 && slides <= 5) enforcedSlideCount = slides;
        if (parsedCfg?.second_account?.zero_topic_lock === false) zeroTopicLock = false;
        break;
      }
    }
    const { readCeoDirectivesForKisahKomisi } = require('./zuraGatekeeper');
    if (typeof readCeoDirectivesForKisahKomisi === 'function') {
      const ceoDir = readCeoDirectivesForKisahKomisi();
      if (ceoDir.maxPostsPerDay) maxPostsPerDay = ceoDir.maxPostsPerDay;
      if (ceoDir.microAffiliateCadenceDays) microAffiliateCadenceDays = ceoDir.microAffiliateCadenceDays;
      if (typeof ceoDir.zeroTopicLock === 'boolean') zeroTopicLock = ceoDir.zeroTopicLock;
    }
  } catch (e) {}
  return { maxPostsPerDay, enforcedSlideCount, zeroTopicLock, microAffiliateCadenceDays };
}

/**
 * Menentukan format slot — di mode Zura Zero-Topic Takeover mengembalikan 'wave_native'
 * untuk slot organik dan 'micro_affiliate' pada Slot 3 mengikuti cadence CEO directive (default 2 hari sekali).
 */
function resolveSlotFormat(dateStr, slotConf) {
  const key = `SLOT_FORMAT_${dateStr}_${slotConf.time}`;
  const { enforcedSlideCount, zeroTopicLock, microAffiliateCadenceDays } = getSecondAccountAdaptiveLimits();
  if (zeroTopicLock) {
    const dayNum = Math.floor(new Date(dateStr + "T00:00:00Z").getTime() / 86400000);
    const affStatus = getAdaptiveAffiliateStatus();
    const defaultCadence = affStatus.tier === 'BASELINE' ? 4 : (affStatus.tier === 'MOMENTUM' ? 2 : 1);
    const cadence = Math.max(1, Math.min(5, Number(microAffiliateCadenceDays || defaultCadence)));
    const slotAllowed = Boolean(slotConf && slotConf.hasAffiliate && Array.isArray(affStatus.allowedSlots) && affStatus.allowedSlots.includes(slotConf.slotNumber));
    const lastPub = (db.getRecentPublishedStories ? db.getRecentPublishedStories(1) : [])[0];
    const lastWasAff = Boolean(lastPub && lastPub.format_type === 'micro_affiliate');
    const targetFmt = (slotAllowed && !lastWasAff && (cadence === 1 || dayNum % cadence === 0)) ? 'micro_affiliate' : 'wave_native';
    db.setSetting(key, targetFmt);
    console.log(`[ZeroTopicTakeover] Slot ${slotConf.slotNumber} (${dateStr}) → format "${targetFmt}" (cadence=${cadence}d, tier=${affStatus.tier})`);
    return targetFmt;
  }

  const saved = db.getSetting(key);
  if (saved && !(enforcedSlideCount === 1 && saved === 'cliffhanger_story')) {
    return saved;
  }
  const fmt = slotConf.defaultFormat || 'wave_native';
  db.setSetting(key, fmt);
  return fmt;
}

// ==========================================
// ⏳ PREPARE & NOTIFY 3-HOUR DELIBERATION VETO WINDOW
// ==========================================
async function prepareAndNotifyVetoSlot(slotTime, label, slotNumber = null) {
  try {
    if (isSystemPaused()) {
      console.warn(`[VetoWindow] Zura Kill-Switch aktif (system_paused = true). Skip staging slot ${label}.`);
      return;
    }

    const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const slotConf = DAILY_SLOTS.find(s => s.time === slotTime) || {
      slotNumber: slotNumber || 1,
      time: slotTime,
      hasAffiliate: false,
      defaultFormat: 'hot_take',
      targetNicheType: 'wave_open'
    };

    const { maxPostsPerDay } = getSecondAccountAdaptiveLimits();
    const recentPubs = db.getRecentPublishedStories ? db.getRecentPublishedStories(10) : [];
    const todayWibCount = recentPubs.filter(r => {
      if (!r.published_at) return false;
      const isoUtc = r.published_at.includes('T') ? r.published_at : r.published_at.replace(' ', 'T') + 'Z';
      return new Date(isoUtc).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }) === dateStr;
    }).length;
    const slotDisabled = maxPostsPerDay <= 1 && slotConf.slotNumber !== 3;
    if (todayWibCount >= maxPostsPerDay || slotDisabled) {
      console.log(`[VetoWindow] Kuota harian Zura (${maxPostsPerDay} post/hari) sudah terpenuhi atau slot #${slotConf.slotNumber} dinonaktifkan. Skip produksi & veto alert.`);
      return;
    }

    const { getAdaptiveAffiliateStatus } = require('./growthEngine');
    const adaptiveStatus = getAdaptiveAffiliateStatus ? getAdaptiveAffiliateStatus() : { allowedSlots: [], quota: 0, tier: 'BASELINE' };
    const isAffiliateActive = Array.isArray(adaptiveStatus.allowedSlots) && adaptiveStatus.allowedSlots.includes(slotConf.slotNumber);

    let story = null;
    let storyId = null;

    // Cek apakah sudah ada story yang disiapkan sebelumnya
    const preparedId = db.getSetting(`PREPARED_STORY_${dateStr}_${slotTime}`);
    if (preparedId) {
      story = db.getStoryById(preparedId);
      if (story && story.status !== 'queued') story = null;
    }

    if (!story) {
      const targetFormat = resolveSlotFormat(dateStr, slotConf);
      story = db.getNextQueuedStory ? db.getNextQueuedStory(targetFormat) : null;

      if (!story) {
        // Pastikan radar viral Threads segar sebelum memproduksi konten
        try {
          const waves = getActiveViralWaves ? getActiveViralWaves() : [];
          if (!waves || waves.length === 0) {
            console.log('[VetoWindow] Wave viral kosong/kedaluwarsa, menjalankan scanThreadsViralTrends(false) on-demand...');
            await scanThreadsViralTrends(false);
          }
        } catch (waveErr) {
          console.warn('[VetoWindow] On-demand wave scan warning:', waveErr.message);
        }

        console.log(`[VetoWindow] Antrean kosong untuk format ${targetFormat}, memproduksi langsung untuk slot ${label}...`);
        const curated = await produceCuratedStory({
          formatType: targetFormat,
          targetNicheType: slotConf.targetNicheType || 'wave_open',
          variant: 'B',
          origin: 'trend_wave',
          hasAffiliate: isAffiliateActive,
          withProduct: isAffiliateActive
        });
        storyId = db.addStoryToQueue({
          title: curated.title,
          topic: curated.topic,
          slides: curated.slides,
          productName: curated.product_name || null,
          productUrl: curated.product_url || null,
          scheduledFor: `${dateStr}T${slotTime}:00+07:00`,
          qcScore: curated.qcScore,
          qcNotes: curated.qcNotes,
          origin: curated.origin || 'fiction',
          topicTag: curated.topic_tag || curated.topicTag || 'curhat',
          variant: curated.variant || 'B',
          formatType: curated.format_type || targetFormat
        });
        story = db.getStoryById(storyId);
      }

      if (story) {
        db.setSetting(`PREPARED_STORY_${dateStr}_${slotTime}`, String(story.id));
      }
    }

    if (!story) {
      console.log(`[VetoWindow] Tidak ada konten siap tayang untuk ${dateStr} ${slotTime}.`);
      return;
    }

    const slides = JSON.parse(story.slides_json);
    const firstSlide = slides[0] || '';
    const formatType = story.format_type || (story.product_url ? 'story_affiliate' : 'hot_take');

    let formatBadge = '📖 Cerita Relate + Shopee Affiliate';
    if (formatType === 'wave_native') formatBadge = '🌊 Live Threads Wave (Auto-Format Zura, 0% Iklan Slide 1)';
    else if (formatType === 'single_life_update') formatBadge = '☕ Life Update Kiki (Real-Time Persona, 0% Iklan)';
    else if (formatType === 'anonymous_curhat_story') formatBadge = isAffiliateActive ? '📩 Cerita DM Anonim Warganet (Add to thread + Shopee)' : '📩 Cerita DM Anonim Warganet (0% Iklan)';
    else if (formatType === 'hot_take') formatBadge = '🔥 Hot Take (1-Liner Sarcasm & Relatable Truth)';
    else if (formatType === 'menfess_spill') formatBadge = '🗣️ Menfess Spill (Crowdsourcing Reply Magnet)';
    else if (formatType === 'financial_breakdown') formatBadge = '💸 Financial Breakdown (In This Economy)';

    const sent = await sendAdminAlert(
      `⏳ *[3-HOUR DELIBERATION WINDOW]* Draf Siap Tayang Jam *${slotTime} WIB*!\n\n` +
      `⏰ *Slot*: ${label}\n` +
      `🏷️ *Format*: *${formatBadge}*\n` +
      `🎯 *Monetisasi*: *Tier ${adaptiveStatus.tier}* (${adaptiveStatus.quota} slot affiliate/hari)\n` +
      `📌 *Status Slot Ini*: ${isAffiliateActive ? '🛍️ Rekomendasi Shopee Aktif' : '🌱 100% Organik Murni (Nol Link)'}\n` +
      `🔖 *Topic Tag*: \`#${story.topic_tag || 'threads'}\`\n` +
      `📖 *Judul*: ${story.title}\n\n` +
      `*Pratinjau Hook / Post Utama:*\n` +
      `_"${firstSlide}"_\n\n` +
      (slides.length > 1 ? `_Total ${slides.length} bagian thread._\n\n` : '') +
      (story.product_name ? `🛍️ *Rekomendasi Shopee*: ${story.product_name}\n🔗 *Link*: \`${story.product_url || '-'}\`\n\n` : '✨ *Murni Insight Organik* (0% Link Iklan - Memaksimalkan Reach & Repost)\n\n') +
      `💡 *Catatan Adaptif*: _${adaptiveStatus.reason}_\n\n` +
      `⚠️ *Opsi Kontrol Owner:*\n` +
      `Bot akan otomatis menerbitkan post ini sekitar jam *${slotTime} WIB* (dengan random human jitter 10-30 menit).\n` +
      `Ketik \`/veto\` untuk membatalkan tayang dalam 3 jam ke depan (sebelum jam ${slotTime} WIB).`
    );

    if (sent) {
      db.setSetting(`VETO_ALERT_DELIVERED_${dateStr}_${slotTime}`, 'success');
      console.log(`[VetoWindow] Notifikasi veto Telegram berhasil terkirim untuk slot ${label}.`);
    } else {
      db.setSetting(`VETO_ALERT_DELIVERED_${dateStr}_${slotTime}`, 'failed');
      console.error(`[VetoWindow] GAGAL mengirim notifikasi veto Telegram untuk slot ${label}.`);
    }
  } catch (err) {
    console.error(`[VetoWindow] Gagal menyiapkan draf veto untuk slot ${label}:`, err.message);
  }
}

// ==========================================
// ⏰ EKSEKUTOR POSTING DENGAN RANDOM HUMAN JITTER
// Jitter acak 10-30 menit (600.000 - 1.800.000 ms) agar natural & bebas pola robotik
// ==========================================
async function executeScheduledPosting(slotTime, label, slotNumber = null, skipJitter = false) {
  const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  const vetoKey = `VETO_SLOT_${dateStr}_${slotTime}`;

  // Cek apakah slot ini telah diveto oleh owner
  if (db.getSetting(vetoKey) === 'vetoed') {
    console.log(`[Scheduler] Slot ${label} (${slotTime}) DIBATALKAN oleh veto owner.`);
    await sendAdminAlert(`🛑 *[VETO DIPROSES]* Slot tayang *${label}* telah dilewati dan tidak diterbitkan ke Threads sesuai veto owner.`);
    return;
  }

  // Tunggu jika ada proses posting lain sedang berjalan (maksimal 5 kali x 15 detik)
  let waitAttempts = 0;
  while (isPostingInProgress && waitAttempts < 5) {
    console.warn(`[Scheduler] Sedang ada proses posting lain, menunggu 15 detik (percobaan ${waitAttempts + 1}/5)...`);
    await new Promise(r => setTimeout(r, 15000));
    waitAttempts++;
  }
  if (isPostingInProgress) {
    console.error(`[Scheduler] Slot ${label} dilewati karena proses posting sebelumnya belum selesai.`);
    return;
  }

  // Acquire publish lock BEFORE jitter sleep so QuotaCatchUp / /post_sekarang cannot collide
  isPostingInProgress = true;
  try {
    // RANDOM JITTER MANUSIAWI (10 s/d 30 menit: 600.000 - 1.800.000 ms)
    let jitterSec = 0;
    let jitterMin = "0.0";
    if (!skipJitter) {
      const jitterMs = Math.floor(Math.random() * (1800000 - 600000 + 1)) + 600000;
      jitterSec = Math.round(jitterMs / 1000);
      jitterMin = (jitterMs / 60000).toFixed(1);
      console.log(`[Scheduler] Random jitter manusiawi aktif untuk ${label}: menunggu ${jitterMin} menit (${jitterSec} detik)...`);
      await new Promise(r => setTimeout(r, jitterMs));
    } else {
      console.log(`[Scheduler] Catch-up mode: skip jitter untuk ${label}, eksekusi langsung.`);
    }

    // Cek kembali veto pasca-jitter (siapa tahu owner veto saat jitter berjalan)
    if (db.getSetting(vetoKey) === 'vetoed') {
      console.log(`[Scheduler] Slot ${label} (${slotTime}) diveto saat masa jitter.`);
      await sendAdminAlert(`🛑 *[VETO DIPROSES]* Slot tayang *${label}* dibatalkan sesuai veto owner.`);
      return;
    }

    const userId = process.env.THREADS_USER_ID;
    const token = getActiveAccessToken();

    // Cek kuota harian adaptif Zura (disamakan persis dengan prepareAndNotifyVetoSlot)
    if (isSystemPaused()) {
      console.warn(`[Scheduler] Zura Kill-Switch aktif (system_paused = true). Eksekusi slot #${slotNumber || 1} dibatalkan.`);
      return;
    }

    const slotConf = DAILY_SLOTS.find(s => s.time === slotTime) || {
      slotNumber: slotNumber || 1,
      time: slotTime,
      hasAffiliate: false,
      defaultFormat: 'hot_take',
      targetNicheType: 'wave_open'
    };

    const { maxPostsPerDay } = getSecondAccountAdaptiveLimits();
    const recentPubs = db.getRecentPublishedStories ? db.getRecentPublishedStories(10) : [];
    const todayWibCount = recentPubs.filter(r => {
      if (!r.published_at) return false;
      const isoUtc = r.published_at.includes('T') ? r.published_at : r.published_at.replace(' ', 'T') + 'Z';
      return new Date(isoUtc).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }) === dateStr;
    }).length;
    const slotDisabled = maxPostsPerDay <= 1 && slotConf.slotNumber !== 3;
    if (todayWibCount >= maxPostsPerDay || slotDisabled) {
      console.warn(`[Scheduler] Kuota harian Zura tercapai (${todayWibCount}/${maxPostsPerDay} post) atau slot #${slotConf.slotNumber} nonaktif. Slot ${label} dilewati.`);
      return;
    }

    if (!userId || !token) {
      console.warn('[Scheduler] Threads credentials missing.');
      await sendAdminAlert(`⚠️ *[Scheduler] Gagal Posting (${label})*: Kredensial Threads API belum lengkap di server.`);
      return;
    }

    const { getAdaptiveAffiliateStatus } = require('./growthEngine');
    const adaptiveStatus = getAdaptiveAffiliateStatus ? getAdaptiveAffiliateStatus() : { allowedSlots: [], quota: 0, tier: 'BASELINE' };
    const isAffiliateActive = Array.isArray(adaptiveStatus.allowedSlots) && adaptiveStatus.allowedSlots.includes(slotConf.slotNumber);

    let story = null;
    const preparedId = db.getSetting(`PREPARED_STORY_${dateStr}_${slotTime}`);
    if (preparedId) {
      story = db.getStoryById(preparedId);
      if (story && story.status !== 'queued') story = null;
    }

    const targetFormat = resolveSlotFormat(dateStr, slotConf);

    if (!story) {
      story = db.getNextQueuedStory ? db.getNextQueuedStory(targetFormat) : null;
    }

    if (!story) {
      console.log(`[Scheduler] Antrean darurat kosong untuk slot ${label}, memproduksi langsung...`);
      try {
        try {
          const waves = getActiveViralWaves ? getActiveViralWaves() : [];
          if (!waves || waves.length === 0) await scanThreadsViralTrends(false);
        } catch (we) {}
        const curated = await produceCuratedStory({
          formatType: targetFormat,
          targetNicheType: slotConf.targetNicheType || 'wave_open',
          variant: 'B',
          origin: 'trend_wave',
          hasAffiliate: isAffiliateActive,
          withProduct: isAffiliateActive
        });
        const storyId = db.addStoryToQueue({
          title: curated.title,
          topic: curated.topic,
          slides: curated.slides,
          productName: curated.product_name || null,
          productUrl: curated.product_url || null,
          scheduledFor: `${dateStr}T${slotTime}:00+07:00`,
          qcScore: curated.qcScore,
          qcNotes: curated.qcNotes,
          origin: curated.origin || 'trend_wave',
          topicTag: curated.topic_tag || curated.topicTag || 'threads',
          variant: curated.variant || 'B',
          formatType: curated.format_type || targetFormat
        });
        story = db.getStoryById(storyId);
      } catch (jitErr) {
        console.error(`[Scheduler] JIT produceCuratedStory gagal untuk slot ${label}:`, jitErr.message);
        await sendAdminAlert(
          `🚨 *GAGAL PRODUKSI KONTEN JIT (${label})!*\n\n` +
          `Format: \`${targetFormat}\`\n` +
          `❌ *Error*: ${jitErr.message}`
        );
        return;
      }
    }

    if (!story) {
      console.log(`[Scheduler] Tidak ada konten yang dapat diposting untuk slot ${label}.`);
      return;
    }

    try {
      const cleanStory = sanitizeStoryBeforePublish(story);
      const slides = Array.isArray(cleanStory.slides) ? [...cleanStory.slides] : [];
      // Fase 2 cliffhanger cron sedang dinonaktifkan; jangan pernah memotong slide ke orphan pending_cliffhangers
      const isCliffhangerCandidate = false;
      let publishSlides = [...slides];
      const remainingSlides = [];
      let firstSlide = String(publishSlides[0] || '');
      let finalTitle = String(cleanStory.title || story.title || '').trim();
      const recentTexts = (recentPubs || []).slice(0, 8).map(r => {
        try {
          const arr = JSON.parse(r.slides_json || '[]');
          return String(arr[0] || r.title || '');
        } catch (_) {
          return String(r.title || '');
        }
      }).filter(Boolean);

      let zuraPreviewPassed = false;
      let previewAttempts = 0;
      for (let attempt = 1; attempt <= 3; attempt++) {
        previewAttempts = attempt;
        try {
          const hcPre = await humanizerCritic.critiqueAndHumanize(firstSlide, recentTexts, {
            coldStartMode: !isAffiliateActive,
            recentLinkCount: isAffiliateActive ? 1 : 0,
          });
          if (hcPre && hcPre.text && hcPre.text.length >= 10) {
            firstSlide = hcPre.text;
            publishSlides[0] = firstSlide;
          }
          const vTitle = typeof humanizerCritic.validateTitleAndDraft === 'function'
            ? humanizerCritic.validateTitleAndDraft(finalTitle, firstSlide)
            : { valid: true };
          if (!vTitle.valid && typeof humanizerCritic.deterministicCleanDraft === 'function') {
            const dc = humanizerCritic.deterministicCleanDraft(finalTitle, firstSlide, { stripLinks: true });
            finalTitle = dc.title;
            firstSlide = dc.text;
            publishSlides[0] = firstSlide;
          }
          const allowProdForZura = Boolean(isAffiliateActive || story.format_type === 'micro_affiliate');
          const zuraVerdict = await consultZuraForStory({
            topic: story.topic || finalTitle,
            formatType: story.format_type || targetFormat,
            productName: allowProdForZura ? (cleanStory.product_name || '') : '',
            productUrl: allowProdForZura ? (cleanStory.product_url || '') : '',
            slides: publishSlides,
            targetCharMax: 320,
          });
          const zApproved = zuraVerdict
            ? (zuraVerdict.isApproved !== undefined ? zuraVerdict.isApproved : zuraVerdict.is_approved)
            : null;
          const zSlides = (zuraVerdict && (zuraVerdict.slides || zuraVerdict.sanitized_slides || zuraVerdict.rewritten_slides)) || null;
          if (Array.isArray(zSlides) && zSlides.length > 0 && String(zSlides[0] || '').trim().length >= 15) {
            publishSlides = zSlides.map(s => String(s || '').trim()).filter(Boolean);
            firstSlide = publishSlides[0] || firstSlide;
          }
          const slopNow = humanizerCritic.detectSlop(firstSlide);
          if (zuraVerdict && zApproved !== false && !slopNow.isSlop && firstSlide.length >= 25) {
            zuraPreviewPassed = true;
            break;
          }
          if (zuraVerdict && zApproved === false) {
            console.warn(`[ZuraPreview Attempt ${attempt}/3] Vetoed by Zura: ${zuraVerdict.notes || zuraVerdict.reason || 'rejected'}`);
          }
        } catch (prevErr) {
          console.warn(`[ZuraPreview Attempt ${attempt}/3] Warning:`, prevErr.message);
        }
        if (attempt < 3) {
          try {
            const regen = await produceCuratedStory({
              formatType: targetFormat,
              targetNicheType: slotConf.targetNicheType || 'wave_open',
              variant: 'B',
              origin: 'trend_wave',
              hasAffiliate: isAffiliateActive,
              withProduct: isAffiliateActive,
            });
            if (regen && Array.isArray(regen.slides) && regen.slides.length > 0) {
              publishSlides = [...regen.slides];
              firstSlide = String(publishSlides[0] || '');
              finalTitle = String(regen.title || finalTitle).trim();
            }
          } catch (_) {}
        }
      }

      if (!zuraPreviewPassed) {
        console.error(`[Scheduler] ⛔ Slot ${label} DIBATALKAN (fail-closed): gagal lolos Zura Preview/Slop Gate dalam ${previewAttempts} percobaan.`);
        await sendAdminAlert(`⛔ *[Zura Veto Fail-Closed]* Slot *${label}* ditahan setelah ${previewAttempts} percobaan karena tidak lolos QC Zura.`);
        return;
      }

      if (typeof humanizerCritic.deterministicCleanDraft === 'function') {
        const finalClean = humanizerCritic.deterministicCleanDraft(finalTitle, firstSlide, { stripLinks: true });
        finalTitle = finalClean.title;
        if (finalClean.text && finalClean.text.length >= 10) {
          firstSlide = finalClean.text;
          publishSlides[0] = firstSlide;
        }
      }
      story.title = finalTitle;

      const publishResult = await publishStoryToThreads(userId, token, {
        title: finalTitle,
        slides: publishSlides,
        product_name: isCliffhangerCandidate ? null : (isAffiliateActive ? cleanStory.product_name : null),
        product_url: isCliffhangerCandidate ? null : (isAffiliateActive ? cleanStory.product_url : null),
        topic_tag: cleanStory.topic_tag || null
      });

      const postId = typeof publishResult === 'object' ? publishResult.rootPostId : publishResult;
      const lastId = typeof publishResult === 'object' ? publishResult.lastPostId : postId;
      const permalink = typeof publishResult === 'object' ? publishResult.permalink : `https://www.threads.net/@${THREADS_USERNAME}`;

      if (!story.id) {
        story.id = db.addStoryToQueue({
          title: story.title || `Auto ${label}`,
          topic: story.topic || 'threads',
          slides: Array.isArray(slides) ? slides : [firstSlide],
          formatType: story.format_type || 'micro_affiliate',
          status: 'queued'
        });
      }
      db.markStoryPublished(story.id, postId, lastId, permalink);
      try {
        const slopPost = humanizerCritic.detectSlop(firstSlide || '');
        const affNow = getAdaptiveAffiliateStatus();
        humanizerCritic.writeBotBusStatus('kisahkomisi', {
          last_publish_at: Date.now() / 1000,
          today_published: todayWibCount + 1,
          daily_target: maxPostsPerDay,
          date_wib: dateStr,
          preview_by: 'zura_autonomous',
          preview_passed: zuraPreviewPassed,
          preview_attempts: previewAttempts,
          slop_detected: Boolean(slopPost && slopPost.isSlop),
          rewritten: false,
          cold_start_mode: Number(affNow.quota || 0) === 0,
          cooldown_active: false,
        });
      } catch (busErr) {
        console.warn('[BusHeartbeat] component=kisahkomisi_bus error=' + busErr.message);
      }

      if (isCliffhangerCandidate && remainingSlides.length > 0) {
        if (db.savePendingCliffhanger) {
          db.savePendingCliffhanger(story.id, lastId, remainingSlides, '21:00');
        }
        console.log(`[Scheduler] 🎣 Fase 1 Cliffhanger tersimpan untuk #${story.id}. Sisa ${remainingSlides.length} slide akan tayang jam 21:00 WIB.`);
      }

      console.log(`[Scheduler] Sukses terbit postingan #${story.id} (${label}, Format ${story.format_type || 'story'}): ${postId}`);

      const formatType = story.format_type || (story.product_url ? 'story_affiliate' : 'hot_take');
      let formatBadge = '📖 Cerita Relate + Shopee Affiliate';
      if (formatType === 'micro_affiliate') formatBadge = '🎯 Micro Affiliate (1-Slide Organik + Reply Link)';
      else if (formatType === 'single_life_update') formatBadge = '☕ Life Update Kiki (Real-Time Persona, 0% Iklan)';
      else if (formatType === 'anonymous_curhat_story') formatBadge = '📩 Cerita DM Anonim Warganet (Add to thread + Shopee)';
      else if (formatType === 'hot_take') formatBadge = '🔥 Hot Take (1-Liner Sarcasm & Relatable Truth)';
      else if (formatType === 'menfess_spill') formatBadge = '🗣️ Menfess Spill (Crowdsourcing Reply Magnet)';
      else if (formatType === 'financial_breakdown') formatBadge = '💸 Financial Breakdown (In This Economy)';
      else if (formatType === 'cliffhanger_story') formatBadge = '🎣 Delayed Cliffhanger Story (2-Phase Drip Feed)';

      if (isCliffhangerCandidate) {
        await sendAdminAlert(
          `⏳ *[FASE 1 CLIFFHANGER TAYANG]* Draf Malam (@${THREADS_USERNAME})!\n\n` +
          `⏰ *Slot*: ${label}\n` +
          `📖 *Judul*: ${story.title}\n` +
          `🎣 *Hook Terbit*: 2 Slide awal telah tayang memancing rasa penasaran netizen.\n` +
          `⏰ *Fase 2*: Sisa ${remainingSlides.length} slide + solusi produk otomatis disambung jam *21:00 WIB*!\n` +
          `🆔 *Post ID*: \`${postId}\`\n\n` +
          `🔗 [Buka Postingan Threads](${permalink})`
        );
      } else {
        await sendAdminAlert(
          `🎉 *BERHASIL TAYANG DI THREADS!*\n\n` +
          `⏰ *Slot*: ${label}\n` +
          `⏱️ *Random Jitter*: +${jitterMin} menit (${jitterSec}s)\n` +
          `🏷️ *Format*: *${formatBadge}*\n` +
          `📖 *Judul*: ${story.title}\n` +
          (story.product_name ? `🛍️ *Produk Shopee*: ${story.product_name}\n` : `✨ *Organik*: 0% Link (Growth Magnet)\n`) +
          `🔖 *Topic Tag*: \`#${story.topic_tag || 'threads'}\`\n` +
          `🆔 *Post ID*: \`${postId}\`\n\n` +
          `🔗 [Buka Postingan Threads](${permalink})\n` +
          `Akun: *@${THREADS_USERNAME}*`
        );
      }

      // Auto shadow sync to Supabase Cloud
      syncStoriesToSupabase(20).catch(se => console.warn('[Scheduler] Supabase auto-sync failed:', se.message));
    } catch (err) {
      console.error(`[Scheduler] Gagal posting konten #${story.id} (${story.title}) slot ${label}:`, err.message);
      db.markStoryFailed(story.id, err.message);

      const numericMetaCode = Number(err.metaCode);
      const isFatal = [190, 200, 368].includes(numericMetaCode) ||
                      /oauth|access token|session has expired|temporarily restricted/i.test(err.message);

      if (isFatal) {
        const code = err.metaCode || 'FATAL_META_ERROR';
        console.error(`[Scheduler] MENDETEKSI ERROR FATAL META (${code}). RETRY BUTA DIBATALKAN DEMI KEAMANAN AKUN.`);
        await sendAdminAlert(
          `🚨 *ALERT PUBLISH META ERROR [KODE ${code}]!*\n\n` +
          `Publish pada slot *${label}* GAGAL dan *TIDAK diretry buta* untuk mencegah pembatasan akun lebih lanjut.\n\n` +
          `📖 *Konten*: ${story.title}\n` +
          `❌ *Pesan Error*: ${err.message}`
        );
        return;
      }

      await sendAdminAlert(
        `🚨 *GAGAL AUTO-POSTING KE THREADS!*\n\n` +
        `⏰ *Slot*: ${label}\n` +
        `📖 *Judul*: ${story.title}\n` +
        `❌ *Error*: ${err.message}`
      );
    }
  } finally {
    isPostingInProgress = false;
  }
}

// ==========================================
// 🧵 FASE 2: EXECUTE DELAYED CLIFFHANGER CONTINUATION (21:00 WIB)
// Melanjutkan slide 3 & 4 (ending + solusi produk) sebagai chained reply ke Fase 1
// ==========================================
async function executeDelayedCliffhangerContinuation() {
  const pendingList = db.getPendingCliffhangers ? db.getPendingCliffhangers() : [];
  if (pendingList.length === 0) {
    console.log('[Cliffhanger] Tidak ada pending cliffhanger continuation malam ini.');
    return;
  }

  const userId = process.env.THREADS_USER_ID;
  const token = getActiveAccessToken();
  if (!userId || !token) {
    console.warn('[Cliffhanger] Kredensial Threads tidak tersedia.');
    return;
  }

  for (const item of pendingList) {
    try {
      console.log(`[Cliffhanger] Memproses lanjutan Fase 2 untuk cerita #${item.id} ("${item.title}")...`);
      let remainingSlides = [];
      try {
        remainingSlides = JSON.parse(item.continuation_slides_json);
      } catch (e) {
        remainingSlides = [];
      }

      if (!remainingSlides || remainingSlides.length === 0) {
        if (db.markCliffhangerCompleted) db.markCliffhangerCompleted(item.id);
        continue;
      }

      let parentPostId = item.continuation_parent_media_id || item.last_media_id || item.threads_media_id;
      let lastChainedId = parentPostId;

      for (let i = 0; i < remainingSlides.length; i++) {
        await new Promise(r => setTimeout(r, 6000));
        const slideText = remainingSlides[i];
        const resId = await publishTextPost(userId, token, slideText, lastChainedId);
        lastChainedId = resId;
        console.log(`[Cliffhanger] Chained Part ${i + 3} terbit ID: ${resId} (reply to ID: ${lastChainedId})`);
      }

      if (db.markCliffhangerCompleted) {
        db.markCliffhangerCompleted(item.id, lastChainedId);
      }

      const permalink = item.permalink || `https://www.threads.net/@${THREADS_USERNAME}`;
      await sendAdminAlert(
        `🚀 *[FASE 2 SELESAI TAYANG]* Cerita Bersambung Terbit Sempurna!\n\n` +
        `📖 *Judul*: ${item.title}\n` +
        `🧵 *Lanjutan*: ${remainingSlides.length} slide penutup + solusi produk telah tersambung ke post utama.\n` +
        (item.product_name ? `🛍️ *Rekomendasi Shopee*: ${item.product_name}\n` : '') +
        `🔗 [Cek Utas Lengkap di Threads](${permalink})\n\n` +
        `_Algoritma Threads akan merekomendasikan ulang postingan ini ke feed warganet yang tadi meninggalkan komentar._`
      );
    } catch (err) {
      console.error(`[Cliffhanger] Gagal menerbitkan lanjutan cerita #${item.id}:`, err.message);
      if (db.markCliffhangerCanceled) db.markCliffhangerCanceled(item.id, err.message);
    }
  }
}

// ==========================================
// ⏰ CRON 3 SLOT HARIAN BERDAMPAK TINGGI + FASE 2 CONTINUATION (WIB)
// ==========================================

// SLOT 1: PAGI PUNCHY (07:30 WIB) -> Deliberation Staging 04:30 WIB
cron.schedule('30 4 * * *', () => prepareAndNotifyVetoSlot('07:30', 'SLOT 1 - PAGI PUNCHY (07:30 WIB)', 1), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});
cron.schedule('30 7 * * *', () => executeScheduledPosting('07:30', 'SLOT 1 - PAGI PUNCHY (07:30 WIB)', 1), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// SLOT 2: SIANG FINANCIAL (12:15 WIB) -> Deliberation Staging 09:15 WIB
cron.schedule('15 9 * * *', () => prepareAndNotifyVetoSlot('12:15', 'SLOT 2 - SIANG FINANCIAL (12:15 WIB)', 2), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});
cron.schedule('15 12 * * *', () => executeScheduledPosting('12:15', 'SLOT 2 - SIANG FINANCIAL (12:15 WIB)', 2), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// SLOT 3: MALAM CLIFFHANGER FASE 1 (19:45 WIB) -> Deliberation Staging 16:45 WIB
cron.schedule('45 16 * * *', () => prepareAndNotifyVetoSlot('19:45', 'SLOT 3 - MALAM CLIFFHANGER (19:45 WIB)', 3), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});
cron.schedule('45 19 * * *', () => executeScheduledPosting('19:45', 'SLOT 3 - MALAM CLIFFHANGER (19:45 WIB)', 3), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// FASE 2 CONTINUATION (21:00 WIB) - Dinonaktifkan agar tidak spam slot malam terpisah (ditangani ThreadBumper jika views >= 80)
// cron.schedule('0 21 * * *', () => executeDelayedCliffhangerContinuation(), { ... });

// Polling Snapshot Views berkala tiap 10 menit (Memastikan jendela presisi ±15 menit tercapai)
// Poll inbox Zura Autonomous Engine tiap 2 menit
cron.schedule('*/2 * * * *', () => {
  processInboxCandidates().catch(e => console.warn('[InboxWatcher Cron Error]:', e.message));
});

cron.schedule('*/10 * * * *', () => {
  recordPeriodicSnapshots().catch(e => console.warn('[Snapshot Cron Error]:', e.message));
});

// Pengecekan Kedaluwarsa Token Harian jam 08:00 WIB
cron.schedule('0 8 * * *', () => {
  checkTokenExpiryReminder().catch(e => console.warn('[Token Check Error]:', e.message));
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 📦 JUST-IN-TIME (JIT) CONTENT PIPELINE
// Konten diproduksi otomatis 15 menit sebelum setiap slot tayang (Fresh & Real-Time)
// Cron stockpile dinonaktifkan agar tidak ada stok basi yang menumpuk di database.
// ==========================================

// ==========================================
// 🛡️ AFFILIATE LINK HEALTH PATROL (Tiap Hari jam 04:00 WIB)
// Audit link Shopee aktif; karantina otomatis jika toko tutup / 404
// ==========================================
cron.schedule('0 4 * * *', async () => {
  console.log('[Patrol] Menjalankan audit kesehatan link Shopee Affiliate...');
  try {
    const broken = await auditAffiliateLinks();
    if (broken.length > 0) {
      await sendAdminAlert(
        `⚠️ *[Affiliate Patrol Alert]*\n\n` +
        `Ditemukan *${broken.length} link produk Shopee* yang mengarah ke error/404 dan telah dinonaktifkan otomatis dari rotasi:\n` +
        broken.map(b => `• ${b}`).join('\n')
      );
    }
  } catch (err) {
    console.error('[Patrol] Gagal audit link:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 📦 AUTOMATED REMOTE DATABASE BACKUP (Tiap Hari jam 04:20 WIB)
// Mengompresi SQLite DB & mengunggah langsung ke Telegram War Room Group
// ==========================================
cron.schedule('20 4 * * *', async () => {
  console.log('[Scheduler] Menjalankan automated daily backup database ke Telegram...');
  try {
    await executeDatabaseBackup(bot);
  } catch (err) {
    console.error('[Scheduler] Gagal auto-backup database:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 📊 COGNITIVE SELF-TUNING & ZURA EXECUTIVE GOVERNOR LOOP (Tiap 4 Jam & Malam 21:00 WIB)
// Menarik analitik Meta Threads, membandingkan Winner vs Flop, memicu Zura Autonomous Pivot/Takeout,
// serta mengekstrak intelijen AI Self-Upgrade dari radar akun first (@kikiirch).
// ==========================================
async function runZuraExecutiveGovernorLoop() {
  try {
    const { execFile } = require('child_process');
    const pythonCandidates = [
      '/home/ubuntu/zura-core/.venv/bin/python3',
      path.join(__dirname, '../../../Personal AI/.venv/bin/python3'),
      path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/.venv/bin/python3'),
      '/home/ubuntu/zura-core/venv/bin/python3',
      path.join(process.env.HOME || '', 'Documents/Web Develop/Personal AI/venv/bin/python3'),
      'python3'
    ];
    const pythonBin = pythonCandidates.find(p => p === 'python3' || fs.existsSync(p)) || 'python3';
    const scriptCandidates = [
      '/home/ubuntu/zura-core/scripts/zura_executive_governor_loop.py',
      path.join(__dirname, '../../../Personal AI/scripts/zura_executive_governor_loop.py')
    ];
    const targetScript = scriptCandidates.find(p => fs.existsSync(p));
    if (!targetScript) return null;

    return await new Promise((resolve) => {
      execFile(pythonBin, [targetScript, '--json'], { timeout: 45000 }, async (err, stdout) => {
        if (err || !stdout) return resolve(null);
        try {
          const parsed = JSON.parse(stdout.trim());
          if (Array.isArray(parsed.actions_taken) && parsed.actions_taken.length > 0) {
            await sendAdminAlert(
              `👑 *[ZURA AUTONOMOUS EXECUTIVE ACTION]*\n\n` +
              parsed.actions_taken.map(a => `• ${a}`).join('\n') +
              `\n\n_Semua parameter adaptif di \`zura_adaptive_config.json\` telah diperbarui otomatis oleh Zura._`
            );
          }
          resolve(parsed);
        } catch (e) {
          resolve(null);
        }
      });
    });
  } catch (e) {
    return null;
  }
}

cron.schedule('30 9,13,17 * * *', async () => {
  console.log('[Scheduler] Menjalankan Periodic Cognitive Self-Tuning & Zura Executive Loop...');
  try {
    await trackAllInsights();
    await analyzePerformanceAndStrategize();
    await runZuraExecutiveGovernorLoop();
  } catch (err) {
    console.warn('[Scheduler] Periodic self-tuning warning:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

cron.schedule('0 21 * * *', async () => {
  console.log('[Scheduler] Menjalankan sinkronisasi insight & evaluasi strategi harian...');
  try {
    await trackAllInsights();
    await analyzePerformanceAndStrategize();
    await runZuraExecutiveGovernorLoop();
    const report = await generateInsightReportMarkdown();
    await sendAdminAlert(report);
    // Auto shadow sync to Supabase Cloud
    await syncStoriesToSupabase(50).catch(se => console.warn('[Scheduler] Supabase auto-sync failed:', se.message));
  } catch (err) {
    console.error('[Scheduler] Gagal sync insights harian:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 🔄 AUTO-REFRESH TOKEN BERKALA (Tiap tgl 1 & 15 jam 03:00 WIB)
// ==========================================
cron.schedule('0 3 1,15 * *', async () => {
  console.log('[Scheduler] Menjalankan auto-refresh token Threads terjadwal...');
  try {
    const res = await refreshThreadsToken();
    const daysLeft = Math.round((res.expires_in || 5184000) / 86400);
    await sendAdminAlert(`🔄 *Auto-Refresh Token Threads Berhasil!*\n\nMasa aktif token diperpanjang hingga *${daysLeft} hari* ke depan.`);
  } catch (err) {
    console.error('[Scheduler] Gagal auto-refresh token:', err);
    await sendAdminAlert(`🚨 *PERINGATAN: Gagal Auto-Refresh Token Threads!*\n\nError: ${err.message}`);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 💬 AUTONOMOUS AUTO-ENGAGEMENT & REPLY (Setiap 2 Jam Sekali)
// Membalas komentar netizen secara selektif dengan persona Kiki Rachmat
// Dilengkapi guardrails ketat: Max 3/post, max 10/hari, zero toxicity
// ==========================================
cron.schedule('11,43 * * * *', async () => {
  const userId = process.env.THREADS_USER_ID;
  if (!userId) return;
  console.log('[AutoReply] Menjalankan scan komentar masuk di Threads...');
  try {
    const res = await runAutoEngagementScan(userId);
    if (res.repliedCount > 0) {
      await sendAdminAlert(
        `💬 *[Auto-Engage] Kiki Membalas Netizen!*\n\n` +
        `Berhasil membalas *${res.repliedCount} komentar* di Threads secara natural.\n` +
        `Total interaksi bot hari ini: *${db.getDailyAutoReplyCount()}/4 replies* (Batas aman).`
      );
    }
  } catch (err) {
    console.warn('[AutoReply] Error saat auto-engagement scan:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 🧹 DATABASE & VPS HEALTH CHECK (Tiap Hari Jam 03:30 WIB)
// Melakukan WAL truncation & vacuum memory agar VPS tetap enteng
// ==========================================
cron.schedule('30 3 * * *', () => {
  console.log('[Maintenance] Menjalankan database checkpoint & cleanup VPS...');
  db.runMaintenance();
  if (global.gc) {
    global.gc();
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 🌊 ALGORITHMIC WAVE-CHASER RADAR (Tiap 2 Jam Sekali)
// Memindai headline isu ekonomi/kerja/urban di Detik Finance, Trends ID, & obrolan netizen
// Menjaga agar antrean topik selalu hangat sebelum slot tayang 07:15, 11:45, 13:15, 17:30, 19:30, 21:45
// ==========================================
cron.schedule('10 4,6,9,11,14,17,19,21 * * *', async () => {
  console.log('[WaveChaser] 🌊 Memindai isu tren real-time Indonesia untuk konten Threads...');
  try {
    await scanThreadsViralTrends(false);
  } catch (err) {
    console.warn('[WaveChaser] Gagal memindai isu viral berkala:', err.message);
  }
}, {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// 🚀 THREAD BUMPER (The 4-Hour Algorithmic Resurfacing)
// Jadwal bump presisi di lembah tayangan tanpa menabrak slot berikutnya:
// 1. Pagi: 10:45 WIB (selesai 1h 45m sebelum slot siang 12:30)
// 2. Siang: 16:00 WIB (selesai 4 jam sebelum slot malam 20:00)
// 3. Malam: 23:00 WIB (jam netizen begadang)
// ==========================================
async function runScheduledThreadBump(slotLabel) {
  if (process.env.EXPERIMENT_PAUSE_EXTRAS === 'true') {
    return;
  }
  const userId = process.env.THREADS_USER_ID;
  if (!userId) return;
  console.log(`[ThreadBumper] Menjalankan bump cerdas untuk slot ${slotLabel}...`);
  try {
    const res = await executeThreadBump(userId);
    if (res) {
      const link = getPostUrl(res.rootMediaId);
      await sendAdminAlert(
        `🚀 *[Thread Bumper] Post Berhasil Disundul Ulang!*\n\n` +
        `📖 *Cerita*: ${res.title}\n` +
        `💬 *Update*: "${res.bumpText}"\n\n` +
        `🔗 [Cek Live di Threads](${link})\n` +
        `Algoritma Threads akan merekomendasikan ulang thread ini ke puncak feed For You.`
      );
    }
  } catch (err) {
    console.warn('[ThreadBumper] Gagal bump:', err.message);
  }
}

cron.schedule('45 10 * * *', () => runScheduledThreadBump('PAGI (10:45 WIB)'), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

cron.schedule('0 16 * * *', () => runScheduledThreadBump('SIANG (16:00 WIB)'), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

cron.schedule('0 23 * * *', () => runScheduledThreadBump('MALAM (23:00 WIB)'), {
  scheduled: true,
  timezone: 'Asia/Jakarta'
});

// ==========================================
// ⚡ KIKI'S DAILY HOT TAKES & REALITY CHECKS
// Opini santai mengomentari berita & realitas ekonomi Indonesia (0 Link)
// 1. Pagi: 10:15 WIB (Keresahan berita pagi / dunia kerja)
// 2. Sore: 15:30 WIB (Keresahan finansial / In This Economy)
// ==========================================
async function runScheduledHotTake(slotLabel) {
  if (process.env.EXPERIMENT_PAUSE_EXTRAS === 'true') {
    return;
  }
  const userId = process.env.THREADS_USER_ID;
  if (!userId) return;
  console.log(`[HotTakes] Menjalankan opini santai untuk slot ${slotLabel}...`);
  try {
    const res = await executeHotTake(userId, slotLabel);
    if (res) {
      const link = res.permalink || getPostUrl(res.mediaId);
      await sendAdminAlert(
        `⚡ *[Hot Take Terbit]* Kiki baru saja mengunggah opini santai di Threads:\n\n` +
        `"${res.postText}"\n\n` +
        `📰 *Dasar Isu*: ${res.headline} (${res.source})\n` +
        `🔗 [Lihat di Threads](${link})\n` +
        `Format organik 0 link ini menjaga reputasi akun dan mendongkrak distribusi feed For You.`
      );
    }
  } catch (err) {
    console.warn('[HotTakes] Gagal eksekusi hot take:', err.message);
  }
}

// Extra Hot Takes (10:15 & 15:30 WIB) dinonaktifkan agar akun fokus maksimal 2-3 konten berkualitas & terkurasi Zura per hari.
// cron.schedule('15 10 * * *', ...) & cron.schedule('30 15 * * *', ...) disabled.

// Global Error Catching untuk Telegraf
bot.catch((err, ctx) => {
  console.error(`[Telegraf Error] Update ID ${ctx?.update?.update_id || 'unknown'}:`, err);
});

// Start Bot

// Autonomous Daily Quota Catch-Up Cron (10:15, 14:15, 18:15, 21:15 WIB)
cron.schedule('15 10,14,18,21 * * *', async () => {
  try {
    if (isSystemPaused() || isPostingInProgress) return;
    const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const wibHour = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta', hour: '2-digit', hour12: false }));
    const { maxPostsPerDay } = getSecondAccountAdaptiveLimits();
    const recentPubs = db.getRecentPublishedStories ? db.getRecentPublishedStories(10) : [];
    const todayPubs = recentPubs.filter(r => {
      if (!r.published_at) return false;
      const isoUtc = r.published_at.includes('T') ? r.published_at : r.published_at.replace(' ', 'T') + 'Z';
      return new Date(isoUtc).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }) === dateStr;
    });
    if (todayPubs.length >= maxPostsPerDay) return;
    const lastPubMs = todayPubs[0]?.published_at
      ? Date.parse(todayPubs[0].published_at.includes('T') ? todayPubs[0].published_at : todayPubs[0].published_at.replace(' ', 'T') + 'Z')
      : 0;
    const hoursSinceLast = lastPubMs ? (Date.now() - lastPubMs) / 3600000 : 99;
    const minCatchUpHour = maxPostsPerDay <= 1 ? 21 : (maxPostsPerDay === 2 ? 14 : 10);
    if ((todayPubs.length === 0 && wibHour >= minCatchUpHour) || (maxPostsPerDay > 1 && hoursSinceLast >= 3.0)) {
      const targetSlotNum = maxPostsPerDay === 1 ? 3 : (maxPostsPerDay === 2 ? Math.min(3, Math.max(2, todayPubs.length + 2)) : Math.min(3, todayPubs.length + 1));
      const slotConf = DAILY_SLOTS.find(s => s.slotNumber === targetSlotNum) || DAILY_SLOTS[DAILY_SLOTS.length - 1];
      if (db.getSetting(`VETO_SLOT_${dateStr}_${slotConf.time}`) === 'vetoed') return;
      console.log(`[QuotaCatchUp] Today=${todayPubs.length}/${maxPostsPerDay}, triggering catch-up for ${slotConf.label}`);
      await executeScheduledPosting(slotConf.time, slotConf.label, slotConf.slotNumber, true);
    }
  } catch (e) {
    console.warn('[QuotaCatchUp] Error:', e.message);
  }
}, { timezone: 'Asia/Jakarta' });

bot.launch().then(() => {
  console.log('🚀 Kisah Komisi Autopilot Engine AKTIF (Timezone: Asia/Jakarta)!');
  console.log('[Autopilot] Mode Just-in-Time (JIT) aktif: Konten diproduksi fresh sebelum slot tayang.');
  try { startFleetHeartbeat(); } catch (e) {}
  processInboxCandidates().catch(e => console.warn('[InboxWatcher Initial Error]:', e.message));
}).catch(err => {
  console.error('FATAL bot.launch:', err);
  process.exit(1);
});

// Graceful shutdown
async function gracefulShutdown(signal) {
  console.log(`Menangkap ${signal}, menutup dengan aman...`);
  try {
    const tasks = cron.getTasks ? cron.getTasks() : null;
    if (tasks && typeof tasks.forEach === 'function') {
      tasks.forEach(task => { try { task.stop(); } catch (_) {} });
    }
  } catch (e) {}
  try { await stopFleetHeartbeat(); } catch (e) {}
  try { bot.stop(signal); } catch (e) {}
  try { db.db.close(); } catch (e) {}
  process.exit(0);
}

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Guard terhadap unhandled error agar tidak mematikan node process secara diam-diam
process.on('unhandledRejection', (reason, promise) => {
  console.error('[Process] Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught Exception:', err);
});

function emitKisahKomisiHeartbeat() {
  try {
    const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const { maxPostsPerDay } = getSecondAccountAdaptiveLimits();
    const recentPubs = db.getRecentPublishedStories ? db.getRecentPublishedStories(10) : [];
    const todayWibCount = recentPubs.filter(r => {
      if (!r.published_at) return false;
      const isoUtc = r.published_at.includes('T') ? r.published_at : r.published_at.replace(' ', 'T') + 'Z';
      return new Date(isoUtc).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }) === dateStr;
    }).length;
    const affNow = getAdaptiveAffiliateStatus();
    humanizerCritic.writeBotBusStatus('kisahkomisi', {
      daemon: true,
      cold_start_mode: Number(affNow.quota || 0) === 0,
      today_published: todayWibCount,
      daily_target: maxPostsPerDay,
      date_wib: dateStr,
      preview_by: 'zura_autonomous',
    });
  } catch (hbErr) {
    console.warn('[BusHeartbeat] component=kisahkomisi_bus error=' + hbErr.message);
  }
}
emitKisahKomisiHeartbeat();
setInterval(emitKisahKomisiHeartbeat, 600000);
