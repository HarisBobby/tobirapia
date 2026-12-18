// Perantara subtitle YouTube untuk 会話の扉 (Kaiwa & Shadowing).
// Browser pengguna tidak bisa mengambil timedtext YouTube langsung (CORS /
// diblokir), jadi server ini yang mengambilkan teks subtitle video yang
// diminta, lalu mengembalikan kalimat berwaktu sebagai JSON.
// Hanya teks subtitle; video tetap diputar pemutar resmi YouTube di aplikasi.
'use strict';

const UA = 'Mozilla/5.0 (Linux; Android 14; SM-S731B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const cache = new Map(); // videoId -> {at, data}
const CACHE_MS = 6 * 60 * 60 * 1000, CACHE_MAX = 200;
const hits = new Map(); // ip -> {day, n}
const DAY_CAP = 300; // per IP per hari, jauh di atas kebutuhan latihan

function pickTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const norm = tracks.map(t => ({
    lang: String(t.languageCode || t.lang_code || ''),
    kind: String(t.kind || ''), // 'asr' = otomatis, '' = manual
    name: String((t.name && (t.name.simpleText || (t.name.runs && t.name.runs[0] && t.name.runs[0].text))) || t.name || ''),
    baseUrl: String(t.baseUrl || '')
  })).filter(t => t.lang);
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
      prev.text += (prev.text.endsWith(' ') ? '' : '') + s.text;
      prev.end = s.end;
    } else out.push({ ...s });
    if (out.length >= 1200) break;
  }
  return out.map(s => ({ start: Math.round(s.start * 100) / 100, end: Math.round(s.end * 100) / 100, text: s.text }));
}

function parseTimedtextList(xml) {
  const tracks = [];
  const re = /<track\b([^>]*)\/>/g;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
    tracks.push({ languageCode: attrs.lang_code || '', kind: attrs.kind || '', name: attrs.name || '', baseUrl: '' });
  }
  return tracks;
}

async function fetchJson(url, opts) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function innertubeTracks(videoId) {
  const clients = [
    { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'ja', gl: 'JP' },
    { clientName: 'WEB', clientVersion: '2.20241220.01.00', hl: 'ja', gl: 'JP' }
  ];
  let lastErr = null;
  for (const client of clients) {
    try {
      const j = await fetchJson('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ context: { client }, videoId })
      });
      const tracks = j && j.captions && j.captions.playerCaptionsTracklistRenderer &&
        j.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (Array.isArray(tracks) && tracks.length) return tracks;
      if (j && j.playabilityStatus && j.playabilityStatus.status === 'OK') return []; // video ada, memang tanpa subtitle
      lastErr = new Error('player: ' + ((j && j.playabilityStatus && j.playabilityStatus.status) || 'tanpa caption'));
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('innertube gagal');
}

async function getSubtitle(videoId) {
  const hit = cache.get(videoId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  let track = null, sawNoCaptions = false, lastErr = null;
  try {
    const tracks = await innertubeTracks(videoId);
    if (!tracks.length) sawNoCaptions = true;
    track = pickTrack(tracks);
  } catch (e) { lastErr = e; /* lanjut ke jalur timedtext lama */ }

  if (!track && !sawNoCaptions) {
    // Jalur cadangan: daftar timedtext resmi.
    try {
      const r = await fetch('https://www.youtube.com/api/timedtext?v=' + videoId + '&type=list',
        { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (r.ok) {
        const tracks = parseTimedtextList(await r.text());
        if (!tracks.length) sawNoCaptions = true;
        track = pickTrack(tracks);
      } else lastErr = new Error('timedtext HTTP ' + r.status);
    } catch (e) { lastErr = e; }
  }
  if (!track) {
    if (sawNoCaptions) return { error: 'no-subtitle' };
    throw lastErr || new Error('gagal mengambil daftar subtitle');
  }

  const url = track.baseUrl
    ? track.baseUrl + (track.baseUrl.includes('?') ? '&' : '?') + 'fmt=json3'
    : 'https://www.youtube.com/api/timedtext?v=' + videoId + '&lang=' + encodeURIComponent(track.lang) +
      (track.name ? '&name=' + encodeURIComponent(track.name) : '') + '&fmt=json3';
  const data = await fetchJson(url, { headers: { 'User-Agent': UA } });
  const sentences = eventsToSentences(data && data.events);
  if (!sentences.length) return { error: 'no-subtitle' };

  const out = { lang: track.lang, kind: track.kind || 'manual', sentences };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(videoId, { at: Date.now(), data: out });
  return out;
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
    res.writeHead(data.error ? 404 : 200, cors);
    res.end(JSON.stringify(data));
  }).catch(e => {
    res.writeHead(502, cors);
    res.end(JSON.stringify({ error: 'gagal-ambil', detail: String(e && e.message || e).slice(0, 120) }));
  });
}

module.exports = { subtitleHandler, pickTrack, eventsToSentences, parseTimedtextList };
