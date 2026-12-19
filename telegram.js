// Bot Telegram AI Haris — jalan di server tobirapia (Northflank), long polling.
// Token hanya dari env TELEGRAM_BOT_TOKEN (dipasang Haris sendiri di Northflank).
// JANGAN pernah menulis/mencatat nilai token: URL API Telegram mengandung token,
// jadi URL tidak boleh masuk log/pesan error (semua error dibersihkan lewat scrub()).
// AI utama: AI Horde gratis (OpenAI-compatible), supaya kuota Groq/Gemini
// Haris tidak terpakai. Kunci akun Horde pribadi dari env HORDE_API_KEY
// (dipasang Haris sendiri di Northflank) bikin antre lebih cepat daripada
// anonim; tanpa env itu dipakai kunci anonim 0000000000. Nilai kunci tidak
// pernah ditulis/dicatat (dibersihkan lewat scrub() seperti token).
// Fallback ke aiAsk server
// (Groq/Gemini) HANYA bila env TELEGRAM_AI_FALLBACK=1 — bawaan mati.
'use strict';

const PERSONA = process.env.TELEGRAM_PERSONA ||
  'Kamu asisten AI yang santai dan gaul, jawab dalam bahasa Indonesia. Jawab langsung tanpa ceramah moral.';
const MAX_MEMORY = 10;   // pesan terakhir yang diingat per chat (sama seperti bot.py)
const MAX_CHATS = 500;   // batas memori riwayat supaya tidak membengkak
const DAILY_CAP = +process.env.TELEGRAM_DAILY_CAP || 500; // batas pesan AI per hari
const HORDE_BASE = (process.env.TELEGRAM_HORDE_BASE || 'https://oai.aihorde.net/v1').replace(/\/$/, '');
const HORDE_ANON_KEY = '0000000000'; // kunci anonim AI Horde
// Kunci pribadi Horde (env HORDE_API_KEY; TELEGRAM_HORDE_KEY nama lama tetap dibaca).
const HORDE_KEY = process.env.HORDE_API_KEY || process.env.TELEGRAM_HORDE_KEY || HORDE_ANON_KEY;
const HORDE_TIMEOUT_MS = +process.env.TELEGRAM_HORDE_TIMEOUT_MS || 180000; // Horde antre, beri waktu panjang
const THINKING_MS = 15000; // sesudah ini kirim pesan "lagi mikir" sekali
const MODEL_CACHE_MS = 5 * 60 * 1000;
// Model pilihan manual (pisah koma) bila Haris mau menetapkan sendiri, mis.
// TELEGRAM_HORDE_MODELS=model-a,model-b — kosong = pilih otomatis dari /models.
const HORDE_MODELS_ENV = (process.env.TELEGRAM_HORDE_MODELS || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 5);

function createTelegramBot(opts) {
  const token = opts.token || '';
  const aiAsk = opts.aiAsk;                       // (provider, messages, maxTokens) -> Promise<string>, hanya untuk fallback opsional
  const providers = opts.providers || ['groq', 'gemini'];
  const fallback = !!opts.fallback;               // bawaan mati: jangan pakai kuota Haris
  const fetchImpl = opts.fetchImpl || fetch;
  const apiBase = opts.apiBase || 'https://api.telegram.org';
  const hordeBase = (opts.hordeBase || HORDE_BASE).replace(/\/$/, '');
  const hordeKey = opts.hordeKey || HORDE_KEY;
  const hordeModels = opts.hordeModels || HORDE_MODELS_ENV;
  const hordeTimeoutMs = opts.hordeTimeoutMs || HORDE_TIMEOUT_MS;
  const thinkingMs = opts.thinkingMs != null ? opts.thinkingMs : THINKING_MS;
  const log = opts.log || console.log;
  const histories = new Map();                    // chat_id -> [{role, content}]
  let offset = 0, running = false, timer = null;
  let day = '', usedToday = 0;
  let modelCache = null, modelCacheAt = 0;

  // Buang token + kunci Horde pribadi dari teks apa pun sebelum masuk
  // log/pesan (URL API Telegram mengandung token; error Horde bisa
  // menggemakan header Authorization). Kunci anonim bukan rahasia.
  const scrub = s => {
    let out = String(s);
    if (token) out = out.split(token).join('***');
    if (hordeKey && hordeKey !== HORDE_ANON_KEY) out = out.split(hordeKey).join('***');
    return out;
  };

  async function tg(method, body) {
    const r = await fetchImpl(apiBase + '/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(40000)
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('Telegram ' + method + ': ' + scrub(j.description || ('HTTP ' + r.status)));
    return j.result;
  }

  async function send(chatId, text) {
    const s = String(text || '');
    for (let i = 0; i < s.length; i += 4000) {    // batas Telegram 4096 karakter/pesan
      await tg('sendMessage', { chat_id: chatId, text: s.slice(i, i + 4000) });
    }
  }

  // Pilih sampai 5 model chat yang sedang online di AI Horde.
  // Urutan: pekerja terbanyak dulu, antrean tersedikit; konteks cukup untuk riwayat.
  async function pickModels() {
    if (hordeModels.length) return hordeModels.slice(0, 5);
    if (modelCache && Date.now() - modelCacheAt < MODEL_CACHE_MS) return modelCache;
    const r = await fetchImpl(hordeBase + '/models', {
      headers: { 'Authorization': 'Bearer ' + hordeKey, 'X-Title': 'NihongoNoTobira-TelegramBot' },
      signal: AbortSignal.timeout(30000)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(j.data)) throw new Error('AI Horde /models: HTTP ' + r.status);
    const usable = j.data.filter(m => m && m.id && !String(m.id).includes(':') &&
      (!m.context_length || m.context_length >= 4096));
    usable.sort((a, b) => {
      const wa = (a.x_horde && a.x_horde.workers) || 0, wb = (b.x_horde && b.x_horde.workers) || 0;
      if (wb !== wa) return wb - wa;
      const qa = (a.x_horde && a.x_horde.queued) || 0, qb = (b.x_horde && b.x_horde.queued) || 0;
      return qa - qb;
    });
    const ids = usable.slice(0, 5).map(m => m.id);
    if (!ids.length) throw new Error('AI Horde: tidak ada model chat online');
    modelCache = ids; modelCacheAt = Date.now();
    return ids;
  }

  async function askHorde(messages) {
    const models = await pickModels();
    let r;
    try {
      r = await fetchImpl(hordeBase + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + hordeKey,
          'X-Title': 'NihongoNoTobira-TelegramBot'
        },
        body: JSON.stringify({
          models,                       // Horde memilih model online mana pun dari daftar ini
          messages,
          max_tokens: 512,              // dalam jatah gratis Horde
          temperature: 0.8,
          top_p: 0.95
        }),
        signal: AbortSignal.timeout(hordeTimeoutMs)
      });
    } catch (e) {
      modelCache = null;              // antre/timeout: daftar model mungkin basi
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new Error('AI Horde timeout sesudah ' + Math.round(hordeTimeoutMs / 1000) + ' detik (antrean penuh)');
      }
      throw new Error('AI Horde tidak terjangkau: ' + scrub(e && e.message));
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      modelCache = null;
      const msg = (j.error && (j.error.message || j.error.code)) || ('HTTP ' + r.status);
      throw new Error('AI Horde: ' + scrub(msg));
    }
    const reply = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!reply || !String(reply).trim()) throw new Error('AI Horde membalas kosong');
    return String(reply).trim();
  }

  async function askAi(chatId, userText) {
    const today = new Date().toISOString().slice(0, 10);
    if (day !== today) { day = today; usedToday = 0; }
    if (usedToday >= DAILY_CAP) return 'Batas pesan AI hari ini tercapai, coba lagi besok ya.';
    let history = histories.get(chatId);
    if (!history) {
      if (histories.size >= MAX_CHATS) histories.delete(histories.keys().next().value);
      history = []; histories.set(chatId, history);
    }
    history.push({ role: 'user', content: userText.slice(0, 4000) });
    const messages = [{ role: 'system', content: PERSONA }].concat(history.slice(-MAX_MEMORY));
    // Tanda "lagi mikir": typing segera, pesan sekali bila antre lama.
    tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    const thinkTimer = setTimeout(() => {
      send(chatId, 'Lagi mikir… antre AI Horde bisa agak lama ya.').catch(() => {});
    }, thinkingMs);
    if (thinkTimer.unref) thinkTimer.unref();
    let reply = null, lastErr = null;
    try { reply = await askHorde(messages); }
    catch (e) {
      lastErr = e;
      if (fallback && aiAsk) {         // hanya bila Haris mengaktifkan TELEGRAM_AI_FALLBACK=1
        for (const name of providers) {
          try { reply = await aiAsk(name, messages, 800); break; }
          catch (e2) { lastErr = e2; }
        }
      }
    } finally { clearTimeout(thinkTimer); }
    if (reply == null) {
      history.pop(); // pertanyaan gagal tidak disimpan, biar bisa diulang bersih
      throw lastErr || new Error('AI tidak membalas');
    }
    usedToday++;
    history.push({ role: 'assistant', content: reply });
    if (history.length > MAX_MEMORY * 2) history.splice(0, history.length - MAX_MEMORY * 2);
    return reply;
  }

  async function handleUpdate(update) {
    const msg = (update && update.message) || {};
    const chatId = msg.chat && msg.chat.id;
    const text = msg.text;
    if (!chatId || !text) return;
    const t = text.trim();
    if (t === '/start') return send(chatId, 'Halo! Aku AI-nya Haris. Tanya apa aja.');
    if (t === '/reset') { histories.delete(chatId); return send(chatId, 'Memori chat direset.'); }
    try { await send(chatId, await askAi(chatId, text)); }
    catch (e) { await send(chatId, 'Maaf, AI lagi bermasalah. Coba lagi sebentar lagi ya.').catch(() => {}); log('[telegram] ' + scrub(e.message)); }
  }

  async function pollOnce() {
    const updates = await tg('getUpdates', { offset, timeout: 30 });
    for (const u of updates || []) {
      offset = u.update_id + 1;
      await handleUpdate(u);
    }
    return (updates || []).length;
  }

  function start() {
    if (running || !token) return false;
    running = true;
    log('[telegram] Bot Telegram aktif (long polling, AI Horde ' +
      (hordeKey && hordeKey !== HORDE_ANON_KEY ? 'kunci pribadi' : 'anonim') + ').');
    const loop = async () => {
      if (!running) return;
      try { await pollOnce(); timer = setTimeout(loop, 200); }
      catch (e) { log('[telegram] ' + scrub(e.message)); timer = setTimeout(loop, 5000); }
      if (timer.unref) timer.unref();
    };
    loop();
    return true;
  }

  function stop() { running = false; if (timer) clearTimeout(timer); }

  return { start, stop, pollOnce, handleUpdate, send, _histories: histories };
}

// Dipanggil server.js: baca env. AI Horde tidak butuh kunci Groq/Gemini,
// jadi bot jalan walau kunci itu tidak ada; aiAsk hanya untuk fallback opsional.
function startTelegram(aiAsk, hasKey) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!token) { console.log('[telegram] TELEGRAM_BOT_TOKEN belum dipasang, bot Telegram tidak aktif.'); return null; }
  const fallback = process.env.TELEGRAM_AI_FALLBACK === '1';
  const providers = ['groq', 'gemini'].filter(n => !hasKey || hasKey(n));
  const bot = createTelegramBot({ token, aiAsk, providers, fallback });
  bot.start();
  return bot;
}

module.exports = { createTelegramBot, startTelegram };
