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

const cache = new Map(); // videoId -> {at, data}
const CACHE_MS = 6 * 60 * 60 * 1000, CACHE_MAX = 200;
const hits = new Map(); // ip -> {day, n}
const DAY_CAP = 300; // per IP per hari, jauh di atas kebutuhan latihan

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

function pickTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const norm = tracks.map(t => ({
    lang: String(t.languageCode || t.lang_code || ''),
    kind: String(t.kind || ''), // 'asr' = otomatis, '' = manual
    name: String((t.name && (t.name.simpleText || (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) || t.name || ''),
    baseUrl: String(t.baseUrl || '')
  })).filter(t => t.lang && t.baseUrl);
  if (!norm.length) return null;
  // Jepang manual > Jepang otomatis > Indonesia > Inggris > track pertama
  const order = [['ja', ''], ['ja', 'asr'], ['id', ''], ['id', 'asr'], ['en', ''], ['en', 'asr']];
  for (const [lang, kind] of order) {
    const hit = norm.find(t => t.lang === lang && t.kind === kind) || norm.find(t => t.lang === lang);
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

async function getSubtitle(videoId) {
  const hit = cache.get(videoId);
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
      const track = pickTrack(tracks);
      if (track) {
        try {
          const sentences = await fetchTrackSentences(track, c.ua);
          const out = { lang: track.lang, kind: track.kind || 'manual', sentences };
          if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
          cache.set(videoId, { at: Date.now(), data: out });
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

  return { error: classifyOutcome(ev), detail: ev.notes.join('; ').slice(0, 200) };
}

function subtitleHandler(req, res) {
  const cors = {
    'Access-Control-Allow-Origin': 'https://harisbobby.github.io',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=3600'
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method !== 'GET') { res.writeHead(405, cors); return res.end(JSON.stringify({ error: 'method' })); }
  const v = new URL(req.url, 'http://x').searchParams.get('v') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(v)) { res.writeHead(400, cors); return res.end(JSON.stringify({ error: 'id-tidak-valid' })); }

  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const day = new Date().toISOString().slice(0, 10);
  const u = hits.get(ip) || { day, n: 0 }; if (u.day !== day) { u.day = day; u.n = 0; }
  if (u.n >= DAY_CAP) { res.writeHead(429, cors); return res.end(JSON.stringify({ error: 'batas-harian' })); }
  u.n++; hits.set(ip, u);

  getSubtitle(v).then(data => {
    res.writeHead(!data.error ? 200 : data.error === 'no-subtitle' ? 404 : 502, cors);
    res.end(JSON.stringify(data));
  }).catch(e => {
    res.writeHead(502, cors);
    res.end(JSON.stringify({ error: 'ditolak-youtube', detail: String(e && e.message || e).slice(0, 120) }));
  });
}

module.exports = { subtitleHandler, pickTrack, eventsToSentences, parseSrvXml, withFmt, classifyOutcome };
