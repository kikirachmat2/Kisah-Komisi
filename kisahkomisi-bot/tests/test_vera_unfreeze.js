const assert = require('assert');
const fs = require('fs');
const path = require('path');

const socialRadar = require('../src/socialRadar');

// 1. mapIndonesianTopicTag never returns 'live_wave'
assert.strictEqual(socialRadar.mapIndonesianTopicTag('gaji UMR habis buat cicilan'), 'finansial');
assert.strictEqual(socialRadar.mapIndonesianTopicTag('resign dari kantor karena HRD'), 'duniakerja');
assert.strictEqual(socialRadar.mapIndonesianTopicTag('anak kos hemat tanggal tua'), 'anakkos');
assert.notStrictEqual(socialRadar.mapIndonesianTopicTag('random curhat'), 'live_wave');

// 2. normalizeValidatedWave uses real topic_tag
const w = socialRadar.normalizeValidatedWave({ snippet: 'gaji pas-pasan di jakarta', likes: 10, replies: 2 });
assert.strictEqual(w.topic_tag, 'finansial');
assert.notStrictEqual(w.topic_tag, 'live_wave');

// 3. No retired 404 models (gemini-2.5-*) or ?key= URL leaks in src/
const srcDir = path.join(__dirname, '../src');
for (const f of fs.readdirSync(srcDir)) {
  if (!f.endsWith('.js')) continue;
  const txt = fs.readFileSync(path.join(srcDir, f), 'utf8');
  assert(!txt.includes('gemini-2.5-flash'), `Retired gemini-2.5-flash in ${f}`);
  assert(!txt.includes('gemini-2.5-pro'), `Retired gemini-2.5-pro in ${f}`);
  assert(!txt.includes('?key='), `API key in URL query string in ${f}`);
}

console.log('KISAH_KOMISI_UNFREEZE_TESTS_PASSED');
