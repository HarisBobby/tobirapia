// Bot Telegram AI Haris — jalan di server tobirapia (Northflank), long polling.
// Token hanya dari env TELEGRAM_BOT_TOKEN (dipasang Haris sendiri di Northflank).
// JANGAN pernah menulis/mencatat nilai token: URL API Telegram mengandung token,
// jadi URL tidak boleh masuk log/pesan error (semua error dibersihkan lewat scrub()).
// AI memakai kunci yang sudah ada di server (Groq/Gemini lewat aiAsk server.js),
// bukan Ollama lokal seperti bot.py dan bukan kunci baru.
'use strict';

const PERSONA = process.env.TELEGRAM_PERSONA ||
  'Kamu asisten AI yang santai dan gaul, jawab dalam bahasa Indonesia. Jawab langsung tanpa ceramah moral.';
const MAX_MEMORY = 10;   // pesan terakhir yang diingat per chat (sama seperti bot.py)
const MAX_CHATS = 500;   // batas memori riwayat supaya tidak membengkak
const DAILY_CAP = +process.env.TELEGRAM_DAILY_CAP || 500; // batas pesan AI per hari (kuota gratis)

function createTelegramBot(opts) {
  const token = opts.token || '';
  const aiAsk = opts.aiAsk;                       // (provider, messages, maxTokens) -> Promise<string>
  const providers = opts.providers || ['groq', 'gemini'];
  const fetchImpl = opts.fetchImpl || fetch;
  const apiBase = opts.apiBase || 'https://api.telegram.org';
  const log = opts.log || console.log;
  const histories = new Map();                    // chat_id -> [{role, content}]
  let offset = 0, running = false, timer = null;
  let day = '', usedToday = 0;

  // Buang token dari teks apa pun sebelum masuk log/pesan (URL API mengandung token).
  const scrub = s => token ? String(s).split(token).join('***') : String(s);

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
    let lastErr = null;
    for (const name of providers) {
      try {
        const reply = await aiAsk(name, messages, 800);
        usedToday++;
        history.push({ role: 'assistant', content: reply });
        if (history.length > MAX_MEMORY * 2) history.splice(0, history.length - MAX_MEMORY * 2);
        return reply;
      } catch (e) { lastErr = e; }
    }
    history.pop(); // pertanyaan gagal tidak disimpan, biar bisa diulang bersih
    throw lastErr || new Error('AI tidak membalas');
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
    log('[telegram] Bot Telegram aktif (long polling).');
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

// Dipanggil server.js: baca env, AI dari aiAsk yang sudah ada.
function startTelegram(aiAsk, hasKey) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!token) { console.log('[telegram] TELEGRAM_BOT_TOKEN belum dipasang, bot Telegram tidak aktif.'); return null; }
  const providers = ['groq', 'gemini'].filter(n => !hasKey || hasKey(n));
  if (!providers.length) { console.log('[telegram] Kunci AI (Groq/Gemini) belum dipasang, bot Telegram tidak aktif.'); return null; }
  const bot = createTelegramBot({ token, aiAsk, providers });
  bot.start();
  return bot;
}

module.exports = { createTelegramBot, startTelegram };
