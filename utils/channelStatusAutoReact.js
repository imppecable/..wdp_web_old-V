'use strict';

const crypto = require('crypto');
const { isDebugEnabled, parseServerId, summarizeChildren } = require('./channelStatusAutoView');

// Matches WhatsApp Web's WAWebNewsletterSendStatusReactionAction ->
// WAWebNewsletterSendStatusJob -> WAWebNewsletterSendStatusQueryJob ->
// WASmaxStatusPublishPostNewsletterStatusRPC:
//   <status to="<jid>" id="<reactionId>" server_id="<serverId>" type="reaction">
//     <reaction code="💚"/>
//   </status>
// WhatsApp's channel-status endpoint only accepts WAWebStatusLikeEmojis.STATUS_LIKE_EMOJI
// ("💚") and returns <ack class="status" error="405"/> for any other emoji.
const CHANNEL_JID = /^\d+@newsletter$/;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_OFFLINE_AGE_MS = 2 * 60 * 1000;
const MAX_FUTURE_MS = 60 * 1000;
const MAX_TRACKED = 2048;
const REACTION_ACK_TIMEOUT_MS = 2500;
const DEFAULT_STATUS_LIKE_EMOJI = '💚';

function generateReactionId() {
    // Matches WAWebMsgKey.newId() (3EB0 + 18 uppercase hex chars = 22-char stanza ID).
    return '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
}

function buildReactionNode({ jid, serverId, emoji = DEFAULT_STATUS_LIKE_EMOJI, reactionId = generateReactionId() }) {
    const code = typeof emoji === 'string' && emoji.trim() ? emoji.trim() : DEFAULT_STATUS_LIKE_EMOJI;
    return {
        tag: 'status',
        attrs: {
            to: jid,
            id: reactionId,
            server_id: serverId,
            type: 'reaction',
        },
        content: [
            {
                tag: 'reaction',
                attrs: { code },
            },
        ],
    };
}

function prepareReactionAckWaiter(sock, jid, reactionId, timeoutMs = REACTION_ACK_TIMEOUT_MS) {
    const ws = sock?.ws;
    if (!ws || typeof ws.on !== 'function' || typeof ws.off !== 'function') {
        return { promise: Promise.resolve(null), cancel: () => {} };
    }
    let settled = false;
    let timer = null;
    let onAck = null;
    let resolvePromise = null;

    const cleanup = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (onAck) {
            try { ws.off('CB:ack', onAck); } catch (_) {}
            onAck = null;
        }
    };

    const finish = result => {
        if (settled) return;
        settled = true;
        cleanup();
        if (resolvePromise) resolvePromise(result);
    };

    const promise = new Promise(resolve => {
        resolvePromise = resolve;
        onAck = node => {
            const attrs = node?.attrs || {};
            if (attrs.id === reactionId && (attrs.from === jid || !attrs.from)) {
                finish({
                    matched: true,
                    error: attrs.error !== undefined ? String(attrs.error) : null,
                    attrs,
                });
            }
        };
        timer = setTimeout(() => finish({ matched: false, error: null, attrs: null }), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        ws.on('CB:ack', onAck);
    });

    return { promise, cancel: () => finish(null) };
}

function defaultReactDelay() {
    const ms = 1800 + Math.floor(Math.random() * 1400);
    return new Promise(resolve => setTimeout(resolve, ms));
}

function createChannelStatusAutoReactor({
    sock,
    shouldReact,
    emoji = DEFAULT_STATUS_LIKE_EMOJI,
    isCurrent = () => true,
    seen = new Map(),
    now = Date.now,
    delay = defaultReactDelay,
    makeId = generateReactionId,
    warn = () => {},
    debug,
}) {
    const debugActive = typeof debug === 'function' ? true : isDebugEnabled();
    const debugLog = typeof debug === 'function'
        ? debug
        : (debugActive ? message => console.log(`[CH-STATUS-DEBUG] ${message}`) : () => {});

    return async function handleChannelStatusReact(status) {
        try {
            const jid = status?.channelJid;
            const id = status?.id;
            if (typeof jid !== 'string' || !CHANNEL_JID.test(jid) || typeof id !== 'string' || !id.trim()) {
                return;
            }
            if (status.fromMe === true || status.key?.fromMe === true || status.type === 'reaction') {
                return;
            }
            const validServerId = parseServerId(status.serverId);
            if (!validServerId) {
                if (debugActive) debugLog(`react skip reason=invalid-serverId id=${id} serverId=${status?.serverId}`);
                return;
            }
            if (!isCurrent() || !shouldReact()) {
                if (debugActive) debugLog(`react skip reason=gate id=${id} isCurrent=${Boolean(isCurrent())} shouldReact=${Boolean(shouldReact())}`);
                return;
            }
            if (typeof sock?.sendNode !== 'function') {
                if (debugActive) debugLog(`react skip reason=missing-sendNode id=${id}`);
                try { warn('[AUTO-STATUS-REACT] Channel status react unavailable.'); } catch (_) {}
                return;
            }
            const current = now();
            const timestamp = Number(status.messageTimestamp);
            if (!Number.isFinite(timestamp) || timestamp <= 0) {
                return;
            }
            const age = current - timestamp * 1000;
            if (age > MAX_AGE_MS || age < -MAX_FUTURE_MS || (status.offline === true && age > MAX_OFFLINE_AGE_MS)) {
                return;
            }
            for (const [oldKey, expiry] of seen) if (expiry <= current) seen.delete(oldKey);
            const key = JSON.stringify([jid, id]);
            if (seen.has(key)) {
                if (debugActive) debugLog(`react skip reason=duplicate id=${id}`);
                return;
            }
            if (seen.size >= MAX_TRACKED) seen.delete(seen.keys().next().value);
            seen.set(key, current + MAX_AGE_MS);

            let waiter = null;
            try {
                await delay(status);
                if (!isCurrent() || !shouldReact()) {
                    seen.delete(key);
                    if (debugActive) debugLog(`react skip reason=recheck-aborted id=${id}`);
                    return;
                }
                const reactionId = String(makeId());
                const node = buildReactionNode({ jid, serverId: validServerId, emoji, reactionId });
                waiter = debugActive ? prepareReactionAckWaiter(sock, jid, reactionId) : null;
                if (debugActive) {
                    debugLog(`sendNode react <${node.tag}> attrs=${JSON.stringify(node.attrs)} children=${JSON.stringify(summarizeChildren(node.content))}`);
                }
                await sock.sendNode(node);
                if (waiter) {
                    const ack = await waiter.promise;
                    if (ack) {
                        debugLog(`react ack id=${reactionId} matched=${ack.matched} error=${ack.error || 'none'} attrs=${JSON.stringify(ack.attrs || {})}`);
                    }
                }
                if (debugActive) debugLog(`react ok id=${id} serverId=${validServerId}`);
            } catch (err) {
                if (waiter) waiter.cancel();
                seen.delete(key);
                if (debugActive) debugLog(`react failed id=${id} err=${err?.message || err}`);
                try { warn('[AUTO-STATUS-REACT] Channel status react failed.'); } catch (_) {}
            }
        } catch (err) {
            if (debugActive) debugLog(`react handler error err=${err?.message || err}`);
            try { warn('[AUTO-STATUS-REACT] Channel status react could not be processed.'); } catch (_) {}
        }
    };
}

module.exports = {
    createChannelStatusAutoReactor,
    buildReactionNode,
    generateReactionId,
    DEFAULT_STATUS_LIKE_EMOJI,
};
