const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const rawDbPath = process.env.DB_PATH;
const dbPath = rawDbPath
  ? (path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(__dirname, '..', rawDbPath))
  : path.join(__dirname, '../data/kisahkomisi.db');
const dbDir = path.dirname(dbPath);

if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Inisialisasi better-sqlite3
const db = new Database(dbPath);

// Konfigurasi performa & kehandalan (WAL mode + autocheckpoint + 5s busy timeout)
db.pragma('journal_mode = WAL');
db.pragma('wal_autocheckpoint = 100');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// Inisialisasi tabel dasar
function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_user_id TEXT NOT NULL,
      username TEXT,
      project_name TEXT NOT NULL,
      client_name TEXT,
      amount REAL NOT NULL,
      status TEXT CHECK(status IN ('pending', 'paid', 'cancelled')) DEFAULT 'pending',
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS stories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      topic TEXT,
      slides_json TEXT NOT NULL,
      product_name TEXT,
      product_url TEXT,
      scheduled_for DATETIME,
      published_at DATETIME,
      threads_media_id TEXT,
      status TEXT CHECK(status IN ('draft', 'queued', 'published', 'failed')) DEFAULT 'queued',
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS product_bank (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      affiliate_url TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      times_used INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS story_insights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      story_id INTEGER UNIQUE,
      threads_media_id TEXT,
      views INTEGER DEFAULT 0,
      likes INTEGER DEFAULT 0,
      replies INTEGER DEFAULT 0,
      reposts INTEGER DEFAULT 0,
      quotes INTEGER DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS account_insights (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_date DATE UNIQUE,
      views INTEGER DEFAULT 0,
      likes INTEGER DEFAULT 0,
      replies INTEGER DEFAULT 0,
      reposts INTEGER DEFAULT 0,
      quotes INTEGER DEFAULT 0,
      raw_json TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS strategy_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      summary TEXT NOT NULL,
      recommendations TEXT NOT NULL,
      top_topics TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS auto_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      threads_media_id TEXT NOT NULL,
      comment_id TEXT UNIQUE NOT NULL,
      author_username TEXT NOT NULL,
      comment_text TEXT NOT NULL,
      reply_text TEXT NOT NULL,
      reply_media_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS auto_reply_skipped (
      comment_id TEXT PRIMARY KEY,
      threads_media_id TEXT,
      author_username TEXT,
      reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_kk_ar_user_ts ON auto_replies(LOWER(author_username), created_at);

    CREATE TABLE IF NOT EXISTS hot_takes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_source TEXT,
      headline TEXT,
      post_text TEXT NOT NULL,
      threads_media_id TEXT,
      slot_label TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_commissions_user ON commissions(telegram_user_id);
    CREATE INDEX IF NOT EXISTS idx_stories_status ON stories(status);
    CREATE INDEX IF NOT EXISTS idx_stories_schedule ON stories(scheduled_for);
    CREATE INDEX IF NOT EXISTS idx_story_insights_story ON story_insights(story_id);
    CREATE INDEX IF NOT EXISTS idx_auto_replies_comment ON auto_replies(comment_id);
    CREATE INDEX IF NOT EXISTS idx_auto_replies_media ON auto_replies(threads_media_id);
    CREATE INDEX IF NOT EXISTS idx_hot_takes_created ON hot_takes(created_at);

    -- Ensure tripwire trigger against banned 4-slide carousel format (Blok C6)
    CREATE TRIGGER IF NOT EXISTS trg_prevent_banned_4_slides
    BEFORE INSERT ON stories
    FOR EACH ROW
    WHEN (
        NEW.slides_json IS NOT NULL 
        AND json_valid(NEW.slides_json) = 1 
        AND json_array_length(NEW.slides_json) = 4
    )
    BEGIN
        SELECT RAISE(ABORT, 'TRIPWIRE_TRIGGER: 4-slide carousel format is permanently banned by Zura Governance.');
    END;
  `);

  // Migrasi aman untuk kolom qc_score, qc_notes, bumped_at, dan last_media_id jika belum ada
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN qc_score REAL;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN qc_notes TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN bumped_at DATETIME;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN last_media_id TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN permalink TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN origin TEXT DEFAULT 'fiction';`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN topic_tag TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE product_bank ADD COLUMN total_commission REAL DEFAULT 0;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN variant TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN format_type TEXT DEFAULT 'story';`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN is_cliffhanger INTEGER DEFAULT 0;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN continuation_status TEXT DEFAULT 'none';`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN continuation_slides_json TEXT;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN continuation_scheduled_at DATETIME;`);
  } catch (e) {}
  try {
    db.exec(`ALTER TABLE stories ADD COLUMN continuation_parent_media_id TEXT;`);
  } catch (e) {}

  // Buat tabel experiment_schedule & post_snapshots DULU sebelum ALTER TABLE migrasi
  db.exec(`
    CREATE TABLE IF NOT EXISTS experiment_schedule (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day_number INTEGER NOT NULL,
      scheduled_date DATE NOT NULL,
      slot_time TEXT NOT NULL,
      variant TEXT CHECK(variant IN ('A', 'B')) NOT NULL,
      theme TEXT NOT NULL,
      topic_tag TEXT NOT NULL,
      origin TEXT CHECK(origin IN ('fiction', 'submitted')) DEFAULT 'fiction',
      status TEXT CHECK(status IN ('pending', 'running', 'completed', 'failed')) DEFAULT 'pending',
      story_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS post_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      story_id INTEGER NOT NULL,
      threads_media_id TEXT NOT NULL,
      snapshot_interval TEXT CHECK(snapshot_interval IN ('1h', '6h', '24h', '72h', 'cumulative')) NOT NULL,
      views INTEGER DEFAULT 0,
      likes INTEGER DEFAULT 0,
      replies INTEGER DEFAULT 0,
      external_replies INTEGER DEFAULT 0,
      reposts INTEGER DEFAULT 0,
      quotes INTEGER DEFAULT 0,
      is_backfill INTEGER DEFAULT 0,
      recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS daily_experiment_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      log_date DATE UNIQUE NOT NULL,
      day_number INTEGER NOT NULL,
      variant_a_views_24h INTEGER DEFAULT 0,
      variant_b_views_24h INTEGER DEFAULT 0,
      owner_comments_count INTEGER DEFAULT 0,
      new_followers_count INTEGER DEFAULT 0,
      publish_failed_flag INTEGER DEFAULT 0,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS niche_analytics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      niche_tag TEXT UNIQUE NOT NULL,
      category_label TEXT NOT NULL,
      is_locked INTEGER DEFAULT 0,
      lock_reason TEXT,
      total_posts INTEGER DEFAULT 0,
      total_views INTEGER DEFAULT 0,
      total_likes INTEGER DEFAULT 0,
      total_replies INTEGER DEFAULT 0,
      avg_views REAL DEFAULT 0,
      avg_replies REAL DEFAULT 0,
      last_tested_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_media ON post_snapshots(threads_media_id);
    CREATE INDEX IF NOT EXISTS idx_snapshots_interval ON post_snapshots(snapshot_interval);
    CREATE INDEX IF NOT EXISTS idx_exp_schedule_date ON experiment_schedule(scheduled_date, slot_time);
    CREATE INDEX IF NOT EXISTS idx_niche_locked ON niche_analytics(is_locked);
  `);

  try {
    db.exec(`ALTER TABLE post_snapshots ADD COLUMN external_replies INTEGER DEFAULT 0;`);
  } catch (e) {}

  try {
    db.exec(`ALTER TABLE post_snapshots ADD COLUMN is_backfill INTEGER DEFAULT 0;`);
  } catch (e) {}

  // Tandai seluruh snapshot awal historis sebagai backfill
  try {
    db.exec(`UPDATE post_snapshots SET is_backfill = 1 WHERE recorded_at <= '2026-10-24 05:00:00';`);
  } catch (e) {}

  // Seed dan sinkronisasi pilar niche (semua eksplorasi terbuka, tidak di-lock ke finansial)
  const expandedNiches = [
    { tag: 'finansial', label: 'Finansial & In This Economy', locked: 0, reason: null },
    { tag: 'krl', label: 'Komuter & Transportasi Publik', locked: 0, reason: null },
    { tag: 'duniakerja', label: 'Dunia Kerja & Kantor', locked: 0, reason: null },
    { tag: 'remote_tech', label: 'Remote Worker & Tech Lifestyle', locked: 0, reason: null },
    { tag: 'corporate_dilemma', label: 'Dilema Karir & Politik Kantor', locked: 0, reason: null },
    { tag: 'workplace_setup', label: 'Gadget Meja Kerja & Produktivitas', locked: 0, reason: null },
    { tag: 'kultur_digital', label: 'Kultur Digital & FOMO Urban', locked: 0, reason: null },
    { tag: 'adulting_taboo', label: 'Adulting Taboo & Dilema Keluarga', locked: 0, reason: null },
    { tag: 'etika_karier', label: 'Etika Kantor & Politik Korporat', locked: 0, reason: null },
    { tag: 'perantauan_daerah', label: 'Realitas Perantauan Daerah', locked: 0, reason: null },
    { tag: 'anakkos', label: 'Anak Kos & Kontrakan', locked: 0, reason: null },
    { tag: 'relasi', label: 'Percintaan & Kencan', locked: 0, reason: null },
    { tag: 'rumahtangga', label: 'Tetangga & Lingkungan', locked: 0, reason: null },
    { tag: 'lifestyle_belanja', label: 'Belanja & Gaya Hidup', locked: 0, reason: null },
    { tag: 'radar_viral', label: 'Live Real-time Trending Radar', locked: 0, reason: null }
  ];
  const insertNiche = db.prepare(`
    INSERT OR IGNORE INTO niche_analytics (niche_tag, category_label, is_locked, lock_reason)
    VALUES (?, ?, ?, ?)
  `);
  expandedNiches.forEach(n => insertNiche.run(n.tag, n.label, n.locked, n.reason));

  // Seed produk penunjang kerja & produktivitas (High-Ticket & Problem-Solver)
  const seedTechProducts = [
    { category: 'Elektronik & Kerja', name: 'Baseus i-Wok Series Monitor Light Bar Lampu Layar Komputer', url: 'https://s.shopee.co.id/6AlvzebJ5P' },
    { category: 'Elektronik & Kerja', name: 'Delux M618DB Wireless Vertical Ergonomic Mouse Anti Pegal', url: 'https://s.shopee.co.id/7fajmPVb2m' },
    { category: 'Kerja & Kantor', name: 'Memory Foam Keyboard Wrist Rest Pad Sandaran Tangan Empuk', url: 'https://s.shopee.co.id/5fpfOjdD6K' }
  ];
  const insertProd = db.prepare(`
    INSERT INTO product_bank (category, name, description, affiliate_url, active)
    SELECT ?, ?, 'Produk affiliate rekomendasi penunjang produktivitas', ?, 1
    WHERE NOT EXISTS (SELECT 1 FROM product_bank WHERE name = ?)
  `);
  seedTechProducts.forEach(p => insertProd.run(p.category, p.name, p.url, p.name));
}

initSchema();

module.exports = {
  db,
  // Komisi helpers
  addCommission: (data) => {
    const stmt = db.prepare(`
      INSERT INTO commissions (telegram_user_id, username, project_name, client_name, amount, status, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      String(data.userId),
      data.username || null,
      data.projectName,
      data.clientName || null,
      Number(data.amount),
      data.status || 'pending',
      data.notes || null
    );
    return info.lastInsertRowid;
  },

  getCommissionsByUser: (userId, limit = 10) => {
    return db.prepare(`
      SELECT * FROM commissions 
      WHERE telegram_user_id = ? 
      ORDER BY created_at DESC 
      LIMIT ?
    `).all(String(userId), limit);
  },

  getSummaryByUser: (userId) => {
    return db.prepare(`
      SELECT 
        status, 
        COUNT(*) as count, 
        COALESCE(SUM(amount), 0) as total_amount 
      FROM commissions 
      WHERE telegram_user_id = ? 
      GROUP BY status
    `).all(String(userId));
  },

  // Stories helpers
  addStoryToQueue: (story) => {
    const stmt = db.prepare(`
      INSERT INTO stories (title, topic, slides_json, product_name, product_url, scheduled_for, status, qc_score, qc_notes, origin, topic_tag, variant, format_type)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      story.title,
      story.topic || 'Umum',
      JSON.stringify(story.slides),
      story.productName || null,
      story.productUrl || null,
      story.scheduledFor,
      story.qcScore || null,
      story.qcNotes || null,
      story.origin || 'fiction',
      story.topicTag || null,
      story.variant || null,
      story.formatType || story.format_type || 'story_affiliate'
    );
    return info.lastInsertRowid;
  },

  recordPostSnapshot: (storyId, mediaId, interval, views, likes, replies, reposts, quotes, externalReplies = 0, isBackfill = 0) => {
    return db.prepare(`
      INSERT INTO post_snapshots (story_id, threads_media_id, snapshot_interval, views, likes, replies, reposts, quotes, external_replies, is_backfill)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(storyId, mediaId, interval, views, likes, replies, reposts, quotes, externalReplies, isBackfill);
  },

  hasPostSnapshot: (mediaId, interval) => {
    const row = db.prepare(`
      SELECT id FROM post_snapshots WHERE threads_media_id = ? AND snapshot_interval = ?
    `).get(mediaId, interval);
    return Boolean(row);
  },

  getPostSnapshots: (storyId) => {
    return db.prepare(`
      SELECT * FROM post_snapshots WHERE story_id = ? ORDER BY id ASC
    `).all(storyId);
  },

  getPublishedStoriesForSnapshots: (limitHours = 80, limit = 25) => {
    return db.prepare(`
      SELECT id, title, published_at, threads_media_id, origin, topic_tag, variant
      FROM stories
      WHERE status = 'published'
        AND threads_media_id IS NOT NULL
        AND datetime(published_at) >= datetime('now', '-' || ? || ' hours')
      ORDER BY id DESC
      LIMIT ?
    `).all(limitHours, limit);
  },

  getExperimentSlot: (dateStr, slotTime) => {
    return db.prepare(`
      SELECT * FROM experiment_schedule 
      WHERE scheduled_date = ? AND slot_time = ?
    `).get(dateStr, slotTime);
  },

  updateExperimentSlot: (id, status, storyId = null) => {
    return db.prepare(`
      UPDATE experiment_schedule 
      SET status = ?, story_id = COALESCE(?, story_id) 
      WHERE id = ?
    `).run(status, storyId, id);
  },

  upsertDailyExperimentLog: (log) => {
    return db.prepare(`
      INSERT INTO daily_experiment_logs (log_date, day_number, variant_a_views_24h, variant_b_views_24h, owner_comments_count, new_followers_count, publish_failed_flag, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(log_date) DO UPDATE SET
        variant_a_views_24h = excluded.variant_a_views_24h,
        variant_b_views_24h = excluded.variant_b_views_24h,
        owner_comments_count = excluded.owner_comments_count,
        new_followers_count = excluded.new_followers_count,
        publish_failed_flag = excluded.publish_failed_flag,
        notes = excluded.notes
    `).run(
      log.date,
      log.dayNumber,
      log.variantAViews24h || 0,
      log.variantBViews24h || 0,
      log.ownerCommentsCount || 0,
      log.newFollowersCount || 0,
      log.publishFailedFlag || 0,
      log.notes || null
    );
  },

  getQueuedStoriesCount: () => {
    return db.prepare(`SELECT count(*) as count FROM stories WHERE status = 'queued'`).get().count;
  },

  getQueuedFormatBreakdown: () => {
    const rows = db.prepare(`SELECT format_type, count(*) as count FROM stories WHERE status = 'queued' GROUP BY format_type`).all();
    const res = {};
    rows.forEach(r => {
      res[r.format_type || 'story_affiliate'] = r.count;
    });
    return res;
  },

  getNextQueuedStory: (formatType = null) => {
    if (formatType) {
      return db.prepare(`
        SELECT * FROM stories 
        WHERE status = 'queued' AND format_type = ? 
        ORDER BY id ASC 
        LIMIT 1
      `).get(formatType) || null;
    }
    return db.prepare(`
      SELECT * FROM stories 
      WHERE status = 'queued' 
      ORDER BY id ASC 
      LIMIT 1
    `).get();
  },

  getStoryById: (id) => {
    return db.prepare(`SELECT * FROM stories WHERE id = ?`).get(id);
  },

  getUpcomingStories: (limit = 6) => {
    return db.prepare(`
      SELECT id, title, topic, product_name, format_type, slides_json, scheduled_for, status, qc_score, qc_notes 
      FROM stories 
      WHERE status = 'queued' 
      ORDER BY id ASC 
      LIMIT ?
    `).all(limit);
  },

  markStoryPublished: (id, threadsMediaId, lastMediaId = null, permalink = null) => {
    return db.prepare(`
      UPDATE stories 
      SET status = 'published', published_at = CURRENT_TIMESTAMP, threads_media_id = ?, last_media_id = ?, permalink = ? 
      WHERE id = ?
    `).run(threadsMediaId, lastMediaId || threadsMediaId, permalink, id);
  },

  updateStoryLastMediaId: (id, lastMediaId) => {
    return db.prepare(`
      UPDATE stories 
      SET last_media_id = ? 
      WHERE id = ?
    `).run(lastMediaId, id);
  },

  savePendingCliffhanger: (id, parentMediaId, remainingSlides, continuationScheduledAt) => {
    return db.prepare(`
      UPDATE stories
      SET is_cliffhanger = 1,
          continuation_status = 'pending',
          continuation_parent_media_id = ?,
          continuation_slides_json = ?,
          continuation_scheduled_at = ?
      WHERE id = ?
    `).run(
      parentMediaId,
      typeof remainingSlides === 'string' ? remainingSlides : JSON.stringify(remainingSlides),
      continuationScheduledAt,
      id
    );
  },

  getPendingCliffhangers: () => {
    return db.prepare(`
      SELECT * FROM stories
      WHERE is_cliffhanger = 1 AND continuation_status = 'pending'
      ORDER BY id ASC
    `).all();
  },

  markCliffhangerCompleted: (id, continuationMediaId = null) => {
    return db.prepare(`
      UPDATE stories
      SET continuation_status = 'completed',
          last_media_id = COALESCE(?, last_media_id)
      WHERE id = ?
    `).run(continuationMediaId, id);
  },

  markCliffhangerCanceled: (id, reason = '') => {
    return db.prepare(`
      UPDATE stories
      SET continuation_status = 'canceled',
          error_message = COALESCE(error_message || ' | ', '') || 'Cliffhanger canceled: ' || ?
      WHERE id = ?
    `).run(reason, id);
  },

  getRecentStoryTopics: (limit = 10) => {
    const rows = db.prepare(`
      SELECT topic FROM stories 
      ORDER BY id DESC 
      LIMIT ?
    `).all(limit);
    return rows.map(r => r.topic).filter(Boolean);
  },

  markStoryFailed: (id, errorMessage) => {
    return db.prepare(`
      UPDATE stories 
      SET status = 'failed', error_message = ? 
      WHERE id = ?
    `).run(errorMessage, id);
  },

  // Product bank helper (epsilon-greedy: 60% pemenang komisi, 40% eksplorasi produk yang jarang dipakai)
  getRandomProduct: (categoriesOrTopic) => {
    const JUNK_PRODUCT_RE = /netpot|hidroponik|polymailer|double\s*tape|punch\s*bowl|lakban|bubble\s*wrap/i;
    const allActive = db.prepare(`SELECT * FROM product_bank WHERE active = 1`).all()
      .filter(p => !JUNK_PRODUCT_RE.test(`${p.name || ''} ${p.category || ''}`));

    if (allActive.length === 0) return null;

    const exploreMode = Math.random() < 0.4;
    const sortFn = (a, b) => {
      if (!exploreMode) {
        const commDiff = Number(b.total_commission || 0) - Number(a.total_commission || 0);
        if (commDiff !== 0) return commDiff;
      }
      const usedDiff = Number(a.times_used || 0) - Number(b.times_used || 0);
      if (usedDiff !== 0) return usedDiff;
      return Math.random() - 0.5;
    };

    let prod = null;
    const hasFilter = (Array.isArray(categoriesOrTopic) && categoriesOrTopic.length > 0)
      || (typeof categoriesOrTopic === 'string' && categoriesOrTopic.trim().length > 0);

    if (hasFilter) {
      const terms = (Array.isArray(categoriesOrTopic) ? categoriesOrTopic : [categoriesOrTopic])
        .map(t => String(t || '').toLowerCase().trim())
        .filter(Boolean);
      const keywords = Array.from(new Set(
        terms.flatMap(t => t.split(/[^a-z0-9]+/).filter(w => w.length >= 3))
      ));

      const scored = allActive.map(p => {
        const cat = String(p.category || '').toLowerCase();
        const nameDesc = `${p.name || ''} ${p.description || ''}`.toLowerCase();
        let score = 0;
        for (const t of terms) {
          if (cat && (cat === t || cat.includes(t) || t.includes(cat))) {
            score += 6;
          }
        }
        for (const kw of keywords) {
          if (nameDesc.includes(kw)) score += 3;
        }
        return { p, score };
      }).filter(x => x.score >= 6);

      if (scored.length === 0) {
        allActive.sort(sortFn);
        prod = allActive[0];
      } else {
        scored.sort((a, b) => (b.score - a.score) || sortFn(a.p, b.p));
        prod = scored[0].p;
      }
    } else {
      allActive.sort(sortFn);
      prod = allActive[0];
    }

    if (prod) {
      db.prepare(`UPDATE product_bank SET times_used = times_used + 1 WHERE id = ?`).run(prod.id);
    }
    return prod;
  },

  getAllProducts: () => {
    return db.prepare(`SELECT * FROM product_bank WHERE active = 1 ORDER BY id ASC`).all();
  },

  syncCatalogFromZuraAdaptiveConfig: (cfgPath = null) => {
    const candidates = [
      cfgPath,
      process.env.ZURA_ADAPTIVE_CONFIG_PATH,
      '/home/ubuntu/zura-core/data/zura_adaptive_config.json',
      path.join(__dirname, '../../../Personal AI/data/zura_adaptive_config.json'),
      path.join(__dirname, '../data/zura_adaptive_config.json')
    ].filter(Boolean);
    for (const p of candidates) {
      try {
        if (!fs.existsSync(p)) continue;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        const prods = parsed?.second_account?.recommended_catalog_products;
        if (!Array.isArray(prods) || prods.length === 0) return 0;
        let synced = 0;
        const insertStmt = db.prepare(`
          INSERT INTO product_bank (category, name, description, affiliate_url, active)
          SELECT ?, ?, 'Produk katalog terverifikasi Zura', ?, 1
          WHERE NOT EXISTS (SELECT 1 FROM product_bank WHERE affiliate_url = ?)
        `);
        for (const item of prods) {
          const name = String(item?.name || '').trim();
          const url = String(item?.affiliate_url || '').trim();
          const cat = String(item?.category || 'Rekomendasi').trim();
          if (!name || !url || !/^https?:\/\//i.test(url)) continue;
          const res = insertStmt.run(cat, name, url, url);
          if (res.changes > 0) synced++;
        }
        return synced;
      } catch (_) {}
    }
    return 0;
  },

  addProduct: (name, affiliateUrl, category = 'Rekomendasi') => {
    const stmt = db.prepare(`
      INSERT INTO product_bank (category, name, description, affiliate_url)
      VALUES (?, ?, ?, ?)
    `);
    const info = stmt.run(category, name, 'Produk affiliate rekomendasi', affiliateUrl);
    return info.lastInsertRowid;
  },

  clearProducts: () => {
    return db.prepare(`DELETE FROM product_bank`).run();
  },

  getSetting: (key, defaultValue = null) => {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(key);
    return row ? row.value : defaultValue;
  },

  setSetting: (key, value) => {
    return db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) 
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, String(value));
  },

  // Insights & Analytics Helpers
  upsertStoryInsight: (storyId, mediaId, metrics) => {
    return db.prepare(`
      INSERT INTO story_insights (story_id, threads_media_id, views, likes, replies, reposts, quotes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(story_id) DO UPDATE SET
        views = excluded.views,
        likes = excluded.likes,
        replies = excluded.replies,
        reposts = excluded.reposts,
        quotes = excluded.quotes,
        updated_at = CURRENT_TIMESTAMP
    `).run(
      storyId,
      mediaId,
      Number(metrics.views || 0),
      Number(metrics.likes || 0),
      Number(metrics.replies || 0),
      Number(metrics.reposts || 0),
      Number(metrics.quotes || 0)
    );
  },

  upsertAccountInsight: (snapshotDate, metrics, rawJson = null) => {
    return db.prepare(`
      INSERT INTO account_insights (snapshot_date, views, likes, replies, reposts, quotes, raw_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(snapshot_date) DO UPDATE SET
        views = excluded.views,
        likes = excluded.likes,
        replies = excluded.replies,
        reposts = excluded.reposts,
        quotes = excluded.quotes,
        raw_json = excluded.raw_json
    `).run(
      snapshotDate,
      Number(metrics.views || 0),
      Number(metrics.likes || 0),
      Number(metrics.replies || 0),
      Number(metrics.reposts || 0),
      Number(metrics.quotes || 0),
      rawJson ? JSON.stringify(rawJson) : null
    );
  },

  getLatestAccountInsight: () => {
    return db.prepare(`SELECT * FROM account_insights ORDER BY snapshot_date DESC LIMIT 1`).get();
  },

  getAccountInsightsHistory: (limit = 7) => {
    return db.prepare(`SELECT * FROM account_insights ORDER BY snapshot_date DESC LIMIT ?`).all(limit);
  },

  getTopPerformingStories: (limit = 5) => {
    return db.prepare(`
      SELECT s.id, s.title, s.topic, s.format_type, s.topic_tag, s.slides_json, s.product_name, s.published_at,
             COALESCE(i.views, 0) as views,
             COALESCE(i.likes, 0) as likes,
             COALESCE(i.replies, 0) as replies,
             COALESCE(i.reposts, 0) as reposts
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
      ORDER BY views DESC, likes DESC, s.id DESC
      LIMIT ?
    `).all(limit);
  },

  getWinningStoryExamples: (limit = 3) => {
    const rows = db.prepare(`
      SELECT s.id, s.title, s.topic, s.format_type, s.topic_tag, s.slides_json,
             COALESCE(i.views, 0) as views,
             COALESCE(i.likes, 0) as likes,
             COALESCE(i.replies, 0) as replies
      FROM stories s
      JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL AND i.views >= 25
      ORDER BY i.views DESC, i.replies DESC
      LIMIT ?
    `).all(limit);

    return rows.map(r => {
      let slides = [];
      try { slides = JSON.parse(r.slides_json); } catch (e) { slides = [String(r.slides_json || '')]; }
      return {
        ...r,
        slides,
        firstSlide: slides[0] || ''
      };
    });
  },

  getUnderperformingStoryExamples: (limit = 3) => {
    const rows = db.prepare(`
      SELECT s.id, s.title, s.topic, s.format_type, s.topic_tag, s.slides_json,
             COALESCE(i.views, 0) as views,
             COALESCE(i.likes, 0) as likes,
             COALESCE(i.replies, 0) as replies
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published'
        AND s.threads_media_id IS NOT NULL
        AND s.published_at <= datetime('now', '-6 hours')
        AND COALESCE(i.views, 0) <= 15
      ORDER BY s.id DESC
      LIMIT ?
    `).all(limit);

    return rows.map(r => {
      let slides = [];
      try { slides = JSON.parse(r.slides_json); } catch (e) { slides = [String(r.slides_json || '')]; }
      return {
        ...r,
        slides,
        firstSlide: slides[0] || ''
      };
    });
  },

  getFormatPerformanceStats: () => {
    return db.prepare(`
      SELECT
        COALESCE(s.format_type, 'story_affiliate') as format_type,
        COUNT(s.id) as total_posts,
        ROUND(AVG(COALESCE(i.views, 0)), 1) as avg_views,
        MAX(COALESCE(i.views, 0)) as max_views,
        ROUND(AVG(COALESCE(i.replies, 0)), 1) as avg_replies,
        SUM(COALESCE(i.views, 0)) as sum_views
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
      GROUP BY COALESCE(s.format_type, 'story_affiliate')
      ORDER BY avg_views DESC
    `).all();
  },

  getRecentNetizenCommentsForIdeation: (limit = 10) => {
    return db.prepare(`
      SELECT comment_text, author_username, reply_text, created_at
      FROM auto_replies
      WHERE comment_text IS NOT NULL AND LENGTH(TRIM(comment_text)) >= 12
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
  },

  getAllPublishedStoriesWithMediaId: () => {
    return db.prepare(`
      SELECT id, title, topic, format_type, product_name, threads_media_id, published_at
      FROM stories 
      WHERE status = 'published' AND threads_media_id IS NOT NULL
      ORDER BY id DESC
    `).all();
  },

  getRecentPublishedStories: (limit = 25) => {
    return db.prepare(`
      SELECT id, title, topic, format_type, product_name, threads_media_id, published_at
      FROM stories 
      WHERE status = 'published' AND threads_media_id IS NOT NULL
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);
  },

  getRecentPublishedStoriesWithInsights: (limit = 15) => {
    return db.prepare(`
      SELECT s.id, s.title, s.topic, s.format_type, s.product_name, s.threads_media_id, s.published_at,
             COALESCE(i.views, 0) as views,
             COALESCE(i.likes, 0) as likes,
             COALESCE(i.replies, 0) as replies
      FROM stories s
      LEFT JOIN story_insights i ON s.id = i.story_id
      WHERE s.status = 'published' AND s.threads_media_id IS NOT NULL
      ORDER BY s.id DESC
      LIMIT ?
    `).all(limit);
  },

  getRecentStoriesForDeduplication: (limit = 40) => {
    const rows = db.prepare(`
      SELECT id, title, topic, format_type, slides_json, status, created_at, published_at
      FROM stories
      WHERE status IN ('published', 'queued')
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);

    return rows.map(r => {
      let slides = [];
      try {
        slides = JSON.parse(r.slides_json);
      } catch (e) {
        slides = [r.slides_json];
      }
      return {
        ...r,
        slides
      };
    });
  },

  getRecentFinancialDetails: (limit = 20) => {
    const stories = db.prepare(`
      SELECT id, slides_json, topic, format_type, published_at
      FROM stories
      WHERE status IN ('published', 'queued')
        AND (format_type = 'financial_breakdown' OR topic LIKE '%gaji%' OR slides_json LIKE '%gaji%')
      ORDER BY id DESC
      LIMIT ?
    `).all(limit);

    const details = [];
    for (const s of stories) {
      let text = '';
      try {
        const parsed = JSON.parse(s.slides_json);
        text = Array.isArray(parsed) ? parsed.join(' ') : String(parsed);
      } catch (e) {
        text = String(s.slides_json);
      }

      // Ekstraksi nominal gaji hanya jika ada satuan uang (jt/juta/ribu/rb) agar "gaji 2 tahun" tidak salah hitung
      const incomeMatch = text.match(/(?:gaji|income)\s*(?:sebesar)?\s*(\d+[,\.]?\d*)\s*(jt|juta|ribu|rb)\b/i);
      let incomeJt = null;
      if (incomeMatch && incomeMatch[1]) {
        let valStr = incomeMatch[1].replace(',', '.');
        let val = parseFloat(valStr);
        const unit = (incomeMatch[2] || '').toLowerCase();
        if (unit === 'ribu' || unit === 'rb') val = val / 1000;
        incomeJt = Number(val.toFixed(1));
      }

      // Ekstraksi lokasi (case-insensitive untuk nama kota lowercase maupun capitalize)
      const locationMatch = text.match(/\bdi\s+([a-zA-Z][a-zA-Z\s\/\(\)]{1,24}?)(?::|\n|\r|,|\.|$)/i);
      const location = locationMatch ? locationMatch[1].trim() : null;

      details.push({
        id: s.id,
        incomeJt,
        location,
        textSnippet: text.slice(0, 150)
      });
    }
    return details;
  },

  recordStrategyLog: (summary, recommendations, topTopics = null) => {
    return db.prepare(`
      INSERT INTO strategy_logs (summary, recommendations, top_topics)
      VALUES (?, ?, ?)
    `).run(
      summary || 'Evaluasi performa berkala akun',
      recommendations || 'Optimasi engagement konten dan pilar organik',
      topTopics ? JSON.stringify(topTopics) : null
    );
  },

  getLatestStrategyLog: () => {
    return db.prepare(`SELECT * FROM strategy_logs ORDER BY id DESC LIMIT 1`).get();
  },

  // Auto-Reply Helpers
  isCommentReplied: (commentId) => {
    const row = db.prepare(`SELECT id FROM auto_replies WHERE comment_id = ?`).get(commentId);
    return !!row;
  },

  logAutoReply: ({ threadsMediaId, commentId, authorUsername, commentText, replyText, replyMediaId }) => {
    return db.prepare(`
      INSERT INTO auto_replies (threads_media_id, comment_id, author_username, comment_text, reply_text, reply_media_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(threadsMediaId, commentId, authorUsername, commentText, replyText, replyMediaId || null);
  },

  getDailyAutoReplyCount: () => {
    const row = db.prepare(`
      SELECT COUNT(*) as cnt 
      FROM auto_replies 
      WHERE created_at >= datetime('now', '-24 hours')
    `).get();
    return row ? row.cnt : 0;
  },

  getAutoReplyCountForMedia: (mediaId) => {
    const row = db.prepare(`
      SELECT COUNT(*) as cnt 
      FROM auto_replies 
      WHERE threads_media_id = ?
    `).get(mediaId);
    return row ? row.cnt : 0;
  },

  getAutoReplyCountWithLink: (mediaId) => {
    const row = db.prepare(`
      SELECT COUNT(*) as cnt 
      FROM auto_replies 
      WHERE threads_media_id = ? AND (reply_text LIKE '%http://%' OR reply_text LIKE '%https://%' OR reply_text LIKE '%shope%')
    `).get(mediaId);
    return row ? row.cnt : 0;
  },

  hasRepliedToUserInMedia: (mediaId, username) => {
    if (!mediaId || !username) return false;
    const row = db.prepare(`
      SELECT id FROM auto_replies 
      WHERE threads_media_id = ? AND LOWER(author_username) = LOWER(?)
      LIMIT 1
    `).get(mediaId, username.trim());
    return !!row;
  },

  isCommentSkipped: (commentId) => {
    if (!commentId) return false;
    const row = db.prepare('SELECT 1 FROM auto_reply_skipped WHERE comment_id = ?').get(commentId);
    return !!row;
  },

  logSkippedComment: ({ commentId, threadsMediaId = '', authorUsername = '', reason = 'skipped' }) => {
    if (!commentId) return;
    db.prepare(`
      INSERT OR IGNORE INTO auto_reply_skipped (comment_id, threads_media_id, author_username, reason)
      VALUES (?, ?, ?, ?)
    `).run(commentId, threadsMediaId, authorUsername, reason);
  },

  hasRepliedToUserRecently: (username, hours = 72) => {
    if (!username) return false;
    const row = db.prepare(`
      SELECT 1 FROM auto_replies
      WHERE LOWER(author_username) = LOWER(?)
        AND datetime(created_at) >= datetime('now', '-' || ? || ' hours')
      LIMIT 1
    `).get(username.trim(), hours);
    return !!row;
  },

  getLastAutoReplyTimestamp: () => {
    const row = db.prepare('SELECT created_at FROM auto_replies ORDER BY id DESC LIMIT 1').get();
    if (!row || !row.created_at) return 0;
    const ms = new Date(String(row.created_at).includes('T') ? row.created_at : `${row.created_at}Z`).getTime();
    return Number.isNaN(ms) ? 0 : ms;
  },

  getRecentAutoReplies: (limit = 12) => {
    return db.prepare(`
      SELECT reply_text FROM auto_replies
      WHERE reply_text IS NOT NULL AND trim(reply_text) != ''
      ORDER BY id DESC LIMIT ?
    `).all(limit).map(r => r.reply_text);
  },

  // Thread Bumper Helpers
  getLatestPublishedStoryUnbumped: (minHoursAgo = 1.5, maxHoursAgo = 24) => {
    return db.prepare(`
      SELECT 
        s.id, s.title, s.topic, s.slides_json, s.product_name, s.product_url,
        s.threads_media_id, s.last_media_id, s.published_at,
        COALESCE(si.views, 0) as views,
        COALESCE(si.likes, 0) as likes,
        COALESCE(si.replies, 0) as replies
      FROM stories s
      LEFT JOIN story_insights si ON s.id = si.story_id
      WHERE s.status = 'published' 
        AND s.threads_media_id IS NOT NULL 
        AND s.bumped_at IS NULL
        AND datetime(s.published_at) >= datetime('now', '-' || ? || ' hours')
        AND datetime(s.published_at) <= datetime('now', '-' || ? || ' hours')
      ORDER BY COALESCE(si.views, 0) DESC, s.id DESC
      LIMIT 1
    `).get(maxHoursAgo, minHoursAgo);
  },

  markStoryBumped: (storyId) => {
    return db.prepare(`UPDATE stories SET bumped_at = CURRENT_TIMESTAMP WHERE id = ?`).run(storyId);
  },

  // Hot Takes Helpers
  logHotTake: ({ topicSource, headline, postText, threadsMediaId, slotLabel }) => {
    return db.prepare(`
      INSERT INTO hot_takes (topic_source, headline, post_text, threads_media_id, slot_label)
      VALUES (?, ?, ?, ?, ?)
    `).run(topicSource || 'news_radar', headline || null, postText, threadsMediaId || null, slotLabel || null);
  },

  getRecentHotTakes: (limit = 10) => {
    return db.prepare(`
      SELECT * FROM hot_takes 
      ORDER BY id DESC 
      LIMIT ?
    `).all(limit);
  },

  // Database maintenance: passive checkpoint WAL without unlinking open descriptors across processes
  runMaintenance: () => {
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
      return true;
    } catch (e) {
      console.warn('[DB] Maintenance warning:', e.message);
      return false;
    }
  },

  // Adaptive Multi-Niche Lock & Explorer Helpers
  getLockedNiches: () => {
    const rows = db.prepare(`SELECT niche_tag FROM niche_analytics WHERE is_locked = 1 ORDER BY avg_views DESC`).all();
    return rows.map(r => r.niche_tag);
  },

  getExploringNiches: () => {
    const rows = db.prepare(`SELECT niche_tag FROM niche_analytics WHERE is_locked = 0 ORDER BY last_tested_at ASC, id ASC`).all();
    return rows.map(r => r.niche_tag);
  },

  getAllNiches: () => {
    return db.prepare(`SELECT * FROM niche_analytics ORDER BY is_locked DESC, avg_views DESC`).all();
  },

  setNicheLock: (nicheTag, isLocked, reason = null) => {
    return db.prepare(`
      UPDATE niche_analytics 
      SET is_locked = ?, lock_reason = ?, updated_at = CURRENT_TIMESTAMP
      WHERE niche_tag = ?
    `).run(isLocked ? 1 : 0, reason, nicheTag);
  },

  recordNichePostUsage: (nicheTag) => {
    return db.prepare(`
      UPDATE niche_analytics 
      SET total_posts = total_posts + 1, last_tested_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE niche_tag = ?
    `).run(nicheTag);
  },

  updateNicheMetrics: (nicheTag, { views = 0, likes = 0, replies = 0 }) => {
    const current = db.prepare(`SELECT total_posts, total_views, total_likes, total_replies FROM niche_analytics WHERE niche_tag = ?`).get(nicheTag);
    if (!current) return false;
    const newViews = current.total_views + views;
    const newLikes = current.total_likes + likes;
    const newReplies = current.total_replies + replies;
    const posts = Math.max(current.total_posts, 1);
    const avgViews = Number((newViews / posts).toFixed(1));
    const avgReplies = Number((newReplies / posts).toFixed(1));

    return db.prepare(`
      UPDATE niche_analytics 
      SET total_views = ?, total_likes = ?, total_replies = ?, avg_views = ?, avg_replies = ?, updated_at = CURRENT_TIMESTAMP
      WHERE niche_tag = ?
    `).run(newViews, newLikes, newReplies, avgViews, avgReplies, nicheTag);
  },

  // Meta Threads Adaptive Circuit Breaker Helpers
  isMetaCircuitBreakerActive: () => {
    const until = db.prepare(`SELECT value FROM app_settings WHERE key = 'META_CIRCUIT_BREAKER_UNTIL'`).get();
    if (!until || !until.value) return false;
    const expiry = new Date(until.value).getTime();
    if (Date.now() < expiry) {
      return true;
    }
    // Expired, auto clear both timestamp & reason
    db.prepare(`DELETE FROM app_settings WHERE key IN ('META_CIRCUIT_BREAKER_UNTIL', 'META_CIRCUIT_BREAKER_REASON')`).run();
    return false;
  },

  getMetaCircuitBreakerStatus: () => {
    const until = db.prepare(`SELECT value FROM app_settings WHERE key = 'META_CIRCUIT_BREAKER_UNTIL'`).get();
    const reason = db.prepare(`SELECT value FROM app_settings WHERE key = 'META_CIRCUIT_BREAKER_REASON'`).get();
    if (!until || !until.value) return { active: false };
    const expiry = new Date(until.value).getTime();
    const remainingMinutes = Math.max(0, Math.round((expiry - Date.now()) / 60000));
    return {
      active: Date.now() < expiry,
      until: until.value,
      remainingMinutes,
      reason: reason?.value || 'Rate limit / Meta API safety trip'
    };
  },

  tripMetaCircuitBreaker: (reason = 'Meta rate limit / spam detection', durationMinutes = 120) => {
    const expiryDate = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES ('META_CIRCUIT_BREAKER_UNTIL', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(expiryDate);
    db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES ('META_CIRCUIT_BREAKER_REASON', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(reason);
    console.warn(`[CircuitBreaker] 🚨 Meta Circuit Breaker TRIPPED for ${durationMinutes}m! Reason: ${reason}`);
    return { expiryDate, durationMinutes, reason };
  },

  clearMetaCircuitBreaker: () => {
    db.prepare(`DELETE FROM app_settings WHERE key IN ('META_CIRCUIT_BREAKER_UNTIL', 'META_CIRCUIT_BREAKER_REASON')`).run();
    console.log('[CircuitBreaker] 🟢 Meta Circuit Breaker cleared. System normal.');
  },

  hasRecentFormatWithinHours: (formatType, hours = 48) => {
    const row = db.prepare(`
      SELECT id FROM stories
      WHERE status IN ('published', 'queued')
        AND format_type = ?
        AND datetime(COALESCE(published_at, created_at)) >= datetime('now', '-' || ? || ' hours')
      LIMIT 1
    `).get(formatType, Number(hours || 48));
    return Boolean(row);
  },

  getDbPath: () => dbPath
};
