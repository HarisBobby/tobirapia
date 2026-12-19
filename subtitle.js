// Perantara subtitle YouTube untuk 会話の扉 (Kaiwa & Shadowing).
// Browser pengguna tidak bisa mengambil timedtext YouTube langsung (CORS /
// diblokir), jadi server ini yang mengambilkan teks subtitle video yang
// diminta, lalu mengembalikan kalimat berwaktu sebagai JSON.
// Hanya teks subtitle; video tetap diputar pemutar resmi YouTube di aplikasi.
//
// Cara ambil (diperbaiki 18 Des 2026 setelah subtitle tidak pernah muncul):
// 1. Minta daftar track ke innertube /youtubei/v1/player bergantian memakai
//    beberapa klien (ANDROID dulu — terbukti jalan dari server ini; WEB tidak
//    dipakai karena timedtext-nya kini mewajibkan token PO/BotGuard dan
//    menjawab 200 kosong). Satu klien yang menjawab "OK tapi tanpa track"
//    TIDAK langsung disimpulkan video tanpa subtitle: klien berikutnya tetap
//    dicoba, karena dari IP datacenter YouTube kadang menghilangkan daftar
//    caption begitu saja.
// 2. baseUrl track dari klien Android sudah membawa "&fmt=srv3". Parameter
//    fmt harus DIGANTI jadi json3, bukan ditempel di belakang — kalau
//    ditempel, YouTube menghormati fmt pertama (srv3) dan mengembalikan XML,
//    yang dulu membuat JSON.parse meledak ("gagal-ambil"). Kalau jawaban
//    tetap XML / json3 kosong, XML srv3/srv1 di-parse langsung.
// 3. Error jujur: 'no-subtitle' hanya kalau minimal dua klien sepakat video
//    bisa diputar dan tidak ada track (atau satu klien + renderer caption
//    hadir tapi kosong). Selain itu 'ditolak-youtube' — artinya YouTube
//    menolak/membatasi server ini, BUKAN video pasti tanpa subtitle.
//    Jalur lama timedtext?type=list sudah mati (selalu kosong tanpa token
//    PO) dan tidak dipakai lagi sebagai bukti "tanpa subtitle".
'use strict';

const cache = new Map(); // videoId|lang -> {at, data}
const CACHE_MS = 6 * 60 * 60 * 1000, CACHE_MAX = 200;
const hits = new Map(); // ip -> {day, n}
const DAY_CAP = 300; // per IP per hari, jauh di atas kebutuhan latihan
// BUILD .285: pilihan bahasa subtitle + arti Indonesia + furigana.
// Arti/furigana dibuat AI server yang sudah ada (aiAsk dari server.js, kunci
// hanya di env hosting), di-cache per video+bahasa supaya satu video cukup
// diterjemahkan sekali untuk semua pengguna.
const plusCache = new Map(); // videoId|lang -> {at, data}
const PLUS_CACHE_MS = 24 * 60 * 60 * 1000, PLUS_CACHE_MAX = 100;
const plusHits = new Map(); // ip -> {day, n} (hanya pengayaan yang belum ter-cache)
const PLUS_IP_DAY = 60, PLUS_GLOBAL_DAY = 300;
let plusGlobal = { day: '', n: 0 };
const PLUS_MAX_SENT = 900; // kalimat yang diperkaya per video
// BUILD .295 (laporan Haris 19 Des 2026: arti Indonesia cuma muncul di
// awal-awal, sisanya kosong). Terbukti live di QtlOSpxYoaE: 42 kalimat,
// cuma 17 ber-arti, kosong 10-28 dan 32-37, plusDetail "groq: Rate
// limit reached". Sebabnya: 4 worker paralel, tiap chunk mencoba
// gemini lalu groq dengan max_tokens 4000, dan chunk gagal langsung
// dibelah + di-retry tanpa jeda — batas per menit AI (RPM/TPM paket
// gratis) langsung jebol, chunk awal lolos, sisanya 429 semua.
// Perbaikan: 2 worker, chunk + max_tokens lebih kecil, provider yang
// kena 429 di-cooldown sesuai petunjuk retry-nya (bukan dihantam
// terus), chunk rate-limit ditunggu lalu diulang utuh (bukan dibelah),
// hasil parsial disimpan dan permintaan berikutnya MELANJUTKAN yang
// kosong saja (bukan mengulang dari nol), klien auto-retry.
const plusPartialCache = new Map(); // videoId|lang -> {at, sentences}
const PLUS_PARTIAL_MS = 6 * 60 * 60 * 1000;
const providerCooldown = { gemini: 0, groq: 0 }; // epoch ms
const PLUS_DEADLINE_MS = 150000; // batas satu permintaan subtitle-plus
let chunkSeq = 0; // giliran provider awal tiap chunk (beban dibagi)

// Urutan: yang terbukti jalan / bebas token PO dulu.
const CLIENTS = [
  { id: 3, ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14; SM-S731B) gzip',
    client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, osName: 'Android', osVersion: '14', hl: 'ja', gl: 'JP' } },
  { id: 28, ua: 'com.google.android.apps.youtube.vr.oculus/1.62.20 (Linux; U; Android 12L; Quest 3) gzip',
    client: { clientName: 'ANDROID_VR', clientVersion: '1.62.20', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'ja', gl: 'JP' } },
  { id: 7, ua: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebkit/538.1 (KHTML, like Gecko) SamsungBrowser/4.0 TV Safari/538.1',
    client: { clientName: 'TVHTML5', clientVersion: '7.20250205.16.00', hl: 'ja', gl: 'JP' } },
  { id: 56, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    client: { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '1.20241220.01.00', hl: 'ja', gl: 'JP' },
    thirdParty: { embedUrl: 'https://harisbobby.github.io/' } },
  { id: 5, ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X)',
    client: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iOS', osVersion: '18.3.2.22D82', hl: 'ja', gl: 'JP' } },
  { id: 2, ua: 'Mozilla/5.0 (Linux; Android 14; SM-S731B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
    client: { clientName: 'MWEB', clientVersion: '2.20241220.01.00', hl: 'ja', gl: 'JP' } }
];

function normTracks(tracks) {
  if (!Array.isArray(tracks)) return [];
  return tracks.map(t => ({
    lang: String(t.languageCode || t.lang_code || ''),
    kind: String(t.kind || ''), // 'asr' = otomatis, '' = manual
    name: String((t.name && (t.name.simpleText || (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) || t.name || ''),
    baseUrl: String(t.baseUrl || '')
  })).filter(t => t.lang && t.baseUrl);
}
function langBase(lang) { return String(lang || '').toLowerCase().split('-')[0]; }
// Daftar bahasa yang tersedia untuk pilihan di aplikasi (tanpa baseUrl).
function trackList(tracks) {
  const seen = new Set(), out = [];
  for (const t of normTracks(tracks)) {
    const k = langBase(t.lang) + '|' + (t.kind === 'asr' ? 'asr' : 'manual');
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ lang: langBase(t.lang), kind: t.kind === 'asr' ? 'asr' : 'manual', name: t.name });
  }
  const rank = l => (l === 'ja' ? 0 : l === 'id' ? 1 : l === 'en' ? 2 : 3);
  return out.sort((a, b) => rank(a.lang) - rank(b.lang) || (a.kind === b.kind ? 0 : a.kind === 'manual' ? -1 : 1));
}
function pickTrack(tracks, wantLang) {
  const norm = normTracks(tracks);
  if (!norm.length) return null;
  if (wantLang) {
    const w = langBase(wantLang);
    const hit = norm.find(t => langBase(t.lang) === w && t.kind !== 'asr') ||
      norm.find(t => langBase(t.lang) === w);
    if (hit) return hit;
    // bahasa diminta tidak ada: jangan diam-diam mengganti bahasa
    return null;
  }
  // Jepang manual > Jepang otomatis > Indonesia > Inggris > track pertama
  const order = [['ja', ''], ['ja', 'asr'], ['id', ''], ['id', 'asr'], ['en', ''], ['en', 'asr']];
  for (const [lang, kind] of order) {
    const hit = norm.find(t => langBase(t.lang) === lang && t.kind === kind) || norm.find(t => langBase(t.lang) === lang);
    if (hit) return hit;
  }
  return norm[0];
}

function eventsToSentences(events) {
  const raw = [];
  for (const ev of events || []) {
    if (!ev || !Array.isArray(ev.segs) || ev.aAppend) continue; // aAppend = lanjutan rolling ASR
    const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const start = (ev.tStartMs || 0) / 1000;
    const end = start + Math.max(0.4, (ev.dDurationMs || 3000) / 1000);
    raw.push({ start, end, text });
  }
  // Gabung potongan sangat pendek yang berurutan rapat (khas subtitle
  // otomatis) supaya satu kartu = satu kalimat yang enak di-shadowing.
  const out = [];
  for (const s of raw) {
    const prev = out[out.length - 1];
    if (prev && s.start - prev.end < 0.8 && prev.text.length < 42 &&
        !/[。！？.!?]$/.test(prev.text) && (prev.end - prev.start) < 6) {
      prev.text += s.text;
      prev.end = s.end;
    } else out.push({ ...s });
    if (out.length >= 1200) break;
  }
  return out.map(s => ({ start: Math.round(s.start * 100) / 100, end: Math.round(s.end * 100) / 100, text: s.text }));
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// XML timedtext srv3 (<p t="ms" d="ms"><s>kata</s>…</p>) dan srv1
// (<text start="detik" dur="detik">teks</text>) -> bentuk events json3.
function parseSrvXml(xml) {
  const events = [];
  const s = String(xml || '');
  let m;
  const reP = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  while ((m = reP.exec(s))) {
    const t = /\bt="(\d+)"/.exec(m[1]), d = /\bd="(\d+)"/.exec(m[1]);
    if (!t) continue;
    const segs = [];
    const reS = /<s\b[^>]*>([\s\S]*?)<\/s>/g;
    let sm;
    while ((sm = reS.exec(m[2]))) segs.push({ utf8: decodeEntities(sm[1].replace(/<[^>]+>/g, '')) });
    if (!segs.length) segs.push({ utf8: decodeEntities(m[2].replace(/<[^>]+>/g, '')) });
    events.push({ tStartMs: +t[1], dDurationMs: d ? +d[1] : 3000, segs });
  }
  if (events.length) return events;
  const reT = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  while ((m = reT.exec(s))) {
    const st = /\bstart="([\d.]+)"/.exec(m[1]), du = /\bdur="([\d.]+)"/.exec(m[1]);
    if (!st) continue;
    events.push({
      tStartMs: Math.round(parseFloat(st[1]) * 1000),
      dDurationMs: Math.round(parseFloat(du ? du[1] : '3') * 1000),
      segs: [{ utf8: decodeEntities(m[2].replace(/<[^>]+>/g, '')) }]
    });
  }
  return events;
}

// Ganti (bukan tempel) parameter fmt pada baseUrl track.
function withFmt(baseUrl, fmt) {
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('fmt', fmt);
    return u.toString();
  } catch {
    return baseUrl.replace(/([?&])fmt=[^&]*/, '$1fmt=' + fmt) +
      (/[?&]fmt=/.test(baseUrl) ? '' : (baseUrl.includes('?') ? '&' : '?') + 'fmt=' + fmt);
  }
}

// Bukti terkumpul -> error yang jujur. 'no-subtitle' hanya bila cukup yakin.
function classifyOutcome(ev) {
  if (ev.botSignals.length) return 'ditolak-youtube';
  if (ev.okClients >= 2) return 'no-subtitle';
  if (ev.okClients === 1 && ev.sawCaptionsField) return 'no-subtitle';
  return 'ditolak-youtube';
}

async function fetchText(url, opts) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(12000) });
  const text = await r.text();
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return text;
}

async function playerResponse(videoId, c, visitorData) {
  const client = { ...c.client };
  if (visitorData) client.visitorData = visitorData;
  const context = { client };
  if (c.thirdParty) context.thirdParty = c.thirdParty;
  const text = await fetchText('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': c.ua,
      'X-YouTube-Client-Name': String(c.id),
      'X-YouTube-Client-Version': c.client.clientVersion,
      'Origin': 'https://www.youtube.com'
    },
    body: JSON.stringify({ context, videoId, playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } } })
  });
  return JSON.parse(text);
}

// Ambil isi satu track; kembalikan kalimat atau lempar error bila kosong/
// ditolak (200 kosong = tembok token PO) supaya klien berikutnya dicoba.
async function fetchTrackSentences(track, ua) {
  const urls = [withFmt(track.baseUrl, 'json3')];
  if (urls[0] !== track.baseUrl) urls.push(track.baseUrl); // srv3 apa adanya
  let lastErr = null;
  for (const url of urls) {
    try {
      const text = await fetchText(url, { headers: { 'User-Agent': ua } });
      const body = text.trim();
      if (!body) { lastErr = new Error('track kosong (token PO?)'); continue; }
      const events = body.startsWith('{')
        ? (JSON.parse(body).events || [])
        : parseSrvXml(body);
      const sentences = eventsToSentences(events);
      if (sentences.length) return sentences;
      lastErr = new Error('track tanpa kalimat');
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('track gagal');
}

async function getSubtitle(videoId, wantLang) {
  const cacheKey = videoId + '|' + (wantLang ? langBase(wantLang) : 'auto');
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const ev = { okClients: 0, sawCaptionsField: false, botSignals: [], notes: [] };
  let visitorData = '';
  for (const c of CLIENTS) {
    const name = c.client.clientName;
    let j;
    try {
      j = await playerResponse(videoId, c, visitorData);
    } catch (e) {
      ev.notes.push(name + ':' + String(e && e.message || e).slice(0, 40));
      continue;
    }
    if (!visitorData && j && j.responseContext && j.responseContext.visitorData) {
      visitorData = j.responseContext.visitorData;
    }
    const status = j && j.playabilityStatus && j.playabilityStatus.status;
    const reason = String((j && j.playabilityStatus && j.playabilityStatus.reason) || '');
    const renderer = j && j.captions && j.captions.playerCaptionsTracklistRenderer;
    const tracks = renderer && renderer.captionTracks;
    if (renderer) ev.sawCaptionsField = true;

    if (Array.isArray(tracks) && tracks.length) {
      const track = pickTrack(tracks, wantLang);
      if (!track && wantLang) {
        // track ada tapi bahasa yang diminta tidak tersedia di klien ini;
        // klien lain kadang memberi daftar lebih lengkap, jadi lanjut dulu.
        ev.notes.push(name + ':bahasa-' + langBase(wantLang) + '-tidak-ada');
        ev.sawTracks = trackList(tracks);
        continue;
      }
      if (track) {
        try {
          const sentences = await fetchTrackSentences(track, c.ua);
          const out = { lang: langBase(track.lang), kind: track.kind === 'asr' ? 'asr' : 'manual', tracks: trackList(tracks), sentences };
          if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
          cache.set(cacheKey, { at: Date.now(), data: out });
          return out;
        } catch (e) {
          ev.notes.push(name + '-track:' + String(e && e.message || e).slice(0, 40));
          continue; // baseUrl klien lain mungkin tidak kena tembok token
        }
      }
    }
    if (status === 'OK') { ev.okClients++; ev.notes.push(name + ':OK-tanpa-track'); continue; }
    if (status === 'LOGIN_REQUIRED' || /bot|sign in/i.test(reason)) ev.botSignals.push(name);
    ev.notes.push(name + ':' + (status || 'tanpa-status') + (reason ? ' ' + reason.slice(0, 40) : ''));
  }

  if (wantLang && ev.sawTracks && ev.sawTracks.length) {
    return { error: 'bahasa-tidak-ada', tracks: ev.sawTracks, detail: ev.notes.join('; ').slice(0, 200) };
  }
  return { error: classifyOutcome(ev), detail: ev.notes.join('; ').slice(0, 200) };
}

/* ---------- arti Indonesia + furigana (AI server, ter-cache) ---------- */
// Hanya tag ruby/rt yang boleh lolos; teks lain di-escape. Hasil yang teks
// polosnya tidak sama dengan kalimat asli dibuang (furigana tidak mengarang).
function sanitizeRuby(html, original) {
  let s = String(html || '');
  if (!s || s.length > String(original || '').length * 6 + 200) return null;
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = s.replace(/&lt;ruby&gt;/g, '<ruby>').replace(/&lt;\/ruby&gt;/g, '</ruby>')
    .replace(/&lt;rt&gt;/g, '<rt>').replace(/&lt;\/rt&gt;/g, '</rt>');
  const plain = s.replace(/<rt>[\s\S]*?<\/rt>/g, '').replace(/<\/?ruby>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const norm = t => String(t || '').replace(/\s+/g, '');
  if (norm(plain) !== norm(original)) return null;
  if ((s.match(/<ruby>/g) || []).length !== (s.match(/<\/ruby>/g) || []).length) return null;
  if ((s.match(/<rt>/g) || []).length !== (s.match(/<\/rt>/g) || []).length) return null;
  return s;
}
// Parse balasan AI secara toleran. Versi lama all-or-nothing: satu array
// terpotong (max_tokens habis di tengah item, khas chunk 30 kalimat ja
// yang tiap itemnya berisi arti + furigana ruby) membuat SELURUH chunk
// dibuang -> arti kosong semua (kasus video QtlOSpxYoaE, subtitle ja
// otomatis). Sekarang: coba parse utuh dulu (trailing comma dibuang),
// kalau gagal selamatkan objek {...} yang sudah lengkap dari awal array
// (prefix yang terpotong tetap urut, jadi pemetaan per indeks aman untuk
// item yang terselamatkan; sisanya di-retry chunk lebih kecil).
function parseAiArray(text) {
  const s = String(text || '');
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a >= 0 && b > a) {
    try {
      const j = JSON.parse(s.slice(a, b + 1).replace(/,\s*([}\]])/g, '$1'));
      if (Array.isArray(j) && j.length) return j;
    } catch (e) { /* lanjut ke penyelamatan objek */ }
  }
  if (a < 0) return null;
  const out = [];
  let i = a + 1;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (s[i] !== '{') break;
    let depth = 0, inStr = false, esc = false, j = i;
    for (; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { j++; break; } }
    }
    if (depth !== 0) break; // objek terakhir terpotong: berhenti, jangan karang
    try { out.push(JSON.parse(s.slice(i, j).replace(/,\s*}/g, '}'))); }
    catch (e) { break; }
    i = j;
  }
  return out.length ? out : null;
}
// Penanda suara subtitle otomatis, mis. [音楽] [歌声]. Kalimat yang isinya
// cuma penanda diberi arti lokal tanpa AI; penanda di tengah kalimat
// dibuang dari teks yang dikirim ke AI (membingungkan model dan membuat
// furigana tidak cocok), teks tampil tetap asli.
const MARKER_ID = { '音楽': '(musik)', '歌声': '(nyanyian)', '拍手': '(tepuk tangan)', '笑い': '(tawa)', '歓声': '(sorak)' };
function markerOnlyId(text) {
  const t = String(text || '').trim();
  const m = t.match(/^\[([^\]]+)\]$/);
  return m ? (MARKER_ID[m[1]] || '(suara latar)') : null;
}
function cleanForAi(text) {
  return String(text || '').replace(/\[[^\]]{1,12}\]/g, '').replace(/\s+/g, ' ').trim();
}
// Berapa lama harus menunggu menurut error AI (header retry-after yang
// diteruskan server.js, atau pesan "try again in 12.3s" / "retry in 30s").
function retryWaitMs(e) {
  if (e && e.retryAfterMs > 0) return Math.min(e.retryAfterMs, 120000);
  const m = /try again in ([\d.]+)s|retry in ([\d.]+)s|wait ([\d.]+)s/i.exec(String(e && e.message || ''));
  if (m) return Math.min(Math.ceil(parseFloat(m[1] || m[2] || m[3]) * 1000) + 500, 120000);
  return 0;
}
function isRateLimit(e) {
  return !!e && (e.status === 429 || /rate limit|quota|too many requests|resource_exhausted/i.test(String(e.message || '')));
}
async function enrichChunk(chunk, lang, aiAsk, stats) {
  const ja = lang === 'ja';
  const sys = 'Kamu penerjemah subtitle untuk pelajar bahasa Jepang orang Indonesia. ' +
    'Balas HANYA array JSON valid, tanpa markdown, jumlah item sama persis dengan masukan dan urutan sama. ' +
    'Subtitle bisa otomatis (hasil dengar mesin): kalimat mungkin terpotong, tumpang-tindih, atau ada kata salah dengar. ' +
    'Terjemahkan apa adanya sebaik mungkin, jangan menolak, jangan menambah penjelasan, jangan mengarang kelanjutan kalimat. ' +
    (ja
      ? 'Tiap item: {"id":"arti bahasa Indonesia yang natural","f":"kalimat Jepang ASLI persis, ditambah furigana hanya pada kata berkanji dengan format <ruby>漢字<rt>かんじ</rt></ruby>; kana dan tanda baca biarkan apa adanya; jangan mengubah, menambah, atau menghilangkan kata"}.'
      : 'Tiap item: {"id":"arti bahasa Indonesia yang natural"}.');
  const user = 'Terjemahkan ' + chunk.length + ' kalimat subtitle ' +
    (ja ? 'bahasa Jepang' : 'bahasa ' + lang) + ' ini:\n' +
    chunk.map((s, i) => (i + 1) + '. ' + cleanForAi(s.text)).join('\n');
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: user }];
  // max_tokens jangan kegedean: batas token-per-menit paket gratis
  // menghitung yang diminta, 4000 x banyak chunk paralel = langsung 429.
  const maxTokens = ja ? 2200 : 1500;
  const sleep = (stats && stats.sleep) || (ms => new Promise(r => setTimeout(r, ms)));
  const deadline = (stats && stats.deadline) || (Date.now() + PLUS_DEADLINE_MS);
  // Provider awal bergantian antar-chunk supaya beban RPM/TPM terbagi.
  const first = (chunkSeq++ % 2 === 0) ? 'gemini' : 'groq';
  const order = [first, first === 'gemini' ? 'groq' : 'gemini'];
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    let triedAny = false;
    for (const name of order) {
      if (providerCooldown[name] > Date.now()) continue; // lagi di-cooldown
      triedAny = true;
      try {
        const text = await aiAsk(name, messages, maxTokens);
        const arr = parseAiArray(text);
        if (arr && arr.length) return arr.slice(0, chunk.length);
        lastErr = new Error(name + ': balasan bukan array JSON');
      } catch (e) {
        lastErr = e;
        if (isRateLimit(e)) {
          // Hormati petunjuk retry provider; tanpa petunjuk, jeda naik.
          providerCooldown[name] = Date.now() + (retryWaitMs(e) || Math.min(10000 * (attempt + 1), 60000));
        }
      }
    }
    // Semua provider lagi cooldown / baru kena 429: TUNGGU sampai yang
    // paling cepat bebas, jangan membelah chunk (belah = panggilan
    // makin banyak = rate limit makin parah, akar bug .295).
    const now = Date.now();
    const bebas = Math.min(providerCooldown.gemini, providerCooldown.groq);
    if (!triedAny || (isRateLimit(lastErr) && bebas > now)) {
      const wait = Math.min(Math.max(bebas - now, 1000), 65000);
      if (now + wait > deadline) break;
      await sleep(wait);
      continue;
    }
    break; // gagal bukan rate-limit: serahkan ke pemanggil (belah/retry)
  }
  const err = lastErr || new Error('AI tidak membalas');
  if (isRateLimit(err)) err.rateLimited = true;
  throw err;
}
// Satu chunk: terapkan hasil AI; item yang belum terisi (array terpotong /
// item hilang / chunk gagal total) di-retry dengan chunk dibelah dua,
// sampai 1 kalimat. Arti tidak pernah dikarang: yang tetap gagal dibiarkan
// kosong dan dihitung sebagai gagal supaya plusError jujur.
async function enrichGroup(chunk, lang, aiAsk, stats) {
  if (!chunk.length) return;
  let arr = null, rateLimited = false;
  try { arr = await enrichChunk(chunk, lang, aiAsk, stats); }
  catch (e) {
    stats.lastErr = String(e && e.message || e).slice(0, 120);
    rateLimited = !!(e && e.rateLimited);
  }
  const sisa = [];
  chunk.forEach((s, k) => {
    const r = arr && arr[k];
    if (r && typeof r.id === 'string' && r.id.trim()) {
      s.id = r.id.trim().slice(0, 500);
      if (lang === 'ja' && typeof r.f === 'string') {
        const html = sanitizeRuby(r.f, cleanForAi(s.text));
        if (html) {
          s.html = html;
          // penanda suara yang dibuang sebelum AI tetap ditampilkan
          const marks = String(s.text).match(/\[[^\]]{1,12}\]/g);
          if (marks) s.html += ' ' + marks.join(' ');
        }
      }
    }
    // Sisa = belum ber-arti, ATAU (ja) ber-arti tapi furigana belum
    // terpasang padahal ada kanji (.295: furigana hilang di kalimat
    // belakang sama seperti arti, satu akar chunk gagal; yang arti
    // lolos tapi furigananya ditolak sanitize juga di-retry lebih kecil).
    if (!s.id || (lang === 'ja' && !s.html && /[一-鿿]/.test(cleanForAi(s.text)))) sisa.push(s);
  });
  if (!sisa.length) return;
  if (rateLimited) {
    // Sudah ditunggu + diulang di enrichChunk sampai batas waktu;
    // membelah sekarang cuma menambah panggilan ke AI yang lagi
    // membatasi. Sisanya jujur kosong kali ini, dilanjutkan permintaan
    // berikutnya dari cache parsial (klien auto-retry).
    stats.gagal += sisa.filter(s => !s.id).length;
    return;
  }
  if (chunk.length === 1) { if (!chunk[0].id) stats.gagal++; return; }
  // Belah sisa (bukan seluruh chunk) supaya yang sudah terisi tidak diulang.
  // Kalau tidak ada satu pun yang terisi, sisa = chunk penuh: belah dua.
  const mid = Math.ceil(sisa.length / 2);
  if (sisa.length === chunk.length && sisa.length > 1) {
    await enrichGroup(sisa.slice(0, mid), lang, aiAsk, stats);
    await enrichGroup(sisa.slice(mid), lang, aiAsk, stats);
  } else {
    await enrichGroup(sisa, lang, aiAsk, stats);
  }
}
// sentences -> salinan dengan .id (arti Indonesia) dan .html (furigana, ja saja)
// opts.seed: hasil parsial sebelumnya (kalimat yang sudah ber-arti tidak
// dikirim ke AI lagi, hanya yang kosong yang dilanjutkan).
// opts.deadlineMs / opts.sleep: untuk batas waktu + tes.
async function enrichSentences(sentences, lang, aiAsk, opts) {
  opts = opts || {};
  const out = sentences.map((s, i) => {
    const seed = opts.seed && opts.seed[i] && opts.seed[i].text === s.text ? opts.seed[i] : null;
    return { ...s, id: seed ? seed.id || null : null, html: seed ? seed.html || null : null };
  });
  if (lang === 'id') { out.forEach(s => { s.id = s.text; }); return { sentences: out, plusOk: true }; }
  if (!aiAsk) return { sentences: out, plusOk: false, plusError: 'ai-belum-aktif' };
  const target = out.slice(0, PLUS_MAX_SENT);
  // Kalimat penanda-saja ([音楽] dll) diisi lokal, tidak usah ke AI.
  const perluAi = [];
  for (const s of target) {
    // Sudah terisi dari seed parsial: lewati, kecuali furigananya
    // belum terpasang padahal ada kanji (.295).
    if (s.id && !(lang === 'ja' && !s.html && /[一-鿿]/.test(cleanForAi(s.text)))) continue;
    if (s.id) { perluAi.push(s); continue; }
    const mk = lang === 'ja' ? markerOnlyId(s.text) : null;
    if (mk) s.id = mk; else if (cleanForAi(s.text)) perluAi.push(s);
    else s.id = s.text;
  }
  // Chunk kecil: ja 8 kalimat / maks ~200 karakter (tiap item ja berisi
  // arti + furigana ruby, output 3-4x input; chunk 30 lama gampang
  // terpotong max_tokens apalagi model reasoning ikut memakan kuota;
  // chunk lebih kecil juga lebih ringan ke batas token-per-menit).
  const maxSent = lang === 'ja' ? 8 : 12, maxChar = lang === 'ja' ? 200 : 500;
  const chunks = [];
  let cur = [], curChar = 0;
  for (const s of perluAi) {
    const n = cleanForAi(s.text).length;
    if (cur.length && (cur.length >= maxSent || curChar + n > maxChar)) { chunks.push(cur); cur = []; curChar = 0; }
    cur.push(s); curChar += n;
  }
  if (cur.length) chunks.push(cur);
  const stats = {
    gagal: 0, lastErr: '',
    deadline: Date.now() + (opts.deadlineMs || PLUS_DEADLINE_MS),
    sleep: opts.sleep
  };
  let next = 0;
  async function worker() {
    while (next < chunks.length) await enrichGroup(chunks[next++], lang, aiAsk, stats);
  }
  // 2 worker saja (.295): 4 paralel langsung menjebol batas per menit
  // AI paket gratis, chunk awal lolos sisanya 429 -> arti kosong.
  await Promise.all([worker(), worker()]);
  const terisi = target.filter(s => s.id).length;
  const plusOk = stats.gagal === 0 && terisi === target.length && out.length <= PLUS_MAX_SENT;
  const res = {
    sentences: out, plusOk,
    plusPartial: terisi > 0 && !plusOk,
    terisi, gagal: stats.gagal
  };
  if (stats.gagal > 0) {
    // 'ai-gagal' bila tidak ada satu pun kalimat AI yang terisi (kalimat
    // penanda lokal seperti [音楽] tidak dihitung sebagai keberhasilan AI)
    res.plusError = perluAi.length && perluAi.every(s => !s.id) && !target.some(s => s.id && !perluAi.includes(s))
      ? 'ai-gagal' : 'ai-gagal-sebagian';
    if (stats.lastErr) res.plusDetail = stats.lastErr;
  }
  return res;
}
async function getSubtitlePlus(videoId, wantLang, aiAsk, ip) {
  const base = await getSubtitle(videoId, wantLang);
  if (base.error) return base;
  const key = videoId + '|' + base.lang;
  const hit = plusCache.get(key);
  if (hit && Date.now() - hit.at < PLUS_CACHE_MS) return hit.data;
  // Hasil parsial sebelumnya (.295): dilanjutkan, yang sudah ber-arti
  // tidak dikirim ke AI lagi. Melanjutkan tidak memakan kuota harian
  // lagi (kuota sudah dibayar permintaan pertama).
  const partial = plusPartialCache.get(key);
  const seed = partial && Date.now() - partial.at < PLUS_PARTIAL_MS &&
    partial.sentences.length === base.sentences.length ? partial.sentences : null;
  if (base.lang !== 'id' && !seed) {
    const day = new Date().toISOString().slice(0, 10);
    if (plusGlobal.day !== day) plusGlobal = { day, n: 0 };
    const u = plusHits.get(ip) || { day, n: 0 }; if (u.day !== day) { u.day = day; u.n = 0; }
    if (u.n >= PLUS_IP_DAY || plusGlobal.n >= PLUS_GLOBAL_DAY) {
      return { ...base, sentences: base.sentences.map(s => ({ ...s, id: null, html: null })), plusOk: false, plusError: 'batas-harian' };
    }
    u.n++; plusHits.set(ip, u); plusGlobal.n++;
  }
  const enriched = await enrichSentences(base.sentences, base.lang, aiAsk, { seed });
  const out = { lang: base.lang, kind: base.kind, tracks: base.tracks, sentences: enriched.sentences, plusOk: enriched.plusOk, plusPartial: !!enriched.plusPartial };
  if (enriched.plusError) out.plusError = enriched.plusError;
  if (enriched.plusDetail) out.plusDetail = enriched.plusDetail;
  // Hasil lengkap di-cache 24 jam. Hasil parsial disimpan terpisah
  // (.295) BUKAN untuk disajikan apa adanya, tapi sebagai seed:
  // permintaan berikutnya hanya menerjemahkan kalimat yang masih
  // kosong. (Dulu parsial ikut cache 24 jam dan kalimat kosong
  // terkunci seharian; lalu tidak di-cache sama sekali sehingga tiap
  // percobaan mengulang dari nol dan kena rate limit lagi di awal.)
  if (enriched.plusOk) {
    if (plusCache.size >= PLUS_CACHE_MAX) plusCache.delete(plusCache.keys().next().value);
    plusCache.set(key, { at: Date.now(), data: out });
    plusPartialCache.delete(key);
  } else if (enriched.terisi > 0) {
    if (plusPartialCache.size >= PLUS_CACHE_MAX) plusPartialCache.delete(plusPartialCache.keys().next().value);
    plusPartialCache.set(key, { at: Date.now(), sentences: enriched.sentences });
  }
  if (!enriched.plusOk && enriched.plusError === 'ai-gagal' && base.lang !== 'id' && !seed) {
    // Gagal total: kuota harian dikembalikan, pengguna tidak dihukum
    // untuk kegagalan AI/server.
    const u = plusHits.get(ip);
    if (u && u.n > 0) u.n--;
    if (plusGlobal.n > 0) plusGlobal.n--;
  }
  return out;
}

// GET  /subtitle?v=VIDEOID[&lang=ja|id|en]        -> kalimat + daftar bahasa (semua pengguna)
// POST /subtitle-plus {v, lang} + header X-Owner  -> + arti Indonesia/furigana AI,
//   KHUSUS PEMILIK (keputusan Haris 19 Des 2026): selain pemilik ditolak
//   403 tanpa memanggil AI. Pola sama dengan /ai: X-Owner vs OWNER_CODE.
function subtitleHandler(req, res, aiAsk, owner) {
  const plus = req.url.split('?')[0] === '/subtitle-plus';
  const cors = {
    'Access-Control-Allow-Origin': 'https://harisbobby.github.io',
    'Access-Control-Allow-Headers': 'Content-Type, X-Owner',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': plus ? 'no-store' : 'public, max-age=3600'
  };
  const send = (code, obj) => { res.writeHead(code, cors); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (plus && (!owner || req.headers['x-owner'] !== owner)) return send(403, { error: 'khusus-pemilik' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const day = new Date().toISOString().slice(0, 10);
  const u = hits.get(ip) || { day, n: 0 }; if (u.day !== day) { u.day = day; u.n = 0; }
  if (u.n >= DAY_CAP) return send(429, { error: 'batas-harian' });
  u.n++; hits.set(ip, u);

  const jalan = (v, lang) => {
    if (!/^[A-Za-z0-9_-]{11}$/.test(v || '')) return send(400, { error: 'id-tidak-valid' });
    const want = /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(lang || '') ? lang : '';
    const p = plus ? getSubtitlePlus(v, want, aiAsk, ip) : getSubtitle(v, want);
    p.then(data => {
      send(!data.error ? 200 : (data.error === 'no-subtitle' || data.error === 'bahasa-tidak-ada') ? 404 : 502, data);
    }).catch(e => {
      send(502, { error: 'ditolak-youtube', detail: String(e && e.message || e).slice(0, 120) });
    });
  };
  if (plus) {
    if (req.method !== 'POST') return send(405, { error: 'method' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let j; try { j = JSON.parse(body || '{}'); } catch (e) { return send(400, { error: 'json' }); }
      jalan(String(j.v || ''), String(j.lang || ''));
    });
    return;
  }
  if (req.method !== 'GET') return send(405, { error: 'method' });
  const q = new URL(req.url, 'http://x').searchParams;
  jalan(q.get('v') || '', q.get('lang') || '');
}

module.exports = { subtitleHandler, pickTrack, trackList, eventsToSentences, parseSrvXml, withFmt, classifyOutcome, sanitizeRuby, parseAiArray, enrichSentences, markerOnlyId, cleanForAi, retryWaitMs, isRateLimit };
