#!/usr/bin/env node
/**
 * tri-esim.js — CLI order eSIM Tri (perdana.tri.co.id) tanpa dependensi.
 *
 * Endpoint terverifikasi dari HAR perdana.tri.co.id (28 Nov 2026) +
 * probe live, lihat ../tri-esim/api-endpoints-from-har.md (di folder
 * ~/workspace/tri-esim/). Backend OLA sama seperti IM3, tapi field
 * berbeda: create pakai msisdn string (62xxx), order_code di detail =
 * ID order NUMERIK, esim/status dipanggil dengan ID numerik.
 * Tanpa login, tanpa cookie/auth, tanpa Google Sign-In.
 *
 * PERUBAHAN 1 Des 2026: create order Tri kini WAJIB email terverifikasi
 * (backend menolak 422 bila tidak ada otp_email_session / sso_email_session).
 * Alur OTP: POST /api/otp/email/create {email, stype:"ESIMPRE3ID"} ->
 * baca kode 4 digit dari inbox -> POST /api/otp/email/validate/{session}
 * {answer} -> otp_session dipakai sebagai field top-level otp_email_session
 * di create. Otomatis dibaca dari Catchmail bila email @6mail.my.id
 * (teruji live 1 Des 2026); lihat verifyEmailOtp().
 *
 * Alur: paket -> cari nomor -> create order (QRIS)
 *   -> polling paycheck sampai status 3 (paid) -> ambil QR eSIM.
 *
 * Pemakaian:
 *   node tri-esim.js run                      # menu interaktif (run.js)
 *   node tri-esim.js packages [--json]
 *   node tri-esim.js numbers --package 14 [--search 4513] [--json]
 *   node tri-esim.js hunt --package 14 --digits 12 --prefix 0896
 *       [--contains 4444] [--ends 123] [--max-attempts 50] [--json]
 *   node tri-esim.js order --package 14 --msisdn 62896... \
 *       --name "Indira" --email "a@b.id" [--phone 08...] --confirm [--json]
 *   node tri-esim.js status --order-id 720000134xxx [--json]
 *   node tri-esim.js esim --order-id 720000134xxx [--json]
 *   node tri-esim.js watch --order-id 720000134xxx --order-code "<token>" [--email ...] [--json]
 *   node tri-esim.js harvest [--package 14] [--rounds 1] [--delay 500]
 *       [--loop] [--interval-sec 0] [--no-combo] [--random-terms 10] [--json]
 *   node tri-esim.js db [--digits 12] [--pattern triple|quartet]
 *       [--search 4444] [--limit 50] [--check] [--json]
 *
 * PERINGATAN: `order` membuat order QRIS NYATA (Rp1 untuk paket 5GB).
 * File out/order-tri-*.json memuat activation_code eSIM — JANGAN disebar.
 * Butuh Node >= 18 (fetch bawaan). Tidak ada `npm install`.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const BASE = 'https://ola-api.ioh.co.id';
const SITE = 'https://perdana.tri.co.id';
const CATCHMAIL = 'https://api.catchmail.io'; // baca OTP (tanpa auth, limit 1 req/detik/IP)
const OUT_DIR = path.join(__dirname, 'out');
const UTM = 'utm_source=webperdol-Owned+Channel&utm_medium=card&utm_campaign=ordereSIM';
const SOF_QRIS = '117'; // key QRIS dari POST /api/payment/method/ESIMPRE3ID
const POLL_SECONDS = 20;

// ---------------------------------------------------------------- helpers
function genSessionId() {
  // client-side, 24 karakter alnum (contoh HAR: "vbolk2bc39m428456205032").
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 24; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function headers(referer) {
  return {
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Content-Type': 'application/json; charset=UTF-8',
    Origin: SITE,
    Referer: referer || `${SITE}/esim/package/number`,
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

// Normalisasi nomor ke format msisdn 62xxx (untuk create order).
function toMsisdn(n) {
  const s = String(n || '').trim().replace(/[^0-9]/g, '');
  if (s.startsWith('62')) return s;
  if (s.startsWith('0')) return '62' + s.slice(1);
  return s;
}
function toLocal(n) {
  const m = toMsisdn(n);
  return m.startsWith('62') ? '0' + m.slice(2) : m;
}

// ------------------------------------------------------------ API calls
async function listPackages() {
  const data = await api('GET', `${BASE}/api/package?${UTM}&brand=3id&ctype=esim`);
  return (data.data.packages || []).map((p) => ({
    id: p.id,
    name: p.name,
    price: p.price,
    keyword: p.keyword,
    brand: p.brand,
  }));
}

// Tri tidak punya kategori nomor (reg/platinum/...) seperti IM3 dan
// nomornya tidak terikat paket di API: satu panggilan = 5 nomor acak.
// `terms` = cari substring (misal "4513" -> semua nomor yang mengandung
// 4513 di mana saja). packageId hanya dipakai untuk catatan database.
async function listNumbers(packageId, terms) {
  const q = new URLSearchParams();
  q.set('utm_source', 'webperdol-Owned Channel');
  q.set('utm_medium', 'card');
  q.set('utm_campaign', 'ordereSIM');
  q.set('brand', '3id');
  q.set('ctype', 'esim');
  q.set('category', '');
  q.set('limit', '5');
  if (terms) q.set('terms', terms);
  const data = await api('GET', `${BASE}/api/number?${q.toString()}`,
    undefined, `${SITE}/esim/package/number`);
  return ((data.data && data.data.numbers) || []).map((n) => ({
    id: n.id, number: n.number, msisdn: n.msisdn,
    price: n.price, old_price: n.old_price,
    esim: n.esim, source: n.source, label: 'Tri',
  }));
}

async function paymentMethods() {
  const data = await api('POST', `${BASE}/api/payment/method/ESIMPRE3ID?${UTM}`,
    undefined, `${SITE}/esim/package/number`);
  return (data.data && data.data.payment) || [];
}

// Sesi traffic (seperti pixeltrxid di IM3): dipanggil situs berkali-kali
// selama perjalanan order; session_id yang sama dipakai di create.
async function createTraffic(sessionId) {
  const body = {
    session_id: sessionId,
    user_agent: headers()['User-Agent'],
    language: 'ID',
    journey: 'Perdol',
    category: 'mobile',
    utm_source: 'webperdol-Owned Channel',
    utm_medium: 'card',
    utm_campaign: 'ordereSIM',
  };
  return api('POST', `${BASE}/api/traffic/3id/create`, body,
    `${SITE}/esim/package/number`);
}

// ------------------------------------------------------------ hunt cantik
// Kriteria nomor cantik. Semua filter client-side setelah batch diambil,
// kecuali `terms` yang diserahkan ke server (server memfilter substring).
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
 * Satu percobaan = 4 panggilan nomor PARALEL (tiap panggilan 5 nomor
 * acak = ~20 nomor). Pool Tri kecil dan muter, jadi panggilan paralel
 * memberi sampel yang beda-beda.
 *
 * Strategi search: yang dikirim sebagai terms server HANYA `contains`
 * >= 3 digit (misal 4444), karena pola tengah seperti itu hampir tidak
 * muncul di batch acak. Prefix/digit HANYA difilter client-side.
 */
async function huntNumbers({ packageId, crit, maxAttempts = 50, delayMs = 800, onProgress }) {
  const search = crit.contains && crit.contains.length >= 3 ? crit.contains : '';
  const seen = new Set();
  let checked = 0;
  let rateLimited = false;
  let rateLimitStrikes = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let batch = [];
    try {
      const results = await Promise.all([
        listNumbers(packageId, search),
        listNumbers(packageId, search),
        listNumbers(packageId, search),
        listNumbers(packageId, search),
      ]);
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
// Sama seperti IM3 (lihat im3-esim.js), tapi file terpisah:
// ./db/nomorcantik-tri.json. Nomor Tri 12 digit (0896/0898/0899),
// kriteria sama: 10/11 digit triple/quartet, 12 digit minimal quartet.
const DB_DIR = path.join(__dirname, 'db');
const DB_FILE = path.join(DB_DIR, 'nomorcantik-tri.json');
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

// Satu putaran = sapu semua kata kunci (tanpa kategori — Tri tidak punya).
// Tiap kata kunci = 3 panggilan nomor paralel (15 nomor) supaya sampelnya
// lebih besar. Nomor yang lolos klasifikasi dan belum ada di database
// dicek ketersediaannya (pencarian terms) lalu disimpan.
async function harvestNumbers({ packageId = 14, terms = HARVEST_TERMS, combo = true, randomTermsCount = 10, rounds = 1, delayMs = 500, loop = false, intervalSec = 0, onProgress }) {
  const db = loadDb();
  const byNumber = new Map(db.numbers.map((e) => [e.number, e]));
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
        lists = await Promise.all([
          listNumbers(packageId, term),
          listNumbers(packageId, term),
          listNumbers(packageId, term),
        ]);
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
      calls += 3;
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
            const r = await checkNumber(n.number, 1);
            available = r ? r.available !== false : null;
          } catch { /* biarkan null — dicek ulang saat order */ }
          const entry = {
            id: n.id, number: n.number, digits: n.number.length,
            pattern: cls.pattern, runs: cls.runs,
            category: 'Tri', package_id: Number(packageId),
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

// ------------------------------------------------------------ cek nomor
// Tri TIDAK punya endpoint status per nomor (seperti
// POST /api/number/status/{id} di IM3) — tidak ada di HAR maupun di
// kode JS situs. Satu-satunya cara read-only: cari nomor itu lewat
// terms= (7 digit terakhir, supaya hasilnya sempit), lalu lihat apakah
// nomor persisnya muncul. Ketemu = pasti tersedia. TIDAK ketemu setelah
// `attempts` kali = kemungkinan besar sudah tidak tersedia (tapi bisa
// juga sekadar tidak ke-sampel — pool-nya acak, 5 nomor per panggilan).
// Karena itu pemanggil harus memperlakukan hasil "tidak tersedia" ini
// sebagai kemungkinan, bukan kepastian mutlak.
async function checkNumber(number, attempts = 3) {
  const local = toLocal(number);
  const terms = local.slice(-7); // 7 digit terakhir
  for (let i = 0; i < attempts; i++) {
    const list = await listNumbers(14, terms);
    if (list.some((n) => n.number === local || n.msisdn === toMsisdn(number))) {
      return { available: true, number: local };
    }
    if (i < attempts - 1) await sleep(400);
  }
  return { available: false, number: local };
}

// ------------------------------------------------------------ order
async function createOrder({ msisdn, name, phone, email, packageId, sessionId, otpEmailSession }) {
  const sid = sessionId || genSessionId();
  if (!sessionId) {
    // Situs memanggil traffic dulu; session_id yang sama dipakai di create.
    try { await createTraffic(sid); } catch { /* traffic gagal bukan fatal */ }
  }
  const body = {
    contact: { email, name, phone: phone || '' },
    subs_package_id: Number(packageId),
    sof_id: SOF_QRIS,
    sof_msisdn: '',
    language: 'ID',
    msisdn: toMsisdn(msisdn),
    bonus_id: 0,
    session_id: sid,
  };
  // Sejak ~30 Nov 2026: email harus terverifikasi — otp_email_session
  // adalah field TOP-LEVEL (di luar contact). Tanpa ini backend menolak 422.
  if (otpEmailSession) body.otp_email_session = otpEmailSession;
  const res = await api('POST', `${BASE}/api/order/esim?${UTM}`, body,
    `${SITE}/payment`);
  // Respons dibungkus envelope {status, message, code, data:{...}}.
  // order_code di data masih URL-encoded — decode untuk dipakai berikut.
  const data = (res && res.data) || res;
  if (!data || !data.order_code) {
    throw new Error(`Create order gagal — respons tidak berisi order_code: ${JSON.stringify(res).slice(0, 500)}`);
  }
  return { ...data, order_code_decoded: decodeURIComponent(data.order_code) };
}

// ---------------------------------------------------------------- OTP email
// Verifikasi email Tri (wajib sejak ~30 Nov 2026). Endpoint dipetakan dari
// file JS situs (build af049611) + teruji live 1 Des 2026, lihat
// ~/workspace/tri-esim/api-endpoints-from-har.md.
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
      { email, stype: 'ESIMPRE3ID', language: 'ID' }, `${SITE}/esim/package/overview`);
  } catch (e) {
    const { code, message } = otpErrorCode(e);
    if (code === 40113 || code === '40113') {
      const err = new Error(`Domain email ${String(email).split('@')[1] || ''} tidak diizinkan Tri untuk OTP — pakai email @6mail.my.id (otomatis) atau Gmail.`);
      err.code = 'domain_not_allowed';
      throw err;
    }
    if (code === 40075 || code === '40075') {
      const secs = Number(String(message || '').match(/(\d+)/)?.[1] || 30) || 30;
      const err = new Error(`Tri minta jeda ${secs} detik sebelum kirim OTP lagi (cooldown).`);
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
      const err = new Error(`Domain email ${String(email).split('@')[1] || ''} tidak diizinkan Tri untuk OTP — pakai email @6mail.my.id (otomatis) atau Gmail.`);
      err.code = 'domain_not_allowed';
      throw err;
    }
    if (errs.code === 40075 || errs.code === '40075') {
      const secs = Number(String(errs.message || '').match(/(\d+)/)?.[1] || 30) || 30;
      const err = new Error(`Tri minta jeda ${secs} detik sebelum kirim OTP lagi (cooldown).`);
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
      { answer: String(code) }, `${SITE}/esim/package/overview`);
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
        onStatus(`Tri minta jeda ${wait} dtk sebelum kirim ulang — menunggu...`);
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

// order_detail: situs mengirim order_code APA ADANYA dari create
// (masih URL-encoded, misal "...%3D%3D") + email. Respons data berisi
// order_code = ID order NUMERIK (dipakai paycheck/esim-status).
async function orderDetail(orderCode, email) {
  const res = await api('POST', `${BASE}/api/order/detail?${UTM}`,
    { order_code: orderCode, email }, `${SITE}/payment/waiting`);
  return (res && res.data) || res;
}

async function paycheck(orderId) {
  const res = await api('GET', `${BASE}/api/order/paycheck/${orderId}?${UTM}`,
    undefined, `${SITE}/payment/waiting`);
  return (res && res.data) || res; // {code, status}: 2=menunggu, 3=paid
}

// esim/status dipanggil dengan ID order NUMERIK (bukan token).
async function esimStatus(orderId) {
  const res = await api('GET', `${BASE}/api/order/esim/status/${orderId}?${UTM}`,
    undefined, `${SITE}/payment/esim/success`);
  return (res && res.data) || res; // {status, qrCode, msg, activation_code}
}

// ------------------------------------------------------------ subcommands
async function cmdPackages(args) {
  const pkgs = await listPackages();
  if (args.json) return console.log(JSON.stringify(pkgs, null, 2));
  console.log('\nPaket eSIM Tri:');
  pkgs.forEach((p, i) => {
    console.log(`  ${i + 1}. [${p.id}] ${p.name} — ${rupiah(p.price)}`);
  });
  return pkgs;
}

async function cmdNumbers(args) {
  const packageId = args.package || 14;
  const search = args.search || '';
  if (search && search.length < 3) throw new Error('search minimal 3 digit.');
  const all = await listNumbers(packageId, search);
  if (args.json) return console.log(JSON.stringify(all, null, 2));
  console.log(`\nNomor Tri (paket ${packageId}${search ? `, cari "${search}"` : ''}):`);
  all.forEach((n, i) => {
    console.log(`  ${i + 1}. ${n.number}  [${n.label}] id=${n.id} msisdn=${n.msisdn}`);
  });
  if (!all.length) console.log('  (tidak ada nomor — coba digit lain)');
  return all;
}

async function cmdHunt(args) {
  const packageId = args.package || 14;
  const crit = parseCrit(args);
  const maxAttempts = Number(args['max-attempts'] || 50);
  const delayMs = Number(args.delay || 800);
  if (!maxAttempts || maxAttempts < 1) throw new Error('--max-attempts minimal 1.');

  if (!args.json) {
    console.log(`\n🎯 Auto hunt nomor cantik Tri (paket ${packageId})`);
    console.log(`   Kriteria: ${describeCrit(crit)}`);
    console.log(`   Maks ${maxAttempts} percobaan | jeda ${delayMs}ms`);
    console.log('   (satu percobaan = 4 panggilan paralel, ~20 nomor)');
  }
  const res = await huntNumbers({
    packageId, crit, maxAttempts, delayMs,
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
      'Coba longgarkan kriteria (misal digit 12 saja, atau prefix saja).';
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
  const packageId = args.package || 14;
  const rounds = Number(args.rounds || 1);
  const delayMs = Number(args.delay || 500);
  const loop = !!args.loop;
  const intervalSec = Number(args['interval-sec'] ?? 0);
  const combo = !args['no-combo'];
  const randomTermsCount = Number(args['random-terms'] ?? 10);
  const termsPerRound = HARVEST_TERMS.length + (combo ? COMBO_TERMS.length : 0) + randomTermsCount;
  if (!args.json) {
    console.log(`\n💎 Harvest nomor cantik Tri (paket ${packageId})`);
    console.log('   Kriteria: 10/11 digit triple (xxx) / quartet (xxxx); 12 digit minimal quartet');
    console.log(`   Sapuan/putaran: ${termsPerRound} kata kunci (triple ${HARVEST_TERMS.length} + kombo ${combo ? COMBO_TERMS.length : 0} + acak ${randomTermsCount}) x 3 panggilan = ${termsPerRound * 3} panggilan`);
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
    // Validasi ulang ketersediaan tiap nomor yang tampil (pencarian terms).
    for (const e of list) {
      try {
        const r = await checkNumber(e.number);
        e.available = r ? r.available !== false : null;
        e.checked_at = new Date().toISOString();
      } catch { e.available = null; }
      await sleep(200);
    }
    saveDb(db);
  }
  list = list.slice(0, limit);
  if (args.json) return console.log(JSON.stringify(list, null, 2));
  console.log(`\n💎 Database nomor cantik Tri — ${db.numbers.length} nomor tersimpan (menampilkan ${list.length})`);
  if (!list.length) {
    console.log('  (kosong — jalankan: node tri-esim.js harvest)');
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
  const packageId = args.package || 14;
  const msisdn = args.msisdn || args.number;
  const { name, email, phone } = args;
  if (!packageId || !msisdn || !name || !email) {
    throw new Error('butuh --package, --msisdn (atau --number), --name, --email. Lihat --help.');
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
  const avail = await checkNumber(msisdn);
  if (avail && avail.available === false) throw new Error(`nomor ${toLocal(msisdn)} tidak ditemukan di pool (kemungkinan sudah tidak tersedia).`);

  // Tri wajib verifikasi email (OTP) sejak ~30 Nov 2026 — otomatis via
  // Catchmail bila email @6mail.my.id; email lain ditolak cepat di sini.
  const otpEmailSession = await verifyEmailOtp(email, { getManualCode: null });
  console.log('   Email terverifikasi (OTP).');

  const created = await createOrder({ msisdn, name, phone, email, packageId, otpEmailSession });
  const detail = await orderDetail(created.order_code, email);
  const result = {
    provider: 'tri',
    order_id: detail.order_code,
    order_number: detail.order_number,
    package_name: detail.package_name,
    total_price: detail.total_price,
    order_code: created.order_code_decoded,
    order_date: created.date, // Tri: field-nya `date`, bukan `order_date` (terverifikasi probe 28 Nov 2026)
    expire_minutes: created.expire,
    qris_raw: created.link,
  };
  const qrisPng = saveB64Png(created.qr_link, `qris-tri-${result.order_id}.png`);
  result.qris_png = qrisPng;
  saveJson(result, `order-tri-${result.order_id}.json`);

  if (args.json) return console.log(JSON.stringify(result, null, 2));
  console.log('\n✅ Order dibuat (QRIS):');
  console.log(`   Order ID : ${result.order_id}`);
  console.log(`   Nomor    : ${result.order_number} — ${result.package_name}`);
  console.log(`   Total    : ${rupiah(result.total_price)} — QRIS berlaku ${result.expire_minutes} menit`);
  console.log(`   QR PNG   : ${qrisPng}`);
  console.log(`   QRIS raw : ${result.qris_raw}`);
  console.log('\nBayar QRIS-nya, lalu jalankan:');
  console.log(`   node tri-esim.js watch --order-id ${result.order_id} --order-code "${result.order_code}" --email "${email}"`);
  return result;
}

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

async function cmdStatus(args) {
  if (!args['order-id']) throw new Error('butuh --order-id.');
  const res = await paycheck(args['order-id']);
  const label = res.status === 3 ? 'PAID' : res.status === 2 ? 'menunggu bayar' : `status=${res.status}`;
  if (args.json) return console.log(JSON.stringify(res, null, 2));
  console.log(`Order ${res.code}: ${label} (status=${res.status})`);
  return res;
}

// Status esim/status (terverifikasi dari HAR 28 Nov 2026):
//   1 = "In-Progress" (sudah paid, QR eSIM masih disiapkan server — coba lagi)
//   2 = "Success" (qrCode + activation_code tersedia)
const ESIM_MAX_TRIES = 12; // ~2 menit dengan jeda 10 detik
const ESIM_RETRY_SECONDS = 10;

async function cmdEsim(args) {
  if (!args['order-id']) throw new Error('butuh --order-id (ID numerik dari order detail).');
  let res = null;
  let lastErr = null;
  for (let i = 1; i <= ESIM_MAX_TRIES; i++) {
    try {
      res = await esimStatus(args['order-id']);
    } catch (e) {
      // Error jaringan ikut di-retry (bukan langsung gagal seperti di IM3).
      lastErr = e;
      if (!args.json) {
        console.log(`   Gagal hubungi server (percobaan ${i}/${ESIM_MAX_TRIES}): ${String(e.message || e).split('\n')[0]} — coba lagi...`);
      }
      if (i < ESIM_MAX_TRIES) await sleep(ESIM_RETRY_SECONDS * 1000);
      continue;
    }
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
    throw new Error(`QR eSIM belum tersedia: ${res ? JSON.stringify(res).slice(0, 300) : 'tidak ada respons (' + (lastErr ? lastErr.message : 'gagal') + ')'}`);
  }
  const file = saveB64Png(res.qrCode, `esim-tri-${Date.now()}.png`);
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
      const esim = await cmdEsim({ 'order-id': args['order-id'], json: false });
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

// ---------------------------------------------------------------- main
function help() {
  console.log(`
tri-esim.js — CLI order eSIM Tri (tanpa dependensi, Node >= 18)

  node tri-esim.js                         menu interaktif (run.js) — tanpa argumen
  node tri-esim.js packages [--json]        daftar 3 paket + harga
  node tri-esim.js numbers --package 14 [--search 4513] [--json]
  node tri-esim.js hunt --package 14 --digits 12 --prefix 0896
                       [--contains 4444] [--ends 123] [--max-attempts 50] [--json]
  node tri-esim.js order --package 14 --msisdn 62896... --name "X" --email "a@b.id"
                       [--phone 08..] --confirm [--json]
                       (order otomatis verifikasi email via OTP; email
                       @6mail.my.id dibaca otomatis dari Catchmail)
  node tri-esim.js otp --email "nama@6mail.my.id" [--json]
                       uji verifikasi email OTP saja (tanpa membuat order)
  node tri-esim.js status --order-id <id numerik> [--json]
  node tri-esim.js esim --order-id <id numerik> [--json]
  node tri-esim.js watch --order-id <id> --order-code "<token>" [--email ...] [--json]
  node tri-esim.js harvest [--package 14] [--rounds 1] [--delay 500]
                       [--loop] [--interval-sec 0] [--no-combo]
                       [--random-terms 10] [--json]
  node tri-esim.js db [--digits 12] [--pattern triple|quartet]
                       [--search 4444] [--limit 50] [--check] [--json]

Catatan:
  - create order = order QRIS NYATA dan butuh --confirm.
  - sejak ~30 Nov 2026 create order Tri butuh email terverifikasi (OTP):
    perintah order otomatis minta OTP + baca dari Catchmail bila email @6mail.my.id
    (atau @catchmail.io); email lain harus diverifikasi lewat menu
    (tempel kode OTP manual). Tanpa verifikasi, backend menolak 422.
  - polling paycheck: 2 = menunggu bayar, 3 = paid. QRIS berlaku 10 menit.
  - setelah paid, esim/status (pakai ID numerik) mengembalikan
    qrCode (PNG 256x256) + activation_code (LPA, SM-DP+ rsp-eu.redteamobile.com).
  - file hasil: ./out/qris-tri-<order>.png, ./out/esim-tri-*.png,
    ./out/order-tri-<id>.json
  - activation_code bersifat rahasia — jangan kirim file order-tri-*.json
    ke orang lain.
  - Tri TIDAK punya endpoint status per nomor: cek ketersediaan nomor
    dilakukan lewat pencarian terms= (ketemu = tersedia).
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
      default: console.error(`Perintah tidak dikenal: ${cmd}`); help(); process.exitCode = 1;
    }
  } catch (err) {
    console.error('\n❌ ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  listPackages, listNumbers, paymentMethods, createTraffic, genSessionId,
  checkNumber, createOrder, orderDetail, paycheck, esimStatus,
  requestEmailOtp, validateEmailOtp, waitOtpFromCatchmail, verifyEmailOtp,
  isCatchmailEmail, extractOtpCode,
  huntNumbers, matchNumber, classifyNumber, detectRuns,
  harvestNumbers, loadDb, saveDb, queryDb, summarizeDb,
  DB_FILE, HARVEST_TERMS, COMBO_TERMS, toMsisdn, toLocal,
};
