/**
 * src/shopeeReconciler.js - Shopee Affiliate Conversion Reconciler & Revenue Intelligence
 * 
 * Menghubungkan titik buta (Revenue Blindness):
 * 1. Menerima & mem-parsing laporan CSV konversi pesanan dari Shopee Affiliate Portal.
 * 2. Mencocokkan Sub-ID (sub_id1=threads_ceritakiki, sub_id2=kategori, sub_id4=product_id).
 * 3. Mengkalkulasi Earnings Per Click (EPC), total komisi riil, dan produk terlaris.
 * 4. Memperbarui skor produk di database agar Zura mengutamakan produk yang terbukti menghasilkan cuan nyata.
 */

const fs = require('fs');
const db = require('./database');

/**
 * Parsing file CSV teks sederhana tanpa library eksternal
 */
function parseCsvSimple(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter(line => line.trim().length > 0);
  if (lines.length < 2) return [];

  // Parse header line using same delimiter detection
  const firstLine = lines[0];
  const delimiter = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';'
    : ((firstLine.match(/\t/g) || []).length > (firstLine.match(/,/g) || []).length ? '\t' : ',');

  function splitCsvLine(line) {
    const row = [];
    let inQuotes = false;
    let token = '';
    for (let c = 0; c < line.length; c++) {
      const char = line[c];
      if (char === '"') {
        if (inQuotes && line[c + 1] === '"') {
          token += '"';
          c++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (char === delimiter && !inQuotes) {
        row.push(token.trim());
        token = '';
      } else {
        token += char;
      }
    }
    row.push(token.trim());
    return row;
  }

  const headers = splitCsvLine(lines[0]).map(h => h.replace(/^["']|["']$/g, '').trim().toLowerCase());
  const records = [];
  for (let i = 1; i < lines.length; i++) {
    const row = splitCsvLine(lines[i]);
    if (row.length >= headers.length) {
      const entry = {};
      headers.forEach((h, idx) => {
        entry[h] = row[idx] || '';
      });
      records.push(entry);
    }
  }

  return records;
}

/**
 * Parse format nominal IDR / desimal Shopee (contoh: "Rp 15.000", "1.250.000,50", "15000.50")
 */
function parseIndonesianCurrency(rawComm) {
  let s = String(rawComm || '').replace(/rp/gi, '').replace(/\s+/g, '').replace(/[^0-9.,-]/g, '');
  if (!s) return 0;

  // Format campuran Indonesia dengan koma desimal: 1.250.000,50
  if (s.includes('.') && s.includes(',')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (s.includes(',')) {
    // Jika hanya koma: 15,000 (3 digit di belakang koma) vs 15,50 (desimal)
    if (/,\d{3}(?:,\d{3})*$/.test(s)) {
      s = s.replace(/,/g, '');
    } else {
      s = s.replace(',', '.');
    }
  } else if (s.includes('.')) {
    // Jika titik pemisah ribuan (contoh "15.000" atau "1.250.000"), hapus titik ribuan
    if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
      s = s.replace(/\./g, '');
    }
  }

  const val = parseFloat(s);
  return Number.isFinite(val) ? val : 0;
}

/**
 * Mencocokkan kolom header Shopee yang bervariasi (ID & EN)
 */
function findCol(row, candidates) {
  for (const c of candidates) {
    for (const key of Object.keys(row)) {
      if (key.includes(c)) {
        return row[key];
      }
    }
  }
  return '';
}

/**
 * Memproses data CSV konversi Shopee dan mencatat ke database
 * @param {string} csvContent - Isi teks CSV dari Shopee
 * @returns {Object} Hasil agregasi & ringkasan cuan
 */
function processShopeeConversionReport(csvContent) {
  const rows = parseCsvSimple(csvContent);
  if (rows.length === 0) {
    return { success: false, reason: 'File CSV kosong atau format header tidak sesuai.' };
  }

  let totalOrders = 0;
  let skippedDuplicates = 0;
  let skippedCancelled = 0;
  let completedOrders = 0;
  let totalCommissionIdr = 0;
  let pendingCommissionIdr = 0;

  let processedOrderSet = new Set();
  try {
    const rawIds = db.getSetting('SHOPEE_PROCESSED_ORDER_IDS');
    if (rawIds) processedOrderSet = new Set(JSON.parse(rawIds));
  } catch (_) {}

  const categoryEarnings = {};
  const productEarnings = {};
  const channelEarnings = {};

  for (const row of rows) {
    const orderId = findCol(row, ['order id', 'id pesanan', 'order sn', 'pesanan']).trim();
    const sub1 = findCol(row, ['sub id 1', 'sub_id1', 'sub1', 'sub id1']);
    const sub2 = findCol(row, ['sub id 2', 'sub_id2', 'sub2', 'sub id2']);
    const sub3 = findCol(row, ['sub id 3', 'sub_id3', 'sub3', 'sub id3']);
    const sub4 = findCol(row, ['sub id 4', 'sub_id4', 'sub4', 'sub id4']);
    const itemName = findCol(row, ['item name', 'nama produk', 'product name', 'item']);
    const status = findCol(row, ['status', 'order status', 'status pesanan']).toLowerCase();

    // Skip cancelled / invalid / returned orders
    if (/cancel|batal|invalid|return|refund|gagal/.test(status)) {
      skippedCancelled++;
      continue;
    }

    // Deduplikasi per orderId + itemName agar re-upload CSV aman
    const dedupKey = orderId ? `${orderId}::${itemName || sub4 || ''}` : '';
    if (dedupKey && processedOrderSet.has(dedupKey)) {
      skippedDuplicates++;
      continue;
    }

    // Parse komisi dengan format Indonesia/internasional yang akurat
    const rawComm = findCol(row, ['commission', 'komisi', 'estimasi komisi', 'estimated comm']);
    const cleanComm = parseIndonesianCurrency(rawComm);

    totalOrders++;
    if (dedupKey) processedOrderSet.add(dedupKey);

    const isCompleted = status.includes('complete') || status.includes('selesai') || status.includes('settled') || !status;
    if (isCompleted) {
      completedOrders++;
      totalCommissionIdr += cleanComm;
    } else {
      pendingCommissionIdr += cleanComm;
    }

    // Agregasi Channel
    const channel = sub1 || 'organic_unknown';
    channelEarnings[channel] = (channelEarnings[channel] || 0) + cleanComm;

    // Agregasi Kategori
    const cat = sub2 || 'umum';
    categoryEarnings[cat] = (categoryEarnings[cat] || 0) + cleanComm;

    // Agregasi Produk
    const prodKey = itemName || (sub4 ? `Product #${sub4}` : 'Produk Shopee');
    productEarnings[prodKey] = (productEarnings[prodKey] || 0) + cleanComm;

    // Update langsung ke database product_bank bila sub4/sub3 (p12, prod_12, 12) atau nama produk cocok
    try {
      const prodTag = sub4 || sub3 || '';
      const prodIdMatch = String(prodTag).match(/(?:^|p|prod_)(\d+)$/i) || String(prodTag).match(/(\d+)/);
      if (prodIdMatch && prodIdMatch[1]) {
        db.db.prepare(`UPDATE product_bank SET total_commission = COALESCE(total_commission, 0) + ? WHERE id = ?`).run(cleanComm, parseInt(prodIdMatch[1], 10));
      } else if (itemName) {
        db.db.prepare(`UPDATE product_bank SET total_commission = COALESCE(total_commission, 0) + ? WHERE name LIKE ?`).run(cleanComm, `%${itemName}%`);
      }
    } catch (e) {}
  }

  // Format produk terlaris (Top 5)
  const topProducts = Object.entries(productEarnings)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, comm]) => ({ name, commission: Math.round(comm) }));

  // Akumulasi kumulatif ke all-time + simpan order IDs (maks 2000 terakhir)
  const prevAllTime = parseFloat(db.getSetting('SHOPEE_TOTAL_COMMISSION_ALL_TIME', '0')) || 0;
  const newAllTime = Math.round(prevAllTime + totalCommissionIdr);
  db.setSetting('SHOPEE_LAST_RECONCILED_AT', new Date().toISOString());
  db.setSetting('SHOPEE_TOTAL_COMMISSION_ALL_TIME', String(newAllTime));
  try {
    const trimmedIds = Array.from(processedOrderSet).slice(-2000);
    db.setSetting('SHOPEE_PROCESSED_ORDER_IDS', JSON.stringify(trimmedIds));
  } catch (_) {}

  return {
    success: true,
    totalRows: rows.length,
    totalOrders,
    skippedDuplicates,
    skippedCancelled,
    completedOrders,
    totalCommissionIdr: Math.round(totalCommissionIdr),
    allTimeCommissionIdr: newAllTime,
    pendingCommissionIdr: Math.round(pendingCommissionIdr),
    categoryBreakdown: categoryEarnings,
    topProducts
  };
}

module.exports = {
  parseCsvSimple,
  parseIndonesianCurrency,
  processShopeeConversionReport
};

