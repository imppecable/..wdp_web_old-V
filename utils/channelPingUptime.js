'use strict';

// Channel authorship is not reliably exposed. These two harmless public
// commands never grant owner/admin permissions or enter the normal handler.
const CHANNEL_JID = /^[^@\s]+@newsletter$/;
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_TRACKED = 2048;

function getText(message) {
    let content = message?.message;
    for (let depth = 0; depth < 4 && content; depth++) {
        const wrapped = content.ephemeralMessage?.message || content.viewOnceMessage?.message || content.viewOnceMessageV2?.message;
        if (!wrapped) break;
        content = wrapped;
    }
    return content?.conversation || content?.extendedTextMessage?.text || '';
}

function createChannelPingUptime({ sock, getPrefix, getPingCommand, getUptimeCommand, now = Date.now, warn = () => {} }) {
    const seen = new Map();
    return async function handleChannelMessage(message, type) {
        const jid = message?.key?.remoteJid;
        if (type !== 'notify' || typeof jid !== 'string' || !CHANNEL_JID.test(jid) || !message?.key?.id) return;
        const prefix = String(getPrefix() ?? '.');
        if (!prefix) return; // Never execute prefixless channel posts.
        const text = getText(message);
        if (typeof text !== 'string') return;
        const normalized = text.trim().toLowerCase();
        const command = normalized === `${prefix.toLowerCase()}ping` ? 'ping' : normalized === `${prefix.toLowerCase()}up` ? 'up' : '';
        if (!command) return;
        const current = now();
        const timestamp = Number(message.messageTimestamp);
        if (!Number.isFinite(timestamp) || timestamp <= 0 || current - timestamp * 1000 > MAX_AGE_MS || timestamp * 1000 - current > 60000) return;
        for (const [oldKey, expiry] of seen) if (expiry <= current) seen.delete(oldKey);
        const key = JSON.stringify([jid, message.key.id]);
        if (seen.has(key)) return;
        if (seen.size >= MAX_TRACKED) seen.delete(seen.keys().next().value);
        seen.set(key, current + MAX_AGE_MS);
        try {
            if (command === 'ping') {
                const ping = getPingCommand();
                if (!ping || typeof ping.execute !== 'function') throw new Error('ping unavailable');
                // Use the exact normal command, including its real quote and edit.
                await ping.execute(sock, message, [], {
                    from: jid,
                    isGroup: false,
                    isChannel: true,
                    isOwner: false,
                    isSudo: false,
                    isAdmin: false,
                    reply: (value) => sock.sendMessage(jid, value && typeof value === 'object' ? value : { text: String(value ?? '') }, { quoted: message }),
                });
            } else {
                const uptime = getUptimeCommand();
                if (!uptime || typeof uptime.execute !== 'function') throw new Error('uptime unavailable');
                // Reuse the existing uptime command, but send without quoting;
                // channel quote/edit support differs from regular chats.
                await uptime.execute(sock, message, [], {
                    from: jid,
                    isGroup: false,
                    isChannel: true,
                    isOwner: false,
                    isSudo: false,
                    isAdmin: false,
                    reply: (value) => sock.sendMessage(jid, value && typeof value === 'object' ? value : { text: String(value ?? '') }),
                });
            }
        } catch (_) {
            seen.delete(key);
            try { warn('[Channel commands] Could not send response.'); } catch (_) {}
        }
    };
}

module.exports = { createChannelPingUptime, getText };
