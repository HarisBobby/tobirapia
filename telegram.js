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
// Perintah /gambar <deskripsi> (alias /img): gambar dibuat AI Horde image
// API (aihorde.net/api/v2) dengan kunci yang sama, antre dipolling sampai
// selesai (maks 5 menit), lalu foto dikirim ke chat. Horde sendiri yang
// menyaring prompt ilegal (replacement_filter tetap hidup).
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
const HORDE_IMAGE_BASE = (process.env.TELEGRAM_HORDE_IMAGE_BASE || 'https://aihorde.net/api/v2').replace(/\/$/, '');
const IMAGE_TIMEOUT_MS = +process.env.TELEGRAM_IMAGE_TIMEOUT_MS || 300000; // antre gambar maks 5 menit
const IMAGE_POLL_MS = 5000;
// Model gambar umum yang diutamakan bila sedang online (cepat + prompt bebas).
const IMAGE_MODEL_PREF = ['Deliberate', 'stable_diffusion', 'Anything Diffusion', 'AlbedoBase XL (SDXL)', 'Flux.1-Schnell fp8 (Compact)'];
// /status/models TIDAK punya field nsfw; penanda model menerima NSFW ada di
// referensi model resmi AI Horde (field nsfw:true per model). Dipakai supaya
// permintaan dewasa dilayani model yang memang menerima NSFW, bukan model
// umum yang pekerja-nya menyensor hasil.
const IMAGE_MODEL_REF_URL = process.env.TELEGRAM_HORDE_IMAGE_REF_URL ||
  'https://raw.githubusercontent.com/db0/AI-Horde-image-model-reference/main/stable_diffusion.json';
const IMAGE_CMD = /^\/(gambar|img)(?:@\w+)?(?:\s+([\s\S]+))?$/i;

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
  const imageBase = (opts.imageBase || HORDE_IMAGE_BASE).replace(/\/$/, '');
  const imageTimeoutMs = opts.imageTimeoutMs || IMAGE_TIMEOUT_MS;
  const imagePollMs = opts.imagePollMs != null ? opts.imagePollMs : IMAGE_POLL_MS;
  const imageRefUrl = opts.imageRefUrl || IMAGE_MODEL_REF_URL;
  const thinkingMs = opts.thinkingMs != null ? opts.thinkingMs : THINKING_MS;
  const log = opts.log || console.log;
  const histories = new Map();                    // chat_id -> [{role, content}]
  let offset = 0, running = false, timer = null;
  let day = '', usedToday = 0;
  let modelCache = null, modelCacheAt = 0;
  let imgModelCache = null, imgModelCacheAt = 0;
  const imgBusy = new Set();                      // chat yang gambarnya sedang dibuat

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

  // Kirim foto: URL hasil Horde (r2) cukup diteruskan ke Telegram;
  // base64 diunggah sebagai multipart.
  async function sendPhoto(chatId, img, caption) {
    if (/^https?:\/\//.test(img)) {
      return tg('sendPhoto', { chat_id: chatId, photo: img, caption: caption.slice(0, 1024) });
    }
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption.slice(0, 1024));
    form.append('photo', new Blob([Buffer.from(img, 'base64')], { type: 'image/webp' }), 'gambar.webp');
    const r = await fetchImpl(apiBase + '/bot' + token + '/sendPhoto', {
      method: 'POST', body: form, signal: AbortSignal.timeout(60000)
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error('Telegram sendPhoto: ' + scrub(j.description || ('HTTP ' + r.status)));
    return j.result;
  }

  function hordeImgHeaders() {
    return {
      'Content-Type': 'application/json',
      'apikey': hordeKey,
      'Client-Agent': 'NihongoNoTobira-TelegramBot:1.0:unknown',
      'X-Title': 'NihongoNoTobira-TelegramBot'
    };
  }

  // Pilih daftar model gambar online yang menerima NSFW (longgar dewasa):
  // field nsfw:true dari referensi model resmi Horde, pekerja terbanyak dulu,
  // lalu eta/antrean tersedikit. Model inpainting dilewati. Bila referensi
  // tidak terjangkau / tidak ada model NSFW online, jatuh ke model bernama
  // NSFW, lalu model umum pilihan, lalu pekerja terbanyak — gambar biasa
  // tetap jalan. Hasilnya daftar nama (maks 3) untuk percobaan + retry.
  async function pickImageModels() {
    if (imgModelCache && Date.now() - imgModelCacheAt < MODEL_CACHE_MS) return imgModelCache;
    const r = await fetchImpl(imageBase + '/status/models?type=image', {
      headers: hordeImgHeaders(), signal: AbortSignal.timeout(30000)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(j)) throw new Error('AI Horde status/models: HTTP ' + r.status);
    const online = j.filter(m => m && m.name && m.count > 0);
    if (!online.length) throw new Error('AI Horde: tidak ada model gambar online');
    let ref = null;
    try {
      const rr = await fetchImpl(imageRefUrl, { signal: AbortSignal.timeout(30000) });
      const rj = await rr.json().catch(() => null);
      if (rr.ok && rj && typeof rj === 'object') ref = rj;
    } catch (e) { /* referensi gagal: pakai cadangan nama di bawah */ }
    const byWorkers = (a, b) => (b.count - a.count) ||
      ((a.eta || 0) - (b.eta || 0)) || ((a.queued || 0) - (b.queued || 0));
    let ranked = [];
    if (ref) {
      ranked = online.filter(m => {
        const info = ref[m.name];
        return info && info.nsfw === true && !info.inpainting && !/inpainting/i.test(m.name);
      }).sort(byWorkers);
    }
    if (!ranked.length) {
      ranked = online.filter(m => /nsfw/i.test(m.name) && !/inpainting/i.test(m.name)).sort(byWorkers);
    }
    if (!ranked.length) {
      const pref = IMAGE_MODEL_PREF.map(n => online.find(m => m.name === n)).filter(Boolean);
      ranked = pref.length ? pref : online.slice().sort(byWorkers);
    }
    const names = ranked.slice(0, 3).map(m => m.name);
    imgModelCache = names; imgModelCacheAt = Date.now();
    return names;
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Buat satu gambar lewat AI Horde: kirim permintaan async, polling status
  // antrean sampai selesai/timeout, lalu kirim fotonya ke chat.
  async function makeImage(chatId, prompt) {
    if (imgBusy.has(chatId)) {
      return send(chatId, 'Gambar sebelumnya masih dibuat, tunggu sebentar ya.');
    }
    imgBusy.add(chatId);
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (day !== today) { day = today; usedToday = 0; }
      if (usedToday >= DAILY_CAP) return await send(chatId, 'Batas pesan AI hari ini tercapai, coba lagi besok ya.');
      await send(chatId, 'Lagi dibuat gambarnya… antre AI Horde bisa beberapa menit ya.');
      tg('sendChatAction', { chat_id: chatId, action: 'upload_photo' }).catch(() => {});
      const models = await pickImageModels();
      const deadline = Date.now() + imageTimeoutMs;
      // Hasil disensor pekerja -> coba model NSFW berikutnya sekali sebelum
      // menyerah; batas waktu antre dibagi untuk semua percobaan.
      for (let attempt = 0; attempt < Math.min(2, models.length); attempt++) {
        const gen = await generateOnce(chatId, prompt, models[attempt], deadline);
        if (gen && gen.censored) {
          log('[telegram] gambar disensor model ' + models[attempt] +
            (attempt + 1 < Math.min(2, models.length) ? ', coba model lain' : ''));
          continue;
        }
        usedToday++;
        return await sendPhoto(chatId, gen.img, '🎨 ' + prompt.slice(0, 200));
      }
      return await send(chatId, 'Maaf, gambarnya tetap disensor AI Horde walau sudah dicoba model lain. Coba deskripsi lain ya.');
    } finally { imgBusy.delete(chatId); }
  }

  // Satu percobaan pembuatan gambar dengan satu model: kirim async, polling
  // sampai selesai/timeout. Mengembalikan generasi (termasuk censored:true).
  async function generateOnce(chatId, prompt, model, deadline) {
      const r = await fetchImpl(imageBase + '/generate/async', {
        method: 'POST',
        headers: hordeImgHeaders(),
        body: JSON.stringify({
          prompt: prompt.slice(0, 1000),
          params: { width: 512, height: 512, steps: 25, cfg_scale: 7, n: 1 },
          models: [model],
          nsfw: true, censor_nsfw: false,   // longgar untuk dewasa; Horde tetap menyaring yang ilegal
          replacement_filter: true,
          r2: true, shared: false
        }),
        signal: AbortSignal.timeout(30000)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.id) {
        imgModelCache = null;
        throw new Error('AI Horde generate: ' + scrub(j.message || ('HTTP ' + r.status)));
      }
      for (;;) {
        if (Date.now() > deadline) {
          throw new Error('AI Horde gambar timeout sesudah ' + Math.round(imageTimeoutMs / 1000) + ' detik (antrean penuh)');
        }
        await sleep(imagePollMs);
        tg('sendChatAction', { chat_id: chatId, action: 'upload_photo' }).catch(() => {});
        const cr = await fetchImpl(imageBase + '/generate/check/' + encodeURIComponent(j.id), {
          headers: hordeImgHeaders(), signal: AbortSignal.timeout(30000)
        });
        const cj = await cr.json().catch(() => ({}));
        if (!cr.ok) throw new Error('AI Horde check: ' + scrub(cj.message || ('HTTP ' + cr.status)));
        if (cj.faulted) throw new Error('AI Horde: pembuatan gambar gagal di pekerja');
        if (!cj.finished) continue;
        const sr = await fetchImpl(imageBase + '/generate/status/' + encodeURIComponent(j.id), {
          headers: hordeImgHeaders(), signal: AbortSignal.timeout(30000)
        });
        const sj = await sr.json().catch(() => ({}));
        const gen = sj.generations && sj.generations[0];
        if (!sr.ok || !gen || !gen.img) throw new Error('AI Horde status: hasil gambar kosong');
        return gen;   // censored:true ditangani pemanggil (retry model lain)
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
    if (/^\/(start|help)(?:@\w+)?$/i.test(t)) {
      return send(chatId, 'Halo! Aku AI-nya Haris. Tanya apa aja.\n' +
        '🎨 Bikin gambar: /gambar <deskripsi> (alias /img), mis. /gambar kucing oren pakai topi di pantai\n' +
        '🧹 /reset buat hapus memori chat.');
    }
    if (/^\/reset(?:@\w+)?$/i.test(t)) { histories.delete(chatId); return send(chatId, 'Memori chat direset.'); }
    const img = t.match(IMAGE_CMD);
    if (img) {
      const prompt = (img[2] || '').trim();
      if (!prompt) return send(chatId, 'Kasih deskripsinya ya, mis. /gambar kucing oren pakai topi di pantai');
      try { await makeImage(chatId, prompt); }
      catch (e) { await send(chatId, 'Maaf, gambarnya gagal dibuat — antre AI Horde lagi penuh. Coba lagi sebentar lagi ya.').catch(() => {}); log('[telegram] ' + scrub(e.message)); }
      return;
    }
    try { await send(chatId, await askAi(chatId, text)); }
    catch (e) { await send(chatId, 'Maaf, AI lagi bermasalah. Coba lagi sebentar lagi ya.').catch(() => {}); log('[telegram] ' + scrub(e.message)); }
  }

  async function pollOnce() {
    const updates = await tg('getUpdates', { offset, timeout: 30 });
    for (const u of updates || []) {
      offset = u.update_id + 1;
      const txt = u.message && u.message.text;
      // Gambar bisa antre menit-menitan: jangan blokir pesan lain.
      if (txt && IMAGE_CMD.test(txt.trim())) handleUpdate(u).catch(e => log('[telegram] ' + scrub(e.message)));
      else await handleUpdate(u);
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
