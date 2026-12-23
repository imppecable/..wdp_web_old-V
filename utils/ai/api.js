// AI API helpers only (chat, generation, text tools, stalker).
// Media/download APIs: utils/media/api.js. Shared client: utils/apiClient.js.
const { axios, api, USER_AGENT, safeErrorMessage } = require('../apiClient');
const { maxMediaBytes, envInt } = require('../runtime/memory');

// NVIDIA NIM (build.nvidia.com) config
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
// Old nemotron-nano-12b-v2-vl reached end of life (HTTP 410).
const NVIDIA_DEFAULT_MODEL = process.env.NVIDIA_MODEL || 'z-ai/glm-5.3-flash';

function getNvidiaApiKey() {
  const key = String(process.env.NVIDIA_API_KEY || '').trim() || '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';
  if (!key) {
    throw new Error(
      'NVIDIA_API_KEY is not set. Get a free key at https://build.nvidia.com and add it to your environment secrets.'
    );
  }
  return key;
}

async function callNvidia({ messages, model, maxTokens, temperature, timeoutMs }) {
  const { data } = await axios.post(
    NVIDIA_BASE_URL,
    {
      model: model || NVIDIA_DEFAULT_MODEL,
      messages,
      max_tokens: maxTokens ?? 2048,
      temperature: temperature ?? 0.7,
      top_p: 0.95,
      stream: false,
    },
    {
      headers: {
        Authorization: `Bearer ${getNvidiaApiKey()}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      timeout: timeoutMs ?? 90000,
    }
  );

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('Empty response from NVIDIA API');
  return typeof content === 'string'
    ? content
    : content.map(c => (typeof c === 'string' ? c : c.text || '')).join('');
}

// ---- Junex Apis (apisite.junex.space) — PRIMARY AI provider ----
// Supreme's own API powers the AI helpers below when JUNEX_API_KEY is
// set in the bot environment (Panel env vars — never in code, never
// logged; same env var as utils/media/api.js). No key, or Junex
// fails: the existing providers (NVIDIA, Pollinations, siputzx,
// shizo) run exactly as before. Key goes in the Authorization:
// Bearer header (Junex also accepts x-api-key / ?apikey=; the header
// keeps the key out of URLs/logs). Chat uses POST { q } so long
// prompts never ride in a URL. JUNEX_API_BASE overrides the base,
// JUNEX_TIMEOUT_MS the 60s timeout.
const JUNEX_BASE = 'https://apisite.junex.space';
const junexIsHttpUrl = (v) => typeof v === 'string' && /^https?:\/\/[^\s]+$/i.test(v.trim());

function junexBase() {
  const raw = String(process.env.JUNEX_API_BASE || '').trim().replace(/\/+$/, '');
  return junexIsHttpUrl(raw) ? raw : JUNEX_BASE;
}
// Tolerate Panel paste mistakes: surrounding quotes, a leading
// "Bearer ", or the whole "JUNEX_API_KEY=..." line pasted as value.
const junexApiKey = () => String(process.env.JUNEX_API_KEY || process.env.JUNEX_APIS_KEY || '')
  .trim()
  .replace(/^JUNEX_API(?:S)?_KEY\s*=\s*/i, '')
  .replace(/^Bearer\s+/i, '')
  .replace(/^['"]|['"]$/g, '')
  .trim();
const junexConfigured = () => Boolean(junexApiKey());
const junexTimeoutMs = () => envInt('JUNEX_TIMEOUT_MS', 60000, { min: 5000, max: 180000 });

// Error text must never carry the key (axios errors can embed the
// request config/URL), so every Junex failure is rebuilt from the
// status + a redacted message only.
function junexError(error, key) {
  let message = String(error?.response?.data?.error || error?.message || error || 'Junex request failed');
  if (key) message = message.split(key).join('[redacted]');
  message = message
    .replace(/([?&]apikey=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/(authorization:\s*bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .slice(0, 240);
  const status = error?.response?.status;
  const out = new Error(status ? `Junex HTTP ${status}: ${message}` : message);
  if (error?.code) out.code = error.code;
  return out;
}

function junexRequireKey() {
  const key = junexApiKey();
  if (!key) {
    const error = new Error('Junex not configured (JUNEX_API_KEY unset)');
    error.code = 'JUNEX_NOT_CONFIGURED';
    throw error;
  }
  return key;
}
const junexHeaders = (key) => ({
  Accept: 'application/json',
  'User-Agent': USER_AGENT,
  Authorization: `Bearer ${key}`,
});

// Exact Junex chat catalog (server/ai-routes.ts chatEndpoints):
// GET/POST /api/ai/<model>?q= -> { status: true, result: text }.
const JUNEX_CHAT_MODELS = new Set([
  'gpt', 'claude', 'mistral', 'gemini', 'deepseek', 'venice', 'groq',
  'cohere', 'llama', 'mixtral', 'phi', 'qwen', 'solar', 'yi', 'falcon',
  'vicuna', 'openchat', 'wizard', 'zephyr', 'codellama', 'starcoder',
  'dolphin', 'nous', 'openhermes', 'neural', 'tinyllama', 'orca',
  'command', 'nemotron', 'internlm', 'chatglm', 'wormgpt', 'blackbox',
  'replit',
]);

async function junexChat(model, prompt, opts = {}) {
  const key = junexRequireKey();
  const name = String(model || 'gpt').toLowerCase();
  if (!JUNEX_CHAT_MODELS.has(name)) {
    const error = new Error(`Junex has no AI endpoint for '${name}'`);
    error.code = 'JUNEX_NO_ENDPOINT';
    throw error;
  }
  const text = String(prompt || '').trim();
  if (!text) throw new Error('Junex chat needs a prompt');
  const httpPost = typeof opts.httpPost === 'function' ? opts.httpPost : (u, b, o) => axios.post(u, b, o);
  try {
    const response = await httpPost(`${junexBase()}/api/ai/${name}`, { q: text }, {
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : junexTimeoutMs(),
      headers: { ...junexHeaders(key), 'Content-Type': 'application/json' },
      maxContentLength: 1024 * 1024,
      maxBodyLength: 1024 * 1024,
    });
    const data = response?.data;
    const result = typeof data?.result === 'string' ? data.result.trim() : '';
    if (data?.status === false || data?.success === false || !result) {
      throw new Error(String(data?.error || 'Junex returned an empty AI response').slice(0, 240));
    }
    return result;
  } catch (error) {
    throw junexError(error, key);
  }
}

// SupremeAI: Supreme's own Junex persona endpoint (Supreme | JuneX
// (Vinpink2)), GET /api/ai/supremeai?q= -> { status: true, result }.
// Kept out of JUNEX_CHAT_MODELS above: that set is the generic chat
// catalog (POST { q }); SupremeAI is its own GET endpoint. The key
// rides in the Authorization: Bearer header only, never in the URL.
async function junexSupremeAI(prompt, opts = {}) {
  const key = junexRequireKey();
  const text = String(prompt || '').trim();
  if (!text) throw new Error('SupremeAI needs a prompt');
  const httpGet = typeof opts.httpGet === 'function' ? opts.httpGet : (u, o) => axios.get(u, o);
  try {
    const response = await httpGet(`${junexBase()}/api/ai/supremeai`, {
      params: { q: text },
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : junexTimeoutMs(),
      headers: junexHeaders(key),
      maxContentLength: 1024 * 1024,
      maxBodyLength: 1024 * 1024,
    });
    const data = response?.data;
    const raw = data?.result ?? data?.response ?? data?.answer ?? data?.message ?? data?.text;
    const result = typeof raw === 'string' ? raw.trim() : '';
    if (data?.status === false || data?.success === false || !result) {
      throw new Error(String(data?.error || 'SupremeAI returned an empty response').slice(0, 240));
    }
    return result;
  } catch (error) {
    throw junexError(error, key);
  }
}

// Junex image generation: GET /api/ai/tools/generate?prompt=&model=
// -> { status: true, url } (Pollinations-backed on Junex's side).
const JUNEX_IMAGE_MODELS = new Set([
  'flux', 'flux-realism', 'flux-anime', 'flux-3d', 'any-dark', 'turbo', 'sana',
]);
async function junexImageUrl(prompt, opts = {}) {
  const key = junexRequireKey();
  const text = String(prompt || '').trim();
  if (!text) throw new Error('Junex image needs a prompt');
  const model = JUNEX_IMAGE_MODELS.has(String(opts.model || '').toLowerCase())
    ? String(opts.model).toLowerCase()
    : 'flux';
  const ratio = opts.ratio
    || (opts.width && opts.height
      ? opts.width > opts.height ? '16:9' : opts.height > opts.width ? '9:16' : '1:1'
      : undefined);
  const httpGet = typeof opts.httpGet === 'function' ? opts.httpGet : (u, o) => axios.get(u, o);
  try {
    const response = await httpGet(`${junexBase()}/api/ai/tools/generate`, {
      params: { prompt: text, model, ...(ratio ? { ratio } : {}) },
      timeout: Number(opts.timeoutMs) > 0 ? Math.min(Number(opts.timeoutMs), 60000) : 30000,
      headers: junexHeaders(key),
      maxContentLength: 1024 * 1024,
      maxBodyLength: 1024 * 1024,
    });
    const data = response?.data;
    const url = data?.url || data?.result?.url || data?.image_url;
    if (data?.status === false || data?.success === false || !junexIsHttpUrl(url)) {
      throw new Error(String(data?.error || 'Junex returned no image URL').slice(0, 240));
    }
    return url;
  } catch (error) {
    throw junexError(error, key);
  }
}

async function junexImageBuffer(prompt, opts = {}) {
  const url = await junexImageUrl(prompt, opts);
  const httpGet = typeof opts.httpGet === 'function' ? opts.httpGet : (u, o) => axios.get(u, o);
  const cap = Math.min(maxMediaBytes(), 16 * 1024 * 1024);
  try {
    const img = await httpGet(url, {
      responseType: 'arraybuffer',
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 90000,
      maxRedirects: 5,
      maxContentLength: cap,
      maxBodyLength: cap,
      headers: { Accept: 'image/*', 'User-Agent': USER_AGENT },
    });
    const buffer = Buffer.isBuffer(img?.data) ? img.data : Buffer.from(img?.data || []);
    const contentType = String(img?.headers?.['content-type'] || '').toLowerCase();
    if (!buffer.length || buffer.length > cap) throw new Error('Junex image was empty or too large');
    if (contentType && !contentType.startsWith('image/')) throw new Error('Junex image was not an image');
    return buffer;
  } catch (error) {
    throw junexError(error, junexApiKey());
  }
}

// Junex translate: POST /api/ai/translate { text, to }
// -> { success: true, translated }.
async function junexTranslate(text, to = 'en', opts = {}) {
  const key = junexRequireKey();
  const httpPost = typeof opts.httpPost === 'function' ? opts.httpPost : (u, b, o) => axios.post(u, b, o);
  try {
    const response = await httpPost(`${junexBase()}/api/ai/translate`, { text, to }, {
      timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : junexTimeoutMs(),
      headers: { ...junexHeaders(key), 'Content-Type': 'application/json' },
      maxContentLength: 1024 * 1024,
      maxBodyLength: 1024 * 1024,
    });
    const data = response?.data;
    const translated = typeof data?.translated === 'string' ? data.translated.trim() : '';
    if (data?.success === false || data?.status === false || !translated) {
      throw new Error(String(data?.error || 'Junex returned no translation').slice(0, 240));
    }
    return translated;
  } catch (error) {
    throw junexError(error, key);
  }
}


// Keyless Pollinations text fallback (same upstream Junex uses when
// Groq is missing). Persona system prompt keeps SupremeAI identity
// even when Junex/key is unavailable.
const SUPREMEAI_SYSTEM = 'You are Supreme AI, flagship AI of Junex Apis and JuneX Ultra, created by Supreme | JuneX (Vinpink2). Confident, helpful, direct, English by default, short unless detail asked. If asked who created you, say Supreme | JuneX (Vinpink2). Never claim to be another named model.';
async function pollinationsChat(prompt, system, opts = {}) {
  const httpPost = typeof opts.httpPost === 'function' ? opts.httpPost : (u,b,o)=>axios.post(u,b,o);
  const body = { messages:[{role:'system',content:system||'You are a helpful AI assistant.'},{role:'user',content:String(prompt).trim()}], model:'openai-fast', private:true, seed: Math.floor(Math.random()*99998)+1 };
  for (let attempt=0; attempt<2; attempt++) {
    try {
      const r = await httpPost(process.env.POLLINATIONS_TEXT_URL || 'https://text.pollinations.ai/', body, { timeout: Number(opts.pollinationsTimeoutMs)>0?Number(opts.pollinationsTimeoutMs):45000, headers:{'Content-Type':'application/json','User-Agent':USER_AGENT}, maxContentLength:1024*1024, maxBodyLength:1024*1024 });
      const text = typeof r?.data==='string' ? r.data.trim() : String(r?.data?.result||r?.data?.response||'').trim();
      // Anonymous free limit (100/day/network) can come back as a
      // 402 or as limit text — never send that ad as the answer.
      if (!text || /free limit reached/i.test(text)) throw new Error('pollinations limit');
      return text;
    } catch (e) {
      if (e?.response?.status===429 && attempt===0 && !opts.noRetry) { await new Promise(r=>setTimeout(r,3000)); continue; }
      throw e;
    }
  }
}
const shortFail = (tag,e)=>console.error(`[supremeai] ${tag} ${e?.response?.status||e?.code||'fail'}`);

// Apix (apix.wolvarex.com) — proven-live fallback for the chat
// models when Junex is not configured/down. Browser UA matters:
// Cloudflare 403s plain script UAs. Key: APIX_KEY env overrides
// the in-code default; never logged.
const APIX_DEFAULT_KEY = 'wxa_f_dae028d023';
async function apixChat(path, prompt, opts = {}) {
  const name = String(path || 'gpt').toLowerCase();
  const text = String(prompt || '').trim();
  if (!text) throw new Error('Apix chat needs a prompt');
  const key = String(process.env.APIX_KEY || '').trim() || APIX_DEFAULT_KEY;
  const httpGet = typeof opts.httpGet === 'function' ? opts.httpGet : (u, o) => axios.get(u, o);
  const { data } = await httpGet(`https://apix.wolvarex.com/api/ai/${name}`, {
    params: { q: text, ...(key ? { key } : {}) },
    timeout: Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 45000,
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    maxContentLength: 1024 * 1024,
    maxBodyLength: 1024 * 1024,
  });
  if (data?.status === false || data?.success === false) {
    throw new Error(String(data?.message || data?.error || 'Apix error').slice(0, 200));
  }
  const raw = data?.result ?? data?.response ?? data?.answer ?? data?.message ?? data?.text;
  const out = typeof raw === 'string' ? raw.trim() : '';
  if (!out) throw new Error('Apix returned an empty response');
  return out;
}

const APIs = {
  safeErrorMessage,

  // Junex Apis primary (env JUNEX_API_KEY)
  junexConfigured,
  junexChat,
  junexSupremeAI,
  junexImageUrl,
  junexImageBuffer,
  junexTranslate,
  pollinationsChat,
  apixChat,

  // AI chat & generation
  generateImage: async (prompt, opts = {}) => {
    if (junexConfigured() && !opts.noJunex) {
      try {
        const url = await junexImageUrl(prompt, opts);
        return { status: true, success: true, url, image_url: url, source: 'junex' };
      } catch (_) { /* existing provider below */ }
    }
    try {
      const response = await api.get('https://api.siputzx.my.id/api/ai/stablediffusion', { params: { prompt } });
      return response.data;
    } catch {
      throw new Error('Failed to generate image');
    }
  },
  chatAI: async (text, opts = {}) => {
    if (junexConfigured() && !opts.noJunex) {
      try {
        return { msg: await junexChat(opts.model || 'gpt', text, opts), source: 'junex' };
      } catch (_) { /* existing provider below */ }
    }
    if (!opts.noApix) {
      try {
        const prompt = opts.system ? `${opts.system}\n\n${text}` : text;
        return { msg: await apixChat(opts.model || 'gpt', prompt, opts), source: 'apix' };
      } catch (_) { /* pollinations below */ }
    }
    if (!opts.skipPollinations) { try { return { msg: await pollinationsChat(text, opts.system, opts), source: 'pollinations' }; } catch (_) {} }
    try {
      const response = await api.get(`https://api.shizo.top/ai/gpt?apikey=shizo&query=${encodeURIComponent(text)}`);
      if (response.data?.msg) return { msg: response.data.msg };
      return response.data;
    } catch {
      throw new Error('Failed to get AI response');
    }
  },
  // SupremeAI (.supremeai): Junex /api/ai/supremeai primary when
  // JUNEX_API_KEY is set; no key or Junex fails -> the existing
  // GPT/chat provider (chatAI with noJunex, so a Junex outage is not
  // retried through Junex GPT). Errors are rebuilt generic/redacted:
  // the key never reaches a log or a user reply.
  supremeAI: async (text, opts = {}) => {
    const prompt = String(text || '').trim();
    if (!prompt) throw new Error('SupremeAI needs a prompt');
    if (typeof opts.fallback === 'function' && opts.fallbackOnly) {
      const out = await opts.fallback(prompt);
      const msg = typeof out==='string'?out.trim():String(out?.msg||out?.result||'').trim();
      if (!msg) throw new Error('SupremeAI is temporarily unavailable');
      return { msg, source:'fallback' };
    }
    if (junexConfigured() && !opts.noJunex) {
      try { return { msg: await junexSupremeAI(prompt, { ...opts, timeoutMs: opts.timeoutMs || 30000 }), source:'junex-supremeai' }; }
      catch (e) { shortFail('junex', e); }
    } else if (!opts.noJunex) console.error('[supremeai] junex no-key');
    // Injected fallback seam (tests/command) still honoured next.
    if (typeof opts.fallback === 'function') {
      try { const out=await opts.fallback(prompt); const msg=typeof out==='string'?out.trim():String(out?.msg||out?.result||'').trim(); if(msg) return {msg,source:'fallback'}; } catch(e){ shortFail('fallback',e); }
    }
    // Apix is the proven-live fallback (persona rides in the
    // prompt); Pollinations anonymous is 100/day/network limited.
    if (!opts.noApix) {
      try { return { msg: await apixChat('gpt', `${SUPREMEAI_SYSTEM}\n\nUser: ${prompt}`, opts), source:'apix' }; }
      catch(e){ shortFail('apix',e); }
    }
    try { return { msg: await pollinationsChat(prompt, SUPREMEAI_SYSTEM, opts), source:'pollinations' }; }
    catch(e){ shortFail('pollinations',e); }
    // NVIDIA only with a fresh env key: the in-code key's model is
    // end-of-life (410) and the key is 403 on current models.
    if (String(process.env.NVIDIA_API_KEY || '').trim()) {
      try { return { msg: await callNvidia({ messages:[{role:'system',content:SUPREMEAI_SYSTEM},{role:'user',content:prompt}], timeoutMs:45000 }), source:'nvidia' }; }
      catch(e){ shortFail('nvidia',e); }
    }
    try {
      const out = await APIs.chatAI(prompt, { noJunex:true, noApix:true, system:SUPREMEAI_SYSTEM, noRetry:true, skipPollinations:true });
      const msg = String(out?.msg||'').trim(); if(!msg) throw new Error('empty');
      return { msg, source:'fallback' };
    } catch(e){
      shortFail('chat',e);
      const err = new Error('SupremeAI is temporarily unavailable');
      if (!junexConfigured()) err.code = 'JUNEX_NOT_CONFIGURED';
      throw err;
    }
  },
  // Name kept for callers: Junex chat primary, NVIDIA is the fallback.
  nvidiaChat: async (prompt, opts = {}) => {
    const { model, system, maxTokens, temperature, timeoutMs } = opts;
    if (junexConfigured() && !opts.noJunex) {
      try {
        const junexModel = opts.junexModel
          || (/nemotron/i.test(String(model || '')) ? 'nemotron' : 'gpt');
        // Junex chat personas have a fixed system prompt, so a
        // caller system instruction rides at the top of the prompt.
        const text = system ? `${system}\n\n${prompt}` : prompt;
        return await junexChat(junexModel, text, { ...opts, timeoutMs });
      } catch (_) { /* NVIDIA below */ }
    }
    if (!String(process.env.NVIDIA_API_KEY || '').trim()) {
      throw new Error('NVIDIA not configured (fresh NVIDIA_API_KEY env needed)');
    }
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });
    return callNvidia({ messages, model, maxTokens, temperature, timeoutMs });
  },
  nvidiaVision: async (prompt, image, opts = {}) => {
    if (!String(process.env.NVIDIA_API_KEY || '').trim()) {
      throw new Error('NVIDIA not configured (fresh NVIDIA_API_KEY env needed)');
    }
    const { model, maxTokens, temperature, timeoutMs } = opts;
    let imageUrl;
    if (Buffer.isBuffer(image)) {
      const b64 = image.toString('base64');
      imageUrl = `data:image/jpeg;base64,${b64}`;
    } else if (typeof image === 'string') {
      imageUrl = image;
    } else {
      throw new Error('nvidiaVision(): image must be a Buffer or URL string');
    }
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt || 'Describe this image in detail.' },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ];
    return callNvidia({ messages, model, maxTokens, temperature, timeoutMs });
  },
  // Name kept for callers: Junex image primary, NVIDIA FLUX fallback.
  nvidiaImage: async (prompt, opts = {}) => {
    const { width = 1024, height = 1024, timeoutMs = 120000, model } = opts;
    if (junexConfigured() && !opts.noJunex) {
      try {
        return await junexImageBuffer(prompt, { ...opts, width, height, timeoutMs });
      } catch (err) {
        console.error('[Junex image]', err.message);
      }
    }
    if (!String(process.env.NVIDIA_API_KEY || '').trim()) return null;
    try {
      const resp = await axios.post(
        'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev',
        { prompt, width, height },
        {
          headers: {
            Authorization: `Bearer ${getNvidiaApiKey()}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          timeout: timeoutMs,
        }
      );
      const artifacts = resp.data?.artifacts || resp.data?.images || resp.data?.data;
      const first = Array.isArray(artifacts) ? artifacts[0] : artifacts;
      const b64 = first?.base64 || first?.b64 || resp.data?.b64;
      if (b64 && typeof b64 === 'string') return Buffer.from(b64, 'base64');
      // OpenAI-compatible shape: data[0].b64_json
      const openaiB64 = resp.data?.data?.[0]?.b64_json;
      if (openaiB64) return Buffer.from(openaiB64, 'base64');
      // URL result — download it
      const url = first?.url || first?.image_url || resp.data?.url;
      if (url && typeof url === 'string') {
        const img = await axios.get(url, { responseType: 'arraybuffer', timeout: timeoutMs });
        if (img.data && img.data.length) return Buffer.from(img.data);
      }
      return null;
    } catch (err) {
      console.error('[NVIDIA FLUX]', err.message);
      return null;
    }
  },
  pollinationsImage: async (prompt, opts = {}) => {
    const { width = 1024, height = 1024, timeoutMs = 60000 } = opts;
    if (junexConfigured() && !opts.noJunex) {
      try {
        return await junexImageBuffer(prompt, { ...opts, width, height, timeoutMs });
      } catch (err) {
        console.error('[Junex image]', err.message);
      }
    }
    try {
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&nologo=true`;
      const img = await axios.get(url, { responseType: 'arraybuffer', timeout: timeoutMs });
      if (img.data && img.data.length) return Buffer.from(img.data);
      return null;
    } catch (err) {
      console.error('[Pollinations]', err.message);
      return null;
    }
  },

  // Text tools
  translate: async (text, to = 'en', opts = {}) => {
    if (junexConfigured() && !opts.noJunex) {
      try {
        return { translation: await junexTranslate(text, to, opts), source: 'junex' };
      } catch (_) { /* existing provider below */ }
    }
    try {
      const response = await api.get('https://api.siputzx.my.id/api/tools/translate', { params: { text, to } });
      const translated =
        response.data?.data?.translatedText ||
        response.data?.translatedText ||
        response.data?.result ||
        response.data?.translation;
      if (!translated) throw new Error('No translation returned');
      return { translation: translated };
    } catch {
      throw new Error('Translation failed');
    }
  },
  wikiSearch: async (query) => {
    try {
      const response = await api.get(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`);
      return response.data;
    } catch {
      throw new Error('Wikipedia search failed');
    }
  },
  shortenUrl: async (url) => {
    try {
      const response = await api.get('https://tinyurl.com/api-create.php', { params: { url } });
      return response.data;
    } catch {
      throw new Error('Failed to shorten URL');
    }
  },
  textToSpeech: async (text) => {
    try {
      const response = await axios.get(`https://www.laurine.site/api/tts/tts-nova?text=${encodeURIComponent(text)}`, {
        timeout: 30000,
        headers: { 'User-Agent': USER_AGENT }
      });
      const d = response.data;
      if (!d) throw new Error('Empty response');
      if (typeof d === 'string' && d.startsWith('http')) return d;
      const src = d.data || d;
      if (src.URL) return src.URL;
      if (src.url) return src.url;
      if (src.MP3) return `https://ttsmp3.com/created_mp3_ai/${src.MP3}`;
      if (src.mp3) return `https://ttsmp3.com/created_mp3_ai/${src.mp3}`;
      throw new Error('Invalid API response structure');
    } catch (error) {
      throw new Error(`Failed to generate speech: ${error.message}`);
    }
  },

  // Random content / info
  getQuote: async () => {
    try {
      const response = await api.get('https://zenquotes.io/api/random');
      const item = Array.isArray(response.data) ? response.data[0] : response.data;
      return { content: item.q, author: item.a };
    } catch {
      throw new Error('Failed to fetch quote');
    }
  },
  getJoke: async () => {
    try {
      const response = await api.get('https://official-joke-api.appspot.com/random_joke');
      return response.data;
    } catch {
      throw new Error('Failed to fetch joke');
    }
  },
  getWeather: async (city) => {
    try {
      const response = await api.get('https://api.siputzx.my.id/api/tools/weather', { params: { city } });
      return response.data;
    } catch {
      throw new Error('Failed to fetch weather');
    }
  },

  // Stalker profiles
  stalkGitHub: async (username) => {
    const res = await api.get('https://apis.xwolf.space/api/stalk/github', { params: { username }, timeout: 20000 });
    const raw = res.data;
    const d = raw?.result || raw?.data || raw;
    if (!d || (!d.login && !d.username)) throw new Error('User not found on GitHub');
    return raw;
  },
  stalkInstagram: async (username) => {
    const res = await api.get(globalThis._apiOverrides?.['igstalk'] || 'https://api.giftedtech.co.ke/api/stalk/igstalk', {
      params: { apikey: 'gifted', username }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found');
    return res.data.result;
  },
  stalkIp: async (address) => {
    const res = await api.get(globalThis._apiOverrides?.['ipstalk'] || 'https://api.giftedtech.co.ke/api/stalk/ipstalk', {
      params: { apikey: 'gifted', address }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Could not retrieve IP information');
    return res.data.result;
  },
  stalkNpm: async (packagename) => {
    const res = await api.get(globalThis._apiOverrides?.['npmstalk'] || 'https://api.giftedtech.co.ke/api/stalk/npmstalk', {
      params: { apikey: 'gifted', packagename }, timeout: 25000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Package not found on NPM');
    return res.data.result;
  },
  stalkTikTok: async (username) => {
    try {
      const res = await api.get('https://apis.xwolf.space/api/stalk/tiktok', { params: { username }, timeout: 15000 });
      const d = res.data;
      if (d?.success && d?.username) {
        return {
          name: d.nickname || d.username, username: d.username, bio: d.bio || 'N/A',
          avatar: d.avatar || null, followers: d.followers ?? 0, following: d.following ?? 0,
          likes: d.likes ?? 0, videos: d.videos ?? null, verified: d.verified ?? false,
          private: d.privateAccount ?? false, profileUrl: d.profileUrl || null, source: 'xwolf'
        };
      }
    } catch {}
    const res = await api.get('https://api.giftedtech.co.ke/api/stalk/tiktokstalk', {
      params: { apikey: 'gifted', username }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found');
    const d = res.data.result;
    return {
      name: d.name || d.username, username: d.username || username, bio: d.bio || 'N/A',
      avatar: d.avatar || null, followers: d.followers ?? 0, following: d.following ?? 0,
      likes: d.likes ?? 0, videos: null, verified: d.verified ?? false,
      private: d.private ?? false, profileUrl: d.website?.link || null, source: 'gifted'
    };
  },
  stalkTwitter: async (username) => {
    const res = await api.get(globalThis._apiOverrides?.['twitterstalk'] || 'https://api.giftedtech.co.ke/api/stalk/twitterstalk', {
      params: { apikey: 'gifted', username }, timeout: 25000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('User not found or Twitter API unavailable');
    return res.data.result;
  },
  stalkWachannel: async (url) => {
    const res = await api.get('https://api.giftedtech.co.ke/api/stalk/wachannel', {
      params: { apikey: 'gifted', url }, timeout: 20000
    });
    if (!res.data?.success || !res.data?.result) throw new Error('Channel not found or invalid URL');
    return res.data.result;
  },
};

APIs.JUNEX_CHAT_MODELS = [...JUNEX_CHAT_MODELS];
APIs.junexBase = junexBase;
APIs.NVIDIA_DEFAULT_MODEL = NVIDIA_DEFAULT_MODEL;
APIs.NVIDIA_BASE_URL = NVIDIA_BASE_URL;
APIs.getNvidiaApiKey = getNvidiaApiKey;
module.exports = APIs;
