#!/usr/bin/env node
/**
 * im3-esim.js — CLI order eSIM IM3 (im3shop.ioh.co.id) tanpa dependensi.
 *
 * Endpoint terverifikasi dari HAR 1-4 (15 Nov 2026), lihat
 * ../api-endpoints-from-har.md. Tanpa login, tanpa cookie/auth.
 *
 * Alur: paket -> cari nomor -> validasi nomor -> create order (QRIS)
 *   -> polling paycheck sampai status 3 (paid) -> ambil QR eSIM.
 *
 * PERUBAHAN 1 Des 2026: create order IM3 kini WAJIB email terverifikasi
 * (backend menolak 422 code 40099 bila tidak ada otp_email_session /
 * sso_email_session — pertama teramati 1 Des 2026 21:24 WIB). Alur OTP:
 * POST /api/otp/email/create {email, stype:"ESIMPRE"} di host yang SAMA
 * (im3shop.ioh.co.id — session dari ola-api DITOLAK create IM3, code
 * 40075 "invalid OTP email session") -> baca kode 4 digit dari inbox ->
 * POST /api/otp/email/validate/{session} {answer} -> otp_session dipakai
 * sebagai field top-level otp_email_session di create. Otomatis dibaca
 * dari Catchmail bila email @6mail.my.id (teruji live 1 Des 2026);
 * lihat verifyEmailOtp().
 *
 * Pemakaian:
 *   node im3-esim.js run                      # wizard interaktif
 *   node im3-esim.js packages [--json]
 *   node im3-esim.js numbers --package 4324 [--search 123] [--category reg] [--json]
 *   node im3-esim.js hunt --package 4324 --digits 11 --prefix 0815,0855
 *       [--contains 6666] [--ends 123] [--max-attempts 50] [--json]
 *   node im3-esim.js order --package 4324 --number-id 6556262 \
 *       --name "Indira" --email "a@b.id" [--phone 08...] --confirm [--json]
 *   node im3-esim.js otp --email "nama@6mail.my.id" [--json]
 *       # verifikasi email (OTP) saja, tanpa order
 *   node im3-esim.js status --order-id 950002009xxx [--json]
 *   node im3-esim.js esim --order-code "<order_code dari create>" [--json]
 *   node im3-esim.js watch --order-id 950002009xxx --order-code "<...>" [--json]
 *   node im3-esim.js harvest [--package 4324] [--rounds 1] [--delay 500]
 *       [--loop] [--interval-sec 0] [--no-combo] [--random-terms 10] [--json]
 *   node im3-esim.js db [--digits 10,11] [--pattern triple|quartet]
 *       [--search 111] [--limit 50] [--check] [--json]
 *
 * PERINGATAN: `order` membuat order QRIS NYATA (Rp1 untuk paket 5GB).
 * File out/order-*.json memuat activation_code eSIM — JANGAN disebar.
 * Butuh Node >= 18 (fetch bawaan). Tidak ada `npm install`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const BASE = 'https://im3shop.ioh.co.id';
const CATCHMAIL = 'https://api.catchmail.io'; // baca OTP (tanpa auth, limit 1 req/detik/IP)
const OUT_DIR = path.join(__dirname, 'out');
const UTM = 'utm_campaign=none&utm_medium=mobile&utm_source=direct&utm_term=none&utm_content=';
const AGENT_KEY = 'utm_campaign:none,utm_medium:mobile,utm_source:direct,utm_term:none,utm_content:none';
const SOF_QRIS = '117'; // key QRIS dari POST /api/payment/method/ESIMPRE
const CATEGORIES = [
  { key: 'reg', label: 'Regular' },
  { key: 'platinum', label: 'Kembar' },
  { key: 'gold', label: 'Premium' },
  { key: 'silver', label: 'Spesial 11.11' },
];
const POLL_SECONDS = 20;

// ---------------------------------------------------------------- helpers
function genSessionId() {
  // client-side, ~20 karakter alnum (contoh HAR: "1a7wg293v0g961424850207").
  return (
    Math.random().toString(36).slice(2, 12) +
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 6)
  );
}

function headers(referer) {
  return {
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Content-Type': 'application/json; charset=UTF-8',
    Origin: BASE,
    Referer: referer || `${BASE}/esim/order/prepaid`,
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent':
      'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36',
  };
}

async function api(method, url, body, referer) {
  const res = await fetch(url, {
    method,
    headers: headers(referer),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* bukan JSON */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${method} ${url}\n${text.slice(0, 500)}`);
    err.status = res.status;
    // Server mengirim Retry-After (detik) saat 429; kalau tidak ada, pakai 10.
    err.retryAfterSec = Number(res.headers.get('retry-after') || 10) || 10;
    throw err;
  }
  return json === null ? text : json;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function saveB64Png(b64, filename) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, filename);
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  return file;
}

function saveJson(obj, filename) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, filename);
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return file;
}

function rupiah(n) {
  return 'Rp' + Number(n).toLocaleString('id-ID');
}

function ask(rl, q) {
  return new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

// ------------------------------------------------------------ API calls
async function listPackages() {
  const data = await api('GET', `${BASE}/api/v3/number/packages/esim?${UTM}`);
  return data.packages.map((p) => ({
    id: p.id,
    name: p.name,
    price: p.value,
    old_price: p.old_value,
    quota: (() => { try { return JSON.parse(p.metadata).quota; } catch { return null; } })(),
  }));
}

async function listNumbers(packageId, category, search) {
  const q = new URLSearchParams();
  if (search) q.set('search', search);
  q.set('utm_campaign', 'none');
  q.set('utm_medium', 'mobile');
  q.set('utm_source', 'direct');
  q.set('utm_term', 'none');
  q.set('utm_content', '');
  const data = await api(
    'GET',
    `${BASE}/api/v2/number/pre/${category}/${packageId}?${q.toString()}`,
    undefined,
    `${BASE}/esim/order/prepaid/number`,
  );
  return (data.numbers || []).map((n) => ({
    id: n.id, number: n.number, price: n.price, old_price: n.old_price,
    category, label: data.label_id || category,
  }));
}

// ------------------------------------------------------------ hunt cantik
// Kriteria nomor cantik. Semua filter client-side setelah batch diambil,
// kecuali `search` yang diserahkan ke server (server memfilter substring).
function matchNumber(n, crit) {
  const num = n.number;
  if (crit.digits.size && !crit.digits.has(num.length)) return false;
  if (crit.prefixes.length && !crit.prefixes.some((p) => num.startsWith(p))) return false;
  if (crit.contains && !num.includes(crit.contains)) return false;
  if (crit.ends && !num.endsWith(crit.ends)) return false;
  return true;
}

function describeCrit(crit) {
  const parts = [];
  if (crit.digits.size) parts.push(`digit: ${[...crit.digits].sort().join('/')}`);
  if (crit.prefixes.length) parts.push(`prefix: ${crit.prefixes.join(', ')}`);
  if (crit.contains) parts.push(`mengandung: ${crit.contains}`);
  if (crit.ends) parts.push(`berakhir: ${crit.ends}`);
  return parts.join(' | ') || 'apa saja';
}

/**
 * Loop otomatis sampai ketemu nomor yang cocok dengan kriteria.
 * Satu percobaan = 1 batch per kategori, diambil PARALEL
 * (default 4 kategori = ~32 nomor).
 *
 * Strategi search (diuji live 15 Nov 2026): hasil search server untuk
 * satu term (misal "0815") cepat mengulang nomor yang sama — pool-nya
 * kecil. Jadi prefix/digit HANYA difilter client-side dari batch acak
 * (prefix 0815 muncul di ~35% nomor acak, 11 digit di ~11%).
 * Yang dikirim sebagai search server HANYA `contains` >= 3 digit
 * (misal 6666), karena pola tengah seperti itu hampir tidak muncul
 * di batch acak.
 */
async function huntNumbers({ packageId, categories, crit, maxAttempts = 50, delayMs = 800, onProgress }) {
  const search = crit.contains && crit.contains.length >= 3 ? crit.contains : '';
  const seen = new Set();
  let checked = 0;
  let rateLimited = false;
  let rateLimitStrikes = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let batch = [];
    try {
      const results = await Promise.all(
        categories.map((c) => listNumbers(packageId, c, search)),
      );
      rateLimitStrikes = 0;
      for (const list of results) {
        for (const n of list) {
          if (seen.has(n.id)) continue;
          seen.add(n.id);
          checked++;
          batch.push(n);
        }
      }
    } catch (err) {
      if (err && err.status === 429) {
        // Di-throttle: jangan gas terus. Tunggu sesuai Retry-After
        // (atau 10 detik), coba lagi; 3x kena 429 berturut-turut = berhenti.
        rateLimitStrikes++;
        rateLimited = true;
        if (onProgress) {
          onProgress({ attempt, checked, batch: 0, hits: 0, rateLimited: true });
        }
        if (rateLimitStrikes >= 3) {
          return { hits: [], attempts: attempt, checked, rateLimited: true };
        }
        await sleep(Math.max(err.retryAfterSec || 10, 5) * 1000);
        continue;
      }
      throw err;
    }
    const hits = batch.filter((n) => matchNumber(n, crit));
    if (onProgress) onProgress({ attempt, checked, batch: batch.length, hits: hits.length });
    if (hits.length) return { hits, attempts: attempt, checked };
    if (attempt < maxAttempts && delayMs > 0) {
      await sleep(delayMs);
    }
  }
  return { hits: [], attempts: maxAttempts, checked, rateLimited };
}

function parseCrit(args) {
  const crit = {
    digits: new Set(
      (args.digits || '').split(',').map((s) => Number(s.trim())).filter((n) => n > 0),
    ),
    prefixes: (args.prefix || '').split(',').map((s) => s.trim()).filter(Boolean),
    contains: (args.contains || '').trim() || '',
    ends: (args.ends || '').trim() || '',
  };
  return crit;
}

// ------------------------------------------------------------ database nomor cantik
// Database lokal (JSON) berisi nomor cantik yang pernah terlihat di pool
// (10/11 digit triple/quartet, 12 digit minimal quartet) — diambil
// ID-nya saja, TANPA order.
// Dipakai untuk "memanggil lagi" nanti: pilih dari database, cek masih
// tersedia (checkNumber), baru order. Bukan jaminan nomor masih ada:
// pool berubah terus, dan ID bisa kedaluwarsa / sudah diambil orang.
// File: ./db/nomorcantik.json (di-gitignore, data lokal saja).
const DB_DIR = path.join(__dirname, 'db');
const DB_FILE = path.join(DB_DIR, 'nomorcantik.json');
// Kata kunci sapuan: pencarian server itu substring, jadi cari "111"
// mengembalikan semua nomor yang mengandung 111 (termasuk 1111).
// 10 kata kunci triple x 4 kategori = 40 panggilan per putaran.
// Kata kunci KOMBO (pasangan/deretan, misal 1166, 1122, 1234, 113):
// satu pencarian hanya mengembalikan segelintir nomor (ada batas hasil),
// jadi kata kunci yang beda = sampel nomor yang beda. Nomor cantik yang
// lolos satu kata kunci belum tentu muncul di kata kunci lain — makanya
// sapuan memakai banyak kombinasi, bukan cuma triple.
const HARVEST_TERMS = ['000', '111', '222', '333', '444', '555', '666', '777', '888', '999'];
const COMBO_TERMS = [
  '1122', '2211', '1221', '2112', '1212', '1234', '4321', '1123', '1233',
  '1333', '1133', '1166', '6611', '1155', '5511', '1001', '2002', '1112',
  '2111', '1222', '2221', '113', '133', '122', '155', '166', '177', '188',
  '199', '110', '220', '330', '115', '117', '118', '119',
];
function randomTerms(n, exclude) {
  const out = new Set();
  let guard = 0;
  while (out.size < n && guard++ < n * 20) {
    const t = String(Math.floor(Math.random() * 1000)).padStart(3, '0');
    if (!exclude.has(t)) out.add(t);
  }
  return [...out];
}

function detectRuns(number) {
  const runs = [];
  const re = /(.)\1{2,}/g; // deretan 3+ digit sama berurutan
  let m;
  while ((m = re.exec(number))) runs.push(m[0]);
  return runs;
}

// Kriteria nomor cantik:
//   - 10/11 digit: triple (xxx) atau quartet (xxxx) sudah cukup.
//   - 12 digit: minimal quartet (xxxx) — triple saja tidak cukup.
// Quartet mengandung triple, jadi klasifikasinya "quartet" bila ada
// deretan >= 4. Null bila tidak memenuhi.
function classifyNumber(number) {
  const len = number.length;
  if (len !== 10 && len !== 11 && len !== 12) return null;
  const runs = detectRuns(number);
  if (!runs.length) return null;
  const hasQuartet = runs.some((r) => r.length >= 4);
  if (len === 12 && !hasQuartet) return null; // 12 digit: minimal quartet
  return { pattern: hasQuartet ? 'quartet' : 'triple', runs };
}

function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (raw && Array.isArray(raw.numbers)) return raw;
  } catch { /* belum ada / rusak -> mulai kosong */ }
  return { version: 1, updated_at: null, numbers: [] };
}
function saveDb(db) {
  fs.mkdirSync(DB_DIR, { recursive: true });
  db.updated_at = new Date().toISOString();
  const tmp = DB_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n');
  fs.renameSync(tmp, DB_FILE);
  return DB_FILE;
}
function queryDb(db, { digits, pattern, search, limit } = {}) {
  let list = db.numbers;
  if (digits && digits.size) list = list.filter((e) => digits.has(e.digits));
  if (pattern) list = list.filter((e) => e.pattern === pattern);
  if (search) list = list.filter((e) => e.number.includes(search));
  return limit ? list.slice(0, limit) : list;
}
function summarizeDb(db) {
  const byDigits = {};
  const byPattern = {};
  for (const e of db.numbers) {
    byDigits[e.digits] = (byDigits[e.digits] || 0) + 1;
    byPattern[e.pattern] = (byPattern[e.pattern] || 0) + 1;
  }
  return { total: db.numbers.length, byDigits, byPattern, updated_at: db.updated_at };
}

// Satu putaran = sapu semua kata kunci x semua kategori. Nomor yang
// lolos klasifikasi dan belum ada di database dicek ketersediaannya
// (1 panggilan per nomor baru) lalu disimpan. Nomor yang sudah ada
// hanya diperbarui last_seen-nya. Mode loop: putaran berulang sampai
// proses dimatikan (Ctrl+C) — jeda antar putaran = intervalSec detik
// (0 = langsung gas tanpa jeda). Tiap putaran memakai kata kunci yang
// sama (triple + kombo) DITAMBAH kata kunci acak baru, supaya sampel
// nomor yang muncul terus berganti sampai ketemu yang 10/11 digit.
async function harvestNumbers({ packageId = 4324, categories, terms = HARVEST_TERMS, combo = true, randomTermsCount = 10, rounds = 1, delayMs = 500, loop = false, intervalSec = 0, onProgress }) {
  const cats = categories || CATEGORIES.map((c) => c.key);
  const db = loadDb();
  const byNumber = new Map(db.numbers.map((e) => [e.number, e]));
  // checked = total nomor yang diperiksa (termasuk yang sudah pernah
  // muncul — nomor yang sama bisa kembali di kategori/kata kunci/
  // putaran lain, karena pool-nya kecil dan muter). unique = nomor
  // BERBEDA yang pernah terlihat (yang benar-benar unik).
  const seenNumbers = new Set();
  let calls = 0;
  let checked = 0;
  let uniqueChecked = 0;
  let newFound = 0;
  let rateLimited = false;
  let rateLimitStrikes = 0;
  let round = 0;
  for (;;) {
    round++;
    const roundTerms = [
      ...terms,
      ...(combo ? COMBO_TERMS : []),
      ...randomTerms(randomTermsCount, new Set([...terms, ...(combo ? COMBO_TERMS : [])])),
    ];
    for (const term of roundTerms) {
      let lists;
      try {
        lists = await Promise.all(cats.map((c) => listNumbers(packageId, c, term)));
        rateLimitStrikes = 0;
      } catch (err) {
        if (err && err.status === 429) {
          rateLimitStrikes++;
          rateLimited = true;
          if (onProgress) onProgress({ round, term, calls, checked, unique: uniqueChecked, newFound, rateLimited: true });
          if (rateLimitStrikes >= 3) {
            return { rounds: round, calls, checked, unique: uniqueChecked, newFound, total: byNumber.size, rateLimited: true };
          }
          await sleep(Math.max(err.retryAfterSec || 10, 5) * 1000);
          continue;
        }
        throw err;
      }
      calls += cats.length;
      for (const list of lists) {
        for (const n of list) {
          checked++;
          if (!seenNumbers.has(n.number)) {
            seenNumbers.add(n.number);
            uniqueChecked++;
          }
          const cls = classifyNumber(n.number);
          if (!cls) continue;
          const prev = byNumber.get(n.number);
          if (prev) { prev.last_seen = new Date().toISOString(); continue; }
          let available = null;
          try {
            const r = await checkNumber(n.id);
            available = r ? r.available !== false : null;
          } catch { /* biarkan null — dicek ulang saat order */ }
          const entry = {
            id: n.id, number: n.number, digits: n.number.length,
            pattern: cls.pattern, runs: cls.runs,
            category: n.category, package_id: Number(packageId),
            found_at: new Date().toISOString(), last_seen: new Date().toISOString(),
            available, checked_at: available === null ? null : new Date().toISOString(),
          };
          byNumber.set(n.number, entry);
          db.numbers.push(entry);
          newFound++;
        }
      }
      if (onProgress) onProgress({ round, term, calls, checked, unique: uniqueChecked, newFound, rateLimited: false });
      if (delayMs > 0) await sleep(delayMs);
    }
    saveDb(db);
    if (onProgress) onProgress({ round, calls, checked, unique: uniqueChecked, newFound, roundDone: true });
    if (loop) { await sleep(intervalSec * 1000); continue; }
    if (round >= rounds) break;
  }
  return { rounds: round, calls, checked, unique: uniqueChecked, newFound, total: byNumber.size, rateLimited };
}

async function checkNumber(numberId) {
  return api('POST', `${BASE}/api/number/status/${numberId}`, {},
    `${BASE}/esim/order/prepaid/number`);
}

async function createOrder({ numberId, name, phone, email, packageId, otpEmailSession }) {
  const body = {
    number: Number(numberId),
    name,
    phone: phone || '',
    email,
    package: Number(packageId),
    sof: SOF_QRIS,
    sof_msisdn: '',
    agent_key: AGENT_KEY,
    session_id: genSessionId(),
    bonus_id: 0,
    language: 'ID',
  };
  // Sejak 1 Des 2026: email harus terverifikasi — otp_email_session
  // adalah field TOP-LEVEL. Tanpa ini backend menolak 422 code 40099.
  // PENTING: session harus dari host yang sama (im3shop) — session dari
  // ola-api ditolak create IM3 (40075 "invalid OTP email session").
  if (otpEmailSession) body.otp_email_session = otpEmailSession;
  const res = await api('POST', `${BASE}/api/order/esim/prepaid/create`, body,
    `${BASE}/payment`);
  // order_code di response masih URL-encoded — decode untuk endpoint berikut.
  return { ...res, order_code_decoded: decodeURIComponent(res.order_code) };
}

// ---------------------------------------------------------------- OTP email
// Verifikasi email IM3 (wajib sejak 1 Des 2026, pertama teramati 21:24 WIB,
// HTTP 422 code 40099). Endpoint + stype dipetakan lewat probe live
// 1 Des 2026 (host im3shop, stype ESIMPRE; session ola-api DITOLAK),
// lihat ~/workspace/esim-order-on-tg/api-endpoints-from-har.md.
function isCatchmailEmail(email) {
  const d = String(email || '').split('@')[1] || '';
  return d === '6mail.my.id' || d === 'catchmail.io';
}

// Ambil kode error OTP dari pesan error api() ("HTTP <status> ...\n<body>").
function otpErrorCode(err) {
  try {
    const body = String((err && err.message) || '').split('\n').slice(1).join('\n');
    const j = JSON.parse(body);
    const e = (j && j.data && j.data.errors) || (j && j.errors) || j;
    return { code: e && e.code, message: e && e.message, status: err && err.status };
  } catch { return { code: null, message: null, status: err && err.status }; }
}

// Minta OTP ke email. Mengembalikan {otp_session, timeout (detik)}.
// Error: code 40113 = domain tidak diizinkan; 40075 = cooldown (tunggu).
async function requestEmailOtp(email) {
  let res;
  try {
    res = await api('POST', `${BASE}/api/otp/email/create`,
      { email, stype: 'ESIMPRE', language: 'ID' }, `${BASE}/esim/order/prepaid`);
  } catch (e) {
    const { code, message } = otpErrorCode(e);
    if (code === 40113 || code === '40113') {
      const err = new Error(`Domain email ${String(email).split('@')[1] || ''} tidak diizinkan IM3 untuk OTP — pakai email @6mail.my.id (otomatis) atau Gmail.`);
      err.code = 'domain_not_allowed';
      throw err;
    }
    if (code === 40075 || code === '40075') {
      const secs = Number(String(message || '').match(/(\d+)/)?.[1] || 30) || 30;
      const err = new Error(`IM3 minta jeda ${secs} detik sebelum kirim OTP lagi (cooldown).`);
      err.code = 'cooldown';
      err.retryAfterSec = secs;
      throw err;
    }
    throw new Error(`Minta OTP gagal: ${String(e.message || e).split('\n')[0]}`);
  }
  const data = (res && res.data) || res;
  const errs = (data && data.errors) || null;
  if (errs) {
    if (errs.code === 40113 || errs.code === '40113') {
      const err = new Error(`Domain email ${String(email).split('@')[1] || ''} tidak diizinkan IM3 untuk OTP — pakai email @6mail.my.id (otomatis) atau Gmail.`);
      err.code = 'domain_not_allowed';
      throw err;
    }
    if (errs.code === 40075 || errs.code === '40075') {
      const secs = Number(String(errs.message || '').match(/(\d+)/)?.[1] || 30) || 30;
      const err = new Error(`IM3 minta jeda ${secs} detik sebelum kirim OTP lagi (cooldown).`);
      err.code = 'cooldown';
      err.retryAfterSec = secs;
      throw err;
    }
    throw new Error(`Minta OTP gagal (kode ${errs.code}): ${errs.message || ''}`);
  }
  if (!data || !data.otp_session) {
    throw new Error(`Minta OTP gagal — respons tidak berisi otp_session: ${JSON.stringify(res).slice(0, 300)}`);
  }
  return { otp_session: data.otp_session, timeout: data.timeout || 300 };
}

// Verifikasi kode OTP (4 digit). TIDAK throw untuk kode salah/kedaluwarsa —
// kembalikan {valid:false, reason} supaya pemanggil bisa coba lagi.
// reason: 'invalid' (kode salah) | 'expired' | 'unavailable' | 'missing'.
async function validateEmailOtp(otpSession, code) {
  let res;
  try {
    res = await api('POST', `${BASE}/api/otp/email/validate/${encodeURIComponent(otpSession)}`,
      { answer: String(code) }, `${BASE}/esim/order/prepaid`);
  } catch (e) {
    const { code: ec, message } = otpErrorCode(e);
    if (ec === 40077 || ec === '40077') return { valid: false, reason: 'expired' };
    if (ec === 40075 || ec === '40075') return { valid: false, reason: 'invalid' };
    if (ec === 40088 || ec === '40088') return { valid: false, reason: 'unavailable' };
    if (String(message || '').includes('email_session')) return { valid: false, reason: 'missing' };
    return { valid: false, reason: 'error', message: String(e.message || e).split('\n')[0] };
  }
  const data = (res && res.data) || res;
  if (data && data.valid === true) return { valid: true };
  if (data && data.errors) {
    const ec = data.errors.code;
    if (ec === 40077 || ec === '40077') return { valid: false, reason: 'expired' };
    if (ec === 40075 || ec === '40075') return { valid: false, reason: 'invalid' };
    if (ec === 40088 || ec === '40088') return { valid: false, reason: 'unavailable' };
    return { valid: false, reason: 'error', message: String(data.errors.message || '') };
  }
  return { valid: false, reason: 'invalid' };
}

// Ambil kode OTP 4 digit dari teks email (prioritaskan yang dekat kata OTP).
function extractOtpCode(text) {
  const t = String(text || '');
  const near = t.match(/(?:OTP|kode|verifikasi|verification)[^\d]{0,40}(\d{4})/i);
  if (near) return near[1];
  const any = t.match(/\b(\d{4})\b/);
  return any ? any[1] : null;
}

// Tunggu kode OTP masuk ke inbox Catchmail. Hanya pesan yang datang setelah
// sinceMs yang dihitung (supaya OTP lama tidak terambil). Hormati limit
// Catchmail 1 req/detik (poll tiap 3 dtk). Kembalikan kode atau null.
async function waitOtpFromCatchmail(email, { timeoutMs = 60000, pollMs = 3000, sinceMs = 0 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const seen = new Set();
  while (Date.now() < deadline) {
    await sleep(pollMs);
    let list;
    try {
      const r = await fetch(`${CATCHMAIL}/api/v1/mailbox?address=${encodeURIComponent(email)}&page=1&page_size=10`);
      list = await r.json();
    } catch { continue; }
    const fresh = (list.messages || []).filter((m) => !seen.has(m.id) && Date.parse(m.date || 0) >= sinceMs);
    for (const m of fresh) {
      seen.add(m.id);
      let full;
      try {
        const r2 = await fetch(`${CATCHMAIL}/api/v1/message/${m.id}?mailbox=${encodeURIComponent(email)}`);
        full = await r2.json();
      } catch { continue; }
      const body = (full.body && (full.body.text || full.body.html || '')) || full.text || '';
      const code = extractOtpCode(String(body).replace(/<[^>]+>/g, ' '));
      if (code) return code;
    }
  }
  return null;
}

// Orkestrasi lengkap: minta OTP -> dapatkan kode (otomatis via Catchmail
// bila alamatnya Catchmail, atau lewat getManualCode bila disediakan) ->
// validate -> kembalikan otp_session (untuk field otp_email_session di
// create). Maks 2x minta OTP (bila kedaluwarsa) dan 2x percobaan kode per
// session. Tanpa getManualCode dan bukan alamat Catchmail, gagal cepat
// dengan pesan jelas (tanpa mengirim OTP sia-sia).
async function verifyEmailOtp(email, { autoTimeoutMs = 60000, getManualCode = null, onStatus = () => {} } = {}) {
  if (!isCatchmailEmail(email) && !getManualCode) {
    throw new Error(`Email ${email} bukan @6mail.my.id — verifikasi OTP otomatis hanya bisa untuk alamat Catchmail. Pakai email @6mail.my.id, atau verifikasi lewat menu (tempel kode OTP manual).`);
  }
  const clean = (c) => String(c || '').replace(/\D/g, '').slice(0, 4);
  for (let req = 1; req <= 2; req++) {
    const sinceMs = Date.now();
    let otp;
    try {
      onStatus(`Mengirim kode OTP ke ${email} ...`);
      otp = await requestEmailOtp(email);
    } catch (e) {
      if (e.code === 'cooldown' && req < 2) {
        const wait = Math.min(e.retryAfterSec || 30, 60);
        onStatus(`IM3 minta jeda ${wait} dtk sebelum kirim ulang — menunggu...`);
        await sleep(wait * 1000);
        continue;
      }
      throw e;
    }
    onStatus(`Kode OTP dikirim (berlaku ${otp.timeout || 300} dtk).`);
    // Dua percobaan kode per session: pertama otomatis/manual, kedua manual
    // saja (kode otomatis yang sama tidak akan berubah).
    for (let attempt = 1; attempt <= 2; attempt++) {
      let code = null;
      if (attempt === 1 && isCatchmailEmail(email)) {
        onStatus('Menunggu kode OTP masuk ke inbox ...');
        code = await waitOtpFromCatchmail(email, { timeoutMs: autoTimeoutMs, sinceMs });
        if (code) onStatus('Kode OTP diterima, memverifikasi ...');
      }
      if (!code && getManualCode) {
        code = clean(await getManualCode(email));
        if (!code) throw new Error('Verifikasi OTP dibatalkan.');
      }
      if (!code || code.length !== 4) {
        if (attempt === 1) continue;
        throw new Error('Kode OTP tidak didapat — verifikasi email gagal.');
      }
      if (attempt === 2) onStatus('Memverifikasi kode OTP ...');
      const v = await validateEmailOtp(otp.otp_session, code);
      if (v.valid) {
        onStatus('Email terverifikasi.');
        return otp.otp_session;
      }
      if (v.reason === 'expired') break; // minta OTP baru (loop luar)
      if (v.reason === 'unavailable' || v.reason === 'missing') {
        throw new Error(`Verifikasi OTP gagal (${v.reason}) — coba lagi nanti.`);
      }
      onStatus('Kode OTP salah — coba lagi.');
      if (!getManualCode) throw new Error('Kode OTP salah — verifikasi email gagal.');
      if (attempt === 2) throw new Error('Kode OTP salah 2x — verifikasi email gagal. Coba order lagi.');
    }
    // sampai sini: OTP kedaluwarsa -> loop luar minta yang baru (maks 2x)
  }
  throw new Error('Kode OTP kedaluwarsa 2x — verifikasi email gagal. Coba lagi nanti.');
}

async function orderDetail(orderCode) {
  // Frontend memanggil ini dengan order_code ter-decode maupun ter-encode;
  // keduanya teramati berhasil di HAR. Pakai yang ter-decode.
  return api('POST', `${BASE}/api/order/detail`, { order_code: orderCode },
    `${BASE}/payment-qris`);
}

async function paycheck(orderId) {
  return api('GET', `${BASE}/api/order/paycheck/${orderId}`, undefined,
    `${BASE}/payment-qris`);
}

async function esimStatus(orderCode) {
  // order_code HARUS URL-encoded di path ini.
  return api('GET',
    `${BASE}/api/order/esim/status/${encodeURIComponent(orderCode)}`,
    undefined, `${BASE}/payment-qris`);
}

// ------------------------------------------------------------ subcommands
async function cmdPackages(args) {
  const pkgs = await listPackages();
  if (args.json) return console.log(JSON.stringify(pkgs, null, 2));
  console.log('\nPaket eSIM IM3:');
  pkgs.forEach((p, i) => {
    const disc = p.old_price ? ` (coret ${rupiah(p.old_price)})` : '';
    console.log(`  ${i + 1}. [${p.id}] ${p.name} — ${rupiah(p.price)}${disc}`);
  });
  return pkgs;
}

async function cmdNumbers(args) {
  const packageId = args.package || 4324;
  const search = args.search || '';
  if (search && search.length < 3) throw new Error('search minimal 3 digit.');
  const cats = args.category ? [args.category] : CATEGORIES.map((c) => c.key);
  let all = [];
  for (const c of cats) {
    const list = await listNumbers(packageId, c, search);
    all = all.concat(list);
  }
  if (args.json) return console.log(JSON.stringify(all, null, 2));
  console.log(`\nNomor (paket ${packageId}${search ? `, cari "${search}"` : ''}):`);
  all.forEach((n, i) => {
    const price = n.price ? ` — ${rupiah(n.price)}` : '';
    console.log(`  ${i + 1}. ${n.number}  [${n.label}] id=${n.id}${price}`);
  });
  if (!all.length) console.log('  (tidak ada nomor — coba digit lain / shuffle)');
  return all;
}

async function cmdHunt(args) {
  const packageId = args.package || 4324;
  const crit = parseCrit(args);
  const maxAttempts = Number(args['max-attempts'] || 50);
  const delayMs = Number(args.delay || 800);
  const categories = args.category ? [args.category] : CATEGORIES.map((c) => c.key);
  if (!maxAttempts || maxAttempts < 1) throw new Error('--max-attempts minimal 1.');

  if (!args.json) {
    console.log(`\n🎯 Auto hunt nomor cantik (paket ${packageId})`);
    console.log(`   Kriteria: ${describeCrit(crit)}`);
    console.log(`   Kategori: ${categories.join(', ')} | Maks ${maxAttempts} percobaan | jeda ${delayMs}ms`);
    console.log('   (satu percobaan = 1 batch per kategori, ~32 nomor)');
  }
  const res = await huntNumbers({
    packageId, categories, crit, maxAttempts, delayMs,
    onProgress: args.json ? undefined : ({ attempt, checked, hits, rateLimited: rl }) => {
      if (hits) return;
      if (rl) {
        process.stdout.write(`\n   ⚠️ percobaan ${attempt}: kena throttle (429) — menunggu, lalu coba lagi...`);
        return;
      }
      process.stdout.write(`\r   percobaan ${attempt}/${maxAttempts} — sudah cek ${checked} nomor, belum ketemu...`);
    },
  });
  if (!args.json) process.stdout.write('\n');
  if (!res.hits.length) {
    if (res.rateLimited) {
      const msg = `Berhenti karena server me-throttle (429) setelah ${res.attempts} percobaan ` +
        `(${res.checked} nomor dicek). Tunggu beberapa menit, lalu jalankan lagi — jangan naikkan kecepatan.`;
      if (args.json) {
        console.log(JSON.stringify({ found: false, ...res, criteria: describeCrit(crit) }, null, 2));
        return res;
      }
      console.log('⚠️ ' + msg);
      return res;
    }
    const msg = `Tidak ketemu setelah ${res.attempts} percobaan (${res.checked} nomor dicek). ` +
      'Coba longgarkan kriteria (misal digit 11/12 saja, atau prefix saja).';
    if (args.json) {
      console.log(JSON.stringify({ found: false, ...res, criteria: describeCrit(crit) }, null, 2));
      return res;
    }
    console.log('❌ ' + msg);
    return res;
  }
  if (args.json) {
    console.log(JSON.stringify({ found: true, ...res, criteria: describeCrit(crit) }, null, 2));
    return res;
  }
  console.log(`\n✅ Ketemu setelah ${res.attempts} percobaan (${res.checked} nomor dicek):`);
  res.hits.forEach((n, i) => {
    console.log(`  ${i + 1}. ${n.number}  [${n.label}] id=${n.id} (${n.number.length} digit)`);
  });
  return res;
}

async function cmdHarvest(args) {
  const packageId = args.package || 4324;
  const rounds = Number(args.rounds || 1);
  const delayMs = Number(args.delay || 500);
  const loop = !!args.loop;
  const intervalSec = Number(args['interval-sec'] ?? 0);
  const combo = !args['no-combo'];
  const randomTermsCount = Number(args['random-terms'] ?? 10);
  const termsPerRound = HARVEST_TERMS.length + (combo ? COMBO_TERMS.length : 0) + randomTermsCount;
  if (!args.json) {
    console.log(`\n💎 Harvest nomor cantik (paket ${packageId})`);
    console.log('   Kriteria: 10/11 digit triple (xxx) / quartet (xxxx); 12 digit minimal quartet');
    console.log(`   Sapuan/putaran: ${termsPerRound} kata kunci (triple ${HARVEST_TERMS.length} + kombo ${combo ? COMBO_TERMS.length : 0} + acak ${randomTermsCount}) x 4 kategori = ${termsPerRound * 4} panggilan`);
    if (loop) {
      console.log(intervalSec > 0
        ? `   Mode LOOP — putaran berulang tiap ${intervalSec} dtk sampai Ctrl+C.`
        : '   Mode LOOP — langsung gas tanpa jeda antar putaran, sampai Ctrl+C.');
    } else console.log(`   Putaran: ${rounds} | jeda antar kata kunci: ${delayMs}ms`);
  }
  const res = await harvestNumbers({
    packageId, rounds, delayMs, loop, intervalSec, combo, randomTermsCount,
    onProgress: args.json ? undefined : (p) => {
      if (p.roundDone) {
        process.stdout.write(`\n   putaran ${p.round} selesai — baru: ${p.newFound} nomor, dicek: ${p.checked} (unik: ${p.unique})`);
        return;
      }
      if (p.rateLimited) {
        process.stdout.write('\n   ⚠️ kena throttle (429) — menunggu, lalu coba lagi...');
        return;
      }
      process.stdout.write(`\r   putaran ${p.round} — kata kunci "${p.term}" — dicek ${p.checked} (unik ${p.unique}), baru ${p.newFound}...`);
    },
  });
  const summary = summarizeDb(loadDb());
  if (args.json) return console.log(JSON.stringify({ ...res, db: summary }, null, 2));
  process.stdout.write('\n');
  console.log(`\n✅ Harvest selesai (${res.rounds} putaran, ${res.calls} panggilan API, ${res.checked} nomor dicek — ${res.unique} di antaranya unik).`);
  console.log(`   Baru masuk database: ${res.newFound} nomor.`);
  console.log(`   Total di database: ${summary.total} nomor ` +
    `(${summary.byDigits['10'] || 0}x 10 digit, ${summary.byDigits['11'] || 0}x 11 digit, ` +
    `${summary.byDigits['12'] || 0}x 12 digit; ` +
    `${summary.byPattern.triple || 0} triple, ${summary.byPattern.quartet || 0} quartet).`);
  console.log(`   File: ${DB_FILE}`);
  if (res.rateLimited) console.log('   ⚠️ sempat kena throttle (429) — tambah jeda (--delay) atau interval loop.');
  return res;
}

async function cmdDb(args) {
  const db = loadDb();
  const digits = new Set((args.digits || '').split(',').map((s) => Number(s.trim())).filter((n) => n > 0));
  const pattern = (args.pattern || '').trim() || null;
  const search = (args.search || '').trim() || '';
  const limit = Number(args.limit || 50);
  let list = queryDb(db, { digits, pattern, search, limit: 0 });
  if (args.check) {
    // Validasi ulang ketersediaan tiap nomor yang tampil.
    for (const e of list) {
      try {
        const r = await checkNumber(e.id);
        e.available = r ? r.available !== false : null;
        e.checked_at = new Date().toISOString();
      } catch { e.available = null; }
      await sleep(200);
    }
    saveDb(db);
  }
  list = list.slice(0, limit);
  if (args.json) return console.log(JSON.stringify(list, null, 2));
  console.log(`\n💎 Database nomor cantik — ${db.numbers.length} nomor tersimpan (menampilkan ${list.length})`);
  if (!list.length) {
    console.log('  (kosong — jalankan: node im3-esim.js harvest)');
    return list;
  }
  list.forEach((e, i) => {
    const avail = e.available === true ? '✅ tersedia'
      : e.available === false ? '❌ tidak tersedia' : '❔ belum dicek';
    console.log(`  ${i + 1}. ${e.number} (${e.digits} digit, ${e.pattern}: ${e.runs.join(',')}) [${e.category}] id=${e.id} — ${avail}`);
  });
  return list;
}

async function cmdOrder(args) {
  const { package: packageId, 'number-id': numberId, name, email, phone } = args;
  if (!packageId || !numberId || !name || !email) {
    throw new Error('butuh --package, --number-id, --name, --email. Lihat --help.');
  }
  if (name.length < 2) throw new Error('nama minimal 2 karakter.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('email tidak valid.');
  if (phone && phone.length < 10) throw new Error('WhatsApp minimal 10 karakter bila diisi.');
  if (!args.confirm) {
    throw new Error(
      'ORDER NYATA: tambahkan --confirm untuk benar-benar membuat order QRIS. ' +
      'Tanpa itu, tidak ada yang dibuat.',
    );
  }
  const avail = await checkNumber(numberId);
  if (avail && avail.available === false) throw new Error(`nomor id ${numberId} sudah tidak tersedia.`);

  // IM3 wajib verifikasi email (OTP) sejak 1 Des 2026 — otomatis via
  // Catchmail bila email @6mail.my.id; email lain ditolak cepat di sini.
  const otpEmailSession = await verifyEmailOtp(email, { getManualCode: null });
  console.log('   Email terverifikasi (OTP).');

  const created = await createOrder({ numberId, name, phone, email, packageId, otpEmailSession });
  const detail = await orderDetail(created.order_code_decoded);
  const result = {
    order_id: detail.order_code,
    order_number: detail.order_number,
    package_name: detail.package_name,
    total_price: detail.total_price,
    order_code: created.order_code_decoded,
    order_date: created.order_date,
    expire_minutes: created.expire,
    qris_raw: created.link,
  };
  const qrisPng = saveB64Png(created.qr_link, `qris-${result.order_id}.png`);
  result.qris_png = qrisPng;
  saveJson(result, `order-${result.order_id}.json`);

  if (args.json) return console.log(JSON.stringify(result, null, 2));
  console.log('\n✅ Order dibuat (QRIS):');
  console.log(`   Order ID : ${result.order_id}`);
  console.log(`   Nomor    : ${result.order_number} — ${result.package_name}`);
  console.log(`   Total    : ${rupiah(result.total_price)} — QRIS berlaku ${result.expire_minutes} menit`);
  console.log(`   QR PNG   : ${qrisPng}`);
  console.log(`   QRIS raw : ${result.qris_raw}`);
  console.log('\nBayar QRIS-nya, lalu jalankan:');
  console.log(`   node im3-esim.js watch --order-id ${result.order_id} --order-code "${result.order_code}"`);
  return result;
}

async function cmdStatus(args) {
  if (!args['order-id']) throw new Error('butuh --order-id.');
  const res = await paycheck(args['order-id']);
  const label = res.status === 3 ? 'PAID' : res.status === 2 ? 'menunggu bayar' : `status=${res.status}`;
  if (args.json) return console.log(JSON.stringify(res, null, 2));
  console.log(`Order ${res.code}: ${label} (status=${res.status})`);
  return res;
}

// Status esim/status (terverifikasi live 15 Nov 2026):
//   1 = "In-Progress" (sudah paid, QR eSIM masih disiapkan server — coba lagi)
//   2 = "Success" (qrCode + activation_code tersedia)
const ESIM_MAX_TRIES = 12; // ~2 menit dengan jeda 10 detik
const ESIM_RETRY_SECONDS = 10;

async function cmdEsim(args) {
  if (!args['order-code']) throw new Error('butuh --order-code (dari create order).');
  let res = null;
  for (let i = 1; i <= ESIM_MAX_TRIES; i++) {
    res = await esimStatus(args['order-code']);
    if (res.status === 2 && res.qrCode) break;
    if (res.status === 1) {
      if (!args.json) {
        console.log(`   QR eSIM masih disiapkan server (In-Progress), coba lagi ${i}/${ESIM_MAX_TRIES}...`);
      }
      if (i < ESIM_MAX_TRIES) await sleep(ESIM_RETRY_SECONDS * 1000);
      continue;
    }
    break;
  }
  if (!res || res.status !== 2 || !res.qrCode) {
    throw new Error(`QR eSIM belum tersedia: ${JSON.stringify(res).slice(0, 300)}`);
  }
  const file = saveB64Png(res.qrCode, `esim-${Date.now()}.png`);
  const out = { qr_png: file, activation_code: res.activation_code, msg: res.msg };
  if (args.json) return console.log(JSON.stringify(out, null, 2));
  console.log('\n✅ QR eSIM didapat:');
  console.log(`   QR PNG          : ${file}`);
  console.log(`   Activation code : ${res.activation_code}`);
  console.log('   (kode ini rahasia — jangan disebar)');
  return out;
}

async function cmdWatch(args, jsonMode) {
  if (!args['order-id'] || !args['order-code']) {
    throw new Error('butuh --order-id dan --order-code.');
  }
  const deadline = Date.now() + 10 * 60 * 1000; // QRIS 10 menit
  console.log(`Polling status order ${args['order-id']} tiap ${POLL_SECONDS} detik (maks ~10 menit)...`);
  for (;;) {
    const res = await paycheck(args['order-id']);
    const now = new Date().toLocaleTimeString('id-ID');
    if (res.status === 3) {
      console.log(`[${now}] PAID. Mengambil QR eSIM...`);
      const esim = await cmdEsim({ 'order-code': args['order-code'], json: false });
      if (jsonMode) console.log(JSON.stringify({ paid: true, ...esim }, null, 2));
      return esim;
    }
    console.log(`[${now}] status=${res.status} (menunggu bayar)...`);
    if (Date.now() > deadline) {
      throw new Error('QRIS kedaluwarsa (10 menit) dan belum dibayar. Buat order baru.');
    }
    await sleep(POLL_SECONDS * 1000);
  }
}

// ------------------------------------------------------------ wizard
async function cmdRun() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n=== Order eSIM IM3 — wizard ===');
    const pkgs = await cmdPackages({});
    const pick = await ask(rl, '\nPilih paket [1-9, default 1]: ');
    const pkg = pkgs[Number(pick || 1) - 1] || pkgs[0];
    console.log(`Paket: ${pkg.name} — ${rupiah(pkg.price)}`);

    let chosen = null;
    const mode = await ask(rl, 'Cari nomor: [1] manual, [2] auto hunt nomor cantik (default 1): ');
    if (mode === '2') {
      const digits = await ask(rl, 'Jumlah digit yang dicari (misal 11, atau 10,11,12 — Enter = apa saja): ');
      const prefix = await ask(rl, 'Prefix (misal 0815,0855 — Enter = apa saja): ');
      const contains = await ask(rl, 'Harus mengandung digit (misal 6666 — Enter = tidak ada): ');
      const ends = await ask(rl, 'Harus berakhir dengan (misal 123 — Enter = tidak ada): ');
      const maxA = await ask(rl, 'Maksimal percobaan [default 50]: ');
      const res = await cmdHunt({
        package: pkg.id,
        digits, prefix, contains, ends,
        'max-attempts': maxA || 50,
      });
      if (!res.hits.length) {
        console.log('Hunt gagal — kembali ke mode manual.');
      } else if (res.hits.length === 1) {
        chosen = res.hits[0];
      } else {
        const sel = await ask(rl, `Pilih nomor [1-${res.hits.length}]: `);
        chosen = res.hits[Number(sel) - 1] || res.hits[0];
      }
    }
    for (; !chosen;) {
      const search = await ask(rl, 'Cari digit nomor (min 3, Enter = acak): ');
      if (search && search.length < 3) { console.log('Minimal 3 digit.'); continue; }
      const all = await cmdNumbers({ package: pkg.id, search });
      if (!all.length) continue;
      const sel = await ask(rl, 'Pilih nomor [1-..], "r" acak lagi, "s" cari lagi: ');
      if (sel.toLowerCase() === 'r' || sel.toLowerCase() === 's') continue;
      chosen = all[Number(sel) - 1];
      if (!chosen) { console.log('Pilihan tidak ada.'); continue; }
      break;
    }
    console.log(`Nomor terpilih: ${chosen.number} [${chosen.label}]`);

    const name = await ask(rl, 'Nama lengkap: ');
    const email = await ask(rl, 'Email: ');
    const email2 = await ask(rl, 'Konfirmasi email: ');
    const phone = await ask(rl, 'Nomor WhatsApp (opsional, Enter = kosong): ');
    if (name.length < 2) throw new Error('nama minimal 2 karakter.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('email tidak valid.');
    if (email !== email2) throw new Error('konfirmasi email tidak sama.');
    if (phone && phone.length < 10) throw new Error('WhatsApp minimal 10 karakter bila diisi.');

    console.log(`\nRingkasan: ${chosen.number} | ${pkg.name} ${rupiah(pkg.price)} | ${name} | ${email}`);
    const ok = await ask(rl, 'Buat order QRIS nyata? (ya/tidak): ');
    if (ok.toLowerCase() !== 'ya') { console.log('Dibatalkan, tidak ada order yang dibuat.'); return; }

    const order = await cmdOrder({
      package: pkg.id, 'number-id': chosen.id, name, email, phone, confirm: true,
    });
    await cmdWatch({ 'order-id': order.order_id, 'order-code': order.order_code });
    console.log('\nSelesai. File tersimpan di ./out/');
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------- main
async function cmdOtp(args) {
  const email = args.email;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('butuh --email yang valid (mis. nama@6mail.my.id).');
  }
  // Hanya otomatis (Catchmail) — tanpa tempel manual di subcommand ini.
  const session = await verifyEmailOtp(email, {
    getManualCode: null,
    onStatus: (m) => console.log('   ' + m),
  });
  if (args.json) return console.log(JSON.stringify({ email, verified: true, otp_session: session }, null, 2));
  console.log(`\n✅ Email ${email} terverifikasi (OTP).`);
  console.log('   otp_session siap dipakai sebagai otp_email_session di create order.');
  console.log('   (Nilai session tidak ditampilkan — jangan disebar.)');
  return { email, verified: true, otp_session: session };
}

function help() {
  console.log(`
im3-esim.js — CLI order eSIM IM3 (tanpa dependensi, Node >= 18)

  node im3-esim.js                         menu interaktif (run.js) — tanpa argumen
  node im3-esim.js run                      wizard interaktif (mode lama)
  node im3-esim.js packages [--json]        daftar 9 paket + harga
  node im3-esim.js numbers --package 4324 [--search 123] [--category reg] [--json]
  node im3-esim.js hunt --package 4324 --digits 11 --prefix 0815,0855
                       [--contains 6666] [--ends 123] [--max-attempts 50] [--json]
  node im3-esim.js order --package 4324 --number-id <id> --name "X" --email "a@b.id"
                       [--phone 08..] --confirm [--json]
  node im3-esim.js otp --email "nama@6mail.my.id" [--json]
                       verifikasi email (OTP) saja, tanpa order
  node im3-esim.js status --order-id <id> [--json]
  node im3-esim.js esim --order-code "<order_code>" [--json]
  node im3-esim.js watch --order-id <id> --order-code "<order_code>" [--json]
  node im3-esim.js harvest [--package 4324] [--rounds 1] [--delay 500]
                       [--loop] [--interval-sec 0] [--no-combo]
                       [--random-terms 10] [--json]
  node im3-esim.js db [--digits 10,11] [--pattern triple|quartet]
                       [--search 111] [--limit 50] [--check] [--json]

Catatan:
  - create order = order QRIS NYATA dan butuh --confirm (atau "ya" di wizard).
  - sejak 1 Des 2026 create IM3 WAJIB email terverifikasi (OTP): order
    otomatis minta OTP dulu — email @6mail.my.id dibaca otomatis dari
    Catchmail, email lain perlu tempel kode manual (di menu). Subcommand
    otp hanya untuk uji verifikasi saja (tanpa order).
  - polling paycheck: 2 = menunggu bayar, 3 = paid. QRIS berlaku 10 menit.
  - setelah paid, esim/status mengembalikan qrCode (PNG) + activation_code (LPA).
  - file hasil: ./out/qris-<order>.png, ./out/esim-*.png, ./out/order-<id>.json
  - activation_code bersifat rahasia — jangan kirim file order-*.json ke orang lain.
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  // Tanpa argumen -> buka menu interaktif (run.js). UI-nya tinggal di sana;
  // file ini tetap jadi core engine (API + subcommand) untuk bot Telegram.
  if (!cmd) {
    const ui = require('./run.js');
    return ui.mainMenu();
  }
  if (cmd === 'help' || args.help) return help();
  try {
    switch (cmd) {
      case 'packages': await cmdPackages(args); break;
      case 'numbers': await cmdNumbers(args); break;
      case 'hunt': await cmdHunt(args); break;
      case 'order': await cmdOrder(args); break;
      case 'otp': await cmdOtp(args); break;
      case 'status': await cmdStatus(args); break;
      case 'esim': await cmdEsim(args); break;
      case 'watch': await cmdWatch(args, !!args.json); break;
      case 'harvest': await cmdHarvest(args); break;
      case 'db': await cmdDb(args); break;
      case 'run': await cmdRun(); break;
      default: console.error(`Perintah tidak dikenal: ${cmd}`); help(); process.exitCode = 1;
    }
  } catch (err) {
    console.error('\n❌ ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { listPackages, listNumbers, checkNumber, createOrder, orderDetail, paycheck, esimStatus, huntNumbers, matchNumber, classifyNumber, detectRuns, harvestNumbers, loadDb, saveDb, queryDb, summarizeDb, DB_FILE, HARVEST_TERMS, COMBO_TERMS, requestEmailOtp, validateEmailOtp, waitOtpFromCatchmail, verifyEmailOtp, isCatchmailEmail, extractOtpCode };
