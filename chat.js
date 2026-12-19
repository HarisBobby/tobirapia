// Chat Online + daftar online untuk Nihongo No Tobira (gelembung chat).
// BUILD .304: mention @nama (m.mn [{id,name}] divalidasi server terhadap
// presence: id ada, nama persis nama presence, @nama ada di teks, maks 5,
// bukan diri sendiri; @nama online yang diketik manual juga dikenali),
// reaksi emoji per pesan (act 'react', m.rx {uid:emoji}, satu per orang,
// ketuk emoji sama = batal, daftar putih emoji), stiker chibi (m.st id
// dari daftar putih pose yang sudah ada di aplikasi; teks boleh kosong).
// Semuanya ikut persisten riwayat 24 jam dan divalidasi ulang saat muat.
// BUILD .286: balas mengutip (q), badge resmi (bd: crown pemilik terverifikasi
// server, Top 100 + streak dari papan peringkat Firebase), nama non-pemilik
// tanpa simbol/emoji, pengumuman panel yang hanya pemilik bisa ubah (act
// 'announce'; sejak .288 persisten, lihat di bawah).
// BUILD .288: riwayat pesan 24 jam + pengumuman pemilik + seq persisten ke
// file JSON (CHAT_DATA_FILE / DATA_DIR/chat.json / chat-data.json lokal),
// tulis atomik tmp+rename + debounce, dimuat saat start, pesan >24 jam
// dibuang saat muat/berkala/permintaan. Presence .287 tidak berubah.
// Lanjutan .287 (18 Des 2026 malam, DITAHAN — upload bareng app .287):
// presence lokasi pintu: klien mengirim kode loc (mis. 'N3:kosakata',
// 'UTOPIA', 'LAUNCHER'); server HANYA menerima kode dari daftar putih di
// bawah (bukan teks bebas), menyimpannya di presence, dan menyebarkannya
// lewat daftar online. Klien lama tanpa loc = tanpa lokasi (popup klien
// menampilkan fallback jujur). Tidak ada isi belajar/soal yang dikirim.
// Lanjutan .286 (18 Des 2026 18:15-18:18 JST): kutipan membawa id pemilik
// pesan asli (q.id) untuk notif khusus balasan ke saya di klien; distempel
// server dari pesan aslinya, fallback-nya id klien yang tervalidasi format.
// Transport HTTP polling sederhana di server Tobira yang sudah ada:
// klien POST /chat {act:'ping'|'send'|'del'|'ban', id, name, lv, text, after, target}
//   ping -> catat kehadiran (heartbeat), balas {online, msgs sesudah `after`, seq}
//   send -> simpan pesan (tersaring kata kasar + tautan), balas sama seperti ping
//   del  -> hapus pesan: pemilik (header X-Owner) siapa pun, pengguna pesannya sendiri
//   ban  -> pemilik saja: blokir id (+IP terakhirnya) dan hapus pesan-pesannya
// Riwayat disimpan 24 jam (BUILD .285, permintaan Haris) dan persisten ke
// file JSON (BUILD .288, diperkuat sesudahnya: deteksi volume otomatis +
// fsync + log mode simpan), tapi yang dikirim ke klien saat membuka
// dibatasi 200 pesan terakhir supaya ringan. Kehadiran terbangun lagi dari
// heartbeat berikutnya sesudah restart. Tanpa paket tambahan.
// Wiring di server.js (2 baris):
//   const { chatHandler } = require('./chat');
//   if (req.url.split('?')[0] === '/chat') return chatHandler(req, res, OWNER);
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const bersih = require('./filter');

const ONLINE_MS = 3 * 60 * 1000;      // online = heartbeat < 3 menit
const RETENTION_MS = 24 * 60 * 60 * 1000; // riwayat disimpan sehari
const MAX_MSGS = 5000;                // pagar memori riwayat 24 jam
const SEND_LAST = 200;                // maks pesan dikirim saat klien membuka (after=0)
const SEND_PAGE = 500;                // maks pesan per balasan polling
const MAX_PRESENCE = 3000;            // pagar memori
const MAX_TEXT = 300;
const MAX_QUOTE = 80;                 // cuplikan kutipan balasan
const MAX_ANN = 200;                  // pengumuman panel oleh pemilik
const MAX_MENTION = 5;                // maks mention per pesan
const REACTIONS = new Set(['❤️', '😂', '😮', '😢', '👍', '🙏', '🔥', '🎉']);
const STICKERS = new Set(['sambut', 'trofi', 'selamat', 'semangat', 'menangis',
  'selebrasi', 'jempol', 'senang', 'ngambek', 'tidur', 'ketakutan']);
const SEND_GAP_MS = 1200;             // jeda minimum antar pesan per pengguna
const SEND_PER_MIN = 20;              // batas pesan per menit per pengguna/IP
const BAN_MS = 24 * 60 * 60 * 1000;   // blokir pemilik berlaku 24 jam (di memori)

const presence = new Map(); // id -> {id,name,lv,loc?,at,ip,bd?}
const msgs = [];            // {seq,id,name,lv,text,at}
const banned = new Map();   // 'id:..' / 'ip:..' -> waktu bebas
const sendLog = new Map();  // kunci -> [waktu kirim]
let seq = 0;
let ann = '';                         // pengumuman pemilik (memori saja)
let annAt = 0;
const ownerTry = new Map(); // ip -> [waktu percobaan kode pemilik gagal]

const ID_OK = /^[A-Za-z0-9_-]{6,40}$/;
// tautan promosi disaring: http(s)://, www., dan domain telanjang umum
const LINK = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|id|io|me|link|xyz|site|online|top|click|store|shop|info|biz|co|gg|tv|app|dev)\b(?:\/\S*)?/gi;
function saring(teks) {
  return bersih(String(teks).replace(LINK, '[tautan disaring]')).replace(/\s+/g, ' ').trim();
}
function namaBersih(name) {
  return saring(String(name || '').slice(0, 20)).slice(0, 20);
}
// Nama pengguna biasa tidak boleh pakai simbol/emoji — simbol khusus pemilik
// terverifikasi. Yang boleh: huruf (Latin/kana/kanji/dll), angka, spasi, . _ -
const SIMBOL = /[^\p{L}\p{M}\p{N} ._-]/gu;
function adaSimbol(name) { return /[^\p{L}\p{M}\p{N} ._-]/u.test(String(name || '')); }
function namaTanpaSimbol(name) {
  const t = String(name || '').slice(0, 40).replace(SIMBOL, ' ').replace(/\s+/g, ' ').trim();
  return saring(t).slice(0, 20);
}
// Kode lokasi pintu (.287): daftar putih ketat. Bagian sesudah ':' hanya
// untuk level/Gabungan/Kaigo (seksi dari hash routing app). Apa pun di
// luar daftar (teks bebas, kode karangan, tipe bukan string) -> undefined,
// artinya lokasi tidak diketahui — tidak pernah ditebak server.
const LOC_BASE = new Set(['LAUNCHER', 'N5', 'N4', 'N3', 'N2', 'N1', 'ALL',
  'UTOPIA', 'CERITA', 'GAME', 'KAIWA', 'PETA', 'KAIGO', 'DIALEK']);
const LOC_SEC = new Set(['hari', 'kartu', 'latihan', 'progres', 'huruf',
  'bunpou', 'dasar', 'kanji', 'kosakata', 'baca', 'topik', 'kuis', 'istilah']);
function locBersih(loc) {
  if (typeof loc !== 'string' || loc.length > 24) return undefined;
  const p = loc.split(':');
  if (p.length > 2 || !LOC_BASE.has(p[0])) return undefined;
  if (p.length === 1) return p[0];
  if (!/^(N[1-5]|ALL|KAIGO)$/.test(p[0]) || !LOC_SEC.has(p[1])) return undefined;
  return p[0] + ':' + p[1];
}
// Badge resmi .286. Crown HANYA bila kode pemilik terverifikasi server.
// Top 100 + streak diverifikasi server dari papan peringkat Firebase yang
// sama dengan yang dipakai app (scores/{id}: xp, st), di-cache 60 detik dan
// diperbarui di latar belakang supaya ping tidak menunggu jaringan. Selama
// cache belum pernah terisi (server baru restart / Firebase tak terjangkau),
// dipakai klaim klien yang tersanitasi ketat (rk 1-100, st 0-3650) — klien
// normal menghitungnya dari data papan peringkat yang sama, tapi klien yang
// dimodifikasi bisa memalsukan klaim itu; crown tidak bisa.
const FB_SCORES = 'https://nihongo-no-tobira-default-rtdb.asia-southeast1.firebasedatabase.app/scores.json';
let rankMap = null;        // id -> {rk, st} dari Firebase
let scoresAt = 0, scoresFetching = false, scoresFetchOn = true;
function bangunRank(scores) {
  const arr = Object.keys(scores || {}).map(id => ({ id, xp: +((scores[id] || {}).xp) || 0, st: +((scores[id] || {}).st) || 0 }))
    .sort((a, b) => b.xp - a.xp);
  rankMap = new Map(arr.map((u, i) => [u.id, { rk: u.xp > 0 ? i + 1 : 0, st: u.st }]));
}
function refreshScores() {
  if (!scoresFetchOn || scoresFetching || Date.now() - scoresAt < 60000 || typeof fetch !== 'function') return;
  scoresFetching = true;
  const opt = {};
  try { if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opt.signal = AbortSignal.timeout(4000); } catch (e) {}
  fetch(FB_SCORES, opt).then(r => r.json()).then(j => { bangunRank(j || {}); scoresAt = Date.now(); })
    .catch(() => { scoresAt = Date.now() - 30000; }) // coba lagi ~30 detik lagi
    .then(() => { scoresFetching = false; });
}
function badgeFor(id, claim, own) {
  refreshScores();
  const bd = {};
  if (own) bd.own = 1;
  const c = (claim && typeof claim === 'object') ? claim : {};
  const claimSt = Math.max(0, Math.min(3650, Math.floor(+c.st) || 0));
  let rk = 0, st = 0;
  if (rankMap && rankMap.has(id)) {
    const r = rankMap.get(id);
    rk = r.rk; st = r.st;
  } else if (rankMap) {
    st = claimSt; // belum ada di papan peringkat: tidak ada Top 100, streak lokal saja
  } else {
    const claimRk = Math.floor(+c.rk) || 0;
    rk = claimRk >= 1 && claimRk <= 100 ? claimRk : 0;
    st = claimSt;
  }
  if (rk >= 1 && rk <= 100) bd.top = rk;
  if (st >= 2) bd.st = Math.min(3650, st);
  return Object.keys(bd).length ? bd : undefined;
}
// Kutipan balasan: utamakan pesan asli di server (id/nama/teks tidak bisa
// dikarang klien — q.id distempel dari pemilik pesan asli, untuk notif
// balasan ke saya); bila pesan asal sudah terhapus/lewat retensi, pakai
// cuplikan klien yang disanitasi (nama tanpa simbol, teks tersaring, id
// hanya bila formatnya sah). Pesan lama tanpa q.id tetap kompatibel:
// klien mencocokkan seq kutipan ke pesan yang dikenalnya.
function kutipan(jq) {
  if (!jq || typeof jq !== 'object') return undefined;
  const qseq = Math.floor(+jq.seq) || 0;
  const orig = msgs.find(m => m.seq === qseq);
  if (orig) return { seq: orig.seq, id: orig.id, name: orig.name, text: String(orig.text || (orig.st ? '[Stiker]' : '')).slice(0, MAX_QUOTE) };
  const name = namaTanpaSimbol(jq.name);
  const text = saring(String(jq.text || '').slice(0, MAX_QUOTE));
  if (!name || !text || text === '[tautan disaring]') return undefined;
  const qid = ID_OK.test(String(jq.id || '')) ? String(jq.id) : undefined;
  return { seq: qseq, ...(qid ? { id: qid } : {}), name, text };
}
// Mention .304: klien mengirim mn [{id,name}] pilihan dari daftar @;
// server HANYA menerima yang cocok presence saat ini (id online, nama
// persis nama presence-nya — nama pengguna biasa sudah tanpa simbol,
// nama pemilik apa adanya), @nama benar-benar ada di teks, bukan diri
// sendiri, maks MAX_MENTION. Selain itu @nama orang online yang diketik
// manual di teks juga dikenali (nama terpanjang dulu). Hasil distempel
// server sebagai m.mn supaya notif klien hanya ke yang disebut.
function mentionBersih(jmn, text, selfId) {
  const out = [], seen = new Set();
  const add = (id, name) => {
    if (!id || id === selfId || seen.has(id) || out.length >= MAX_MENTION) return;
    seen.add(id); out.push({ id, name });
  };
  if (Array.isArray(jmn)) {
    for (const x of jmn.slice(0, 20)) {
      if (!x || typeof x !== 'object') continue;
      const id = String(x.id || '');
      if (!ID_OK.test(id)) continue;
      const p = presence.get(id);
      if (!p) continue;                       // tidak online / id karangan
      if (String(x.name || '') !== p.name) continue; // nama harus persis
      if (!String(text).includes('@' + p.name)) continue;
      add(id, p.name);
    }
  }
  const orang = [...presence.values()].sort((a, b) => b.name.length - a.name.length);
  for (const p of orang) {
    if (out.length >= MAX_MENTION) break;
    if (p.id === selfId || seen.has(p.id)) continue;
    const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(^|[\\s(])@' + escRe(p.name) + '(?![\\p{L}\\p{N}])', 'u').test(text)) add(p.id, p.name);
  }
  return out;
}
function pruneMsgs(now) {
  const batas = now - RETENTION_MS;
  let i = 0;
  while (i < msgs.length && msgs[i].at <= batas) i++;
  if (i) msgs.splice(0, i);
  let buang = i;
  while (msgs.length > MAX_MSGS) { msgs.shift(); buang++; }
  return buang;
}
function prune(now) {
  for (const [id, p] of presence) if (now - p.at > ONLINE_MS) presence.delete(id);
  for (const [k, until] of banned) if (until <= now) banned.delete(k);
  return pruneMsgs(now);
}

// ---- Persistensi riwayat + pengumuman (BUILD .288) ----
// Riwayat pesan (24 jam), pengumuman pemilik, dan seq terakhir disimpan ke
// file JSON supaya restart server tidak menghapusnya. Lokasi file:
//   CHAT_DATA_FILE (path file penuh) > DATA_DIR/chat.json > chat-data.json
//   di samping file ini. CHAT_PERSIST=0 mematikan persistensi (memori saja,
//   perilaku lama). Tulis atomik (file tmp + rename) dengan debounce
//   CHAT_SAVE_DEBOUNCE_MS (default 500) supaya kiriman beruntun tidak
//   menulis file tiap pesan; flushChat() memaksa tulis sekarang (dipakai
//   server saat SIGTERM/SIGINT). Gagal tulis (mis. filesystem read-only)
//   hanya dicatat di log — chat tetap jalan dari memori.
// CATATAN HOSTING: di Northflank filesystem container ephemeral; file ini
// hanya awet melewati redeploy bila berada di volume persisten. Urutan
// pilihan lokasi: CHAT_DATA_FILE > DATA_DIR/chat.json > mount volume umum
// yang SUDAH ADA dan bisa ditulis (/data, /var/data, /mnt/data — mount
// volume membuat direktorinya ada; kode TIDAK membuat /data sendiri karena
// itu hanya folder ephemeral biasa) > chat-data.json di samping file ini
// (ephemeral: awet restart proses, HILANG saat redeploy). Mode simpan
// dicatat di log saat start supaya kelihatan apakah sudah persisten.
// Langkah Northflank: service tobirapia -> Volumes -> Add volume (nama
// mis. tobirapia-data, ukuran terkecil cukup), container mount path /data,
// lalu Environment: DATA_DIR=/data, restart/redeploy. Sesudah itu log
// harus berbunyi "mode: env DATA_DIR". board.json server.js ikut DATA_DIR.
// Pengumuman TIDAK kedaluwarsa 24 jam (tetap sampai pemilik mengubah/
// mengosongkannya); yang dibuang >24 jam hanya pesan, saat muat, berkala,
// dan di tiap permintaan (prune lama). Ban/presence tetap di memori saja.
const PERSIST_ON = process.env.CHAT_PERSIST !== '0';
const pathMod = require('path');
function mountVolumeAda() {
  for (const d of ['/data', '/var/data', '/mnt/data']) {
    try {
      if (fs.statSync(d).isDirectory()) { fs.accessSync(d, fs.constants.W_OK); return d; }
    } catch (e) { /* tidak ada / tidak bisa ditulis: coba berikutnya */ }
  }
  return null;
}
const VOLUME_DIR = (!process.env.CHAT_DATA_FILE && !process.env.DATA_DIR) ? mountVolumeAda() : null;
const DATA_FILE = process.env.CHAT_DATA_FILE
  || (process.env.DATA_DIR ? pathMod.join(process.env.DATA_DIR, 'chat.json')
      : VOLUME_DIR ? pathMod.join(VOLUME_DIR, 'chat.json')
      : pathMod.join(__dirname, 'chat-data.json'));
const PERSIST_MODE = process.env.CHAT_DATA_FILE ? 'env CHAT_DATA_FILE'
  : process.env.DATA_DIR ? 'env DATA_DIR'
  : VOLUME_DIR ? 'volume terdeteksi ' + VOLUME_DIR
  : 'ephemeral (di dalam container)';
if (PERSIST_ON) {
  console.log('[chat] simpan riwayat ke ' + DATA_FILE + ' (mode: ' + PERSIST_MODE + ')');
  if (PERSIST_MODE.startsWith('ephemeral')) {
    console.warn('[chat] PERINGATAN: riwayat chat akan HILANG saat redeploy. ' +
      'Pasang volume Northflank di mount path /data lalu set env DATA_DIR=/data.');
  }
}
const SAVE_DEBOUNCE_MS = Math.max(0, +process.env.CHAT_SAVE_DEBOUNCE_MS || 500);
let saveTimer = null, saving = null, saveAgain = false;
function pesanSah(m, now) {
  // File data tidak dipercaya buta: tiap pesan divalidasi + disaring ulang
  // dengan aturan yang sama seperti pesan masuk, yang rusak/kedaluwarsa
  // dibuang. at di masa depan jauh dibuang supaya tidak jadi pesan abadi.
  if (!m || typeof m !== 'object') return null;
  const mseq = Math.floor(+m.seq) || 0, at = +m.at;
  if (mseq <= 0 || !ID_OK.test(String(m.id || ''))) return null;
  if (!Number.isFinite(at) || at <= now - RETENTION_MS || at > now + 60000) return null;
  const name = String(m.name || '').slice(0, 20);
  const text = saring(String(m.text || '').slice(0, MAX_TEXT));
  const st = STICKERS.has(String(m.st || '')) ? String(m.st) : undefined;
  if (!name || (!text && !st) || text === '[tautan disaring]') return null;
  const lv = /^[A-Za-z0-9+ -]{0,8}$/.test(String(m.lv || '')) ? String(m.lv || '') : '';
  const out = { seq: mseq, id: String(m.id), name, lv, text, at, ...(st ? { st } : {}) };
  if (Array.isArray(m.mn)) {
    const mn = [], seenMn = new Set();
    for (const x of m.mn.slice(0, MAX_MENTION)) {
      if (!x || typeof x !== 'object' || !ID_OK.test(String(x.id || '')) || seenMn.has(String(x.id))) continue;
      const mnName = String(x.name || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 20);
      if (!mnName) continue;
      seenMn.add(String(x.id));
      mn.push({ id: String(x.id), name: mnName });
    }
    if (mn.length) out.mn = mn;
  }
  if (m.rx && typeof m.rx === 'object' && !Array.isArray(m.rx)) {
    const rx = {};
    for (const uid of Object.keys(m.rx).slice(0, 200)) {
      if (ID_OK.test(uid) && REACTIONS.has(m.rx[uid])) rx[uid] = m.rx[uid];
    }
    if (Object.keys(rx).length) out.rx = rx;
  }
  if (Number.isFinite(+m.rxAt) && +m.rxAt <= now + 60000) out.rxAt = +m.rxAt;
  if (m.q && typeof m.q === 'object') {
    const qn = namaTanpaSimbol(m.q.name), qt = saring(String(m.q.text || '').slice(0, MAX_QUOTE));
    if (qn && qt && qt !== '[tautan disaring]') {
      out.q = { seq: Math.floor(+m.q.seq) || 0, ...(ID_OK.test(String(m.q.id || '')) ? { id: String(m.q.id) } : {}), name: qn, text: qt };
    }
  }
  if (m.bd && typeof m.bd === 'object') {
    const bd = {};
    if (m.bd.own) bd.own = 1;
    const top = Math.floor(+m.bd.top) || 0, st = Math.floor(+m.bd.st) || 0;
    if (top >= 1 && top <= 100) bd.top = top;
    if (st >= 2) bd.st = Math.min(3650, st);
    if (Object.keys(bd).length) out.bd = bd;
  }
  return out;
}
function loadChat() {
  if (!PERSIST_ON) return;
  let raw, dariBenih = false;
  try { raw = fs.readFileSync(DATA_FILE, 'utf8'); } catch (e) {
    const lama = pathMod.join(__dirname, 'chat-data.json');
    if (lama === DATA_FILE) return; // belum ada file = mulai bersih
    try { raw = fs.readFileSync(lama, 'utf8'); dariBenih = true; } catch (_) { return; }
  }
  try {
    const j = JSON.parse(raw), now = Date.now();
    const sah = new Map();
    for (const m of (Array.isArray(j.msgs) ? j.msgs : [])) {
      const v = pesanSah(m, now);
      if (v) sah.set(v.seq, v);
    }
    const urut = [...sah.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_MSGS);
    msgs.length = 0; msgs.push(...urut);
    seq = Math.max(Math.floor(+j.seq) || 0, urut.length ? urut[urut.length - 1].seq : 0);
    ann = typeof j.ann === 'string' ? saring(j.ann.slice(0, MAX_ANN)).slice(0, MAX_ANN).trim() : '';
    if (ann === '[tautan disaring]') ann = '';
    annAt = Number.isFinite(+j.annAt) ? +j.annAt : 0;
    console.log('[chat] riwayat dimuat: ' + msgs.length + ' pesan, seq ' + seq + ', pengumuman ' + (ann ? 'ada' : 'kosong') + ' (' + DATA_FILE + ')');
    if (dariBenih) { console.log('[chat] riwayat lama dipindah ke ' + DATA_FILE); saveSoon(); }
    else if (Array.isArray(j.msgs) && j.msgs.length !== msgs.length) saveSoon(); // bersihkan file dari yang kedaluwarsa/rusak
  } catch (e) {
    console.error('[chat] file riwayat rusak, mulai bersih: ' + e.message);
  }
}
function doSave() {
  if (!PERSIST_ON) return Promise.resolve();
  if (saving) { saveAgain = true; return saving; }
  const data = JSON.stringify({ v: 1, seq, ann, annAt, msgs, savedAt: Date.now() });
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  saving = (async () => {
    try {
      const dir = pathMod.dirname(DATA_FILE);
      await fs.promises.mkdir(dir, { recursive: true });
      const fh = await fs.promises.open(tmp, 'w');
      try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
      await fs.promises.rename(tmp, DATA_FILE); // atomik di filesystem yang sama
      try { const dh = await fs.promises.open(dir, 'r'); try { await dh.sync(); } finally { await dh.close(); } } catch (_) {}
    } catch (e) {
      console.error('[chat] gagal simpan riwayat ke ' + DATA_FILE + ': ' + e.message);
      try { await fs.promises.unlink(tmp); } catch (_) {}
    } finally {
      saving = null;
      if (saveAgain) { saveAgain = false; doSave(); }
    }
  })();
  return saving;
}
function saveSoon() {
  if (!PERSIST_ON || saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; doSave(); }, SAVE_DEBOUNCE_MS);
  if (saveTimer.unref) saveTimer.unref();
}
async function flushChat() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await doSave();
  while (saving) await saving;
}
loadChat();
const pruneTimer = setInterval(() => { if (pruneMsgs(Date.now())) saveSoon(); }, 10 * 60 * 1000);
if (pruneTimer.unref) pruneTimer.unref();

function onlineList() {
  return [...presence.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 200)
    .map(p => ({ id: p.id, name: p.name, lv: p.lv || '', ...(p.loc ? { loc: p.loc } : {}), ...(p.bd ? { bd: p.bd } : {}) }));
}
function state(after) {
  const a = Number.isFinite(+after) ? +after : 0;
  // after=0 (baru membuka / sinkron penuh): kirim 200 terakhir saja, riwayat
  // 24 jam tetap utuh di server. Polling lanjutan dibatasi per balasan;
  // klien mengejar sisanya di polling berikutnya karena seq tertinggi dikirim.
  const sisa = a > 0 ? msgs.filter(m => m.seq > a) : null;
  let out = sisa ? sisa.slice(0, SEND_PAGE) : msgs.slice(-SEND_LAST);
  if (a > 0) {
    // reaksi berubah di pesan lama (seq <= after) ikut dikirim supaya
    // klien lain melihatnya di polling berikutnya, bukan menunggu
    // sinkron penuh. Dibatasi 20 pesan bereaksi 10 menit terakhir.
    const rxBaru = msgs.filter(m => m.seq <= a && m.rxAt && m.rxAt > Date.now() - 600000).slice(-20);
    if (rxBaru.length) {
      const ada = new Set(out.map(m => m.seq));
      out = out.concat(rxBaru.filter(m => !ada.has(m.seq))).sort((x, y) => x.seq - y.seq);
    }
  }
  const seqKirim = sisa && sisa.length > out.length && out.length ? out[out.length - 1].seq : seq;
  return { ok: true, seq: seqKirim, online: onlineList(), msgs: out, ann };
}
function isOwner(req, owner) {
  const given = req.headers['x-owner'];
  if (!owner || typeof given !== 'string' || !given) return false;
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  return crypto.timingSafeEqual(h(given), h(owner)); // aman untuk karakter multibyte
}
function rateOk(key, now, gap, perMin) {
  const log = (sendLog.get(key) || []).filter(t => now - t < 60000);
  if (gap && log.length && now - log[log.length - 1] < gap) { sendLog.set(key, log); return false; }
  if (log.length >= perMin) { sendLog.set(key, log); return false; }
  log.push(now); sendLog.set(key, log);
  if (sendLog.size > 5000) for (const [k, v] of sendLog) if (!v.length || now - v[v.length - 1] > 60000) sendLog.delete(k);
  return true;
}

function chatHandler(req, res, owner) {
  const cors = {
    'Access-Control-Allow-Origin': 'https://harisbobby.github.io',
    'Access-Control-Allow-Headers': 'Content-Type, X-Owner',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  const send = (code, obj) => { res.writeHead(code, cors); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method !== 'POST') return send(405, { error: 'method' });

  let body = '';
  req.on('data', c => { body += c; if (body.length > 8192) req.destroy(); });
  req.on('end', () => {
    let j;
    try { j = JSON.parse(body || '{}'); } catch (e) { return send(400, { error: 'json' }); }
    const now = Date.now();
    if (prune(now)) saveSoon(); // pesan kedaluwarsa terbuang -> file ikut dibersihkan
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
    const id = String(j.id || '');
    const act = String(j.act || 'ping');
    // Kode pemilik (bila dikirim) diverifikasi server untuk crown/simbol/
    // pengumuman/moderasi. Kode salah dihitung seperti di /owner-check
    // supaya chat tidak jadi jalan menebak kode beruntun.
    const own = isOwner(req, owner);
    const adaKode = typeof req.headers['x-owner'] === 'string' && !!req.headers['x-owner'];
    if (adaKode && !own) {
      const gagal = (ownerTry.get(ip) || []).filter(t => now - t < 60000);
      gagal.push(now); ownerTry.set(ip, gagal);
      if (gagal.length >= 10) return send(429, { error: 'Terlalu banyak percobaan kode pemilik. Tunggu sebentar ya.' });
    } else if (own) ownerTry.delete(ip);

    if (act === 'del' || act === 'ban') {
      if (act === 'ban') {
        if (!own) return send(403, { error: 'Kode pemilik salah.' });
        const target = String(j.target || '');
        if (!ID_OK.test(target)) return send(400, { error: 'target' });
        banned.set('id:' + target, now + BAN_MS);
        const p = presence.get(target);
        if (p && p.ip) banned.set('ip:' + p.ip, now + BAN_MS);
        presence.delete(target);
        for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].id === target) msgs.splice(i, 1);
        saveSoon();
        return send(200, state(j.after));
      }
      // del: pemilik menghapus siapa pun; pengguna hanya pesannya sendiri
      const targetSeq = +j.target;
      const i = msgs.findIndex(m => m.seq === targetSeq);
      if (i < 0) return send(200, state(j.after));
      if (!own && msgs[i].id !== id) return send(403, { error: 'Bukan pesanmu.' });
      msgs.splice(i, 1);
      saveSoon();
      return send(200, state(j.after));
    }

    if (!ID_OK.test(id)) return send(400, { error: 'id' });
    if ((banned.get('id:' + id) || 0) > now || (banned.get('ip:' + ip) || 0) > now) {
      return send(403, { error: 'Kamu sedang diblokir dari chat.' });
    }
    // nama lama yang sudah pakai simbol dibersihkan, bukan ditolak, supaya
    // chat tidak error; hanya pemilik terverifikasi yang boleh pakai simbol.
    let name = own ? namaBersih(j.name) : namaTanpaSimbol(j.name);
    if (!name) {
      if (!String(j.name || '').trim()) return send(400, { error: 'nama' });
      name = 'Pengguna';
    }
    const lv = /^[A-Za-z0-9+ -]{0,8}$/.test(String(j.lv || '')) ? String(j.lv || '') : '';
    const bd = badgeFor(id, j.bd, own);
    const loc = locBersih(j.loc);
    if (presence.has(id) || presence.size < MAX_PRESENCE) {
      presence.set(id, { id, name, lv, at: now, ip, ...(loc ? { loc } : {}), ...(bd ? { bd } : {}) });
    }

    if (act === 'announce') {
      if (!own) return send(403, { error: 'Pengumuman hanya bisa diubah pemilik.' });
      ann = saring(String(j.text || '').slice(0, MAX_ANN)).slice(0, MAX_ANN).trim();
      if (ann === '[tautan disaring]') ann = '';
      annAt = now;
      saveSoon();
      return send(200, state(j.after));
    }

    if (act === 'react') {
      // reaksi emoji .304: satu per orang per pesan; emoji sama = batal,
      // emoji lain = ganti. Hanya emoji daftar putih, pesan harus ada.
      const emoji = String(j.emoji || '');
      if (!REACTIONS.has(emoji)) return send(400, { error: 'Reaksi tidak dikenal.' });
      const target = msgs.find(m => m.seq === +j.target);
      if (!target) return send(200, state(j.after)); // pesan sudah hilang
      if (!rateOk('rx:' + id, now, 300, 60)) return send(429, { error: 'Pelan-pelan ya, jangan kirim terlalu cepat.' });
      if (!target.rx || typeof target.rx !== 'object') target.rx = {};
      if (target.rx[id] === emoji) delete target.rx[id];
      else target.rx[id] = emoji;
      if (!Object.keys(target.rx).length) delete target.rx;
      target.rxAt = now;
      saveSoon();
      return send(200, state(j.after));
    }

    if (act === 'send') {
      const text = saring(String(j.text || '').slice(0, MAX_TEXT));
      const st = STICKERS.has(String(j.st || '')) ? String(j.st) : undefined;
      if ((!text && !st) || text === '[tautan disaring]') return send(400, { error: 'Pesan kosong atau hanya berisi tautan.' });
      // jeda per pengguna; batas per IP lebih longgar (Wi-Fi bersama tidak ikut terkunci)
      if (!rateOk('id:' + id, now, SEND_GAP_MS, SEND_PER_MIN) || !rateOk('ip:' + ip, now, 0, SEND_PER_MIN * 3)) {
        return send(429, { error: 'Pelan-pelan ya, jangan kirim terlalu cepat.' });
      }
      const q = kutipan(j.q);
      const mn = mentionBersih(j.mn, text, id);
      msgs.push({ seq: ++seq, id, name, lv, text, at: now, ...(q ? { q } : {}), ...(bd ? { bd } : {}),
        ...(st ? { st } : {}), ...(mn.length ? { mn } : {}) });
      while (msgs.length > MAX_MSGS) msgs.shift();
      saveSoon();
    } else if (act !== 'ping') {
      return send(400, { error: 'act' });
    }
    return send(200, state(j.after));
  });
}

// Cek kode pemilik saja (gerbang Kantor Staf Tobira, BUILD .285): klien
// mengirim kode lewat header X-Owner, server menjawab ok/tidak tanpa efek
// samping. Percobaan dibatasi per IP supaya tidak bisa ditebak beruntun.
function ownerHandler(req, res, owner) {
  const cors = {
    'Access-Control-Allow-Origin': 'https://harisbobby.github.io',
    'Access-Control-Allow-Headers': 'Content-Type, X-Owner',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  const send = (code, obj) => { res.writeHead(code, cors); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method !== 'POST') return send(405, { error: 'method' });
  req.resume();
  const now = Date.now();
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const gagal = (ownerTry.get(ip) || []).filter(t => now - t < 60000);
  if (gagal.length >= 10) { ownerTry.set(ip, gagal); return send(429, { error: 'Terlalu banyak percobaan. Tunggu sebentar ya.' }); }
  if (isOwner(req, owner)) { ownerTry.delete(ip); return send(200, { ok: true }); }
  gagal.push(now); ownerTry.set(ip, gagal);
  if (ownerTry.size > 5000) for (const [k, v] of ownerTry) if (!v.length || now - v[v.length - 1] > 60000) ownerTry.delete(k);
  return send(403, { error: 'Kode pemilik salah.' });
}

module.exports = { chatHandler, ownerHandler, flushChat, _test: { dataFile: DATA_FILE, persistMode: PERSIST_MODE, flush: flushChat, saring, namaBersih, namaTanpaSimbol, adaSimbol, badgeFor, kutipan, locBersih, mentionBersih, REACTIONS, STICKERS, MAX_MENTION, presence, msgs, banned, prune, pruneMsgs, state, RETENTION_MS, SEND_LAST, MAX_ANN, getAnn: () => ann, setScores(scores) { bangunRank(scores || {}); scoresAt = Date.now(); }, disableScoresFetch() { scoresFetchOn = false; }, reset() { presence.clear(); msgs.length = 0; banned.clear(); sendLog.clear(); ownerTry.clear(); seq = 0; ann = ''; annAt = 0; rankMap = null; scoresAt = 0; if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } } } };
