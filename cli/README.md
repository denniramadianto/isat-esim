# CLI Order eSIM IOH (IM3 + Tri) — `im3-esim.js` + `tri-esim.js` + `run.js`

CLI Node.js **tanpa dependensi** (Node ≥ 18, pakai `fetch` bawaan) untuk order eSIM
prabayar dari `im3shop.ioh.co.id` (IM3) dan `perdana.tri.co.id` (Tri),
dari pilih paket sampai QR eSIM pasca-bayar.
Endpoint IM3 terverifikasi dari HAR 1–4 (15 Nov 2026) — lihat
`../api-endpoints-from-har.md`. Endpoint Tri terverifikasi dari HAR
perdana.tri.co.id + probe live (28 Nov 2026) — lihat
`../../tri-esim/api-endpoints-from-har.md`.

## Arsitektur (2 core + 1 UI)

```
im3-esim.js   CORE ENGINE IM3 — API IM3 + subcommand. Dipakai bot Telegram.
tri-esim.js   CORE ENGINE Tri — API Tri + subcommand. Pola sama seperti IM3.
run.js        UI TERMINAL v2 — menu interaktif (panah ↑/↓ + Enter), tabel,
              riwayat, nama/email random. Satu UI untuk dua provider.
telegram.js   BOT TELEGRAM — memakai core IM3, bukan file UI.
shop.js       BOT TOKO — memakai core IM3, bukan file UI.
runv1.js      UI LAMA (menu 0-9, IM3 saja) — disimpan sebagai arsip.
```

`run.js` hanya tampilan dan input; semua panggilan ke server lewat core
masing-masing provider (`require('./im3-esim.js')` /
`require('./tri-esim.js')`). Logika API tidak diduplikasi. File core
sengaja dijaga stabil supaya bot Telegram bisa memakainya apa adanya.
`telegram.js` juga begitu: tanpa dependensi, Bot API Telegram dipanggil
langsung dengan `fetch` (long polling), token hanya dari env
`TELEGRAM_BOT_TOKEN`. Jalankan: `TELEGRAM_BOT_TOKEN=<token> node telegram.js`.
Perintah bot: `/start /order /hunt /paket /status /esim /cancel`.
Order & QR eSIM hanya di chat privat — kode aktivasi itu rahasia.

## Cara pakai

```bash
cd esim-order-on-tg/cli
node run.js                 # buka menu interaktif — paling gampang
node im3-esim.js            # sama — tanpa argumen langsung buka menu ini
node tri-esim.js            # sama
```

### Menu utama (`run.js` v2)

Header cantik "IOH eSIM" (huruf balok + bingkai garis ganda) di setiap
layar utama. Navigasi pakai **panah ↑/↓ + Enter** (kursor hijau ▶);
ketik angka 1-7 tetap berfungsi sebagai cadangan. Bila input bukan
terminal (pipe/file), menu otomatis jadi tanya nomor.

```
1. ⚡  Quick Order (otomatis, bisa banyak)
2. 🛒  Manual Order
3. 🎯  Hunt Nomor Cantik
4. 💎  Database Nomor Cantik
5. 📋  Riwayat Pesanan
6. 📱  Ambil QR eSIM (order sudah paid)
7. 🚪  Exit
```

Setiap menu 1-6 diawali **Pilih Provider (Tri / IM3) — wajib pilih**,
ditanyakan terus sampai valid. Data banyak (paket, nomor, database,
riwayat) tampil sebagai **tabel kolom rapi**; nomor yang sudah tidak
tersedia / QRIS kedaluwarsa diwarnai **merah**, PAID **hijau**, judul
seksi **kuning**.

- **Quick Order (menu 1):** pilih provider → bulk berapa order
  (default 1, maks 10) → otomatis semua (nomor acak, nama + email
  random, paket default Perdana eSIM 5GB Rp1: IM3 id 4324 / Tri id 14).
  Order NYATA langsung dibuat satu per satu (jeda ~6,5 dtk antar order,
  mengikuti batas server ~1 order / 6 dtk); QRIS tiap order langsung
  tampil di terminal + tersimpan sebagai `out/qris-[tri-]<id>.png`.
  Setelah semua order dibuat, semuanya dipolling bareng tiap 20 dtk
  sampai masing-masing paid / QRIS kedaluwarsa (maks ~10 menit): yang
  paid langsung diambil QR eSIM-nya + tersimpan di `hasil/`, yang
  kedaluwarsa ditutup. Di akhir tampil ringkasan per order dalam tabel.
  **Perhatian: mengetik jumlah di menu ini = konfirmasi membuat order
  nyata — tidak ada konfirmasi kedua.**
- **Manual Order (menu 2):** provider → pilih paket (tabel) → cari nomor:
  1. Manual (ketik digit, min 3) / 2. Auto Nomor Cantik (default Auto,
  hunt berkriteria: jumlah digit, prefix, harus mengandung digit,
  akhiran, jumlah percobaan default 50 — kalau habis tanpa ketemu,
  ulang dari pertanyaan kriteria). Kalau ketemu, tampil tabel hasil:
  **Enter = pilih nomor 1, ketik angka = pilih nomor itu, X = batal,
  S = cari lagi** → konfirmasi nomor → nama (ketik manual / random
  nama Indonesia) → email (ketik manual / random dari nama tanpa spasi
  + `@sir.my.id`) → nomor WA opsional (Enter = kosong) → konfirmasi →
  order QRIS → polling sampai paid → QR eSIM.
  Nomor hasil hunt tidak langsung di-order tanpa ditanya dulu.
  Kalau server menolak nomor (`number already taken` di Tri) atau nomor
  sudah tidak tersedia, CLI minta pilih nomor lain — tidak crash.
- **Hunt Nomor Cantik (menu 3):** provider dulu, lalu metode **harvest**
  (sapuan kata kunci triple/quartet ke database — sama seperti menu 9
  di UI lama). Nomor cantik disapu dari pool dan disimpan ID-nya saja —
  **tanpa order** — ke `db/nomorcantik.json` (IM3) atau
  `db/nomorcantik-tri.json` (Tri), file lokal, di-gitignore. Selama
  harvest tampil `dicek X (unik Y), baru Z`. Bisa jalan sekali
  (masukkan jumlah putaran) atau `loop` terus sampai Ctrl+C.
- **Database Nomor Cantik (menu 4):** provider dulu; tampil **tabel**
  (No, Nomor, Digit, Pola, Status — maks 50 baris). Di dalam ada:
  **[O] Order Nomor dari database** (ketersediaan dicek ulang ke server
  dulu; kalau sudah tidak tersedia, nomor itu dihapus dari database),
  **[H] Hapus nomor dari database** (pilih nomor urut, bisa banyak
  pakai `;`, misal `1;3;5`), **[R] Refresh ketersediaan nomor**
  (cek ulang; yang sudah tidak tersedia diwarnai merah dan tidak bisa
  di-order), **[K] Kembali**.
- **Riwayat Pesanan (menu 5):** provider dulu; **paid + expired digabung
  dalam satu tabel** (dulu menu 7 + 8 terpisah) dengan kolom Status dan
  Scan. Pilih nomor urut untuk detail + aksi (cek status / lanjut
  polling / ambil QR eSIM). **[H] hapus data order** (pilih nomor urut,
  bisa banyak pakai `;`) — menghapus file order di `out/` **dan** file
  QR di `hasil/` (txt + PNG eSIM). Order yang dihapus di sini otomatis
  tidak muncul lagi di menu Ambil QR eSIM.
- **Ambil QR eSIM (menu 6):** provider dulu; daftar diambil dari **data
  pesanan** (`out/order-*.json`) — order yang dihapus di Riwayat tidak
  muncul di sini. **Hanya order yang sudah dibayar (PAID) yang tampil
  sebagai pilihan.** Order yang belum dibayar / QRIS-nya kedaluwarsa
  ditampilkan terpisah dengan keterangan (`menunggu bayar` /
  `QRIS kedaluwarsa`) dan tidak bisa dipilih — order seperti itu memang
  tidak punya QR eSIM. Status bayar dicek ke server per order
  (`paycheck`); begitu order terkonfirmasi PAID, statusnya dicatat di
  `out/order-[tri-]<id>.json` (`payment_status: 3`) supaya tidak dicek
  ulang terus. **[S] tandai sudah di-scan** (pilih nomor urut, bisa
  banyak pakai `;`) — status scan disimpan di file order
  (`scanned: true` + `scanned_at`) dan tampil di kolom Scan tabel.
  Kalau order belum ada di riwayat, tetap bisa ambil QR pakai
  order code manual (IM3) atau Order ID numerik (Tri).
- **Folder `hasil/`:** setiap QR eSIM yang didapat (lewat order, polling,
  menu 6, atau riwayat) otomatis tersimpan di `hasil/` dengan **nama file
  sama** untuk txt dan PNG-nya: `hasil/esim-<order_id>.txt` +
  `hasil/esim-<order_id>.png` (IM3) atau `hasil/esim-tri-<order_id>.txt` +
  `hasil/esim-tri-<order_id>.png` (Tri). Isi txt: nomor, paket, Order ID,
  tanggal order, **berlaku sampai (+45 hari dari order)**, dan activation
  code. Folder ini berisi data sensitif — sudah masuk `.gitignore`,
  jangan di-commit.
- **Kode status `paycheck`:** `2` = menunggu bayar, `3` = PAID,
  `21` = QRIS kedaluwarsa (order tidak dibayar dalam 10 menit).
  Untuk `esim/status` beda arti: `1` = In-Progress, `2` = Success.
- **Enter = ya:** di prompt "Sudah bayar? Lanjut polling... (ya/tidak)",
  tekan Enter saja sudah dihitung `ya`.
- **Nama & email random:** nama diambil dari daftar nama Indonesia
  (misal `Sari Laksmana` → `sarilaksmana@sir.my.id`). **Konfirmasi email
  tidak ditanyakan** — otomatis diisi sama dengan email yang dipakai.
- **QR tampil di terminal:** setelah order dibuat, kode **QRIS tampil
  sebagai gambar QR di terminal** (bukan cuma string raw) — tinggal scan
  pakai aplikasi pembayaran. Setelah paid, **QR eSIM juga tampil di
  terminal** (dari activation code). String raw tetap ditampilkan kecil
  di bawahnya sebagai cadangan (IM3). Render memakai teknik half-block
  (1 karakter = 2 modul vertikal) dengan latar putih + modul hitam,
  dan **border putih (quiet zone) yang besar bila muat di layar**.
  Encoder QR: `qrcode.js` (vendored, MIT,
  kazuhikoarase/qrcode-generator, tanpa `npm install`).
  Terverifikasi: QR hasil render di-decode kembali (jsQR) dan isinya
  sama persis dengan string QRIS / LPA aslinya.
- **QR adaptif — tidak pernah tampil rusak:** lebar QRIS (285 karakter)
  butuh 73 kolom (border besar) / 69 kolom (normal). Bila terminal
  lebih sempit, ukuran diturunkan bertahap: EC level L (modul lebih
  sedikit) → border minimal → **braille** (1 karakter = 2x4 modul,
  QRIS cuma 33 kolom). Bila semua varian tetap tidak muat, QR **tidak
  ditampilkan sama sekali** (QR yang ter-wrap kelihatan seperti QR tapi
  tidak bisa di-scan — itu yang terjadi di Termux 56 kolom sebelum
  perbaikan ini) dan user diarahkan scan file PNG di `./out/` atau
  putar HP ke landscape. Semua varian (termasuk braille) terverifikasi
  bisa di-decode kembali.
- **QRIS Tri dari PNG:** Tri tidak mengembalikan string QRIS mentah
  (`link` kosong di respons create) — QRIS hanya ada sebagai gambar PNG
  (`qr_link`). `run.js` memuat decoder PNG minimal tanpa dependensi
  (zlib bawaan Node) + deteksi grid modul QR (finder + timing pattern)
  untuk menampilkan QRIS Tri di terminal. Terverifikasi pada QRIS probe
  28 Nov 2026 (grid 57 modul, versi 10).

Wizard: pilih provider → pilih paket → cari digit nomor → pilih nomor →
isi nama/email/WA → konfirmasi → order QRIS dibuat → bayar → CLI polling
otomatis sampai paid → QR eSIM + kode aktivasi disimpan.

### Perintah satu-satu (untuk skrip / bot Telegram)

```bash
# IM3
node im3-esim.js packages [--json]
node im3-esim.js numbers --package 4324 [--search 123] [--category reg] [--json]
node im3-esim.js hunt --package 4324 --digits 11 --prefix 0815,0855 \
  [--contains 6666] [--ends 123] [--max-attempts 50] [--json]
node im3-esim.js order --package 4324 --number-id 6556262 \
  --name "Indira" --email "a@b.id" [--phone 08..] --confirm [--json]
node im3-esim.js status --order-id 950002009xxx [--json]
node im3-esim.js esim --order-code "<order_code>" [--json]
node im3-esim.js watch --order-id 950002009xxx --order-code "<order_code>" [--json]
node im3-esim.js harvest [--package 4324] [--rounds 1] [--delay 500]
  [--loop] [--interval-sec 0] [--no-combo] [--random-terms 10] [--json]
node im3-esim.js db [--digits 10,11] [--pattern triple|quartet]
  [--search 111] [--limit 50] [--check] [--json]

# Tri (pola sama; create pakai --msisdn, esim pakai --order-id numerik)
node tri-esim.js packages [--json]
node tri-esim.js numbers --package 14 [--search 4513] [--json]
node tri-esim.js hunt --package 14 --digits 12 --prefix 0896 \
  [--contains 4444] [--ends 123] [--max-attempts 50] [--json]
node tri-esim.js order --package 14 --msisdn 62896... \
  --name "Indira" --email "a@b.id" [--phone 08..] --confirm [--json]
node tri-esim.js status --order-id 720000134xxx [--json]
node tri-esim.js esim --order-id 720000134xxx [--json]
node tri-esim.js watch --order-id 720000134xxx --order-code "<token>" [--email ...] [--json]
node tri-esim.js harvest [--package 14] [--rounds 1] [--delay 500]
  [--loop] [--interval-sec 0] [--no-combo] [--random-terms 10] [--json]
node tri-esim.js db [--digits 12] [--pattern triple|quartet]
  [--search 4444] [--limit 50] [--check] [--json]
```

Flag `--json` mencetak JSON murni — untuk dipakai bot Telegram
(`telegram-store-bot-v1`) sebagai child process / `execFile`.

## Auto hunt nomor cantik

Di Manual Order, pilih mode **[2] Auto Nomor Cantik**.
Atau langsung:

```bash
node im3-esim.js hunt --package 4324 --digits 11 --prefix 0815,0855 --max-attempts 50
node im3-esim.js hunt --package 4324 --contains 1234 --max-attempts 10
node tri-esim.js hunt --package 14 --digits 12 --prefix 0896 --max-attempts 50
```

Kriteria yang bisa digabung: `--digits 10,11,12`, `--prefix 0815,0855`
(nomor harus diawali salah satunya), `--contains <digit>`, `--ends <digit>`.
Satu percobaan IM3 = 1 batch per kategori, diambil paralel (~32 nomor);
satu percobaan Tri = 4 panggilan paralel (~20 nomor, tanpa kategori).
Loop berhenti begitu ketemu; kalau sampai `--max-attempts` tidak ketemu,
CLI melaporkan berapa nomor yang sudah dicek dan menyarankan melonggarkan
kriteria — nomor tidak pernah dibuat tanpa konfirmasi.

Cara kerja (diuji live): prefix dan jumlah digit **difilter client-side
dari batch acak** — search server untuk satu term cepat mengulang nomor
yang sama (pool-nya kecil). Yang dikirim sebagai search server hanya
`--contains` ≥ 3 digit, karena pola tengah seperti itu hampir tidak
muncul di batch acak.

Fakta dari data IM3 (356 nomor di HAR 1–4 + cek live):
- **10 digit: tidak pernah terlihat** (0 dari 356 nomor HAR, 0 dari 94 nomor
  saat hunt live). Opsi `--digits 10` tetap didukung, tapi kemungkinan
  besar akan habis di `--max-attempts` tanpa hasil — pool IM3 saat ini
  isinya 11 digit (~11%) dan 12 digit (~89%).
- Prefix yang ada: `0857` (~42%), `0815` (~35%), `0855` (~13%),
  `0856`, `0858`, `0816`. Prefix `0815` dan `0855` yang kamu sebut
  keduanya tersedia.

Fakta pool Tri (probe 28 Nov 2026): nomor 11 digit dan 12 digit,
prefix `0896/0897/0898/0899`, harga nomor Rp0. Pool Tri saat ini
**tidak punya nomor mengandung `444`/`4444` sama sekali** (cek live) —
kriteria `contains 4444` akan habis di `--max-attempts` dengan 0 nomor
dicek. Harvest 1 putaran (28 Nov 2026) menemukan **282 nomor cantik**
(217× 11 digit, 67× 12 digit; 164 triple, 120 quartet — terbanyak
`888`, `1111`, `9999`).

## Database Nomor Cantik (harvest)

Kriteria: **10/11 digit cukup triple (`xxx`) atau quartet
(`xxxx`); 12 digit minimal quartet** (triple saja tidak cukup).
Sapuan tiap putaran memakai **56 kata kunci**: 10 triple
(`000, 111, ..., 999`) + 36 kombo (`1166, 1122, 1234, 113, ...`)
+ 10 kata kunci acak baru tiap putaran — karena satu pencarian
hanya mengembalikan segelintir nomor, kata kunci yang beda =
sampel nomor yang beda. IM3: tiap kata kunci × 4 kategori = 224
panggilan/putaran. Tri: tiap kata kunci × 3 panggilan paralel =
168 panggilan/putaran. Loop tanpa jeda secara default
(`--interval-sec 0` = langsung gas); isi detik kalau mau jeda
antar putaran, misal `--interval-sec 60`.
Angka `dicek` di layar harvest = **total nomor yang diperiksa,
termasuk yang sudah pernah muncul** (nomor yang sama bisa kembali
di kategori, kata kunci, atau putaran lain — pool-nya kecil dan
muter). Angka `unik` di sebelahnya = nomor **berbeda** yang pernah
terlihat. Yang `baru` = nomor yang baru masuk database.
Sekali jalan:
`node im3-esim.js harvest [--rounds 1] [--delay 500]`, atau jalan
terus: `node im3-esim.js harvest --loop [--interval-sec 300]`
(putaran berulang sampai Ctrl+C, database tersimpan tiap putaran).
Nomor baru dicek ketersediaannya dulu sebelum disimpan. Lihat isi
database: `node im3-esim.js db [--digits 10,11]
[--pattern triple|quartet] [--search 111] [--check]`
(`--check` = validasi ulang ketersediaan; Tri memakai pencarian
`terms=`, IM3 memakai `POST /api/number/status/{id}`).
Dari menu Database, nomor tersimpan bisa langsung di-order
(ketersediaan dicek ulang ke server dulu; kalau sudah tidak tersedia,
nomor itu dihapus dari database). **Catatan jujur dari uji live
15 Nov 2026:** dengan kriteria awal (hanya 10/11 digit), 6 putaran
(240 panggilan, 372 nomor dicek) menghasilkan **0 nomor** — pool
saat ini didominasi nomor 12 digit. Setelah kriteria diperluas
(12 digit minimal quartet), 3 putaran langsung menemukan **5 nomor
quartet 12 digit** (semuanya `4444`). Setelah metode kombo ditambah
(56 kata kunci/putaran), 3 putaran berikutnya **tidak menemukan nomor
baru sama sekali** — pool sedang statis (nomor yang sama muncul terus).
Nomor 10/11 digit bertriple tetap belum muncul; database terisi
terutama dari quartet 12 digit, dan nomor 10/11 digit baru bisa
ketemu kalau pool berputar (nomor baru masuk) — makanya `--loop`
yang jalan terus itu penting. Pool tiap paket bisa berbeda;
default paket 4324 (5GB Rp1) untuk IM3, 14 untuk Tri.

## Batasan API (rate limit) — apakah hunt boleh jalan terus?

Jawaban jujur: **untuk endpoint nomor, tidak ada batas yang teramati** —
259 panggilan API di 4 file HAR semuanya HTTP 200, tanpa satu pun 429,
dan tidak ada header rate-limit di response endpoint nomor. Hunt live
puluhan batch (4 request paralel per percobaan) juga lolos tanpa throttle.
Harvest Tri 28 Nov 2026 (168 panggilan/putaran) juga lolos tanpa 429.

Tapi itu **bukan jaminan tidak ada batas**. Batas bisa diberlakukan
diam-diam di gateway/WAF (balasan 429/403) kalau traffic dianggap abuse,
dan ambang pastinya tidak diketahui dari data yang ada.

Yang **terkonfirmasi ada batasnya** justru endpoint create order:
response-nya membawa header `x-rate-limit-limit: 0.17` +
`x-rate-limit-duration: 1` — kemungkinan ~1 order per ~6 detik
(0,17/detik). Jangan spam create order.

Karena itu CLI ini dibuat defensif:

- **Jeda antar percobaan** (`--delay`, default 800ms). Jangan diisi 0.
- **Maksimal percobaan** (`--max-attempts`, default 50). Loop tidak
  jalan tanpa batas secara default.
- **Kalau kena 429**, hunt menunggu sesuai `Retry-After` (atau 10 detik)
  lalu mencoba lagi; kena 429 tiga kali berturut-turut = berhenti sendiri
  dengan pesan jelas, bukan crash dan bukan gas terus.
- Loop tanpa henti juga **tidak efektif untuk kriteria langka**: pool nomor
  untuk satu pola itu kecil dan berulang — kalau 10 digit atau `7777`
  tidak ada di stok saat ini, muter 1000x pun tetap tidak ada. Lebih baik
  berhenti dan coba lagi lain waktu saat stok berubah.

## Yang diuji langsung

### IM3 (15 Nov 2026, 14:35 WIB)

- `packages` → 9 paket tampil, harga benar (5GB Rp1 s.d. 150GB Rp200.000).
- `numbers --search 1666` → 8 nomor Regular, id benar.
- `status --order-id 950002009xxx` → PAID (status=3), sesuai HAR ke-4.
- `esim --order-code ...` → QR eSIM PNG 250×250 + activation code, sama dengan HAR ke-4.
- `order` tanpa `--confirm` → ditolak, tidak ada order dibuat.
- Uji end-to-end dari nol di Termux (15 Nov 2026, 15:38–15:42 WIB):
  order `950002009xxx`, nomor `0858••••3330`, 5GB Rp1, email `<nama>@sir.my.id`
  → polling `paycheck` status 2 → PAID (status 3) → ambil QR eSIM.
  **Temuan baru:** sesaat setelah paid, `esim/status` mengembalikan
  `{"status":1,"qrCode":"","msg":"In-Progress"}` — QR eSIM belum siap.
  Dicoba lagi ~40 detik kemudian → `status: 2` + QR + activation code.
  Karena itu `esim` dan `watch` sekarang retry otomatis (maks 12x, jeda
  10 detik) saat status 1, dan hanya gagal kalau QR tetap tidak siap.
- `run.js` (v1): menu tampil + daftar paket tampil benar; `node im3-esim.js`
  tanpa argumen membuka menu; nama random → email `@sir.my.id` teruji.
- `hunt --digits 11 --prefix 0815` → ketemu `0815•••••••` (Premium) setelah
  2 percobaan / 64 nomor, dalam ~3 detik.
- `hunt --contains 1234` → 8 nomor ketemu dalam 1 percobaan.
- `hunt --digits 10` → tidak ketemu setelah 94 nomor (sesuai data HAR).
- `hunt --contains 7777` → 0 nomor (pool saat ini tidak punya nomor
  mengandung 7777) — dilaporkan jujur, bukan error.

**Belum diuji end-to-end dari nol** (wizard `run` sampai paid) karena itu membuat
order QRIS nyata. Uji pertama sebaiknya dengan paket 5GB Rp1 dan email sendiri.

### Tri (28 Nov 2026, 19:31 WIB)

- `packages` → 3 paket tampil, harga benar (5GB Rp1, 3GB+50GB Rp35.000,
  7GB+50GB Rp42.000).
- `numbers` → 5 nomor Tri tampil (0896/0897/0898/0899, 11-12 digit).
- `numbers --search 444` / `--search 4444` → kosong (pool saat ini tidak
  punya nomor mengandung 444 — dilaporkan jujur).
- **Probe create (1x, paket 14 Rp1, TIDAK dibayar):** berhasil.
  Respons create terverifikasi: `{date, order_code (token, 32 karakter
  ter-encode), number_price: 0, package_price: 1, delivery_price: 0,
  total_amount: 1, va: "", link: "" (KOSONG — string QRIS mentah tidak
  dikembalikan), qr_link (base64 PNG 256x256), expire: 10}`.
  `order_detail` → Order ID numerik + `payment_status: 2`;
  `paycheck` → `{code, status: 2}` (menunggu bayar). Nomor pertama sempat
  gagal `400 {"code":40011,"message":"number already taken"}` — nomor
  yang baru tampil di daftar bisa sudah diambil orang lain; nomor kedua
  berhasil. **Phone kosong (`""`) DITERIMA** — prompt WA boleh dikosongkan.
  QRIS probe dibiarkan kedaluwarsa (10 menit), tidak dibayar.
- **Decoder QR PNG Tri terverifikasi:** QRIS PNG probe (256x256, palet,
  bit depth 1) di-decode jadi grid QR 57 modul (versi 10) — 3 finder
  pattern + timing pattern cocok — dan tampil sebagai QR di terminal.
- **Harvest Tri 1 putaran:** 168 panggilan, 561 nomor dicek (442 unik),
  **282 nomor cantik baru** masuk `db/nomorcantik-tri.json` (tanpa 429).
  2 nomor dicek ulang live setelahnya — masih tersedia.
- **UI v2 terverifikasi:** `node --check` lolos; menu utama + pilih
  provider + tabel Riwayat/Database/Ambil QR tampil benar (uji pipe);
  navigasi panah ↑/↓ + Enter + ketik angka terverifikasi lewat pty
  (termasuk perbaikan: `rl.close()` membuat stdin pause sehingga proses
  sempat keluar sendiri; sudah diperbaiki dengan `stdin.resume()`);
  tandai sudah di-scan menyimpan `scanned: true` ke file order;
  hapus order menghapus file order + file QR hasil.

## File hasil

Semua tersimpan di `cli/out/`:

| File | Isi |
|---|---|
| `qris-<order>.png` | QR QRIS IM3 untuk dibayar |
| `qris-tri-<order>.png` | QR QRIS Tri untuk dibayar |
| `order-<order>.json` | Ringkasan order IM3 + string QRIS mentah (`qris_raw`) |
| `order-tri-<order>.json` | Ringkasan order Tri (`qris_raw` kosong — QRIS hanya PNG) |
| `esim-*.png` | QR eSIM IM3 (setelah paid) |
| `esim-tri-*.png` | QR eSIM Tri (setelah paid) |

Hasil akhir eSIM (txt + PNG) ada di `cli/hasil/`:
`esim-<order_id>.txt/.png` (IM3), `esim-tri-<order_id>.txt/.png` (Tri).

Database nomor cantik (lokal, di-`.gitignore`, JANGAN di-commit):
`cli/db/nomorcantik.json` (IM3), `cli/db/nomorcantik-tri.json` (Tri).

## Bot toko (jualan publik) — `shop.js`

Bot Telegram terpisah dari `telegram.js` (bot pribadi). Bot toko bisa
diakses semua orang: pembeli order eSIM, bayar QRIS IM3, lalu menebus
QR eSIM pakai coin. Admin mengelola pembeli, saldo coin, dan backup
QR eSIM.

**Model:** 1 coin = 1 QR eSIM siap pakai. Harga coin default **Rp400**
(bisa diubah admin). Pembeli bayar QRIS IM3 (harga paket) + 1 coin
saat menebus. Alur: order → QRIS dibayar → QR eSIM ditahan → tebus
1 coin → QR + kode aktivasi dikirim. Coin kurang → eSIM masuk
riwayat "sudah bayar, belum ditebus", bisa ditebus nanti setelah top up.

**Top up:** bayar MANUAL (transfer / QRIS statis penjual, teksnya diisi
admin di menu admin) → pembeli tekan "Saya Sudah Bayar" → admin
approve → coin masuk. QRIS IM3 tidak bisa dipakai untuk top up
(uangnya masuk ke IM3, bukan ke penjual). Top up pending kedaluwarsa
24 jam bila tidak ada konfirmasi.

**Jalankan:**

```bash
TELEGRAM_BOT_TOKEN=<token bot toko> \
TELEGRAM_ADMIN_IDS=<user ID Telegram kamu> \
[TELEGRAM_ADMIN_USERNAME=<username kamu tanpa @>] \
node shop.js
```

Bot toko harus bot BARU di @BotFather (pisah dari bot pribadi).
User ID Telegram dicek lewat @userinfobot.

**Menu pembeli** (`/start`): ⚡ Quick Order (bulk 1–10 eSIM, QRIS
langsung, nomor/nama/email otomatis, paket default 5GB Rp1), 🛒 Manual
Order (pilih paket, cari nomor manual/hunt, nama/email sendiri),
📋 Riwayat (diterima / sudah bayar belum ditebus + tombol Tebus /
batal-kedaluwarsa), 🪙 Top Up Coin, ❓ Bantuan (tombol chat admin).

**Menu admin** (`/admin`, khusus `TELEGRAM_ADMIN_IDS`): 👥 Pembeli
(daftar, detail, tambah/kurang coin, ban/unban, lihat order), 🪙 Coin
& Top Up (harga coin, approve/tolak top up), 📦 QR eSIM (semua QR +
pemiliknya, kirim ulang), 📊 Statistik (omzet top up, eSIM terkirim,
coin beredar), 💳 Info Bayar Top Up, 📣 Broadcast ke semua pembeli.

**Batas anti-spam:** maks 10 order aktif per pembeli, maks 10 eSIM
per Quick Order. Polling pembayaran jalan di background (tiap 20 detik)
jadi bot tetap responsif walau banyak order dipantau.

**Data toko** (lokal, di-`.gitignore`, JANGAN di-commit):
`cli/db/shop.json` (user, order, topup, config) dan
`cli/db/esim-qr/<order_id>.png` (backup QR eSIM). File ini memuat
kode aktivasi eSIM pembeli — hanya admin yang boleh melihatnya.

**Yang diuji (harness stub, 15 Nov 2026):** 28 skenario lolos —
quick order 2 eSIM → paid → ditahan (coin 0) → top up 5 coin →
approve admin → tebus 1 coin → QR terkirim; daftar QR + pemilik di
menu admin; ubah harga coin; order kedaluwarsa; pembeli ditolak
buka /admin.

## Yang perlu diingat

- **Create order = order QRIS nyata.** Tanpa `--confirm` (atau "ya" di wizard),
  tidak ada yang dibuat. Ganti paket me-reset nomor — urutan wizard sudah
  benar (paket dulu, nomor terakhir).
- Polling `paycheck`: `2` = menunggu bayar, `3` = paid. QRIS berlaku 10 menit;
  `watch` berhenti sendiri kalau kedaluwarsa.
- `order-*.json` memuat string QRIS dan (setelah paid) `activation_code`.
  **Jangan kirim file itu ke orang lain** — siapa pun yang punya
  `activation_code` bisa memasang eSIM nomor itu.
- QR di terminal: CLI ini menyimpan QR sebagai PNG (untuk Telegram / dibuka
  di HP), bukan menggambar QR ASCII di terminal. String QRIS mentah juga
  dicetak di `qris_raw` kalau mau di-render sendiri (IM3; Tri: `qris_raw`
  kosong, QRIS hanya dari PNG).
- **Tri berbeda dari IM3 di:** create pakai `msisdn` string (bukan ID
  nomor); `order_code` di detail = ID numerik; `esim/status` pakai ID
  numerik; tidak ada endpoint status per nomor (cek ketersediaan lewat
  pencarian `terms=` — ketemu = tersedia, tidak ketemu = kemungkinan
  sudah tidak tersedia); `link` QRIS kosong; nomor bisa gagal create
  dengan `40011 number already taken` walau baru tampil di daftar.
