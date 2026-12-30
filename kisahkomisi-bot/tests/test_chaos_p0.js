'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');

function testIndexZuraVetoAndLockBeforeJitter() {
  const idx = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
  assert(
    idx.includes('zuraVerdict.isApproved !== undefined ? zuraVerdict.isApproved : zuraVerdict.is_approved'),
    'Must normalize isApproved / is_approved'
  );
  assert(
    idx.includes('zuraVerdict.slides || zuraVerdict.sanitized_slides || zuraVerdict.rewritten_slides'),
    'Must read revised slides from Zura verdict'
  );
  assert(idx.includes('if (!zuraPreviewPassed)'), 'Must fail-closed when Zura preview fails');
  const lockPos = idx.indexOf('isPostingInProgress = true;');
  const jitterPos = idx.indexOf('RANDOM JITTER MANUSIAWI');
  assert(lockPos > -1 && jitterPos > -1 && lockPos < jitterPos, 'Must acquire lock BEFORE jitter sleep');
}

function testZuraGatekeeperBalancedJson() {
  const zg = fs.readFileSync(path.join(SRC, 'zuraGatekeeper.js'), 'utf8');
  assert(zg.includes("const firstBrace = rawOut.indexOf('{');"), 'Must support balanced JSON extraction');
  assert(zg.includes("rawOut.lastIndexOf('}')"), 'Must slice to last closing brace');
}

function testMicroAffiliateZeroRawShopeeInBodyAndGated() {
  const eb = fs.readFileSync(path.join(SRC, 'editorialBoard.js'), 'utf8');
  assert(eb.includes('cleanNoShopee'), 'Must strip raw Shopee URLs from body slides');
  assert(eb.includes('jualan-gue.vercel.app'), 'Must route micro_affiliate to bio catalog');
  assert(eb.includes('consultZuraForStory') && eb.includes('checkContentDeduplication(draftMicro'), 'Must gate micro_affiliate via dedup + Zura');
}

function testGeoTransitAndSisaLinePreserved() {
  const cm = fs.readFileSync(path.join(SRC, 'contentMixer.js'), 'utf8');
  assert(cm.includes('function sanitizeGeoTransit('), 'Must define deterministic geo transit sanitizer');
  assert(cm.includes('Protect sisaLine (math truth!)'), 'Must protect sisaLine from truncation');
  assert(cm.includes("s.replace(/\\b(krl|commuter\\s*line)\\b/gi, 'ojol')"), 'Must rewrite KRL outside Jabodetabek/Jogja-Solo');
  // Execute helper behavior directly
  const mStart = cm.indexOf('const JABODETABEK_OR_JOGJASOLO_RE');
  const mEnd = cm.indexOf('\nfunction buildFinancialBreakdownText');
  const fn = new Function(`${cm.slice(mStart, mEnd)}; return sanitizeGeoTransit;`)();
  assert.strictEqual(fn('Naik KRL tiap pagi di Surabaya', 'Surabaya'), 'Naik ojol tiap pagi di Surabaya');
  assert.strictEqual(fn('Naik KRL tiap pagi di Jakarta', 'Jakarta'), 'Naik KRL tiap pagi di Jakarta');
}

function testAutoReplyProductInquiryAndHumanizeBeforeSanitize() {
  const ar = fs.readFileSync(path.join(SRC, 'autoReplyEngine.js'), 'utf8');
  assert(!ar.includes("|| archetype === 'PRODUCT_INQUIRY'"), 'Must NOT skip PRODUCT_INQUIRY');
  assert(ar.includes("if (archetype === 'PRODUCT_INQUIRY') score += 16;"), 'Must prioritize PRODUCT_INQUIRY with score += 16');
  assert(ar.includes("case 'PRODUCT_INQUIRY':"), 'Must guide PRODUCT_INQUIRY to jualan-gue.vercel.app');
  assert(ar.includes('hc.critiqueAndHumanize(draftReply'), 'Must run humanizerCritic before Zura & final sanitizeReply');
  const { isCommentSafe, sanitizeReply } = require('../src/autoReplyEngine');
  assert.strictEqual(isCommentSafe('Dasar tolol goblok'), false, 'Toxic slurs must be blocked');
  assert.strictEqual(isCommentSafe('Sumpah relate banget cerita ini, nyesek abis!'), true, 'Safe comment allowed');
  // Warm buyer PRODUCT_INQUIRY may mention bio catalog; regular replies must block it!
  assert(sanitizeReply('cek katalog di jualan-gue.vercel.app aja kak', [], { allowBioCatalog: true }), 'PRODUCT_INQUIRY must allow bio catalog');
  assert.strictEqual(sanitizeReply('cek katalog di jualan-gue.vercel.app aja kak', []), null, 'Regular reply must block bio catalog');
  assert.strictEqual(sanitizeReply('beli di shopee aja kak', [], { allowBioCatalog: true }), null, 'Must ALWAYS block raw shopee links');
}

function testLlmPoolVerifiedModelsAndLogging() {
  const lp = fs.readFileSync(path.join(SRC, 'llmPool.js'), 'utf8');
  const hc = fs.readFileSync(path.join(SRC, 'humanizerCritic.js'), 'utf8');
  const th = fs.readFileSync(path.join(SRC, 'threads.js'), 'utf8');
  const idx = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
  const eb = fs.readFileSync(path.join(SRC, 'editorialBoard.js'), 'utf8');
  // Live-verified Dec 2026 models ONLY (gemini-2.5-* & llama-3.3-70b-versatile are retired 404!)
  assert(!lp.includes('gemini-2.5-'), 'Must NOT use retired gemini-2.5-* models');
  assert(!lp.includes('llama-3.3-70b-versatile'), 'Must NOT use retired llama-3.3-70b-versatile');
  assert(lp.includes('gemini-3.5-flash-lite') && lp.includes('gemini-3-flash-preview'), 'Must use live Gemini 3.x models');
  assert(lp.includes('openai/gpt-oss-120b') && lp.includes('qwen/qwen3.8-27b'), 'Must use live Groq models');
  assert(lp.includes('consumeDailyLlmBudget'), 'Must enforce daily LLM call ceiling');
  assert(lp.includes('_callZuraLocalBroker'), 'llmPool must fallback to ZuraLocalBroker');
  assert(lp.includes('component=gemini') && lp.includes('component=groq'), 'Must log structured LLM errors');
  assert(!hc.includes('?key='), 'humanizerCritic must NOT leak API key in URL query');
  assert(th.includes('async function metaFetch(') && th.includes('minAgeDays'), 'threads.js must route via metaFetch and enforce token age guard');
  assert(idx.includes('maxPostsPerDay <= 1 && slotConf.slotNumber !== 3'), 'VetoWindow must allow slot #1 when maxPostsPerDay >= 2');
  assert(eb.includes('[Zura Unified QC]'), 'story_affiliate must use unified single QC pass');
  const pool = require('../src/llmPool');
  pool._resetCooldownsForTest();
  assert.strictEqual(pool.consumeDailyLlmBudget(1), true);
  assert.strictEqual(pool.consumeDailyLlmBudget(1), false);
  pool._resetCooldownsForTest();
}

function testWave4CeoDirectivesAndFunnelUnlock() {
  const os = require('os');
  const zg = require('../src/zuraGatekeeper');
  const ge = require('../src/growthEngine');
  const tb = fs.readFileSync(path.join(SRC, 'threadBumper.js'), 'utf8');
  const arSrc = fs.readFileSync(path.join(SRC, 'autoReplyEngine.js'), 'utf8');
  const { detectCommentArchetype } = require('../src/autoReplyEngine');

  // 1. Fail-open + hard clamping + TTL expiry
  const tmpFile = path.join(os.tmpdir(), `kk_dir_${Date.now()}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify({
    ts: Date.now() / 1000,
    departments: {
      kisahkomisi: { max_daily_posts: 99, affiliate_quota: 99, micro_affiliate_cadence_days: 0, surge_threshold_views: 5, ttl_hours: 24 }
    }
  }));
  const d = zg.readCeoDirectivesForKisahKomisi(tmpFile);
  assert.strictEqual(d.maxPostsPerDay, 3);
  assert.strictEqual(d.affiliateQuota, 2);
  assert.strictEqual(d.microAffiliateCadenceDays, 1);
  assert.strictEqual(d.surgeThresholdViews, 20);

  fs.writeFileSync(tmpFile, JSON.stringify({ ts: 1000, departments: { kisahkomisi: { affiliate_quota: 2, ttl_hours: 12 } } }));
  assert.deepStrictEqual(zg.readCeoDirectivesForKisahKomisi(tmpFile), {}, 'Expired directive must fail-open to {}');
  fs.unlinkSync(tmpFile);

  // 2. BASELINE unlocks Slot 3 bio-catalog anchor (no <500 views deadlock)
  const aff = ge.getAdaptiveAffiliateStatus();
  assert(aff.quota >= 1 && aff.allowedSlots.includes(3), `Expected Slot 3 anchor unlocked, got ${JSON.stringify(aff)}`);

  // 3. Warm buyer short comments detected before length/spam-keyword drop
  assert.strictEqual(detectCommentArchetype('beli dimana?'), 'PRODUCT_INQUIRY');
  assert.strictEqual(detectCommentArchetype('ada link shopee kak?'), 'PRODUCT_INQUIRY');
  assert.strictEqual(detectCommentArchetype('harganya brp?'), 'PRODUCT_INQUIRY');
  assert(arSrc.includes('const isWarmBuyer = archetype === \'PRODUCT_INQUIRY\';'), 'Must evaluate archetype before low_effort check');

  // 4. threadBumper accepts likes & forwards forceAffiliate
  assert(tb.includes('forceAffiliate') && tb.includes('bumpLikes'), 'threadBumper must check likes and forward forceAffiliate');

  // 5. index.js has zero undefined growthEngine. calls and protects Prime-Time Slot 3
  const idxSrc = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
  assert(idxSrc.includes('const growthEngine = require(\'./growthEngine\')'), 'index.js must bind growthEngine');
  assert(idxSrc.includes('const minCatchUpHour = maxPostsPerDay <= 1 ? 21'), 'QuotaCatchUp must not hijack Slot 3 at 10:15 WIB');

  // 6. editorialBoard uses smartTrimComplete instead of raw .slice(0, 220)
  const ebSrc = fs.readFileSync(path.join(SRC, 'editorialBoard.js'), 'utf8');
  assert(ebSrc.includes('smartTrimComplete') && !ebSrc.includes('.slice(0, 220)'), 'editorialBoard must not chop words with .slice(0, 220)');

  // 7. socialRadar supports both samples and items
  const srSrc = fs.readFileSync(path.join(SRC, 'socialRadar.js'), 'utf8');
  assert(srSrc.includes('data?.items') && srSrc.includes('w.text'), 'socialRadar must support items + text schema');

  // 8. autoReplyEngine forwards allowBioCatalog for PRODUCT_INQUIRY
  assert(arSrc.includes("allowBioCatalog: archetype === 'PRODUCT_INQUIRY'"), 'autoReplyEngine must pass allowBioCatalog');
}

testIndexZuraVetoAndLockBeforeJitter();
testZuraGatekeeperBalancedJson();
testMicroAffiliateZeroRawShopeeInBodyAndGated();
testGeoTransitAndSisaLinePreserved();
testAutoReplyProductInquiryAndHumanizeBeforeSanitize();
testLlmPoolVerifiedModelsAndLogging();
testWave4CeoDirectivesAndFunnelUnlock();
console.log('KISAH_KOMISI_CHAOS_P0_PASS: 7/7');
process.exit(0);
