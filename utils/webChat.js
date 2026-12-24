/**
 * June-X Ultra — Web Chat server (utils/webChat.js)
 *
 * Attaches an owner-only chat page to the existing keep-alive Express server,
 * so you can read and send WhatsApp messages from a browser tab.
 *
 * Routes added:
 *   GET  /login          password login page                  (public)
 *   POST /login          password check → session cookie      (public)
 *   GET  /chat           chat UI                              (auth)
 *   GET  /api/status     connection status + logged-out flag  (auth)
 *   GET  /api/chats      recent chats (avatars, phonebook)    (auth)
 *   GET  /api/messages   messages for one chat + presence     (auth)
 *   GET  /api/search     full-text message search             (auth)
 *   GET  /api/media      download a media message             (auth)
 *   GET  /api/avatar     profile picture                      (auth)
 *   POST /api/send       send text or media (quoted replies)   (auth)
 *   POST /api/typing     "owner is typing…" presence          (auth)
 *   POST /api/react      add/remove an emoji reaction          (auth)
 *   POST /api/logout     end session                          (auth)
 *
 * Chat identity: a person's LID and PN jids are merged into one chat (the
 *   mapping is shared with the bot via utils/jidHelper.js).
 *
 * Auth: set WEB_PASSWORD in the environment. If it is not set, a random
 * password is generated at boot and printed once to the console — the chat
 * UI is never exposed without a password.
 *
 * Privacy: message bodies are never written to the console. Media is only
 * downloaded on demand, straight from the in-memory message store, and
 * cached briefly in memory (never written to disk).
 *
 * attachChatUI() returns a handle used by index.js to feed the module:
 *   { logMessage(msg), handlePresenceUpdate(id, presences),
 *     handleMessageUpdate(updates), handleReactions(list), handleReceiptUpdate(receipts),
 *     handleLidMapping(mapping) }
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { spawn } = require('child_process');
const pollCrypto = require('./webChatPoll');
const {
    unwrapMessage, extractMedia, slimMessage, msgTs, STATUS, normalizeStatus,
    extractMessageStatus, cleanDisplayName, applyReaction, quotedFromContext,
    quotedDescriptor, editedTextFromProtocol, digits, msgSenderOf, protoTypeOf, secretEditOf,
    messageText, mediaKindOf, isSilentRow, extractMentions, isSystemStub,
    isSystemNoticeText, normalizeStubNoticeText, forwardedNewsletterOf,
    memberLabelOf, statusMentionOf, groupInviteOf, callLogInfoOf, isForwardedMsg, isViewOnceMsg, viewOnceInfo, viewOnceLabel, toLongNumber,
} = require('./webChatText');
const { decryptEdit } = require('./msgSecret');
const { proto: waProto } = require('@whiskeysockets/baileys');
const { createWebChatStore } = require('./webChatStore');

const PUBLIC_DIR = path.join(__dirname, 'webchat', 'public');
const PAGE_PATH = path.join(PUBLIC_DIR, 'index.html');
const LOGIN_PATH = path.join(PUBLIC_DIR, 'login.html');
const SESSION_COOKIE = 'june_web_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;   // 12 h
const MAX_SESSIONS = 100;
const MAX_TEXT_LEN = 4000;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;     // decoded upload cap
const MAX_GROUP_NAME_FETCHES = 25;
const MEDIA_CACHE_TTL_MS = 30 * 60 * 1000;
const MEDIA_CACHE_MAX_ENTRIES = 100;
const MEDIA_CACHE_MAX_BYTES = 200 * 1024 * 1024;
const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const AVATAR_CACHE_MAX = 200;
const PRESENCE_TTL_MS = 20 * 1000;
const JID_RE = /^[0-9]{5,20}@(s\.whatsapp\.net|g\.us|lid|newsletter|bot)$/;
const MSG_ID_RE = /^[A-Za-z0-9!#$%&'*+.^_|~=-]{1,128}$/;
const META_AI_DIGITS = '13135550002';
const META_AI_LID = '867051314767696@lid';
const META_AI_PN_JID = '13135550002@s.whatsapp.net';

function isMetaAiJid(jid) {
    const s = String(jid || '').trim();
    if (!s) return false;
    return digits(s) === META_AI_DIGITS || s === META_AI_LID;
}

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>June-X · Login</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    background: radial-gradient(circle at 20% 30%, #0a0f1e, #03060c);
    font-family: 'Inter', -apple-system, 'Segoe UI', system-ui, sans-serif;
    color: #e2f0ff; height: 100vh;
    display: flex; align-items: center; justify-content: center;
  }
  .card {
    background: rgba(10, 20, 28, 0.85);
    border: 1px solid rgba(0, 255, 224, 0.2);
    box-shadow: 0 0 15px rgba(0, 255, 224, 0.2), 0 8px 20px rgba(0,0,0,0.2);
    padding: 2rem; width: 90%; max-width: 360px; text-align: center;
  }
  .brand {
    font-family: 'JetBrains Mono', monospace; font-weight: 700; font-size: 1.4rem;
    background: linear-gradient(135deg, #00ffe0, #ff6b35);
    -webkit-background-clip: text; background-clip: text; color: transparent;
    margin-bottom: 1.5rem;
  }
  input {
    width: 100%; padding: 0.7rem 0.9rem; margin-bottom: 0.8rem;
    background: rgba(0,0,0,0.35); border: 1px solid rgba(0,255,224,0.25);
    color: #e2f0ff; font-size: 0.95rem; outline: none; border-radius: 2px;
  }
  input:focus { border-color: #00ffe0; }
  button {
    width: 100%; padding: 0.7rem; cursor: pointer;
    background: rgba(0,255,224,0.12); color: #00ffe0;
    border: 1px solid rgba(0,255,224,0.4);
    font-size: 0.85rem; letter-spacing: 2px; text-transform: uppercase;
  }
  button:hover { background: rgba(0,255,224,0.22); }
  #err { color: #e94560; font-size: 0.8rem; min-height: 1.2rem; margin-top: 0.6rem; }
</style>
</head>
<body>
  <form class="card" id="form">
    <div class="brand">June-X</div>
    <input id="pw" type="password" placeholder="web password" autocomplete="current-password" autofocus>
    <button type="submit">enter</button>
    <div id="err"></div>
  </form>
<script>
document.getElementById('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = document.getElementById('err');
  err.textContent = '';
  try {
    const r = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('pw').value })
    });
    if (r.ok) { window.location = '/chat'; return; }
    err.textContent = 'wrong password';
  } catch (_) {
    err.textContent = 'network error';
  }
});
</script>
</body>
</html>`;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCookies(req) {
    const out = {};
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
        const i = part.indexOf('=');
        if (i === -1) continue;
        const key = part.slice(0, i).trim();
        if (!key) continue;
        const val = part.slice(i + 1).trim();
        try { out[key] = decodeURIComponent(val); } catch (_) { out[key] = val; }
    }
    return out;
}

function withTimeout(promise, ms) {
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
            const t = setTimeout(() => reject(new Error('timeout')), ms);
            t.unref?.();
        }),
    ]);
}

// Lazy require: Baileys is already loaded by index.js in production, and this
// keeps the module loadable in tests without the full Baileys dependency tree.
async function defaultDownloadMedia(content, kind) {
    const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
    const stream = await downloadContentFromMessage(content, kind);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
}

const MAX_VOICE_BYTES = 10 * 1024 * 1024;

// Run ffmpeg with stdin input and return its stdout. The binary is resolved
// by utils/ffmpegPath.js (system ffmpeg first, then the runtime-provisioned one).
function runFfmpeg(args, input) {
    return new Promise((resolve, reject) => {
        let bin = 'ffmpeg';
        try {
            const resolveFfmpeg = require('./media/ffmpegPath');
            bin = (typeof resolveFfmpeg === 'function' ? resolveFfmpeg() : resolveFfmpeg?.getFfmpegPath?.()) || 'ffmpeg';
        } catch (_) {
            try { bin = require('./ffmpegPath')() || 'ffmpeg'; } catch (_) {}
        }
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        const out = [];
        let errText = '';
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch (_) {}
            reject(new Error('audio conversion timed out'));
        }, 30000);
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => { if (errText.length < 2000) errText += d.toString(); });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(Buffer.concat(out));
            else reject(new Error('ffmpeg failed: ' + errText.slice(-200)));
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

// Browser recording (webm/opus, mp4, ...) -> WhatsApp voice format (mono OGG/Opus)
// plus 16 kHz mono PCM for duration and waveform analysis.
async function defaultConvertAudio(buf) {
    const base = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ac', '1'];
    const opus = await runFfmpeg([...base, '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', 'pipe:1'], buf);
    const pcm = await runFfmpeg([...base, '-ar', '16000', '-f', 's16le', 'pipe:1'], buf);
    return { opus, pcm };
}

// 64 bars, each the peak amplitude of its slice, scaled to WhatsApp's 0–99.
function waveformFromPcm(pcm, bars = 64) {
    const out = new Uint8Array(bars);
    const samples = Math.floor(pcm.length / 2);
    if (!samples) return out;
    const per = Math.max(1, Math.floor(samples / bars));
    for (let b = 0; b < bars; b++) {
        let peak = 0;
        const end = Math.min(samples, b * per + per);
        for (let i = b * per; i < end; i++) {
            const v = Math.abs(pcm.readInt16LE(i * 2));
            if (v > peak) peak = v;
        }
        out[b] = Math.min(99, Math.round((peak / 32768) * 99));
    }
    return out;
}

// Voice note = PTT audio with duration + waveform. Built the same way the
// Baileys voice-note guide describes: prepare the upload, patch the
// AudioMessage, generate the message and relay it (a plain sendMessage with
// ptt renders the waveform as a flat line on some clients).
async function defaultSendVoice(sock, jid, opus, { seconds, waveform, quoted }) {
    const baileys = require('@whiskeysockets/baileys');
    const media = await baileys.prepareWAMessageMedia(
        { audio: opus, mimetype: 'audio/ogg; codecs=opus', ptt: true },
        { upload: sock.waUploadToServer }
    );
    const audioMessage = {
        ...media.audioMessage,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds,
        waveform,
    };
    const msg = baileys.generateWAMessageFromContent(jid, { audioMessage }, {
        userJid: sock.user.id,
        ...(quoted ? { quoted } : {}),
    });
    await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    return msg;
}

function defaultMsgId(sock) {
    try {
        return require('@whiskeysockets/baileys').generateMessageIDV2(sock?.user?.id);
    } catch (_) {
        return crypto.randomBytes(10).toString('hex').toUpperCase();
    }
}

/**
 * Send a buffer honouring HTTP Range requests. Audio/video players (iOS Safari
 * in particular) need 206 partial responses to seek and to learn the duration;
 * without them voice-note progress bars stay stuck.
 */
function sendWithRange(req, res, buf) {
    const total = buf.length;
    res.setHeader('Accept-Ranges', 'bytes');
    const header = req.headers.range;
    if (!header) {
        res.setHeader('Content-Length', total);
        return res.end(buf);
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
    if (!m || (m[1] === '' && m[2] === '')) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
    }
    let start;
    let end;
    if (m[1] === '') {                       // suffix: last N bytes
        const n = Number(m[2]);
        start = Math.max(0, total - n);
        end = total - 1;
    } else {
        start = Number(m[1]);
        end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
    }
    if (total === 0 || start >= total || start > end) {
        res.setHeader('Content-Range', `bytes */${total}`);
        return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
    return res.end(buf.subarray(start, end + 1));
}

function attachChatUI(app, deps) {
    const getSock = deps.getSock || (() => global.currentSock || null);
    const getBotState = deps.getBotState || (() => global.botState || 'unknown');
    const store = deps.store || null;
    const log = deps.log || console.log;
    const downloadMedia = deps.downloadMedia || defaultDownloadMedia;
    const convertAudio = deps.convertAudio || defaultConvertAudio;
    const sendVoice = deps.sendVoice || defaultSendVoice;
    const newMsgId = deps.newMsgId || defaultMsgId;

    const chatStore = deps.chatStore || createWebChatStore({
        dbPath: path.join(__dirname, '..', 'database', 'webchat.db'),
        phonebookPath: path.join(__dirname, '..', 'database', 'webchat-phonebook.json'),
        log,
    });

    // Real-time Server-Sent Events hub so browsers receive instant updates
    // without heavy polling loops.
    const sseClients = new Set();
    const MAX_SSE_CLIENTS = 50;
    function emitEvent(type, payload = {}) {
        if (!sseClients.size) return;
        const chunk = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const res of [...sseClients]) {
            try {
                res.write(chunk);
            } catch (_) {
                sseClients.delete(res);
            }
        }
    }
    const sseHeartbeat = setInterval(() => {
        for (const res of [...sseClients]) {
            try { res.write(': ping\n\n'); } catch (_) { sseClients.delete(res); }
        }
    }, 25 * 1000);
    sseHeartbeat.unref?.();

    // Strip Baileys multi-device ":N" suffix (e.g. "23480...:0@s.whatsapp.net" -> "23480...@s.whatsapp.net",
    // "147...:12@lid" -> "147...@lid") so receipts, blocklist items, and messages always key identically.
    function stripDeviceJid(jid) {
        const s = String(jid || '').trim();
        if (!s) return '';
        const at = s.indexOf('@');
        if (at <= 0) return s;
        const user = s.slice(0, at);
        const domain = s.slice(at + 1);
        const colon = user.indexOf(':');
        return colon > 0 ? `${user.slice(0, colon)}@${domain}` : s;
    }

    // LID ↔ PN identity map. WhatsApp is moving DMs to LID addressing, so one
    // person can appear as both 234…@s.whatsapp.net and 711…@lid. The bot
    // already keeps this mapping (utils/jidHelper.js → SQLite lid_map, shared
    // with every command); reuse it instead of keeping a second copy. Tests
    // inject a lightweight in-memory jidMap with the same interface.
    let jidMap = deps.jidMap || null;
    function getJidMap() {
        if (jidMap) return jidMap;
        const helper = require('./jidHelper');
        const isLid = (j) => helper.isLidJid(j);
        const isPn = (j) => helper.isPnJid(j);
        jidMap = {
            link(a, b) {
                try {
                    const na = stripDeviceJid(a);
                    const nb = stripDeviceJid(b);
                    let lid = null, pn = null;
                    if (isLid(na) && isPn(nb)) { lid = na; pn = nb; }
                    else if (isLid(nb) && isPn(na)) { lid = nb; pn = na; }
                    else return;
                    helper.rememberLidMapping(lid, pn);
                } catch (_) {}
            },
            pnForLid(lid) {
                try {
                    const pn = helper.normalizeJidWithLid(stripDeviceJid(lid));
                    return pn && isPn(pn) ? stripDeviceJid(pn) : null;
                } catch (_) { return null; }
            },
            lidForPn(pn) {
                try {
                    const user = helper.jidUser(stripDeviceJid(pn));
                    const lidUser = user && helper.getLidMappingValue(user, 'pnToLid');
                    return lidUser ? `${lidUser}@lid` : null;
                } catch (_) { return null; }
            },
            canonical(jid) {
                const j = stripDeviceJid(jid);
                if (isLid(j)) return this.pnForLid(j) || j;
                return j;
            },
            related(jid) {
                const j = stripDeviceJid(jid);
                const out = j ? [j] : [];
                try {
                    if (isLid(j)) { const pn = this.pnForLid(j); if (pn && !out.includes(pn)) out.push(pn); }
                    else if (isPn(j)) { const lid = this.lidForPn(j); if (lid && !out.includes(lid)) out.push(lid); }
                } catch (_) {}
                return out;
            },
            async enrich(jid, sock) {
                // Best-effort live lookup in Baileys' signal store; persists
                // into the shared lid_map so the whole bot benefits.
                try {
                    const j = stripDeviceJid(jid);
                    if (isLid(j)) { await helper.resolvePhone(sock, j); return; }
                    const lm = sock?.signalRepository?.lidMapping;
                    if (isPn(j) && lm && typeof lm.getLIDForPN === 'function') {
                        const lid = await lm.getLIDForPN(j);
                        if (lid) this.link(lid, j);
                    }
                } catch (_) {}
            },
        };
        return jidMap;
    }

    // Password: WEB_PASSWORD env var, otherwise a random one printed once.
    let webPassword = process.env.WEB_PASSWORD ? String(process.env.WEB_PASSWORD) : null;
    if (!webPassword) {
        webPassword = crypto.randomBytes(5).toString('hex');
        log(`[ WEB ] Chat UI ready at /chat — WEB_PASSWORD not set, using generated password: ${webPassword}`, 'yellow');
    } else {
        log('[ WEB ] Chat UI ready at /chat (password from WEB_PASSWORD)', 'cyan');
    }

    const sessions = new Map();    // token -> expiry ts
    const groupNames = new Map();  // groupJid -> subject
    const presenceMap = new Map(); // jid -> { presence, ts }
    const lastSeenMap = new Map(); // jid -> ms timestamp (WhatsApp "last seen")
    const subscribed = new Map();  // jid -> ts of last presenceSubscribe
    const mediaCache = new Map();  // `${jid}|${msgId}` -> { buf, mime, fileName, kind, size, ts }
    let mediaCacheBytes = 0;
    const avatarCache = new Map(); // jid -> { buf, mime, ts }
    const jsonParser = express.json({ limit: '64kb' });
    const sendParser = express.json({ limit: '25mb' }); // room for base64 media
    const readMarked = new Set(); // `${jid}|${msgId}` already sent read receipts this session

    // Expire old sessions periodically.
    setInterval(() => {
        const now = Date.now();
        for (const [token, exp] of sessions) if (exp <= now) sessions.delete(token);
    }, 10 * 60 * 1000).unref?.();

    function requireAuth(req, res, next) {
        const token = parseCookies(req)[SESSION_COOKIE];
        const exp = token ? sessions.get(token) : null;
        if (exp && exp > Date.now()) return next();
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ ok: false, error: 'unauthorized' });
        }
        return res.redirect('/login');
    }

    function issueSession(res) {
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        const token = crypto.randomBytes(24).toString('hex');
        sessions.set(token, Date.now() + SESSION_TTL_MS);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`);
    }

    const ASSET_VERSION = Date.now().toString(36);

    function serveChatPage(req, res) {
        fs.readFile(PAGE_PATH, 'utf8', (err, html) => {
            if (err) return res.status(500).send('Web Chat page is missing');
            // Bust stale mobile browser caches immediately after every VPS update.
            const stamped = html.replace(
                /(\/webchat-assets\/(?:css|js)\/[^"'?]+)(?=["'])/g,
                `$1?v=${ASSET_VERSION}`
            );
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
            res.send(stamped);
        });
    }

    function serveLoginPage(req, res) {
        if (fs.existsSync(LOGIN_PATH)) {
            fs.readFile(LOGIN_PATH, 'utf8', (err, html) => {
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache');
                res.send(err ? LOGIN_PAGE : html);
            });
            return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(LOGIN_PAGE);
    }

    // Group subjects are fetched in the background so /api/chats never blocks.
    function refreshGroupNames(chats) {
        const sock = getSock();
        if (!sock || typeof sock.groupMetadata !== 'function') return;
        for (const c of chats) {
            if (!c?.jid || !c.isGroup || groupNames.has(c.jid)) continue;
            Promise.resolve()
                .then(() => withTimeout(sock.groupMetadata(c.jid), 4000))
                .then((meta) => {
                    if (meta?.subject) {
                        if (groupNames.size > 500) groupNames.delete(groupNames.keys().next().value);
                        groupNames.set(c.jid, meta.subject);
                    }
                })
                .catch(() => {});
        }
    }

    /* ── presence (typing indicators) ───────────────────────────────────── */

    function handlePresenceUpdate(id, presences) {
        try {
            if (!id || !presences) return;
            let anyComposing = false;
            for (const [jid, data] of Object.entries(presences)) {
                const last = data?.lastKnownPresence;
                if (!last) continue;
                presenceMap.set(jid, { presence: last, ts: Date.now() });
                if (data.lastSeen) lastSeenMap.set(jid, Number(data.lastSeen) * 1000);
                if (last === 'composing') anyComposing = true;
            }
            // For groups, expose a chat-level indicator: composing if anyone is.
            if (String(id).endsWith('@g.us')) {
                presenceMap.set(id, { presence: anyComposing ? 'composing' : 'paused', ts: Date.now() });
            }
            emitEvent('presence', { jid: canonicalChat(id) });
        } catch (_) {}
    }

    function getPresence(jid) {
        const p = presenceMap.get(jid);
        if (!p) return null;
        if (Date.now() - p.ts > PRESENCE_TTL_MS) {
            presenceMap.delete(jid);
            return null;
        }
        return p.presence;
    }

    /* ── message status (ticks), reactions, read receipts ───────────────── */

    // Opening a chat marks its incoming messages read → the sender's app
    // shows blue ticks. Keys are deduped for the lifetime of this session.
    function markChatRead(jid, msgs) {
        try {
            // Read state is keyed by the canonical chat so LID/PN twins share it.
            const canon = getJidMap().canonical(jid);
            chatStore.setRead(canon, Date.now());
            chatStore.clearSyncedUnread?.(getJidMap().related(canon));
            chatStore.setFlag(canon, 'manual_unread', false);
            const sock = getSock();
            if (!sock || typeof sock.readMessages !== 'function') return;
            if (readMarked.size > 5000) readMarked.clear();
            const keys = [];
            for (const m of msgs) {
                if (!m?.key || m.key.fromMe || m.message?.reactionMessage) continue;
                const k = `${m.key.remoteJid}|${m.key.id}`;
                if (readMarked.has(k)) continue;
                readMarked.add(k);
                keys.push(m.key);
                if (keys.length >= 50) break;
            }
            if (keys.length) Promise.resolve(sock.readMessages(keys)).catch(() => {});
        } catch (_) {}
    }

    // Messages often carry the chat's or sender's other address (LID ↔ PN) — learn both.
    function linkKey(key) {
        try {
            if (key?.remoteJid && key?.remoteJidAlt) getJidMap().link(key.remoteJid, key.remoteJidAlt);
            if (key?.participant && key?.participantAlt) getJidMap().link(key.participant, key.participantAlt);
        } catch (_) {}
    }

    function reactionSender(stanzaKey) {
        if (!stanzaKey) return 'unknown';
        if (stanzaKey.fromMe) return 'me';
        if (stanzaKey.participantAlt) return stanzaKey.participantAlt;
        if (stanzaKey.participant) return stanzaKey.participant;
        return stanzaKey.remoteJid || 'unknown';
    }

    function isReactionFromMe(stanzaKey, sender) {
        if (stanzaKey?.fromMe === true || sender === 'me') return true;
        const d = digits(sender || stanzaKey?.participant || '');
        if (!d) return false;
        return myDigits().has(d);
    }

    function normalizeReactionSenderKey(sender, stanzaKey) {
        if (isReactionFromMe(stanzaKey, sender)) return 'me';
        const raw = String(stanzaKey?.participantAlt || stanzaKey?.participant || sender || '').trim();
        if (!raw || raw === 'unknown') return 'unknown';
        return canonicalChat(raw) || raw;
    }

    function dedupeReactionSenders(reactionsList, canonSender, isMe) {
        if (!Array.isArray(reactionsList)) return [];
        const mine = isMe ? myDigits() : null;
        const aliases = isMe ? null : new Set(getJidMap().related(canonSender));
        return reactionsList
            .map((r) => ({
                emoji: r.emoji,
                senders: (r.senders || []).filter((s) => {
                    if (s === canonSender) return false;
                    if (isMe && (s === 'me' || (mine && mine.has(digits(s))))) return false;
                    if (aliases && (aliases.has(s) || aliases.has(canonicalChat(s)))) return false;
                    return true;
                }),
            }))
            .filter((r) => r.senders.length > 0);
    }

    function resolveStubActorName(jid) {
        const canon = canonicalChat(jid);
        if (isMetaAiJid(canon)) return { name: 'Meta AI', isPush: false };
        const entry = chatStore.phonebookEntry?.(canon);
        if (entry?.name) return { name: entry.name, isPush: !entry.saved };
        const push = cleanDisplayName(notifyNames.get(canon) || notifyNames.get(jid) || chatStore.senderName?.(jid) || '');
        if (push) return { name: push, isPush: true };
        return null;
    }

    function lookupMessageText(chatJid, msgId) {
        const id = String(msgId || '');
        if (!id) return '';
        const related = getJidMap().related(chatJid);
        if (store?.messages) {
            for (const rj of related) {
                const m = store.messages.get(rj)?.get(id);
                if (m) {
                    const meta = chatStore.getMsgMeta(rj, id);
                    if (meta?.editText) return String(meta.editText);
                    const t = messageText(m, { resolveName: resolveStubActorName });
                    if (t) return t;
                }
            }
        }
        for (const rj of related) {
            const idx = chatStore.getIndexed?.(rj, id);
            if (idx?.text) return idx.text;
        }
        return '';
    }

    function findStoredChatForMsgId(msgId) {
        const id = String(msgId || '');
        if (!id) return null;
        try {
            if (store?.messages) {
                for (const [chatKey, map] of store.messages.entries()) {
                    if (chatKey === 'status@broadcast') continue;
                    if (map && map.has(id)) return String(chatKey);
                }
            }
        } catch (_) {}
        try {
            return chatStore.findChatByMsgId?.(id) || null;
        } catch (_) {
            return null;
        }
    }

    function pickBestStatus(prev, next) {
        const a = normalizeStatus(prev);
        const b = normalizeStatus(next);
        if (b == null) return a;
        if (a == null) return b;
        if (b > 0 && a === 0) return b;
        if (a > 0 && b === 0) return a;
        return Math.max(a, b);
    }

    function mergeMsgMeta(prev, next) {
        if (!prev) return next;
        if (!next) return prev;
        return {
            status: pickBestStatus(prev.status, next.status),
            reactions: (Array.isArray(prev.reactions) && prev.reactions.length) ? prev.reactions : (next.reactions || []),
            edited: !!(prev.edited || next.edited),
            deleted: !!(prev.deleted || next.deleted),
            quoted: prev.quoted || next.quoted || null,
            editText: prev.editText ?? next.editText ?? null,
            poll: prev.poll || next.poll || null,
            pollSecret: prev.pollSecret || next.pollSecret || null,
            messageSecret: prev.messageSecret || next.messageSecret || null,
            viewOnce: (prev.viewOnce?.opened ? prev.viewOnce : (next.viewOnce?.opened ? next.viewOnce : (prev.viewOnce || next.viewOnce || null))),
            system: !!(prev.system || next.system),
            forwarded: !!(prev.forwarded || next.forwarded),
            channel: prev.channel || next.channel || null,
            mentions: (Array.isArray(prev.mentions) && prev.mentions.length) ? prev.mentions : (next.mentions || []),
            memberLabel: prev.memberLabel || next.memberLabel || null,
            statusMention: prev.statusMention || next.statusMention || null,
            groupInvite: prev.groupInvite || next.groupInvite || null,
            starred: !!(prev.starred || next.starred),
        };
    }

    function recordStatusMeta(chatJid, msgId, rawStatus) {
        const st = normalizeStatus(rawStatus);
        const canon = canonicalChat(chatJid);
        if (st == null || !canon || !msgId) return false;
        const id = String(msgId);
        const prev = chatStore.getMsgMeta(canon, id)?.status;
        if (prev == null || (st === STATUS.ERROR && prev !== STATUS.ERROR) || st > prev) {
            chatStore.setMsgMeta(canon, id, { status: st });
            return true;
        }
        return false;
    }

    function isKnownIncomingMsg(targets, msgId) {
        const id = String(msgId || '');
        if (!id) return false;
        const jm = getJidMap();
        for (const t of targets || []) {
            for (const rj of jm.related(t)) {
                const m = store?.messages?.get(rj)?.get(id);
                if (m) return m.key?.fromMe === false;
                const idx = chatStore.getIndexed?.(rj, id);
                if (idx) return idx.fromMe === false;
            }
        }
        return false;
    }

    function resolveReceiptTargets(rawRemoteJid, msgId) {
        const cleanRemote = stripDeviceJid(rawRemoteJid);
        let chatJid = canonicalChat(cleanRemote);
        const storedChat = findStoredChatForMsgId(msgId);
        const storedCanon = storedChat ? canonicalChat(storedChat) : null;
        if (storedCanon && storedCanon !== chatJid) {
            const oneLidOnePn =
                (cleanRemote.endsWith('@lid') && storedCanon.endsWith('@s.whatsapp.net')) ||
                (cleanRemote.endsWith('@s.whatsapp.net') && storedCanon.endsWith('@lid'));
            if (oneLidOnePn) {
                getJidMap().link(cleanRemote, storedCanon);
                chatJid = canonicalChat(cleanRemote);
            }
        }
        const targets = new Set();
        if (chatJid) targets.add(chatJid);
        if (storedCanon) targets.add(storedCanon);
        return { chatJid, storedCanon, targets: Array.from(targets) };
    }

    function applyReactionUpdate(chatJid, msgId, emoji, sender, opts) {
        const canonChat = canonicalChat(chatJid);
        const fromMe = opts?.fromMe === true || isReactionFromMe(opts?.key, sender);
        const normSender = fromMe ? 'me' : normalizeReactionSenderKey(sender, opts?.key);
        const pushClean = !fromMe ? cleanDisplayName(opts?.senderName || '') : '';
        if (pushClean && normSender && normSender !== 'unknown' && !normSender.endsWith('@g.us')) {
            if (!notifyNames.has(normSender)) notifyNames.set(normSender, pushClean);
        }
        const meta = chatStore.getMsgMeta(canonChat, msgId) || {};
        // Strip any prior LID/PN alias of the same reactor before applying the new emoji.
        const cleanedPrev = dedupeReactionSenders(meta.reactions, normSender, fromMe);
        const reactions = applyReaction(cleanedPrev, emoji, normSender);
        chatStore.setMsgMeta(canonChat, msgId, { reactions });
        const cleanEmoji = typeof emoji === 'string' ? emoji.trim() : '';
        if (cleanEmoji) {
            const targetText = opts?.targetText || lookupMessageText(canonChat, msgId);
            const senderName = fromMe
                ? ''
                : (pushClean ||
                    chatDisplayName(normSender, null) ||
                    (normSender && normSender !== 'unknown' ? String(normSender).split('@')[0].split(':')[0] : ''));
            chatStore.setLastReaction?.(canonChat, {
                emoji: cleanEmoji,
                fromMe,
                sender: normSender,
                senderName,
                msgId: String(msgId),
                targetText,
                ts: toTsMs(opts?.ts) || Date.now(),
            });
        } else {
            chatStore.clearLastReactionIfMatch?.(canonChat, msgId, normSender);
            if (sender && sender !== normSender) chatStore.clearLastReactionIfMatch?.(canonChat, msgId, sender);
        }
        return reactions;
    }

    // messages.update — delivery/read receipts (ticks); some builds also
    // deliver reactions or poll votes through here.
    function markViewOnceOpened(chatJid, msgId) {
        if (!chatJid || !msgId) return;
        for (const rj of getJidMap().related(chatJid)) {
            const meta = chatStore.getMsgMeta(rj, msgId);
            if (meta?.viewOnce && !meta.viewOnce.opened) {
                const updated = { ...meta.viewOnce, opened: true, canView: false };
                chatStore.setMsgMeta(rj, msgId, { viewOnce: updated });
                chatStore.updateIndexText?.(rj, msgId, viewOnceLabel(updated));
                chatStore.updateChatPreviewForMsg?.(rj, msgId, viewOnceLabel(updated));
            }
        }
    }

    function handleMessageUpdate(updates) {
        try {
            for (const { key, update } of updates || []) {
                if (!key?.id || !key?.remoteJid) continue;
                linkKey(key);
                const msgId = String(key.id);
                const { chatJid, targets } = resolveReceiptTargets(key.remoteJid, msgId);
                const st = normalizeStatus(update?.status);
                const hasReactions = Array.isArray(update?.reactions) || (update?.reaction && typeof update.reaction === 'object');
                let statusChanged = false;
                if (st != null) {
                    let anyBlocked = false;
                    for (const t of targets) {
                        const changed = recordStatusMeta(t, msgId, st);
                        if (changed) statusChanged = true;
                        if (st === STATUS.PLAYED) markViewOnceOpened(t, msgId);
                        if (st >= STATUS.DELIVERY_ACK && isBlockedChat(t)) anyBlocked = true;
                        if (changed) {
                            emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status: st } });
                        }
                    }
                    if (anyBlocked) {
                        refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
                    }
                    if (chatJid && chatJid.endsWith('@lid')) {
                        resolveLidViaSocket(chatJid, getSock()).then((pn) => {
                            if (pn && pn !== chatJid) {
                                if (recordStatusMeta(pn, msgId, st)) {
                                    emitEvent('chats', { jid: pn, statusUpdate: { id: msgId, status: st } });
                                    emitEvent('message', { jid: pn, statusUpdate: { id: msgId, status: st } });
                                }
                            }
                        }).catch(() => {});
                    }
                }
                if (Array.isArray(update?.reactions)) {
                    for (const r of update.reactions) {
                        applyReactionUpdate(chatJid, msgId, r?.text || '', reactionSender(r?.key), {
                            key: r?.key,
                            ts: r?.senderTimestampMs,
                        });
                    }
                } else if (update?.reaction && typeof update.reaction === 'object') {
                    const r = update.reaction;
                    applyReactionUpdate(chatJid, msgId, r.text || '', reactionSender(r.key || key), {
                        key: r.key || key,
                        ts: r.senderTimestampMs,
                    });
                }
                if (statusChanged || hasReactions || st == null) {
                    const payloadExtra = (st != null && statusChanged) ? { statusUpdate: { id: msgId, status: st } } : {};
                    for (const t of targets) emitEvent('message', { jid: t, ...payloadExtra });
                }
            }
        } catch (_) {}
    }

    // messages.reaction — Baileys emits { key: reactedToKey, reaction: { ...reactionMessage, key: stanzaKey } }.
    // reaction.text is the emoji (empty = removed); reaction.key identifies the reactor.
    function handleReactions(list) {
        try {
            for (const item of list || []) {
                const reactedTo = item?.key;
                const reaction = item?.reaction || {};
                if (!reactedTo?.id || !reactedTo?.remoteJid) continue;
                linkKey(reactedTo);
                linkKey(reaction?.key);
                // Same canonical chat address as the message rows (a contact may be addressed by LID).
                const chatJid = canonicalChat(reactedTo.remoteJid);
                applyReactionUpdate(
                    chatJid,
                    String(reactedTo.id),
                    typeof reaction.text === 'string' ? reaction.text : '',
                    reactionSender(reaction.key),
                    {
                        key: reaction.key,
                        ts: reaction.senderTimestampMs || item?.ts,
                        senderName: item?.pushName || '',
                    }
                );
                emitEvent('message', { jid: chatJid });
                emitEvent('chats', { jid: chatJid });
            }
        } catch (_) {}
    }

    // message-receipt.update — per-participant receipts (this is how group
    // messages get ticks; messages.update carries no status for groups).
    // Baileys v7 emits timestamp fields (receiptTimestamp / readTimestamp / playedTimestamp)
    // rather than receipt.type, so inspect both shapes.
    function handleReceiptUpdate(receipts) {
        try {
            for (const { key, receipt } of receipts || []) {
                if (!key?.id || !key?.remoteJid) continue;
                linkKey(key);
                const type = receipt?.type;
                const playedTs = toLongNumber(receipt?.playedTimestamp);
                const readTs = toLongNumber(receipt?.readTimestamp);
                const isPlayed = type === 'played' || type === 'played-self' || playedTs > 0;
                const isRead = type === 'read' || type === 'read-self' || readTs > 0;
                const msgId = String(key.id);
                const { targets } = resolveReceiptTargets(key.remoteJid, msgId);
                if (isPlayed) {
                    for (const t of targets) markViewOnceOpened(t, msgId);
                }
                if (!key.fromMe) {
                    if (isPlayed) {
                        for (const t of targets) {
                            emitEvent('message', { jid: t });
                            emitEvent('chats', { jid: t });
                        }
                    }
                    continue;
                }
                const status = isPlayed
                    ? STATUS.PLAYED
                    : (isRead ? STATUS.READ : STATUS.DELIVERY_ACK);
                for (const t of targets) {
                    if (recordStatusMeta(t, msgId, status)) {
                        emitEvent('message', { jid: t, statusUpdate: { id: msgId, status } });
                        emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status } });
                    }
                }
            }
        } catch (_) {}
    }

    // Raw WhatsApp <receipt> stanza handler (ws 'CB:receipt').
    // Covers delivery/read receipts that Baileys' handleReceipt drops:
    //  - type="inactive" (delivered to recipient's backgrounded/secondary device)
    //  - type="delivery"
    //  - batched <item id="..."/> nodes inside <list> at content[1+] or directly under <receipt>
    function handleRawReceipt(node) {
        try {
            const attrs = node?.attrs;
            if (!attrs || !attrs.from) return 0;
            const rawFrom = String(attrs.from);
            if (rawFrom === 'status@broadcast' || rawFrom.endsWith('@broadcast') || rawFrom.endsWith('@newsletter')) return 0;
            const type = attrs.type;
            let status = null;
            if (type === undefined || type === '' || type === 'delivery' || type === 'inactive') {
                status = STATUS.DELIVERY_ACK;
            } else if (type === 'read' || type === 'read-self') {
                status = STATUS.READ;
            } else if (type === 'played' || type === 'played-self') {
                status = STATUS.PLAYED;
            } else {
                // Ignore retry, sender, hist_sync, peer_msg, server-error, enc_rekey_retry, etc.
                return 0;
            }

            const actorJid = String(attrs.participant || rawFrom);
            const actorDigits = digits(actorJid);
            const isNodeFromMe = Boolean(actorDigits && myDigits().has(actorDigits));

            // Collect attrs.id plus every nested <item id="..."/> (handles both <list><item/></list>
            // at any child index and direct <item/> children).
            const idSet = new Set();
            if (attrs.id) idSet.add(String(attrs.id));
            const collectIds = (children, depth) => {
                if (!Array.isArray(children) || depth > 3) return;
                for (const ch of children) {
                    if (!ch || typeof ch !== 'object') continue;
                    if (ch.tag === 'item' && ch.attrs?.id) idSet.add(String(ch.attrs.id));
                    if (Array.isArray(ch.content)) collectIds(ch.content, depth + 1);
                }
            };
            collectIds(node.content, 0);
            if (!idSet.size) return 0;

            const isGroup = rawFrom.endsWith('@g.us');
            const remoteJid = stripDeviceJid(!isNodeFromMe || isGroup ? rawFrom : String(attrs.recipient || ''));
            if (!remoteJid) return 0;

            if (isNodeFromMe) {
                // Receipts from our own devices (e.g. read-self / inactive on another device)
                // must never mark someone else's delivery/read ticks; only mark View-Once opened.
                if (status === STATUS.PLAYED) {
                    for (const msgId of idSet) {
                        const { targets } = resolveReceiptTargets(remoteJid, msgId);
                        for (const t of targets) {
                            markViewOnceOpened(t, msgId);
                            emitEvent('message', { jid: t });
                            emitEvent('chats', { jid: t });
                        }
                    }
                }
                return 0;
            }

            // A direct receipt from a recipient for our outgoing message has no attrs.recipient.
            if (attrs.recipient && !isGroup) return 0;

            let updated = 0;
            let anyBlocked = false;
            for (const msgId of idSet) {
                const { chatJid, targets } = resolveReceiptTargets(remoteJid, msgId);
                if (status === STATUS.PLAYED) {
                    for (const t of targets) markViewOnceOpened(t, msgId);
                }
                if (isKnownIncomingMsg(targets, msgId)) continue;
                for (const t of targets) {
                    if (recordStatusMeta(t, msgId, status)) {
                        updated++;
                        emitEvent('chats', { jid: t, statusUpdate: { id: msgId, status } });
                        emitEvent('message', { jid: t, statusUpdate: { id: msgId, status } });
                    }
                    if (status >= STATUS.DELIVERY_ACK && isBlockedChat(t)) anyBlocked = true;
                }
                if (chatJid && chatJid.endsWith('@lid')) {
                    resolveLidViaSocket(chatJid, getSock()).then((pn) => {
                        if (pn && pn !== chatJid && recordStatusMeta(pn, msgId, status)) {
                            emitEvent('chats', { jid: pn, statusUpdate: { id: msgId, status } });
                            emitEvent('message', { jid: pn, statusUpdate: { id: msgId, status } });
                        }
                    }).catch(() => {});
                }
            }
            if (anyBlocked) {
                refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
            }
            return updated;
        } catch (_) {
            return 0;
        }
    }

    // lid-mapping.update — Baileys reports { pn, lid } for one person.
    // Saved contact names from the address book. LID entries are stored under their phone number.
    // Counts only (no names or numbers) so the log shows what WhatsApp sent after a link.
    function logContactStats(source, list) {
        try {
            const arr = Array.isArray(list) ? list : [];
            let withName = 0, withNotify = 0, withLid = 0;
            for (const c of arr) {
                if (c?.name) withName++;
                if (c?.notify) withNotify++;
                if (c?.lid) withLid++;
            }
        } catch (_) {}
    }

    // Push names (c.notify) are what a person sets for themselves. They are used only when no
    // saved name is known, and are kept apart from the phonebook.
    const notifyNames = new Map();  // canonical jid -> push name

    // Normalize WhatsApp timestamps (seconds, ms, or protobuf Long) to epoch ms.
    function toTsMs(v) {
        if (v == null) return 0;
        const n = typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    }

    // Track chat/history sync status so the UI can show real-time sync progress.
    const syncState = {
        running: false,
        historyRunning: false,
        historySynced: false,
        historyChunks: 0,
        lastSyncAt: 0,
        lastHistoryAt: 0,
        groupsSynced: 0,
        autoSnapshotDone: false,
    };
    let syncInFlight = null;
    let lastKnownMe = null;

    function rememberMe(me) {
        try {
            if (!me || (!me.id && !me.lid)) return;
            lastKnownMe = {
                id: me.id || lastKnownMe?.id || null,
                lid: me.lid || lastKnownMe?.lid || null,
                name: (typeof me.name === 'string' && me.name.trim() && me.name.trim() !== '~')
                    ? me.name.trim()
                    : (lastKnownMe?.name || ''),
            };
        } catch (_) {}
    }

    function notifyStatus(state) {
        try {
            const sock = getSock();
            rememberMe(sock?.authState?.creds?.me || sock?.user);
            emitEvent('status', { botState: state || getBotState() });
        } catch (_) {}
    }

    function handleContacts(list, source) {
        if (source) logContactStats(source, list);
        try {
            let changed = 0;
            for (const c of (Array.isArray(list) ? list : [])) {
                if (!c) continue;
                const name = cleanDisplayName(c.name);
                const notify = cleanDisplayName(c.notify);
                const verified = cleanDisplayName(c.verifiedName);
                // A contact can arrive under its LID, its phone number, or both. Save the name
                // under every address we know, so the chat shows it whichever address it uses.
                const addresses = new Set();
                for (const raw of [c.id, c.lid, c.phoneNumber]) {
                    const j = String(raw || '');
                    if (!/@(s\.whatsapp\.net|lid|bot)$/.test(j)) continue;
                    addresses.add(j);
                    addresses.add(canonicalChat(j));
                }
                if (verified) {
                    for (const j of addresses) chatStore.setFlag(j, 'business', true);
                }
                if (name) {
                    for (const j of addresses) chatStore.setContactName(j, name);
                    changed++;
                } else if (notify || verified) {
                    const push = notify || verified;
                    for (const j of addresses) {
                        notifyNames.set(j, push);
                        chatStore.setPushName?.(j, push);
                    }
                    changed++;
                }
            }
            if (changed > 0 && source && source !== 'history') {
                emitEvent('chats', { contacts: changed });
            }
        } catch (_) {}
    }

    function isBlockedChat(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter') || ownChatLabel(canon)) return false;
            const jm = getJidMap();
            for (const j of new Set([String(jid), canon, ...jm.related(canon), ...jm.related(String(jid))])) {
                if (chatStore.getFlag(j, 'blocked')) return true;
            }
            return false;
        } catch (_) { return false; }
    }

    function isBusinessChat(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return false;
            const jm = getJidMap();
            for (const j of new Set([String(jid), canon, ...jm.related(canon), ...jm.related(String(jid))])) {
                if (chatStore.getFlag(j, 'business')) return true;
            }
            return false;
        } catch (_) { return false; }
    }

    function isSuspendedGroup(jid) {
        try {
            if (!jid) return false;
            const canon = canonicalChat(jid);
            if (!canon || !canon.endsWith('@g.us')) return false;
            return chatStore.getFlag(canon, 'suspended') || chatStore.getFlag(String(jid), 'suspended');
        } catch (_) { return false; }
    }

    function isBinaryNodeSuspended(node) {
        if (!node || typeof node !== 'object') return false;
        const tag = String(node.tag || '').toLowerCase();
        if (tag === 'suspended' || tag === 'terminated') return true;
        if (node.attrs && (node.attrs.suspended === 'true' || node.attrs.terminated === 'true')) return true;
        if (tag === 'error') {
            const code = String(node.attrs?.code || '');
            const txt = String(node.attrs?.text || '').toLowerCase();
            if (code === '423' || txt.includes('suspend') || txt.includes('locked')) return true;
        }
        if (Array.isArray(node.content)) {
            for (const child of node.content) {
                if (isBinaryNodeSuspended(child)) return true;
            }
        }
        return false;
    }

    async function syncSuspendedGroups(sock, participatingIds) {
        if (!sock || (typeof sock.query !== 'function' && typeof sock.groupMetadata !== 'function')) return 0;
        let marked = 0;
        try {
            const rows = typeof chatStore.listChats === 'function' ? chatStore.listChats(500) : [];
            const candidates = rows
                .filter((r) => r.isGroup || String(r.chatJid || '').endsWith('@g.us'))
                .map((r) => ({ jid: canonicalChat(r.chatJid), preview: r.preview || '' }))
                .filter((r) => r.jid && r.jid.endsWith('@g.us') && (!participatingIds.has(r.jid) || !r.preview))
                .slice(0, 25);

            for (const { jid } of candidates) {
                let suspended = null;
                if (typeof sock.query === 'function') {
                    try {
                        const res = await withTimeout(sock.query({
                            tag: 'iq',
                            attrs: { to: jid, xmlns: 'w:g2', type: 'get' },
                            content: [{ tag: 'query', attrs: { request: 'interactive' } }],
                        }), 6000);
                        if (isBinaryNodeSuspended(res)) {
                            suspended = true;
                        } else if (Array.isArray(res?.content) && res.content.some((c) => c?.tag === 'group')) {
                            suspended = false;
                        }
                    } catch (err) {
                        const code = Number(err?.output?.statusCode || err?.statusCode || err?.data?.attrs?.code || 0);
                        const msg = String(err?.message || err?.data?.attrs?.text || '').toLowerCase();
                        if (code === 423 || msg.includes('suspend') || msg.includes('locked')) {
                            suspended = true;
                        }
                    }
                } else if (typeof sock.groupMetadata === 'function') {
                    try {
                        const meta = await withTimeout(sock.groupMetadata(jid), 6000);
                        if (meta?.suspended === true) suspended = true;
                        else if (meta?.id) suspended = false;
                    } catch (err) {
                        const code = Number(err?.output?.statusCode || err?.statusCode || 0);
                        const msg = String(err?.message || '').toLowerCase();
                        if (code === 423 || msg.includes('suspend') || msg.includes('locked')) {
                            suspended = true;
                        }
                    }
                }
                if (suspended !== null) {
                    chatStore.setFlag(jid, 'suspended', suspended);
                    if (suspended) marked++;
                }
            }
            if (marked > 0) emitEvent('chats', { suspended: marked });
        } catch (_) {}
        return marked;
    }

    async function resolveLidViaSocket(lidJid, sock) {
        const clean = stripDeviceJid(lidJid);
        if (!clean || !clean.endsWith('@lid')) return canonicalChat(clean) || null;
        const already = canonicalChat(clean);
        if (already && already.endsWith('@s.whatsapp.net')) return already;
        if (!sock) return null;
        try { await getJidMap().enrich(clean, sock); } catch (_) {}
        const lidMap = sock.signalRepository?.lidMapping;
        if (typeof lidMap?.getPNForLID === 'function') {
            try {
                const pnRaw = await lidMap.getPNForLID(clean);
                if (pnRaw) {
                    const d = digits(pnRaw);
                    if (d) handleLidMapping({ lid: clean, pn: `${d}@s.whatsapp.net` });
                }
            } catch (_) {}
        }
        const resolved = canonicalChat(clean);
        return resolved && resolved.endsWith('@s.whatsapp.net') ? resolved : null;
    }

    let blocklistSyncInFlight = null;
    let lastBlocklistSyncAt = 0;

    function handleBlocklist(list, mode = 'set') {
        try {
            const arr = Array.isArray(list)
                ? list.map((x) => (typeof x === 'string' ? stripDeviceJid(x) : '')).filter((x) => /@(s\.whatsapp\.net|lid|bot)$/.test(x))
                : [];
            const jm = getJidMap();
            const touched = new Set();
            const unresolvedLids = [];
            if (mode === 'set') {
                for (const prev of (chatStore.listFlagged?.('blocked') || [])) {
                    touched.add(canonicalChat(prev));
                }
                chatStore.clearFlagAll?.('blocked');
                for (const raw of arr) {
                    const canon = canonicalChat(raw);
                    for (const j of new Set([raw, canon, ...jm.related(raw), ...jm.related(canon)])) {
                        chatStore.setFlag(j, 'blocked', true);
                    }
                    touched.add(canon);
                }
            } else {
                const blocked = mode !== 'remove';
                for (const raw of arr) {
                    const canon = canonicalChat(raw);
                    for (const j of new Set([raw, canon, ...jm.related(raw), ...jm.related(canon)])) {
                        chatStore.setFlag(j, 'blocked', blocked);
                    }
                    touched.add(canon);
                    if (raw.endsWith('@lid') && !canon.endsWith('@s.whatsapp.net')) {
                        unresolvedLids.push(raw);
                    }
                }
                // WhatsApp blocklist.update often addresses contacts by LID only (especially on
                // unblock, where pn_jid is omitted). Resolve LID -> PN asynchronously so the
                // canonical PN chat row is updated immediately too.
                if (unresolvedLids.length > 0) {
                    const sock = getSock();
                    if (sock) {
                        Promise.resolve().then(async () => {
                            let stillUnresolved = false;
                            const resolvedPns = new Set();
                            for (const lid of unresolvedLids) {
                                const pn = await resolveLidViaSocket(lid, sock);
                                if (pn) {
                                    for (const j of new Set([lid, pn, ...jm.related(lid), ...jm.related(pn)])) {
                                        chatStore.setFlag(j, 'blocked', blocked);
                                    }
                                    resolvedPns.add(pn);
                                } else {
                                    stillUnresolved = true;
                                }
                            }
                            if (resolvedPns.size > 0) {
                                emitEvent('chats', { blocklist: true });
                                for (const pn of resolvedPns) emitEvent('message', { jid: pn });
                            }
                            if (stillUnresolved && mode === 'remove') {
                                await refreshBlocklist(sock, { force: true });
                            }
                        }).catch(() => {});
                    }
                }
            }
            if (touched.size > 0 || mode === 'set') {
                emitEvent('chats', { blocklist: true });
                for (const j of touched) emitEvent('message', { jid: j });
            }
            return arr.length;
        } catch (_) { return 0; }
    }

    async function syncBlocklist(sock) {
        if (!sock || typeof sock.fetchBlocklist !== 'function') return 0;
        if (blocklistSyncInFlight) return blocklistSyncInFlight;
        blocklistSyncInFlight = (async () => {
            try {
                const rawList = await withTimeout(sock.fetchBlocklist(), 15000);
                const list = Array.isArray(rawList)
                    ? rawList.map((x) => (typeof x === 'string' ? stripDeviceJid(x) : '')).filter(Boolean)
                    : [];
                const jm = getJidMap();
                for (const j of list) {
                    if (j.endsWith('@lid')) {
                        await resolveLidViaSocket(j, sock);
                    }
                }
                lastBlocklistSyncAt = Date.now();
                const count = handleBlocklist(list, 'set');
                // Detect WhatsApp Business accounts among blocked contacts (so already-paired
                // sessions show "You blocked this business" without waiting for a new message).
                if (typeof sock.getBusinessProfile === 'function' && list.length) {
                    let bizUpdated = 0;
                    const seenBiz = new Set();
                    for (const j of list.slice(0, 30)) {
                        const canon = canonicalChat(j);
                        if (!canon || seenBiz.has(canon) || isBusinessChat(canon)) continue;
                        seenBiz.add(canon);
                        const target = canon.endsWith('@s.whatsapp.net') ? canon : j;
                        try {
                            const prof = await withTimeout(sock.getBusinessProfile(target), 6000);
                            const isBiz = Boolean(prof && (
                                prof.wid || prof.description || prof.category || prof.address || prof.email ||
                                (Array.isArray(prof.website) && prof.website.length > 0)
                            ));
                            if (isBiz) {
                                for (const addr of new Set([j, canon, ...jm.related(canon), ...jm.related(j)])) {
                                    chatStore.setFlag(addr, 'business', true);
                                }
                                bizUpdated++;
                            }
                        } catch (_) {}
                    }
                    if (bizUpdated > 0) emitEvent('chats', { blocklist: true, business: bizUpdated });
                }
                return count;
            } catch (err) {
                log(`[ WEB ] Blocklist sync skipped: ${err?.message || err}`, 'yellow');
                return 0;
            } finally {
                blocklistSyncInFlight = null;
            }
        })();
        return blocklistSyncInFlight;
    }

    function refreshBlocklist(sock, { minIntervalMs = 15000, force = false } = {}) {
        const active = sock || getSock();
        if (!active || typeof active.fetchBlocklist !== 'function') return Promise.resolve(0);
        if (blocklistSyncInFlight) return blocklistSyncInFlight;
        if (!force && lastBlocklistSyncAt && (Date.now() - lastBlocklistSyncAt) < minIntervalMs) {
            return Promise.resolve(0);
        }
        return syncBlocklist(active);
    }

    // Learn LID ↔ PN pairs from Baileys GroupParticipant entries.
    // In LID-addressed groups Baileys puts the LID in `p.id` and PN in `p.phoneNumber`
    // (leaving `p.lid` undefined); in PN-addressed groups `p.id` is PN and `p.lid` is LID.
    function learnGroupParticipants(participants) {
        if (!Array.isArray(participants)) return;
        for (const p of participants) {
            if (!p) continue;
            const id = String(p.id || '');
            const lid = p.lid || (id.endsWith('@lid') ? id : '');
            const pn = p.phoneNumber || (id.endsWith('@s.whatsapp.net') ? id : '');
            if (lid && pn) handleLidMapping({ lid, pn });
        }
    }

    const groupMetaRawCache = new Map(); // group jid -> { ts, meta }
    const aboutCache = new Map();        // contact jid -> { ts, about }
    const GROUP_META_RAW_TTL = 5 * 60 * 1000;
    const ABOUT_CACHE_TTL = 15 * 60 * 1000;

    function rememberGroupMeta(g) {
        if (!g || !g.id || !String(g.id).endsWith('@g.us')) return;
        const jid = String(g.id);
        const prev = groupMetaRawCache.get(jid)?.meta || {};
        const merged = {
            ...prev,
            ...g,
            participants: Array.isArray(g.participants) && g.participants.length ? g.participants : (prev.participants || []),
        };
        groupMetaRawCache.set(jid, { ts: Date.now(), meta: merged });
    }

    // Group metadata updates (groups.upsert / groups.update / groupFetchAllParticipating).
    function handleGroups(groups, source) {
        try {
            const list = Array.isArray(groups)
                ? groups
                : (groups && typeof groups === 'object' ? Object.values(groups) : []);
            let count = 0;
            for (const g of list) {
                if (!g) continue;
                const jid = String(g.id || '');
                if (!jid.endsWith('@g.us')) continue;
                rememberGroupMeta(g);
                const canon = getJidMap().canonical(jid);
                const subject = typeof g.subject === 'string' ? g.subject.trim() : '';
                if (subject) groupNames.set(canon, subject);
                learnGroupParticipants(g.participants);
                const ts = toTsMs(g.conversationTimestamp || g.subjectTime || g.creation || 0);
                if (typeof g.suspended === 'boolean') chatStore.setFlag(canon, 'suspended', g.suspended);
                chatStore.upsertChat?.({
                    jid: canon,
                    name: subject || null,
                    isGroup: true,
                    lastTs: ts,
                    unreadCount: -1,
                    muteEnd: -1,
                });
                count++;
            }
            if (count > 0 && source !== 'bootstrap') {
                emitEvent('chats', { groups: count });
            }
            return count;
        } catch (_) {
            return 0;
        }
    }

    function formatGroupPreviewSender(senderJid, pushName) {
        try {
            const raw = String(senderJid || '').trim();
            if (raw.endsWith('@g.us') || raw.endsWith('@newsletter')) return '';
            const canon = raw ? canonicalChat(raw) : '';
            if (canon && (canon.endsWith('@g.us') || myDigits().has(digits(canon)))) return '';
            // 1. Saved contact name (phonebook) wins — no "~" prefix (matches WhatsApp).
            if (canon) {
                const entry = chatStore.phonebookEntry?.(canon) || (raw !== canon ? chatStore.phonebookEntry?.(raw) : null);
                const saved = entry?.saved ? cleanDisplayName(entry.name) : '';
                if (saved) return saved;
            }
            // 2. Push name (from message, store, or contacts notify) gets "~ " prefix (matches WhatsApp).
            const push = cleanDisplayName(pushName || '')
                || (canon ? cleanDisplayName(notifyNames.get(canon) || '') : '')
                || (canon ? cleanDisplayName(chatStore.senderName?.(canon) || '') : '')
                || (raw && raw !== canon ? cleanDisplayName(chatStore.senderName?.(raw) || '') : '');
            if (push) {
                const stripped = push.replace(/^~\s*/, '').trim();
                if (stripped) return `~ ${stripped}`;
            }
            // 3. Phone number fallback (never raw LID digits).
            if (canon && canon.endsWith('@s.whatsapp.net')) {
                const d = digits(canon);
                if (d) return `+${d}`;
            }
            return '';
        } catch (_) { return ''; }
    }

    // Full history from WhatsApp (INITIAL_BOOTSTRAP / RECENT / PUSH_NAME / FULL / ON_DEMAND):
    // persists LID↔PN mappings, contacts, chat directory metadata (timestamps, unread counts,
    // archived/pinned/muted flags), and messages — just like official WhatsApp Web.
    function handleHistorySync(payload) {
        try {
            const {
                chats = [],
                contacts = [],
                messages = [],
                lidPnMappings = [],
                syncType,
                progress,
            } = payload || {};

            // 1. Link LID ↔ PN mappings BEFORE indexing chats/contacts/messages so
            // every record lands under its canonical address without LID/PN duplicates.
            for (const m of (Array.isArray(lidPnMappings) ? lidPnMappings : [])) {
                handleLidMapping(m);
            }
            for (const c of (Array.isArray(chats) ? chats : [])) {
                if (!c?.id) continue;
                const cid = String(c.id);
                if (cid.endsWith('@lid') && c.pnJid) handleLidMapping({ lid: cid, pn: c.pnJid });
                else if (cid.endsWith('@s.whatsapp.net') && (c.lidJid || c.accountLid)) {
                    handleLidMapping({ lid: c.lidJid || c.accountLid, pn: cid });
                }
            }

            // 2. Contacts (saved address book names + PUSH_NAME profile names).
            handleContacts(contacts, 'history');

            // 3. Chat directory entries (names, timestamps, unread counts, archived, pinned, muted).
            const isBootstrap = syncType === 0;
            const explicitUnread = new Map();
            let syncedChats = 0;
            for (const c of (Array.isArray(chats) ? chats : [])) {
                if (!c?.id) continue;
                // WhatsApp LID migration emits hidden duplicate shadow threads; WA Web ignores them.
                if (c.pnhDuplicateLidThread === true) continue;
                const rawId = String(c.id);
                if (rawId === 'status@broadcast' || rawId.endsWith('@broadcast')) continue;
                const displayName = cleanDisplayName(c.name || c.displayName || c.username || '');
                if (rawId.endsWith('@newsletter')) {
                    if (displayName) channelNames.set(rawId, displayName);
                    continue;
                }
                const canon = canonicalChat(rawId);
                const isGroup = canon.endsWith('@g.us');
                if (isGroup && displayName) {
                    groupNames.set(canon, displayName);
                } else if (!isGroup && displayName && !isMetaAiJid(canon)) {
                    handleContacts([{
                        id: rawId,
                        lid: c.lidJid || c.accountLid,
                        phoneNumber: c.pnJid,
                        name: displayName,
                    }]);
                }

                // In INITIAL_BOOTSTRAP, WhatsApp's phone provides exact ground-truth archived & pinned state.
                if (isBootstrap) {
                    chatStore.setArchived(canon, c.archived === true);
                    const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                    chatStore.setFlag(canon, 'pinned', isPinned);
                } else {
                    if (typeof c.archived === 'boolean') chatStore.setArchived(canon, c.archived);
                    if ('pinned' in c && c.pinned !== undefined) {
                        const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                        chatStore.setFlag(canon, 'pinned', isPinned);
                    }
                }
                if (c.markedAsUnread === true) chatStore.setFlag(canon, 'manual_unread', true);
                if (isGroup && (c.suspended === true || c.terminated === true)) {
                    chatStore.setFlag(canon, 'suspended', true);
                } else if (isGroup && c.suspended === false) {
                    chatStore.setFlag(canon, 'suspended', false);
                }

                const hasUnread = typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount) && c.unreadCount >= 0;
                const unreadCount = hasUnread ? Math.floor(c.unreadCount) : -1;
                if (hasUnread) explicitUnread.set(canon, unreadCount);
                const hasMentions = typeof c.unreadMentionCount === 'number' && Number.isFinite(c.unreadMentionCount) && c.unreadMentionCount >= 0;
                const unreadMentions = hasMentions ? Math.floor(c.unreadMentionCount) : -1;

                const lastTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                const muteEnd = c.muteEndTime != null ? toTsMs(c.muteEndTime) : -1;

                // Persist any group member tags/labels embedded on history-synced participants.
                if (isGroup && Array.isArray(c.participant)) {
                    for (const p of c.participant) {
                        const lbl = cleanDisplayName(p?.memberLabel?.label || '');
                        if (lbl && p?.userJid) recordMemberLabel(canon, p.userJid, lbl);
                    }
                }

                // Extract preview, status ticks, media kind, and group sender from inline most-recent message if present.
                let preview = '';
                let lastFromMe;
                let lastMsgId = '';
                let lastMedia;
                let lastSender;
                // Also inspect any inline `c.messages` for HistorySync `pinInChat` entries.
                if (Array.isArray(c.messages)) {
                    for (const row of c.messages) {
                        const im = row?.message || row;
                        if (im?.pinInChat) {
                            recordPinInChat(canon, im.pinInChat, msgTs(im), { targetMsg: im });
                        }
                    }
                }
                const inlineMsg = c.messages?.[0]?.message || c.messages?.[0];
                if (inlineMsg && !isSilentRow(inlineMsg) && (inlineMsg.message || inlineMsg.messageStubType != null || isViewOnceMsg(inlineMsg))) {
                    preview = String(messageText(inlineMsg, { resolveName: resolveStubActorName }) || '').slice(0, 120);
                    if (inlineMsg.key?.id) lastMsgId = String(inlineMsg.key.id);
                    if ((inlineMsg.message && !inlineMsg.messageStubType) || isViewOnceMsg(inlineMsg)) {
                        lastFromMe = !!inlineMsg.key?.fromMe;
                        lastMedia = mediaKindOf(inlineMsg);
                        lastSender = (isGroup && !lastFromMe)
                            ? (formatGroupPreviewSender(inlineMsg.key?.participant || inlineMsg.key?.participantAlt || inlineMsg.participant, inlineMsg.pushName) || null)
                            : null;
                    } else if (preview) {
                        lastFromMe = false;
                        lastMedia = null;
                        lastSender = null;
                    }
                    if (lastMsgId) {
                        const inlineSt = extractMessageStatus(inlineMsg);
                        if (inlineSt != null) recordStatusMeta(canon, lastMsgId, inlineSt);
                    }
                }

                chatStore.upsertChat?.({
                    jid: canon,
                    name: isMetaAiJid(canon) ? 'Meta AI' : (displayName || null),
                    isGroup,
                    lastTs,
                    preview: preview || null,
                    unreadCount,
                    unreadMentions,
                    muteEnd,
                    ...(typeof lastFromMe === 'boolean' ? { lastFromMe } : {}),
                    ...(lastMsgId ? { lastMsgId } : {}),
                    ...(lastMedia !== undefined ? { lastMedia } : {}),
                    ...(lastSender !== undefined ? { lastSender } : {}),
                });
                syncedChats++;
            }

            // 4. Messages — index silently and coalesce SSE updates once at the end.
            const newest = new Map();
            let syncedMessages = 0;
            for (const m of (Array.isArray(messages) ? messages : [])) {
                if (!m?.key) continue;
                logMessage(m, { silent: true });
                syncedMessages++;
                if (isSilentRow(m)) continue;
                const rawJid = String(m.key.remoteJid || '');
                if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@newsletter') || rawJid.endsWith('@broadcast')) continue;
                const canon = canonicalChat(rawJid);
                const ts = msgTs(m) || 0;
                const txt = String(messageText(m, { resolveName: resolveStubActorName }) || '').slice(0, 120);
                // Sync embedded reactions on historical WebMessageInfo rows so chat-list
                // reaction previews ("You reacted ✅ to: ...") and bubble badges appear.
                if (Array.isArray(m.reactions) && m.reactions.length && m.key.id) {
                    const mId = String(m.key.id);
                    for (const r of m.reactions) {
                        if (!r) continue;
                        applyReactionUpdate(canon, mId, typeof r.text === 'string' ? r.text : '', reactionSender(r.key), {
                            key: r.key,
                            ts: r.senderTimestampMs || ts,
                            targetText: txt,
                        });
                    }
                }
                if (!txt) continue;
                const prev = newest.get(canon);
                if (!prev || ts >= prev.ts) {
                    const isStub = !m.message && m.messageStubType != null;
                    const fromMe = isStub ? false : !!m.key.fromMe;
                    newest.set(canon, {
                        ts,
                        text: txt,
                        fromMe,
                        msgId: m.key.id ? String(m.key.id) : '',
                        media: isStub ? null : mediaKindOf(m),
                        sender: (canon.endsWith('@g.us') && !fromMe && !isStub)
                            ? (formatGroupPreviewSender(m.key?.participant || m.key?.participantAlt || m.participant, m.pushName) || null)
                            : null,
                    });
                }
            }

            for (const [canon, info] of newest) {
                if (info.ts) {
                    chatStore.upsertChat?.({
                        jid: canon,
                        isGroup: canon.endsWith('@g.us'),
                        lastTs: info.ts,
                        preview: info.text || null,
                        lastFromMe: info.fromMe,
                        lastMsgId: info.msgId || undefined,
                        lastMedia: info.media,
                        lastSender: info.sender,
                        unreadCount: -1,
                        muteEnd: -1,
                    });
                    const prevRead = chatStore.getRead(canon);
                    const nextRead = Math.max(prevRead, info.ts);
                    const waUnread = explicitUnread.get(canon);
                    if (waUnread === 0) {
                        // WhatsApp explicitly reports 0 unread — advance cursor and clear synced unread.
                        chatStore.setRead(canon, nextRead);
                    } else if (typeof waUnread === 'number' && waUnread > 0) {
                        // Preserve WhatsApp's real unread count while anchoring read-ts so
                        // only messages arriving AFTER this sync add to it.
                        chatStore.setRead(canon, nextRead, { keepSyncedUnread: true });
                    } else {
                        // Follow-up chunk (e.g. RECENT/FULL/ON_DEMAND) without unreadCount:
                        // advance read-ts so historical messages never double-count as unread,
                        // while preserving any unread count already set by INITIAL_BOOTSTRAP.
                        chatStore.setRead(canon, nextRead, { keepSyncedUnread: true });
                    }
                }
            }

            syncState.historySynced = true;
            syncState.historyChunks += 1;
            syncState.lastHistoryAt = Date.now();
            if (progress === 100) syncState.historyRunning = false;

            if (syncedChats > 0 || syncedMessages > 0 || (Array.isArray(contacts) && contacts.length > 0)) {
                log(
                    `[ WEB ] History sync (type=${syncType ?? '?'}${progress != null ? `, ${progress}%` : ''}): ` +
                    `${syncedChats} chats, ${Array.isArray(contacts) ? contacts.length : 0} contacts, ${syncedMessages} messages`,
                    'green'
                );
                emitEvent('chats', { synced: true, syncType, progress });
                if (syncedMessages > 0) emitEvent('message', { synced: true });
                emitEvent('updates', {});
                emitEvent('status', { botState: getBotState() });
            }
        } catch (_) {}
    }

    function handleHistoryStatus(st) {
        try {
            if (!st) return;
            if (st.status === 'complete' || st.status === 'paused') {
                syncState.historyRunning = false;
                syncState.historySynced = true;
            } else {
                syncState.historyRunning = true;
            }
            emitEvent('status', { botState: getBotState() });
            emitEvent('chats', { synced: true });
        } catch (_) {}
    }

    // Bootstrap chats/groups/contacts/app-state for already-paired sessions (where WhatsApp
    // does not re-send INITIAL_BOOTSTRAP) and for manual "Sync chats" requests.
    async function bootstrapChats(sock, { forceAppStateSnapshot = false, ensureAppStateSynced = null } = {}) {
        const activeSock = sock || getSock();
        if (!activeSock) return { ok: false, error: 'bot is not connected' };
        if (syncInFlight) return syncInFlight;

        syncInFlight = (async () => {
            syncState.running = true;
            emitEvent('status', { botState: getBotState() });
            let groupsSynced = 0;
            let appStateCollections = 0;
            try {
                rememberMe(activeSock.authState?.creds?.me || activeSock.user);

                // 1. Fetch all WhatsApp groups the account belongs to.
                const participatingIds = new Set();
                if (typeof activeSock.groupFetchAllParticipating === 'function') {
                    try {
                        const groups = await withTimeout(activeSock.groupFetchAllParticipating(), 20000);
                        for (const gid of Object.keys(groups || {})) participatingIds.add(canonicalChat(gid));
                        groupsSynced = handleGroups(groups, 'bootstrap');
                        syncState.groupsSynced = groupsSynced;
                    } catch (err) {
                        log(`[ WEB ] Group sync skipped: ${err?.message || err}`, 'yellow');
                    }
                }

                // 2. App-state sync (contacts, archived, pinned, muted, unread chats, LID↔PN).
                // On a cold WebChat DB with an already-paired session, app-state-sync-version
                // may already be at the latest version so incremental resync emits 0 events.
                // Clearing version keys once forces WhatsApp to return the full encrypted snapshot.
                const coldDb = !syncState.autoSnapshotDone &&
                    (chatStore.phonebookSize?.() || 0) < 3 &&
                    (chatStore.chatCount?.() || 0) <= groupsSynced + 2;
                const wantSnapshot = forceAppStateSnapshot || coldDb;

                if (wantSnapshot && typeof activeSock.resyncAppState === 'function') {
                    syncState.autoSnapshotDone = true;
                    const snapshotCollections = ['critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
                    for (const col of snapshotCollections) {
                        try {
                            if (activeSock.authState?.keys?.set) {
                                await activeSock.authState.keys.set({ 'app-state-sync-version': { [col]: null } });
                            }
                            await withTimeout(activeSock.resyncAppState([col], true), 25000);
                            appStateCollections++;
                        } catch (err) {
                            log(`[ WEB ] App-state snapshot (${col}) skipped: ${err?.message || err}`, 'yellow');
                        }
                    }
                } else if (typeof ensureAppStateSynced === 'function') {
                    try {
                        await withTimeout(ensureAppStateSynced(activeSock), 25000);
                        appStateCollections++;
                    } catch (_) {}
                }

                // 3. Fetch WhatsApp blocklist & business flags so blocked contacts show
                // "You blocked this person/business" immediately on already-paired sessions.
                await syncBlocklist(activeSock);

                // 4. Detect suspended groups (e.g. groups missing from participating list or
                // returning <suspended/> / 423 on w:g2) so they show "This group is suspended".
                await syncSuspendedGroups(activeSock, participatingIds);

                rememberMe(activeSock.authState?.creds?.me || activeSock.user);
                syncState.lastSyncAt = Date.now();
                chatStore.flush?.();
                const chatsCount = chatStore.chatCount?.() || 0;
                const contactsCount = chatStore.phonebookSize?.() || 0;
                log(`[ WEB ] Chat bootstrap complete: ${groupsSynced} groups, ${chatsCount} chats, ${contactsCount} contacts`, 'green');
                emitEvent('chats', { synced: true, groupsSynced });
                emitEvent('status', { botState: getBotState() });
                return {
                    ok: true,
                    groupsSynced,
                    appStateCollections,
                    chatsCount,
                    contactsCount,
                    historySynced: syncState.historySynced,
                };
            } finally {
                syncState.running = false;
                syncInFlight = null;
                emitEvent('status', { botState: getBotState() });
            }
        })();

        return syncInFlight;
    }

    function onSocketOpen(sock, opts = {}) {
        try {
            rememberMe(sock?.authState?.creds?.me || sock?.user);
            notifyStatus('connected');
            if (!sock || sock.__webChatBootstrapped) return;
            sock.__webChatBootstrapped = true;
            const timer = setTimeout(() => {
                if (getSock() !== sock) return;
                bootstrapChats(sock, {
                    forceAppStateSnapshot: false,
                    ensureAppStateSynced: opts.ensureAppStateSynced,
                }).catch(() => {});
            }, 4000);
            timer.unref?.();
        } catch (_) {}
    }

    function handleLidMapping(mapping) {
        try {
            if (!mapping) return;
            let pn = mapping.pn || mapping.pnJid || null;
            let lid = mapping.lid || mapping.lidJid || null;
            if (!pn || !lid) return;
            if (!String(pn).includes('@')) pn = `${pn}@s.whatsapp.net`;
            if (!String(lid).includes('@')) lid = `${lid}@lid`;
            getJidMap().link(lid, pn);
        } catch (_) {}
    }

    /* ── media cache (in-memory only, bounded) ──────────────────────────── */

    function cacheMedia(key, entry) {
        if (mediaCache.has(key)) {
            mediaCacheBytes -= mediaCache.get(key).size;
            mediaCache.delete(key);
        }
        mediaCache.set(key, entry);
        mediaCacheBytes += entry.size;
        while (mediaCache.size > MEDIA_CACHE_MAX_ENTRIES || mediaCacheBytes > MEDIA_CACHE_MAX_BYTES) {
            const oldestKey = mediaCache.keys().next().value;
            const old = mediaCache.get(oldestKey);
            if (!old) break;
            mediaCacheBytes -= old.size;
            mediaCache.delete(oldestKey);
        }
    }

    function thumbnailFallback(content) {
        if (!content || typeof content !== 'object') return null;
        for (const [field, mime] of [['pngThumbnail', 'image/png'], ['jpegThumbnail', 'image/jpeg']]) {
            const raw = content[field];
            if (!raw) continue;
            let buf = null;
            if (Buffer.isBuffer(raw)) buf = raw;
            else if (ArrayBuffer.isView(raw)) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
            else if (typeof raw === 'string' && raw.length > 16) {
                try { buf = Buffer.from(raw, 'base64'); } catch (_) {}
            }
            if (buf && buf.length > 16) return { buf, mime };
        }
        return null;
    }

    async function resolveMedia(jid, msgId) {
        // Search across all linked addresses (LID ↔ PN) in both memory and SQLite raw storage.
        const candidates = getJidMap().related(jid);
        let msg = null;
        let foundJid = jid;
        for (const cj of candidates) {
            const m = store?.messages?.get(cj)?.get(msgId);
            if (m) { msg = m; foundJid = cj; break; }
        }
        if (!msg) {
            for (const cj of candidates) {
                const raw = chatStore.getRaw(cj, msgId);
                if (raw) { msg = raw; foundJid = cj; break; }
            }
        }
        if (!msg) return { error: 404, message: 'message not in recent store (media expired)' };
        let media = extractMedia(unwrapMessage(msg.message || {}));
        if (!media) return { error: 400, message: 'not a media message' };
        const key = `${canonicalChat(jid)}|${msgId}`;
        const cached = mediaCache.get(key);
        if (cached && Date.now() - cached.ts < MEDIA_CACHE_TTL_MS) {
            return { buf: cached.buf, mime: cached.mime, fileName: cached.fileName, kind: cached.kind };
        }
        let buf = null;
        let playMime = media.mime;
        let lastErr = null;
        try {
            buf = await downloadMedia(media.content, media.kind);
        } catch (err) {
            lastErr = err;
            // Historical media CDN links expire after a while; ask the primary phone
            // to re-upload via Baileys' updateMediaMessage when connected.
            const sock = getSock();
            if (sock && typeof sock.updateMediaMessage === 'function') {
                try {
                    const refreshed = await withTimeout(sock.updateMediaMessage(msg), 12000);
                    const refreshedMedia = extractMedia(unwrapMessage((refreshed || msg).message || {}));
                    if (refreshedMedia) {
                        media = refreshedMedia;
                        playMime = media.mime;
                        buf = await downloadMedia(media.content, media.kind);
                        try { chatStore.saveRaw(foundJid, msgId, msgTs(refreshed || msg) || Date.now(), refreshed || msg); } catch (_) {}
                        lastErr = null;
                    }
                } catch (reErr) {
                    lastErr = reErr;
                }
            }
            if (!buf) {
                const thumb = thumbnailFallback(media.content);
                if (thumb) {
                    buf = thumb.buf;
                    playMime = thumb.mime;
                    lastErr = null;
                }
            }
        }
        if (!buf) throw (lastErr || new Error('media download failed'));
        // WhatsApp voice notes are Ogg/Opus, which iPhone Safari cannot play (the player spins forever).
        // Convert them to MP3 for the browser. If conversion fails, serve the original file.
        let playBuf = buf;
        if (media.kind === 'audio' && /ogg|opus/i.test(playMime || '')) {
            try {
                playBuf = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-codec:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', 'pipe:1'], buf);
                playMime = 'audio/mpeg';
            } catch (_) {
                playBuf = buf; playMime = media.mime;
            }
        }
        const entry = { buf: playBuf, mime: playMime, fileName: media.fileName, kind: media.kind, size: playBuf.length, ts: Date.now() };
        cacheMedia(key, entry);
        return { buf: entry.buf, mime: entry.mime, fileName: entry.fileName, kind: entry.kind };
    }

    /* ── avatars ────────────────────────────────────────────────────────── */

    async function resolveAvatar(jid) {
        const cached = avatarCache.get(jid);
        if (cached && Date.now() - cached.ts < AVATAR_CACHE_TTL_MS) return cached;
        const sock = getSock();
        if (!sock || typeof sock.profilePictureUrl !== 'function') return null;
        const chanMeta = jid.endsWith('@newsletter') ? await loadChannelMeta(jid) : null;
        const url = chanMeta?.pictureUrl || await sock.profilePictureUrl(jid, 'image');
        if (!url) return null;
        const resp = await withTimeout(fetch(url), 8000);
        if (!resp.ok) return null;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (!buf.length) return null;
        const entry = { buf, mime: resp.headers.get('content-type') || 'image/jpeg', ts: Date.now() };
        if (avatarCache.size >= AVATAR_CACHE_MAX) avatarCache.delete(avatarCache.keys().next().value);
        avatarCache.set(jid, entry);
        return entry;
    }

    /* ── shared name resolution ─────────────────────────────────────────── */

    // The owner's own chat is labelled with the owner's profile name plus "(You)",
    // like WhatsApp does. Baileys fills creds.me.name from the owner's own messages.
    function ownChatLabel(canon) {
        try {
            const sock = getSock();
            const liveMe = sock?.authState?.creds?.me || sock?.user;
            if (liveMe) rememberMe(liveMe);
            const me = liveMe || lastKnownMe;
            const users = [me?.id, me?.lid, lastKnownMe?.id, lastKnownMe?.lid]
                .map((j) => String(j || '').split(':')[0].split('@')[0])
                .filter(Boolean);
            const user = String(canon || '').split(':')[0].split('@')[0];
            if (!user || !users.includes(user)) return null;
            if (!/@(s\.whatsapp\.net|lid)$/.test(String(canon))) return null;
            const rawName = (typeof liveMe?.name === 'string' && liveMe.name.trim() && liveMe.name.trim() !== '~')
                ? liveMe.name.trim()
                : ((typeof lastKnownMe?.name === 'string' && lastKnownMe.name.trim() && lastKnownMe.name.trim() !== '~')
                    ? lastKnownMe.name.trim()
                    : (chatStore.phonebookName(canon) || ''));
            return rawName ? `${rawName} (You)` : 'You';
        } catch (_) { return null; }
    }

    function chatDisplayName(jid, lastMsg) {
        const canon = canonicalChat(jid);
        if (canon.endsWith('@g.us')) return cleanDisplayName(groupNames.get(canon)) || null;
        if (isMetaAiJid(canon)) return 'Meta AI';
        const own = ownChatLabel(canon);
        if (own) return own;
        // lastMsg must be the other side's message: our own pushName is our name, not theirs.
        return cleanDisplayName(chatStore.phonebookName(canon)) ||
            cleanDisplayName(notifyNames.get(canon)) ||
            cleanDisplayName(lastMsg?.pushName) ||
            null;
    }

    /* ── static UI assets (lightweight CSS/JS modules, cacheable) ─────────── */
    if (fs.existsSync(PUBLIC_DIR)) {
        app.use('/webchat-assets', express.static(PUBLIC_DIR, {
            etag: true,
            maxAge: 0,
            index: false,
            setHeaders: (res) => {
                res.setHeader('Cache-Control', 'no-cache');
            },
        }));
    }

    /* ── public: login ────────────────────────────────────────────────────── */

    app.get('/login', serveLoginPage);

    app.post('/login', jsonParser, async (req, res) => {
        await delay(400); // blunt brute-force attempts
        const { password } = req.body || {};
        const ok = typeof password === 'string' &&
            password.length === webPassword.length &&
            crypto.timingSafeEqual(Buffer.from(password), Buffer.from(webPassword));
        if (!ok) {
            log(`[ WEB ] Failed web login attempt from ${req.ip || 'unknown'}`, 'yellow');
            return res.status(401).json({ ok: false, error: 'wrong password' });
        }
        issueSession(res);
        log(`[ WEB ] Web login from ${req.ip || 'unknown'}`, 'green');
        res.json({ ok: true });
    });

    /* ── authed: page, SSE stream & API ───────────────────────────────────── */

    app.get('/chat', requireAuth, serveChatPage);

    app.get('/api/events', requireAuth, (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write('retry: 3000\n\n');
        if (sseClients.size >= MAX_SSE_CLIENTS) {
            const oldest = sseClients.values().next().value;
            if (oldest) { try { oldest.end(); } catch (_) {} sseClients.delete(oldest); }
        }
        sseClients.add(res);
        req.on('close', () => { sseClients.delete(res); });
    });

    app.get('/api/status', requireAuth, (req, res) => {
        const sock = getSock();
        const me = sock?.authState?.creds?.me || sock?.user;
        if (me) rememberMe(me);
        const meId = me?.id || lastKnownMe?.id || null;
        const meName = (typeof me?.name === 'string' && me.name.trim() && me.name.trim() !== '~')
            ? me.name.trim()
            : (lastKnownMe?.name || null);
        res.json({
            ok: true,
            botState: getBotState(),
            loggedOut: deps.getLoggedOut ? deps.getLoggedOut() : (global.juneLoggedOut === true),
            number: meId ? String(meId).split(':')[0].split('@')[0] : null,
            meName,
            uptimeSeconds: Math.floor(process.uptime()),
            storedChats: store?.messages?.size || 0,
            sync: {
                running: syncState.running || syncState.historyRunning,
                historySynced: syncState.historySynced,
                lastSyncAt: syncState.lastSyncAt,
                lastHistoryAt: syncState.lastHistoryAt,
                groupsSynced: syncState.groupsSynced,
                chatsCount: chatStore.chatCount?.() || 0,
                contactsCount: chatStore.phonebookSize?.() || 0,
            },
        });
    });

    // Trigger an on-demand sync of groups, saved contacts, and app-state chat flags
    // (archived/pinned/muted/unread). Safe to call repeatedly — concurrent calls coalesce.
    app.post('/api/sync', requireAuth, async (req, res) => {
        try {
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const result = await bootstrapChats(sock, { forceAppStateSnapshot: true });
            res.json(result);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Request older messages for a specific chat on demand from the primary phone
    // (WhatsApp PEER_DATA_OPERATION HISTORY_SYNC_ON_DEMAND). Arriving messages come
    // back asynchronously via messaging-history.set and push live over SSE.
    app.post('/api/chat/fetch-history', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, count } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.fetchMessageHistory !== 'function') {
                return res.status(501).json({ ok: false, error: 'on-demand history fetch is not supported by this socket' });
            }
            const canon = canonicalChat(jid);
            const related = getJidMap().related(canon);
            const anchor = chatStore.oldestKey?.(related);
            let oldestKey = anchor ? { remoteJid: anchor.chatJid || canon, id: anchor.id, fromMe: !!anchor.fromMe } : null;
            let oldestTs = anchor?.ts || 0;
            if (!oldestKey && store?.messages) {
                for (const rj of related) {
                    const bucket = store.messages.get(rj);
                    if (!bucket) continue;
                    for (const m of bucket.values()) {
                        if (!m?.key?.id || isSilentRow(m)) continue;
                        const ts = msgTs(m) || 0;
                        if (!oldestKey || (ts && ts < oldestTs)) {
                            oldestKey = { remoteJid: m.key.remoteJid || rj, id: m.key.id, fromMe: !!m.key.fromMe };
                            oldestTs = ts;
                        }
                    }
                }
            }
            if (!oldestKey || !oldestTs) {
                return res.status(404).json({ ok: false, error: 'no anchor message in this chat yet' });
            }
            const n = Math.min(Math.max(parseInt(count, 10) || 50, 10), 100);
            const reqId = await withTimeout(sock.fetchMessageHistory(n, oldestKey, oldestTs), 15000);
            res.json({ ok: true, requested: true, requestId: reqId || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    /* ── Updates: statuses (24h) and channels ──────────────────────────── */
    const STATUS_WINDOW_MS = 24 * 60 * 60 * 1000;
    const channelNames = new Map();
    // Channel name and picture from WhatsApp, cached for an hour.
    const channelMeta = new Map();
    async function loadChannelMeta(jid) {
        const cached = channelMeta.get(jid);
        if (cached && Date.now() - cached.ts < 60 * 60 * 1000) return cached;
        const entry = { name: '', pictureUrl: '', ts: Date.now() };
        const sock = getSock();
        if (sock && typeof sock.newsletterMetadata === 'function') {
            let meta = null;
            try { meta = await withTimeout(sock.newsletterMetadata('jid', jid), 4000); }
            catch (_) {
                try { meta = await withTimeout(sock.newsletterMetadata(jid), 4000); } catch (_) {}
            }
            // rc14 returns either the parsed shape (name, picture.directPath) or the raw
            // WhatsApp shape (thread_metadata.name.text, thread_metadata.picture.direct_path).
            const tm = meta?.thread_metadata || {};
            const nm = meta?.name ?? tm?.name?.text;
            entry.name = typeof nm === 'string' ? nm : '';
            const dp = meta?.picture?.directPath ?? tm?.picture?.direct_path;
            entry.pictureUrl = typeof dp === 'string' && dp.startsWith('/') ? 'https://pps.whatsapp.net' + dp : '';
        }
        channelMeta.set(jid, entry);
        return entry;
    }
    const statusNameFor = (sender, pushName) => {
        const canon = canonicalChat(sender);
        return chatDisplayName(canon, null) ||
            chatStore.phonebookName(canon) ||
            chatStore.phonebookName(sender) ||
            cleanDisplayName(pushName || '') ||
            String(canon || sender || '').split('@')[0];
    };

    function argbToHex(val) {
        const n = Number(val);
        if (!Number.isFinite(n) || n === 0) return null;
        const u = (n >>> 0);
        if (((u >>> 24) & 0xff) === 0) return null;
        return '#' + (u & 0xffffff).toString(16).padStart(6, '0');
    }

    function relatedStatusJids(sender, sinceTs) {
        const raw = String(sender || '').trim();
        const set = new Set();
        const add = (j) => {
            if (!j) return;
            const s = String(j);
            set.add(s);
            const stripped = stripDeviceJid(s);
            if (stripped) set.add(stripped);
        };
        add(raw);
        const canon = canonicalChat(raw);
        add(canon);
        for (const r of getJidMap().related(raw)) add(r);
        if (canon && canon !== raw) {
            for (const r of getJidMap().related(canon)) add(r);
        }
        // Also catch device-suffixed or newly-linked posters already stored in webchat_messages.
        try {
            const since = sinceTs != null ? sinceTs : (Date.now() - STATUS_WINDOW_MS);
            for (const sp of (chatStore.statusPosters?.(since) || [])) {
                const spCanon = canonicalChat(sp.sender);
                if ((canon && spCanon === canon) || set.has(sp.sender) || set.has(stripDeviceJid(sp.sender))) {
                    add(sp.sender);
                }
            }
        } catch (_) {}
        return Array.from(set);
    }

    function maxStatusReadTs(jids) {
        let best = 0;
        for (const j of jids) {
            const r = chatStore.getRead('status:' + j) || 0;
            if (r > best) best = r;
        }
        return best;
    }

    function buildActiveStatusMap(sinceTs) {
        const since = sinceTs != null ? sinceTs : (Date.now() - STATUS_WINDOW_MS);
        const byCanon = new Map();
        try {
            for (const p of (chatStore.statusPosters?.(since) || [])) {
                const canon = canonicalChat(p.sender) || p.sender;
                if (!canon) continue;
                let entry = byCanon.get(canon);
                if (!entry) {
                    entry = {
                        sender: canon,
                        count: 0,
                        lastTs: 0,
                        pushName: '',
                        senders: new Set([canon]),
                    };
                    byCanon.set(canon, entry);
                }
                entry.count += Number(p.count) || 0;
                if ((p.lastTs || 0) >= entry.lastTs) {
                    entry.lastTs = p.lastTs || entry.lastTs;
                    if (p.pushName) entry.pushName = p.pushName;
                } else if (!entry.pushName && p.pushName) {
                    entry.pushName = p.pushName;
                }
                entry.senders.add(p.sender);
                for (const r of getJidMap().related(p.sender)) entry.senders.add(r);
                for (const r of getJidMap().related(canon)) entry.senders.add(r);
            }
            for (const entry of byCanon.values()) {
                const allJids = Array.from(entry.senders);
                const readTs = maxStatusReadTs(allJids);
                entry.readTs = readTs;
                entry.unread = chatStore.countStatusesSince(allJids, Math.max(readTs, since));
            }
        } catch (_) {}
        return byCanon;
    }

    function hydrateStatusItem(item) {
        const id = String(item?.id || '');
        const raw = (id && store?.messages?.get('status@broadcast')?.get(id)) ||
            (id && chatStore.getRaw?.('status@broadcast', id)) ||
            null;
        const out = {
            id,
            text: item.text || '',
            ts: item.ts,
        };
        if (raw?.message) {
            const inner = unwrapMessage(raw.message);
            const media = extractMedia(inner);
            if (media) {
                out.media = { kind: media.kind, mime: media.mime };
                out.text = media.caption || '';
            }
            const bgColor = argbToHex(
                inner?.extendedTextMessage?.backgroundArgb ??
                inner?.audioMessage?.backgroundArgb
            );
            if (bgColor) out.bgColor = bgColor;
            const textColor = argbToHex(inner?.extendedTextMessage?.textArgb);
            if (textColor) out.textColor = textColor;
        }
        return out;
    }

    app.get('/api/updates', requireAuth, async (req, res) => {
        const since = Date.now() - STATUS_WINDOW_MS;
        const statusMap = buildActiveStatusMap(since);
        const statuses = Array.from(statusMap.values())
            .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
            .map((p) => ({
                sender: p.sender,
                name: statusNameFor(p.sender, p.pushName),
                count: p.count,
                lastTs: p.lastTs,
                unread: p.unread,
            }));
        const channels = await Promise.all(chatStore.channelList(100).map(async (c) => {
            const last = chatStore.pageBefore([c.jid], Number.MAX_SAFE_INTEGER, 1)[0];
            const meta = await loadChannelMeta(c.jid);
            return {
                jid: c.jid,
                name: meta.name || channelNames.get(c.jid) || c.jid.split('@')[0],
                lastTs: c.lastTs,
                preview: String(last?.text || '').slice(0, 100),
                unread: chatStore.countSince([c.jid], chatStore.getRead(c.jid)),
            };
        }));
        res.json({ ok: true, statuses, channels });
    });

    app.get('/api/updates/status', requireAuth, (req, res) => {
        const sender = String(req.query.sender || '');
        if (!JID_RE.test(sender)) return res.status(400).json({ ok: false, error: 'invalid sender' });
        const since = Date.now() - STATUS_WINDOW_MS;
        const related = relatedStatusJids(sender, since);
        const canon = canonicalChat(sender) || sender;
        const rawItems = chatStore.statusItems(related, since);
        const readTs = maxStatusReadTs(related);
        const firstUnread = rawItems.findIndex((i) => (i.ts || 0) > Math.max(readTs, since));
        res.json({
            ok: true,
            sender: canon,
            name: statusNameFor(canon, rawItems[rawItems.length - 1]?.pushName),
            firstUnreadIndex: firstUnread >= 0 ? firstUnread : 0,
            items: rawItems.map(hydrateStatusItem),
        });
    });

    app.post('/api/updates/viewed', requireAuth, jsonParser, async (req, res) => {
        const { sender } = req.body || {};
        if (typeof sender !== 'string' || !JID_RE.test(sender)) {
            return res.status(400).json({ ok: false, error: 'invalid sender' });
        }
        const since = Date.now() - STATUS_WINDOW_MS;
        const related = relatedStatusJids(sender, since);
        const canon = canonicalChat(sender) || sender;
        const readBefore = maxStatusReadTs(related);
        const items = chatStore.statusItems(related, Math.max(readBefore, since));
        const nowTs = Date.now();
        for (const j of related) {
            chatStore.setRead('status:' + j, nowTs);
        }
        try {
            const sock = getSock();
            if (sock && items.length && typeof sock.readMessages === 'function') {
                // WhatsApp shows the poster that they were viewed, as WhatsApp Web does.
                await sock.readMessages(items.slice(-50).map((i) => ({
                    remoteJid: 'status@broadcast', id: i.id, participant: i.sender || sender, fromMe: false,
                })));
            }
        } catch (_) {}
        emitEvent('updates', { sender: canon });
        emitEvent('chats', { statusViewed: canon });
        res.json({ ok: true, viewed: items.length });
    });

    function getMsgStatusAny(canon, msgId, fallbackRaw) {
        let best = null;
        if (msgId) {
            const id = String(msgId);
            const related = getJidMap().related(canon);
            for (const rj of related) {
                const st = chatStore.getMsgMeta(rj, id)?.status;
                best = pickBestStatus(best, st);
            }
            const crossSt = chatStore.getBestStatusByMsgId?.(id);
            best = pickBestStatus(best, crossSt);
            for (const rj of related) {
                const m = store?.messages?.get(rj)?.get(id);
                if (m) best = pickBestStatus(best, extractMessageStatus(m));
            }
            for (const rj of related) {
                const raw = chatStore.getRaw(rj, id);
                if (raw) best = pickBestStatus(best, extractMessageStatus(raw));
            }
        }
        if (fallbackRaw && typeof fallbackRaw === 'object') {
            best = pickBestStatus(best, extractMessageStatus(fallbackRaw));
        } else {
            best = pickBestStatus(best, normalizeStatus(fallbackRaw));
        }
        return best;
    }

    function formatReactionPreview(rx) {
        if (!rx?.emoji) return '';
        const target = String(rx.targetText || '').replace(/\s+/g, ' ').trim();
        const quoted = target ? `"${target.slice(0, 72)}"` : '';
        if (rx.fromMe) {
            return quoted ? `You reacted ${rx.emoji} to: ${quoted}` : `You reacted ${rx.emoji} to a message`;
        }
        const who = cleanDisplayName(rx.senderName) ||
            (rx.sender ? (chatDisplayName(rx.sender, null) || String(rx.sender).split('@')[0].split(':')[0]) : 'Someone');
        return quoted ? `${who} reacted ${rx.emoji} to: ${quoted}` : `${who} reacted ${rx.emoji} to a message`;
    }

    app.get('/api/chats', requireAuth, (req, res) => {
        ensureCallsRepaired();
        // Reconcile WhatsApp blocklist in the background when any chat is flagged blocked
        // so unblocks performed on the primary phone never stay stale.
        try {
            if ((chatStore.listFlagged?.('blocked') || []).length > 0) {
                refreshBlocklist(getSock(), { minIntervalMs: 30000 }).catch(() => {});
            }
        } catch (_) {}
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
        const byJid = store?.messages;
        const merged = new Map(); // canonical jid → one chat entry
        const seenIdsByCanon = new Map(); // canonical jid → Set<msgId> (dedup alias-indexed store buckets)
        if (byJid) {
            for (const [jid, msgs] of byJid) {
                if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast') || !msgs || msgs.size === 0) continue;
                const canon = canonicalChat(jid);
                const isGroup = jid.endsWith('@g.us');
                const lastRead = chatStore.getRead(canon);
                let seenIds = seenIdsByCanon.get(canon);
                if (!seenIds) {
                    seenIds = new Set();
                    seenIdsByCanon.set(canon, seenIds);
                }
                let last = null, unread = 0, count = 0;
                let lastIn = null;
                for (const m of msgs.values()) {
                    if (!m?.key || m.message?.reactionMessage) continue; // reactions aren't previews
                    if (isSilentRow(m)) continue; // protocol rows are not shown
                    if (!m.message && m.messageStubType != null && !messageText(m, { resolveName: resolveStubActorName })) continue;
                    const idKey = m.key.id ? String(m.key.id) : null;
                    last = m; // insertion order → last non-reaction is newest
                    if (!m.key.fromMe) lastIn = m;
                    if (idKey && seenIds.has(idKey)) continue;
                    if (idKey) seenIds.add(idKey);
                    count++;
                    if (!m.key.fromMe && msgTs(m) > lastRead) unread++;
                }
                if (!last) continue;
                const name = chatDisplayName(jid, lastIn) || canon.split('@')[0];
                const lastTs = msgTs(last) || null;
                const lastMsgId = last.key?.id ? String(last.key.id) : '';
                const lastIsStub = !last.message && last.messageStubType != null;
                const lastFromMe = lastIsStub ? false : !!last.key?.fromMe;
                const lastMediaKind = lastIsStub ? null : mediaKindOf(last);
                const lastMeta = lastMsgId ? chatStore.getMsgMeta(canon, lastMsgId) : null;
                const previewRaw = lastMeta?.editText != null
                    ? String(lastMeta.editText)
                    : (lastIsStub
                        ? String(messageText(last, { resolveName: resolveStubActorName }) || '')
                        : String(slimMessage(last, null, null, { resolveName: resolveStubActorName }).text || ''));
                const preview = previewRaw.slice(0, 120);
                const lastStatus = lastFromMe ? getMsgStatusAny(canon, lastMsgId, last) : null;
                const lastSender = (isGroup && !lastFromMe && !lastIsStub && !isSystemNoticeText(preview))
                    ? (formatGroupPreviewSender(last.key?.participant || last.key?.participantAlt || last.participant, last.pushName) || null)
                    : null;
                const dbUnread = chatStore.countSince(getJidMap().related(canon), lastRead);
                const memOrDbUnread = Math.max(unread, dbUnread);
                const existing = merged.get(canon);
                if (!existing) {
                    merged.set(canon, {
                        jid: canon,
                        isGroup,
                        name,
                        number: canon.split('@')[0],
                        preview,
                        lastTs,
                        lastMsgId,
                        lastFromMe,
                        lastStatus,
                        lastMediaKind,
                        lastSender,
                        unreadMentions: 0,
                        count,
                        unread: memOrDbUnread,
                        muted: false,
                    });
                    continue;
                }
                // Same person under two addresses (LID ↔ PN) — merge the buckets.
                if ((existing.lastTs || 0) < (lastTs || 0)) {
                    existing.preview = preview;
                    existing.lastTs = lastTs;
                    existing.lastMsgId = lastMsgId;
                    existing.lastFromMe = lastFromMe;
                    existing.lastStatus = lastStatus;
                    existing.lastMediaKind = lastMediaKind;
                    existing.lastSender = lastSender;
                }
                existing.count += count;
                existing.unread = Math.max(existing.unread + unread, dbUnread);
                // Prefer a real name over a bare number.
                if (existing.name === existing.number && name !== existing.number) existing.name = name;
            }
        }
        // Chats that only exist in the SQLite message index (memory is empty after a restart).
        for (const row of chatStore.latestPerChat(500)) {
            const canon = canonicalChat(row.chatJid);
            if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter') || canon.endsWith('@broadcast') || merged.has(canon)) continue;
            const isGroup = canon.endsWith('@g.us');
            const lastRead = chatStore.getRead(canon);
            const jids = getJidMap().related(canon);
            const name = chatDisplayName(canon, { pushName: chatStore.lastIncomingName(jids) }) || canon.split('@')[0];
            const lastFromMe = !!row.fromMe;
            const lastStatus = lastFromMe ? getMsgStatusAny(canon, row.id, null) : null;
            const rowPreview = String(row.text || '').slice(0, 120);
            const rowMeta = row.id ? chatStore.getMsgMeta(canon, row.id) : null;
            const rowIsSystem = Boolean(rowMeta?.system || isSystemNoticeText(rowPreview));
            const lastSender = (isGroup && !lastFromMe && !rowIsSystem)
                ? (formatGroupPreviewSender(row.sender, row.pushName) || null)
                : null;
            merged.set(canon, {
                jid: canon,
                isGroup,
                name,
                number: canon.split('@')[0],
                preview: rowPreview,
                lastTs: row.ts || null,
                lastMsgId: row.id || '',
                lastFromMe,
                lastStatus,
                lastMediaKind: null,
                lastSender,
                unreadMentions: 0,
                count: 1,
                unread: row.fromMe ? 0 : chatStore.countSince(jids, lastRead),
                muted: false,
            });
        }
        // Synced chat directory (history sync, groups, app-state archived/pinned/muted/unread chats).
        const syncedUnreadByCanon = new Map();
        const lastReactionByCanon = new Map();
        const nowMs = Date.now();
        if (typeof chatStore.listChats === 'function') {
            for (const row of chatStore.listChats(500)) {
                const canon = canonicalChat(row.chatJid);
                if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter') || canon.endsWith('@broadcast')) continue;
                const isGroup = row.isGroup || canon.endsWith('@g.us');
                if (isGroup && row.name && !groupNames.has(canon)) groupNames.set(canon, row.name);
                const resolvedName = chatDisplayName(canon, null) || cleanDisplayName(row.name) || canon.split('@')[0];
                const isMuted = row.muteEnd > nowMs;
                if (row.unreadCount > 0) {
                    syncedUnreadByCanon.set(canon, Math.max(syncedUnreadByCanon.get(canon) || 0, row.unreadCount));
                }
                if (row.lastReaction?.emoji) {
                    const prevRx = lastReactionByCanon.get(canon);
                    if (!prevRx || (row.lastReaction.ts || 0) >= (prevRx.ts || 0)) {
                        lastReactionByCanon.set(canon, row.lastReaction);
                    }
                }
                const rowStatus = row.lastFromMe ? getMsgStatusAny(canon, row.lastMsgId, null) : null;
                const existing = merged.get(canon);
                if (!existing) {
                    merged.set(canon, {
                        jid: canon,
                        isGroup,
                        name: resolvedName,
                        number: canon.split('@')[0],
                        preview: String(row.preview || '').slice(0, 120),
                        lastTs: row.lastTs || null,
                        lastMsgId: row.lastMsgId || '',
                        lastFromMe: !!row.lastFromMe,
                        lastStatus: rowStatus,
                        lastMediaKind: row.lastMedia || null,
                        lastSender: (isGroup && !row.lastFromMe && !isSystemNoticeText(row.preview)) ? (row.lastSender || null) : null,
                        unreadMentions: row.unreadMentions || 0,
                        count: 0,
                        unread: 0,
                        muted: isMuted,
                    });
                    continue;
                }
                if (existing.name === existing.number && resolvedName !== existing.number) {
                    existing.name = resolvedName;
                }
                if (!existing.preview && row.preview) {
                    existing.preview = String(row.preview).slice(0, 120);
                }
                if (!existing.lastMediaKind && row.lastMedia && (!row.lastMsgId || row.lastMsgId === existing.lastMsgId)) {
                    existing.lastMediaKind = row.lastMedia;
                }
                if (isGroup && !existing.lastFromMe && !existing.lastSender && row.lastSender && (!row.lastMsgId || row.lastMsgId === existing.lastMsgId)) {
                    existing.lastSender = row.lastSender;
                }
                if ((existing.lastTs || 0) < (row.lastTs || 0)) {
                    existing.lastTs = row.lastTs;
                    if (row.preview) {
                        existing.preview = String(row.preview).slice(0, 120);
                        existing.lastFromMe = !!row.lastFromMe;
                        existing.lastMsgId = row.lastMsgId || existing.lastMsgId;
                        existing.lastStatus = rowStatus;
                        existing.lastMediaKind = row.lastMedia || null;
                        existing.lastSender = (isGroup && !row.lastFromMe && !isSystemNoticeText(row.preview)) ? (row.lastSender || null) : null;
                    }
                }
                if (row.unreadMentions > existing.unreadMentions) {
                    existing.unreadMentions = row.unreadMentions;
                }
                if (isMuted) existing.muted = true;
            }
        }
        const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
        const chats = Array.from(merged.values()).map((c) => {
            const manual = chatStore.getFlag(c.jid, 'manual_unread');
            const syncedUnread = syncedUnreadByCanon.get(c.jid) || 0;
            const totalUnread = (c.unread || 0) + syncedUnread;
            const rx = lastReactionByCanon.get(c.jid);
            let preview = c.preview || '';
            let lastTs = c.lastTs || null;
            let lastFromMe = !!c.lastFromMe;
            let lastStatus = lastFromMe ? (c.lastStatus ?? getMsgStatusAny(c.jid, c.lastMsgId, null)) : null;
            if (lastFromMe && ownChatLabel(c.jid) && (lastStatus == null || (lastStatus >= 1 && lastStatus < STATUS.READ))) {
                lastStatus = STATUS.READ;
            }
            let lastMediaKind = c.lastMediaKind || null;
            let isReactionPreview = false;
            if (rx?.emoji && ((rx.ts || 0) >= (lastTs || 0) || (c.lastMsgId && rx.msgId === c.lastMsgId))) {
                preview = formatReactionPreview(rx);
                lastTs = Math.max(lastTs || 0, rx.ts || 0) || lastTs;
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = true;
            }
            const isBlocked = !c.isGroup && isBlockedChat(c.jid);
            const isBusiness = !c.isGroup && isBusinessChat(c.jid);
            const isSuspended = c.isGroup && isSuspendedGroup(c.jid);
            if (isBlocked) {
                preview = isBusiness ? 'You blocked this business' : 'You blocked this person';
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = false;
            } else if (isSuspended) {
                preview = 'This group is suspended';
                lastFromMe = false;
                lastStatus = null;
                lastMediaKind = null;
                isReactionPreview = false;
            } else if (preview && isSystemNoticeText(preview)) {
                preview = normalizeStubNoticeText(preview);
            } else if (preview && preview.includes('@')) {
                preview = replaceMentionsInText(preview, [], myDigits());
            }
            const safeName = cleanDisplayName(c.name) || c.number || c.jid.split('@')[0];
            const lastSender = (c.isGroup && !lastFromMe && !isReactionPreview && !isBlocked && !isSuspended)
                ? (c.lastSender || null)
                : null;
            const statusEntry = (!c.isGroup && !isBlocked) ? activeStatusMap.get(c.jid) : null;
            const hasStatus = !!statusEntry;
            const statusViewed = hasStatus && statusEntry.unread === 0;
            return {
                jid: c.jid,
                isGroup: c.isGroup,
                name: safeName,
                number: c.number,
                preview,
                lastTs,
                lastFromMe,
                lastStatus,
                lastMediaKind,
                lastSender,
                isReactionPreview,
                blocked: isBlocked,
                isBusiness,
                suspended: isSuspended,
                hasStatus,
                statusViewed,
                unreadMentions: totalUnread > 0 ? (c.unreadMentions || 0) : 0,
                count: c.count,
                muted: c.muted,
                archived: chatStore.isArchived(c.jid),
                pinned: chatStore.getFlag(c.jid, 'pinned'),
                favorite: chatStore.getFlag(c.jid, 'favorite'),
                manualUnread: manual,
                unread: totalUnread > 0 ? totalUnread : (manual ? 1 : 0),
            };
        }).filter((c) => {
            // Never float empty non-group phantom entries (e.g. contact/tcToken stubs,
            // cleared DMs, unlinked LID shadows, or stale pinAction ghosts) into the active inbox.
            if (!c.isGroup && !c.archived && !c.muted && !c.preview && c.count === 0 && c.unread === 0 && (!c.pinned || !c.lastTs)) {
                return false;
            }
            return true;
        });
        chats.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || ((b.lastTs || 0) - (a.lastTs || 0)));
        const unreadChats = chats.filter((c) => !c.archived && c.unread > 0).length;
        const archivedUnreadChats = chats.filter((c) => c.archived && c.unread > 0).length;
        refreshGroupNames(chats.slice(0, MAX_GROUP_NAME_FETCHES));
        res.json({ ok: true, chats: chats.slice(0, limit), unreadChats, archivedUnreadChats });
    });

    // Presence can arrive under either address of a chat — check them all.
    function getPresenceAny(jids) {
        for (const j of jids) {
            const p = getPresence(j);
            if (p) return p;
        }
        return null;
    }

    function lastSeenAny(jids) {
        let best = null;
        for (const j of jids) {
            const v = lastSeenMap.get(j);
            if (v && (!best || v > best)) best = v;
        }
        return best;
    }

    // Ask WhatsApp to keep us subscribed to a chat's presence (last seen,
    // typing, recording). Re-subscribe at most every 10 minutes.
    function subscribePresence(jid) {
        const now = Date.now();
        if ((subscribed.get(jid) || 0) > now - 10 * 60 * 1000) return;
        subscribed.set(jid, now);
        const sock = getSock();
        if (sock && typeof sock.presenceSubscribe === 'function') {
            Promise.resolve().then(() => sock.presenceSubscribe(jid)).catch(() => {});
        }
    }

    function savedContactName(jid) {
        if (!jid) return null;
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return null;
        const cands = [canon, String(jid), ...getJidMap().related(jid)];
        for (const c of cands) {
            if (!c || c.endsWith('@g.us') || c.endsWith('@newsletter')) continue;
            const entry = chatStore.phonebookEntry?.(c);
            if (entry?.saved) {
                const clean = cleanDisplayName(entry.name);
                if (clean) return clean;
            }
        }
        return null;
    }

    // Human-readable international phone format for unsaved group headers & status cards
    // (e.g. 2348058885649 -> "+234 805 888 5649", 15551234567 -> "+1 555 123 4567").
    function formatPhonePretty(raw) {
        const d = String(raw || '').replace(/\D+/g, '');
        if (!d) return '';
        if (d.length === 13 && d.startsWith('234')) {
            return `+234 ${d.slice(3, 6)} ${d.slice(6, 9)} ${d.slice(9)}`;
        }
        if (d.length === 11 && d.startsWith('1')) {
            return `+1 ${d.slice(1, 4)} ${d.slice(4, 7)} ${d.slice(7)}`;
        }
        if (d.length >= 10 && d.length <= 15) {
            const ccLen = d.length >= 12 ? 3 : (d.length === 11 ? 2 : 1);
            const cc = d.slice(0, ccLen);
            const rest = d.slice(ccLen);
            const chunks = rest.length >= 9
                ? [rest.slice(0, 3), rest.slice(3, 6), rest.slice(6)]
                : [rest.slice(0, 3), rest.slice(3)];
            return `+${cc} ${chunks.filter(Boolean).join(' ')}`;
        }
        return `+${d}`;
    }

    // Resolve structured display details for an incoming group sender:
    // 1. Saved address-book contact name (isSaved: true, no "~" prefix).
    // 2. Clean non-numeric push name (isPush: true, plus linked pretty phone when known).
    // 3. Formatted +phone number when a PN JID is known (preferring PN over raw LID).
    function resolveGroupSenderInfo(senderJid, rawPushName) {
        const raw = String(senderJid || '').trim();
        const valid = !!raw && !raw.endsWith('@g.us') && !raw.endsWith('@newsletter');
        const cands = valid
            ? Array.from(new Set([canonicalChat(raw), raw, ...getJidMap().related(raw)].filter(
                (c) => c && !c.endsWith('@g.us') && !c.endsWith('@newsletter')
            )))
            : [];
        const pn = cands.find((c) => c.endsWith('@s.whatsapp.net') && digits(c)) || '';
        const pnDigits = pn ? digits(pn) : '';
        const phonePretty = pnDigits ? formatPhonePretty(pnDigits) : '';

        if (valid) {
            const saved = savedContactName(raw);
            if (saved) return { name: saved, isSaved: true, isPush: false, phonePretty, pnJid: pn };
        }
        const cleanMsgPush = cleanDisplayName(rawPushName || '');
        if (cleanMsgPush && !/^\+?\d{6,}$/.test(cleanMsgPush)) {
            return { name: cleanMsgPush, isSaved: false, isPush: true, phonePretty, pnJid: pn };
        }
        for (const c of cands) {
            const n = cleanDisplayName(notifyNames.get(c) || '');
            if (n) return { name: n, isSaved: false, isPush: true, phonePretty, pnJid: pn };
            const pb = chatStore.phonebookEntry?.(c);
            const pbName = pb?.name ? cleanDisplayName(pb.name) : '';
            if (pbName) return { name: pbName, isSaved: !!pb?.saved, isPush: !pb?.saved, phonePretty, pnJid: pn };
            const sn = cleanDisplayName(chatStore.senderName?.(c) || '');
            if (sn) return { name: sn, isSaved: false, isPush: true, phonePretty, pnJid: pn };
        }
        if (pnDigits) {
            return { name: `+${pnDigits}`, isSaved: false, isPush: false, phonePretty, pnJid: pn };
        }
        return { name: cleanMsgPush || '', isSaved: false, isPush: false, phonePretty, pnJid: pn };
    }

    function resolveGroupSenderName(senderJid, rawPushName) {
        return resolveGroupSenderInfo(senderJid, rawPushName).name;
    }

    function viewOnceFromTextFallback(text) {
        if (typeof text !== 'string' || !text.startsWith('① ')) return null;
        const rest = text.slice(2).trim().toLowerCase();
        if (rest === 'opened') return { kind: 'media', opened: true, canView: false };
        if (rest === 'photo') return { kind: 'image', opened: false, canView: false };
        if (rest === 'video') return { kind: 'video', opened: false, canView: false };
        if (rest === 'voice message' || rest === 'audio') return { kind: 'audio', opened: false, canView: false };
        return { kind: 'media', opened: false, canView: false };
    }

    function myDisplayName() {
        const sock = getSock();
        const raw =
            sock?.user?.name ||
            sock?.authState?.creds?.me?.name ||
            lastKnownMe?.name ||
            '';
        const cleaned = cleanDisplayName(raw);
        if (cleaned) return cleaned;
        const pn = myPnJid();
        if (pn) {
            const pb = cleanDisplayName(chatStore.phonebookName?.(pn) || '');
            if (pb) return pb;
        }
        return 'You';
    }

    function resolveMentionTarget(rawId, mentionJids, mine) {
        const d = digits(rawId);
        if (!d) return null;
        if (mine && mine.has(d)) {
            return { name: myDisplayName(), jid: myPnJid() || '', isMe: true };
        }
        // Prefer exact JID from contextInfo.mentionedJid if one matches these digits.
        const candidates = [];
        for (const mj of (Array.isArray(mentionJids) ? mentionJids : [])) {
            if (digits(mj) === d) candidates.push(String(mj));
        }
        candidates.push(`${d}@lid`, `${d}@s.whatsapp.net`);
        for (const cand of candidates) {
            const canon = canonicalChat(cand);
            if (isMetaAiJid(canon)) return { name: 'Meta AI', jid: canon, isMe: false };
            const entry = chatStore.phonebookEntry?.(canon) || (cand !== canon ? chatStore.phonebookEntry?.(cand) : null);
            if (entry?.saved && cleanDisplayName(entry.name)) {
                return { name: cleanDisplayName(entry.name), jid: canon, isMe: false };
            }
            const push = cleanDisplayName(
                entry?.name ||
                notifyNames.get(canon) ||
                notifyNames.get(cand) ||
                chatStore.senderName?.(canon) ||
                chatStore.senderName?.(cand) ||
                ''
            );
            if (push && !/^\d{6,15}$/.test(push)) {
                return { name: push, jid: canon, isMe: false };
            }
            if (canon.endsWith('@s.whatsapp.net') && canon !== `${d}@lid`) {
                const pnDigits = digits(canon);
                if (pnDigits && pnDigits !== d) {
                    return { name: `+${pnDigits}`, jid: canon, isMe: false };
                }
            }
        }
        return null;
    }

    function buildMentionMap(text, mentions, mine) {
        const s = typeof text === 'string' ? text : '';
        const list = Array.isArray(mentions) ? mentions : [];
        if (!s.includes('@') && !list.length) return null;
        const keys = new Set();
        const re = /@(\d{6,15})\b/g;
        let m;
        while ((m = re.exec(s)) !== null) keys.add(m[1]);
        for (const mj of list) {
            const d = digits(mj);
            if (d) keys.add(d);
        }
        if (!keys.size) return null;
        const out = {};
        let count = 0;
        for (const d of keys) {
            const info = resolveMentionTarget(d, list, mine);
            if (info?.name) {
                out[d] = info;
                count++;
            }
        }
        return count ? out : null;
    }

    function replaceMentionsInText(text, mentions, mine) {
        if (typeof text !== 'string' || !text.includes('@')) return text;
        const map = buildMentionMap(text, mentions, mine);
        if (!map) return text;
        return text.replace(/@(\d{6,15})\b/g, (full, d) => (map[d]?.name ? `@${map[d].name}` : full));
    }

    function recordMemberLabel(groupJid, memberJid, label, altMemberJid) {
        try {
            const gCanon = canonicalChat(groupJid);
            if (!gCanon || !gCanon.endsWith('@g.us') || !memberJid) return;
            const rawM = String(memberJid).trim();
            const altM = altMemberJid ? String(altMemberJid).trim() : '';
            if (rawM && altM) {
                if (rawM.endsWith('@lid') && altM.endsWith('@s.whatsapp.net')) getJidMap().link(rawM, altM);
                else if (altM.endsWith('@lid') && rawM.endsWith('@s.whatsapp.net')) getJidMap().link(altM, rawM);
            }
            const mCanon = canonicalChat(rawM);
            const clean = cleanDisplayName(String(label || '')).slice(0, 30);
            chatStore.setMemberLabel?.(gCanon, mCanon || rawM, clean);
            if (rawM && rawM !== mCanon) chatStore.setMemberLabel?.(gCanon, rawM, clean);
            if (altM && altM !== mCanon && altM !== rawM) chatStore.setMemberLabel?.(gCanon, altM, clean);
        } catch (_) {}
    }

    function handleMemberTagUpdate(update) {
        try {
            const list = Array.isArray(update) ? update : [update];
            for (const entry of list) {
                if (!entry?.groupId || !entry?.participant) continue;
                recordMemberLabel(entry.groupId, entry.participant, entry.label || '', entry.participantAlt || '');
                emitEvent('message', { jid: canonicalChat(entry.groupId) });
            }
        } catch (_) {}
    }

    // A message row rebuilt from SQLite (after a restart, or older history). When the saved
    // message body exists, rebuild the full DTO so media, quotes and polls still show.
    function dbRowToDto(r, meta, mine) {
        let raw = r.chatJid ? chatStore.getRaw(r.chatJid, r.id) : null;
        if (!raw && r.chatJid) {
            for (const rj of getJidMap().related(r.chatJid)) {
                if (rj === r.chatJid) continue;
                raw = chatStore.getRaw(rj, r.id);
                if (raw) break;
            }
        }
        if (raw) {
            const dto = slimMessage(raw, meta, mine, { resolveName: resolveStubActorName });
            if (!dto.ts && r.ts) dto.ts = r.ts;
            if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
            return dto;
        }
        const vo = (meta.viewOnce && typeof meta.viewOnce === 'object')
            ? { ...meta.viewOnce, canView: false }
            : viewOnceFromTextFallback(r.text);
        const system = !meta.statusMention && !!(meta.system || (!r.fromMe && !vo && isSystemNoticeText(r.text)));
        const text = system && r.text ? normalizeStubNoticeText(r.text) : r.text;
        const channel = meta.channel || null;
        const legacySmMatch = typeof text === 'string' && text.startsWith('◎ @ ');
        const statusMention = meta.statusMention || (legacySmMatch ? {
            isGroup: !!(r.chatJid && String(r.chatJid).endsWith('@g.us')) || /this group was mentioned/i.test(text),
            statusId: null,
            thumbnail: null,
            statusText: '',
        } : null);
        const groupInvite = meta.groupInvite || groupInviteOf(null, text) || null;
        const callLog = callLogInfoOf(r, null, text);
        const hidden = !vo && !meta.poll && !statusMention && !callLog && text === '· Unsupported message ·';
        return {
            ...r, text, chatJid: undefined, media: null, viewOnce: vo, system,
            statusMention,
            groupInvite,
            callLog,
            memberLabel: meta.memberLabel || null,
            status: meta.status ?? null,
            // Stored reactions are { emoji, senders }; the page expects { emoji, count, byMe }.
            reactions: (meta.reactions || []).map((x) => ({
                emoji: x.emoji, count: (x.senders || []).length, byMe: (x.senders || []).includes('me'),
            })),
            quoted: meta.quoted || null, edited: !!meta.edited, deleted: false,
            mentions: Array.isArray(meta.mentions) ? meta.mentions : [],
            forwarded: !!(meta.forwarded || channel), channel, poll: null, hidden,
        };
    }

    // Group invite code metadata cache (`chat.whatsapp.com/<code>` -> { subject, id, ... }).
    const inviteInfoCache = new Map();
    const INVITE_INFO_TTL = 30 * 60 * 1000;
    const INVITE_INFO_RETRY = 2 * 60 * 1000;

    async function resolveGroupInviteInfo(code) {
        const clean = String(code || '').trim();
        if (!/^[A-Za-z0-9]{15,30}$/.test(clean)) return null;
        const hit = inviteInfoCache.get(clean);
        if (hit && Date.now() - hit.ts < (hit.ok ? INVITE_INFO_TTL : INVITE_INFO_RETRY)) return hit.value;
        const sock = getSock();
        if (!sock || typeof sock.groupGetInviteInfo !== 'function') return null;
        try {
            const meta = await withTimeout(sock.groupGetInviteInfo(clean), 2500);
            const name = cleanDisplayName(meta?.subject || '') || '';
            const val = {
                name,
                groupJid: meta?.id ? String(meta.id) : null,
                size: typeof meta?.size === 'number' ? meta.size : null,
            };
            inviteInfoCache.set(clean, { ts: Date.now(), ok: true, value: val });
            return val;
        } catch (_) {
            inviteInfoCache.set(clean, { ts: Date.now(), ok: false, value: null });
            return null;
        }
    }

    async function hydrateGroupInvites(dtos) {
        if (!Array.isArray(dtos) || !dtos.length) return;
        const needCodes = [];
        for (const d of dtos) {
            if (d.groupInvite && d.groupInvite.code && !d.groupInvite.name) {
                if (!needCodes.includes(d.groupInvite.code)) needCodes.push(d.groupInvite.code);
            }
        }
        if (!needCodes.length) return;
        const toFetch = needCodes.slice(0, 6);
        const resolved = new Map();
        await Promise.race([
            Promise.allSettled(toFetch.map(async (code) => {
                const info = await resolveGroupInviteInfo(code);
                if (info) resolved.set(code, info);
            })),
            new Promise((r) => setTimeout(r, 1500)),
        ]);
        for (const d of dtos) {
            if (!d.groupInvite || !d.groupInvite.code) continue;
            const info = resolved.get(d.groupInvite.code) || inviteInfoCache.get(d.groupInvite.code)?.value;
            if (info) {
                d.groupInvite = {
                    ...d.groupInvite,
                    name: d.groupInvite.name || info.name || '',
                    groupJid: d.groupInvite.groupJid || info.groupJid || null,
                    size: info.size ?? d.groupInvite.size ?? null,
                };
            }
        }
    }

    function resolvePinSenderLabel(chatJid, msg) {
        if (!msg) return '';
        if (msg.key?.fromMe || msg.fromMe) return 'You';
        const isGroup = String(chatJid || '').endsWith('@g.us');
        const sender = msg.key ? msgSenderOf(msg) : String(msg.sender || '');
        if (!isGroup) return '';
        if (!sender) return cleanDisplayName(msg.pushName || '') || '';
        const info = resolveGroupSenderInfo(sender, msg.pushName || '');
        if (info?.name) return info.isPush ? `~ ${info.name}` : info.name;
        return cleanDisplayName(msg.pushName || '') || '';
    }

    function lookupMessagePinInfo(chatJid, msgId) {
        if (!chatJid || !msgId) return { text: '', sender: '' };
        const id = String(msgId);
        const found = findStored(chatJid, id);
        if (found?.msg) {
            const txt = String(messageText(found.msg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
            const sender = resolvePinSenderLabel(chatJid, found.msg);
            if (txt) return { text: txt, sender };
        }
        for (const rj of getJidMap().related(String(chatJid))) {
            const idx = chatStore.getIndexed?.(rj, id);
            if (idx) {
                const txt = String(idx.text || '').slice(0, 240);
                const sender = resolvePinSenderLabel(chatJid, idx);
                if (txt || sender) return { text: txt, sender };
            }
        }
        return { text: '', sender: '' };
    }

    // Track pin-in-chat control frames:
    // - Live / HistorySync `inner.pinInChatMessage`: `pinObj.key.id` is the TARGET message ID.
    // - HistorySync `msg.pinInChat`: attached ON the target message itself (`opts.targetMsg`),
    //   so `opts.targetMsg.key.id` is the target message ID while `pinObj.key` is the pin addon's own stanza ID.
    function recordPinInChat(chatJid, pinObj, fallbackTs, opts = {}) {
        try {
            const targetMsg = opts?.targetMsg || null;
            const canon = canonicalChat(chatJid || targetMsg?.key?.remoteJid || pinObj?.key?.remoteJid);
            const targetId = targetMsg?.key?.id
                ? String(targetMsg.key.id)
                : (pinObj?.key?.id ? String(pinObj.key.id) : '');
            if (!canon || !targetId) return;
            const rawType = pinObj?.type;
            const isPin = rawType === 1 || rawType === 'PIN_FOR_ALL';
            const isUnpin = rawType === 2 || rawType === 'UNPIN_FOR_ALL' || rawType === 0;
            const ts = toTsMs(pinObj?.senderTimestampMs) || toTsMs(pinObj?.serverTimestampMs) || fallbackTs || Date.now();
            if (isUnpin) {
                chatStore.clearPinnedMsg?.(canon, targetId);
                return;
            }
            if (!isPin) return;
            const durSec = Number(
                pinObj?.messageAddOnContextInfo?.messageAddOnDurationInSecs
                || opts?.durationSec
                || 0
            ) || 0;
            const expiresTs = durSec > 0 ? ts + durSec * 1000 : 0;
            let text = '';
            let sender = '';
            if (targetMsg) {
                text = String(messageText(targetMsg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
                sender = resolvePinSenderLabel(canon, targetMsg);
            }
            if (!text) {
                const looked = lookupMessagePinInfo(canon, targetId);
                text = looked.text || '';
                if (!sender) sender = looked.sender || '';
            }
            chatStore.setPinnedMsg?.(canon, { msgId: targetId, sender, text, ts, expiresTs });
        } catch (_) {}
    }

    // One-time startup backfill: recover pinned messages from previously persisted webchat_raw
    // rows so already-paired databases display active pins immediately after upgrading.
    function recoverPinsFromRaw() {
        try {
            const rows = chatStore.scanRawForPins?.(500) || [];
            for (const row of rows) {
                try {
                    const msg = JSON.parse(row.body);
                    const inner = unwrapMessage(msg?.message || {});
                    const chatJid = row.chat_jid || msg?.key?.remoteJid;
                    const durSec = Number(msg?.message?.messageContextInfo?.messageAddOnDurationInSecs) || 0;
                    if (inner.pinInChatMessage) {
                        recordPinInChat(chatJid, inner.pinInChatMessage, msgTs(msg) || row.ts, { durationSec: durSec });
                    } else if (msg?.pinInChat) {
                        recordPinInChat(chatJid, msg.pinInChat, msgTs(msg) || row.ts, { targetMsg: msg, durationSec: durSec });
                    }
                    if (Array.isArray(msg?.messageAddOns)) {
                        for (const addon of msg.messageAddOns) {
                            const pinM = addon?.messageAddOn?.pinInChatMessage;
                            if (pinM) {
                                recordPinInChat(
                                    chatJid,
                                    { ...pinM, messageAddOnContextInfo: addon.addOnContextInfo || pinM.messageAddOnContextInfo },
                                    toTsMs(addon.senderTimestampMs) || msgTs(msg) || row.ts,
                                    { durationSec: Number(addon?.addOnContextInfo?.messageAddOnDurationInSecs) || durSec }
                                );
                            }
                        }
                    }
                } catch (_) {}
            }
        } catch (_) {}
    }
    if (chatStore.ready && typeof chatStore.ready.then === 'function') {
        chatStore.ready.then(() => recoverPinsFromRaw()).catch(() => {});
    } else {
        recoverPinsFromRaw();
    }

    // Fill missing ticks (status == null) on outgoing messages in self-chat and 1:1 DMs:
    // - Own "(You)" self-chat messages are always READ (blue ✓✓), matching WhatsApp Web.
    // - In a 1:1 DM, if a newer outgoing message is READ (or the contact sent a later reply),
    //   earlier outgoing messages with unknown status (e.g. synced before status persistence)
    //   were necessarily read too; never overrides an explicit non-null status.
    function applyDmStatusInference(dtos, jid) {
        if (!Array.isArray(dtos) || !dtos.length) return;
        const canon = canonicalChat(jid);
        if (ownChatLabel(canon)) {
            for (const d of dtos) {
                if (d.fromMe && !d.deleted && (d.status == null || (d.status >= 1 && d.status < STATUS.READ))) {
                    d.status = STATUS.READ;
                }
            }
            return;
        }
        if (canon.endsWith('@g.us') || canon.endsWith('@newsletter') || canon === 'status@broadcast') return;
        let seenRead = false;
        let seenDelivered = false;
        let newestIncomingTs = 0;
        for (let i = dtos.length - 1; i >= 0; i--) {
            const d = dtos[i];
            if (d.deleted || d.hidden) continue;
            if (!d.fromMe) {
                if ((d.ts || 0) > newestIncomingTs) newestIncomingTs = d.ts || 0;
                continue;
            }
            if (d.status != null) {
                if (d.status >= STATUS.READ) seenRead = true;
                else if (d.status >= STATUS.DELIVERY_ACK) seenDelivered = true;
                continue;
            }
            if (seenRead || (newestIncomingTs > 0 && (d.ts || 0) < newestIncomingTs)) {
                d.status = STATUS.READ;
            } else if (seenDelivered) {
                d.status = STATUS.DELIVERY_ACK;
            }
        }
    }

    function enrichQuotedNames(dtos, jids, canon, mine) {
        const isGroup = canon.endsWith('@g.us');
        const dmSavedName = !isGroup ? savedContactName(canon) : null;
        const memberLabels = isGroup ? (chatStore.getMemberLabels?.(canon) || new Map()) : null;
        for (const d of dtos) {
            // Never let a group JID (@g.us) leak as a group message sender or avatar.
            if (isGroup && d.sender && String(d.sender).endsWith('@g.us')) {
                d.sender = '';
                d.avatarJid = '';
            }
            // Saved address-book contact names always win over raw WhatsApp pushNames
            // on both incoming sender labels and quoted reply cards.
            let senderInfo = null;
            if (!d.fromMe && !d.system) {
                if (isGroup) {
                    senderInfo = resolveGroupSenderInfo(d.sender, d.pushName);
                    if (senderInfo.name) d.pushName = senderInfo.name;
                    if (senderInfo.isPush) {
                        d.senderIsPush = true;
                        if (senderInfo.phonePretty) d.senderPhone = senderInfo.phonePretty;
                    }
                    if (d.sender) {
                        const senderCanon = canonicalChat(d.sender);
                        d.avatarJid = (senderCanon && !senderCanon.endsWith('@g.us')) ? senderCanon : d.sender;
                        if (!d.memberLabel && memberLabels && memberLabels.size) {
                            let lbl = memberLabels.get(senderCanon) || memberLabels.get(d.sender) || null;
                            if (!lbl) {
                                for (const rj of getJidMap().related(d.sender)) {
                                    if (memberLabels.has(rj)) { lbl = memberLabels.get(rj); break; }
                                }
                            }
                            if (lbl) d.memberLabel = lbl;
                        }
                    }
                } else if (dmSavedName) {
                    d.pushName = dmSavedName;
                }
            }
            if (d.statusMention) {
                const sm = { ...d.statusMention };
                if (d.fromMe) {
                    sm.posterLabel = 'Your status';
                } else if (isGroup) {
                    const who = (senderInfo?.isSaved && senderInfo.name)
                        ? senderInfo.name
                        : (senderInfo?.phonePretty || senderInfo?.name || d.pushName || '');
                    sm.posterLabel = who ? `${who}'s status` : 'Status update';
                    sm.posterJid = d.avatarJid || d.sender || '';
                } else {
                    const who = dmSavedName || chatDisplayName(canon, null) || formatPhonePretty(digits(canon));
                    sm.posterLabel = who ? `${who}'s status` : 'Status update';
                    sm.posterJid = canon;
                }
                if (!sm.thumbnail && sm.statusId) {
                    const rawStatus = chatStore.getRaw?.('status@broadcast', sm.statusId);
                    if (rawStatus) sm.hasStatusMedia = true;
                }
                d.statusMention = sm;
            }
            if (!d.system && !d.deleted && d.text) {
                const mm = buildMentionMap(d.text, d.mentions, mine);
                if (mm) d.mentionMap = mm;
            }
            if (d.quoted) {
                // Shallow-copy so we never mutate cached meta objects in place.
                d.quoted = { ...d.quoted };
                let qm = null;
                if (d.quoted.id) {
                    for (const j of jids) {
                        const found = store?.messages?.get(j)?.get(d.quoted.id);
                        if (found) { qm = found; break; }
                    }
                    if (!qm && d.quoted.fromMe == null) {
                        for (const j of jids) {
                            const idx = chatStore.getIndexed?.(j, d.quoted.id);
                            if (idx) {
                                d.quoted.fromMe = !!idx.fromMe;
                                if (!d.quoted.sender && idx.sender && !String(idx.sender).endsWith('@g.us')) {
                                    d.quoted.sender = idx.sender;
                                }
                                break;
                            }
                        }
                    }
                }
                if (qm) {
                    d.quoted.fromMe = !!qm.key?.fromMe;
                    if (!d.quoted.sender) d.quoted.sender = msgSenderOf(qm);
                    if (!d.quoted.pushName && qm.pushName) d.quoted.pushName = qm.pushName;
                }
                if (isGroup && d.quoted.sender && String(d.quoted.sender).endsWith('@g.us')) {
                    d.quoted.sender = '';
                }
                const quotedIsMe = d.quoted.fromMe === true ||
                    (d.quoted.fromMe !== false && !!d.quoted.sender && mine.has(digits(d.quoted.sender)));
                if (quotedIsMe) {
                    d.quoted.pushName = 'You';
                    d.quoted.fromMe = true;
                } else if (isGroup) {
                    const resolvedQ = resolveGroupSenderName(d.quoted.sender, d.quoted.pushName);
                    if (resolvedQ) {
                        d.quoted.pushName = resolvedQ;
                    } else if (!cleanDisplayName(d.quoted.pushName)) {
                        const targetJid = d.quoted.sender ? canonicalChat(d.quoted.sender) : '';
                        d.quoted.pushName = (targetJid && !targetJid.endsWith('@g.us'))
                            ? (chatDisplayName(targetJid, null) || String(d.quoted.sender).split('@')[0])
                            : 'Message';
                    }
                } else {
                    if (dmSavedName) {
                        d.quoted.pushName = dmSavedName;
                    } else if (!cleanDisplayName(d.quoted.pushName)) {
                        d.quoted.pushName = chatDisplayName(canon, null) ||
                            String(d.quoted.sender || canon).split('@')[0];
                    }
                }
                if (d.quoted.text && d.quoted.text.includes('@')) {
                    d.quoted.text = replaceMentionsInText(d.quoted.text, [], mine);
                }
            }
            if (d.deleted) { d.text = 'This message was deleted'; d.media = null; d.viewOnce = null; d.poll = null; }
        }
    }

    app.get('/api/messages', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
        // LID ↔ PN: one person can chat under both addresses. Best-effort
        // live lookup, then merge every bucket that maps to this chat.
        // The lookup can take up to 1.5s; never make a poll wait longer than 150ms for it.
        await Promise.race([
            withTimeout(getJidMap().enrich(jid, getSock()), 1500).catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 150)),
        ]);
        subscribePresence(jid);
        const jids = getJidMap().related(jid);
        const canonJid = canonicalChat(jid);

        // Infinite scroll: older history from the SQLite index.
        const before = Number(req.query.before) || 0;
        const beforeId = MSG_ID_RE.test(String(req.query.beforeId || '')) ? String(req.query.beforeId) : '';
        if (before) {
            // Ask for one extra row: it tells us exactly whether older history exists.
            const rows = chatStore.pageBefore(jids, before, limit + 1, beforeId);
            const hasMore = rows.length > limit;
            const page = hasMore ? rows.slice(rows.length - limit) : rows;
            const mineOld = myDigits();
            const oldMetas = new Map();
            const oldIds = page.map((r) => r.id);
            for (const j of jids) {
                for (const [id, meta] of chatStore.getMsgMetas(j, oldIds)) {
                    oldMetas.set(id, mergeMsgMeta(oldMetas.get(id), meta));
                }
            }
            const oldBestStatuses = chatStore.getBestStatusesByMsgIds?.(oldIds);
            if (oldBestStatuses && oldBestStatuses.size) {
                for (const [id, bestSt] of oldBestStatuses) {
                    const prev = oldMetas.get(id) || {};
                    const mergedSt = pickBestStatus(prev.status, bestSt);
                    if (mergedSt !== prev.status) oldMetas.set(id, { ...prev, status: mergedSt });
                }
            }
            const oldDtos = page.map((r) => dbRowToDto(r, oldMetas.get(r.id) || {}, mineOld))
                .filter((d) => !d.hidden);
            if (jid.endsWith('@g.us')) await groupAccess(jid);
            applyDmStatusInference(oldDtos, canonJid);
            enrichQuotedNames(oldDtos, jids, canonJid, mineOld);
            await hydrateGroupInvites(oldDtos);
            return res.json({
                ok: true, jid, history: true, hasMore,
                messages: oldDtos,
            });
        }

        const byId = new Map();
        for (const j of jids) {
            const msgs = store?.messages?.get(j);
            if (!msgs) continue;
            for (const m of msgs.values()) {
                if (m?.message?.reactionMessage) continue; // reactions are noise here
                if (m?.key?.id && !byId.has(m.key.id)) byId.set(m.key.id, m);
            }
        }
        const all = Array.from(byId.values()).sort((a, b) => (msgTs(a) || 0) - (msgTs(b) || 0));
        const list = all.slice(-limit);
        // Always merge SQLite rows missing from memory (after a restart, or for
        // body-less rows like live <unavailable type="view_once"> and group stubs).
        const memIds = new Set(all.map((m) => m?.key?.id));
        const dbFill = chatStore.pageBefore(jids, Number.MAX_SAFE_INTEGER, limit)
            .filter((r) => !memIds.has(r.id));
        // Ticks/reactions/poll meta can be keyed under either address — merge every bucket
        // so higher delivery/read status under a LID never gets masked by SERVER_ACK under PN.
        const metas = new Map();
        const metaIds = list.map((m) => m?.key?.id).concat(dbFill.map((r) => r.id));
        // Also the addresses each message was stored under (LID or phone number), so
        // edits/deletes keyed by either address apply even before the JID link is known.
        const metaJids = new Set(jids);
        for (const m of list) {
            if (m?.key?.remoteJid) {
                metaJids.add(String(m.key.remoteJid));
                metaJids.add(stripDeviceJid(m.key.remoteJid));
            }
            if (m?.key?.remoteJidAlt) {
                metaJids.add(String(m.key.remoteJidAlt));
                metaJids.add(stripDeviceJid(m.key.remoteJidAlt));
            }
        }
        for (const j of metaJids) {
            for (const [id, meta] of chatStore.getMsgMetas(j, metaIds)) {
                metas.set(id, mergeMsgMeta(metas.get(id), meta));
            }
        }
        const bestStatuses = chatStore.getBestStatusesByMsgIds?.(metaIds);
        if (bestStatuses && bestStatuses.size) {
            for (const [id, bestSt] of bestStatuses) {
                const prev = metas.get(id) || {};
                const mergedSt = pickBestStatus(prev.status, bestSt);
                if (mergedSt !== prev.status) metas.set(id, { ...prev, status: mergedSt });
            }
        }
        // Opening a chat marks it read → the sender sees blue ticks.
        markChatRead(jid, all);
        const mine = myDigits();
        const memDtos = list.map((m) => {
            const dto = slimMessage(m, metas.get(m?.key?.id), mine, { resolveName: resolveStubActorName });
            if (dto.system && dto.text) dto.text = normalizeStubNoticeText(dto.text);
            return dto;
        });
        const indexDtos = dbFill.map((r) => dbRowToDto(r, metas.get(r.id) || {}, mine));
        const dtos = indexDtos.concat(memDtos)
            .filter((d) => !d.hidden) // protocol rows are not shown; the target carries the state
            .sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.id).localeCompare(String(b.id)))
            .slice(-limit);
        const access = jid.endsWith('@g.us') ? await groupAccess(jid) : null;
        applyDmStatusInference(dtos, canonJid);
        enrichQuotedNames(dtos, jids, canonJid, mine);
        await hydrateGroupInvites(dtos);
        // Cursor = oldest message on screen. With nothing in memory, ask the
        // index for anything at all, so chats that only exist in SQLite still page.
        const cursorTs = dtos.length ? (dtos[0].ts || 0) : Number.MAX_SAFE_INTEGER;
        const cursorId = dtos.length ? dtos[0].id : '';
        const hasMore = all.length > list.length
            || (cursorTs > 0 && chatStore.pageBefore(jids, cursorTs, 1, cursorId).length > 0);
        const isDirectChat = !canonJid.endsWith('@g.us') && !canonJid.endsWith('@newsletter');
        if (isDirectChat && isBlockedChat(canonJid)) {
            // Re-verify against WhatsApp's authoritative blocklist (bounded to 450ms) so a
            // contact unblocked on the primary phone unlocks immediately when opened here.
            await Promise.race([
                refreshBlocklist(getSock(), { minIntervalMs: 10000 }).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, 450)),
            ]);
        }
        const blocked = isDirectChat && isBlockedChat(canonJid);
        const isBusiness = isDirectChat && isBusinessChat(canonJid);
        const suspended = canonJid.endsWith('@g.us') && isSuspendedGroup(canonJid);
        let pendingRequestsCount = 0;
        if (jid.endsWith('@g.us') && access?.amAdmin && !suspended) {
            const pendingReqs = await getPendingJoinRequests(jid);
            pendingRequestsCount = pendingReqs.length;
        }
        let channelInfo = null;
        if (jid.endsWith('@newsletter')) {
            const meta = await loadChannelMeta(jid);
            if (meta?.name) channelInfo = { name: meta.name };
        }
        let pinnedMessage = chatStore.getPinnedMsg?.(canonJid) || null;
        if (pinnedMessage && pinnedMessage.msgId && (!pinnedMessage.text || (canonJid.endsWith('@g.us') && !pinnedMessage.sender))) {
            const looked = lookupMessagePinInfo(canonJid, pinnedMessage.msgId);
            const nextText = pinnedMessage.text || looked.text || '';
            const nextSender = pinnedMessage.sender || looked.sender || '';
            if (nextText !== pinnedMessage.text || nextSender !== pinnedMessage.sender) {
                pinnedMessage = { ...pinnedMessage, text: nextText, sender: nextSender };
                chatStore.setPinnedMsg?.(canonJid, pinnedMessage);
            }
        }
        res.json({
            ok: true,
            jid,
            groupAccess: access ? {
                announce: access.announce,
                amAdmin: access.amAdmin,
                canSend: access.canSend,
                known: access.known,
                participantsPreview: access.participantsPreview || '',
            } : null,
            pendingRequestsCount,
            pinnedMessage,
            channelInfo,
            blocked,
            isBusiness,
            suspended,
            presence: getPresenceAny(jids),
            lastSeen: lastSeenAny(jids),
            messages: dtos,
            hasMore,
        });
    });

    app.get('/api/search', requireAuth, (req, res) => {
        const q = String(req.query.q || '').trim();
        if (!q) return res.status(400).json({ ok: false, error: 'empty query' });
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
        const seen = new Set();
        const results = [];
        const scopeRaw = req.query.jid ? String(req.query.jid) : '';
        if (scopeRaw && !JID_RE.test(scopeRaw)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const scope = scopeRaw ? getJidMap().related(getJidMap().canonical(scopeRaw)) : null;
        for (const r of chatStore.search(q, limit, scope)) {
            // LID ↔ PN: show one canonical chat per person.
            const cj = getJidMap().canonical(r.chatJid);
            const key = `${cj}|${r.msgId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({
                ...r,
                chatJid: cj,
                chatName: chatDisplayName(cj, { pushName: r.pushName }) || cj.split('@')[0],
                isGroup: cj.endsWith('@g.us'),
            });
        }
        refreshGroupNames(results.slice(0, MAX_GROUP_NAME_FETCHES));
        res.json({ ok: true, q, results });
    });

    app.get('/api/media', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        const msgId = String(req.query.id || '');
        if (!JID_RE.test(jid) && jid !== 'status@broadcast') return res.status(400).json({ ok: false, error: 'invalid jid' });
        if (!MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid id' });
        try {
            const media = await resolveMedia(jid, msgId);
            if (media.error) return res.status(media.error).json({ ok: false, error: media.message });
            res.setHeader('Content-Type', media.mime);
            if (media.kind === 'document' && media.fileName) {
                const safeName = String(media.fileName).replace(/["\\]/g, '_');
                res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
            } else {
                res.setHeader('Content-Disposition', 'inline');
            }
            res.setHeader('Cache-Control', 'private, max-age=3600');
            sendWithRange(req, res, media.buf);
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.get('/api/avatar', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        try {
            const avatar = await resolveAvatar(jid);
            if (!avatar) return res.status(404).send('no avatar');
            res.setHeader('Content-Type', avatar.mime);
            res.setHeader('Cache-Control', 'private, max-age=3600');
            res.send(avatar.buf);
        } catch (e) {
            res.status(404).send('no avatar');
        }
    });

    app.post('/api/typing', requireAuth, jsonParser, async (req, res) => {
        const { jid, composing } = req.body || {};
        if (typeof jid !== 'string' || !JID_RE.test(jid)) {
            return res.status(400).json({ ok: false, error: 'invalid jid' });
        }
        const sock = getSock();
        if (!sock || typeof sock.sendPresenceUpdate !== 'function') {
            return res.status(503).json({ ok: false, error: 'bot is not connected' });
        }
        try {
            await sock.sendPresenceUpdate(composing ? 'composing' : 'paused', jid);
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/react', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, emoji } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) {
                return res.status(400).json({ ok: false, error: 'invalid msgId' });
            }
            if (typeof emoji !== 'string' || emoji.length > 32) {
                return res.status(400).json({ ok: false, error: 'invalid emoji' });
            }
            const text = emoji.trim();
            if (text && (Array.from(text).length > 8 || !/\S/.test(text))) {
                return res.status(400).json({ ok: false, error: 'invalid emoji' });
            }
            // Recent store first, then the SQLite index (empty recent store after a restart).
            const found = findStored(jid, msgId);
            if (!found) {
                return res.status(404).json({ ok: false, error: 'message not in recent store' });
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            // An empty emoji removes our reaction (WhatsApp semantics).
            await sock.sendMessage(found.msg.key.remoteJid, { react: { text, key: found.msg.key } });
            const canonReact = canonicalChat(found.msg.key.remoteJid || jid);
            const reactions = applyReactionUpdate(canonReact, msgId, text, 'me', { fromMe: true });
            emitEvent('message', { jid: canonReact });
            res.json({
                ok: true,
                id: msgId,
                reactions: reactions.map((r) => ({ emoji: r.emoji, count: r.senders.length, byMe: r.senders.includes('me') })),
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Detailed list of who reacted to a message (for the WhatsApp-style reactions popup).
    app.get('/api/reactions', requireAuth, (req, res) => {
        try {
            const jid = String(req.query.jid || '');
            const msgId = String(req.query.msgId || '');
            if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (!MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });

            const canon = canonicalChat(jid);
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            const mine = myDigits();
            const myJid = myPnJid() || myLidJid() || '';

            const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);

            // Collect raw reaction buckets across related chat aliases (and fallback to in-memory msg.reactions).
            let rawList = [];
            for (const rj of related) {
                const meta = chatStore.getMsgMeta(rj, msgId);
                if (Array.isArray(meta?.reactions) && meta.reactions.length) {
                    rawList = meta.reactions;
                    break;
                }
            }
            if (!rawList.length) {
                const found = findStored(jid, msgId);
                const embedded = found?.msg?.reactions;
                if (Array.isArray(embedded) && embedded.length) {
                    const map = new Map();
                    for (const er of embedded) {
                        const em = typeof er?.text === 'string' ? er.text.trim() : '';
                        if (!em) continue;
                        const s = reactionSender(er.key);
                        if (!map.has(em)) map.set(em, []);
                        map.get(em).push(s);
                    }
                    rawList = Array.from(map.entries()).map(([emoji, senders]) => ({ emoji, senders }));
                }
            }

            // Deduplicate reactors across legacy LID/PN/me forms and resolve names/avatars.
            const seenReactor = new Set();
            const reactors = [];
            const emojiMap = new Map(); // emoji -> { emoji, count, byMe }

            for (const bucket of rawList) {
                const emoji = typeof bucket?.emoji === 'string' ? bucket.emoji.trim() : '';
                if (!emoji) continue;
                for (const rawSender of (bucket.senders || [])) {
                    const sStr = String(rawSender || '').trim();
                    if (!sStr) continue;
                    const fromMe = sStr === 'me' || (digits(sStr) && mine.has(digits(sStr)));
                    const resolvedJid = fromMe ? myJid : (canonicalChat(sStr) || sStr);
                    const dedupeKey = fromMe ? 'me' : (resolvedJid || sStr);
                    if (seenReactor.has(dedupeKey)) continue;
                    seenReactor.add(dedupeKey);

                    let name = 'You';
                    let isPush = false;
                    let phone = '';
                    let hasStatus = false;
                    let statusViewed = false;
                    if (!fromMe) {
                        if (resolvedJid && resolvedJid !== 'unknown' && !resolvedJid.endsWith('@g.us')) {
                            const info = resolveGroupSenderInfo(resolvedJid, '');
                            name = info.name || formatPhonePretty(digits(resolvedJid)) || resolvedJid.split('@')[0];
                            isPush = !!info.isPush;
                            phone = info.phonePretty || (resolvedJid.endsWith('@s.whatsapp.net') ? formatPhonePretty(digits(resolvedJid)) : '');
                            const st = activeStatusMap.get(canonicalChat(resolvedJid));
                            hasStatus = !!st;
                            statusViewed = hasStatus && st.unread === 0;
                        } else {
                            name = 'Participant';
                        }
                    }

                    reactors.push({
                        emoji,
                        fromMe,
                        jid: resolvedJid,
                        name,
                        isPush,
                        phone: (!fromMe && phone && phone !== name) ? phone : '',
                        hasStatus,
                        statusViewed,
                    });

                    const cur = emojiMap.get(emoji) || { emoji, count: 0, byMe: false };
                    cur.count++;
                    if (fromMe) cur.byMe = true;
                    emojiMap.set(emoji, cur);
                }
            }

            // WhatsApp order: You first, then alphabetical by display name.
            reactors.sort((a, b) => {
                if (a.fromMe !== b.fromMe) return a.fromMe ? -1 : 1;
                return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
            });

            const counts = Array.from(emojiMap.values()).sort((a, b) => b.count - a.count);
            res.json({
                ok: true,
                msgId,
                total: reactors.length,
                counts,
                reactors,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Find a message we hold in memory, under either address of its chat.
    function findStored(jid, msgId) {
        for (const j of getJidMap().related(String(jid))) {
            const msg = store?.messages?.get(j)?.get(String(msgId));
            if (msg) return { msg, chat: j };
        }
        // Last resort in memory: the id alone (WhatsApp message ids are unique), for
        // protocol keys that name a chat address we do not store the message under.
        if (store?.messages instanceof Map) {
            for (const [chatKey, byId] of store.messages) {
                const msg = byId?.get?.(String(msgId));
                if (msg) return { msg, chat: chatKey };
            }
        }
        // After a restart the recent store is empty: quote from the SQLite index instead.
        for (const j of getJidMap().related(String(jid))) {
            const row = chatStore.getIndexed(j, msgId);
            if (row) return { msg: quoteFromIndex(row), chat: row.chatJid };
        }
        return null;
    }

    // Build the minimal WhatsApp message shape a quote needs (id, sender, text).
    function quoteFromIndex(row) {
        const isGroup = String(row.chatJid).endsWith('@g.us');
        return {
            key: {
                remoteJid: row.chatJid,
                id: row.id,
                fromMe: row.fromMe,
                ...(isGroup && row.sender ? { participant: row.sender } : {}),
            },
            message: { conversation: row.text },
            messageTimestamp: Math.floor((row.ts || 0) / 1000),
            pushName: row.fromMe ? '' : (chatStore.phonebookName(row.sender) || ''),
        };
    }

    function afterOutgoing(jid, sent) {
        const canon = canonicalChat(jid);
        try { store?.storeMessage?.(canon || jid, sent, getJidMap().related(canon || jid)); } catch (_) {}
        try {
            if (canon && sent?.key?.remoteJid && sent.key.remoteJid !== canon) {
                chatStore.logMessage({ ...sent, key: { ...sent.key, remoteJid: canon } });
            } else {
                chatStore.logMessage(sent);
            }
        } catch (_) {}
        try {
            const msgId = sent?.key?.id;
            const initialStatus = ownChatLabel(canon) ? STATUS.READ : STATUS.SERVER_ACK;
            const bestAlready = msgId ? chatStore.getBestStatusByMsgId?.(msgId) : null;
            recordStatusMeta(canon, msgId, pickBestStatus(initialStatus, bestAlready));
        } catch (_) {}
        emitEvent('message', { jid: canon });
    }

    // Voice note: browser recording → OGG/Opus + duration + 64-bar waveform.
    app.post('/api/voice', requireAuth, sendParser, async (req, res) => {
        try {
            const { jid, audio, quotedMsgId } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof audio !== 'string' || !audio) {
                return res.status(400).json({ ok: false, error: 'missing audio' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            const buf = Buffer.from(audio, 'base64');
            if (!buf.length || buf.length > MAX_VOICE_BYTES) {
                return res.status(400).json({ ok: false, error: `voice note too large (max ${MAX_VOICE_BYTES / 1024 / 1024}MB)` });
            }
            let quoted = null;
            if (quotedMsgId != null) {
                const found = typeof quotedMsgId === 'string' && MSG_ID_RE.test(quotedMsgId) ? findStored(jid, quotedMsgId) : null;
                if (!found) return res.status(400).json({ ok: false, error: 'quoted message not in recent store' });
                quoted = found.msg;
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            let conv;
            try {
                conv = await convertAudio(buf);
            } catch (_) {
                return res.status(500).json({ ok: false, error: 'could not convert audio (is ffmpeg installed?)' });
            }
            const seconds = Math.max(1, Math.round(conv.pcm.length / 2 / 16000));
            const waveform = waveformFromPcm(conv.pcm);
            const sent = await sendVoice(sock, jid, conv.opus, { seconds, waveform, quoted });
            afterOutgoing(jid, sent);
            res.json({ ok: true, id: sent?.key?.id || null, seconds });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Delete for everyone (WhatsApp: own messages within ~48 h).
    app.post('/api/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const hours = (Date.now() - msgTs(found.msg)) / 3600000;
            if (found.msg.key.fromMe && hours > 48) {
                return res.status(400).json({ ok: false, error: 'delete for everyone is only allowed within 48 hours' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            await sock.sendMessage(found.msg.key.remoteJid, { delete: found.msg.key });
            markDeletedEverywhere(found.msg.key);
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Pin / unpin for everyone. WhatsApp keeps a pin for a fixed time; 24 hours here.
    app.post('/api/pin', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, pin, time } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof pin !== 'boolean') return res.status(400).json({ ok: false, error: 'pin must be true or false' });
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const ALLOWED_DURATIONS = new Set([86400, 604800, 2592000]);
            const durationSec = ALLOWED_DURATIONS.has(Number(time)) ? Number(time) : 604800;
            // Exact JuneX-baileys `AnyMessageContent` shape: `{ pin: WAMessageKey, type: 1|2, time?: secs }`.
            await sock.sendMessage(found.msg.key.remoteJid, pin
                ? { pin: found.msg.key, type: 1, time: durationSec }
                : { pin: found.msg.key, type: 2 }
            );
            const canonPin = canonicalChat(found.msg.key.remoteJid);
            if (pin) {
                const text = String(messageText(found.msg, { resolveName: resolveStubActorName }) || '').slice(0, 240);
                const sender = resolvePinSenderLabel(canonPin, found.msg);
                chatStore.setPinnedMsg?.(canonPin, {
                    msgId,
                    sender,
                    text,
                    ts: Date.now(),
                    expiresTs: Date.now() + durationSec * 1000,
                });
            } else {
                chatStore.clearPinnedMsg?.(canonPin, msgId);
            }
            emitEvent('message', { jid: canonPin });
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Accept a WhatsApp group invite link (`chat.whatsapp.com/<code>`) from a Group invite card.
    app.post('/api/group/join', requireAuth, jsonParser, async (req, res) => {
        try {
            const code = String(req.body?.code || '').trim();
            if (!/^[A-Za-z0-9]{15,30}$/.test(code)) {
                return res.status(400).json({ ok: false, error: 'invalid invite code' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupAcceptInvite !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const joinedJid = await withTimeout(sock.groupAcceptInvite(code), 10000);
            let name = '';
            if (joinedJid && typeof sock.groupMetadata === 'function') {
                try {
                    const meta = await withTimeout(sock.groupMetadata(joinedJid), 4000);
                    if (meta) {
                        handleGroups([meta], 'join');
                        name = cleanDisplayName(meta.subject || '') || '';
                    }
                } catch (_) {}
            }
            emitEvent('chats', { jid: joinedJid || '', action: 'join' });
            res.json({ ok: true, jid: joinedJid || null, name });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || 'Could not join group' });
        }
    });

    // Builds the lastMessages entry chatModify needs, or null when a field is missing.
    function lastMessageForSync(chatJid, id, fromMe, participant, tsMs) {
        if (!chatJid || !id || typeof fromMe !== 'boolean' || !tsMs || !Number.isFinite(Number(tsMs))) return null;
        const isGroup = String(chatJid).endsWith('@g.us');
        if (isGroup && !fromMe && !participant) return null;
        const key = { remoteJid: String(chatJid), id: String(id), fromMe };
        if (participant) key.participant = String(participant);
        return [{ key, messageTimestamp: Math.floor(Number(tsMs) / 1000) }];
    }

    // Calls tab: newest first, with canonical peer JIDs, names, group flag, and status rings.
    app.get('/api/calls', requireAuth, (req, res) => {
        ensureCallsRepaired();
        const mine = myDigits();
        const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
        const rows = [];
        const seen = new Set();
        for (const c of chatStore.listCalls(150)) {
            const canon = canonicalChat(c.jid) || c.jid;
            if (!canon || canon === 'status@broadcast' || canon.endsWith('@newsletter')) continue;
            // You cannot call yourself — filter out any legacy mirror rows attributed to self-chat.
            if (mine.size && mine.has(digits(canon))) continue;
            if (seen.has(c.id)) continue;
            seen.add(c.id);
            const isGroup = canon.endsWith('@g.us');
            let name = '';
            try { name = chatDisplayName(canon, null) || ''; } catch (_) {}
            if (!name && !isGroup && canon.endsWith('@s.whatsapp.net')) {
                name = formatPhonePretty(digits(canon));
            }
            // A call still "ringing" after 3 minutes never got a final event from WhatsApp.
            const outcome = c.outcome === 'ringing' && Date.now() - c.ts > 3 * 60 * 1000 ? 'ended' : c.outcome;
            const st = !isGroup ? activeStatusMap.get(canon) : null;
            rows.push({
                ...c,
                jid: canon,
                isGroup,
                outcome,
                name: name || canon.split('@')[0],
                number: canon.split('@')[0],
                hasStatus: !!st,
                statusViewed: !!st && st.unread === 0,
            });
            if (rows.length >= 100) break;
        }
        res.json({ ok: true, calls: rows });
    });

    // New chat and status picker: who I message most, and saved contacts with no chats yet.
    app.get('/api/people', requireAuth, (req, res) => {
        try {
            const sock = getSock();
            const me = new Set([digits(sock?.user?.id), digits(sock?.user?.lid)].filter(Boolean));
            const frequent = chatStore.outgoingCounts(40)
                .filter((r) => /@(s\.whatsapp\.net|lid)$/.test(r.jid) && !me.has(digits(r.jid)))
                .slice(0, 20)
                .map((r) => {
                    let name = '';
                    try { name = chatDisplayName(r.jid, null) || ''; } catch (_) {}
                    return { jid: r.jid, count: r.count, name: name || r.jid.split('@')[0] };
                });
            const messaged = new Set(chatStore.chatJidsWithMessages());
            const saved = chatStore.savedContacts()
                .filter((c) => !messaged.has(c.jid))
                .map((c) => ({ jid: c.jid, name: c.name, number: c.number }));
            res.json({ ok: true, frequent, saved });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // My posted statuses from the last day, for the Status viewer.
    app.get('/api/status/mine', requireAuth, (req, res) => {
        res.json({ ok: true, items: chatStore.ownStatuses(Date.now() - STATUS_WINDOW_MS) });
    });

    // Post a photo or video to My status. Visible to the people I have chatted with.
    app.post('/api/status', requireAuth, sendParser, async (req, res) => {
        try {
            const { media, text } = req.body || {};
            if (!media || typeof media !== 'object' || typeof media.mime !== 'string' || typeof media.data !== 'string') {
                return res.status(400).json({ ok: false, error: 'a photo or video is required' });
            }
            const isImage = media.mime.startsWith('image/');
            const isVideo = media.mime.startsWith('video/');
            if (!isImage && !isVideo) return res.status(400).json({ ok: false, error: 'status supports photos and videos' });
            const buf = Buffer.from(media.data, 'base64');
            if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
                return res.status(400).json({ ok: false, error: `media too large (max ${MAX_MEDIA_BYTES / 1024 / 1024}MB)` });
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const caption = typeof text === 'string' ? text.slice(0, 700) : '';
            const audience = chatStore.chatJidsWithMessages()
                .filter((j) => /@(s\.whatsapp\.net|lid)$/.test(j))
                .slice(0, 300);
            if (!audience.length) return res.status(409).json({ ok: false, error: 'no contacts to show this status to yet' });
            const payload = isImage
                ? { image: buf, ...(caption ? { caption } : {}) }
                : { video: buf, ...(caption ? { caption } : {}) };
            const sent = await sock.sendMessage('status@broadcast', payload, { statusJidList: audience });
            const id = sent?.key?.id;
            if (id) chatStore.recordOwnStatus(id, caption || (isImage ? 'Photo' : 'Video'), Date.now(), 'Me');
            res.json({ ok: true, id: id || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Swipe actions on a chat row. Each one is synced to the phone with chatModify.
    app.post('/api/chat/action', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const ACTIONS = ['archive', 'unarchive', 'pin', 'unpin', 'markRead', 'markUnread', 'favorite', 'unfavorite'];
            if (!ACTIONS.includes(action)) return res.status(400).json({ ok: false, error: 'unknown action' });
            // Favorite / unfavorite is persisted locally in SQLite so users can filter Favorites.
            if (action === 'favorite' || action === 'unfavorite') {
                const canonFav = getJidMap().canonical(jid);
                chatStore.setFlag(canonFav, 'favorite', action === 'favorite');
                emitEvent('chats', { jid: canonFav, action });
                return res.json({ ok: true, favorite: action === 'favorite' });
            }
            // Archive and unarchive from the web are paused: they coincided with session conflicts that force a relink.
            if (action === 'archive' || action === 'unarchive') {
                return res.status(501).json({ ok: false, error: 'Archive and unarchive from the web are paused while a session conflict is investigated. Nothing was changed.' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.chatModify !== 'function') return res.status(501).json({ ok: false, error: 'chat actions are not supported by this bot version' });

            const canon = getJidMap().canonical(jid);
            // WhatsApp needs the newest message to sync archive and read state.
            let lastMessages = null;
            if (['archive', 'unarchive', 'markRead', 'markUnread'].includes(action)) {
                // WhatsApp can log every linked device out if chatModify gets incomplete data
                // (Baileys docs). So the last message must be complete, or the action is skipped.
                for (const k of getJidMap().related(canon)) {
                    const msgs = store?.messages?.get(k);
                    if (!msgs || !msgs.size) continue;
                    const last = Array.from(msgs.values()).filter((m) => m?.key).pop();
                    const lastPart = last?.key?.participant || last?.participant || last?.key?.participantAlt || null;
                    lastMessages = lastMessageForSync(k, last?.key?.id, last?.key?.fromMe, lastPart, msgTs(last));
                    if (lastMessages) break;
                }
                // Archived chats are often not in memory any more; use the newest stored message.
                if (!lastMessages) {
                    for (const k of getJidMap().related(canon)) {
                        const lk = chatStore.latestKey(k);
                        if (!lk) continue;
                        const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                        lastMessages = lastMessageForSync(k, lk.id, lk.fromMe, participant, lk.ts);
                        if (lastMessages) break;
                    }
                }
                if (!lastMessages) return res.status(409).json({ ok: false, error: 'not enough stored message data to sync this chat safely, so nothing was changed' });
            }

            const modify = {
                archive: { archive: true, lastMessages },
                unarchive: { archive: false, lastMessages },
                pin: { pin: true },
                unpin: { pin: false },
                markRead: { markRead: true, lastMessages },
                markUnread: { markRead: false, lastMessages },
            }[action];
            global.lastWebChatAction = `${action} @ ${new Date().toISOString()}`;
            try {
                await sock.chatModify(modify, canon);
            } catch (err) {
                throw err;
            }

            // Local state follows only after WhatsApp accepted the change.
            if (action === 'archive' || action === 'unarchive') chatStore.setArchived(canon, action === 'archive');
            if (action === 'pin' || action === 'unpin') chatStore.setFlag(canon, 'pinned', action === 'pin');
            if (action === 'markRead') {
                chatStore.setRead(canon, Date.now());
                chatStore.clearSyncedUnread?.(getJidMap().related(canon));
                chatStore.setFlag(canon, 'manual_unread', false);
            }
            if (action === 'markUnread') chatStore.setFlag(canon, 'manual_unread', true);
            emitEvent('chats', { jid: canon, action });
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Block / unblock a 1:1 contact on WhatsApp and persist immediately in WebChat.
    app.post('/api/chat/block', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, blocked } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (typeof blocked !== 'boolean') {
                return res.status(400).json({ ok: false, error: 'blocked must be true or false' });
            }
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter') || ownChatLabel(canon)) {
                return res.status(400).json({ ok: false, error: 'only direct contacts can be blocked or unblocked' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.updateBlockStatus !== 'function') {
                return res.status(501).json({ ok: false, error: 'blocking is not supported by this bot version' });
            }
            const action = blocked ? 'block' : 'unblock';
            const related = getJidMap().related(canon);
            // Unblocking with a LID avoids needing a PN lookup in signalRepository;
            // blocking prefers PN when available, falling back to any related address.
            const candidates = blocked
                ? Array.from(new Set([canon, jid, ...related]))
                : Array.from(new Set([...related.filter((r) => r.endsWith('@lid')), canon, jid, ...related]));
            let lastErr = null;
            let done = false;
            for (const target of candidates) {
                if (!/@(s\.whatsapp\.net|lid)$/.test(target)) continue;
                try {
                    await withTimeout(sock.updateBlockStatus(target, action), 15000);
                    done = true;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!done) throw (lastErr || new Error('Could not update block status'));
            lastBlocklistSyncAt = Date.now();
            handleBlocklist(candidates, blocked ? 'add' : 'remove');
            res.json({ ok: true, jid: canon, blocked, isBusiness: isBusinessChat(canon) });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Delete a chat on WhatsApp (chatModify deleteChatAction) and purge its local index/memory rows.
    app.post('/api/chat/delete', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@newsletter') || ownChatLabel(canon)) {
                return res.status(400).json({ ok: false, error: 'this chat cannot be deleted here' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.chatModify !== 'function') {
                return res.status(501).json({ ok: false, error: 'deleting chats is not supported by this bot version' });
            }
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            let lastMessages = null;
            for (const k of related) {
                const msgs = store?.messages?.get(k);
                if (!msgs || !msgs.size) continue;
                const last = Array.from(msgs.values()).filter((m) => m?.key).pop();
                const lastPart = last?.key?.participant || last?.participant || last?.key?.participantAlt || null;
                lastMessages = lastMessageForSync(k, last?.key?.id, last?.key?.fromMe, lastPart, msgTs(last));
                if (lastMessages) break;
            }
            if (!lastMessages) {
                for (const k of related) {
                    const lk = chatStore.latestKey(k);
                    if (!lk) continue;
                    const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                    lastMessages = lastMessageForSync(k, lk.id, lk.fromMe, participant, lk.ts);
                    if (lastMessages) break;
                }
            }
            if (!lastMessages) {
                return res.status(409).json({ ok: false, error: 'not enough stored message data to delete this chat on WhatsApp safely, so nothing was changed' });
            }
            global.lastWebChatAction = `deleteChat @ ${new Date().toISOString()}`;
            await withTimeout(sock.chatModify({ delete: true, lastMessages }, canon), 15000);
            for (const k of related) {
                store?.messages?.delete(k);
            }
            chatStore.purgeChat?.(related);
            emitEvent('chats', { jid: canon, action: 'delete' });
            res.json({ ok: true, jid: canon });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    /* ── Contact / Group Info, Media Gallery, Starred, Mute, Clear & Group Actions ── */
    async function fetchContactAbout(jid, sock) {
        const canon = canonicalChat(jid);
        if (!canon || canon.endsWith('@g.us') || canon.endsWith('@newsletter')) return '';
        const hit = aboutCache.get(canon);
        if (hit && Date.now() - hit.ts < ABOUT_CACHE_TTL) return hit.about;
        if (!sock || typeof sock.fetchStatus !== 'function') return hit?.about || '';
        try {
            const raw = await withTimeout(sock.fetchStatus(canon), 2500);
            let text = '';
            const first = Array.isArray(raw) ? raw[0] : raw;
            if (typeof first === 'string') text = first;
            else if (typeof first?.status === 'string') text = first.status;
            else if (typeof first?.status?.status === 'string') text = first.status.status;
            const cleaned = cleanDisplayName(text).slice(0, 200);
            aboutCache.set(canon, { ts: Date.now(), about: cleaned });
            return cleaned;
        } catch (_) {
            aboutCache.set(canon, { ts: Date.now() - ABOUT_CACHE_TTL + 60 * 1000, about: hit?.about || '' });
            return hit?.about || '';
        }
    }

    const INFO_URL_RE = /https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+/gi;

    function collectChatMediaSummary(jids, limit = 120) {
        const media = [];
        const docs = [];
        const links = [];
        const seenRaw = new Set();
        const seenLink = new Set();

        const inspectMsg = (chatJid, id, ts, msg) => {
            if (!id || seenRaw.has(id)) return;
            const inner = unwrapMessage(msg?.message || {});
            const m = extractMedia(inner);
            if (!m) return;
            seenRaw.add(id);
            const c = m.content || {};
            if (m.kind === 'image' || m.kind === 'video') {
                media.push({
                    id,
                    chatJid,
                    kind: m.kind,
                    ts: Number(ts) || msgTs(msg) || 0,
                    caption: String(m.caption || '').slice(0, 140),
                    url: `/api/media?jid=${encodeURIComponent(chatJid)}&id=${encodeURIComponent(id)}`,
                });
            } else if (m.kind === 'document') {
                docs.push({
                    id,
                    chatJid,
                    kind: 'document',
                    ts: Number(ts) || msgTs(msg) || 0,
                    fileName: m.fileName || 'Document',
                    mime: m.mime || '',
                    size: toLongNumber(c.fileLength) || null,
                    pageCount: Number(c.pageCount) > 0 ? Number(c.pageCount) : null,
                    url: `/api/media?jid=${encodeURIComponent(chatJid)}&id=${encodeURIComponent(id)}`,
                });
            }
        };

        const addLinkRow = (chatJid, id, ts, text, senderName) => {
            if (!id || !text || seenLink.has(id)) return;
            const matches = String(text).match(INFO_URL_RE);
            if (!matches || !matches.length) return;
            seenLink.add(id);
            const rawUrl = matches[0];
            const href = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
            let host = '';
            try { host = new URL(href).hostname.replace(/^www\./, ''); } catch (_) {}
            links.push({
                id,
                chatJid,
                ts: Number(ts) || 0,
                url: href,
                host: host || rawUrl,
                text: String(text).slice(0, 200),
                sender: senderName || '',
            });
        };

        // In-memory recent messages first
        for (const k of jids) {
            const byId = store?.messages?.get(k);
            if (!byId) continue;
            for (const [id, msg] of byId) {
                const meta = chatStore.getMsgMeta(canonicalChat(k), id);
                if (meta?.deleted) continue;
                inspectMsg(k, id, msgTs(msg), msg);
                const txt = messageText(msg, { resolveName: resolveStubActorName });
                if (txt && /https?:\/\/|www\./i.test(txt)) {
                    addLinkRow(k, id, msgTs(msg), txt, msg.key?.fromMe ? 'You' : (msg.pushName || ''));
                }
            }
        }
        // Persistent SQLite raw & indexed rows
        const stored = chatStore.listChatMedia?.(jids, limit) || { rawRows: [], linkRows: [] };
        for (const r of stored.rawRows) {
            if (seenRaw.has(r.msg_id)) continue;
            try {
                inspectMsg(r.chat_jid, r.msg_id, r.ts, JSON.parse(r.body));
            } catch (_) {}
        }
        for (const r of stored.linkRows) {
            addLinkRow(r.chat_jid, r.msg_id, r.ts, r.text, r.from_me ? 'You' : (r.push_name || ''));
        }

        media.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        docs.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        links.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        return {
            media: media.slice(0, limit),
            docs: docs.slice(0, limit),
            links: links.slice(0, limit),
            totalCount: media.length + docs.length + links.length,
        };
    }

    async function ensureGroupMeta(jid, sock, force = false) {
        const hit = groupMetaRawCache.get(jid);
        if (!force && hit && Date.now() - hit.ts < GROUP_META_RAW_TTL && Array.isArray(hit.meta?.participants) && hit.meta.participants.length) {
            return hit.meta;
        }
        if (sock && typeof sock.groupMetadata === 'function') {
            try {
                const meta = await withTimeout(sock.groupMetadata(jid), 5000);
                if (meta) {
                    rememberGroupMeta(meta);
                    learnGroupParticipants(meta.participants);
                    return meta;
                }
            } catch (_) {}
        }
        return hit?.meta || null;
    }

    function buildGroupPreviewFromParticipants(participants, mine) {
        const names = [];
        for (const p of (participants || [])) {
            if (names.length >= 6) break;
            const ids = [p?.phoneNumber, p?.id, p?.lid].filter(Boolean).map(String);
            if (ids.some((x) => mine.has(digits(x)))) continue;
            const pick = ids.find((x) => x.endsWith('@s.whatsapp.net')) || ids[0];
            if (!pick) continue;
            const info = resolveGroupSenderInfo(pick, '');
            const lbl = info.isSaved ? info.name : (info.isPush ? `~ ${info.name}` : (info.phonePretty || info.name));
            if (lbl && !names.includes(lbl)) names.push(lbl);
        }
        return names.join(', ');
    }

    app.get('/api/chat/info', requireAuth, async (req, res) => {
        try {
            const jid = String(req.query.jid || '');
            if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            const isGroup = canon.endsWith('@g.us');
            const isChannel = canon.endsWith('@newsletter');
            const sock = getSock();
            const mine = myDigits();

            const chatRow = (chatStore.listChats?.(500) || []).find((r) => canonicalChat(r.chatJid) === canon) || null;
            const muteEnd = Number(chatRow?.muteEnd || 0);
            const muted = muteEnd > Date.now();
            const archived = chatStore.isArchived(canon);
            const pinned = chatStore.getFlag(canon, 'pinned');
            const favorite = chatStore.getFlag(canon, 'favorite');
            const blocked = !isGroup && !isChannel && isBlockedChat(canon);
            const isBusiness = !isGroup && !isChannel && isBusinessChat(canon);
            const suspended = isGroup && isSuspendedGroup(canon);

            const mediaSummary = collectChatMediaSummary(jids, 60);
            const starred = chatStore.listStarred?.(jids, 100) || [];

            const activeStatusMap = buildActiveStatusMap(Date.now() - STATUS_WINDOW_MS);
            const selfStatus = (!isGroup && !isChannel && !blocked) ? activeStatusMap.get(canon) : null;

            const base = {
                ok: true,
                jid: canon,
                isGroup,
                isChannel,
                name: chatDisplayName(canon, null) || cleanDisplayName(chatRow?.name) || canon.split('@')[0],
                phone: (!isGroup && !isChannel && canon.endsWith('@s.whatsapp.net')) ? formatPhonePretty(digits(canon)) : '',
                muted,
                muteEnd: muted ? muteEnd : 0,
                archived,
                pinned,
                favorite,
                blocked,
                isBusiness,
                suspended,
                hasStatus: !!selfStatus,
                statusViewed: !!selfStatus && selfStatus.unread === 0,
                mediaCount: mediaSummary.totalCount,
                mediaPreview: mediaSummary.media.slice(0, 6),
                docsCount: mediaSummary.docs.length,
                linksCount: mediaSummary.links.length,
                starredCount: starred.length,
                disappearingDuration: 0,
            };

            if (isGroup) {
                const meta = await ensureGroupMeta(canon, sock);
                const parts = meta?.participants || [];
                const pnFor = sock ? await resolvePhoneNumbers(parts, sock).catch(() => new Map()) : new Map();
                const labels = chatStore.getMemberLabels?.(canon) || new Map();

                const members = [];
                let amAdmin = false;
                let myMemberLabel = '';

                for (const p of parts) {
                    const rawId = String(p?.id || '');
                    const pn = pnFor.get(rawId) || (p?.phoneNumber && String(p.phoneNumber).endsWith('@s.whatsapp.net') ? String(p.phoneNumber) : null) || (rawId.endsWith('@s.whatsapp.net') ? rawId : null);
                    const chatJid = pn || canonicalChat(rawId);
                    if (!chatJid || !JID_RE.test(chatJid)) continue;
                    const ids = [rawId, p?.lid, p?.phoneNumber, pn, chatJid].filter(Boolean).map(String);
                    const me = ids.some((x) => mine.has(digits(x)) || jidCandidates(x).some((c) => mine.has(digits(c))));
                    const isAdmin = p?.admin === 'admin' || p?.admin === 'superadmin';
                    if (me && isAdmin) amAdmin = true;

                    let memberLabel = '';
                    for (const cand of ids) {
                        const l = labels.get(cand) || labels.get(canonicalChat(cand));
                        if (l) { memberLabel = l; break; }
                    }
                    if (!memberLabel && p?.memberLabel) memberLabel = cleanDisplayName(p.memberLabel);
                    if (me && memberLabel) myMemberLabel = memberLabel;

                    const info = me
                        ? { name: 'You', isSaved: true, isPush: false, phonePretty: '' }
                        : resolveGroupSenderInfo(pn || rawId, '');
                    const phonePretty = (!me && pn) ? formatPhonePretty(digits(pn)) : (info.phonePretty || '');
                    const memberStatus = !me ? activeStatusMap.get(canonicalChat(chatJid)) : null;
                    const hasStatus = !!memberStatus;
                    const statusViewed = hasStatus && memberStatus.unread === 0;
                    const cachedAbout = aboutCache.get(canonicalChat(chatJid))?.about || '';
                    members.push({
                        jid: chatJid,
                        name: me ? 'You' : (info.name || phonePretty || 'Member'),
                        isPush: !me && !!info.isPush,
                        phone: phonePretty,
                        admin: isAdmin,
                        superadmin: p?.admin === 'superadmin',
                        me,
                        memberLabel,
                        about: cachedAbout,
                        hasStatus,
                        statusViewed,
                    });
                }

                // Sort exactly like WhatsApp Web: You first, then Group Admins A-Z, then Members A-Z.
                members.sort((a, b) => {
                    if (a.me !== b.me) return a.me ? -1 : 1;
                    if (a.admin !== b.admin) return a.admin ? -1 : 1;
                    return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
                });

                let createdBy = '';
                const ownerCand = meta?.ownerPn || meta?.owner || '';
                if (ownerCand) {
                    if (mine.has(digits(ownerCand))) createdBy = 'You';
                    else {
                        const oInfo = resolveGroupSenderInfo(ownerCand, '');
                        createdBy = oInfo.isPush ? `~ ${oInfo.name}` : (oInfo.name || formatPhonePretty(digits(ownerCand)));
                    }
                }

                return res.json({
                    ...base,
                    name: cleanDisplayName(meta?.subject) || base.name,
                    desc: String(meta?.desc || ''),
                    memberCount: Number(meta?.size) || members.length,
                    creation: Number(meta?.creation) ? Number(meta.creation) * 1000 : 0,
                    createdBy,
                    announce: !!meta?.announce,
                    restrict: !!meta?.restrict,
                    joinApprovalMode: !!meta?.joinApprovalMode,
                    disappearingDuration: Number(meta?.ephemeralDuration) || 0,
                    amAdmin,
                    canAddMembers: !suspended && (amAdmin || meta?.memberAddMode === true),
                    myMemberLabel,
                    members,
                });
            }

            if (isChannel) {
                const meta = await loadChannelMeta(canon);
                return res.json({
                    ...base,
                    name: meta?.name || base.name,
                    desc: meta?.description || '',
                });
            }

            // Direct Contact Info: fetch WhatsApp "About" bio + compute "N groups in common".
            const about = await fetchContactAbout(canon, sock);
            if (!groupMetaRawCache.size && sock && typeof sock.groupFetchAllParticipating === 'function') {
                try {
                    const allG = await withTimeout(sock.groupFetchAllParticipating(), 4500);
                    handleGroups(allG, 'info');
                } catch (_) {}
            }
            const targetDigits = new Set(jids.map((j) => digits(j)).filter(Boolean));
            const commonGroups = [];
            for (const [gid, entry] of groupMetaRawCache) {
                const meta = entry?.meta;
                if (!meta || !Array.isArray(meta.participants) || !meta.participants.length) continue;
                const found = meta.participants.some((p) => {
                    const pIds = [p?.id, p?.lid, p?.phoneNumber].filter(Boolean).map(String);
                    return pIds.some((x) => {
                        const d = digits(x);
                        if (d && targetDigits.has(d)) return true;
                        const c = canonicalChat(x);
                        return c && jids.includes(c);
                    });
                });
                if (found) {
                    commonGroups.push({
                        jid: gid,
                        name: cleanDisplayName(meta.subject) || groupNames.get(gid) || gid.split('@')[0],
                        participantsPreview: buildGroupPreviewFromParticipants(meta.participants, mine),
                    });
                }
            }
            commonGroups.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

            return res.json({
                ...base,
                about,
                commonGroups,
            });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    app.get('/api/chat/media', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const canon = canonicalChat(jid);
        const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 120, 1), 300);
        const summary = collectChatMediaSummary(jids, limit);
        res.json({ ok: true, ...summary });
    });

    app.get('/api/chat/starred', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
        const canon = canonicalChat(jid);
        const jids = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
        const rows = chatStore.listStarred?.(jids, 100) || [];
        const items = rows.map((r) => ({
            ...r,
            senderName: r.fromMe ? 'You' : (resolvePinSenderLabel(canon, r) || r.pushName || (r.sender || '').split('@')[0]),
        }));
        res.json({ ok: true, items });
    });

    // Mute / unmute notifications for a chat (synced to WhatsApp via chatModify).
    app.post('/api/chat/mute', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, durationSec } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            const dur = Number(durationSec) || 0;
            const muteEndMs = dur === -1
                ? Date.now() + 10 * 365 * 24 * 60 * 60 * 1000
                : (dur > 0 ? Date.now() + dur * 1000 : null);
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.chatModify !== 'function') {
                return res.status(501).json({ ok: false, error: 'muting chats is not supported by this bot version' });
            }
            await withTimeout(sock.chatModify({ mute: muteEndMs }, canon), 12000);
            chatStore.setChatMute?.(canon, muteEndMs || 0);
            emitEvent('chats', { jid: canon, action: muteEndMs ? 'mute' : 'unmute' });
            res.json({ ok: true, jid: canon, muted: !!muteEndMs, muteEnd: muteEndMs || 0 });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Clear all messages in a chat while keeping the chat row (synced via chatModify clear).
    app.post('/api/chat/clear', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            const canon = canonicalChat(jid);
            if (!canon || canon.endsWith('@newsletter')) return res.status(400).json({ ok: false, error: 'cannot clear this chat' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const related = Array.from(new Set([canon, jid, ...getJidMap().related(canon)]));
            let lastMessages = null;
            for (const k of related) {
                const msgs = store?.messages?.get(k);
                if (!msgs || !msgs.size) continue;
                const last = Array.from(msgs.values()).filter((m) => m?.key).pop();
                const lastPart = last?.key?.participant || last?.participant || last?.key?.participantAlt || null;
                lastMessages = lastMessageForSync(k, last?.key?.id, last?.key?.fromMe, lastPart, msgTs(last));
                if (lastMessages) break;
            }
            if (!lastMessages) {
                for (const k of related) {
                    const lk = chatStore.latestKey(k);
                    if (!lk) continue;
                    const participant = lk.sender && lk.sender !== k && !String(lk.sender).endsWith('@g.us') ? lk.sender : null;
                    lastMessages = lastMessageForSync(k, lk.id, lk.fromMe, participant, lk.ts);
                    if (lastMessages) break;
                }
            }
            if (lastMessages && typeof sock.chatModify === 'function') {
                await withTimeout(sock.chatModify({ clear: true, lastMessages }, canon), 15000);
            }
            for (const k of related) store?.messages?.delete(k);
            chatStore.clearChatMessages?.(related);
            emitEvent('message', { jid: canon });
            emitEvent('chats', { jid: canon, action: 'clear' });
            res.json({ ok: true, jid: canon });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Add / remove / promote / demote group participants.
    app.post('/api/group/participants', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, participants, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const ALLOWED = new Set(['add', 'remove', 'promote', 'demote']);
            if (!ALLOWED.has(action)) return res.status(400).json({ ok: false, error: 'invalid action' });
            const rawList = Array.isArray(participants) ? participants : [participants];
            const cleanList = rawList
                .map((p) => {
                    const s = String(p || '').trim();
                    if (!s) return '';
                    if (s.includes('@')) return JID_RE.test(s) ? s : '';
                    const d = s.replace(/\D/g, '');
                    return d.length >= 7 && d.length <= 15 ? `${d}@s.whatsapp.net` : '';
                })
                .filter(Boolean);
            if (!cleanList.length) return res.status(400).json({ ok: false, error: 'no valid participants provided' });
            const sock = getSock();
            if (!sock || typeof sock.groupParticipantsUpdate !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const result = await withTimeout(sock.groupParticipantsUpdate(jid, cleanList, action), 15000);
            memberCache.delete(jid);
            groupAccessCache.delete(jid);
            groupMetaRawCache.delete(jid);
            emitEvent('message', { jid });
            emitEvent('chats', { jid });
            res.json({ ok: true, result });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Exit (leave) a WhatsApp group.
    app.post('/api/group/leave', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupLeave !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            await withTimeout(sock.groupLeave(jid), 15000);
            memberCache.delete(jid);
            groupAccessCache.delete(jid);
            groupMetaRawCache.delete(jid);
            emitEvent('chats', { jid, action: 'leave' });
            emitEvent('message', { jid });
            res.json({ ok: true, jid });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Set or clear own member tag in a group (WhatsApp Web "Add member tag").
    app.post('/api/group/member-label', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, label } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            const clean = cleanDisplayName(String(label || '')).slice(0, 30);
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.updateMemberLabel === 'function') {
                await withTimeout(sock.updateMemberLabel(jid, clean), 12000);
            }
            const meJid = myPnJid() || myLidJid();
            if (meJid) recordMemberLabel(jid, meJid, clean, myLidJid());
            emitEvent('message', { jid });
            res.json({ ok: true, label: clean });
        } catch (e) {
            res.status(500).json({ ok: false, error: e?.message || String(e) });
        }
    });

    // Star / unstar. Synced to the phone's starred messages (Baileys chatModify).
    app.post('/api/star', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, star } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof star !== 'boolean') return res.status(400).json({ ok: false, error: 'star must be true or false' });
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (typeof sock.star !== 'function') return res.status(501).json({ ok: false, error: 'starring is not supported by this bot version' });
            await sock.star(found.msg.key.remoteJid, [{ id: found.msg.key.id, fromMe: !!found.msg.key.fromMe }], star);
            const canonStar = canonicalChat(found.msg.key.remoteJid || jid);
            chatStore.setMsgMeta(canonStar, String(found.msg.key.id), { starred: star });
            emitEvent('message', { jid: canonStar });
            res.json({ ok: true, starred: star });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Edit (WhatsApp: own text messages within 15 minutes).
    app.post('/api/edit', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, msgId, text } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof msgId !== 'string' || !MSG_ID_RE.test(msgId)) return res.status(400).json({ ok: false, error: 'invalid msgId' });
            if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT_LEN) {
                return res.status(400).json({ ok: false, error: 'invalid text' });
            }
            const found = findStored(jid, msgId);
            if (!found) return res.status(404).json({ ok: false, error: 'message not in recent store' });
            if (!found.msg.key.fromMe) return res.status(403).json({ ok: false, error: 'you can only edit your own messages' });
            if (Date.now() - msgTs(found.msg) > 15 * 60 * 1000) {
                return res.status(400).json({ ok: false, error: 'WhatsApp only allows edits within 15 minutes' });
            }
            const inner = unwrapMessage(found.msg.message || {});
            if (!inner.conversation && !inner.extendedTextMessage) {
                return res.status(400).json({ ok: false, error: 'only text messages can be edited' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            await sock.sendMessage(found.msg.key.remoteJid, { text: text.trim(), edit: found.msg.key });
            const chat = canonicalChat(found.msg.key.remoteJid);
            chatStore.setMsgMeta(chat, msgId, { editText: text.trim(), edited: true });
            chatStore.updateIndexText(chat, msgId, text.trim());
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Forward one or more stored messages to another chat (max 10).
    app.post('/api/forward', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, toJid, msgIds } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof toJid !== 'string' || !JID_RE.test(toJid)) return res.status(400).json({ ok: false, error: 'invalid target jid' });
            if (!Array.isArray(msgIds) || !msgIds.length || msgIds.length > 10 || !msgIds.every((id) => typeof id === 'string' && MSG_ID_RE.test(id))) {
                return res.status(400).json({ ok: false, error: 'pick 1–10 valid messages' });
            }
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            let forwarded = 0, failed = 0;
            for (const id of msgIds) {
                const found = findStored(jid, id);
                if (!found) { failed++; continue; }
                try {
                    const sent = await sock.sendMessage(toJid, { forward: found.msg });
                    afterOutgoing(toJid, sent);
                    forwarded++;
                } catch (_) { failed++; }
            }
            res.json({ ok: true, forwarded, failed });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Create a poll (2–12 unique options). The message secret is kept so the
    // poll can be tallied and voted on from the web UI.
    app.post('/api/poll', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, name, options, selectableCount } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof name !== 'string' || !name.trim() || name.length > 255) {
                return res.status(400).json({ ok: false, error: 'poll question is required (max 255 chars)' });
            }
            if (!Array.isArray(options) || options.length < 2 || options.length > 12) {
                return res.status(400).json({ ok: false, error: 'a poll needs 2–12 options' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            const opts = options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean);
            if (opts.length !== options.length || new Set(opts).size !== opts.length || opts.some((o) => o.length > 100)) {
                return res.status(400).json({ ok: false, error: 'options must be unique, non-empty and at most 100 chars' });
            }
            const sel = Number.isInteger(selectableCount) ? selectableCount : 1;
            if (sel < 0 || sel > opts.length) return res.status(400).json({ ok: false, error: 'invalid selectableCount' });
            const sock = getSock();
            if (!sock) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const sent = await sock.sendMessage(jid, { poll: { name: name.trim(), values: opts, selectableCount: sel } });
            store?.storeMessage?.(jid, sent);
            logMessage(sent);
            const secret = sent?.message?.messageContextInfo?.messageSecret;
            const chat = canonicalChat(jid);
            chatStore.setMsgMeta(chat, String(sent?.key?.id || ''), {
                poll: { name: name.trim(), selectableCount: sel, options: opts, votes: {} },
                pollSecret: secret ? toB64(secret) : null,
            });
            res.json({ ok: true, id: sent?.key?.id || null, voteable: !!secret });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Vote on a poll from the web UI. Encrypts the vote exactly as WhatsApp
    // expects (see utils/webChatPoll.js) and relays it as pollUpdateMessage.
    app.post('/api/pollvote', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, pollId, options } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid)) return res.status(400).json({ ok: false, error: 'invalid jid' });
            if (typeof pollId !== 'string' || !MSG_ID_RE.test(pollId)) return res.status(400).json({ ok: false, error: 'invalid pollId' });
            if (!Array.isArray(options) || options.length > 12 || !options.every((o) => typeof o === 'string')) {
                return res.status(400).json({ ok: false, error: 'invalid options' });
            }
            const found = findStored(jid, pollId);
            if (!found) return res.status(404).json({ ok: false, error: 'poll not in recent store' });
            const chat = canonicalChat(found.chat);
            const meta = chatStore.getMsgMeta(chat, pollId);
            if (!meta?.poll || !meta.pollSecret) {
                return res.status(400).json({ ok: false, error: 'this poll cannot be voted on from the web' });
            }
            if (!options.every((o) => meta.poll.options.includes(o))) {
                return res.status(400).json({ ok: false, error: 'unknown option' });
            }
            const max = meta.poll.selectableCount || 0;
            if (max && options.length > max) return res.status(400).json({ ok: false, error: `pick at most ${max}` });
            const voterPn = myPnJid();
            const sock = getSock();
            if (!sock || !voterPn) return res.status(503).json({ ok: false, error: 'bot is not connected' });
            const creatorRaw = found.msg.key.fromMe ? (myLidJid() || voterPn) : (msgSenderOf(found.msg) || found.msg.key.remoteJid);
            const creatorJid = creatorRaw.endsWith('@lid')
                ? creatorRaw
                : (jidCandidates(creatorRaw).find((j) => j.endsWith('@lid')) || creatorRaw);
            const { encPayload, encIv } = pollCrypto.encryptPollVote(
                { pollEncKey: meta.pollSecret, pollMsgId: pollId, pollCreatorJid: creatorJid, voterJid: voterPn },
                options
            );
            const id = newMsgId(sock);
            await sock.relayMessage(found.msg.key.remoteJid, {
                pollUpdateMessage: {
                    pollCreationMessageKey: found.msg.key,
                    vote: { encPayload, encIv },
                    senderTimestampMs: Date.now(),
                    metadata: {},
                },
            }, { messageId: id });
            applyVote(chat, pollId, voterPn, options, Date.now());
            res.json({ ok: true, id, selected: options });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    // Group members for the @mention picker (cached 5 minutes).
    const memberCache = new Map(); // group jid -> { ts, list }
    // Phone-number address for each group participant, where we can work it out:
    // the participant's phoneNumber field, the id itself, the saved LID↔PN map,
    // then a short live lookup for LID-only members. Capped so big groups stay fast.
    async function resolvePhoneNumbers(parts, sock) {
        const isPn = (j) => /@s\.whatsapp\.net$/.test(j) && !!digits(j);
        const out = new Map();
        const needLive = [];
        for (const p of parts) {
            const id = String(p?.id || '');
            if (!id) continue;
            const field = String(p?.phoneNumber || '');
            const fromField = field ? (field.includes('@') ? field : digits(field) + '@s.whatsapp.net') : '';
            const pn = [fromField, id, canonicalChat(id)].find(isPn);
            if (pn) out.set(id, pn);
            else if (id.endsWith('@lid')) needLive.push(p);
        }
        // Same retrying lookup the bot uses for group members: Baileys learns
        // LID↔number pairs over a few seconds after a group is read.
        if (needLive.length && sock) {
            const jidHelper = require('./jidHelper');
            await withTimeout(
                jidHelper.preloadLidResolution(sock, needLive, { maxWaitMs: 4000, intervalMs: 800 }),
                6000,
            ).catch(() => {});
            for (const p of needLive) {
                const id = String(p.id);
                const pn = canonicalChat(id);
                if (isPn(pn)) out.set(id, pn);
            }
        }
        // Still unresolved: tell the caller, so the result is cached only briefly.
        out.unresolved = needLive.filter((p) => !out.has(String(p.id))).length;
        return out;
    }

    app.get('/api/groupmembers', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid) || !jid.endsWith('@g.us')) return res.status(400).json({ ok: false, error: 'invalid group jid' });
        const cached = memberCache.get(jid);
        if (cached && Date.now() - cached.ts < (cached.ttl || 5 * 60 * 1000)) return res.json({ ok: true, members: cached.list });
        const sock = getSock();
        if (!sock || typeof sock.groupMetadata !== 'function') return res.status(503).json({ ok: false, error: 'bot is not connected' });
        try {
            const meta = await withTimeout(sock.groupMetadata(jid), 6000);
            const mine = myDigits();
            const parts = meta?.participants || [];
            // Messages are stored under the phone-number (PN) address, so every
            // member is shown and opened by that address, never by a raw LID.
            const pnFor = await resolvePhoneNumbers(parts, sock);
            const list = parts
                .map((p) => {
                    const id = String(p?.id || '');
                    const pn = pnFor.get(id) || null;
                    const chatJid = pn || canonicalChat(id);
                    const name = (pn && chatStore.phonebookName(pn))
                        || chatStore.senderName(id)
                        || (pn ? '+' + digits(pn) : 'unknown number');
                    const me = mine.has(digits(id)) || [p?.lid, p?.phoneNumber].some((x) => x && mine.has(digits(x)));
                    return { jid: chatJid, name, admin: !!p?.admin, me };
                })
                .filter((m) => m.jid && JID_RE.test(m.jid));
            // Incomplete lists are re-checked soon, so names fill in as Baileys learns them.
            const ttl = pnFor.unresolved ? 30 * 1000 : 5 * 60 * 1000;
            memberCache.set(jid, { ts: Date.now(), list, ttl });
            res.json({ ok: true, members: list });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    /* ── Pending group join requests (admin review banner & modal) ────── */
    const joinRequestCache = new Map(); // group jid -> { ts, list }
    const JOIN_REQ_CACHE_TTL = 15 * 1000;
    const JOIN_REQ_WRAPPER_KEYS = ['participants', 'requests', 'pending', 'pendingRequests', 'data', 'results', 'items', 'list'];

    function invalidateJoinRequests(jid) {
        if (!jid) return;
        const s = String(jid);
        joinRequestCache.delete(s);
        const canon = canonicalChat(s);
        if (canon) joinRequestCache.delete(canon);
    }

    function unwrapPendingJoinList(raw, depth = 0) {
        if (Array.isArray(raw)) return raw;
        if (!raw || typeof raw !== 'object' || depth > 3) return [];
        for (const key of JOIN_REQ_WRAPPER_KEYS) {
            if (Array.isArray(raw[key])) return raw[key];
            if (raw[key] && typeof raw[key] === 'object') {
                const nested = unwrapPendingJoinList(raw[key], depth + 1);
                if (nested.length) return nested;
            }
        }
        return Object.values(raw).filter((v) => v && typeof v === 'object');
    }

    function normalizeRequesterJid(val) {
        if (val && typeof val === 'object') {
            if (typeof val._serialized === 'string') val = val._serialized;
            else if (val.user && val.server) val = `${val.user}@${val.server}`;
            else return null;
        }
        if (typeof val !== 'string' && typeof val !== 'number') return null;
        const s = String(val).trim();
        if (!s) return null;
        if (!s.includes('@')) {
            const d = s.replace(/\D/g, '');
            return d.length >= 7 && d.length <= 15 ? `${d}@s.whatsapp.net` : null;
        }
        const [uRaw, srvRaw] = s.split('@');
        const u = uRaw.split(':')[0].trim();
        const srv = String(srvRaw || '').trim().toLowerCase();
        if (!u || !srv || srv === 'g.us' || srv === 'broadcast' || srv === 'newsletter') return null;
        return `${u}@${srv}`;
    }

    function parsePendingJoinRequests(raw) {
        const rows = unwrapPendingJoinList(raw);
        const seen = new Set();
        const out = [];
        for (const item of rows) {
            const cands = [];
            const add = (v) => {
                const j = normalizeRequesterJid(v);
                if (j && !cands.includes(j)) cands.push(j);
            };
            let requestMethod = '';
            let requestTime = null;
            let username = '';
            let notify = '';
            if (typeof item === 'string' || typeof item === 'number') {
                add(item);
            } else if (item && typeof item === 'object') {
                for (const k of ['phoneNumber', 'phone_number', 'pn', 'participantPn', 'participant_pn']) add(item[k]);
                for (const k of ['jid', 'id', 'participant', 'user', 'author']) add(item[k]);
                for (const k of ['lid', 'participantLid', 'participant_lid']) add(item[k]);
                requestMethod = String(item.request_method || item.requestMethod || '').trim();
                const rt = Number(item.request_time || item.requestTime || item.timestamp || 0);
                if (Number.isFinite(rt) && rt > 0) requestTime = rt > 1e12 ? rt : rt * 1000;
                const u = cleanDisplayName(item.username || '');
                if (u) username = u.startsWith('@') ? u : `@${u}`;
                notify = cleanDisplayName(item.notify || item.pushName || item.name || '');
            }
            if (!cands.length) continue;
            const pnJid = cands.find((c) => c.endsWith('@s.whatsapp.net')) || null;
            const lidJid = cands.find((c) => c.endsWith('@lid')) || null;
            if (pnJid && lidJid) getJidMap().link(lidJid, pnJid);
            const jid = pnJid || cands[0];
            const altJid = (pnJid && lidJid) ? (jid === pnJid ? lidJid : pnJid) : (cands[1] || null);
            const canon = canonicalChat(jid);
            const dedupKey = canon || jid;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            const phone = canon.endsWith('@s.whatsapp.net')
                ? '+' + digits(canon)
                : (pnJid ? '+' + digits(pnJid) : '');
            const resolved = resolveStubActorName(canon) || (lidJid ? resolveStubActorName(lidJid) : null);
            let name = '';
            if (resolved?.name && !/^\d{6,15}$/.test(resolved.name)) {
                name = resolved.isPush ? `~ ${resolved.name.replace(/^~\s*/, '')}` : resolved.name;
            } else if (username) {
                name = username;
            } else if (notify) {
                name = `~ ${notify.replace(/^~\s*/, '')}`;
            } else if (phone) {
                name = phone;
            } else {
                name = String(jid).split('@')[0];
            }
            out.push({ jid, altJid, name, phone, requestMethod, requestTime });
        }
        out.sort((a, b) => (b.requestTime || 0) - (a.requestTime || 0));
        return out;
    }

    async function getPendingJoinRequests(jid, force = false) {
        if (!String(jid).endsWith('@g.us')) return [];
        if (!force) {
            const hit = joinRequestCache.get(jid);
            if (hit && Date.now() - hit.ts < JOIN_REQ_CACHE_TTL) return hit.list;
        }
        const sock = getSock();
        if (!sock || typeof sock.groupRequestParticipantsList !== 'function') return [];
        try {
            const raw = await withTimeout(sock.groupRequestParticipantsList(jid), 2500);
            const list = parsePendingJoinRequests(raw);
            joinRequestCache.set(jid, { ts: Date.now(), list });
            return list;
        } catch (_) {
            const hit = joinRequestCache.get(jid);
            if (hit && Date.now() - hit.ts < 60 * 1000) return hit.list;
            joinRequestCache.set(jid, { ts: Date.now(), list: [] });
            return [];
        }
    }

    app.get('/api/group/requests', requireAuth, async (req, res) => {
        const jid = String(req.query.jid || '');
        if (!JID_RE.test(jid) || !jid.endsWith('@g.us')) {
            return res.status(400).json({ ok: false, error: 'invalid group jid' });
        }
        const sock = getSock();
        if (!sock || typeof sock.groupRequestParticipantsList !== 'function') {
            return res.status(503).json({ ok: false, error: 'bot is not connected' });
        }
        try {
            const requests = await getPendingJoinRequests(jid, true);
            res.json({ ok: true, jid, requests });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not fetch join requests' });
        }
    });

    app.post('/api/group/requests', requireAuth, jsonParser, async (req, res) => {
        try {
            const { jid, participants, action } = req.body || {};
            if (typeof jid !== 'string' || !JID_RE.test(jid) || !jid.endsWith('@g.us')) {
                return res.status(400).json({ ok: false, error: 'invalid group jid' });
            }
            if (action !== 'approve' && action !== 'reject') {
                return res.status(400).json({ ok: false, error: 'action must be approve or reject' });
            }
            if (!Array.isArray(participants) || !participants.length || participants.length > 50) {
                return res.status(400).json({ ok: false, error: 'participants must be a non-empty array (max 50)' });
            }
            const sock = getSock();
            if (!sock || typeof sock.groupRequestParticipantsUpdate !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const results = [];
            for (const entry of participants) {
                const primary = normalizeRequesterJid(typeof entry === 'object' ? entry?.jid : entry);
                const alt = typeof entry === 'object' && entry?.altJid ? normalizeRequesterJid(entry.altJid) : null;
                if (!primary) continue;
                try {
                    let resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [primary], action), 8000);
                    let item = Array.isArray(resp) ? resp[0] : null;
                    let status = String(item?.status || '200');
                    if (status !== '200' && alt && alt !== primary) {
                        resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [alt], action), 8000);
                        item = Array.isArray(resp) ? resp[0] : null;
                        status = String(item?.status || '200');
                    }
                    results.push({ jid: primary, status, ok: status === '200' });
                } catch (e) {
                    if (alt && alt !== primary) {
                        try {
                            const resp = await withTimeout(sock.groupRequestParticipantsUpdate(jid, [alt], action), 8000);
                            const item = Array.isArray(resp) ? resp[0] : null;
                            const status = String(item?.status || '200');
                            results.push({ jid: primary, status, ok: status === '200' });
                            continue;
                        } catch (_) {}
                    }
                    results.push({ jid: primary, status: 'error', ok: false, error: e?.message || 'failed' });
                }
            }
            invalidateJoinRequests(jid);
            const remaining = await getPendingJoinRequests(jid, true);
            emitEvent('message', { jid: canonicalChat(jid) });
            res.json({ ok: true, action, results, remainingCount: remaining.length, requests: remaining });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message || 'could not update join requests' });
        }
    });

    app.post('/api/send', requireAuth, sendParser, async (req, res) => {
        try {
            const { jid, text, media, quotedMsgId } = req.body || {};
            if (typeof jid === 'string' && jid.endsWith('@newsletter')) {
                return res.status(403).json({ ok: false, error: 'channels are read-only in the web view' });
            }
            if (typeof jid !== 'string' || !JID_RE.test(jid)) {
                return res.status(400).json({ ok: false, error: 'invalid jid' });
            }
            if (!jid.endsWith('@g.us') && isBlockedChat(jid)) {
                return res.status(403).json({ ok: false, error: 'You blocked this contact. Unblock to send a message.' });
            }
            if (jid.endsWith('@g.us') && isSuspendedGroup(jid)) {
                return res.status(403).json({ ok: false, error: 'This group is suspended' });
            }
            if (await blockedByAdminOnly(jid)) return res.status(403).json({ ok: false, error: ADMIN_ONLY_MSG });
            // Quoted reply: Baileys needs the full stored message (key +
            // message + timestamp) to render the quote on the other side.
            let quoted = null;
            if (quotedMsgId != null) {
                if (typeof quotedMsgId !== 'string' || !MSG_ID_RE.test(quotedMsgId)) {
                    return res.status(400).json({ ok: false, error: 'invalid quotedMsgId' });
                }
                const found = findStored(jid, quotedMsgId);
                quoted = found ? found.msg : null;
                if (!quoted) {
                    return res.status(404).json({ ok: false, error: 'quoted message not in recent store' });
                }
            }
            const caption = typeof text === 'string' ? text : '';
            if (caption.length > MAX_TEXT_LEN) {
                return res.status(400).json({ ok: false, error: `message too long (max ${MAX_TEXT_LEN})` });
            }
            let payload;
            if (media && typeof media === 'object') {
                const { mime, data, fileName } = media;
                if (typeof mime !== 'string' || typeof data !== 'string') {
                    return res.status(400).json({ ok: false, error: 'invalid media' });
                }
                const buf = Buffer.from(data, 'base64');
                if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
                    return res.status(400).json({ ok: false, error: `media too large (max ${MAX_MEDIA_BYTES / 1024 / 1024}MB)` });
                }
                const safeName = typeof fileName === 'string' && fileName ? fileName.slice(0, 120) : null;
                if (mime.startsWith('image/')) payload = { image: buf, ...(caption ? { caption } : {}) };
                else if (mime.startsWith('video/')) payload = { video: buf, ...(caption ? { caption } : {}) };
                else if (mime.startsWith('audio/')) payload = { audio: buf, mimetype: mime };
                else payload = {
                    document: buf,
                    mimetype: mime || 'application/octet-stream',
                    fileName: safeName || 'file',
                    ...(caption ? { caption } : {}),
                };
            } else {
                if (!caption.trim()) {
                    return res.status(400).json({ ok: false, error: 'empty message' });
                }
                payload = { text: caption };
            }
            const sock = getSock();
            if (!sock || typeof sock.sendMessage !== 'function') {
                return res.status(503).json({ ok: false, error: 'bot is not connected' });
            }
            const mentions = Array.isArray(req.body?.mentions)
                ? req.body.mentions.filter((j) => typeof j === 'string' && JID_RE.test(j)).slice(0, 50)
                : [];
            if (mentions.length && payload && typeof payload === 'object') payload.mentions = mentions;
            const sent = await sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
            // Keep our own outgoing message in the recent store + search index (under PN + LID aliases
            // so Baileys getMessage() always finds it if the recipient sends a <receipt type="retry">).
            const canonSend = canonicalChat(jid);
            try { store?.storeMessage?.(canonSend || jid, sent, getJidMap().related(canonSend || jid)); } catch (_) {}
            try {
                if (canonSend && sent?.key?.remoteJid && sent.key.remoteJid !== canonSend) {
                    chatStore.logMessage({ ...sent, key: { ...sent.key, remoteJid: canonSend } });
                } else {
                    chatStore.logMessage(sent);
                }
            } catch (_) {}
            try {
                const msgId = sent?.key?.id;
                const initialStatus = ownChatLabel(canonSend) ? STATUS.READ : STATUS.SERVER_ACK;
                const bestAlready = msgId ? chatStore.getBestStatusByMsgId?.(msgId) : null;
                recordStatusMeta(canonSend, msgId, pickBestStatus(initialStatus, bestAlready));
            } catch (_) {}
            try {
                const sentPreview = String(messageText(sent) || '').slice(0, 120);
                if (sentPreview) {
                    chatStore.upsertChat?.({
                        jid: canonSend,
                        isGroup: canonSend.endsWith('@g.us'),
                        lastTs: msgTs(sent) || Date.now(),
                        preview: sentPreview,
                        lastFromMe: true,
                        lastMsgId: sent?.key?.id ? String(sent.key.id) : undefined,
                        lastMedia: mediaKindOf(sent),
                        unreadCount: -1,
                        muteEnd: -1,
                    });
                    emitEvent('chats', { jid: canonSend });
                }
            } catch (_) {}
            if (quoted) {
                // Fallback descriptor if the sent echo lacks contextInfo.
                try {
                    if (!slimMessage(sent).quoted) {
                        const qd = quotedDescriptor(quoted);
                        if (qd.fromMe) {
                            qd.pushName = 'You';
                        } else {
                            const targetJid = canonSend.endsWith('@g.us') ? canonicalChat(qd.sender) : canonSend;
                            const saved = savedContactName(targetJid);
                            if (saved) qd.pushName = saved;
                        }
                        chatStore.setMsgMeta(canonSend, sent?.key?.id, { quoted: qd });
                    }
                } catch (_) {}
            }
            res.json({ ok: true, id: sent?.key?.id || null });
        } catch (e) {
            res.status(500).json({ ok: false, error: e.message });
        }
    });

    app.post('/api/logout', requireAuth, (req, res) => {
        const token = parseCookies(req)[SESSION_COOKIE];
        if (token) sessions.delete(token);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
        res.json({ ok: true });
    });

    /* ── handle returned to index.js ────────────────────────────────────── */

    // Calls from the `call` event. Only unanswered incoming calls are kept, as a
    // "Missed voice call" row in the chat they came from.
    // chats.upsert / chats.update / chats.set — persist chat directory metadata & flags.
    function handleChats(list, source) {
        try {
            const items = Array.isArray(list) ? list : [];
            let flagged = 0, archived = 0, persisted = 0;
            for (const c of items) {
                if (!c?.id) continue;
                const rawId = String(c.id);
                if (rawId === 'status@broadcast' || rawId.endsWith('@broadcast')) continue;
                const displayName = cleanDisplayName(c.name || c.displayName || c.username || '');
                if (rawId.endsWith('@newsletter')) {
                    if (displayName) channelNames.set(rawId, displayName);
                    continue;
                }
                const canon = canonicalChat(rawId);
                const isGroup = canon.endsWith('@g.us');

                if (isGroup && displayName) groupNames.set(canon, displayName);
                else if (!isGroup && displayName && !isMetaAiJid(canon)) handleContacts([{ id: rawId, name: displayName }]);

                if ('pinned' in c && c.pinned !== undefined) {
                    const isPinned = c.pinned === true || toTsMs(c.pinned) > 0;
                    chatStore.setFlag(canon, 'pinned', isPinned);
                }
                if (typeof c.archived === 'boolean') {
                    flagged++;
                    if (c.archived) archived++;
                    chatStore.setArchived(canon, c.archived);
                }

                let upsertUnread = -1;
                if (typeof c.unreadCount === 'number' && Number.isFinite(c.unreadCount)) {
                    if (c.unreadCount === 0) {
                        chatStore.setRead(canon, Date.now());
                        chatStore.clearSyncedUnread?.(getJidMap().related(canon));
                        chatStore.setFlag(canon, 'manual_unread', false);
                    } else if (c.unreadCount < 0) {
                        // Baileys app-state markChatAsReadAction(read: false) emits unreadCount: -1.
                        chatStore.setFlag(canon, 'manual_unread', true);
                    } else if (source !== 'chats.update') {
                        // Only chats.upsert / chats.set carry absolute unread counts.
                        // Baileys processMessage emits chats.update with unreadCount: 1 as a
                        // per-message +1 delta — overwriting webchat_chats.unread_count with 1
                        // would wipe the existing baseline (e.g. 103 -> 1). Live messages are
                        // already counted via countSince(lastRead).
                        upsertUnread = Math.floor(c.unreadCount);
                        const syncTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                        if (syncTs > 0) {
                            chatStore.setRead(canon, Math.max(chatStore.getRead(canon), syncTs), { keepSyncedUnread: true });
                        }
                    }
                }
                if (c.markedAsUnread === true) chatStore.setFlag(canon, 'manual_unread', true);
                if (isGroup && (c.suspended === true || c.terminated === true)) {
                    chatStore.setFlag(canon, 'suspended', true);
                } else if (isGroup && c.suspended === false) {
                    chatStore.setFlag(canon, 'suspended', false);
                }

                const lastTs = toTsMs(c.conversationTimestamp || c.lastMessageRecvTimestamp || c.t || 0);
                const muteEnd = c.muteEndTime !== undefined
                    ? (c.muteEndTime === null ? 0 : toTsMs(c.muteEndTime))
                    : -1;

                // Do not resurrect empty deleted chats from a bare pinAction (no timestamp/name/archive).
                const worthStoring = source === 'chats.upsert' || source === 'chats.set' ||
                    !!displayName || lastTs > 0 || c.archived === true ||
                    upsertUnread > 0 || c.unreadCount === -1 || c.markedAsUnread === true || muteEnd > 0;
                if (worthStoring) {
                    chatStore.upsertChat?.({
                        jid: canon,
                        name: displayName || null,
                        isGroup,
                        lastTs,
                        preview: null,
                        unreadCount: upsertUnread,
                        muteEnd,
                    });
                    persisted++;
                }
            }
            // Counts only (no chat IDs) so the log shows whether WhatsApp sends archive flags.
            console.log(`[webchat] ${source || 'chats'} event: ${items.length} chats, ${persisted} synced, ${flagged} with archive flag, ${archived} archived`);
            if (items.length) emitEvent('chats', { count: items.length });
        } catch (_) {}
    }

    // Live call session tracking & raw <call> stanza metadata cache.
    // WhatsApp multi-device sends mirror <call from="YOUR_OWN_JID"> stanzas when you reject/accept/end
    // a call on your primary phone, and sends <terminate> (without reason="timeout") when the caller
    // hangs up before you pick up. Tracking raw attributes + offer state guarantees every call lands
    // in the real remote peer's chat (never self-chat) with the exact WhatsApp outcome.
    const rawCallMeta = new Map(); // callId -> { from, to, callCreator, callerPn, callee, groupJid, isVideo, isGroup, reason, duration, tag, ts }
    const activeCalls = new Map(); // callId -> { peerJid, outgoing, isVideo, isGroup, accepted, ts, loggedMissed }
    let callsRepairedForDigits = '';

    function pruneCallMap(map, maxSize = 200) {
        if (map.size <= maxSize) return;
        const drop = map.size - Math.floor(maxSize * 0.75);
        let n = 0;
        for (const k of map.keys()) {
            map.delete(k);
            if (++n >= drop) break;
        }
    }

    function ensureCallsRepaired() {
        try {
            const mine = myDigits();
            const sig = Array.from(mine).sort().join(',');
            if (callsRepairedForDigits && (!sig || callsRepairedForDigits === sig)) return;
            const rep = chatStore.repairCallsAndSelfChat?.(mine);
            if (sig) callsRepairedForDigits = sig;
            else if (!callsRepairedForDigits) callsRepairedForDigits = 'no-me';
            if (mine.size && store?.messages) {
                for (const [jid, bucket] of store.messages.entries()) {
                    if (!bucket || !mine.has(digits(jid))) continue;
                    for (const [mid, m] of Array.from(bucket.entries())) {
                        if (String(mid).startsWith('CALL-') || callLogInfoOf(m)) {
                            bucket.delete(mid);
                        }
                    }
                }
            }
            if (rep && (rep.removedCalls || rep.removedSelfMsgs || rep.backfilledCalls)) {
                console.log(`[webchat] Call history repair: removed ${rep.removedCalls} self calls, ${rep.removedSelfMsgs} self-chat call rows, backfilled ${rep.backfilledCalls} historical calls`);
            }
        } catch (_) {}
    }

    function isOwnCallJid(jid) {
        if (!jid) return false;
        const d = digits(jid);
        if (!d) return false;
        return myDigits().has(d);
    }

    function handleRawCall(node) {
        try {
            if (!node || node.tag !== 'call') return;
            const attrs = node.attrs || {};
            const children = Array.isArray(node.content) ? node.content : [];
            const infoChild = children.find((c) => c && typeof c === 'object' && c.attrs && (c.attrs['call-id'] || c.tag));
            if (!infoChild) return;
            const ca = infoChild.attrs || {};
            const callId = String(ca['call-id'] || '').trim();
            if (!callId) return;
            const prev = rawCallMeta.get(callId) || {};
            const callCreator = ca['call-creator'] || ca.from || prev.callCreator || '';
            const callerPn = ca['caller_pn'] || ca['caller-pn'] || prev.callerPn || '';
            const callee = ca.callee || ca['callee_pn'] || prev.callee || '';
            const groupJid = ca['group-jid'] || prev.groupJid || '';
            const hasVideoChild = Array.isArray(infoChild.content) && infoChild.content.some((x) => x?.tag === 'video');
            const isVideo = Boolean(hasVideoChild || ca.video === 'true' || prev.isVideo);
            const isGroup = Boolean(ca.type === 'group' || groupJid || prev.isGroup);
            const duration = ca.duration != null ? Number(ca.duration) : prev.duration;
            const reason = ca.reason != null ? String(ca.reason) : (infoChild.tag === 'terminate' ? '' : prev.reason);

            if (callCreator && callerPn && String(callCreator).includes('@lid') && String(callerPn).includes('@s.whatsapp.net')) {
                handleLidMapping({ lid: stripDeviceJid(callCreator), pn: stripDeviceJid(callerPn) });
            }

            rawCallMeta.set(callId, {
                from: attrs.from || prev.from || '',
                to: attrs.to || prev.to || '',
                callCreator,
                callerPn,
                callee,
                groupJid,
                isVideo,
                isGroup,
                reason: reason || '',
                duration: Number.isFinite(duration) ? duration : 0,
                tag: infoChild.tag || '',
                ts: attrs.t ? Number(attrs.t) * 1000 : (prev.ts || Date.now()),
            });
            pruneCallMap(rawCallMeta);
        } catch (_) {}
    }

    function pickRemoteCallPeer(candidates) {
        for (const raw of candidates) {
            if (!raw || typeof raw !== 'string') continue;
            const stripped = stripDeviceJid(raw);
            if (!stripped || !JID_RE.test(stripped)) continue;
            if (stripped === 'status@broadcast' || stripped.endsWith('@newsletter') || stripped.endsWith('@broadcast')) continue;
            if (isOwnCallJid(stripped)) continue;
            const canon = canonicalChat(stripped);
            if (!canon || !JID_RE.test(canon) || isOwnCallJid(canon)) continue;
            return canon;
        }
        return null;
    }

    function hasCallMsgInChat(chatJid, callId) {
        const rawId = String(callId || '').replace(/^CALL-/, '');
        if (!chatJid || !rawId) return false;
        const ids = [rawId, 'CALL-' + rawId];
        for (const rj of getJidMap().related(chatJid)) {
            const bucket = store?.messages?.get(rj);
            if (bucket && ids.some((id) => bucket.has(id))) return true;
            for (const id of ids) {
                if (chatStore.getIndexed?.(rj, id)) return true;
            }
        }
        return false;
    }

    function logCall(call) {
        try {
            if (!call?.id) return;
            ensureCallsRepaired();
            const callId = String(call.id).trim();
            if (!callId) return;
            const raw = rawCallMeta.get(callId) || null;
            const prev = activeCalls.get(callId) || null;
            const dbRow = chatStore.getCall?.(callId) || null;

            // Learn LID <-> PN from callerPn whenever Baileys provides it.
            const creatorRaw = call.from || raw?.callCreator || '';
            const callerPnRaw = call.callerPn || raw?.callerPn || '';
            if (creatorRaw && callerPnRaw && String(creatorRaw).includes('@lid') && String(callerPnRaw).includes('@s.whatsapp.net')) {
                handleLidMapping({ lid: stripDeviceJid(creatorRaw), pn: stripDeviceJid(callerPnRaw) });
            }

            const groupJid = [call.groupJid, raw?.groupJid, call.chatId, raw?.from]
                .find((v) => typeof v === 'string' && v.endsWith('@g.us')) || null;
            const isGroup = Boolean(call.isGroup || raw?.isGroup || groupJid);

            // Direction: preserve from initial offer when available; otherwise check whether creator is me.
            let outgoing = false;
            if (prev && typeof prev.outgoing === 'boolean') {
                outgoing = prev.outgoing;
            } else if (dbRow && dbRow.direction) {
                outgoing = dbRow.direction === 'outgoing';
            } else if (creatorRaw) {
                outgoing = isOwnCallJid(creatorRaw);
            } else if (call.chatId && isOwnCallJid(call.chatId) && raw?.to && !isOwnCallJid(raw.to)) {
                outgoing = true;
            }
            const dir = outgoing ? 'outgoing' : 'incoming';

            // Resolve the REAL remote peer JID (NEVER self-chat!).
            // When you reject/accept/end a call on your primary phone, WhatsApp mirrors a
            // <call from="YOUR_OWN_JID"> stanza to linked devices, so call.chatId is SELF while
            // call.from / call.callerPn / cached offer holds the real caller.
            const peerJid = isGroup && groupJid
                ? canonicalChat(groupJid)
                : pickRemoteCallPeer(
                    outgoing
                        ? [call.chatId, call.to, raw?.to, raw?.callee, raw?.from, prev?.peerJid, dbRow?.jid]
                        : [callerPnRaw, creatorRaw, call.chatId, raw?.from, raw?.to, prev?.peerJid, dbRow?.jid]
                );
            if (!peerJid) return;

            const video = Boolean(call.isVideo || raw?.isVideo || prev?.isVideo || dbRow?.isVideo);
            const rawDate = call.date instanceof Date ? call.date.getTime() : Number(call.date);
            const ts = rawDate > 1e12 ? rawDate : (rawDate > 0 ? rawDate * 1000 : (prev?.ts || raw?.ts || Date.now()));

            const entry = prev || {
                peerJid,
                outgoing,
                isVideo: video,
                isGroup,
                accepted: dbRow?.outcome === 'answered',
                ts,
                loggedMissed: false,
            };
            entry.peerJid = peerJid;
            entry.isVideo = video;
            entry.isGroup = isGroup;
            activeCalls.set(callId, entry);
            pruneCallMap(activeCalls);

            const reason = String(call.reason || raw?.reason || '').toLowerCase();
            const durationSec = Math.max(0, Number(call.duration ?? raw?.duration ?? 0) || 0);
            const answeredElsewhere = reason === 'accepted_elsewhere' || reason === 'answered_elsewhere';
            const wasAccepted = Boolean(entry.accepted || dbRow?.outcome === 'answered' || answeredElsewhere || durationSec > 0);
            const alreadyFinal = dbRow && ['answered', 'missed', 'rejected', 'no answer', 'declined'].includes(dbRow.outcome);

            let finalOutcome = null;
            if (call.status === 'accept' || answeredElsewhere) {
                entry.accepted = true;
                finalOutcome = 'answered';
            } else if (call.status === 'timeout') {
                finalOutcome = wasAccepted ? 'answered' : (outgoing ? 'no answer' : 'missed');
            } else if (call.status === 'reject') {
                // Incoming rejects (cancelled by caller or declined on primary phone) show as missed in WhatsApp.
                finalOutcome = wasAccepted ? 'answered' : (outgoing ? 'rejected' : 'missed');
            } else if (call.status === 'terminate') {
                if (wasAccepted) {
                    entry.accepted = true;
                    finalOutcome = 'answered';
                } else if (alreadyFinal) {
                    finalOutcome = dbRow.outcome;
                } else {
                    // Caller hung up or ring terminated before anyone answered -> missed / no answer!
                    finalOutcome = outgoing ? 'no answer' : 'missed';
                }
            }

            if (finalOutcome) {
                chatStore.recordCall(callId, peerJid, dir, finalOutcome, video, ts, true);
            } else if (call.status === 'offer' || call.status === 'ringing') {
                chatStore.recordCall(callId, peerJid, dir, 'ringing', video, ts, false);
            }
            emitEvent('calls', { jid: peerJid });

            // Only unanswered incoming 1:1 calls create a "Missed voice/video call" card in the chat.
            if (outgoing || isGroup || finalOutcome !== 'missed' || entry.loggedMissed) return;
            if (hasCallMsgInChat(peerJid, callId)) {
                entry.loggedMissed = true;
                return;
            }
            entry.loggedMissed = true;
            const callMsg = {
                key: { id: 'CALL-' + callId, remoteJid: peerJid, fromMe: false },
                message: { callLogMessage: { isVideo: video, callOutcome: 1 } },
                messageTimestamp: Math.floor(ts / 1000),
                pushName: '',
            };
            try { store?.storeMessage?.(peerJid, callMsg); } catch (_) {}
            logMessage(callMsg);
        } catch (_) {}
    }

    function logMessage(msg, opts) {
        try {
            const silent = opts?.silent === true;
            // Learn LID ↔ PN pairs from the message's alternate address.
            linkKey(msg?.key);
            if (msg?.participant && msg?.key?.participantAlt) getJidMap().link(msg.participant, msg.key.participantAlt);
            if (msg?.verifiedBizName && msg?.key?.remoteJid && !msg.key.remoteJid.endsWith('@g.us') && msg.key.remoteJid !== 'status@broadcast') {
                const bizChat = canonicalChat(msg.key.remoteJid);
                chatStore.setFlag(msg.key.remoteJid, 'business', true);
                if (bizChat) chatStore.setFlag(bizChat, 'business', true);
            }
            const inner = unwrapMessage(msg?.message || {});
            rememberSecret(msg, inner);
            // Track live & synced pin-in-chat updates (before silent control frames are dropped).
            const outerPinDur = Number(msg?.message?.messageContextInfo?.messageAddOnDurationInSecs) || 0;
            if (inner.pinInChatMessage) {
                recordPinInChat(msg?.key?.remoteJid, inner.pinInChatMessage, msgTs(msg), { durationSec: outerPinDur });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
            } else if (msg?.pinInChat) {
                // HistorySync attaches `msg.pinInChat` directly onto the pinned target message itself!
                recordPinInChat(msg?.key?.remoteJid, msg.pinInChat, msgTs(msg), { targetMsg: msg, durationSec: outerPinDur });
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
            }
            if (Array.isArray(msg?.messageAddOns)) {
                for (const addon of msg.messageAddOns) {
                    const pinM = addon?.messageAddOn?.pinInChatMessage;
                    if (pinM) {
                        recordPinInChat(
                            msg?.key?.remoteJid,
                            { ...pinM, messageAddOnContextInfo: addon.addOnContextInfo || pinM.messageAddOnContextInfo },
                            toTsMs(addon.senderTimestampMs) || msgTs(msg),
                            { durationSec: Number(addon?.addOnContextInfo?.messageAddOnDurationInSecs) || outerPinDur }
                        );
                    }
                }
            }
            if (inner.protocolMessage && protoTypeOf(inner.protocolMessage) !== 25) {
                handleProtocol(inner, msg);
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            if (secretEditOf(inner)) {
                handleSecretEdit(msg, secretEditOf(inner));
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            if (inner.pollUpdateMessage) {
                handlePollVote(msg, inner.pollUpdateMessage);
                if (!silent) emitEvent('message', { jid: canonicalChat(msg?.key?.remoteJid) });
                return;
            }
            // Some reactions arrive as ordinary messages. Apply them like messages.reaction
            // (applying the same reaction twice is harmless: one reaction per person).
            if (inner.reactionMessage) {
                const rm = inner.reactionMessage;
                const target = rm.key || {};
                handleReactions([{
                    key: { id: target.id, remoteJid: target.remoteJid || msg.key.remoteJid, fromMe: target.fromMe },
                    reaction: { text: rm.text, key: msg.key, senderTimestampMs: rm.senderTimestampMs || msgTs(msg) },
                    pushName: msg.pushName || '',
                }]);
                return;
            }
            // Drop silent control/key/pin/history frames before indexing so they
            // never turn into "· Unsupported message ·" ghost bubbles.
            if (isSilentRow(msg)) return;
            if (msg?.key?.remoteJid === 'status@broadcast' && msg.key.id && (extractMedia(inner) || inner?.extendedTextMessage?.backgroundArgb)) {
                chatStore.saveRaw('status@broadcast', msg.key.id, msgTs(msg), msg);
            }
            // Index under the canonical chat so search + phonebook see one chat.
            let rawJid = msg?.key?.remoteJid ? String(msg.key.remoteJid) : '';
            let canon = rawJid ? canonicalChat(rawJid) : null;
            const callInfo = callLogInfoOf(msg, inner);
            if (callInfo && msg?.key?.id) {
                const rawCallId = String(msg.key.id).replace(/^CALL-/, '');
                // Guard against Baileys/WhatsApp attributing a mirror missed-call stub to self-chat.
                if (canon && isOwnCallJid(canon)) {
                    const recovered = pickRemoteCallPeer([
                        activeCalls.get(rawCallId)?.peerJid,
                        chatStore.getCall?.(rawCallId)?.jid,
                        msg.key?.participant,
                        msg.key?.participantAlt,
                    ]);
                    if (!recovered) return;
                    rawJid = recovered;
                    canon = recovered;
                    msg = { ...msg, key: { ...msg.key, remoteJid: recovered } };
                }
                // Deduplicate Baileys' CALL_MISSED_* stub (`id`) against logCall's `CALL-${id}` (and vice versa).
                if (canon && rawCallId) {
                    const curId = String(msg.key.id);
                    const altId = curId.startsWith('CALL-') ? rawCallId : ('CALL-' + rawCallId);
                    let hasAlt = false;
                    for (const rj of getJidMap().related(canon)) {
                        if (chatStore.getIndexed?.(rj, altId)) { hasAlt = true; break; }
                    }
                    if (hasAlt) return;
                    // Backfill synced/incoming call-log messages & stubs into webchat_calls so the Calls tab stays complete.
                    if (canon !== 'status@broadcast' && !canon.endsWith('@newsletter') && !canon.endsWith('@broadcast')) {
                        chatStore.recordCall(rawCallId, canon, callInfo.direction, callInfo.outcome, callInfo.isVideo, msgTs(msg) || Date.now(), false);
                        if (!silent) emitEvent('calls', { jid: canon });
                    }
                }
            }
            const textOpts = { resolveName: resolveStubActorName };
            if (canon && canon !== rawJid) {
                chatStore.logMessage({ ...msg, key: { ...msg.key, remoteJid: canon } }, textOpts);
            } else {
                chatStore.logMessage(msg, textOpts);
            }
            if (canon && msg?.key?.id) {
                const msgId = String(msg.key.id);
                const msgStatus = extractMessageStatus(msg);
                if (msgStatus != null) {
                    recordStatusMeta(canon, msgId, msgStatus);
                } else if (msg.key.fromMe && ownChatLabel(canon)) {
                    recordStatusMeta(canon, msgId, STATUS.READ);
                }
                if (isViewOnceMsg(msg)) {
                    const existingVo = chatStore.getMsgMeta(canon, msgId)?.viewOnce;
                    const vo = viewOnceInfo(msg, existingVo ? { viewOnce: existingVo } : null);
                    if (vo) chatStore.setMsgMeta(canon, msgId, { viewOnce: vo });
                } else if (isSystemStub(msg)) {
                    chatStore.setMsgMeta(canon, msgId, { system: true });
                    if (canon.endsWith('@g.us')) invalidateJoinRequests(canon);
                }
                const fwdChan = forwardedNewsletterOf(inner);
                const fwdFlag = isForwardedMsg(inner);
                const msgMentions = extractMentions(inner);
                const mLabel = canon.endsWith('@g.us') ? memberLabelOf(inner) : null;
                const sMention = statusMentionOf(msg, inner);
                const gInvite = groupInviteOf(inner, messageText(msg, textOpts));
                if (mLabel) {
                    const sJid = msg.key?.fromMe ? (myPnJid() || myLidJid()) : (msg.key?.participant || msg.participant);
                    if (sJid) recordMemberLabel(canon, sJid, mLabel, msg.key?.participantAlt);
                }
                if (fwdChan || fwdFlag || msgMentions.length || mLabel || sMention || gInvite || msg?.starred) {
                    const patch = {};
                    if (fwdFlag) patch.forwarded = true;
                    if (fwdChan) patch.channel = fwdChan;
                    if (msgMentions.length) patch.mentions = msgMentions;
                    if (mLabel) patch.memberLabel = mLabel;
                    if (sMention) patch.statusMention = sMention;
                    if (gInvite) patch.groupInvite = gInvite;
                    if (msg?.starred) patch.starred = true;
                    chatStore.setMsgMeta(canon, msgId, patch);
                }
                // Backfill pinned message text/sender when HistorySync delivers the target
                // message AFTER its newer pinInChatMessage control frame (newest-first order).
                const curPin = chatStore.getPinnedMsg?.(canon);
                if (curPin && curPin.msgId === msgId && (!curPin.text || (canon.endsWith('@g.us') && !curPin.sender))) {
                    const pinTxt = String(messageText(msg, textOpts) || '').slice(0, 240);
                    const pinSender = resolvePinSenderLabel(canon, msg);
                    if (pinTxt || pinSender) {
                        chatStore.setPinnedMsg?.(canon, {
                            ...curPin,
                            text: curPin.text || pinTxt,
                            sender: curPin.sender || pinSender,
                        });
                    }
                }
                const q = quotedFromContext(inner);
                if (q) {
                    chatStore.setMsgMeta(canon, msgId, { quoted: q });
                    // If a reply quotes a View-Once message whose media kind wasn't known on the
                    // linked web companion (<unavailable type="view_once">), learn the kind now.
                    if (q.viewOnce && q.id && q.mediaKind) {
                        for (const rj of getJidMap().related(canon)) {
                            const targetMeta = chatStore.getMsgMeta(rj, q.id);
                            if (targetMeta?.viewOnce && targetMeta.viewOnce.kind === 'media') {
                                const updated = { ...targetMeta.viewOnce, kind: q.mediaKind };
                                chatStore.setMsgMeta(rj, q.id, { viewOnce: updated });
                                if (!updated.opened) {
                                    chatStore.updateIndexText?.(rj, q.id, viewOnceLabel(updated));
                                }
                            }
                        }
                    }
                }
            }
            if (canon && !rawJid.endsWith('@newsletter') && rawJid !== 'status@broadcast' && !rawJid.endsWith('@broadcast')) {
                const preview = String(messageText(msg, textOpts) || '').slice(0, 120);
                const isStub = !msg.message && msg.messageStubType != null;
                const isGroup = canon.endsWith('@g.us');
                const fromMe = isStub ? false : !!msg.key?.fromMe;
                if (preview) {
                    const lastSender = (isGroup && !fromMe && !isStub && !isSystemNoticeText(preview))
                        ? (formatGroupPreviewSender(msg.key?.participant || msg.key?.participantAlt || msg.participant, msg.pushName) || null)
                        : null;
                    chatStore.upsertChat?.({
                        jid: canon,
                        isGroup,
                        lastTs: msgTs(msg) || Date.now(),
                        preview,
                        lastFromMe: fromMe,
                        lastMsgId: msg.key?.id ? String(msg.key.id) : undefined,
                        lastMedia: isStub ? null : mediaKindOf(msg),
                        lastSender,
                        unreadCount: -1,
                        muteEnd: -1,
                    });
                }
                // Track live @mentions of the owner in groups for the green @ badge.
                if (!silent && !msg.key?.fromMe && canon.endsWith('@g.us')) {
                    const mentions = extractMentions(inner);
                    if (mentions.length) {
                        const mine = myDigits();
                        if (mentions.some((mj) => mine.has(digits(mj)))) {
                            chatStore.incrementUnreadMentions?.(canon);
                        }
                    }
                }
                // Live message activity in a DM currently marked blocked means the contact
                // was unblocked from another device — reconcile against WhatsApp's blocklist.
                if (!silent && !isGroup && !isStub && isBlockedChat(canon)) {
                    const ageMs = Date.now() - (msgTs(msg) || Date.now());
                    if (!msg.key?.fromMe || ageMs < 120000) {
                        refreshBlocklist(getSock(), { minIntervalMs: 5000 }).catch(() => {});
                    }
                }
            }
            if (canon && msg.key.id) rememberPollCreation(canon, msg, inner);
            if (!silent) {
                if (rawJid === 'status@broadcast') emitEvent('updates', {});
                else if (canon) emitEvent('message', { jid: canon });
            }
        } catch (_) {}
    }

    /* ── identity helpers (LID ↔ PN aware) ─────────────────────────────── */

    function canonicalChat(jid) {
        const s = stripDeviceJid(jid);
        if (isMetaAiJid(s)) {
            if (s !== META_AI_PN_JID) getJidMap().link(s, META_AI_PN_JID);
            return META_AI_PN_JID;
        }
        return stripDeviceJid(getJidMap().canonical(s));
    }

    function myPnJid() {
        const d = digits(getSock()?.user?.id);
        return d ? `${d}@s.whatsapp.net` : null;
    }

    function myLidJid() {
        const d = digits(getSock()?.user?.lid);
        return d ? `${d}@lid` : null;
    }

    // Digits of our own addresses — used to mark our own poll votes.
    // ── admin-only groups ("announce" mode): who may send ─────────────────
    const ADMIN_ONLY_MSG = 'Only admins can send messages in this group';
    const groupAccessCache = new Map();   // group jid -> { ts, value }
    const groupLastKnown = new Map();     // group jid -> { announce, amAdmin } (survives lookup failures)
    const groupWarned = new Set();
    const GROUP_ACCESS_TTL = 60 * 1000;
    const GROUP_ACCESS_RETRY = 15 * 1000;

    // Fail closed: in an admin-only group we send only when we can confirm the
    // owner is an admin. If the group can't be read right now, the last known
    // state is used. Only a group we have never read is allowed through, and
    // WhatsApp itself refuses the send if it is restricted.
    async function groupAccess(jid) {
        if (!String(jid).endsWith('@g.us')) return { isGroup: false, known: false, announce: false, amAdmin: false, canSend: true };
        const hit = groupAccessCache.get(jid);
        if (hit && Date.now() - hit.ts < (hit.value.known ? GROUP_ACCESS_TTL : GROUP_ACCESS_RETRY)) return hit.value;
        let value = { isGroup: true, known: false, announce: false, amAdmin: false, canSend: true };
        const sock = getSock();
        if (sock && typeof sock.groupMetadata === 'function') {
            try {
                const meta = await withTimeout(sock.groupMetadata(jid), 4000);
                rememberGroupMeta(meta);
                learnGroupParticipants(meta?.participants);
                const mine = myDigits();
                const me = (meta?.participants || []).find((p) => {
                    const ids = [p?.id, p?.lid, p?.phoneNumber].filter(Boolean).map(String);
                    return ids.some((x) => mine.has(digits(x)) || jidCandidates(x).some((c) => mine.has(digits(c))));
                });
                const announce = !!meta?.announce;
                const amAdmin = !!me && (me.admin === 'admin' || me.admin === 'superadmin');
                if (announce && !me && !groupWarned.has(jid)) {
                    groupWarned.add(jid);
                    log(`[ WEB ] Admin-only group ${digits(jid)}: owner not found among members, sending blocked`, 'yellow');
                }
                // Build WhatsApp-style participant subtitle ("Ify Digital Agency, Maket Sell..., You").
                const previewNames = [];
                for (const p of (meta?.participants || [])) {
                    if (previewNames.length >= 6) break;
                    const pIds = [p?.phoneNumber, p?.id, p?.lid].filter(Boolean).map(String);
                    if (pIds.some((x) => mine.has(digits(x)))) continue;
                    const pick = pIds.find((x) => x.endsWith('@s.whatsapp.net')) || pIds[0];
                    if (!pick) continue;
                    const info = resolveGroupSenderInfo(pick, '');
                    const lbl = info.isSaved ? info.name : (info.isPush ? `~ ${info.name}` : (info.phonePretty || info.name));
                    if (lbl && !previewNames.includes(lbl)) previewNames.push(lbl);
                }
                if (me) previewNames.push('You');
                const participantsPreview = previewNames.join(', ');
                groupLastKnown.set(jid, { announce, amAdmin, participantsPreview });
                value = { isGroup: true, known: true, announce, amAdmin, canSend: !announce || amAdmin, participantsPreview };
            } catch (_) {
                const last = groupLastKnown.get(jid);
                if (last) value = { isGroup: true, known: false, announce: last.announce, amAdmin: last.amAdmin, canSend: !last.announce || last.amAdmin, participantsPreview: last.participantsPreview || '' };
            }
        }
        groupAccessCache.set(jid, { ts: Date.now(), value });
        return value;
    }

    async function blockedByAdminOnly(jid) {
        const a = await groupAccess(jid);
        return a.isGroup && !a.canSend;
    }

    function myDigits() {
        return new Set([
            digits(getSock()?.user?.id),
            digits(getSock()?.user?.lid),
            digits(lastKnownMe?.id),
            digits(lastKnownMe?.lid),
        ].filter(Boolean));
    }

    // Every address a jid may be known by (its LID and its phone twin).
    function jidCandidates(raw) {
        const out = [];
        for (const j of getJidMap().related(String(raw || ''))) if (j && !out.includes(j)) out.push(j);
        return out;
    }

    function toB64(secret) {
        return typeof secret === 'string' ? secret : Buffer.from(secret).toString('base64');
    }

    /* ── protocol messages: delete-for-everyone and edits ──────────────── */

    function markDeletedEverywhere(key) {
        if (!key?.id || !key?.remoteJid) return;
        const chat = canonicalChat(key.remoteJid);
        chatStore.setMsgMeta(chat, String(key.id), { deleted: true });
        chatStore.markIndexDeleted(chat, String(key.id));
    }

    // Every address a chat can be keyed under (LID and phone number). Protocol keys
    // do not always use the address the message was stored under.
    function addressesOf(...jids) {
        const out = new Set();
        for (const j of jids) {
            if (!j) continue;
            out.add(canonicalChat(j));
            for (const r of getJidMap().related(String(j))) out.add(r);
        }
        return [...out];
    }

    // Keep the message secret: edits to this message are encrypted with it.
    function rememberSecret(msg, inner) {
        const key = msg?.key;
        if (!key?.id || !key.remoteJid || inner.protocolMessage) return;
        let secret = msg.message?.messageContextInfo?.messageSecret ?? inner.messageContextInfo?.messageSecret;
        if (!secret) return;
        if (typeof secret !== 'string') {
            secret = Buffer.isBuffer(secret) || secret instanceof Uint8Array
                ? Buffer.from(secret).toString('base64')
                : (Array.isArray(secret.data) ? Buffer.from(secret.data).toString('base64') : null);
            if (!secret) return;
        }
        chatStore.setMsgMeta(canonicalChat(key.remoteJid), String(key.id), { messageSecret: secret });
    }

    // Encrypted edit (secretEncryptedMessage, MESSAGE_EDIT): decrypt with the original
    // message's secret, then show the new text on the original message.
    function handleSecretEdit(msg, sem) {
        const target = sem?.targetMessageKey || {};
        if (!target.id) return;
        const id = String(target.id);
        const chats = addressesOf(target.remoteJid, msg?.key?.remoteJid);
        let secret = null;
        for (const c of chats) {
            const meta = chatStore.getMsgMetas(c, [id]).get(id);
            if (meta?.messageSecret) { secret = meta.messageSecret; break; }
        }
        if (!secret) {
            const found = findStored(target.remoteJid, id) || findStored(msg?.key?.remoteJid, id);
            const ms = found?.msg?.message?.messageContextInfo?.messageSecret;
            if (ms) secret = typeof ms === 'string' ? ms : Buffer.from(ms).toString('base64');
        }
        if (!secret) {
            return;
        }
        const editor = [msg?.key?.remoteJid, msg?.key?.remoteJidAlt, msg?.key?.participant]
            .filter((j) => j && !String(j).endsWith('@g.us'));
        const plain = decryptEdit({
            encPayload: sem.encPayload, encIv: sem.encIv, targetId: id, secret,
            origSenders: [...new Set([...editor, target.remoteJid].filter(Boolean))],
            modSenders: [...new Set(editor)],
        });
        if (!plain) {
            return;
        }
        const text = messageText({ message: waProto.Message.decode(plain) });
        for (const c of chats) {
            chatStore.setMsgMeta(c, id, { editText: text, edited: true });
            chatStore.updateIndexText(c, id, text);
        }
    }

    function handleProtocol(inner, msg) {
        const proto = inner.protocolMessage;
        const type = protoTypeOf(proto);
        if (type === 30) { // GROUP_MEMBER_LABEL_CHANGE
            const gJid = msg?.key?.remoteJid;
            const pJid = msg?.key?.participant || (msg?.key?.fromMe ? (myPnJid() || myLidJid()) : null);
            if (gJid && pJid) {
                recordMemberLabel(gJid, pJid, proto?.memberLabel?.label || '', msg?.key?.participantAlt || '');
            }
            return;
        }
        const target = proto?.key;
        if (!target?.id) return;
        const chats = addressesOf(target.remoteJid, msg?.key?.remoteJid);
        const id = String(target.id);
        if (type === 0) { // REVOKE — "delete for everyone"
            for (const c of chats) {
                chatStore.setMsgMeta(c, id, { deleted: true });
                chatStore.markIndexDeleted(c, id);
            }
            return;
        }
        if (type === 14) { // MESSAGE_EDIT — the new text replaces the old one
            const text = editedTextFromProtocol(inner);
            if (text == null) return;
            for (const c of chats) {
                chatStore.setMsgMeta(c, id, { editText: text, edited: true });
                chatStore.updateIndexText(c, id, text);
                chatStore.updateChatPreviewForMsg?.(c, id, text);
            }
        }
    }

    function handleMessagesDelete(payload) {
        try {
            if (payload && Array.isArray(payload.keys)) {
                for (const k of payload.keys) markDeletedEverywhere(k);
            }
        } catch (_) {}
    }

    /* ── polls: remember secrets, decrypt votes, keep one vote per voter ── */

    // Poll creation seen on the wire: keep its options and message secret so
    // votes can be decrypted later. Never resets votes already recorded.
    function rememberPollCreation(chat, msg, inner) {
        const pc = inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3;
        if (!pc) return;
        const id = String(msg.key.id);
        if (chatStore.getMsgMeta(chat, id)?.poll) return;
        const options = (pc.options || []).map((o) => o.optionName || '').filter(Boolean);
        if (!options.length) return;
        const secret = msg.message?.messageContextInfo?.messageSecret;
        chatStore.setMsgMeta(chat, id, {
            poll: { name: pc.name || '', selectableCount: pc.selectableCount ?? 1, options, votes: {} },
            pollSecret: secret ? toB64(secret) : null,
        });
    }

    // One vote per voter (keyed by phone digits so LID/PN twins collapse).
    // A newer vote replaces the old one; an empty selection withdraws it.
    function applyVote(chat, pollId, voterRaw, names, ts) {
        const meta = chatStore.getMsgMeta(chat, pollId);
        if (!meta?.poll) return false;
        const voter = digits(canonicalChat(voterRaw));
        if (!voter) return false;
        const votes = { ...(meta.poll.votes || {}) };
        const prev = votes[voter];
        if (prev && prev.ts > ts) return false; // out-of-order older vote never wins
        if (!names.length) delete votes[voter];
        else votes[voter] = { sel: names, ts };
        chatStore.setMsgMeta(chat, pollId, { poll: { ...meta.poll, votes } });
        return true;
    }

    function handlePollVote(msg, pu) {
        const creation = pu?.pollCreationMessageKey;
        if (!creation?.id || !creation?.remoteJid) return;
        const chat = canonicalChat(creation.remoteJid);
        const meta = chatStore.getMsgMeta(chat, String(creation.id));
        if (!meta?.poll || !meta.pollSecret) return;
        const voterRaw = msg.key.fromMe ? myPnJid() : (msgSenderOf(msg) || msg.key.remoteJid);
        if (!voterRaw) return;
        // Baileys #2342: WhatsApp encrypts with LID for the creator and PN for
        // the voter in 1:1 chats — try every known address combination.
        const creatorJids = creation.fromMe
            ? [myLidJid(), myPnJid()].filter(Boolean)
            : jidCandidates(creation.participant || creation.remoteJid);
        const found = pollCrypto.decryptPollVoteAny(pu.vote || {}, {
            pollEncKey: meta.pollSecret,
            pollMsgId: String(creation.id),
            creatorJids,
            voterJids: msg.key.fromMe ? [myPnJid(), myLidJid()].filter(Boolean) : jidCandidates(voterRaw),
        });
        if (!found) return;
        const names = pollCrypto.namesFromHashes(found.selected, meta.poll.options || []);
        const ts = Number(pu.senderTimestampMs) || msgTs(msg) || Date.now();
        applyVote(chat, String(creation.id), voterRaw, names, ts);
    }

    /* ── read receipts, reactions, edits etc. stay below ─────────────── */

    function flush() {
        try { chatStore.flush?.(); } catch (_) {}
    }

    return {
        logMessage,
        logCall,
        handleRawCall,
        handleChats,
        handleGroups,
        handlePresenceUpdate,
        handleMessageUpdate,
        handleReactions,
        handleReceiptUpdate,
        handleRawReceipt,
        handleLidMapping,
        handleMessagesDelete,
        handleContacts,
        handleBlocklist,
        refreshBlocklist,
        handleHistorySync,
        handleHistoryStatus,
        handleMemberTagUpdate,
        invalidateJoinRequests,
        bootstrapChats,
        onSocketOpen,
        rememberMe,
        notifyStatus,
        flush,
    };
}

module.exports = { attachChatUI };
