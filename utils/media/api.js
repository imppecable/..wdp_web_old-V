// Media API helpers only (downloaders + media fetching).
// AI/text/stalker APIs: utils/ai/api.js. Shared client: utils/apiClient.js.
const https = require('https');
const { axios, api, USER_AGENT, safeErrorMessage } = require('../apiClient');
const { maxMediaBytes, envInt } = require('../runtime/memory');

// YouTube responses can exceed Node's default 16 KiB header limit. Restrict
// the larger limit to YouTube requests used by yt-search.
const YOUTUBE_MAX_HEADER_SIZE = 64 * 1024;
const originalHttpsRequest = https.request;
if (!originalHttpsRequest.__juneYoutubeHeaderLimit) {
  const requestWithYoutubeHeaderLimit = function (options, ...args) {
    if (options && typeof options === 'object' && !(options instanceof URL)) {
      const hostname = String(options.hostname || options.host || '')
        .replace(/:\d+$/, '')
        .toLowerCase();
      if (hostname === 'youtube.com' || hostname.endsWith('.youtube.com')) {
        options = {
          ...options,
          maxHeaderSize: Math.max(Number(options.maxHeaderSize) || 0, YOUTUBE_MAX_HEADER_SIZE),
        };
      }
    }
    return originalHttpsRequest.call(this, options, ...args);
  };
  Object.defineProperty(requestWithYoutubeHeaderLimit, '__juneYoutubeHeaderLimit', { value: true });
  https.request = requestWithYoutubeHeaderLimit;
}

const DOWNLOAD_HEADERS = {
  timeout: 60000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*'
  }
};
// ---- ApiSupreme (apissupreme.vercel.app) — FALLBACK media provider ----
// Supreme's other API sits between Junex (primary) and CypherX (last
// fallback) for YouTube video/audio and Facebook: Junex -> ApiSupreme
// -> CypherX. Verified live 2026-12-23 against its /endpoints catalog:
// GET /media/ytmp4?apikey=&url= (optional quality=144|240|360|720|1080,
// default 360) and GET /media/ytmp3?apikey=&url= (optional
// bitrate=128|256|320, default 128) return
// { status, title, downloadUrl, thumbnail, duration, format };
// /media/facebook?apikey=&url= returns { status, data: { title,
// videos: { hd, sd } } }. An apikey is required (400 without one).
// Per Supreme, the ApiSupreme key lives in this file as the default
// below; APISSUPREME_API_KEY env overrides it. Never logged, redacted
// from every error. (Junex key stays env-only: JUNEX_API_KEY.)
const APISSUPREME_MEDIA_API_BASE = 'https://apissupreme.vercel.app/media';
const APISSUPREME_MEDIA_API_KEY = 'supreme';
const apissupremeApiKey = () => String(process.env.APISSUPREME_API_KEY || APISSUPREME_MEDIA_API_KEY).trim();
const apissupremeConfigured = () => Boolean(apissupremeApiKey());

// Error text must never carry either API key (axios errors can embed
// the request URL/config, and ApiSupreme takes its key as ?apikey=).
function redactApiKeys(message) {
  let out = String(message || '');
  for (const key of [apissupremeApiKey(), String(process.env.JUNEX_API_KEY || process.env.JUNEX_APIS_KEY || '').trim()]) {
    // Short values are not split out (would mangle plain words);
    // the apikey=/Bearer patterns below still cover URL/header form.
    if (key && key.length >= 12) out = out.split(key).join('[redacted]');
  }
  return out
    .replace(/([?&]apikey=)[^&\s"']+/gi, '$1[redacted]')
    .replace(/(authorization:\s*bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .slice(0, 300);
}

// One ApiSupreme GET. Throws (redacted) when no key is configured or
// the call fails, so callers move on to CypherX. Response capped at
// 2MB like the Junex/CypherX resolves (512MB hosts). `httpGet` seam.
async function apissupremeGet(route, params = {}, options = {}) {
  const key = apissupremeApiKey();
  if (!key) {
    const error = new Error('ApiSupreme not configured (ApiSupreme API key missing)');
    error.code = 'APISSUPREME_NOT_CONFIGURED';
    throw error;
  }
  const httpGet = typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o);
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 30000;
  try {
    const response = await httpGet(`${APISSUPREME_MEDIA_API_BASE}/${route}`, {
      headers: DOWNLOAD_HEADERS.headers,
      timeout,
      ...(options.signal ? { signal: options.signal } : {}),
      params: { apikey: key, ...params },
      maxContentLength: 2 * 1024 * 1024,
      maxBodyLength: 2 * 1024 * 1024,
    });
    return response?.data;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const status = error?.response?.status;
    const detail = redactApiKeys(error?.response?.data?.error || error?.message || error);
    const out = new Error(status ? `ApiSupreme HTTP ${status}: ${detail}` : detail);
    if (error?.code) out.code = error.code;
    throw out;
  }
}

// Pulls the 11-char video ID out of any YouTube URL (or accepts a bare ID)
const extractYouTubeId = (input) => {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/)|music\.youtube\.com\/watch\?(?:.*&)?v=)([\w-]{11})/
  );
  return m ? m[1] : null;
};

const tryRequest = async (getter, attempts = 3) => {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await getter();
    } catch (err) {
      lastError = err;
      if (err?.name === 'AbortError' || err?.code === 'ERR_CANCELED') throw err;
      // Only transient failures retry — a 4xx/config refusal moves
      // straight to the next provider instead of stacking delays.
      const status = Number(err?.response?.status) || 0;
      const transient = !status || status === 408 || status === 429 || status >= 500;
      if (!transient || attempt >= attempts) throw err;
      await new Promise(r => setTimeout(r, 400 * attempt));
    }
  }
  throw lastError;
};

// ---- Sequential media fallback chain ----
// One provider at a time, in order: the next provider starts only
// when the previous one failed or returned no usable media. No
// parallel races, so a slow/dead provider never blocks the chain
// beyond its own timeout and downloads stay smooth on 512MB hosts.
// Standing order everywhere: Junex (primary) -> existing provider /
// ApiSupreme -> CypherX (always last).
const MEDIA_FALLBACK_ORDER = Object.freeze({
  youtube: ['junex', 'apissupreme', 'cypherx'],
  facebook: ['junex', 'apissupreme', 'cypherx'],
  tiktok: ['junex', 'siputzx', 'knightbot', 'cypherx'],
  instagram: ['junex', 'siputzx', 'cypherx'],
  twitter: ['junex', 'existing', 'cypherx'],
  spotify: ['junex', 'existing', 'cypherx'],
  snapchat: ['junex', 'existing', 'cypherx'],
  screenshot: ['junex', 'eliteprotech'],
});

// providers: [{ name, enabled?, run: () => Promise, validate? }]
// First valid result wins. Every failure is collected (redacted);
// the combined error carries .attempts [{provider, message}] and
// .providersTried [names in the order they ran].
async function tryInOrder(label, providers, options = {}) {
  const attempts = [];
  const queue = (providers || []).filter((provider) => provider && provider.enabled !== false);
  for (let i = 0; i < queue.length; i++) {
    const provider = queue[i];
    try {
      const result = await provider.run();
      const validate = provider.validate || options.validate;
      if (validate && !validate(result)) {
        throw new Error(`${provider.name} returned no usable media`);
      }
      return result;
    } catch (error) {
      if (options.signal?.aborted || (error?.name === 'AbortError' && options.signal)) throw error;
      attempts.push({
        provider: provider.name,
        message: redactApiKeys(error?.message || error),
      });
      const next = queue[i + 1];
      if (next) {
        if (!options.quiet) {
          console.error(`[media] ${label}: ${provider.name} failed, trying ${next.name}`);
        }
        if (typeof options.onFallback === 'function') {
          try { options.onFallback(provider.name, next.name, error); } catch (_) { /* log hook only */ }
        }
      }
    }
  }
  const detail = attempts.map((a) => `${a.provider}: ${a.message}`).join('; ');
  const out = new Error(redactApiKeys(`${label} failed: ${detail || 'no provider available'}`));
  out.attempts = attempts;
  out.providersTried = attempts.map((a) => a.provider);
  throw out;
}

// ---- Junex Apis (apisite.junex.space) — PRIMARY media provider ----
// Supreme's own API powers the downloaders below when JUNEX_API_KEY is
// set in the bot environment (Panel env vars — never in code, never
// logged). No key, or Junex fails: the existing providers run exactly
// as before, with CypherX still the last fallback in the commands.
// Key goes in the Authorization: Bearer header (Junex also accepts
// x-api-key / ?apikey=; the header keeps the key out of URLs/logs).
// JUNEX_API_BASE overrides the base, JUNEX_TIMEOUT_MS the 60s resolve
// timeout. Junex downloadUrl is a same-domain /proxy or /files link
// (open by design, so bots/Baileys can fetch it without the key);
// fileSize/fileSizeMB ride along when Junex probed them.
const JUNEX_BASE = 'https://apisite.junex.space';
const isHttpUrl = (v) => typeof v === 'string' && /^https?:\/\/[^\s]+$/i.test(v.trim());

function junexBase() {
  const raw = String(process.env.JUNEX_API_BASE || '').trim().replace(/\/+$/, '');
  return isHttpUrl(raw) ? raw : JUNEX_BASE;
}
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

// Exact Junex routes (server/routes.ts + shared/schema.ts catalog).
// Returns { path, params } or null when Junex has no endpoint for the
// input (Pinterest/SoundCloud/Telegram etc. keep their own paths).
function junexEndpoint(platform, input, options = {}) {
  const text = String(input || '').trim();
  if (!text) return null;
  let kind = String(platform || 'auto').toLowerCase();
  if (kind === 'auto') {
    let host = '';
    try { host = new URL(text).hostname.toLowerCase(); } catch (_) { return null; }
    if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) kind = options.type === 'audio' ? 'youtube-audio' : 'youtube-video';
    else if (/(^|\.)tiktok\.com$/.test(host)) kind = options.type === 'audio' ? 'tiktok-audio' : 'tiktok';
    else if (/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/.test(host)) kind = 'facebook';
    else if (/(^|\.)(instagram\.com|instagr\.am)$/.test(host)) kind = 'instagram';
    else if (/(^|\.)(twitter\.com|x\.com)$/.test(host)) kind = 'twitter';
    else if (/(^|\.)spotify\.com$/.test(host)) kind = 'spotify';
    else if (/(^|\.)snapchat\.com$/.test(host)) kind = 'snapchat';
    else return null;
  }
  const quality = options.quality ? { quality: String(options.quality) } : {};
  switch (kind) {
    case 'youtube-audio':
    case 'youtube-mp3':
      return { platform: 'youtube-audio', path: '/download/mp3', params: { url: text } };
    case 'youtube-video':
    case 'youtube-mp4':
      return { platform: 'youtube-video', path: '/download/mp4', params: { url: text, ...quality } };
    case 'tiktok':
      return { platform: kind, path: '/api/download/tiktok', params: { url: text, ...quality } };
    case 'tiktok-audio':
      return { platform: kind, path: '/api/download/tiktok/audio', params: { url: text } };
    case 'facebook':
      return {
        platform: kind,
        path: /\/reel\//i.test(text) ? '/api/download/facebook/reel' : '/api/download/facebook',
        params: { url: text },
      };
    case 'instagram':
      return {
        platform: kind,
        path: /\/stories\//i.test(text) ? '/api/download/instagram/story' : '/api/download/instagram',
        params: { url: text },
      };
    case 'twitter':
    case 'x':
      return { platform: 'twitter', path: '/api/download/twitter', params: { url: text } };
    case 'spotify':
      // Track link goes as url=, a song name as q= (Junex resolves both).
      return {
        platform: kind,
        path: '/api/spotify/download',
        params: isHttpUrl(text) ? { url: text } : { q: text },
      };
    case 'snapchat':
      return { platform: kind, path: '/api/download/snapchat', params: { url: text } };
    default:
      return null;
  }
}

const junexAbsUrl = (value) => {
  if (isHttpUrl(value)) return value.trim();
  if (typeof value === 'string' && value.startsWith('/')) return `${junexBase()}${value}`;
  return null;
};
const junexMediaType = (item, url) => {
  const hint = `${item?.type || ''} ${item?.format || ''} ${url || ''}`.toLowerCase();
  if (/audio|mp3|m4a/.test(hint)) return 'audio';
  if (/image|photo|\.jpe?g([?#]|$)|\.png([?#]|$)|\.webp([?#]|$)/.test(hint)) return 'image';
  return 'video';
};

// Normalize every Junex downloader shape (YouTube/Spotify finalizeDownload,
// TikTok/Facebook materialized /files, Instagram/Twitter media[],
// Snapchat mediaUrls) into one bot shape. Primary download is the
// WhatsApp-safe field Junex chose (downloadUrl), never an HEVC hdUrl.
function normalizeJunex(data, platform) {
  if (!data || typeof data !== 'object' || data.success === false || data.status === false) {
    throw new Error(String(data?.error || data?.message || 'Junex returned no downloadable media').slice(0, 240));
  }
  const media = [];
  const seen = new Set();
  const pushMedia = (url, type, thumbnail) => {
    const abs = junexAbsUrl(url);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    media.push({ url: abs, type: type || junexMediaType(null, abs), thumbnail: junexAbsUrl(thumbnail) || null });
  };
  if (Array.isArray(data.media)) {
    for (const item of data.media) {
      if (item && typeof item === 'object') {
        pushMedia(item.downloadUrl || item.url, junexMediaType(item, item.downloadUrl || item.url), item.thumbnail);
      }
    }
  }
  const images = (Array.isArray(data.images) ? data.images : [])
    .map((u) => junexAbsUrl(u)).filter(Boolean);
  for (const image of images) pushMedia(image, 'image');
  if (Array.isArray(data.mediaUrls)) for (const u of data.mediaUrls) pushMedia(u);

  const audioFirst = platform === 'youtube-audio' || platform === 'tiktok-audio' || platform === 'spotify';
  const candidates = audioFirst
    ? [data.audioUrl, data.downloadUrl, media.find((m) => m.type === 'audio')?.url, media[0]?.url]
    : [data.downloadUrl, data.videoUrlNoWatermark, data.videoUrl, data.sdUrl,
      media.find((m) => m.type === 'video')?.url, media[0]?.url, data.audioUrl, data.hdUrl];
  const download = candidates.map((u) => junexAbsUrl(u)).find(Boolean) || null;
  if (!download && !media.length) throw new Error('Junex returned no downloadable media');
  const fileSize = Number(data.fileSize) > 0 ? Number(data.fileSize) : null;
  return {
    download,
    downloadUrl: download,
    directUrl: junexAbsUrl(data.directUrl || data.sourceUrl) || null,
    proxyUrl: junexAbsUrl(data.proxyUrl) || null,
    title: typeof data.title === 'string' ? data.title.trim() : '',
    author: typeof (data.author || data.artist) === 'string' ? (data.author || data.artist).trim() : '',
    thumbnail: junexAbsUrl(data.thumbnail || data.thumbnailUrl || data.albumArt) || null,
    duration: data.duration ?? data.duration_ms,
    filename: typeof data.filename === 'string' ? data.filename : null,
    mimetype: typeof data.mimetype === 'string' ? data.mimetype : null,
    fileSize,
    fileSizeMB: Number(data.fileSizeMB) > 0
      ? Number(data.fileSizeMB)
      : fileSize ? Number((fileSize / 1024 / 1024).toFixed(2)) : null,
    quality: data.quality || null,
    codec: data.codec || null,
    whatsappSafe: data.whatsappSafe,
    audioUrl: junexAbsUrl(data.audioUrl) || null,
    images,
    media,
    platform,
    source: 'junex',
  };
}

// Resolve one download through Junex. Throws (redacted) when no key is
// configured, Junex has no endpoint for the input, or the call fails —
// callers then run their existing provider. `httpGet` is a test seam.
async function junexResolve(input, options = {}) {
  const key = junexApiKey();
  if (!key) {
    const error = new Error('Junex not configured (JUNEX_API_KEY unset)');
    error.code = 'JUNEX_NOT_CONFIGURED';
    throw error;
  }
  const endpoint = junexEndpoint(options.platform || 'auto', input, options);
  if (!endpoint) {
    const error = new Error('Junex has no endpoint for this link');
    error.code = 'JUNEX_NO_ENDPOINT';
    throw error;
  }
  const httpGet = typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o);
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : junexTimeoutMs();
  try {
    const response = await httpGet(`${junexBase()}${endpoint.path}`, {
      params: endpoint.params,
      timeout,
      ...(options.signal ? { signal: options.signal } : {}),
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${key}`,
      },
      maxContentLength: 2 * 1024 * 1024,
      maxBodyLength: 2 * 1024 * 1024,
    });
    return normalizeJunex(response?.data, endpoint.platform);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw junexError(error, key);
  }
}

// Resolve + download the file itself, capped at maxMediaBytes() like
// CypherX. The key is only re-sent when the file URL is a same-origin
// Junex route that enforces it (/download, /stream, /api) — never to
// the open /proxy//files links and never to a third-party CDN.
async function junexDownloadBuffer(input, options = {}) {
  const resolved = await junexResolve(input, options);
  const target = options.pick === 'audio'
    ? resolved.audioUrl || resolved.download
    : resolved.download || resolved.media[0]?.url;
  if (!target) throw new Error('Junex returned no downloadable media');
  const cap = maxMediaBytes();
  if (resolved.fileSize && resolved.fileSize > cap) {
    throw new Error('Junex file is larger than the media limit');
  }
  const httpGet = typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o);
  const timeout = Number(options.fileTimeout) > 0
    ? Number(options.fileTimeout)
    : Math.max(Number(options.timeout) || 0, 60000);
  const headers = { Accept: '*/*', 'User-Agent': USER_AGENT };
  try {
    const fileUrl = new URL(target);
    if (fileUrl.origin === new URL(junexBase()).origin
      && /^\/(download|stream|api)(\/|$)/.test(fileUrl.pathname)) {
      headers.Authorization = `Bearer ${junexApiKey()}`;
    }
  } catch (_) { /* target already validated as http(s) */ }
  let file;
  try {
    file = await httpGet(target, {
      responseType: 'arraybuffer', timeout, maxRedirects: 5,
      ...(options.signal ? { signal: options.signal } : {}),
      maxContentLength: cap, maxBodyLength: cap, headers,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw junexError(error, junexApiKey());
  }
  const buffer = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data || []);
  if (!buffer.length) throw new Error('Junex file was empty');
  if (buffer.length > cap) throw new Error('Junex file is larger than the media limit');
  const contentType = String(file?.headers?.['content-type'] || file?.headers?.['Content-Type'] || '').toLowerCase();
  if (/^(text\/html|application\/json)/.test(contentType)) throw new Error('Junex file was not media');
  return {
    ...resolved,
    buffer,
    downloadUrl: target,
    type: junexMediaType(null, `${contentType} ${target}`),
    contentType,
  };
}

const getYouTubeMediaDownload = async (youtubeUrl, mediaType, options = {}) => {
  const id = extractYouTubeId(youtubeUrl);
  if (!id) throw new Error('invalid YouTube URL / video ID');

  const normalizedUrl = /^https?:\/\//i.test(String(youtubeUrl).trim())
    ? String(youtubeUrl).trim()
    : `https://youtube.com/watch?v=${id}`;
  const route = mediaType === 'audio' ? 'ytmp3' : 'ytmp4';
  const httpGet = typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o);
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 30000;
  const attempts = Number(options.attempts) > 0 ? Number(options.attempts) : 2;
  // options.only ('junex'|'apissupreme') runs a single leg — the
  // fast-audio chain uses it so resolve+download stay together.
  const only = options.only || null;

  const junexLeg = {
    name: 'junex',
    enabled: only === 'junex' || (!only && junexConfigured() && !options.noJunex),
    run: async () => {
      if (!junexConfigured() || options.noJunex) {
        const error = new Error('Junex not configured (JUNEX_API_KEY unset)');
        error.code = 'JUNEX_NOT_CONFIGURED';
        throw error;
      }
      const junex = await junexResolve(normalizedUrl, {
        platform: mediaType === 'audio' ? 'youtube-audio' : 'youtube-video',
        httpGet,
        timeout: Number(options.junexTimeout) > 0
          ? Number(options.junexTimeout)
          : Number(options.timeout) > 0 ? timeout : junexTimeoutMs(),
        signal: options.signal,
        quality: options.quality,
      });
      if (!junex.download) throw new Error('Junex returned no download URL');
      return {
        download: junex.download,
        title: junex.title || null,
        thumbnail: junex.thumbnail,
        duration: junex.duration,
        fileSize: junex.fileSize,
        fileSizeMB: junex.fileSizeMB,
        filename: junex.filename,
        mimetype: junex.mimetype,
        ...(junex.directUrl && junex.directUrl !== junex.download
          ? { fallback: junex.directUrl }
          : {}),
        source: 'junex',
      };
    },
  };

  // ApiSupreme (/media/ytmp3|ytmp4, default key in this file,
  // APISSUPREME_API_KEY env overrides). Only documented
  // quality/bitrate values are forwarded; defaults stay server-side
  // (360p video / 128 kbps audio).
  const apissupremeLeg = {
    name: 'apissupreme',
    enabled: only === 'apissupreme' || (!only && apissupremeConfigured()),
    run: async () => {
      if (!apissupremeConfigured()) {
        const error = new Error('ApiSupreme not configured (ApiSupreme API key missing)');
        error.code = 'APISSUPREME_NOT_CONFIGURED';
        throw error;
      }
      const supremeParams = { url: normalizedUrl };
      if (mediaType === 'audio') {
        if ([128, 256, 320].includes(Number(options.bitrate))) {
          supremeParams.bitrate = Number(options.bitrate);
        }
      } else if ([144, 240, 360, 720, 1080].includes(Number(options.quality))) {
        supremeParams.quality = Number(options.quality);
      }
      const data = await tryRequest(
        () => apissupremeGet(route, supremeParams, { httpGet, timeout, signal: options.signal }),
        attempts,
      );
      const result = data?.result && typeof data.result === 'object' ? data.result : {};
      const nested = data?.data && typeof data.data === 'object' ? data.data : {};
      const download = [
        data?.downloadUrl, data?.download, data?.url,
        typeof data?.result === 'string' ? data.result : null,
        result.downloadUrl, result.download, result.url,
        nested.downloadUrl, nested.download, nested.url,
      ].find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
      if (data?.status === false || data?.success === false || !download) {
        throw new Error(redactApiKeys(data?.error || data?.message || `ApiSupreme ${route} returned no download URL`));
      }
      return {
        download,
        title: data?.title || data?.name || result.title || nested.title || null,
        thumbnail: data?.thumbnail || result.thumbnail || nested.thumbnail || null,
        duration: data?.duration ?? result.duration ?? nested.duration,
        source: 'apissupreme',
      };
    },
  };

  // Sequential: Junex first, ApiSupreme only if Junex failed.
  // CypherX stays last in the callers / fast-audio chain.
  return tryInOrder(`youtube-${mediaType}`, [junexLeg, apissupremeLeg], {
    signal: options.signal,
    quiet: options.quiet,
    validate: (result) => Boolean(result?.download),
  });
};

// CypherX (media.cypherx.site) — FALLBACK ONLY downloader: Junex is
// primary, the existing downloaders next, callers use this only after
// both failed. No key needed or hardcoded; CYPHERX_API_BASE overrides
// the base, CYPHERX_TIMEOUT_MS the 90s timeout. The resolved file is
// downloaded here, capped at maxMediaBytes() (48MB default).
const CYPHERX_BASE = 'https://media.cypherx.site';
const CYPHERX_TYPES = new Set(['audio', 'video', 'videohd', 'videofhd', 'video2k', 'video4k', 'auto']);

function cypherxBase() {
  const raw = String(process.env.CYPHERX_API_BASE || '').trim().replace(/\/+$/, '');
  return isHttpUrl(raw) ? raw : CYPHERX_BASE;
}
const cypherxTimeoutMs = () => envInt('CYPHERX_TIMEOUT_MS', 90000, { min: 5000, max: 300000 });

// GET {base}/download?url=&type= -> result.download_url, then the file.
// Returns { buffer, title, author, thumbnail, downloadUrl, type,
// quality, contentType }; throws on bad input, API refusal, or an
// empty/oversized/non-media file. `httpGet` is a test seam.
async function cypherxDownload(url, type = 'auto', { httpGet = (u, o) => axios.get(u, o), timeout: timeoutOverride, signal } = {}) {
  const link = String(url || '').trim();
  if (!isHttpUrl(link)) throw new Error('CypherX fallback needs an http(s) link');
  const kind = CYPHERX_TYPES.has(String(type).toLowerCase()) ? String(type).toLowerCase() : 'auto';
  const timeout = Number(timeoutOverride) > 0 ? Number(timeoutOverride) : cypherxTimeoutMs();
  const signalOpt = signal ? { signal } : {};
  const apiResponse = await httpGet(`${cypherxBase()}/download`, {
    params: { url: link, type: kind }, timeout, ...signalOpt,
    headers: { Accept: 'application/json' },
    maxContentLength: 2 * 1024 * 1024, maxBodyLength: 2 * 1024 * 1024,
  });
  const body = apiResponse?.data || {};
  const result = body.result || {};
  const downloadUrl = result.download_url || result.downloadUrl || null;
  if (body.success !== true || !isHttpUrl(downloadUrl)) {
    throw new Error('CypherX returned no downloadable file');
  }
  const cap = maxMediaBytes();
  const file = await httpGet(downloadUrl, {
    responseType: 'arraybuffer', timeout, maxRedirects: 5, ...signalOpt,
    maxContentLength: cap, maxBodyLength: cap, headers: { Accept: '*/*' },
  });
  const buffer = Buffer.isBuffer(file?.data) ? file.data : Buffer.from(file?.data || []);
  if (!buffer.length) throw new Error('CypherX file was empty');
  if (buffer.length > cap) throw new Error('CypherX file is larger than the media limit');
  const contentType = String(file?.headers?.['content-type'] || file?.headers?.['Content-Type'] || '').toLowerCase();
  if (/^(text\/html|application\/json)/.test(contentType)) throw new Error('CypherX file was not media');
  return {
    buffer,
    title: typeof result.title === 'string' ? result.title.trim() : '',
    author: typeof result.author === 'string' ? result.author.trim() : '',
    thumbnail: isHttpUrl(result.thumbnail) ? result.thumbnail : null,
    downloadUrl,
    type: typeof result.type === 'string' ? result.type.toLowerCase() : kind,
    quality: result.quality || null,
    contentType,
  };
}


// ---- Fast YouTube audio (.play/.play2) ----
// Sequential legs, one provider at a time (Supreme: when one fails
// another tries): Junex resolve+download -> ApiSupreme
// resolve+download -> CypherX last. Resolve+download stay in the
// same leg, so a dead Junex file URL moves to ApiSupreme instead of
// skipping straight to CypherX. Each resolve is time-capped (Junex
// 20s, ApiSupreme 12s) so a hanging provider hands over quickly;
// the file download gets 45s. Hard total budget 90s. The winner's
// single buffer is reused for the audio + document copy. Resolved
// URLs cache 5 min (max 32, URLs only) after a successful download,
// and concurrent requests for one video share one fetch.
const AUDIO_RESOLVE_TIMEOUT_MS = 12000;
const AUDIO_JUNEX_RESOLVE_TIMEOUT_MS = 20000;
const AUDIO_FILE_TIMEOUT_MS = 45000;
const AUDIO_FALLBACK_TIMEOUT_MS = 40000;
const AUDIO_TOTAL_TIMEOUT_MS = 90000;
const resolvedAudioCache = new Map(); // videoId -> { download, title, at }
const audioInFlight = new Map(); // videoId -> Promise
const AUDIO_CACHE_TTL_MS = 5 * 60 * 1000;
const AUDIO_CACHE_MAX = 32;

async function downloadAudioBuffer(audioUrl, options = {}) {
  if (!audioUrl || typeof audioUrl !== 'string') {
    throw new Error('audio download URL is missing');
  }
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 60000;
  const httpGet = typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o);
  const response = await httpGet(audioUrl, {
    responseType: 'arraybuffer',
    timeout,
    ...(options.signal ? { signal: options.signal } : {}),
    headers: DOWNLOAD_HEADERS.headers,
    maxContentLength: maxMediaBytes(),
    maxBodyLength: maxMediaBytes(),
  });
  const buffer = Buffer.isBuffer(response?.data) ? response.data : Buffer.from(response?.data || []);
  if (!buffer.length) throw new Error('audio download returned an empty file');
  const contentType = String(response?.headers?.['content-type'] || '').toLowerCase();
  if (/^(text\/html|application\/json)/.test(contentType)) {
    throw new Error('audio download was not media');
  }
  return buffer;
}

function cacheResolvedAudio(videoId, entry) {
  if (!videoId || !entry?.download) return;
  resolvedAudioCache.delete(videoId);
  resolvedAudioCache.set(videoId, { ...entry, at: Date.now() });
  while (resolvedAudioCache.size > AUDIO_CACHE_MAX) {
    resolvedAudioCache.delete(resolvedAudioCache.keys().next().value);
  }
}
function cachedResolvedAudio(videoId) {
  const hit = videoId && resolvedAudioCache.get(videoId);
  if (!hit) return null;
  if (Date.now() - hit.at > AUDIO_CACHE_TTL_MS) {
    resolvedAudioCache.delete(videoId);
    return null;
  }
  return hit;
}

// options (test seams + tuning): totalTimeoutMs, resolveTimeoutMs,
// junexResolveTimeoutMs, fileTimeoutMs, fallbackTimeoutMs, httpGet,
// primaryResolve(url, {signal, timeout}) [single custom leg],
// primaryDownload(url, {signal, timeout}),
// fallbackDownload(url, {signal, timeout, httpGet}), fallbackHttpGet,
// noCache, noJunex, quiet. hedgeMs is accepted and ignored (the old
// parallel hedge is gone — legs now run one after another).
// Resolves { buffer, title, source: 'junex'|'apissupreme'|'cypherx' }.
// On total failure throws with error.cypherTried (CypherX leg ran —
// callers must not run it a second time) and error.providersTried.
async function getYouTubeAudioFast(youtubeUrl, options = {}) {
  const videoId = extractYouTubeId(youtubeUrl);
  if (!videoId) throw new Error('invalid YouTube URL / video ID');
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  if (!options.noCache && audioInFlight.has(videoId)) return audioInFlight.get(videoId);

  const totalMs = Number(options.totalTimeoutMs) > 0 ? Number(options.totalTimeoutMs) : AUDIO_TOTAL_TIMEOUT_MS;
  const deadline = Date.now() + totalMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  const fileMs = Number(options.fileTimeoutMs) > 0 ? Number(options.fileTimeoutMs) : AUDIO_FILE_TIMEOUT_MS;
  const fallbackMs = Number(options.fallbackTimeoutMs) > 0 ? Number(options.fallbackTimeoutMs) : AUDIO_FALLBACK_TIMEOUT_MS;
  const primaryDownload = options.primaryDownload ||
    ((u, o) => downloadAudioBuffer(u, { ...o, ...(options.httpGet ? { httpGet: options.httpGet } : {}) }));
  const fallbackDownload = options.fallbackDownload ||
    ((u, o) => cypherxDownload(u, 'audio', {
      timeout: o.timeout, signal: o.signal,
      ...(options.fallbackHttpGet ? { httpGet: options.fallbackHttpGet } : {}),
    }));

  // One resolve+download leg. The resolve cap leaves room in the
  // total budget for the legs still to come (reserveMs), so a
  // hanging provider hands over instead of eating the whole budget.
  const resolveLeg = (name, resolveTimeoutMs, reserveMs, resolveFn) => ({
    name,
    run: async () => {
      const controller = new AbortController();
      const budget = remaining() - reserveMs > 0 ? remaining() - reserveMs : remaining();
      const cap = Math.max(1, Math.min(resolveTimeoutMs, budget));
      let timer = null;
      let data;
      try {
        data = await Promise.race([
          resolveFn(url, { signal: controller.signal, timeout: cap }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error(`${name} resolve timed out`));
            }, cap);
            if (timer.unref) timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const download = typeof data?.download === 'string' && /^https?:\/\//i.test(data.download)
        ? data.download : null;
      if (!download) throw new Error(`${name} returned no audio download URL`);
      const buffer = await primaryDownload(download, {
        signal: controller.signal,
        timeout: Math.max(1, Math.min(fileMs, remaining() - reserveMs > 0 ? remaining() - reserveMs : remaining())),
      });
      if (!buffer?.length) throw new Error(`${name} audio file was empty`);
      const source = data.source || name;
      if (!options.noCache) {
        cacheResolvedAudio(videoId, { download, title: data.title || null, source });
      }
      return { buffer, title: data.title || null, source };
    },
  });

  const run = (async () => {
    // Cached resolved URL first; a stale URL just falls into the chain.
    const cached = options.noCache ? null : cachedResolvedAudio(videoId);
    if (cached) {
      try {
        const buffer = await primaryDownload(cached.download, {
          timeout: Math.max(1, Math.min(fileMs, remaining())),
        });
        if (buffer?.length) {
          return { buffer, title: cached.title || null, source: cached.source || 'apissupreme' };
        }
        throw new Error('cached audio file was empty');
      } catch (_) {
        resolvedAudioCache.delete(videoId);
      }
    }

    const reserveForCypher = Math.min(fallbackMs, Math.floor(totalMs / 3));
    const legs = [];
    if (typeof options.primaryResolve === 'function') {
      const resolveMs = Number(options.resolveTimeoutMs) > 0
        ? Number(options.resolveTimeoutMs) : AUDIO_RESOLVE_TIMEOUT_MS;
      legs.push(resolveLeg('apissupreme', resolveMs, reserveForCypher, options.primaryResolve));
    } else {
      if (junexConfigured() && !options.noJunex) {
        const junexMs = Number(options.junexResolveTimeoutMs) > 0
          ? Number(options.junexResolveTimeoutMs) : AUDIO_JUNEX_RESOLVE_TIMEOUT_MS;
        legs.push(resolveLeg('junex', junexMs, reserveForCypher + AUDIO_RESOLVE_TIMEOUT_MS,
          (u, o) => getYouTubeMediaDownload(u, 'audio', {
            attempts: 1, only: 'junex', quiet: true,
            ...(options.httpGet ? { httpGet: options.httpGet } : {}), ...o,
          })));
      }
      const resolveMs = Number(options.resolveTimeoutMs) > 0
        ? Number(options.resolveTimeoutMs) : AUDIO_RESOLVE_TIMEOUT_MS;
      legs.push(resolveLeg('apissupreme', resolveMs, reserveForCypher,
        (u, o) => getYouTubeMediaDownload(u, 'audio', {
          attempts: 1, only: 'apissupreme', quiet: true,
          ...(options.httpGet ? { httpGet: options.httpGet } : {}), ...o,
        })));
    }
    let cypherTried = false;
    legs.push({
      name: 'cypherx',
      run: async () => {
        cypherTried = true;
        const controller = new AbortController();
        const cap = Math.max(1, Math.min(fallbackMs, remaining()));
        let timer = null;
        try {
          const result = await Promise.race([
            fallbackDownload(url, { signal: controller.signal, timeout: cap }),
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new Error('audio download timed out'));
              }, cap);
              if (timer.unref) timer.unref();
            }),
          ]);
          if (!result?.buffer?.length) throw new Error('cypherx audio file was empty');
          return { buffer: result.buffer, title: result.title || null, source: 'cypherx' };
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    });

    try {
      return await tryInOrder('youtube-audio', legs, { quiet: options.quiet });
    } catch (error) {
      const combined = new Error(`audio download failed: ${error?.message || error}`);
      combined.cypherTried = cypherTried;
      combined.providersTried = error?.providersTried || [];
      combined.attempts = error?.attempts || [];
      throw combined;
    }
  })();

  if (!options.noCache) {
    audioInFlight.set(videoId, run);
    run.then(
      () => audioInFlight.delete(videoId),
      () => audioInFlight.delete(videoId),
    );
  }
  return run;
}

// ---- Social provider legs (sequential chains below) ----
const httpGetOf = (options = {}) =>
  (typeof options.httpGet === 'function' ? options.httpGet : (u, o) => axios.get(u, o));

async function siputzxInstagram(url, options = {}) {
  const httpGet = httpGetOf(options);
  const response = await httpGet('https://api.siputzx.my.id/api/d/igdl', {
    params: { url }, timeout: 20000, headers: { 'User-Agent': USER_AGENT },
  });
  const data = response?.data;
  const items = data?.data || data?.result || data?.media;
  if (!data || data.status === false || data.success === false
    || !(Array.isArray(items) ? items.length : items)) {
    throw new Error('siputzx Instagram returned no media');
  }
  return data;
}

async function siputzxTikTok(url, options = {}) {
  const httpGet = httpGetOf(options);
  const response = await httpGet(`https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(url)}`, {
    timeout: 15000,
    headers: { 'User-Agent': USER_AGENT },
  });
  if (response.data?.status && response.data?.data) {
    const d = response.data.data;
    const videoUrl =
      d.urls?.[0] ||
      d.video_url ||
      d.url ||
      d.download_url ||
      null;
    const images = Array.isArray(d.images)
      ? d.images.filter(value => typeof value === 'string' && /^https?:\/\//i.test(value))
      : [];
    if (videoUrl || images.length) {
      return { videoUrl, images, title: d.metadata?.title || 'TikTok Video', source: 'siputzx' };
    }
  }
  throw new Error('siputzx TikTok returned no media');
}

async function knightTikTok(url, options = {}) {
  const httpGet = httpGetOf(options);
  const response = await tryRequest(() => httpGet(
    'https://knightbotapi.stream/api/download/tiktok',
    { ...DOWNLOAD_HEADERS, timeout: 20000, params: { apikey: 'knight', url } }
  ), 2);
  const data = response?.data;
  const result = data?.result;
  if (!data?.success || !result) throw new Error('KnightBot TikTok returned an invalid response');
  const explicitVideo = [result.video_url, result.video, result.hdplay, result.play, result.wmplay]
    .find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
  const download = [result.download, result.dl_url, result.dl]
    .find(value => typeof value === 'string' && /^https?:\/\//i.test(value));
  let downloadLooksLikeAudio = false;
  if (download) {
    let normalized = download;
    try { normalized = decodeURIComponent(download); } catch (_) {}
    downloadLooksLikeAudio = /mime_type=audio_|\.mp3(?:[?#]|$)/i.test(normalized);
  }
  const videoUrl = explicitVideo || (downloadLooksLikeAudio ? null : download);
  const images = Array.isArray(result.images)
    ? result.images.filter(value => typeof value === 'string' && /^https?:\/\//i.test(value))
    : [];
  if (!videoUrl && images.length === 0) throw new Error('KnightBot TikTok returned no media URL');
  return { videoUrl, images, title: result.title || null, source: 'knightbot' };
}

const junexTikTokResult = (junex) => {
  const videoUrl = junex.images.length && !junex.media.some((m) => m.type === 'video')
    ? null : junex.download;
  if (!videoUrl && !junex.images.length) throw new Error('Junex TikTok returned no media');
  return {
    videoUrl, images: junex.images, title: junex.title || null,
    audioUrl: junex.audioUrl, fileSizeMB: junex.fileSizeMB, source: 'junex',
  };
};

const MediaAPIs = {
  safeErrorMessage,
  extractYouTubeId,

  // Sequential fallback chain + standing provider order
  tryInOrder,
  MEDIA_FALLBACK_ORDER,

  // Junex Apis primary (env JUNEX_API_KEY) + CypherX fallback
  junexConfigured,
  junexResolve,
  junexDownloadBuffer,
  junexEndpoint,

  // YouTube download: Junex primary -> ApiSupreme fallback -> CypherX
  // last (callers / getYouTubeAudioFast chain). ApiSupreme key:
  // default in this file, APISSUPREME_API_KEY env overrides.
  apissupremeConfigured,
  getSupremeYouTubeAudioByUrl: async (youtubeUrl, options) => getYouTubeMediaDownload(youtubeUrl, 'audio', options),
  getSupremeYouTubeVideoByUrl: async (youtubeUrl, options) => getYouTubeMediaDownload(youtubeUrl, 'video', options),
  // Facebook fallback data in ApiSupreme's own shape
  // ({ status, data: { title, videos: { hd, sd } } }) for .facebook.
  getSupremeFacebookByUrl: async (url, options = {}) =>
    apissupremeGet('facebook', { url: String(url || '').trim() }, options),
  getYouTubeAudioFast,
  cypherxDownload,
  downloadAudioBuffer,

  // Social media downloaders — sequential chains, CypherX last in
  // the commands: instagram junex -> siputzx; tiktok junex ->
  // siputzx -> knightbot. Commands that already tried Junex pass
  // { noJunex: true } so it is not retried (and re-billed).
  igDownload: async (url, options = {}) => tryInOrder('instagram', [
    {
      name: 'junex',
      enabled: junexConfigured() && !options.noJunex,
      run: async () => {
        const junex = await junexResolve(url, { platform: 'instagram', ...options });
        return { ...junex, status: true, success: true, data: junex.media };
      },
    },
    { name: 'siputzx', run: () => siputzxInstagram(url, options) },
  ], { quiet: options.quiet }),

  getTikTokDownload: async (url, options = {}) => tryInOrder('tiktok', [
    {
      name: 'junex',
      enabled: junexConfigured() && !options.noJunex,
      run: async () => junexTikTokResult(await junexResolve(url, { platform: 'tiktok', ...options })),
    },
    { name: 'siputzx', run: () => siputzxTikTok(url, options) },
    { name: 'knightbot', run: () => knightTikTok(url, options) },
  ], { quiet: options.quiet, validate: (r) => Boolean(r?.videoUrl || r?.images?.length) }),

  // Name kept for callers; same tiktok chain as above.
  getKnightTikTokByUrl: async (url, options = {}) => tryInOrder('tiktok', [
    {
      name: 'junex',
      enabled: junexConfigured() && !options.noJunex,
      run: async () => junexTikTokResult(await junexResolve(url, { platform: 'tiktok', ...options })),
    },
    { name: 'siputzx', run: () => siputzxTikTok(url, options) },
    { name: 'knightbot', run: () => knightTikTok(url, options) },
  ], { quiet: options.quiet, validate: (r) => Boolean(r?.videoUrl || r?.images?.length) }),

  // Media fetching (existing image / website screenshot)
  getMeme: async () => {
    try {
      const response = await api.get('https://meme-api.com/gimme');
      return response.data;
    } catch {
      throw new Error('Failed to fetch meme');
    }
  },
  screenshotWebsite: async (url, options = {}) => tryInOrder('screenshot', [
    {
      // Junex /api/tools/screenshot primary: { result: { screenshot } }.
      name: 'junex',
      enabled: junexConfigured() && !options.noJunex,
      run: async () => {
        const httpGet = httpGetOf(options);
        const response = await httpGet(`${junexBase()}/api/tools/screenshot`, {
          params: { url },
          timeout: Number(options.timeout) > 0 ? Number(options.timeout) : 30000,
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, Authorization: `Bearer ${junexApiKey()}` },
          maxContentLength: 1024 * 1024, maxBodyLength: 1024 * 1024,
        });
        const shot = response?.data?.result?.screenshot || response?.data?.screenshot;
        if (!isHttpUrl(shot)) throw new Error('Junex screenshot returned no image');
        return shot;
      },
    },
    {
      name: 'eliteprotech',
      run: async () => {
        const httpGet = httpGetOf(options);
        const response = await httpGet(`https://eliteprotech-apis.zone.id/ssweb?url=${encodeURIComponent(url)}`, {
          timeout: 30000,
          responseType: 'arraybuffer',
          headers: { 'User-Agent': USER_AGENT }
        });
        if (response.headers?.['content-type']?.includes('image')) return Buffer.from(response.data);
        try {
          const data = JSON.parse(Buffer.from(response.data).toString());
          const shot = data.url || data.data?.url || data.image;
          if (shot) return shot;
        } catch (_) { /* fall through to buffer */ }
        const buffer = Buffer.from(response.data || []);
        if (!buffer.length) throw new Error('screenshot provider returned no image');
        return buffer;
      },
    },
  ], { quiet: options.quiet }),
};

MediaAPIs._clearYouTubeAudioCache = () => { resolvedAudioCache.clear(); audioInFlight.clear(); };
MediaAPIs.cypherxBase = cypherxBase;
MediaAPIs.cypherxTimeoutMs = cypherxTimeoutMs;
MediaAPIs.junexBase = junexBase;
MediaAPIs.junexTimeoutMs = junexTimeoutMs;
module.exports = MediaAPIs;
