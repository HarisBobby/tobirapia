// Chat Online + daftar online untuk Nihongo No Tobira (gelembung chat).
// Transport HTTP polling sederhana di server Tobira yang sudah ada:
// klien POST /chat {act:'ping'|'send'|'del'|'ban', id, name, lv, text, after, target}
//   ping -> catat kehadiran (heartbeat), balas {online, msgs sesudah `after`, seq}
//   send -> simpan pesan (tersaring kata kasar + tautan), balas sama seperti ping
//   del  -> hapus pesan: pemilik (header X-Owner) siapa pun, pengguna pesannya sendiri
//   ban  -> pemilik saja: blokir id (+IP terakhirnya) dan hapus pesan-pesannya
// Semua di memori; riwayat disimpan 24 jam (BUILD .285, permintaan Haris),
// tapi yang dikirim ke klien saat membuka dibatasi 200 pesan terakhir supaya
// ringan. Server restart = riwayat bersih, kehadiran terbangun lagi dari
// heartbeat berikutnya. Tanpa paket tambahan.
// Wiring di server.js (2 baris):
//   const { chatHandler } = require('./chat');
//   if (req.url.split('?')[0] === '/chat') return chatHandler(req, res, OWNER);
'use strict';
const crypto = require('crypto');
const bersih = require('./filter');

const ONLINE_MS = 3 * 60 * 1000;      // online = heartbeat < 3 menit
const RETENTION_MS = 24 * 60 * 60 * 1000; // riwayat disimpan sehari
const MAX_MSGS = 5000;                // pagar memori riwayat 24 jam
const SEND_LAST = 200;                // maks pesan dikirim saat klien membuka (after=0)
const SEND_PAGE = 500;                // maks pesan per balasan polling
const MAX_PRESENCE = 3000;            // pagar memori
const MAX_TEXT = 300;
const SEND_GAP_MS = 1200;             // jeda minimum antar pesan per pengguna
const SEND_PER_MIN = 20;              // batas pesan per menit per pengguna/IP
const BAN_MS = 24 * 60 * 60 * 1000;   // blokir pemilik berlaku 24 jam (di memori)

const presence = new Map(); // id -> {id,name,lv,at,ip}
const msgs = [];            // {seq,id,name,lv,text,at}
const banned = new Map();   // 'id:..' / 'ip:..' -> waktu bebas
const sendLog = new Map();  // kunci -> [waktu kirim]
let seq = 0;

const ID_OK = /^[A-Za-z0-9_-]{6,40}$/;
// tautan promosi disaring: http(s)://, www., dan domain telanjang umum
const LINK = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|id|io|me|link|xyz|site|online|top|click|store|shop|info|biz|co|gg|tv|app|dev)\b(?:\/\S*)?/gi;
function saring(teks) {
  return bersih(String(teks).replace(LINK, '[tautan disaring]')).replace(/\s+/g, ' ').trim();
}
function namaBersih(name) {
  return saring(String(name || '').slice(0, 20)).slice(0, 20);
}
function pruneMsgs(now) {
  const batas = now - RETENTION_MS;
  let i = 0;
  while (i < msgs.length && msgs[i].at <= batas) i++;
  if (i) msgs.splice(0, i);
  while (msgs.length > MAX_MSGS) msgs.shift();
}
function prune(now) {
  for (const [id, p] of presence) if (now - p.at > ONLINE_MS) presence.delete(id);
  for (const [k, until] of banned) if (until <= now) banned.delete(k);
  pruneMsgs(now);
}
function onlineList() {
  return [...presence.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 200)
    .map(p => ({ id: p.id, name: p.name, lv: p.lv || '' }));
}
function state(after) {
  const a = Number.isFinite(+after) ? +after : 0;
  // after=0 (baru membuka / sinkron penuh): kirim 200 terakhir saja, riwayat
  // 24 jam tetap utuh di server. Polling lanjutan dibatasi per balasan;
  // klien mengejar sisanya di polling berikutnya karena seq tertinggi dikirim.
  const sisa = a > 0 ? msgs.filter(m => m.seq > a) : null;
  const out = sisa ? sisa.slice(0, SEND_PAGE) : msgs.slice(-SEND_LAST);
  const seqKirim = sisa && sisa.length > out.length && out.length ? out[out.length - 1].seq : seq;
  return { ok: true, seq: seqKirim, online: onlineList(), msgs: out };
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
    prune(now);
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
    const id = String(j.id || '');
    const act = String(j.act || 'ping');

    if (act === 'del' || act === 'ban') {
      const own = isOwner(req, owner);
      if (act === 'ban') {
        if (!own) return send(403, { error: 'Kode pemilik salah.' });
        const target = String(j.target || '');
        if (!ID_OK.test(target)) return send(400, { error: 'target' });
        banned.set('id:' + target, now + BAN_MS);
        const p = presence.get(target);
        if (p && p.ip) banned.set('ip:' + p.ip, now + BAN_MS);
        presence.delete(target);
        for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].id === target) msgs.splice(i, 1);
        return send(200, state(j.after));
      }
      // del: pemilik menghapus siapa pun; pengguna hanya pesannya sendiri
      const targetSeq = +j.target;
      const i = msgs.findIndex(m => m.seq === targetSeq);
      if (i < 0) return send(200, state(j.after));
      if (!own && msgs[i].id !== id) return send(403, { error: 'Bukan pesanmu.' });
      msgs.splice(i, 1);
      return send(200, state(j.after));
    }

    if (!ID_OK.test(id)) return send(400, { error: 'id' });
    if ((banned.get('id:' + id) || 0) > now || (banned.get('ip:' + ip) || 0) > now) {
      return send(403, { error: 'Kamu sedang diblokir dari chat.' });
    }
    const name = namaBersih(j.name);
    if (!name) return send(400, { error: 'nama' });
    const lv = /^[A-Za-z0-9+ -]{0,8}$/.test(String(j.lv || '')) ? String(j.lv || '') : '';
    if (presence.has(id) || presence.size < MAX_PRESENCE) {
      presence.set(id, { id, name, lv, at: now, ip });
    }

    if (act === 'send') {
      const text = saring(String(j.text || '').slice(0, MAX_TEXT));
      if (!text || text === '[tautan disaring]') return send(400, { error: 'Pesan kosong atau hanya berisi tautan.' });
      // jeda per pengguna; batas per IP lebih longgar (Wi-Fi bersama tidak ikut terkunci)
      if (!rateOk('id:' + id, now, SEND_GAP_MS, SEND_PER_MIN) || !rateOk('ip:' + ip, now, 0, SEND_PER_MIN * 3)) {
        return send(429, { error: 'Pelan-pelan ya, jangan kirim terlalu cepat.' });
      }
      msgs.push({ seq: ++seq, id, name, lv, text, at: now });
      while (msgs.length > MAX_MSGS) msgs.shift();
    } else if (act !== 'ping') {
      return send(400, { error: 'act' });
    }
    return send(200, state(j.after));
  });
}

// Cek kode pemilik saja (gerbang Kantor Staf Tobira, BUILD .285): klien
// mengirim kode lewat header X-Owner, server menjawab ok/tidak tanpa efek
// samping. Percobaan dibatasi per IP supaya tidak bisa ditebak beruntun.
const ownerTry = new Map(); // ip -> [waktu percobaan gagal]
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

module.exports = { chatHandler, ownerHandler, _test: { saring, namaBersih, presence, msgs, banned, prune, pruneMsgs, state, RETENTION_MS, SEND_LAST, reset() { presence.clear(); msgs.length = 0; banned.clear(); sendLog.clear(); ownerTry.clear(); seq = 0; } } };
