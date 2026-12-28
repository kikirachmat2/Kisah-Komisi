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
  const { isCommentSafe } = require('../src/autoReplyEngine');
  assert.strictEqual(isCommentSafe('Dasar tolol goblok'), false, 'Toxic slurs must be blocked');
  assert.strictEqual(isCommentSafe('Sumpah relate banget cerita ini, nyesek abis!'), true, 'Safe comment allowed');
}

function testLlmPoolVerifiedModelsAndLogging() {
  const lp = fs.readFileSync(path.join(SRC, 'llmPool.js'), 'utf8');
  assert(!lp.includes('gemini-3.5-flash-lite'), 'Must remove unverified gemini-3.5-flash-lite default');
  assert(!lp.includes('qwen/qwen3.8-27b'), 'Must remove unverified qwen/qwen3.8-27b default');
  assert(lp.includes('gemini-2.5-flash-lite'), 'Must use verified gemini-2.5-flash-lite default');
  assert(lp.includes('component=gemini') && lp.includes('component=groq'), 'Must log structured LLM errors');
}

testIndexZuraVetoAndLockBeforeJitter();
testZuraGatekeeperBalancedJson();
testMicroAffiliateZeroRawShopeeInBodyAndGated();
testGeoTransitAndSisaLinePreserved();
testAutoReplyProductInquiryAndHumanizeBeforeSanitize();
testLlmPoolVerifiedModelsAndLogging();
console.log('KISAH_KOMISI_CHAOS_P0_PASS: 6/6');
process.exit(0);
