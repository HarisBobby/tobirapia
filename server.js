// Server Utopia: pemain online, chat, emote, dan duel. Tanpa paket tambahan.
// Jalankan: node server.js   lalu buka http://localhost:8080
// soal.json: pilihan PERTAMA di "o" adalah jawaban benar (diacak otomatis).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), bersih = require('./filter'), { subtitleHandler } = require('./subtitle'), { chatHandler, ownerHandler, flushChat } = require('./chat'), { startTelegram } = require('./telegram') // .288: riwayat chat persisten (chat.js);
const PORT = process.env.PORT || 8080, MAX = 30, ROUNDS = 5;
const TIME = +process.env.ROUND_MS || 10000, PAUSE = +process.env.PAUSE_MS || 2000;
const SOAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'soal.json'), 'utf8'));
const EMO = ['😀', '😂', '😍', '👍', '👋', '😢', '😡', '🎉', '🙏', '❓'];
const OWNER = process.env.OWNER_CODE || crypto.randomBytes(16).toString('hex'); // set lewat env OWNER_CODE di hosting
const DEKOR = ['🐟', '🎐', '🏮', '🪴', '📚', '🐱', '🎍', '🍵', '🎏', '🪭', '🌸']; // dekorasi rumah yang sah
const AFK = +process.env.AFK_MS || 5 * 60000, SESSION = +process.env.SESSION_MS || 60 * 60000, COOL = +process.env.COOLDOWN_MS || 5 * 60000;
/* ---- peringkat duel mingguan: disimpan di board.json, reset tiap minggu ISO ---- */
const BOARD_FILE = process.env.BOARD_FILE || (process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'board.json') : path.join(__dirname, 'board.json')); // .288: ikut DATA_DIR (volume) bila dipasang
let board = { week: '', p: {}, pair: {}, last: [] };
try { board = Object.assign(board, JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'))); } catch (e) {}
const weekKey = () => { const d = new Date(), t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); const y = t.getUTCFullYear(); return y + '-W' + String(Math.ceil(((t - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7)).padStart(2, '0'); };
const ranking = () => Object.values(board.p).sort((a, b) => b.w - a.w || a.l - b.l || a.n.localeCompare(b.n));
function roll() { const k = weekKey(); if (board.week === k) return; if (board.week) board.last = ranking().slice(0, 3).map(({ n, w, l, t }) => ({ n, w, l, t })); board.week = k; board.p = {}; board.pair = {}; }
let saving = null;
const persist = () => { clearTimeout(saving); saving = setTimeout(() => fs.writeFile(BOARD_FILE, JSON.stringify(board), e => e && console.error(e.message)), 2000); };
function rec(win, lose) {
  if (!win.uid || !lose.uid || win.uid === lose.uid) return;
  roll();
  const e = q => board.p[q.uid] || (Object.keys(board.p).length < 2000 ? (board.p[q.uid] = { u: q.uid, n: q.name, w: 0, l: 0 }) : null);
  const a = e(win), b = e(lose); if (!a || !b) return;
  a.w++; a.n = win.name; a.t = win.ti; b.l++; b.n = lose.name; b.t = lose.ti; persist();
}
const players = new Map(), banned = new Map(); let seq = 0;
/* ---- lapor pemain: kalau cukup banyak pemain berbeda melapor, chat terlapor dibisukan sementara ---- */
const REP_WAIT = process.env.REPORT_WAIT_MS ? +process.env.REPORT_WAIT_MS : 60000, REP_N = +process.env.REPORT_MIN || 3, REP_WIN = 10 * 60000, MUTE_MS = [10 * 60000, 30 * 60000, 2 * 60 * 60000];
const reports = new Map(), mutedIp = new Map(), strikes = new Map(); // reports: ip terlapor -> {kunci pelapor: waktu}; mutedIp: ip -> waktu bebas; strikes: ip -> jumlah pembisuan
const muteLeft = p => Math.max(0, (mutedIp.get(p.ip) || 0) - Date.now()); // banned: ip -> waktu boleh masuk lagi

/* ---- AI khusus pemilik: Ngobrol AI pakai Groq (cepat), staf kantor pakai Gemini (tugas panjang).
   Kunci hanya di env server. Kalau sumber utama belum dipasang / gagal, otomatis coba sumber satunya. ---- */
const AI_PROVIDERS = {
  groq: { key: process.env.GROQ_API_KEY || '', model: process.env.AI_MODEL || 'openai/gpt-oss-120b', url: process.env.GROQ_URL || 'https://api.groq.com/openai/v1/chat/completions', env: 'GROQ_API_KEY' },
  gemini: { key: process.env.GEMINI_API_KEY || '', model: process.env.GEMINI_MODEL || 'gemini-2.5-flash', url: process.env.GEMINI_URL || 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', env: 'GEMINI_API_KEY' }
};
// Klien cukup kirim { staff: 'admin' | 'penerjemah' | 'pemeriksa' | 'ngobrol', messages: [...] }
const STAFF_PROVIDER = { admin: 'gemini', konten: 'gemini', penerjemah: 'gemini', kaigo: 'gemini', pemeriksa: 'gemini', bahasa: 'gemini', ngobrol: 'groq', chat: 'groq' };
const aiUse = new Map(); // ip -> {day, n}
async function aiAsk(name, messages, maxTokens) {
  const p = AI_PROVIDERS[name];
  const r = await fetch(p.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + p.key },
    body: JSON.stringify({ model: p.model, messages, temperature: 0.7, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(90000)
  });
  const j = await r.json().catch(() => ({}));
  const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!text) {
    const err = new Error(name + ': ' + ((j.error && j.error.message) || ('HTTP ' + r.status)));
    // .295: status + petunjuk retry diteruskan supaya pemanggil
    // (subtitle-plus) bisa cooldown provider yang kena rate limit
    // alih-alih menghantamnya terus sampai arti kalimat kosong.
    err.status = r.status;
    const ra = parseFloat(r.headers.get('retry-after') || '');
    if (ra > 0) err.retryAfterMs = Math.ceil(ra * 1000);
    throw err;
  }
  return text;
}
function aiHandler(req, res) {
  const cors = { 'Access-Control-Allow-Origin': 'https://harisbobby.github.io', 'Access-Control-Allow-Headers': 'Content-Type, X-Owner', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.headers['x-owner'] !== OWNER) { res.writeHead(403, cors); return res.end(JSON.stringify({ error: 'Kode pemilik salah.' })); }
  const ip = req.socket.remoteAddress || '?', day = new Date().toISOString().slice(0, 10);
  const u = aiUse.get(ip) || { day, n: 0 }; if (u.day !== day) { u.day = day; u.n = 0; }
  if (u.n >= 500) { res.writeHead(429, cors); return res.end(JSON.stringify({ error: 'Batas 500 pesan hari ini tercapai.' })); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
  req.on('end', async () => {
    try {
      const { messages, staff } = JSON.parse(body);
      if (!Array.isArray(messages) || !messages.length) throw new Error('messages kosong');
      const clean = messages.slice(-20)
        .filter(m => m && ['system', 'user', 'assistant'].includes(m.role) && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: m.content.slice(0, 20000) }));
      if (!clean.length) throw new Error('messages kosong');
      const want = STAFF_PROVIDER[String(staff || 'ngobrol').toLowerCase()] || 'groq';
      const order = [want, want === 'groq' ? 'gemini' : 'groq'].filter(n => AI_PROVIDERS[n].key);
      if (!order.length) { res.writeHead(503, cors); return res.end(JSON.stringify({ error: 'Fitur AI belum aktif: ' + AI_PROVIDERS[want].env + ' belum dipasang di server.' })); }
      u.n++; aiUse.set(ip, u);
      const maxTokens = want === 'gemini' ? 2000 : 800; // tugas staf lebih panjang dari ngobrol
      let lastErr = null;
      for (const name of order) {
        try {
          const text = await aiAsk(name, clean, maxTokens);
          res.writeHead(200, cors); return res.end(JSON.stringify({ text, provider: name, left: 500 - u.n }));
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('AI tidak membalas');
    } catch (e) { res.writeHead(502, cors); res.end(JSON.stringify({ error: 'Gagal menghubungi AI: ' + e.message })); }
  });
}

/* ---- Suara AI Google Cloud TTS (khusus pemilik, dibatasi jauh di bawah kuota gratis) ---- */
const TTS_KEY = process.env.GOOGLE_TTS_KEY || '';
const TTS_VOICE = process.env.TTS_VOICE || 'ja-JP-Neural2-B';
const TTS_CAP = 200000; // karakter/bulan, kuota gratis WaveNet/Neural2 ~1 jt
let ttsUse = { month: '', chars: 0 };
const ttsCache = new Map();
function ttsHandler(req, res) {
  const cors = { 'Access-Control-Allow-Origin': 'https://harisbobby.github.io', 'Access-Control-Allow-Headers': 'Content-Type, X-Owner', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.headers['x-owner'] !== OWNER) { res.writeHead(403, cors); return res.end(JSON.stringify({ error: 'Kode pemilik salah.' })); }
  if (!TTS_KEY) { res.writeHead(503, cors); return res.end(JSON.stringify({ error: 'Suara AI belum aktif: GOOGLE_TTS_KEY belum dipasang.' })); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
  req.on('end', async () => {
    try {
      const { text } = JSON.parse(body);
      if (!text || text.length > 1000) throw new Error('teks tidak valid');
      const month = new Date().toISOString().slice(0, 7);
      if (ttsUse.month !== month) ttsUse = { month, chars: 0 };
      const hit = ttsCache.get(text);
      if (hit) { res.writeHead(200, cors); return res.end(JSON.stringify({ audio: hit, cached: true })); }
      if (ttsUse.chars + text.length > TTS_CAP) { res.writeHead(429, cors); return res.end(JSON.stringify({ error: 'Batas suara AI bulan ini tercapai.' })); }
      const r = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize?key=' + encodeURIComponent(TTS_KEY), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { text }, voice: { languageCode: 'ja-JP', name: TTS_VOICE }, audioConfig: { audioEncoding: 'MP3', speakingRate: 0.95 } })
      });
      const j = await r.json();
      if (!j.audioContent) throw new Error((j.error && j.error.message) || 'Google TTS tidak membalas');
      ttsUse.chars += text.length;
      if (ttsCache.size < 300) ttsCache.set(text, j.audioContent);
      res.writeHead(200, cors); res.end(JSON.stringify({ audio: j.audioContent, used: ttsUse.chars, cap: TTS_CAP }));
    } catch (e) { res.writeHead(502, cors); res.end(JSON.stringify({ error: e.message })); }
  });
}

const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === '/ai') return aiHandler(req, res);
  if (req.url.split('?')[0] === '/tts') return ttsHandler(req, res);
  if (req.url.split('?')[0] === '/subtitle' || req.url.split('?')[0] === '/subtitle-plus') return subtitleHandler(req, res, aiAsk, OWNER); // subtitle semua pengguna; arti/furigana AI (subtitle-plus) khusus pemilik
  if (req.url.split('?')[0] === '/chat') return chatHandler(req, res, OWNER);
  if (req.url.split('?')[0] === '/owner-check') return ownerHandler(req, res, OWNER); // gerbang Kantor Staf Tobira
  if (!['/', '/utopia.html'].includes(req.url.split('?')[0])) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(__dirname, 'utopia.html'), (err, data) => {
    if (err) { res.writeHead(500); return res.end('utopia.html tidak ditemukan'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(data);
  });
});

function frame(op, data) {
  const n = data.length, head = n < 126 ? Buffer.from([128 | op, n]) : Buffer.alloc(n < 65536 ? 4 : 10);
  if (n >= 126) {
    head[0] = 128 | op; head[1] = n < 65536 ? 126 : 127;
    if (n < 65536) head.writeUInt16BE(n, 2); else head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, data]);
}
const send = (p, o) => { if (p && !p.sock.destroyed) p.sock.write(frame(1, Buffer.from(JSON.stringify(o)))); };
const others = (p, o) => players.forEach(q => { if (q !== p && q.ready) send(q, o); });
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi ? v : 0;
const num = (v, lo, hi) => Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
const cleanAv = a => { a = a || {}; return { g: int(a.g, 0, 1), sk: int(a.sk, 0, 3), hc: int(a.hc, 0, 7), hs: int(a.hs, 0, 6), oc: int(a.oc, 0, 13), op: int(a.op, 0, 4), ac: int(a.ac, 0, 11), ob: int(a.ob, -1, 7), ex: int(a.ex, 0, 1), bg: int(a.bg, 0, 1), hk: int(a.hk, 0, 7), img: a.img === 'm' || a.img === 'f' ? a.img : '' }; };
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/* ---- duel: server yang pegang kunci jawaban dan skor ---- */
// Bank soal per level (2026-12-11): SOAL[mode] = {all:[...],5:[...],...,1:[...]}.
// lv 0 / tidak dikenal = campuran semua level. Format lama (array) tetap diterima.
function bank(mode, lv) { const b = SOAL[mode]; if (Array.isArray(b)) return b; return (lv && Array.isArray(b[lv]) && b[lv].length) ? b[lv] : b.all; }
const lvOf = v => [1, 2, 3, 4, 5].includes(v) ? v : 0;
function startDuel(a, b, mode, lv) {
  const d = { p: [a, b], list: shuffle(bank(mode, lv)).slice(0, ROUNDS), i: -1, score: [0, 0], timer: null };
  a.duel = b.duel = d;
  d.p.forEach((p, k) => send(p, { t: 'start', mode, lv: lv || 0, opp: d.p[1 - k].name }));
  d.timer = setTimeout(() => next(d), PAUSE);
}
function next(d) {
  if (++d.i >= d.list.length) return finish(d);
  const s = d.list[d.i]; d.o = shuffle(s.o); d.answers = [null, null]; d.winner = -1; d.open = true;
  d.p.forEach(p => send(p, { t: 'q', i: d.i, n: d.list.length, q: s.q, o: d.o, ms: TIME }));
  d.timer = setTimeout(() => close(d), TIME);
}
function answer(p, i, c) {
  const d = p.duel; if (!d || !d.open || i !== d.i) return;
  const k = d.p.indexOf(p); if (d.answers[k] !== null) return;
  d.answers[k] = int(c, 0, 3);
  if (d.o[d.answers[k]] === d.list[d.i].o[0]) { d.winner = k; d.score[k]++; return close(d); }
  if (d.answers.every(v => v !== null)) return close(d);
  send(p, { t: 'wrong', i, c: d.answers[k] });
}
function close(d) {
  d.open = false; clearTimeout(d.timer);
  const right = d.o.indexOf(d.list[d.i].o[0]);
  d.p.forEach((p, k) => send(p, { t: 'res', i: d.i, right, mine: d.answers[k], who: d.winner < 0 ? '' : d.winner === k ? 'me' : 'opp', score: [d.score[k], d.score[1 - k]] }));
  d.timer = setTimeout(() => next(d), PAUSE);
}
function finish(d) {
  clearTimeout(d.timer);
  if (d.score[0] !== d.score[1]) { const w = d.score[0] > d.score[1] ? 0 : 1; rec(d.p[w], d.p[1 - w]); }
  d.p.forEach((p, k) => { p.duel = null; send(p, { t: 'end', score: [d.score[k], d.score[1 - k]] }); });
}
function abort(p) {
  p.offer = null;
  const d = p.duel; if (!d) return;
  const k = d.p.indexOf(p); if (d.i >= 0 && d.score[1 - k] > d.score[k]) rec(d.p[1 - k], p); // keluar saat tertinggal = kalah
  clearTimeout(d.timer);
  d.p.forEach(q => { q.duel = null; if (q !== p) send(q, { t: 'abort', name: p.name }); });
}

/* ---- kuis onsen: 2-5 pemain di ruang onsen, siapa tercepat dan benar dapat poin ---- */
const G_ROOM = '道場', G_MAX = 5, lobby = { mem: [], host: null, run: null };
function gCast(only) {
  const info = p => ({ t: 'gl', max: G_MAX, run: lobby.run ? 1 : 0, me: p.g ? 1 : 0, host: lobby.host === p ? 1 : 0, mem: lobby.mem.map(m => ({ n: m.name, ti: m.ti, h: m === lobby.host ? 1 : 0 })) });
  (only ? [only] : [...players.values()]).forEach(p => { if (p.ready && (p.room === G_ROOM || p.g)) send(p, info(p)); });
}
const gAllIn = r => r.ans && r.pl.every((q, k) => r.gone.has(k) || r.ans[k] !== null);
function gLeave(p) {
  if (!p.g) return; p.g = false;
  const i = lobby.mem.indexOf(p); if (i >= 0) lobby.mem.splice(i, 1);
  if (lobby.host === p) lobby.host = lobby.mem[0] || null;
  const r = lobby.run;
  if (r) {
    const k = r.pl.indexOf(p); if (k >= 0) r.gone.add(k);
    if (r.pl.filter((q, j) => !r.gone.has(j)).length < 2) gEnd(); else if (r.open && gAllIn(r)) gClose();
  }
  gCast(); if (!lobby.mem.includes(p)) gCast(p);
}
function gStart(p, mode, coop, lv) {
  if (lobby.host !== p || lobby.run || lobby.mem.length < 2 || !Object.prototype.hasOwnProperty.call(SOAL, mode)) return;
  if (coop) { const low = lobby.mem.filter(q => q.hp === 0).map(q => q.name); if (low.length) return send(p, { t: 'gz', why: low.join(', ') + ' kehabisan HP. Berendam di Onsen dulu.' }); }
  const pl = lobby.mem.slice(), co = coop ? 1 : 0, r = lobby.run = { pl, co, oMax: pl.length * 3, oHp: pl.length * 3, hp: 3, list: shuffle(bank(mode, lv)).slice(0, co ? 7 : ROUNDS), i: -1, score: pl.map(() => 0), gone: new Set(), timer: null };
  pl.forEach(q => send(q, { t: 'gb', mode, lv: lv || 0, names: pl.map(x => x.name), co, oMax: r.oMax, hp: r.hp }));
  gCast(); r.timer = setTimeout(gNext, PAUSE);
}
function gNext() {
  const r = lobby.run; if (!r) return;
  if (++r.i >= r.list.length || (r.co && (r.oHp <= 0 || r.hp <= 0))) return gEnd();
  const s = r.list[r.i]; r.o = shuffle(s.o); r.ans = r.pl.map(() => null); r.win = -1; r.open = true;
  r.pl.forEach((q, k) => { if (!r.gone.has(k)) send(q, { t: 'gn', i: r.i, n: r.list.length, q: s.q, o: r.o, ms: TIME }); });
  r.timer = setTimeout(gClose, TIME);
}
function gAnswer(p, i, c) {
  const r = lobby.run; if (!r || !r.open || i !== r.i) return;
  const k = r.pl.indexOf(p); if (k < 0 || r.gone.has(k) || r.ans[k] !== null) return;
  r.ans[k] = int(c, 0, 3);
  if (r.co) { if (gAllIn(r)) return gClose(); return send(p, { t: 'gw', i, c: r.ans[k] }); }
  if (r.o[r.ans[k]] === r.list[r.i].o[0]) { r.win = k; r.score[k]++; return gClose(); }
  if (gAllIn(r)) return gClose();
  send(p, { t: 'gw', i, c: r.ans[k] });
}
function gClose() {
  const r = lobby.run; if (!r || !r.open) return; r.open = false; clearTimeout(r.timer);
  const okk = k => r.ans[k] !== null && r.o[r.ans[k]] === r.list[r.i].o[0]; let hits = 0, alive = 0;
  if (r.co) { r.pl.forEach((q, k) => { if (r.gone.has(k)) return; alive++; if (okk(k)) { hits++; r.score[k]++; } }); r.oHp = Math.max(0, r.oHp - hits); if (hits * 2 < alive) r.hp--; }
  const right = r.o.indexOf(r.list[r.i].o[0]), score = r.pl.map((q, k) => ({ n: q.name, s: r.score[k] }));
  r.pl.forEach((q, k) => { if (!r.gone.has(k)) send(q, { t: 'gr', i: r.i, right, mine: r.ans[k], who: r.win < 0 ? '' : r.pl[r.win].name, me: r.win === k ? 1 : 0, score, co: r.co, ok: r.co && okk(k) ? 1 : 0, hits, oHp: r.oHp, hp: r.hp }); });
  r.timer = setTimeout(gNext, PAUSE);
}
function gEnd() {
  const r = lobby.run; if (!r) return; clearTimeout(r.timer); lobby.run = null;
  const rank = r.pl.map((q, k) => ({ n: q.name, s: r.score[k] })).sort((a, b) => b.s - a.s), best = rank[0].s;
  r.pl.forEach((q, k) => { if (!r.gone.has(k)) send(q, { t: 'ge', rank, win: r.co ? (r.oHp <= 0 ? 1 : 0) : (best > 0 && r.score[k] === best ? 1 : 0), cnt: r.pl.length, co: r.co }); });
  gCast();
}

function handle(p, m) {
  if (m.t === 'hello') {
    p.name = bersih(String(m.name || '').slice(0, 12)); if (!p.name || p.name.includes('***')) p.name = 'Pemain'; p.av = cleanAv(m.av);
    const hash = v => crypto.createHash('sha256').update(String(v)).digest();
    const own = typeof m.ow === 'string' && crypto.timingSafeEqual(hash(m.ow), hash(OWNER)); // aman untuk karakter multibyte
    if (!own) p.av.img = ''; // karakter ハリス王 / ヌラ女王 khusus pemilik
    p.hp = m.hp === undefined ? 100 : int(m.hp, 0, 100); p.ti = int(m.ti, 0, 20); // gelar yang dipasang (indeks lencana + 1), hanya hiasan
    p.uid = typeof m.uid === 'string' && /^[0-9a-f]{24}$/.test(m.uid) ? m.uid : '';
    p.pu = p.uid ? crypto.createHash('sha256').update('pu:' + p.uid).digest('hex').slice(0, 10) : ''; // id publik untuk bisukan permanen, bukan uid asli
    p.ready = true; return;
  }
  if (!p.ready) return;
  if (m.t !== 'pos') p.act = Date.now();
  if (m.t === 'pos') { const nx = num(m.x, 0, 1400), ny = num(m.y, 0, 1000); if (m.mv || nx !== p.x || ny !== p.y) p.act = Date.now(); p.x = nx; p.y = ny; p.dr = int(m.dr, 0, 3); p.mv = m.mv ? 1 : 0; p.room = String(m.room || '').slice(0, 12); if (p.g && p.room !== G_ROOM) gLeave(p); }
  else if (m.t === 'ghostA') {
    const h = p.gh; if (!h || h.done || h.id !== String(m.id) || Date.now() > h.until + 1000) return;
    h.done = true; send(p, { t: 'ghostR', ok: h.o[int(m.a, 0, 3)] === h.ans ? 1 : 0, ans: h.ans });
  }
  else if (m.t === 'say') {
    if (Date.now() - p.said < 600) return; p.said = Date.now();
    if (muteLeft(p)) return send(p, { t: 'inf', h: '🔇 Chat dibisukan', why: 'Pesanmu tidak terkirim karena kamu dibisukan sementara setelah dilaporkan pemain lain. Sisa ' + Math.ceil(muteLeft(p) / 60000) + ' menit.' });
    if (EMO.includes(m.e)) others(p, { t: 'msg', m: { id: p.id, name: p.name, e: m.e } });
    else if (typeof m.text === 'string') others(p, { t: 'msg', m: { id: p.id, name: p.name, text: bersih(m.text.slice(0, 80)) } });
  } else if (m.t === 'invite') {
    const q = players.get(m.to);
    if (!q || q === p || !q.ready || !Object.prototype.hasOwnProperty.call(SOAL, m.mode)) return send(p, { t: 'no', why: 'Pemain tidak tersedia.' });
    if (p.duel || q.duel || p.g || q.g) return send(p, { t: 'no', why: q.name + ' sedang duel.' });
    if (Date.now() - p.invited < 3000) return send(p, { t: 'no', why: 'Tunggu sebentar sebelum mengajak lagi.' });
    p.invited = Date.now(); p.offer = { to: q.id, mode: m.mode, lv: lvOf(m.lv), until: Date.now() + 20000 };
    send(q, { t: 'invite', from: p.id, name: p.name, mode: m.mode, lv: p.offer.lv });
  } else if (m.t === 'reply') {
    const a = players.get(m.from);
    if (!a || !a.offer || a.offer.to !== p.id || a.offer.until < Date.now()) return send(p, { t: 'no', why: 'Ajakan sudah tidak berlaku.' });
    const { mode, lv } = a.offer; a.offer = null;
    if (!m.ok) return send(a, { t: 'no', why: p.name + ' menolak ajakanmu.' });
    if (a.duel || p.duel || a.g || p.g) return send(p, { t: 'no', why: 'Salah satu pemain sedang duel.' });
    startDuel(a, p, mode, lv);
  } else if (m.t === 'answer') answer(p, m.i, m.c);
  else if (m.t === 'house') {
    const f = v => Math.max(0, Math.min(1, Number(v) || 0));
    const it = Array.isArray(m.it) ? m.it.slice(0, 40).filter(o => o && DEKOR.includes(o.e)).map(o => ({ e: o.e, x: f(o.x), y: f(o.y) })) : [];
    p.house = { open: m.open ? 1 : 0, it };
  } else if (m.t === 'visit') {
    if (Date.now() - (p.visitAt || 0) < 1000) return; p.visitAt = Date.now();
    const q = players.get(m.id);
    if (!q || q === p || !q.ready) return send(p, { t: 'no', why: 'Pemain tidak tersedia.' });
    if (!q.house || !q.house.open) return send(p, { t: 'no', why: 'Rumah ' + q.name + ' sedang tertutup.' });
    send(p, { t: 'visited', id: q.id, name: q.name, av: q.av, it: q.house.it });
  }
  else if (m.t === 'board') {
    if (Date.now() - (p.boardAt || 0) < 1000) return; p.boardAt = Date.now(); roll();
    const all = ranking(), r = all.findIndex(x => x.u === p.uid);
    send(p, { t: 'board', week: board.week, top: all.slice(0, 10).map(({ n, w, l, t }) => ({ n, w, l, t })), me: r < 0 ? null : { r: r + 1, w: all[r].w, l: all[r].l }, last: board.last });
  }
  else if (m.t === 'report') {
    const q = players.get(m.id), now = Date.now();
    if (!q || q === p || !q.ready) return send(p, { t: 'inf', h: '🚩 Laporan', why: 'Pemain sudah tidak online.' });
    if (now - p.born < REP_WAIT) return send(p, { t: 'inf', h: '🚩 Laporan', why: 'Tunggu satu menit setelah masuk sebelum melapor.' });
    p.reps = (p.reps || []).filter(t => now - t < REP_WIN);
    if (p.reps.length >= 5) return send(p, { t: 'inf', h: '🚩 Laporan', why: 'Terlalu banyak laporan dalam waktu singkat. Coba lagi nanti.' });
    const r = reports.get(q.ip) || new Map(); reports.set(q.ip, r);
    r.forEach((t, k) => { if (now - t > REP_WIN) r.delete(k); });
    const key = p.uid || p.ip; if (key === (q.uid || q.ip) || p.ip === q.ip) return;
    if (r.has(key)) return send(p, { t: 'inf', h: '🚩 Laporan', why: 'Kamu sudah melaporkan ' + q.name + '. Bisukan dia kalau masih mengganggu.' });
    r.set(key, now); p.reps.push(now);
    console.log('[lapor] ' + q.name + ' (' + q.ip + ') dilaporkan oleh ' + p.name + ', alasan ' + int(m.why, 0, 3) + ', total ' + r.size);
    if (r.size >= REP_N && !muteLeft(q)) {
      const k = Math.min(strikes.get(q.ip) || 0, MUTE_MS.length - 1); strikes.set(q.ip, (strikes.get(q.ip) || 0) + 1);
      mutedIp.set(q.ip, now + MUTE_MS[k]); r.clear();
      players.forEach(x => { if (x.ip === q.ip) send(x, { t: 'inf', h: '🔇 Chat dibisukan', why: 'Beberapa pemain melaporkanmu, jadi chatmu dibisukan ' + Math.round(MUTE_MS[k] / 60000) + ' menit. Jaga sopan santun ya.' }); });
    }
    send(p, { t: 'inf', h: '🚩 Laporan terkirim', why: 'Terima kasih. Kalau beberapa pemain melaporkan orang yang sama, chatnya dibisukan sementara. Kamu juga bisa membisukannya sendiri.' });
  }
  else if (m.t === 'gq') { if (p.room === G_ROOM) gCast(p); }
  else if (m.t === 'gj') {
    if (p.room !== G_ROOM || p.duel || p.g) return;
    if (lobby.run) return send(p, { t: 'gz', why: 'Kuis sedang berjalan, tunggu sampai selesai.' });
    if (lobby.mem.length >= G_MAX) return send(p, { t: 'gz', why: 'Dojo penuh (maksimal ' + G_MAX + ' pemain).' });
    p.g = true; lobby.mem.push(p); if (!lobby.host) lobby.host = p; gCast();
  }
  else if (m.t === 'hp') p.hp = m.v === undefined ? 100 : int(m.v, 0, 100);
  else if (m.t === 'gx') gLeave(p);
  else if (m.t === 'gs') gStart(p, m.mode, m.co, lvOf(m.lv));
  else if (m.t === 'gv') gAnswer(p, m.i, m.c);
  else if (m.t === 'quit') abort(p);
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  const ip = String(req.headers['x-forwarded-for'] || sock.remoteAddress).split(',')[0].trim();
  if (req.url !== '/ws' || !key || players.size >= MAX || (banned.get(ip) || 0) > Date.now()) return sock.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const p = { id: 'p' + (++seq), sock, ready: false, said: 0, invited: 0, x: 700, y: 620, dr: 0, mv: 0, room: '', seen: Date.now(), born: Date.now(), act: Date.now(), ip };
  players.set(p.id, p);
  let buf = Buffer.alloc(0), count = 0, since = Date.now();
  const drop = () => { if (!players.delete(p.id)) return; abort(p); gLeave(p); sock.destroy(); };
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]); p.seen = Date.now();
    while (buf.length >= 2) {
      const op = buf[0] & 15; let n = buf[1] & 127, at = 2;
      if (!(buf[0] & 128) || !(buf[1] & 128) || n === 127) return drop();
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      if (n > 4096) return drop();
      if (buf.length < at + 4 + n) return;
      const mask = buf.subarray(at, at + 4), data = Buffer.from(buf.subarray(at + 4, at + 4 + n));
      for (let i = 0; i < n; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(at + 4 + n);
      if (op === 8) return drop();
      if (op === 9) sock.write(frame(10, data));
      if (op !== 1) continue;
      if (Date.now() - since > 1000) { since = Date.now(); count = 0; }
      if (++count > 40) continue;
      try { const m = JSON.parse(data.toString()); if (m) handle(p, m); } catch (e) { console.error(e.message); }
    }
  });
  sock.on('close', drop); sock.on('error', drop);
  send(p, { t: 'welcome', id: p.id });
});

setInterval(() => {
  const list = [...players.values()].filter(p => p.ready);
  list.forEach(p => send(p, { t: 'players', list: list.filter(q => q !== p).map(({ id, name, ti, av, x, y, dr, mv, room, pu }) => ({ id, name, ti, av, x, y, dr, mv, room, pu })) }));
}, 100);
setInterval(() => players.forEach(p => {
  if (Date.now() - p.seen > 60000 || (!p.ready && Date.now() - p.born > 10000)) p.sock.destroy(); // koneksi tanpa hello dibuang else p.sock.write(frame(9, Buffer.alloc(0)));
}), 20000);
// batas waktu online: diam (AFK) dikeluarkan, dan ada batas lama sesi dengan jeda sebelum boleh masuk lagi
function kick(p, why, cool) {
  if (cool) banned.set(p.ip, Date.now() + COOL);
  send(p, { t: 'kick', why });
  p.sock.end(frame(8, Buffer.from([3, 232])));
}
setInterval(() => {
  const now = Date.now();
  mutedIp.forEach((t, ip) => { if (t < now) mutedIp.delete(ip); });
  reports.forEach((r, ip) => { r.forEach((t, k) => { if (now - t > REP_WIN) r.delete(k); }); if (!r.size) reports.delete(ip); });
  banned.forEach((t, ip) => { if (t < now) banned.delete(ip); });
  players.forEach(p => {
    if (!p.ready || p.sock.destroyed) return;
    if (now - p.born > SESSION) kick(p, 'Batas waktu online ' + Math.round(SESSION / 60000) + ' menit tercapai. Kamu bisa masuk lagi dalam ' + Math.round(COOL / 60000) + ' menit.', true);
    else if (now - p.act > AFK) kick(p, 'Kamu dikeluarkan karena diam ' + Math.round(AFK / 60000) + ' menit. Muat ulang halaman untuk masuk lagi.', false);
  });
}, 5000);
/* ---- hantu: muncul berkala. Semua pemain online dapat satu soal; benar = hantu lenyap, salah/telat = koin diambil (klien yang mengurangi). ---- */
// Muncul tiap tengah malam jam dunia (jam 00:00). EPOCH dan DAYMS HARUS sama persis dengan di utopia.html.
// GHOST_DAYS = muncul tiap berapa hari game (default 2; 1 hari game = 12 menit), GHOST_MS=0 mematikan, GHOST_TIME_MS = waktu menjawab (default 15 detik)
const EPOCH = Date.UTC(2026, 11, 1), DAYMS = 12 * 60000, GHOST_DAYS = Math.max(1, +process.env.GHOST_DAYS || 2);
const GHOST_OFF = process.env.GHOST_MS === '0', GHOST_TIME = +process.env.GHOST_TIME_MS || 15000, KINDS = Object.keys(SOAL);
function ghost() {
  const ps = [...players.values()].filter(p => p.ready && !p.sock.destroyed);
  if (ps.length) {
    const id = String(Date.now()), pool = bank(KINDS[crypto.randomInt(KINDS.length)], 0), q = pool[crypto.randomInt(pool.length)];
    ps.forEach(p => { const o = shuffle(q.o); p.gh = { id, o, ans: q.o[0], until: Date.now() + GHOST_TIME, done: false }; send(p, { t: 'ghost', id, ms: GHOST_TIME, q: q.q, o }); });
    setTimeout(() => ps.forEach(p => { if (p.gh && p.gh.id === id && !p.gh.done) { p.gh.done = true; send(p, { t: 'ghostR', ok: 0, ans: p.gh.ans }); } }), GHOST_TIME + 1500);
  }
}
// tengah malam = fase hari 0.75 (jam dunia 00:00 = (fase*24+6) mod 24)
const dayAt = () => { const x = Date.now() - EPOCH; return [Math.floor(x / DAYMS), (x % DAYMS) / DAYMS]; };
let ghostDay = (([n, f]) => f >= 0.75 ? n : -1)(dayAt()); // jika server menyala setelah tengah malam, lewati hari ini
if (!GHOST_OFF) setInterval(() => { const [n, f] = dayAt(); if (f >= 0.75 && n % GHOST_DAYS === 0 && n !== ghostDay) { ghostDay = n; ghost(); } }, 1000);
// .288: simpan riwayat chat sebelum mati (restart/redeploy Northflank = SIGTERM)
let closing = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  if (closing) return; closing = true;
  const paksa = setTimeout(() => process.exit(0), 3000); paksa.unref();
  flushChat().then(() => process.exit(0), () => process.exit(0));
});
server.listen(PORT, () => console.log('Utopia jalan di http://localhost:' + PORT));
// Bot Telegram AI Haris: token dari env TELEGRAM_BOT_TOKEN, AI Groq/Gemini yang sudah ada.
startTelegram(aiAsk, n => !!AI_PROVIDERS[n].key);
