'use strict';

const fs = require('fs');
const os = require('os');
const v8 = require('v8');
const vm = require('vm');

/**
 * Small memory-safety helpers for 512MB hosts (Heroku/Render).
 *
 * This module deliberately has no heavy dependencies. Cache owners can
 * register a cleaner; index.js's watchdog invokes all cleaners when RSS
 * crosses its threshold. Cleaners should return the number of entries
 * they removed (or a plain object of counts) and must never throw.
 */

function envInt(name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number.parseInt(String(process.env[name] || ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function trimMap(map, maxEntries) {
  if (!(map instanceof Map)) return 0;
  const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
  let removed = 0;
  while (map.size > limit) {
    map.delete(map.keys().next().value);
    removed += 1;
  }
  return removed;
}

function trimSet(set, maxEntries) {
  if (!(set instanceof Set)) return 0;
  const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
  let removed = 0;
  while (set.size > limit) {
    set.delete(set.values().next().value);
    removed += 1;
  }
  return removed;
}

// Keep the registry on globalThis so separately loaded category modules
// (and a hot-reloaded copy of this helper) register into the same place.
function cleanerRegistry() {
  if (!(globalThis.__JUNE_MEMORY_CLEANERS instanceof Map)) {
    globalThis.__JUNE_MEMORY_CLEANERS = new Map();
  }
  return globalThis.__JUNE_MEMORY_CLEANERS;
}

function registerMemoryCleaner(name, cleaner) {
  if (!name || typeof cleaner !== 'function') return () => {};
  const registry = cleanerRegistry();
  registry.set(String(name), cleaner);
  return () => {
    if (registry.get(String(name)) === cleaner) registry.delete(String(name));
  };
}

function runMemoryCleaners() {
  const summary = {};
  let total = 0;
  for (const [name, cleaner] of cleanerRegistry()) {
    try {
      const result = cleaner();
      if (typeof result === 'number' && Number.isFinite(result)) {
        summary[name] = result;
        total += result;
      } else if (result && typeof result === 'object') {
        summary[name] = result;
        for (const value of Object.values(result)) {
          if (typeof value === 'number' && Number.isFinite(value)) total += value;
        }
      } else {
        summary[name] = 0;
      }
    } catch (_) {
      summary[name] = 0;
    }
  }
  return { total, summary };
}

function maxMediaBytes() {
  return envInt('JUNE_MAX_MEDIA_MB', 48, { min: 1, max: 256 }) * 1024 * 1024;
}

/**
 * Cap axios response/request bodies process-wide. Most arraybuffer media
 * downloads in commands do not set their own limit; without this, one
 * oversized URL can allocate several copies of a huge Buffer and OOM a
 * 512MB dyno. Callers can still pass a smaller explicit limit, or raise
 * JUNE_MAX_MEDIA_MB on a larger host.
 */
function configureAxiosMemoryLimits(axios) {
  if (!axios?.defaults) return 0;
  const limit = maxMediaBytes();
  axios.defaults.maxContentLength = limit;
  axios.defaults.maxBodyLength = limit;
  return limit;
}

/**
 * Read a Baileys media stream into a Buffer with a hard byte cap. Throws
 * instead of continuing to allocate when the stream exceeds the cap.
 */
async function streamToBuffer(stream, maxBytes = maxMediaBytes()) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      try { stream?.destroy?.(); } catch (_) {}
      const error = new Error(
        `Media is too large for this host (over ${Math.round(maxBytes / (1024 * 1024))}MB). ` +
          'Raise JUNE_MAX_MEDIA_MB only if the instance has enough RAM.',
      );
      error.code = 'JUNE_MEDIA_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

// ── Automatic low-RAM host detection (KataBump 308MB, Heroku/Render 512MB, Docker cgroups) ──

const MB = 1024 * 1024;
const ONE_TB_BYTES = 1024 * 1024 * 1024 * 1024;
const ULTRA_LOW_RAM_MAX_MB = 384;
const LOW_RAM_MAX_MB = 640;

const ULTRA_LOW_RAM_DEFAULTS = Object.freeze({
  JUNE_LOW_RAM_MODE: 'ultra',
  JUNE_HOT_RELOAD: 'false',
  JUNE_MAX_MEDIA_MB: '16',
  JUNE_MAX_STORED_CHATS: '40',
  JUNE_MAX_MESSAGES_PER_CHAT: '5',
  JUNE_MAX_STORED_MESSAGES: '150',
  JUNE_PROCESSED_MESSAGES_MAX: '1000',
  JUNE_CONTACTS_MAX: '1000',
  JUNE_PRESENCE_MAX: '300',
  JUNE_STATUS_STORE_MAX: '40',
  JUNE_STATUS_IDS_MAX: '200',
  JUNE_GROUP_STATUS_MEMBERS_MAX: '3000',
  JUNE_MSG_RETRY_CACHE_MAX: '200',
  JUNE_MSG_RETRY_CACHE_TTL_SECONDS: '1800',
  JUNE_MEMORY_WATCHDOG_MS: '30000',
  JUNE_RSS_WARN_MB: '210',
});

const LOW_RAM_DEFAULTS = Object.freeze({
  JUNE_LOW_RAM_MODE: 'low',
  JUNE_HOT_RELOAD: 'false',
  JUNE_MAX_MEDIA_MB: '24',
  JUNE_MAX_STORED_CHATS: '80',
  JUNE_MAX_MESSAGES_PER_CHAT: '6',
  JUNE_MAX_STORED_MESSAGES: '350',
  JUNE_PROCESSED_MESSAGES_MAX: '2500',
  JUNE_CONTACTS_MAX: '2500',
  JUNE_PRESENCE_MAX: '800',
  JUNE_STATUS_STORE_MAX: '80',
  JUNE_STATUS_IDS_MAX: '300',
  JUNE_GROUP_STATUS_MEMBERS_MAX: '8000',
  JUNE_MSG_RETRY_CACHE_MAX: '400',
  JUNE_MEMORY_WATCHDOG_MS: '45000',
  JUNE_RSS_WARN_MB: '340',
});

function readCgroupMemoryLimitMB(readFileSync = fs.readFileSync, totalMemBytes = os.totalmem()) {
  const candidates = [
    '/sys/fs/cgroup/memory.max', // cgroup v2
    '/sys/fs/cgroup/memory/memory.limit_in_bytes', // cgroup v1
  ];
  for (const file of candidates) {
    try {
      const raw = String(readFileSync(file, 'utf8') || '').trim();
      if (!raw || raw === 'max') continue;
      const bytes = Number(raw);
      if (!Number.isFinite(bytes) || bytes <= 0 || bytes >= ONE_TB_BYTES) continue;
      // Ignore uncapped cgroup v1 limits equal to or larger than host RAM
      if (totalMemBytes > 0 && bytes >= totalMemBytes * 0.99) continue;
      return Math.round(bytes / MB);
    } catch (_) {
      // Not available on this platform/kernel
    }
  }
  return null;
}

function isKatabumpHost(env = process.env, hostname = '') {
  const host = String(hostname || '').toLowerCase();
  if (host.includes('katabump') || host.includes('kdns.fr')) return true;

  const inspectKeys = [
    'P_SERVER_LOCATION',
    'SERVER_IP',
    'HOST',
    'HOSTNAME',
    'APP_URL',
    'PUBLIC_URL',
    'KEEPALIVE_URL',
  ];
  for (const key of inspectKeys) {
    const val = String(env?.[key] || '').toLowerCase();
    if (val.includes('katabump') || val.includes('kdns.fr')) return true;
  }

  // KataBump Free uses Pterodactyl with the distinctive 308 MB RAM cap
  const pteroMem = Number.parseInt(String(env?.SERVER_MEMORY || ''), 10);
  if (env?.P_SERVER_UUID && pteroMem === 308) return true;

  return false;
}

function detectHostMemory({
  env = process.env,
  hostname = (() => { try { return os.hostname(); } catch (_) { return ''; } })(),
  totalMemBytes = os.totalmem(),
  readFileSync = fs.readFileSync,
} = {}) {
  const katabump = isKatabumpHost(env, hostname);
  const heroku = Boolean(env?.DYNO);
  const render = Boolean(env?.RENDER || env?.RENDER_SERVICE_ID);

  const limits = [];

  const cgroupMB = readCgroupMemoryLimitMB(readFileSync, totalMemBytes);
  if (cgroupMB && cgroupMB > 0) limits.push({ mb: cgroupMB, source: 'cgroup' });

  // Pterodactyl sets SERVER_MEMORY in MB (0 means unlimited)
  const serverMemoryMB = Number.parseInt(String(env?.SERVER_MEMORY || ''), 10);
  if (Number.isFinite(serverMemoryMB) && serverMemoryMB > 0) {
    limits.push({ mb: serverMemoryMB, source: 'SERVER_MEMORY' });
  }

  if (limits.length === 0) {
    if (katabump) limits.push({ mb: 308, source: 'katabump-default' });
    else if (heroku) limits.push({ mb: 512, source: 'heroku-default' });
    else if (render) limits.push({ mb: 512, source: 'render-default' });
  }

  const totalMB = totalMemBytes > 0 ? Math.round(totalMemBytes / MB) : null;
  if (totalMB && totalMB > 0) limits.push({ mb: totalMB, source: 'os.totalmem' });

  limits.sort((a, b) => a.mb - b.mb);
  const effective = limits[0] || { mb: null, source: 'unknown' };
  const limitMB = effective.mb;

  let tier = 'normal';
  if (limitMB && limitMB <= ULTRA_LOW_RAM_MAX_MB) tier = 'ultra';
  else if (limitMB && limitMB <= LOW_RAM_MAX_MB) tier = 'low';

  const label = katabump
    ? 'katabump'
    : heroku
      ? 'heroku'
      : render
        ? 'render'
        : env?.P_SERVER_UUID
          ? 'pterodactyl'
          : effective.source;

  return { tier, limitMB, source: effective.source, label };
}

function enableRuntimeGc() {
  if (typeof global.gc === 'function') return true;
  try {
    v8.setFlagsFromString('--expose_gc');
    const exposed = vm.runInNewContext('gc');
    if (typeof exposed === 'function') {
      global.gc = exposed;
      return true;
    }
  } catch (_) {
    // Restricted V8 flags — continue cleanly without manual GC
  }
  return false;
}

function triggerLowRamGc() {
  if (typeof global.gc !== 'function') return false;
  try {
    global.gc();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Automatically tighten JUNE_* memory limits on low-RAM hosts (KataBump 308MB,
 * Heroku/Render 512MB, or any Linux container whose cgroup ceiling <= 640MB).
 * Never overwrites environment variables explicitly configured by the user.
 */
function applyHostMemoryProfile(options = {}) {
  const env = options.env || process.env;
  const disable = String(env.JUNE_AUTO_MEMORY_PROFILE || '').trim().toLowerCase();
  if (/^(0|false|no|off)$/.test(disable)) {
    return { applied: false, tier: 'disabled', limitMB: null, label: 'disabled', source: 'env', setKeys: [], gcEnabled: false };
  }

  const detected = detectHostMemory({ ...options, env });
  const preset = detected.tier === 'ultra'
    ? ULTRA_LOW_RAM_DEFAULTS
    : detected.tier === 'low'
      ? LOW_RAM_DEFAULTS
      : null;

  if (!preset) {
    return { applied: false, ...detected, setKeys: [], gcEnabled: typeof global.gc === 'function' };
  }

  const setKeys = [];
  for (const [key, value] of Object.entries(preset)) {
    if (env[key] === undefined || String(env[key]).trim() === '') {
      env[key] = value;
      setKeys.push(key);
    }
  }

  const gcEnabled = options.skipGcEnable ? typeof global.gc === 'function' : enableRuntimeGc();
  return { applied: true, ...detected, setKeys, gcEnabled };
}

module.exports = {
  envInt,
  trimMap,
  trimSet,
  registerMemoryCleaner,
  runMemoryCleaners,
  maxMediaBytes,
  configureAxiosMemoryLimits,
  streamToBuffer,
  readCgroupMemoryLimitMB,
  isKatabumpHost,
  detectHostMemory,
  enableRuntimeGc,
  triggerLowRamGc,
  applyHostMemoryProfile,
  ULTRA_LOW_RAM_DEFAULTS,
  LOW_RAM_DEFAULTS,
};
