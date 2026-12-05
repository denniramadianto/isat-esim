#!/usr/bin/env node
/**
 * run.js — UI interaktif v2 untuk IOH eSIM (Tri + IM3).
 *
 * Arsitektur yang dipakai di repo ini:
 *   im3-esim.js  = CORE ENGINE IM3 (API IM3 + subcommand). Dipakai bot Telegram.
 *   tri-esim.js  = CORE ENGINE Tri (API Tri + subcommand). Pola sama seperti IM3.
 *   run.js       = UI TERMINAL (file ini). Menu, warna, input, riwayat.
 *   telegram.js  = bot Telegram pribadi, memakai core IM3 — bukan file ini.
 *   shop.js      = bot toko, memakai core IM3 — bukan file ini.
 *
 * File ini TIDAK menduplikasi logika API: semua panggilan ke server lewat
 * core masing-masing provider. Yang ada di sini hanya tampilan, input,
 * generator nama/email random, tabel, dan pembacaan riwayat dari ./out/.
 *
 * Menu utama (7 item, navigasi panah ↑/↓ + Enter, ketik angka 1-7 tetap
 * berfungsi sebagai cadangan):
 *   1. Quick Order — 2. Manual Order — 3. Hunt Nomor Cantik —
 *   4. Database Nomor Cantik — 5. Riwayat Pesanan — 6. Ambil QR eSIM — 7. Exit
 * Setiap menu 1-6 diawali PILIH PROVIDER (Tri / IM3) — wajib pilih.
 *
 * Cara pakai:
 *   node run.js            # buka menu
 *   node im3-esim.js       # sama — tanpa argumen langsung buka menu ini
 *   node tri-esim.js       # sama
 *
 * Tanpa dependensi, Node >= 18.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const zlib = require('node:zlib');
const im3 = require('./im3-esim.js');
const tri = require('./tri-esim.js');
// Encoder QR (vendored, MIT — kazuhikoarase/qrcode-generator).
// Tanpa npm install: file ini ikut di-commit di repo.
const qrcode = require('./qrcode.js');

const OUT_DIR = path.join(__dirname, 'out');
const HASIL_DIR = path.join(__dirname, 'hasil'); // hasil akhir order (txt + PNG eSIM)
// Masa berlaku aktivasi eSIM per provider (hari) — ada di objek PROV
// (IM3 45, Tri 365); jangan pakai satu angka global lagi.
const POLL_SECONDS = 20;
const ESIM_MAX_TRIES = 12;
const ESIM_RETRY_SECONDS = 10;

// ---------------------------------------------------------------- warna
const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  white: '\x1b[97m',
  bgBlue: '\x1b[44m',
};
const paint = (color, s) => C[color] + s + C.reset;
const ok = (s) => paint('green', '✅ ' + s);
const err = (s) => paint('red', '❌ ' + s);
const warn = (s) => paint('yellow', '⚠️  ' + s);
const info = (s) => paint('cyan', 'ℹ️  ' + s);
function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, '');
}
function rupiah(n) {
  return 'Rp' + Number(n).toLocaleString('id-ID');
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- header
// Huruf balok untuk judul (definisi sama seperti preview di
// ~/workspace/tri-esim/preview/make-preview.py).
const BLOCK_LETTERS = {
  I: ['██╗', '██║', '██║', '██║', '╚═╝'],
  O: ['██████╗ ', '██╔═══██╗', '██║   ██║', '██║   ██║', '╚██████╔╝'],
  H: ['██╗  ██╗', '██║  ██║', '███████║', '██╔══██║', '██║  ██║'],
  e: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗'],
  S: ['███████╗', '██╔════╝', '███████╗', '╚════██║', '███████║'],
  M: ['███╗   ███╗', '████╗ ████║', '██╔████╔██║', '██║╚██╔╝██║', '██║ ╚═╝ ██║'],
};
function bannerRows(text) {
  const rows = ['', '', '', '', ''];
  let first = true;
  for (const ch of text) {
    if (ch === ' ') {
      for (let i = 0; i < 5; i++) rows[i] += '   ';
      continue;
    }
    const L = BLOCK_LETTERS[ch];
    if (!L) continue;
    const w = Math.max(...L.map((r) => r.length));
    for (let i = 0; i < 5; i++) {
      if (!first) rows[i] += ' ';
      rows[i] += L[i].padEnd(w);
    }
    first = false;
  }
  return rows;
}
function showHeader() {
  console.clear();
  const art = bannerRows('IOH eSIM');
  const sub = 'Order eSIM Tri & IM3  •  CLI v2.0';
  const w = Math.max(...art.map((r) => r.length));
  const pad = 2;
  console.log(paint('cyan', '╔' + '═'.repeat(w + pad * 2) + '╗'));
  for (const row of [...art, '', sub.padStart(Math.floor((w + sub.length) / 2)).padEnd(w)]) {
    console.log(paint('cyan', '║') + ' '.repeat(pad) + paint('bold', paint('cyan', row.padEnd(w))) + ' '.repeat(pad) + paint('cyan', '║'));
  }
  console.log(paint('cyan', '╚' + '═'.repeat(w + pad * 2) + '╝'));
}
function section(title) {
  console.log('\n' + paint('bold', paint('yellow', `── ${title} `)) + paint('yellow', '─'.repeat(Math.max(0, 44 - title.length))));
}

// ---------------------------------------------------------------- tabel
// Tabel kolom rapi tanpa dependensi. Lebar kolom dihitung dari isi
// (tanpa kode ANSI). maxWidth per kolom memotong isi panjang dengan ….
function printTable(headers, rows, maxWidths) {
  const cols = headers.length;
  const trunc = (s, max) => {
    const t = String(s ?? '');
    if (!max || stripAnsi(t).length <= max) return t;
    const plain = stripAnsi(t);
    return plain.slice(0, Math.max(0, max - 1)) + '…';
  };
  const widths = headers.map((h, i) => {
    const mw = maxWidths && maxWidths[i];
    let w = stripAnsi(h).length;
    for (const r of rows) w = Math.max(w, stripAnsi(trunc(r[i], mw)).length);
    if (mw) w = Math.min(w, mw);
    return w;
  });
  const padCell = (s, w) => {
    const t = String(s ?? '');
    return t + ' '.repeat(Math.max(0, w - stripAnsi(t).length));
  };
  const border = (l, m, r) => paint('gray', l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r);
  console.log(border('┌', '┬', '┐'));
  console.log(paint('gray', '│') + ' ' +
    headers.map((h, i) => paint('bold', paint('yellow', padCell(h, widths[i])))).join(paint('gray', ' │ ')) +
    ' ' + paint('gray', '│'));
  console.log(border('├', '┼', '┤'));
  for (const row of rows) {
    console.log(paint('gray', '│') + ' ' +
      row.map((c, i) => padCell(trunc(c, maxWidths && maxWidths[i]), widths[i])).join(paint('gray', ' │ ')) +
      ' ' + paint('gray', '│'));
  }
  console.log(border('└', '┴', '┘'));
}

// ---------------------------------------------------------------- QR terminal
// Render string jadi QR yang bisa di-scan langsung dari layar terminal.
// Teknik half-block: 1 karakter = 2 modul vertikal (▀/▄/█), latar putih +
// modul hitam, jadi modul tetap persegi dan terbaca kamera HP.
// Terverifikasi: QRIS 65 modul & LPA 37 modul hasil encode di sini
// berhasil di-decode kembali (jsQR) dengan isi yang sama persis.
function qrLines(text, ecLevel = 'M', quiet = 2) {
  const qr = qrcode(0, ecLevel); // 0 = pilih versi otomatis
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const total = n + quiet * 2;
  const dark = (r, c) => {
    const rr = r - quiet, cc = c - quiet;
    return rr >= 0 && rr < n && cc >= 0 && cc < n && qr.isDark(rr, cc);
  };
  const rows = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = dark(r, c);
      const bottom = dark(r + 1, c);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    rows.push(line);
  }
  return { lines: rows, width: total };
}
// Render QR sebagai pola braille (1 karakter = 2x4 modul) — jauh lebih
// sempit dari half-block, untuk terminal HP yang sempit. Titik braille
// berjarak sama secara horizontal & vertikal, jadi modul tetap persegi.
function brailleLines(text) {
  const qr = qrcode(0, 'L');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 2;
  const total = n + quiet * 2;
  const dark = (r, c) => {
    const rr = r - quiet, cc = c - quiet;
    return rr >= 0 && rr < n && cc >= 0 && cc < n && qr.isDark(rr, cc);
  };
  const BIT = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
  const rows = [];
  for (let r = 0; r < total; r += 4) {
    let line = '';
    for (let c = 0; c < total; c += 2) {
      let code = 0;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          if (dark(r + dy, c + dx)) code |= BIT[dy][dx];
        }
      }
      line += String.fromCharCode(0x2800 + code);
    }
    rows.push(line);
  }
  return { lines: rows, width: Math.ceil(total / 2) };
}
// Tampilkan QR di terminal. Mengembalikan true bila QR tampil, false bila
// terminal terlalu sempit — QR yang terpotong/ter-wrap TIDAK ditampilkan
// karena kelihatan seperti QR tapi tidak bisa di-scan.
// Tangga adaptif: border putih besar (quiet 4) -> normal (2) -> hemat
// (EC level L, modul lebih sedikit) -> border minimal (1) -> braille
// (super ringkas, 1 karakter = 2x4 modul). Isi QR-nya tetap sama persis
// di semua varian, hanya ketahanan koreksi error & ukuran tampil beda.
function printQR(text, label, indent = 0, showLabel = true) {
  const cols = process.stdout.columns || 80;
  const variants = [
    { ec: 'M', quiet: 4, note: '' },
    { ec: 'M', quiet: 2, note: '' },
    { ec: 'L', quiet: 2, note: ' (mode ringkas, EC level L, supaya muat di layar)' },
    { ec: 'L', quiet: 1, note: ' (mode ringkas, EC level L, border minimal)' },
  ];
  const pad = ' '.repeat(Math.max(0, indent));
  for (const v of variants) {
    const { lines, width } = qrLines(text, v.ec, v.quiet);
    if (width <= cols) {
      if (showLabel) console.log('\n' + paint('bold', `📷 ${label} — scan dari layar ini:${v.note}`));
      for (const line of lines) {
        console.log(pad + '\x1b[47m\x1b[30m' + line + '\x1b[0m');
      }
      return true;
    }
  }
  const b = brailleLines(text);
  if (b.width <= cols) {
    if (showLabel) console.log('\n' + paint('bold', `📷 ${label} — scan dari layar ini: (mode super ringkas, braille — kalau gagal scan, buka file PNG di ./out/)`));
    for (const line of b.lines) {
      console.log(pad + '\x1b[47m\x1b[30m' + line + '\x1b[0m');
    }
    return true;
  }
  console.log('\n' + warn(`Terminal terlalu sempit (${cols} kolom) untuk menampilkan QR ini — QR tidak ditampilkan supaya tidak rusak.`));
  console.log(paint('gray', '   Putar HP ke landscape / kecilkan font, atau scan file PNG-nya yang tersimpan di ./out/.'));
  return false;
}
// Lebar QR yang akan tampil (varian pertama yang muat) — untuk menengahkan
// QR di dalam tiket. Cerminan tangga varian di printQR.
function qrDisplayWidth(text) {
  const cols = process.stdout.columns || 80;
  for (const v of [{ ec: 'M', quiet: 4 }, { ec: 'M', quiet: 2 }, { ec: 'L', quiet: 2 }, { ec: 'L', quiet: 1 }]) {
    const { width } = qrLines(text, v.ec, v.quiet);
    if (width <= cols) return width;
  }
  return brailleLines(text).width;
}

// ------------------------------------------------- QR dari file PNG (Tri)
// Tri TIDAK mengembalikan string QRIS mentah di respons create (`link`
// kosong) — QRIS hanya ada sebagai gambar PNG (qr_link, base64).
// Decoder PNG minimal tanpa dependensi (zlib bawaan Node): baca IHDR,
// gabung IDAT, inflate, unfilter. Lalu deteksi grid modul QR-nya:
// PNG server ukurannya 256x256 dengan modul ~3,95 px (hasil downscale),
// jadi ukuran modul dihitung dari bounding box, bukan diasumsikan bulat.
// Validasi: 3 finder pattern + timing pattern harus cocok.
function decodePng(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('bukan file PNG.');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!width || !height) throw new Error('PNG tanpa IHDR.');
  if (![1, 2, 4, 8].includes(bitDepth)) throw new Error(`PNG bit depth ${bitDepth} tidak didukung (harus 1/2/4/8).`);
  if (interlace !== 0) throw new Error('PNG interlaced tidak didukung.');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  // channel per piksel: 0=abu(1), 2=RGB(3), 3=palet(1), 4=abu+alpha(2), 6=RGBA(4)
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!ch) throw new Error(`PNG color type ${colorType} tidak didukung.`);
  // byte per piksel untuk filter (minimal 1); baris bisa berisi piksel
  // yang dikemas (bit depth 1/2/4: beberapa piksel per byte).
  const bpp = Math.max(1, Math.floor((ch * bitDepth + 7) / 8));
  const stride = Math.ceil((width * ch * bitDepth) / 8);
  const rows = Buffer.alloc(width * height * 0 + height * stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = rows.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rows.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      }
      out[x] = v;
    }
  }
  // Baca satu sample (bit depth 1/2/4/8, MSB dulu) dari baris yang sudah di-unfilter.
  const maxVal = (1 << bitDepth) - 1;
  const sample = (x, y, channel) => {
    const bitPos = (x * ch + channel) * bitDepth;
    const byte = rows[y * stride + (bitPos >> 3)];
    const shift = 8 - bitDepth - (bitPos & 7);
    return (byte >> shift) & maxVal;
  };
  // gelap = luminansi < 128 (palet/RGB/abu/alpha: gabung ke putih bila transparan)
  const dark = (x, y) => {
    let r, g, b, a = 255;
    if (colorType === 0) { r = g = b = (sample(x, y, 0) * 255) / maxVal; }
    else if (colorType === 2) {
      r = (sample(x, y, 0) * 255) / maxVal;
      g = (sample(x, y, 1) * 255) / maxVal;
      b = (sample(x, y, 2) * 255) / maxVal;
    } else if (colorType === 3) {
      const pi = sample(x, y, 0) * 3;
      r = palette[pi]; g = palette[pi + 1]; b = palette[pi + 2];
    } else if (colorType === 4) {
      r = g = b = (sample(x, y, 0) * 255) / maxVal;
      a = (sample(x, y, 1) * 255) / maxVal;
    } else {
      r = (sample(x, y, 0) * 255) / maxVal;
      g = (sample(x, y, 1) * 255) / maxVal;
      b = (sample(x, y, 2) * 255) / maxVal;
      a = (sample(x, y, 3) * 255) / maxVal;
    }
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const eff = a < 128 ? 255 : lum; // transparan = putih
    return eff < 128;
  };
  return { width, height, dark };
}

function qrModulesFromPng(b64) {
  const { width, height, dark } = decodePng(b64);
  let minx = width, maxx = -1, miny = height, maxy = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (dark(x, y)) {
        if (x < minx) minx = x;
        if (x > maxx) maxx = x;
        if (y < miny) miny = y;
        if (y > maxy) maxy = y;
      }
    }
  }
  if (maxx < 0) return null;
  const spanW = maxx - minx + 1;
  const spanH = maxy - miny + 1;
  const finderOk = (m, ox, oy) => {
    for (let i = 0; i < 7; i++) {
      for (let j = 0; j < 7; j++) {
        const edge = i === 0 || i === 6 || j === 0 || j === 6;
        const center = i >= 2 && i <= 4 && j >= 2 && j <= 4;
        if (m(ox + i, oy + j) !== (edge || center)) return false;
      }
    }
    return true;
  };
  for (let N = 21; N <= 177; N += 4) {
    const mw = spanW / N;
    const mh = spanH / N;
    if (mw < 2 || mw > 20 || mh < 2 || mh > 20) continue;
    const m = (i, j) => dark(
      Math.round(minx + (i + 0.5) * mw),
      Math.round(miny + (j + 0.5) * mh),
    );
    if (!finderOk(m, 0, 0) || !finderOk(m, N - 7, 0) || !finderOk(m, 0, N - 7)) continue;
    let timing = true;
    for (let k = 0; k < N - 16; k++) {
      if (m(8 + k, 6) !== (k % 2 === 0)) { timing = false; break; }
    }
    if (!timing) continue;
    const modules = [];
    for (let j = 0; j < N; j++) {
      const row = [];
      for (let i = 0; i < N; i++) row.push(m(i, j));
      modules.push(row);
    }
    return { size: N, modules };
  }
  return null;
}

// Render grid modul QR (hasil decode PNG) sebagai half-block / braille,
// tangga adaptif sama seperti printQR.
function printQRFromPng(b64, label) {
  const cols = process.stdout.columns || 80;
  let grid = null;
  try {
    grid = qrModulesFromPng(b64);
  } catch (e) {
    console.log('\n' + warn(`QR PNG tidak bisa dibaca (${e.message}) — scan file PNG-nya saja.`));
    return false;
  }
  if (!grid) {
    console.log('\n' + warn('QR PNG tidak dikenali sebagai QR — scan file PNG-nya saja.'));
    return false;
  }
  const { size: n, modules } = grid;
  const halfBlock = (quiet) => {
    const total = n + quiet * 2;
    const rows = [];
    for (let r = 0; r < total; r += 2) {
      let line = '';
      for (let c = 0; c < total; c++) {
        const top = r - quiet >= 0 && r - quiet < n && c - quiet >= 0 && c - quiet < n ? modules[r - quiet][c - quiet] : false;
        const bot = r + 1 - quiet >= 0 && r + 1 - quiet < n && c - quiet >= 0 && c - quiet < n ? modules[r + 1 - quiet][c - quiet] : false;
        line += top && bot ? '█' : top ? '▀' : bot ? '▄' : ' ';
      }
      rows.push(line);
    }
    return { lines: rows, width: total };
  };
  const braille = () => {
    const quiet = 2;
    const total = n + quiet * 2;
    const BIT = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
    const rows = [];
    for (let r = 0; r < total; r += 4) {
      let line = '';
      for (let c = 0; c < total; c += 2) {
        let code = 0;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const rr = r + dy - quiet, cc = c + dx - quiet;
            if (rr >= 0 && rr < n && cc >= 0 && cc < n && modules[rr][cc]) code |= BIT[dy][dx];
          }
        }
        line += String.fromCharCode(0x2800 + code);
      }
      rows.push(line);
    }
    return { lines: rows, width: Math.ceil(total / 2) };
  };
  for (const quiet of [4, 2, 1]) {
    const v = halfBlock(quiet);
    if (v.width <= cols) {
      console.log('\n' + paint('bold', `📷 ${label} — scan dari layar ini:${quiet === 4 ? '' : ' (mode ringkas, supaya muat di layar)'}`));
      for (const line of v.lines) console.log('\x1b[47m\x1b[30m' + line + '\x1b[0m');
      return true;
    }
  }
  const b = braille();
  if (b.width <= cols) {
    console.log('\n' + paint('bold', `📷 ${label} — scan dari layar ini: (mode super ringkas, braille — kalau gagal scan, buka file PNG di ./out/)`));
    for (const line of b.lines) console.log('\x1b[47m\x1b[30m' + line + '\x1b[0m');
    return true;
  }
  console.log('\n' + warn(`Terminal terlalu sempit (${cols} kolom) untuk menampilkan QR ini — QR tidak ditampilkan supaya tidak rusak.`));
  console.log(paint('gray', '   Putar HP ke landscape / kecilkan font, atau scan file PNG-nya yang tersimpan di ./out/.'));
  return false;
}

// ---------------------------------------------------------------- input
// Pembaca baris berbasis antrean: event 'line' disimpan dulu, jadi tidak
// ada jawaban yang hilang walau input (pipe/file/pty) datang lebih cepat
// dari prompt berikutnya. (Bug lama: flag stdinClosed dari event 'close'
// membuat semua ask() sesudah baris pertama langsung mengembalikan '',
// sehingga kriteria hunt jadi "apa saja".)
let rl = null;
let lineQueue = [];
let lineWaiters = [];
let stdinEnded = false;
let rlSuspended = false; // true saat picker panah menutup rl sementara
function getRl() {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('line', (line) => {
      if (lineWaiters.length) lineWaiters.shift()(line);
      else lineQueue.push(line);
    });
    rl.on('close', () => {
      // Tutup sementara untuk picker panah BUKAN akhir input.
      if (rlSuspended) return;
      stdinEnded = true;
      while (lineWaiters.length) lineWaiters.shift()('');
    });
  }
  return rl;
}
function ask(q) {
  const r = getRl();
  // Prompt HARUS lewat readline (setPrompt + prompt), bukan
  // process.stdout.write langsung. Kalau ditulis langsung, saat ukuran
  // terminal berubah (tombol Back Android / minimize Termux), readline
  // menggambar ulang baris input dengan prompt default-nya ("> " kosong)
  // dan pertanyaan (mis. [O]/[H]/[R]/[K]) hilang dari layar — persis
  // seperti yang terjadi di Termux 28 Nov 2026. Dengan setPrompt,
  // resize justru menggambar ulang pertanyaan + jawaban yang sedang diketik.
  r.setPrompt(q);
  r.prompt();
  return new Promise((resolve) => {
    // PENTING: begitu jawaban masuk, prompt harus dikosongkan.
    // Kalau tidak, prompt basi ini TETAP jadi rl._prompt — dan setiap
    // refresh baris sesudahnya (mis. resize saat polling Quick Order
    // mencetak "[20.05.52] masih menunggu...") menggambar ulang
    // pertanyaan lama itu lagi, seolah-olah aplikasi bertanya ulang
    // ("Berapa eSIM yang mau dibuat sekaligus?") padahal order sudah
    // dibuat dan polling sedang jalan — bug yang dilaporkan user
    // 28 Nov 2026 20:05 WIB. Dengan prompt dikosongkan, refresh
    // berikutnya tidak menggambar apa-apa.
    const done = (line) => {
      r.setPrompt('');
      resolve(line.trim());
    };
    if (lineQueue.length) return done(lineQueue.shift());
    if (stdinEnded) return done('');
    lineWaiters.push(done);
  });
}
async function askChoice(q, valid) {
  for (;;) {
    if (stdinEnded && !lineQueue.length) return '0'; // input habis -> keluar
    const a = (await ask(q)).toLowerCase();
    if (!valid || valid.includes(a)) return a;
    console.log(err(`Pilihan tidak valid. Pilih: ${valid.join(', ')}`));
  }
}

// ------------------------------------------------- pilih pakai panah
// Menu navigasi panah (↑/↓ + Enter) + ketik angka sebagai cadangan.
// Di terminal asli (Termux): raw mode, kursor hijau ▶, angka langsung pilih.
// Bila stdin/stdout bukan TTY (pipe/file): fallback tanya nomor via ask().
// Mengembalikan index (0-based) atau null bila batal (Esc / Ctrl+C / EOF).
// readline ditutup sementara selama raw mode supaya keypress tidak bocor
// ke antrean baris — setelah selesai, rl dibuat ulang di ask() berikut.
readline.emitKeypressEvents(process.stdin);
async function select(items, opts = {}) {
  const title = opts.title || '';
  const hint = opts.hint || '↑/↓ pilih  •  Enter konfirmasi  •  atau ketik angka';
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (title) console.log('\n' + paint('bold', paint('yellow', title)));
    items.forEach((it, i) => console.log(`  ${paint('cyan', String(i + 1) + '.')} ${it}`));
    for (;;) {
      if (stdinEnded && !lineQueue.length) return null;
      const a = await ask(`\nPilih [1-${items.length}] (wajib): `);
      if (a === '') { console.log(err('Wajib pilih — masukkan angka.')); continue; }
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1;
      console.log(err(`Pilihan tidak valid. Pilih 1-${items.length}.`));
    }
  }
  // --- mode TTY: raw mode + keypress ---
  // rl.close() membuat stdin PAUSE — tanpa resume(), stream tidak
  // mengalir, event 'keypress' tidak pernah datang DAN event loop
  // kosong sehingga proses langsung keluar sendiri (teramati di uji pty).
  if (rl) { rlSuspended = true; rl.close(); rl = null; }
  process.stdin.resume();
  let idx = opts.default || 0;
  const parts = () => {
    const out = [];
    if (title) out.push(paint('bold', paint('yellow', title)));
    items.forEach((it, i) => {
      const cursor = i === idx ? paint('green', '▶ ') : '  ';
      const num = paint('cyan', String(i + 1) + '. ');
      out.push(cursor + num + (i === idx ? paint('bold', it) : it));
    });
    out.push(paint('gray', '  ' + hint));
    return out;
  };
  const draw = (first) => {
    const lines = parts();
    if (!first) process.stdout.write(`\x1b[${lines.length}A`);
    for (const line of lines) {
      process.stdout.write('\x1b[2K' + line + '\n');
    }
  };
  process.stdout.write('\n');
  draw(true);
  const totalLines = parts().length;
  // Gambar ulang PENUH saat ukuran terminal berubah (tombol Back Android
  // / minimize Termux mengubah tinggi terminal). Tanpa ini, hitungan
  // "mundur N baris" (\x1b[N A) di bawah jadi salah karena posisi kursor
  // tidak lagi cocok dengan layar — menu bisa tertimpa / hilang.
  const onResize = () => {
    console.clear();
    process.stdout.write('\n');
    draw(true);
  };
  process.stdout.on('resize', onResize);
  const result = await new Promise((resolve) => {
    const onKey = (str, key) => {
      if (key && key.ctrl && key.name === 'c') { cleanup(); resolve(null); return; }
      const name = key ? key.name : '';
      if (name === 'up') {
        idx = (idx - 1 + items.length) % items.length;
        process.stdout.write(`\x1b[${totalLines}A`);
        for (const line of parts()) process.stdout.write('\x1b[2K' + line + '\n');
        return;
      }
      if (name === 'down') {
        idx = (idx + 1) % items.length;
        process.stdout.write(`\x1b[${totalLines}A`);
        for (const line of parts()) process.stdout.write('\x1b[2K' + line + '\n');
        return;
      }
      if (name === 'return' || name === 'enter' || str === '\r' || str === '\n') { cleanup(); resolve(idx); return; }
      if (name === 'escape') { cleanup(); resolve(null); return; }
      if (str && /^[1-9]$/.test(str)) {
        const n = Number(str);
        if (n >= 1 && n <= items.length) { cleanup(); resolve(n - 1); return; }
      }
      // tombol lain diabaikan
    };
    const cleanup = () => {
      process.stdin.removeListener('keypress', onKey);
      process.stdout.removeListener('resize', onResize);
      try { process.stdin.setRawMode(false); } catch { /* bukan TTY */ }
    };
    process.stdin.on('keypress', onKey);
    try { process.stdin.setRawMode(true); } catch { /* bukan TTY */ }
  });
  rlSuspended = false;
  return result;
}

// ------------------------------------------------- nama & email random
const NAMA_DEPAN = [
  'Agus', 'Budi', 'Siti', 'Dewi', 'Rudi', 'Ahmad', 'Putri', 'Andi', 'Rina',
  'Joko', 'Maya', 'Eko', 'Fitri', 'Hendra', 'Lestari', 'Rizky', 'Nina',
  'Fajar', 'Intan', 'Dedi', 'Wulan', 'Yoga', 'Ratna', 'Ilham', 'Sari',
  'Bagas', 'Tania', 'Rian', 'Kirana', 'Dimas', 'Ayu', 'Fikri', 'Nadia',
  'Galih', 'Citra', 'Raka', 'Laras', 'Bima', 'Anisa', 'Rangga', 'Dian',
];
const NAMA_BELAKANG = [
  'Santoso', 'Wijaya', 'Pratama', 'Kusuma', 'Saputra', 'Hidayat', 'Nugroho',
  'Setiawan', 'Gunawan', 'Ramadhan', 'Puspita', 'Anggraini', 'Firmansyah',
  'Maulana', 'Utama', 'Laksmana', 'Siregar', 'Halim', 'Wibowo', 'Maharani',
  'Pangestu', 'Rahmawati', 'Hakim', 'Salsabila', 'Permana', 'Utami',
  'Chandra', 'Nugraha', 'Fauzi', 'Hartono',
];
function randomName() {
  const depan = NAMA_DEPAN[Math.floor(Math.random() * NAMA_DEPAN.length)];
  const belakang = NAMA_BELAKANG[Math.floor(Math.random() * NAMA_BELAKANG.length)];
  return `${depan} ${belakang}`;
}
function randomEmail(name, domain = '6mail.my.id') {
  // awalan email = nama tanpa spasi, huruf kecil + domain.
  // Kedua provider kini pakai @6mail.my.id — OTP (Tri sejak 30 Nov 2026,
  // IM3 sejak 1 Des 2026) dibaca otomatis dari Catchmail.
  const prefix = name.toLowerCase().replace(/[^a-z]/g, '');
  return `${prefix}@${domain}`;
}

// ---------------------------------------------------------------- util file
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

// ------------------------------------------------- hasil eSIM (folder hasil/)
const fmtWIB = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
function fmtDateWIB(d) {
  if (!d) return '-';
  return fmtWIB.format(d).replace(/\./g, ':') + ' WIB';
}
// Format tanggal ala preview: "28 Nov 2026, 20.15 WIB" (bulan singkat).
const fmtDateID = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: 'short', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
function fmtDateShort(d) {
  if (!d) return '-';
  return fmtDateID.format(d).replace(/\./g, ':') + ' WIB';
}
const fmtDateOnlyID = new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', year: 'numeric', month: 'short', day: '2-digit',
});
function fmtDateOnly(d) {
  if (!d) return '-';
  return fmtDateOnlyID.format(d);
}
function parseOrderDate(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T') + '+07:00');
  return Number.isNaN(d.getTime()) ? null : d;
}
function expiryDate(orderDate, days = 45) {
  const d = parseOrderDate(orderDate);
  if (!d) return null;
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}
// ------------------------------------------------- layout "Tiket" eSIM
// Lebar tiket (karakter) — band warna & garis perforasi sepanjang ini.
const TICKET_W = 54;
function ticketBandText(label) {
  const left = ` eSIM — ${label}`;
  const right = 'Siap di-scan ';
  return left + ' '.repeat(Math.max(1, TICKET_W - left.length - right.length)) + right;
}
// Kode aktivasi LPA:1$host$matching-id — belah setelah '$' kedua supaya
// tidak meluber di layar portrait (dulu satu baris 50+ karakter).
function wrapActivationCode(code) {
  const s = String(code || '');
  const parts = s.split('$');
  if (parts.length >= 3) return [`${parts[0]}$${parts[1]}$`, parts.slice(2).join('$')];
  return [s];
}
// Simpan hasil eSIM ke folder hasil/ dengan NAMA FILE SAMA:
//   hasil/esim-<order_id>.png  (QR eSIM) — IM3
//   hasil/esim-tri-<order_id>.png — Tri
//   hasil/esim[-tri]-<order_id>.txt  (data eSIM: nomor, paket, tanggal, expired, kode aktivasi)
function saveEsimResult({ providerLabel, filePrefix, orderId, orderNumber, packageName, orderDate, activationCode, qrCode, validDays = 45 }) {
  fs.mkdirSync(HASIL_DIR, { recursive: true });
  const base = `${filePrefix}${orderId}`;
  const pngFile = path.join(HASIL_DIR, `${base}.png`);
  fs.writeFileSync(pngFile, Buffer.from(qrCode, 'base64'));
  const made = parseOrderDate(orderDate);
  const exp = expiryDate(orderDate, validDays);
  const acLines = wrapActivationCode(activationCode);
  const txt = [
    '='.repeat(TICKET_W),
    '  ' + ticketBandText(providerLabel).trim(),
    '='.repeat(TICKET_W),
    `Nomor          : ${orderNumber || '-'}`,
    `Nomor Order    : ${orderId}`,
    `Paket          : ${packageName || '-'}`,
    `Tanggal order  : ${made ? fmtDateShort(made) : (orderDate || '-')}`,
    `Kadaluarsa     : ${exp ? fmtDateOnly(exp) + ` (${validDays} hari)` : `±${validDays} hari dari tanggal order`}`,
    'Aktivation Code:',
    ...acLines.map((l) => '  ' + l),
    '',
    'Cara pakai: scan QR di file PNG-nya (namanya sama dengan file ini),',
    'atau masukkan activation code manual di HP (Tambah eSIM).',
    'Kode ini rahasia — jangan disebar.',
    '',
  ].join('\n');
  const txtFile = path.join(HASIL_DIR, `${base}.txt`);
  fs.writeFileSync(txtFile, txt);
  return { pngFile, txtFile };
}
function showEsimDates(orderDate, days = 45) {
  const exp = expiryDate(orderDate, days);
  const made = parseOrderDate(orderDate);
  console.log(`   ${paint('bold', 'Tanggal order  :')} ${made ? fmtDateShort(made) : (orderDate || '-')}`);
  console.log(`   ${paint('bold', 'Kadaluarsa     :')} ${exp ? fmtDateOnly(exp) + paint('green', ` (${days} hari)`) : `±${days} hari dari tanggal order`}`);
}

// ------------------------------------------------- provider
// Satu bentuk untuk dua provider. Perbedaan API-nya disembunyikan di
// adapter di bawah (getNumbers, createOrderFor, fetchEsimFor, ...),
// supaya menu tidak perlu tahu bedanya IM3 vs Tri.
const PROV = {
  im3: {
    key: 'im3', label: 'IM3', core: im3, defaultPkg: 4324,
    orderPrefix: 'order-', hasilPrefix: 'esim-', qrisPrefix: 'qris-',
    dbLabel: 'db/nomorcantik.json', validDays: 45,
  },
  tri: {
    key: 'tri', label: 'Tri', core: tri, defaultPkg: 14,
    orderPrefix: 'order-tri-', hasilPrefix: 'esim-tri-', qrisPrefix: 'qris-tri-',
    dbLabel: 'db/nomorcantik-tri.json', validDays: 365,
  },
};
function orderFileName(prov, orderId) {
  return `${PROV[prov].orderPrefix}${orderId}.json`;
}
function readHistory(prov) {
  if (!fs.existsSync(OUT_DIR)) return [];
  const p = PROV[prov];
  return fs.readdirSync(OUT_DIR)
    .filter((f) => {
      if (prov === 'tri') return f.startsWith('order-tri-') && f.endsWith('.json');
      return f.startsWith('order-') && !f.startsWith('order-tri-') && f.endsWith('.json');
    })
    .map((f) => {
      try {
        const o = JSON.parse(fs.readFileSync(path.join(OUT_DIR, f), 'utf8'));
        o._file = f;
        return o;
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.order_date || '').localeCompare(String(a.order_date || '')));
}
function statusLabel(s) {
  if (s === 3) return paint('green', 'PAID');
  if (s === 2) return paint('yellow', 'Menunggu bayar');
  if (s === 21) return paint('red', 'QRIS kedaluwarsa');
  return paint('gray', `status=${s}`);
}
function statusText(s) {
  if (s === 3) return 'PAID';
  if (s === 2) return 'Menunggu bayar';
  if (s === 21) return 'QRIS kedaluwarsa';
  return `status=${s}`;
}
// Status bayar sebuah order tersimpan: pakai yang tersimpan di JSON bila
// ada (ditulis watchOrder saat PAID), kalau tidak cek langsung ke server.
async function resolveOrderStatus(prov, o) {
  if (o.payment_status === 3) return 3;
  try {
    const res = await PROV[prov].core.paycheck(o.order_id);
    return res.status;
  } catch {
    return o.payment_status || 0;
  }
}
// QRIS berlaku 10 menit dari tanggal order — lewat dari itu, order yang
// belum dibayar sudah kedaluwarsa dan tidak akan pernah punya QR eSIM.
// Server sendiri mengembalikan status 21 untuk order yang kedaluwarsa.
function isExpiredUnpaid(o, status) {
  if (status === 3) return false;
  if (status === 21) return true;
  const made = parseOrderDate(o.order_date);
  if (!made) return false;
  return Date.now() > made.getTime() + 10 * 60 * 1000;
}
// Catat status PAID ke file order-*.json supaya menu lain tidak perlu
// cek server terus untuk order yang sama.
function markOrderPaid(prov, orderId) {
  try {
    const jf = path.join(OUT_DIR, orderFileName(prov, orderId));
    if (!fs.existsSync(jf)) return;
    const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
    j.payment_status = 3;
    j.paid_at = new Date().toISOString();
    fs.writeFileSync(jf, JSON.stringify(j, null, 2) + '\n');
  } catch { /* abaikan — status tetap bisa dicek live */ }
}
// Tandai order sudah di-scan (dari menu Ambil QR eSIM).
function markOrderScanned(prov, orderId) {
  try {
    const jf = path.join(OUT_DIR, orderFileName(prov, orderId));
    if (!fs.existsSync(jf)) return false;
    const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
    j.scanned = true;
    j.scanned_at = new Date().toISOString();
    fs.writeFileSync(jf, JSON.stringify(j, null, 2) + '\n');
    return true;
  } catch { return false; }
}
// Hapus data order: file order di out/ + QR QRIS di out/ + file hasil
// di hasil/ (txt + PNG eSIM). Mengembalikan daftar file yang terhapus.
function deleteOrder(prov, o) {
  const p = PROV[prov];
  const removed = [];
  const candidates = [
    path.join(OUT_DIR, orderFileName(prov, o.order_id)),
    path.join(OUT_DIR, `${p.qrisPrefix}${o.order_id}.png`),
    path.join(HASIL_DIR, `${p.hasilPrefix}${o.order_id}.png`),
    path.join(HASIL_DIR, `${p.hasilPrefix}${o.order_id}.txt`),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) { fs.unlinkSync(f); removed.push(f); }
    } catch { /* abaikan */ }
  }
  return removed;
}

// ------------------------------------------------- adapter nomor & order
async function getNumbers(prov, pkgId, search) {
  if (prov === 'im3') {
    const all = [];
    for (const c of ['reg', 'platinum', 'gold', 'silver']) {
      all.push(...await im3.listNumbers(pkgId, c, search));
    }
    return all;
  }
  return tri.listNumbers(pkgId, search);
}

// ---- Database nomor yang sudah diambil orang lain ----
// File: db/nomor-diambil.json (di-gitignore, data lokal saja).
// Bentuk: { tri: { "0896...": { first, last, count } }, im3: {...} }.
// Entri kedaluwarsa otomatis setelah TAKEN_TTL_MS — nomor bisa bebas lagi
// bila order yang mengambilnya gagal/dilepas server.
const TAKEN_FILE = path.join(__dirname, 'db', 'nomor-diambil.json');
const TAKEN_TTL_MS = 7 * 24 * 3600 * 1000; // 7 hari
function normNumber(n) {
  const d = String(n || '').replace(/\D/g, '');
  if (d.startsWith('62')) return '0' + d.slice(2);
  return d;
}
function loadTaken() {
  let db = {};
  try { db = JSON.parse(fs.readFileSync(TAKEN_FILE, 'utf-8')); } catch { db = {}; }
  if (!db || typeof db !== 'object') db = {};
  const now = Date.now();
  let pruned = false;
  for (const prov of Object.keys(db)) {
    if (!db[prov] || typeof db[prov] !== 'object') { delete db[prov]; pruned = true; continue; }
    for (const num of Object.keys(db[prov])) {
      const e = db[prov][num];
      if (!e || typeof e.last !== 'number' || now - e.last > TAKEN_TTL_MS) { delete db[prov][num]; pruned = true; }
    }
    if (!Object.keys(db[prov]).length) { delete db[prov]; pruned = true; }
  }
  if (pruned) { try { saveTaken(db); } catch { /* abaikan */ } }
  return db;
}
function saveTaken(db) {
  fs.mkdirSync(path.dirname(TAKEN_FILE), { recursive: true });
  fs.writeFileSync(TAKEN_FILE, JSON.stringify(db, null, 2) + '\n');
}
function isTaken(prov, number) {
  const db = loadTaken();
  return !!(db[prov] && db[prov][normNumber(number)]);
}
function recordTaken(prov, number, when = Date.now()) {
  const num = normNumber(number);
  if (!num) return;
  const db = loadTaken();
  if (!db[prov]) db[prov] = {};
  const e = db[prov][num] || { first: when, count: 0 };
  e.last = when;
  e.count = (e.count || 0) + 1;
  db[prov][num] = e;
  saveTaken(db);
}
function listTaken(prov) {
  const db = loadTaken();
  const entries = Object.entries(db[prov] || {});
  entries.sort((a, b) => b[1].last - a[1].last);
  return entries.map(([number, e]) => ({ number, ...e }));
}
function removeTaken(prov, number) {
  const db = loadTaken();
  if (db[prov]) delete db[prov][normNumber(number)];
  saveTaken(db);
}
function clearTaken(prov) {
  const db = loadTaken();
  if (prov) delete db[prov];
  else { delete db.tri; delete db.im3; }
  saveTaken(db);
}

// Ambil satu nomor acak yang tersedia: 1 batch, saring nomor yang sudah
// tercatat diambil orang lain, acak urutan, cek satu-satu sampai ketemu
// yang available (maks 8 cek per batch).
async function pickRandomNumber(prov, pkg) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const all = (await getNumbers(prov, pkg.id, '')).filter((c) => !isTaken(prov, c.number));
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
    for (const cand of all.slice(0, 8)) {
      try {
        if (prov === 'im3') {
          const r = await im3.checkNumber(cand.id);
          if (r && r.available !== false) return cand;
        } else {
          const r = await tri.checkNumber(cand.number, 1);
          if (r && r.available !== false) return cand;
        }
      } catch { /* lanjut ke kandidat berikut */ }
    }
  }
  return null;
}

// Cek ketersediaan nomor terpilih sebelum create.
// IM3: POST /api/number/status/{id} (pasti). Tri: pencarian terms=
// (ketemu = tersedia; tidak ketemu = kemungkinan sudah tidak tersedia).
async function checkAvailability(prov, chosen) {
  if (prov === 'im3') return im3.checkNumber(chosen.id);
  return tri.checkNumber(chosen.number);
}

// Buat order QRIS nyata. Mengembalikan result ternormalisasi +
// qris_b64 (base64 PNG QRIS; Tri) untuk ditampilkan di terminal.
// Lempar error apa adanya bila server menolak (misal Tri 40011
// "number already taken" — nomor sudah diambil orang lain).
// Verifikasi email via OTP (wajib Tri sejak ~30 Nov 2026, IM3 sejak
// 1 Des 2026): minta OTP -> baca otomatis dari Catchmail (bila
// @6mail.my.id) atau tempel manual -> validate -> kembalikan otp_session
// untuk create order. Throw bila gagal.
async function verifyEmailOtp(prov, email) {
  const core = prov === 'tri' ? tri : im3;
  const label = prov === 'tri' ? 'Tri' : 'IM3';
  console.log(paint('cyan', `   Verifikasi email ${label} (OTP) ...`));
  return await core.verifyEmailOtp(email, {
    onStatus: (m) => console.log(paint('gray', `   ${m}`)),
    getManualCode: async () => {
      const c = await ask('   Kode OTP 4 digit dari email (Enter = batal): ');
      return c;
    },
  });
}

async function createOrderFor(prov, { pkg, chosen, name, email, phone }) {
  if (prov === 'im3') {
    // IM3 wajib verifikasi email (OTP) sejak 1 Des 2026 — session OTP
    // berlaku 300 detik, jadi verifikasi dilakukan tepat sebelum create.
    const otpEmailSession = await verifyEmailOtp(prov, email);
    const created = await im3.createOrder({
      numberId: chosen.id, name, phone, email, packageId: pkg.id, otpEmailSession,
    });
    const detail = await im3.orderDetail(decodeURIComponent(created.order_code));
    const result = {
      provider: 'im3',
      order_id: detail.order_code,
      order_number: detail.order_number,
      package_name: detail.package_name,
      total_price: detail.total_price,
      order_code: decodeURIComponent(created.order_code),
      order_date: created.order_date,
      expire_minutes: created.expire,
      qris_raw: created.link,
      qris_b64: null,
    };
    result.qris_png = saveB64Png(created.qr_link, `qris-${result.order_id}.png`);
    saveJson(result, `order-${result.order_id}.json`);
    return result;
  }
  // Kedua provider wajib verifikasi email (OTP) sebelum create — session
  // OTP berlaku 300 detik, jadi verifikasi dilakukan tepat sebelum create.
  const otpEmailSession = await verifyEmailOtp(prov, email);
  const created = await tri.createOrder({
    msisdn: chosen.msisdn, name, phone, email, packageId: pkg.id, otpEmailSession,
  });
  const detail = await tri.orderDetail(created.order_code, email);
  const result = {
    provider: 'tri',
    order_id: detail.order_code,
    order_number: detail.order_number,
    package_name: detail.package_name,
    total_price: detail.total_price,
    order_code: created.order_code_decoded,
    order_date: created.date, // Tri: field-nya `date`
    expire_minutes: created.expire,
    qris_raw: created.link || '', // Tri: `link` kosong — QRIS hanya PNG
    qris_b64: created.qr_link || null,
  };
  result.qris_png = saveB64Png(created.qr_link, `qris-tri-${result.order_id}.png`);
  saveJson(result, `order-tri-${result.order_id}.json`);
  return result;
}

// Ambil QR eSIM dengan retry. IM3: esimStatus(order_code token).
// Tri: esimStatus(order_id numerik). Error jaringan ikut di-retry
// (bukan langsung gagal).
async function fetchEsimFor(prov, o) {
  const core = PROV[prov].core;
  const key = prov === 'im3' ? o.order_code : o.order_id;
  let lastErr = null;
  for (let i = 1; i <= ESIM_MAX_TRIES; i++) {
    let res;
    try {
      res = await core.esimStatus(key);
    } catch (e) {
      lastErr = e;
      console.log(paint('yellow', `   Gagal hubungi server (percobaan ${i}/${ESIM_MAX_TRIES}): ${String(e.message || e).split('\n')[0]} — coba lagi...`));
      if (i < ESIM_MAX_TRIES) await sleep(ESIM_RETRY_SECONDS * 1000);
      continue;
    }
    if (res.status === 2 && res.qrCode) return res;
    if (res.status === 1) {
      console.log(paint('yellow', `   QR eSIM masih disiapkan server (In-Progress), coba lagi ${i}/${ESIM_MAX_TRIES}...`));
      if (i < ESIM_MAX_TRIES) await sleep(ESIM_RETRY_SECONDS * 1000);
      continue;
    }
    throw new Error(`QR eSIM belum tersedia: ${JSON.stringify(res).slice(0, 300)}`);
  }
  throw new Error('QR eSIM belum tersedia setelah menunggu ~2 menit. Coba lagi lewat menu "Ambil QR eSIM".' +
    (lastErr ? ` (terakhir: ${String(lastErr.message || lastErr).split('\n')[0]})` : ''));
}

// Tampilkan QR eSIM yang baru didapat + simpan ke hasil/.
// Layout "Tiket" (dipilih user 28 Nov 2026): band warna di atas, detail,
// garis perforasi, QR di tengah, path file relatif (pendek). File temp
// out/esim-<timestamp>.png yang dulu bikin bingung sudah tidak ditulis lagi.
function showEsimResult(prov, o, esim, orderDate) {
  const p = PROV[prov];
  const days = p.validDays || 45;
  const W = TICKET_W;
  // Band tiket: latar biru pekat + teks putih tebal — kontras kuat di tema
  // putih maupun gelap, dan aman di semua terminal (warna standar ANSI).
  console.log('\n' + C.bgBlue + C.white + C.bold + ticketBandText(p.label) + C.reset);
  console.log('');
  // Nomor dibaca toleran (order_number atau orderNumber) — pemanggil dari
  // jalur polling sempat mengirim camelCase sehingga nomornya hilang.
  const orderNumber = o.order_number || o.orderNumber || '-';
  console.log(`   ${paint('bold', 'Nomor          :')} ${paint('bold', orderNumber)}`);
  console.log(`   ${paint('bold', 'Nomor Order    :')} ${o.order_id}`);
  if (o.package_name) console.log(`   ${paint('bold', 'Paket          :')} ${o.package_name}`);
  showEsimDates(orderDate, days);
  console.log(`   ${paint('bold', 'Aktivation Code:')}`);
  for (const l of wrapActivationCode(esim.activation_code)) {
    console.log(`     ${paint('cyan', l)}`);
  }
  console.log(paint('gray', '- '.repeat(W / 2)));
  const indent = Math.max(0, Math.floor((W - qrDisplayWidth(esim.activation_code)) / 2));
  const shown = printQR(esim.activation_code, 'QR eSIM', indent, false);
  const saved = saveEsimResult({
    providerLabel: p.label, filePrefix: p.hasilPrefix,
    orderId: o.order_id, orderNumber, packageName: o.package_name,
    orderDate, activationCode: esim.activation_code, qrCode: esim.qrCode,
    validDays: days,
  });
  console.log('');
  console.log(paint('gray', `   Hasil tersimpan : hasil/${p.hasilPrefix}${o.order_id}.txt`));
  console.log(paint('gray', `                     hasil/${p.hasilPrefix}${o.order_id}.png`));
  if (!shown) console.log(paint('bold', `   Scan file PNG-nya: hasil/${p.hasilPrefix}${o.order_id}.png`));
  console.log(paint('yellow', '   (kode ini rahasia — jangan disebar)'));
  return saved;
}

// Tampilkan QRIS hasil create: IM3 dari string mentah, Tri dari PNG
// (decode PNG -> grid modul -> gambar terminal).
function showQris(prov, result, label) {
  if (prov === 'im3' && result.qris_raw) {
    const shown = printQR(result.qris_raw, label);
    if (!shown) console.log(paint('bold', `   Scan file PNG-nya: ${result.qris_png}`));
    console.log(paint('gray', `   QRIS raw: ${result.qris_raw}`));
    return;
  }
  if (prov === 'tri' && result.qris_b64) {
    const shown = printQRFromPng(result.qris_b64, label);
    if (!shown) console.log(paint('bold', `   Scan file PNG-nya: ${result.qris_png}`));
    return;
  }
  console.log(warn('QRIS tidak bisa ditampilkan di terminal — scan file PNG-nya:'));
  console.log(paint('bold', `   ${result.qris_png}`));
}

async function watchOrder(prov, orderId, orderCode, meta = {}) {
  const deadline = Date.now() + 10 * 60 * 1000; // QRIS 10 menit
  console.log(paint('cyan', `\nPolling status order ${orderId} tiap ${POLL_SECONDS} detik (maks ~10 menit)...`));
  for (;;) {
    const res = await PROV[prov].core.paycheck(orderId);
    const now = new Date().toLocaleTimeString('id-ID');
    if (res.status === 3) {
      console.log(paint('green', `[${now}] PAID. Mengambil QR eSIM...`));
      const esim = await fetchEsimFor(prov, { order_id: orderId, order_code: orderCode, ...meta });
      // meta dari pemanggil memakai camelCase (orderNumber) — normalisasi ke
      // snake_case seperti objek order dari createOrderFor/readHistory,
      // supaya showEsimResult selalu dapat o.order_number.
      showEsimResult(prov, {
        order_id: orderId, ...meta,
        order_number: meta.orderNumber || meta.order_number,
        package_name: meta.packageName || meta.package_name,
      }, esim, meta.orderDate || meta.order_date);
      markOrderPaid(prov, orderId);
      return { paid: true, qr_png: null, activation_code: esim.activation_code };
    }
    console.log(`[${now}] status=${res.status} (menunggu bayar)...`);
    if (Date.now() > deadline) {
      throw new Error('QRIS kedaluwarsa (10 menit) dan belum dibayar. Buat order baru.');
    }
    await sleep(POLL_SECONDS * 1000);
  }
}

// ---------------------------------------------------------------- menu
// Pilih provider — WAJIB pilih, tanyakan terus sampai valid.
// select() sudah mengulang bila input salah (mode ketik angka); di mode
// panah, Enter selalu menghasilkan pilihan yang valid.
async function pickProvider() {
  const idx = await select(['Tri', 'IM3'], {
    title: 'Pilih Provider  (wajib)',
    hint: '↑/↓ pilih  •  Enter konfirmasi',
  });
  if (idx === null) return null;
  return idx === 0 ? 'tri' : 'im3';
}

async function pickPackage(prov) {
  const p = PROV[prov];
  section(`Pilih Paket — ${p.label}`);
  const pkgs = await p.core.listPackages();
  const idx = await select(
    pkgs.map((x) => `[${x.id}] ${x.name} — ${rupiah(x.price)}`),
    { title: `Paket eSIM ${p.label}`, hint: '↑/↓ pilih  •  Enter konfirmasi  •  atau ketik angka' },
  );
  if (idx === null) return null;
  return pkgs[idx];
}

// Cari nomor manual: tampilkan tabel, pilih satu. null = batal.
// Enter = nomor 1, ketik angka = pilih nomor itu, X = batal, S = cari lagi.
async function manualPick(prov, pkg) {
  for (;;) {
    const search = await ask('Cari digit nomor (min 3, Enter = acak): ');
    if (search && search.length < 3) { console.log(err('Minimal 3 digit.')); continue; }
    const all = await getNumbers(prov, pkg.id, search);
    // Saring nomor yang sudah tercatat diambil orang lain.
    const fresh = all.filter((n) => !isTaken(prov, n.number));
    if (!fresh.length) { console.log(warn(all.length ? 'Nomor yang ketemu sudah diambil semua — coba digit lain.' : 'Tidak ada nomor — coba digit lain.')); continue; }
    console.log('');
    printTable(['No', 'Nomor', 'Digit', 'Label'],
      fresh.map((n, i) => [String(i + 1), paint('bold', n.number), String(n.number.length), n.label || '']));
    const sel = await ask('\nPilih: [Enter] = nomor 1, ketik angka = pilih nomor itu, X = batal, S = cari lagi: ');
    const s = sel.toLowerCase();
    if (s === 'x') return null;
    if (s === 's') continue;
    if (sel === '') return fresh[0];
    const chosen = fresh[Number(sel) - 1];
    if (!chosen) { console.log(err('Pilihan tidak ada.')); continue; }
    return chosen;
  }
}

// Auto hunt berkriteria. Kalau percobaan habis tanpa ketemu, ULANG dari
// pertanyaan kriteria nomor. Kalau ketemu: Enter = nomor 1, angka = pilih
// nomor itu, X = batal, S = cari lagi (kriteria sama).
async function autoHuntPick(prov, pkg) {
  for (;;) {
    const digits = await ask('Jumlah digit (misal 12, atau 10,11,12 — Enter = apa saja): ');
    const prefix = await ask('Prefix (misal 0896,0899 — Enter = apa saja): ');
    const contains = await ask('Harus mengandung digit (misal 4444 — Enter = tidak ada): ');
    const ends = await ask('Harus berakhir dengan (misal 123 — Enter = tidak ada): ');
    const maxA = await ask('Jumlah percobaan [default 50]: ');
    const crit = {
      digits: new Set(digits.split(',').map((s) => Number(s.trim())).filter((n) => n > 0)),
      prefixes: prefix.split(',').map((s) => s.trim()).filter(Boolean),
      contains: contains.trim(),
      ends: ends.trim(),
    };
    const label = [
      crit.digits.size ? `digit: ${[...crit.digits].sort().join('/')}` : '',
      crit.prefixes.length ? `prefix: ${crit.prefixes.join(', ')}` : '',
      crit.contains ? `mengandung: ${crit.contains}` : '',
      crit.ends ? `berakhir: ${crit.ends}` : '',
    ].filter(Boolean).join(' | ') || 'apa saja';
    console.log(paint('cyan', `\n🎯 Kriteria: ${label}`));
    const maxAttempts = Number(maxA || 50) || 50;
    const huntArgs = {
      packageId: pkg.id, crit, maxAttempts, delayMs: 800,
      onProgress: ({ attempt, checked, hits, rateLimited: rl2 }) => {
        if (hits) return;
        if (rl2) { process.stdout.write('\n' + warn('Kena throttle (429) — menunggu, lalu coba lagi...')); return; }
        process.stdout.write(`\r   percobaan ${attempt}/${maxAttempts} — sudah cek ${checked} nomor, belum ketemu...`);
      },
    };
    if (prov === 'im3') huntArgs.categories = ['reg', 'platinum', 'gold', 'silver'];
    const res = await PROV[prov].core.huntNumbers(huntArgs);
    // Saring nomor yang sudah tercatat diambil orang lain.
    res.hits = res.hits.filter((n) => !isTaken(prov, n.number));
    process.stdout.write('\n');
    if (!res.hits.length) {
      if (res.rateLimited) {
        console.log(err('Berhenti karena server me-throttle (429). Tunggu beberapa menit, lalu coba lagi.'));
        return null;
      }
      console.log(err(`Tidak ketemu setelah ${res.attempts} percobaan (${res.checked} nomor dicek) — ulang dari pertanyaan kriteria.`));
      continue; // ulang dari pertanyaan kriteria nomor
    }
    console.log(ok(`Ketemu setelah ${res.attempts} percobaan (${res.checked} nomor dicek):`));
    printTable(['No', 'Nomor', 'Digit', 'Label'],
      res.hits.map((n, i) => [String(i + 1), paint('bold', n.number), String(n.number.length), n.label || '']));
    for (;;) {
      const sel = await ask('\nPilih: [Enter] = nomor 1, ketik angka = pilih nomor itu, X = batal, S = cari lagi: ');
      const s = sel.toLowerCase();
      if (s === 'x') return null;
      if (s === 's') break; // cari lagi — kriteria sama, hunt ulang
      if (sel === '') return res.hits[0];
      const chosen = res.hits[Number(sel) - 1];
      if (!chosen) { console.log(err('Pilihan tidak ada.')); continue; }
      return chosen;
    }
    // S -> hunt ulang dengan kriteria yang sama (tanpa tanya kriteria lagi)
    const res2 = await PROV[prov].core.huntNumbers(huntArgs);
    // Saring nomor yang sudah tercatat diambil orang lain.
    res2.hits = res2.hits.filter((n) => !isTaken(prov, n.number));
    process.stdout.write('\n');
    if (!res2.hits.length) {
      console.log(err(`Tidak ketemu setelah ${res2.attempts} percobaan (${res2.checked} nomor dicek) — ulang dari pertanyaan kriteria.`));
      continue;
    }
    console.log(ok(`Ketemu setelah ${res2.attempts} percobaan (${res2.checked} nomor dicek):`));
    printTable(['No', 'Nomor', 'Digit', 'Label'],
      res2.hits.map((n, i) => [String(i + 1), paint('bold', n.number), String(n.number.length), n.label || '']));
    const sel2 = await ask('\nPilih: [Enter] = nomor 1, ketik angka = pilih nomor itu, X = batal, S = cari lagi: ');
    const s2 = sel2.toLowerCase();
    if (s2 === 'x') return null;
    if (s2 === 's') continue; // kembali ke pertanyaan kriteria (sudah 2x cari)
    if (sel2 === '') return res2.hits[0];
    const chosen2 = res2.hits[Number(sel2) - 1];
    if (!chosen2) { console.log(err('Pilihan tidak ada — kembali ke pertanyaan kriteria.')); continue; }
    return chosen2;
  }
}

// Pilih nomor: 1 Manual / 2 Auto Nomor Cantik (default Auto).
async function pickNumberFlow(prov, pkg) {
  section('Pilih Nomor');
  console.log(`Paket: ${paint('bold', pkg.name)} — ${paint('green', rupiah(pkg.price))}`);
  const mode = await select(
    ['Manual — ketik digit yang dicari', 'Auto Nomor Cantik — hunt berkriteria'],
    { title: 'Cari Nomor', default: 1, hint: '↑/↓ pilih  •  Enter konfirmasi  •  atau ketik angka (default 2)' },
  );
  if (mode === null) return null;
  if (mode === 0) return manualPick(prov, pkg);
  return autoHuntPick(prov, pkg);
}

async function inputNameEmail(prov) {
  section('Data Pembeli');
  // --- Nama: manual atau random (default Enter = random, biar cepat) ---
  let name = '';
  const nameMode = await askChoice('Nama lengkap: [1] ketik manual, [2] random (nama Indonesia), Enter = random: ', ['1', '2', '']);
  if (nameMode === '2' || nameMode === '') {
    for (;;) {
      name = randomName();
      const use = await ask(`Nama random: ${paint('bold', name)} — pakai ini? [Enter = ya, "g" = ganti, ketik nama lain]: `);
      if (!use) break;
      if (use.toLowerCase() === 'g') continue;
      name = use;
      break;
    }
  } else {
    name = await ask('Nama lengkap: ');
  }
  if (name.length < 2) throw new Error('nama minimal 2 karakter.');
  // --- Email: manual atau random (tanpa konfirmasi email) ---
  // Kedua provider: random = @6mail.my.id (OTP dibaca otomatis dari Catchmail).
  const emailDomain = '6mail.my.id';
  let email = '';
  const emailMode = await askChoice(`Email: [1] ketik manual, [2] random (nama tanpa spasi @${emailDomain}), Enter = random: `, ['1', '2', '']);
  if (emailMode === '2' || emailMode === '') {
    email = randomEmail(name, emailDomain);
    console.log(`Email random: ${paint('bold', email)} (konfirmasi email otomatis diisi sama)`);
  } else {
    email = await ask('Email: ');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('email tidak valid.');
  console.log(paint('gray', `${prov === 'tri' ? 'Tri' : 'IM3'} akan mengirim kode OTP ke email ini sebelum order dibuat — bila @6mail.my.id dibaca otomatis, bila email lain kamu akan diminta menempel kodenya.`));
  const phonePrompt = prov === 'tri'
    ? 'Nomor WA (opsional, Enter = kosong): '
    : 'Nomor WhatsApp (opsional, Enter = kosong): ';
  const phone = await ask(phonePrompt);
  if (phone && phone.length < 10) throw new Error('WhatsApp minimal 10 karakter bila diisi.');
  return { name, email, phone };
}

// ---------------------------------------------------------------- Quick Order
const QUICK_MAX = 10; // maks eSIM sekali jalan (jaga-jaga: jangan spam create order)
const CREATE_DELAY_MS = 6500; // jeda antar create order (batas server: ~1 order / 6 dtk)

// Polling SEMUA order quick order secara paralel (per ronde): tiap order
// dicek statusnya; yang sudah PAID langsung diambil QR eSIM-nya, yang
// kedaluwarsa (status 21 / lewat 10 menit) ditutup. Berhenti bila semua
// order sudah beres atau batas 10 menit lewat.
async function watchQuickOrders(prov, orders) {
  section('Cek Pembayaran');
  console.log(paint('gray', `Mengecek ${orders.length} order tiap ${POLL_SECONDS} detik sampai semuanya paid / QRIS kedaluwarsa (maks ~10 menit).`));
  const state = orders.map((o) => ({ ...o, status: 2, done: false }));
  const deadline = Date.now() + 10 * 60 * 1000;
  for (;;) {
    for (const o of state) {
      if (o.done) continue;
      try {
        const res = await PROV[prov].core.paycheck(o.order_id);
        o.status = res.status;
      } catch { /* gagal cek — tetap pending, coba lagi ronde berikut */ }
      const now = new Date().toLocaleTimeString('id-ID');
      if (o.status === 3) {
        console.log(paint('green', `\n[${now}] PAID — ${o.order_number} (Order ${o.order_id}). Mengambil QR eSIM...`));
        try {
          const esim = await fetchEsimFor(prov, o);
          showEsimResult(prov, o, esim, o.order_date);
          markOrderPaid(prov, o.order_id);
        } catch (e) {
          console.log(err(`QR eSIM ${o.order_number} gagal diambil: ${e.message || e} — ambil lagi lewat menu "Ambil QR eSIM".`));
        }
        o.done = true;
      } else if (o.status === 21 || isExpiredUnpaid(o, o.status)) {
        console.log(paint('red', `\n[${now}] QRIS kedaluwarsa — ${o.order_number} (Order ${o.order_id}).`));
        o.done = true;
      }
      await sleep(300);
    }
    if (state.every((o) => o.done)) break;
    if (Date.now() > deadline) {
      for (const o of state.filter((x) => !x.done)) {
        console.log(warn(`Waktu habis — ${o.order_number} (Order ${o.order_id}) belum terbayar.`));
      }
      break;
    }
    const now = new Date().toLocaleTimeString('id-ID');
    console.log(paint('gray', `[${now}] masih menunggu: ${state.filter((o) => !o.done).map((o) => o.order_number).join(', ')}`));
    await sleep(POLL_SECONDS * 1000);
  }
  section('Ringkasan Quick Order');
  printTable(['No', 'Nomor', 'Paket', 'Order ID', 'Status'],
    state.map((o, i) => [
      String(i + 1),
      paint('bold', o.order_number),
      o.package_name,
      String(o.order_id),
      o.status === 3 ? paint('green', 'PAID ✅') : paint('red', 'tidak terbayar / kedaluwarsa'),
    ]), [4, 13, 22, 13, 28]);
}

// Menu 1 — Quick Order: sekali jalan, N eSIM sekaligus, semuanya otomatis
// (nomor acak, nama + email random). QRIS tiap order langsung tampil di
// terminal, lalu semua order dipolling bareng sampai paid / kedaluwarsa.
// Perhatian: mengetik jumlah di sini = konfirmasi membuat order NYATA
// (Rp1 per eSIM paket default) — tidak ada konfirmasi kedua, sesuai
// permintaan "sekali klik langsung otomatis semua".
async function quickOrder(prov) {
  const p = PROV[prov];
  section(`⚡ Quick Order — ${p.label}`);
  const pkgs = await p.core.listPackages();
  const pkg = pkgs.find((x) => x.id === p.defaultPkg) || pkgs[0]; // default: Perdana eSIM 5GB Rp1
  const nRaw = await ask(`Berapa eSIM yang mau dibuat sekaligus? [1-${QUICK_MAX}, Enter = 1]: `);
  const n = Math.min(Math.max(Number(nRaw || 1) || 1, 1), QUICK_MAX);
  console.log(`\n${paint('bold', 'Rencana:')} ${n}x ${paint('bold', pkg.name)} — ${paint('green', rupiah(pkg.price))} (total ${paint('green', rupiah(pkg.price * n))})`);
  console.log(paint('gray', 'Nomor, nama, dan email dipilih otomatis (random). QRIS tiap order tampil langsung di sini, lalu dicek pembayarannya bareng-bareng.'));
  if (prov === 'tri') console.log(paint('gray', 'Tri: email random @6mail.my.id — kode OTP Tri dibaca otomatis sebelum tiap order dibuat.'));
  if (prov === 'im3') console.log(paint('gray', 'IM3: email random @6mail.my.id — kode OTP IM3 dibaca otomatis sebelum tiap order dibuat.'));
  console.log(paint('yellow', 'Order NYATA langsung dibuat — tidak ada konfirmasi kedua.'));
  // ---- fase 1: buat semua order ----
  // Bila tidak ada order yang berhasil (misal nomor keburu diambil orang
  // lain 2x), tanyakan apakah mau coba lagi — default Enter = ya.
  // Loop 2x percobaan per eSIM tetap dipertahankan.
  let orders = [];
  for (;;) {
    orders = [];
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        console.log(paint('gray', `\nJeda ${CREATE_DELAY_MS / 1000} dtk sebelum order berikut (batas server: ~1 order / 6 dtk)...`));
        await sleep(CREATE_DELAY_MS);
      }
      console.log(paint('cyan', `\n── Order ${i + 1}/${n} ──`));
      let result = null;
      for (let attempt = 1; attempt <= 2 && !result; attempt++) {
        const chosen = await pickRandomNumber(prov, pkg);
        if (!chosen) { console.log(err(`Order ${i + 1}: tidak dapat nomor — lewati.`)); break; }
        const name = randomName();
        // Email random @6mail.my.id untuk kedua provider (OTP dibaca otomatis dari Catchmail).
        const email = randomEmail(name, '6mail.my.id');
        console.log(`Nomor: ${paint('bold', chosen.number)} [${chosen.label}] | Nama: ${name} | Email: ${email}`);
        try {
          result = await createOrderFor(prov, { pkg, chosen, name, email, phone: '' });
        } catch (e) {
          const msg = String(e.message || e);
          if (msg.includes('already taken') || msg.includes('tidak tersedia')) {
            console.log(warn(`Nomor ${chosen.number} ternyata sudah diambil orang lain — coba nomor lain...`));
            recordTaken(prov, chosen.number);
            continue;
          }
          throw e;
        }
      }
      if (!result) continue;
      console.log(ok(`Order ${i + 1} dibuat: ${result.order_number} — Order ${result.order_id} — ${rupiah(result.total_price)}`));
      showQris(prov, result, `QRIS ${i + 1}/${n} — ${result.order_number} (berlaku ${result.expire_minutes} menit)`);
      orders.push(result);
    }
    if (orders.length) break;
    console.log(err('Tidak ada order yang berhasil dibuat.'));
    const again = (await ask('Coba lagi? [Enter = ya, ketik "tidak" = kembali ke menu]: ')).trim().toLowerCase();
    if (again === 'tidak' || again === 't' || again === 'n') return;
    console.log(paint('gray', `\nJeda ${CREATE_DELAY_MS / 1000} dtk sebelum coba lagi (batas server: ~1 order / 6 dtk)...`));
    await sleep(CREATE_DELAY_MS);
    console.log(paint('gray', 'Mencoba lagi dengan nomor baru...'));
  }
  // ---- fase 2: cek pembayaran semua order bareng-bareng ----
  await watchQuickOrders(prov, orders);
}

// Menu 2 — Manual Order: pilih paket -> pilih nomor (manual/auto) ->
// nama/email/WA -> konfirmasi -> order QRIS -> polling.
async function orderFlow(prov, preselected) {
  const p = PROV[prov];
  let pkg, chosen;
  if (preselected) {
    ({ pkg, chosen } = preselected);
    section(`Order eSIM Baru — ${p.label}`);
    console.log(`Paket: ${paint('bold', pkg.name)} — ${paint('green', rupiah(pkg.price))}`);
    console.log(`Nomor: ${paint('bold', paint('green', chosen.number))} [${chosen.label}]`);
  } else {
    pkg = await pickPackage(prov);
    if (!pkg) { console.log(info('Dibatalkan — kembali ke menu utama.')); return; }
    for (;;) {
      chosen = await pickNumberFlow(prov, pkg);
      if (!chosen) { console.log(info('Dibatalkan — kembali ke menu utama.')); return; }
      console.log(`\nNomor terpilih: ${paint('bold', paint('green', chosen.number))} [${chosen.label}] id=${chosen.id}`);
      const conf = await ask('Pakai nomor ini? [Enter = ya, ketik "lagi" = cari nomor lain]: ');
      if (conf === '') break;
      // "lagi" -> cari nomor lain (paket sama)
    }
  }
  const { name, email, phone } = await inputNameEmail(prov);
  console.log(`\n${paint('bold', 'Ringkasan:')} ${chosen.number} | ${pkg.name} ${rupiah(pkg.price)} | ${name} | ${email}`);
  const okCreate = await askChoice('Buat order QRIS nyata? [Enter = ya, ketik "x" = batal]: ', ['ya', '', 'x', 'tidak', 't']);
  if (okCreate === 'x' || okCreate === 'tidak' || okCreate === 't') { console.log(info('Dibatalkan, tidak ada order yang dibuat.')); return; }

  let result = null;
  for (;;) {
    try {
      const avail = await checkAvailability(prov, chosen);
      if (avail && avail.available === false) {
        console.log(err(`Nomor ${chosen.number} sudah tidak tersedia — pilih nomor lain.`));
        chosen = await pickNumberFlow(prov, pkg);
        if (!chosen) { console.log(info('Dibatalkan — kembali ke menu utama.')); return; }
        continue;
      }
      result = await createOrderFor(prov, { pkg, chosen, name, email, phone });
      break;
    } catch (e) {
      const msg = String(e.message || e);
      if (msg.includes('already taken') || msg.includes('tidak tersedia')) {
        console.log(err(`Nomor ${chosen.number} ternyata sudah diambil orang lain — pilih nomor lain.`));
        recordTaken(prov, chosen.number);
        chosen = await pickNumberFlow(prov, pkg);
        if (!chosen) { console.log(info('Dibatalkan — kembali ke menu utama.')); return; }
        continue;
      }
      throw e;
    }
  }

  console.log('\n' + ok('Order dibuat (QRIS):'));
  console.log(`   ${paint('bold', 'Order ID :')} ${result.order_id}`);
  console.log(`   ${paint('bold', 'Nomor    :')} ${result.order_number} — ${result.package_name}`);
  console.log(`   ${paint('bold', 'Total    :')} ${paint('green', rupiah(result.total_price))} — QRIS berlaku ${result.expire_minutes} menit`);
  console.log(`   ${paint('bold', 'QR PNG   :')} ${result.qris_png}`);
  showQris(prov, result, 'QRIS — scan pakai aplikasi pembayaran apa saja');
  const goWatch = await askChoice('\nSudah bayar? Lanjut polling status sampai paid? (ya/tidak, Enter = ya): ', ['ya', 'tidak', '']);
  if (goWatch === 'ya' || goWatch === '') {
    await watchOrder(prov, result.order_id, result.order_code, {
      orderNumber: result.order_number, packageName: result.package_name, orderDate: result.order_date,
    });
  } else {
    console.log(info('Nanti bisa lanjut dari menu "Riwayat Pesanan".'));
  }
}

// ---------------------------------------------------------------- Hunt (harvest)
async function huntMenu(prov) {
  const p = PROV[prov];
  section(`🎯 Hunt Nomor Cantik — ${p.label}`);
  console.log(paint('gray', 'Metode harvest: sapuan kata kunci triple/quartet ke database — nomor cantik disimpan ID-nya saja, tanpa order.'));
  const sum0 = p.core.summarizeDb(p.core.loadDb());
  console.log(`Database sekarang: ${paint('bold', String(sum0.total))} nomor tersimpan (${p.dbLabel}).`);
  const roundsRaw = await ask('Berapa putaran sapuan? [Enter = 1, ketik "loop" = jalan terus sampai Ctrl+C]: ');
  const loop = roundsRaw.toLowerCase() === 'loop';
  const rounds = loop ? 1 : Math.max(Number(roundsRaw || 1) || 1, 1);
  let intervalSec = 0;
  if (loop) {
    const iv = await ask('Jeda antar putaran (detik)? [Enter = 0, langsung gas tanpa jeda; isi detik, misal 60]: ');
    intervalSec = Math.max(Number(iv || 0) || 0, 0);
  }
  console.log(paint('gray', loop
    ? (intervalSec > 0
      ? `Mode LOOP — putaran berulang tiap ${intervalSec} dtk sampai Ctrl+C. Database tersimpan tiap putaran.`
      : 'Mode LOOP — langsung gas tanpa jeda antar putaran, sampai Ctrl+C. Database tersimpan tiap putaran.')
    : `Menyapu ${rounds} putaran...`));
  await p.core.harvestNumbers({
    packageId: p.defaultPkg, rounds, loop, intervalSec, delayMs: 500,
    onProgress: (pr) => {
      if (pr.roundDone) {
        process.stdout.write(`\n   putaran ${pr.round} selesai — baru: ${pr.newFound} nomor, dicek: ${pr.checked} (unik: ${pr.unique})`);
        return;
      }
      if (pr.rateLimited) {
        process.stdout.write('\n   ⚠️ kena throttle (429) — menunggu, lalu coba lagi...');
        return;
      }
      process.stdout.write(`\r   putaran ${pr.round} — kata kunci "${pr.term}" — dicek ${pr.checked} (unik ${pr.unique}), baru ${pr.newFound}...`);
    },
  });
  const s2 = p.core.summarizeDb(p.core.loadDb());
  console.log(`\n${ok(`Database sekarang: ${s2.total} nomor ` +
    `(${(s2.byDigits['10'] || 0)}x 10 digit, ${(s2.byDigits['11'] || 0)}x 11 digit, ` +
    `${(s2.byDigits['12'] || 0)}x 12 digit; ` +
    `${(s2.byPattern.triple || 0)} triple, ${(s2.byPattern.quartet || 0)} quartet).`)}`);
}

// ---------------------------------------------------------------- database nomor cantik
function dbTableRows(list, offset = 0) {
  return list.map((e, i) => [
    String(offset + i + 1),
    paint('bold', e.number),
    String(e.digits),
    `${e.pattern}: ${e.runs.join(',')}`,
    e.available === true ? paint('green', 'Tersedia')
      : e.available === false ? paint('red', 'Tidak tersedia')
      : paint('gray', 'Belum dicek'),
  ]);
}

// Satu halaman database = 50 nomor. Nomor urut di tabel mengikuti tampilan
// saat ini (tanpa filter: 1..total; dengan filter: 1..jumlah yang cocok),
// supaya order/hapus bisa menunjuk nomor di halaman mana pun.
const DB_PAGE_SIZE = 50;
// Filter database: satu filter aktif dalam satu waktu (pilih yang baru =
// mengganti yang lama). Tipe: digits (10/11/12), pattern (triple/quartet),
// contains (nomor mengandung angka tertentu, misal 112233).
function matchDbFilter(e, f) {
  if (!f) return true;
  if (f.type === 'digits') return e.digits === f.value;
  if (f.type === 'pattern') return e.pattern === f.value;
  if (f.type === 'contains') return String(e.number).includes(f.value);
  return true;
}
function filterLabel(f) {
  if (!f) return 'tanpa filter';
  if (f.type === 'digits') return `${f.value} digit`;
  if (f.type === 'pattern') return f.value === 'triple' ? 'Triple' : 'Quartet';
  if (f.type === 'contains') return `mengandung '${f.value}'`;
  return '';
}
// Lihat / hapus daftar nomor yang sudah diambil orang lain (per provider).
// Entri kedaluwarsa otomatis 7 hari sejak terakhir kena 40011.
async function takenMenu(prov) {
  const p = PROV[prov];
  section(`🚫 Nomor Sudah Diambil — ${p.label}`);
  console.log(paint('gray', 'Nomor di sini pernah gagal create karena sudah diambil orang lain — CLI tidak akan memilihnya lagi selama 7 hari sejak terakhir kena.'));
  for (;;) {
    const list = listTaken(prov);
    if (!list.length) {
      console.log(info('Belum ada nomor yang tercatat sudah diambil.'));
      return;
    }
    printTable(['No', 'Nomor', 'Terakhir kena', 'Jumlah'],
      list.map((e, i) => [String(i + 1), paint('bold', e.number), new Date(e.last).toLocaleString('id-ID'), String(e.count)]));
    const act = (await ask('\n[H] Hapus satu  •  [A] Hapus semua  •  [K] Kembali: ')).toLowerCase();
    if (act === 'k' || act === '') return;
    if (act === 'a') {
      const conf = await askChoice('Yakin hapus SEMUA nomor yang sudah diambil? (ya/tidak): ', ['ya', 'tidak']);
      if (conf !== 'ya') { console.log(info('Dibatalkan.')); continue; }
      clearTaken(prov);
      console.log(ok('Daftar nomor yang sudah diambil sudah dikosongkan.'));
      return;
    }
    if (act === 'h') {
      const sel = await ask('Nomor urut yang dihapus [Enter] batal: ');
      if (!sel) continue;
      const picked = list[Number(sel) - 1];
      if (!picked) { console.log(err('Pilihan tidak ada.')); continue; }
      removeTaken(prov, picked.number);
      console.log(ok(`Nomor ${picked.number} dihapus dari daftar — bisa dipilih lagi.`));
      continue;
    }
    console.log(err('Pilihan tidak valid. Pakai H / A / K.'));
  }
}

async function dbMenu(prov) {
  const p = PROV[prov];
  section(`💎 Database Nomor Cantik — ${p.label}`);
  let page = 0;
  let filter = null;
  const showTable = () => {
    const db = p.core.loadDb();
    const sum = p.core.summarizeDb(db);
    console.log(`Total tersimpan: ${paint('bold', String(sum.total))} nomor ` +
      `(${(sum.byDigits['10'] || 0)}x 10 digit, ${(sum.byDigits['11'] || 0)}x 11 digit, ` +
      `${(sum.byDigits['12'] || 0)}x 12 digit; ` +
      `${(sum.byPattern.triple || 0)} triple, ${(sum.byPattern.quartet || 0)} quartet) — ${p.dbLabel}`);
    console.log(paint('gray', 'Nomor di sini hanya ID yang pernah terlihat — sebelum order, ketersediaan dicek ulang ke server.'));
    if (filter) console.log(`Filter aktif: ${paint('bold', filterLabel(filter))} — ketik F untuk ganti/hapus.`);
    const view = db.numbers.filter((e) => matchDbFilter(e, filter));
    const total = view.length;
    const totalPages = Math.max(1, Math.ceil(total / DB_PAGE_SIZE));
    if (page > totalPages - 1) page = totalPages - 1;
    if (page < 0) page = 0;
    const start = page * DB_PAGE_SIZE;
    const list = view.slice(start, start + DB_PAGE_SIZE);
    if (!db.numbers.length) {
      console.log(info('Database kosong — isi dulu lewat menu "Hunt Nomor Cantik".'));
      return { db, view, list, totalPages };
    }
    if (!list.length) {
      console.log(info(`Tidak ada nomor yang cocok dengan filter "${filterLabel(filter)}" — ketik F untuk ganti/hapus filter.`));
      return { db, view, list, totalPages };
    }
    if (total > DB_PAGE_SIZE) {
      console.log(paint('gray', `Menampilkan ${start + 1}–${start + list.length} dari ${total} nomor${filter ? ` (filter: ${filterLabel(filter)})` : ''} — halaman ${page + 1}/${totalPages}.`));
    } else if (filter) {
      console.log(paint('gray', `Menampilkan ${total} nomor (filter: ${filterLabel(filter)}).`));
    }
    console.log('');
    printTable(['No', 'Nomor', 'Digit', 'Pola', 'Status'], dbTableRows(list, start), [4, 13, 6, 16, 16]);
    return { db, view, list, totalPages };
  };
  let { db, view, list, totalPages } = showTable();
  if (!db.numbers.length) {
    // Database nomor cantik kosong — tetap beri jalan ke daftar nomor diambil.
    const t = (await ask('\n[T] Lihat nomor yang sudah diambil  •  [K] Kembali: ')).toLowerCase();
    if (t === 't') await takenMenu(prov);
    return;
  }
  for (;;) {
    const act = (await ask('\n[N] Next  •  [P] Prev  •  [O] Order  •  [H] Hapus  •  [R] Refresh  •  [F] Filter  •  [T] Diambil  •  [K] Kembali: ')).toLowerCase();
    if (act === 'k' || act === '') return;
    if (act === 'n') {
      if (page >= totalPages - 1) { console.log(info('Sudah di halaman terakhir.')); continue; }
      page++;
      ({ db, view, list, totalPages } = showTable());
      continue;
    }
    if (act === 'p') {
      if (page <= 0) { console.log(info('Sudah di halaman pertama.')); continue; }
      page--;
      ({ db, view, list, totalPages } = showTable());
      continue;
    }
    if (act === 'f') {
      console.log('\nFilter database' + (filter ? ` (aktif: ${filterLabel(filter)})` : '') + ':');
      console.log('  [1] 10 digit    [2] 11 digit    [3] 12 digit');
      console.log('  [4] Triple      [5] Quartet     [6] Mengandung angka...');
      console.log('  [0] Hapus filter');
      const f = (await ask('Pilih filter [0-6]: ')).trim();
      if (f === '0') {
        filter = null;
        console.log(info('Filter dihapus.'));
      } else if (f === '1') filter = { type: 'digits', value: 10 };
      else if (f === '2') filter = { type: 'digits', value: 11 };
      else if (f === '3') filter = { type: 'digits', value: 12 };
      else if (f === '4') filter = { type: 'pattern', value: 'triple' };
      else if (f === '5') filter = { type: 'pattern', value: 'quartet' };
      else if (f === '6') {
        const term = (await ask('Mengandung angka (misal 112233): ')).trim();
        if (!term) { console.log(info('Dibatalkan.')); continue; }
        if (!/^\d+$/.test(term)) { console.log(err('Hanya angka, tanpa spasi/simbol.')); continue; }
        filter = { type: 'contains', value: term };
      } else { console.log(err('Pilihan tidak valid.')); continue; }
      if (filter) console.log(ok(`Filter aktif: ${filterLabel(filter)}.`));
      page = 0;
      ({ db, view, list, totalPages } = showTable());
      continue;
    }
    if (act === 'o') {
      const sel = await ask(`Pilih nomor urut [1-${view.length}], [Enter] batal: `);
      if (!sel) continue;
      const picked = view[Number(sel) - 1];
      if (!picked) { console.log(err('Pilihan tidak ada.')); continue; }
      console.log(paint('gray', 'Mengecek ketersediaan nomor ke server...'));
      let avail = null;
      try {
        avail = prov === 'im3' ? await im3.checkNumber(picked.id) : await tri.checkNumber(picked.number);
      } catch { /* biarkan null — lanjut order, server yang memutuskan */ }
      if (avail && avail.available === false) {
        console.log(err(`Nomor ${picked.number} sudah tidak tersedia — dihapus dari database.`));
        db = p.core.loadDb();
        db.numbers = db.numbers.filter((e) => e.number !== picked.number);
        p.core.saveDb(db);
        ({ db, view, list, totalPages } = showTable());
        if (!list.length) return;
        continue;
      }
      console.log(ok(`Nomor ${picked.number} masih tersedia — lanjut order.`));
      const pkgs = await p.core.listPackages();
      const pkg = pkgs.find((x) => x.id === picked.package_id) || pkgs.find((x) => x.id === p.defaultPkg) || pkgs[0];
      const chosen = { id: picked.id, number: picked.number, label: picked.category || p.label };
      if (prov === 'tri') chosen.msisdn = tri.toMsisdn(picked.number);
      await orderFlow(prov, { pkg, chosen });
      return;
    }
    if (act === 'h') {
      const raw = await ask('Nomor urut yang dihapus (boleh banyak, pisah pakai ";", misal 1;3;5) — [Enter] batal: ');
      if (!raw) continue;
      const idxs = [...new Set(raw.split(';').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= view.length))];
      if (!idxs.length) { console.log(err('Tidak ada nomor urut yang valid.')); continue; }
      console.log(`Akan dihapus: ${idxs.map((i) => view[i - 1].number).join(', ')}`);
      const conf = await askChoice('Yakin hapus? (ya/tidak): ', ['ya', 'tidak']);
      if (conf !== 'ya') { console.log(info('Dibatalkan.')); continue; }
      const toDelete = new Set(idxs.map((i) => view[i - 1].number));
      db = p.core.loadDb();
      const before = db.numbers.length;
      db.numbers = db.numbers.filter((e) => !toDelete.has(e.number));
      p.core.saveDb(db);
      console.log(ok(`${before - db.numbers.length} nomor dihapus dari database.`));
      ({ db, view, list, totalPages } = showTable());
      if (!list.length) return;
      continue;
    }
    if (act === 't') {
      await takenMenu(prov);
      ({ db, view, list, totalPages } = showTable());
      if (!list.length) return;
      continue;
    }
    if (act === 'r') {
      console.log(paint('gray', 'Mengecek ulang ketersediaan tiap nomor yang tampil...'));
      for (const e of list) {
        try {
          const r = prov === 'im3' ? await im3.checkNumber(e.id) : await tri.checkNumber(e.number, 2);
          e.available = r ? r.available !== false : null;
          e.checked_at = new Date().toISOString();
        } catch { e.available = null; }
        await sleep(200);
      }
      db = p.core.loadDb();
      for (const e of list) {
        const stored = db.numbers.find((x) => x.number === e.number);
        if (stored) { stored.available = e.available; stored.checked_at = e.checked_at; }
      }
      p.core.saveDb(db);
      console.log(ok('Refresh selesai — nomor yang sudah tidak tersedia ditandai merah dan tidak bisa di-order.'));
      ({ db, view, list, totalPages } = showTable());
      if (!list.length) return;
      continue;
    }
    console.log(err('Pilihan tidak valid. Pakai N / P / O / H / R / F / T / K.'));
  }
}

// ---------------------------------------------------------------- Riwayat Pesanan
async function historyMenu(prov) {
  const p = PROV[prov];
  section(`📋 Riwayat Pesanan — ${p.label}`);
  const load = async () => {
    const orders = readHistory(prov);
    if (!orders.length) return { orders, withStatus: [] };
    console.log(paint('gray', 'Mengecek status bayar tiap order...'));
    const withStatus = [];
    for (const o of orders) {
      const st = await resolveOrderStatus(prov, o);
      withStatus.push({ ...o, _status: st, _expired: isExpiredUnpaid(o, st) });
      await sleep(300);
    }
    return { orders, withStatus };
  };
  const showTable = (withStatus) => {
    if (!withStatus.length) {
      console.log(info('Belum ada order tersimpan. Order yang dibuat lewat menu ini akan tercatat di sini.'));
      return;
    }
    printTable(['No', 'Nomor', 'Paket', 'Total', 'Status', 'Scan'],
      withStatus.map((o, i) => [
        String(i + 1),
        paint('bold', o.order_number || '-'),
        o.package_name || '-',
        rupiah(o.total_price || 0),
        o._status === 3 ? paint('green', 'PAID')
          : o._expired ? paint('red', 'QRIS kedaluwarsa')
          : paint('yellow', statusText(o._status)),
        o.scanned ? paint('green', '✓ Sudah') : paint('gray', '— Belum'),
      ]), [4, 13, 20, 10, 16, 10]);
    console.log(paint('gray', 'Order ID tiap baris bisa dilihat di menu detail (pilih nomor urut).'));
  };
  let { withStatus } = await load();
  if (!withStatus.length) {
    console.log(info('Belum ada order tersimpan di ./out/. Order yang dibuat lewat menu ini akan tercatat di sini.'));
    return;
  }
  showTable(withStatus);
  for (;;) {
    const sel = await ask('\nPilih No. untuk detail, [H] hapus order, [Enter] kembali: ');
    if (sel === '') return;
    if (sel.toLowerCase() === 'h') {
      const raw = await ask('Nomor urut yang dihapus (boleh banyak, pisah ";", misal 1;3) — [Enter] batal: ');
      if (!raw) continue;
      const idxs = [...new Set(raw.split(';').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= withStatus.length))];
      if (!idxs.length) { console.log(err('Tidak ada nomor urut yang valid.')); continue; }
      const targets = idxs.map((i) => withStatus[i - 1]);
      console.log('Akan dihapus (file order + file QR di hasil/):');
      for (const o of targets) console.log(`  • ${o.order_number} — Order ${o.order_id} (${o.package_name})`);
      const conf = await askChoice('Yakin hapus? (ya/tidak): ', ['ya', 'tidak']);
      if (conf !== 'ya') { console.log(info('Dibatalkan.')); continue; }
      for (const o of targets) {
        const removed = deleteOrder(prov, o);
        console.log(ok(`Order ${o.order_id} dihapus (${removed.length} file).`));
      }
      ({ withStatus } = await load());
      if (!withStatus.length) { console.log(info('Riwayat sekarang kosong.')); return; }
      showTable(withStatus);
      continue;
    }
    const o = withStatus[Number(sel) - 1];
    if (!o) { console.log(err('Pilihan tidak ada.')); continue; }
    console.log(`\n${paint('bold', 'Order ID')}   : ${o.order_id}`);
    console.log(`${paint('bold', 'Nomor')}      : ${o.order_number} — ${o.package_name}`);
    console.log(`${paint('bold', 'Total')}      : ${rupiah(o.total_price)} | dibuat ${o.order_date || '-'}`);
    console.log(`${paint('bold', 'Status')}     : ${statusLabel(o._status)}${o._expired ? paint('red', ' (QRIS kedaluwarsa)') : ''}`);
    console.log(`${paint('bold', 'Di-scan')}    : ${o.scanned ? paint('green', `sudah (${o.scanned_at || ''})`) : 'belum'}`);
    console.log(`${paint('bold', 'QR QRIS')}    : ${o.qris_png || '-'}`);
    const act = await askChoice('Aksi: [1] cek status, [2] lanjut polling sampai paid, [3] ambil QR eSIM, [Enter] kembali: ', ['1', '2', '3', '']);
    if (act === '1') {
      const res = await p.core.paycheck(o.order_id);
      console.log(`\nOrder ${res.code}: ${statusLabel(res.status)} (status=${res.status})`);
    } else if (act === '2') {
      await watchOrder(prov, o.order_id, o.order_code, {
        orderNumber: o.order_number, packageName: o.package_name, orderDate: o.order_date,
      });
      ({ withStatus } = await load());
      showTable(withStatus);
    } else if (act === '3') {
      if (o._status !== 3) {
        console.log(warn('Order ini belum dibayar — QR eSIM belum ada.'));
        continue;
      }
      const esim = await fetchEsimFor(prov, o);
      showEsimResult(prov, o, esim, o.order_date);
      markOrderPaid(prov, o.order_id);
      ({ withStatus } = await load());
      showTable(withStatus);
    }
  }
}

// ---------------------------------------------------------------- Ambil QR eSIM
async function esimMenu(prov) {
  const p = PROV[prov];
  section(`📱 Ambil QR eSIM — ${p.label}`);
  const load = async () => {
    const orders = readHistory(prov);
    if (!orders.length) return { paid: [], unpaid: [] };
    console.log(paint('gray', 'Mengecek status bayar tiap order...'));
    const paid = [];
    const unpaid = [];
    for (const o of orders) {
      const st = await resolveOrderStatus(prov, o);
      (st === 3 ? paid : unpaid).push({ ...o, _status: st, _expired: isExpiredUnpaid(o, st) });
      await sleep(300);
    }
    return { paid, unpaid };
  };
  const showLists = (paid, unpaid) => {
    if (paid.length) {
      console.log(paint('bold', 'Sudah dibayar — bisa diambil QR eSIM-nya:'));
      printTable(['No', 'Nomor', 'Paket', 'Order ID', 'Tanggal', 'Scan'],
        paid.map((o, i) => [
          String(i + 1),
          paint('bold', o.order_number || '-'),
          o.package_name || '-',
          String(o.order_id),
          (o.order_date || '').slice(0, 10),
          o.scanned ? paint('green', '✓ Sudah') : paint('gray', '— Belum'),
        ]), [4, 13, 20, 13, 11, 10]);
    } else {
      console.log(warn('Belum ada order yang sudah dibayar.'));
    }
    if (unpaid.length) {
      console.log(paint('gray', '\nBelum bisa diambil QR-nya (tidak bisa dipilih):'));
      for (const o of unpaid) {
        const note = o._expired ? 'QRIS kedaluwarsa' : 'menunggu bayar';
        console.log(paint('gray', `  • ${o.order_number} — ${o.package_name} | Order ${o.order_id} | ${o.order_date || ''} (${note})`));
      }
    }
  };
  let { paid, unpaid } = await load();
  if (!paid.length && !unpaid.length) {
    // Belum ada riwayat: tetap bisa ambil QR pakai kode/ID manual.
    console.log(info('Belum ada order tersimpan di ./out/.'));
    const manual = prov === 'im3'
      ? await ask('Order code (dari hasil order, diawali huruf acak) — [Enter] kembali: ')
      : await ask('Order ID numerik (dari hasil order) — [Enter] kembali: ');
    if (!manual) return;
    const o = prov === 'im3' ? { order_code: manual } : { order_id: manual };
    console.log(info('Mengambil QR eSIM (retry otomatis bila masih In-Progress)...'));
    const esim = await fetchEsimFor(prov, o);
    showEsimResult(prov, { order_id: o.order_id || String(Date.now()), ...o }, esim, null);
    return;
  }
  showLists(paid, unpaid);
  if (!paid.length) return;
  for (;;) {
    const sel = await ask('\nPilih No. untuk ambil QR, [S] tandai sudah di-scan, [Enter] kembali: ');
    if (sel === '') return;
    if (sel.toLowerCase() === 's') {
      const raw = await ask('Nomor urut yang ditandai sudah di-scan (boleh banyak, pisah ";", misal 1;2) — [Enter] batal: ');
      if (!raw) continue;
      const idxs = [...new Set(raw.split(';').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= paid.length))];
      if (!idxs.length) { console.log(err('Tidak ada nomor urut yang valid.')); continue; }
      for (const i of idxs) {
        const o = paid[i - 1];
        if (markOrderScanned(prov, o.order_id)) {
          console.log(ok(`${o.order_number} (Order ${o.order_id}) ditandai sudah di-scan.`));
          o.scanned = true;
        } else console.log(err(`Gagal menandai ${o.order_number} — file order tidak ditemukan.`));
      }
      showLists(paid, unpaid);
      continue;
    }
    const picked = paid[Number(sel) - 1];
    if (!picked) { console.log(err('Pilihan tidak ada.')); continue; }
    console.log(info('Mengambil QR eSIM (retry otomatis bila masih In-Progress)...'));
    const esim = await fetchEsimFor(prov, picked);
    showEsimResult(prov, picked, esim, picked.order_date);
    markOrderPaid(prov, picked.order_id);
    const markIt = await askChoice('Tandai order ini sudah di-scan? (ya/tidak, Enter = tidak): ', ['ya', 'tidak', '']);
    if (markIt === 'ya') {
      if (markOrderScanned(prov, picked.order_id)) {
        console.log(ok('Ditandai sudah di-scan.'));
        picked.scanned = true;
      }
    }
    ({ paid, unpaid } = await load());
    showLists(paid, unpaid);
    if (!paid.length) return;
  }
}

// ---------------------------------------------------------------- main
async function mainMenu() {
  showHeader();
  for (;;) {
    const items = [
      '⚡  Quick Order (otomatis, bisa banyak)',
      '🛒  Manual Order',
      '🎯  Hunt Nomor Cantik',
      '💎  Database Nomor Cantik',
      '📋  Riwayat Pesanan',
      '📱  Ambil QR eSIM (order sudah paid)',
      '🚪  Exit',
    ];
    const choice = await select(items, {
      hint: '↑/↓ pilih  •  Enter konfirmasi  •  atau ketik angka 1-7',
    });
    try {
      if (choice === null || choice === 6) {
        console.log(paint('green', '\nSampai jumpa! 👋'));
        break;
      }
      if (choice === 0) {
        const prov = await pickProvider();
        if (prov) await quickOrder(prov);
      } else if (choice === 1) {
        const prov = await pickProvider();
        if (prov) await orderFlow(prov);
      } else if (choice === 2) {
        const prov = await pickProvider();
        if (prov) await huntMenu(prov);
      } else if (choice === 3) {
        const prov = await pickProvider();
        if (prov) await dbMenu(prov);
      } else if (choice === 4) {
        const prov = await pickProvider();
        if (prov) await historyMenu(prov);
      } else if (choice === 5) {
        const prov = await pickProvider();
        if (prov) await esimMenu(prov);
      }
    } catch (e) {
      // Tampilkan pesan error SELENGKAPNYA (jangan potong baris pertama):
      // body balasan server (alasan 400/429/dsb) ada di baris berikutnya.
      console.log('\n' + err(e && e.message ? e.message : String(e)));
    }
    if (choice !== null && choice !== 6) {
      if (stdinEnded && !lineQueue.length) break;
      await ask(paint('gray', '\nTekan Enter untuk kembali ke menu...'));
      showHeader();
    }
  }
  if (rl) rl.close();
  // stdin dibiarkan mengalir oleh emitKeypressEvents — pause supaya
  // proses benar-benar berhenti setelah keluar dari menu.
  try { process.stdin.pause(); } catch { /* abaikan */ }
}

if (require.main === module) {
  mainMenu().catch((e) => {
    console.error('\n' + err(e && e.message ? e.message : e));
    process.exitCode = 1;
  });
}

module.exports = {
  mainMenu, showHeader, printTable, select, randomName, randomEmail,
  printQR, printQRFromPng, qrLines, brailleLines, qrModulesFromPng,
  saveEsimResult, showEsimResult, expiryDate, parseOrderDate, readHistory,
  verifyEmailOtp,
};
