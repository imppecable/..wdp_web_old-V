'use strict';

// Matches WhatsApp Web's full channel status receive + view pipeline:
// 0. Incoming delivery ack (WAWebHandleNewsletterStatus / WASmaxOutStatusDeliverStatusAckMixin —
//    omitted by junexbaileys@1.5.0's CB:status newsletter branch):
//    <ack to="@newsletter" class="status" id="<stanzaId>" type="<text|media>"/>
// 1. Multi-device read-self sync (WAWebSendReadReceiptJob.markStatusRead, no participant):
//    <receipt to="@newsletter" type="read-self" class="status" id="<stanzaId>" t="<unixSec>"/>
// 2. PublishView RPC (WAWebNewsletterStatusViewReceiptUtils / WASmaxReceiptPublishViewRPC):
//    <receipt to="@newsletter" class="status" type="view" id="<stanzaId>">
//      <list><item server_id="<serverId>"/></list>
//    </receipt>
const CHANNEL_JID = /^\d+@newsletter$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_OFFLINE_AGE_MS = 2 * 60 * 1000;
const MAX_FUTURE_MS = 60 * 1000;
const MAX_TRACKED = 2048;
const MAX_DEBUG_IDS = 200;
const READ_SELF_ACK_TIMEOUT_MS = 1500;

function isDebugEnabled(env = process.env) {
    return /^(1|true|yes|on)$/i.test(String(env?.DEBUG_CHANNEL_STATUS || '').trim());
}

function parseServerId(value) {
    if (typeof value === 'number') {
        return Number.isInteger(value) && value > 0 ? String(value) : null;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return POSITIVE_INT.test(trimmed) ? trimmed : null;
    }
    return null;
}

function buildStatusAckNode({ jid, id, type }) {
    const attrs = { to: jid, class: 'status', id };
    if (typeof type === 'string' && type.trim()) {
        attrs.type = type.trim();
    }
    return { tag: 'ack', attrs };
}

function buildReceiptNodes({ jid, id, serverId, t }) {
    const nodes = [
        {
            tag: 'receipt',
            attrs: { to: jid, type: 'read-self', class: 'status', id, t },
        },
    ];
    const validServerId = parseServerId(serverId);
    if (validServerId) {
        nodes.push({
            tag: 'receipt',
            attrs: { to: jid, class: 'status', type: 'view', id },
            content: [
                {
                    tag: 'list',
                    attrs: {},
                    content: [{ tag: 'item', attrs: { server_id: validServerId } }],
                },
            ],
        });
    }
    return nodes;
}

function defaultDelay() {
    // Give WhatsApp's newsletter status backend time to finish indexing both text
    // and media statuses before sending read-self + PublishView.
    const ms = 2500 + Math.floor(Math.random() * 1500);
    return new Promise(resolve => setTimeout(resolve, ms));
}

function prepareReadSelfAckWaiter(sock, jid, id, timeoutMs = READ_SELF_ACK_TIMEOUT_MS) {
    const ws = sock?.ws;
    if (!ws || typeof ws.on !== 'function' || typeof ws.off !== 'function') {
        return { promise: Promise.resolve(false), cancel: () => {} };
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

    const finish = matched => {
        if (settled) return;
        settled = true;
        cleanup();
        if (resolvePromise) resolvePromise(matched);
    };

    const promise = new Promise(resolve => {
        resolvePromise = resolve;
        onAck = node => {
            const attrs = node?.attrs || {};
            if (attrs.class === 'receipt' && attrs.type === 'read-self' && attrs.id === id && attrs.from === jid) {
                finish(true);
            }
        };
        timer = setTimeout(() => finish(false), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        ws.on('CB:ack', onAck);
    });

    return { promise, cancel: () => finish(false) };
}

function summarizeChildren(content) {
    if (!content) return [];
    if (Array.isArray(content)) {
        return content.map(child => {
            if (!child || typeof child !== 'object') return typeof child;
            const entry = { tag: child.tag || '?' };
            if (child.attrs && Object.keys(child.attrs).length) entry.attrs = child.attrs;
            if (Array.isArray(child.content)) entry.children = summarizeChildren(child.content);
            else if (Buffer.isBuffer(child.content) || child.content instanceof Uint8Array) entry.bytes = child.content.length;
            else if (typeof child.content === 'string') entry.chars = child.content.length;
            return entry;
        });
    }
    if (Buffer.isBuffer(content) || content instanceof Uint8Array) return [`bytes:${content.length}`];
    if (typeof content === 'string') return [`chars:${content.length}`];
    return [typeof content];
}

function trackDebugId(set, id) {
    if (typeof id !== 'string' || !id.trim()) return;
    set.delete(id);
    set.add(id);
    while (set.size > MAX_DEBUG_IDS) set.delete(set.values().next().value);
}

function attachChannelStatusDebugProbe({ sock, shouldView, isStealthEnabled, trackedIds, ackWindow, debugLog }) {
    if (!sock || sock.__chStatusDebugAttached) return;
    sock.__chStatusDebugAttached = true;

    const ws = sock.ws;
    const hasWs = Boolean(ws && typeof ws.on === 'function');
    const safeBool = fn => { try { return Boolean(fn()); } catch (_) { return 'err'; } };
    debugLog(`probe active protocol=waweb-publish-view ws=${hasWs} sendNode=${typeof sock.sendNode === 'function'} shouldView=${safeBool(shouldView)} stealth=${safeBool(isStealthEnabled)}`);
    if (!hasWs) return;

    const isNewsletter = value => typeof value === 'string' && value.endsWith('@newsletter');
    const logNode = (label, node) => {
        try {
            const attrs = node?.attrs || {};
            const children = summarizeChildren(node?.content);
            debugLog(`recv <${label}> attrs=${JSON.stringify(attrs)} children=${JSON.stringify(children)}`);
        } catch (_) {}
    };

    ws.on('CB:status', node => {
        const attrs = node?.attrs || {};
        if (isNewsletter(attrs.from) || attrs.server_id !== undefined) {
            trackDebugId(trackedIds, attrs.id);
            logNode('status', node);
        }
    });

    ws.on('CB:notification', node => {
        const attrs = node?.attrs || {};
        if (isNewsletter(attrs.from)) logNode('notification', node);
    });

    ws.on('CB:receipt', node => {
        const attrs = node?.attrs || {};
        if (
            isNewsletter(attrs.from) ||
            isNewsletter(attrs.to) ||
            isNewsletter(attrs.participant) ||
            attrs.type === 'view' ||
            (typeof attrs.id === 'string' && trackedIds.has(attrs.id))
        ) {
            logNode('receipt', node);
        }
    });

    ws.on('CB:ack', node => {
        const attrs = node?.attrs || {};
        const inWindow = Date.now() <= ackWindow.until;
        const matchesId = typeof attrs.id === 'string' && trackedIds.has(attrs.id);
        const newsletterAck = isNewsletter(attrs.from) || isNewsletter(attrs.to);
        const receiptAck = attrs.class === 'receipt' && (newsletterAck || matchesId || attrs.type === 'view' || Boolean(attrs.error));
        if (inWindow || receiptAck || newsletterAck || matchesId) {
            logNode('ack', node);
        }
    });
}

function createChannelStatusAutoViewer({
    sock,
    shouldView,
    isStealthEnabled,
    isCurrent = () => true,
    seen = new Map(),
    now = Date.now,
    delay = defaultDelay,
    warn = () => {},
    debug,
}) {
    const debugActive = typeof debug === 'function' ? true : isDebugEnabled();
    const debugLog = typeof debug === 'function'
        ? debug
        : (debugActive ? message => console.log(`[CH-STATUS-DEBUG] ${message}`) : () => {});
    const trackedIds = new Set();
    const ackWindow = { until: 0 };

    if (debugActive) {
        attachChannelStatusDebugProbe({ sock, shouldView, isStealthEnabled, trackedIds, ackWindow, debugLog });
    }

    return async function handleChannelStatus(status) {
        try {
            const jid = status?.channelJid;
            const id = status?.id;
            if (debugActive) {
                trackDebugId(trackedIds, id);
                debugLog(`event newsletter.status jid=${jid} id=${id} serverId=${status?.serverId} type=${status?.type} t=${status?.messageTimestamp} offline=${Boolean(status?.offline)} fromMe=${Boolean(status?.fromMe || status?.key?.fromMe)}`);
            }
            if (typeof jid !== 'string' || !CHANNEL_JID.test(jid) || typeof id !== 'string' || !id.trim()) {
                if (debugActive) debugLog(`skip reason=invalid-jid-or-id jid=${jid} id=${id}`);
                return;
            }
            if (status.fromMe === true || status.key?.fromMe === true) {
                if (debugActive) debugLog(`skip reason=fromMe id=${id}`);
                return;
            }
            if (status.type === 'reaction') {
                if (debugActive) debugLog(`skip reason=reaction-stanza id=${id}`);
                return;
            }
            if (!isCurrent() || !shouldView() || isStealthEnabled()) {
                if (debugActive) debugLog(`skip reason=gate id=${id} isCurrent=${Boolean(isCurrent())} shouldView=${Boolean(shouldView())} stealth=${Boolean(isStealthEnabled())}`);
                return;
            }
            if (typeof sock?.sendNode !== 'function') {
                if (debugActive) debugLog(`skip reason=missing-sendNode id=${id}`);
                try { warn('[AUTO-STATUS-VIEW] Channel status view unavailable.'); } catch (_) {}
                return;
            }
            const current = now();
            const timestamp = Number(status.messageTimestamp);
            if (!Number.isFinite(timestamp) || timestamp <= 0) {
                if (debugActive) debugLog(`skip reason=bad-timestamp id=${id} t=${status?.messageTimestamp}`);
                return;
            }
            const age = current - timestamp * 1000;
            if (age > MAX_AGE_MS || age < -MAX_FUTURE_MS || (status.offline === true && age > MAX_OFFLINE_AGE_MS)) {
                if (debugActive) debugLog(`skip reason=age-out-of-range id=${id} ageMs=${age} offline=${Boolean(status.offline)}`);
                return;
            }
            for (const [oldKey, expiry] of seen) if (expiry <= current) seen.delete(oldKey);
            const key = JSON.stringify([jid, id]);
            if (seen.has(key)) {
                if (debugActive) debugLog(`skip reason=duplicate id=${id}`);
                return;
            }
            if (seen.size >= MAX_TRACKED) seen.delete(seen.keys().next().value);
            seen.set(key, current + MAX_AGE_MS); // reserve before yielding: prevents concurrent duplicates
            let ackWaiter = null;
            try {
                // Step 0: acknowledge delivery of the incoming <status> stanza immediately
                // (matches WAWebHandleNewsletterStatus / WASmaxOutStatusDeliverStatusAckMixin).
                const deliveryAck = buildStatusAckNode({ jid, id, type: status.type });
                if (debugActive) {
                    debugLog(`sendNode ack <${deliveryAck.tag}> attrs=${JSON.stringify(deliveryAck.attrs)}`);
                }
                await sock.sendNode(deliveryAck);

                await delay(status);
                // Settings, stealth and socket can all change while the job waits.
                if (!isCurrent() || !shouldView() || isStealthEnabled()) {
                    seen.delete(key);
                    if (debugActive) debugLog(`skip reason=recheck-aborted id=${id} isCurrent=${Boolean(isCurrent())} shouldView=${Boolean(shouldView())} stealth=${Boolean(isStealthEnabled())}`);
                    return;
                }
                const nodes = buildReceiptNodes({
                    jid,
                    id,
                    serverId: status.serverId,
                    t: String(Math.floor(now() / 1000)),
                });
                if (debugActive) {
                    trackDebugId(trackedIds, id);
                    ackWindow.until = Date.now() + 5000;
                }
                ackWaiter = nodes.length > 1 ? prepareReadSelfAckWaiter(sock, jid, id) : null;
                if (debugActive) {
                    debugLog(`sendNode 1/${nodes.length} <${nodes[0].tag}> attrs=${JSON.stringify(nodes[0].attrs)} children=${JSON.stringify(summarizeChildren(nodes[0].content))}`);
                }
                await sock.sendNode(nodes[0]);
                if (nodes.length > 1) {
                    const readSelfAcked = await ackWaiter.promise;
                    ackWaiter = null;
                    if (!isCurrent() || !shouldView() || isStealthEnabled()) {
                        seen.delete(key);
                        if (debugActive) debugLog(`skip reason=post-read-self-aborted id=${id}`);
                        return;
                    }
                    if (debugActive) {
                        debugLog(`sendNode 2/${nodes.length} (readSelfAcked=${readSelfAcked}) <${nodes[1].tag}> attrs=${JSON.stringify(nodes[1].attrs)} children=${JSON.stringify(summarizeChildren(nodes[1].content))}`);
                    }
                    await sock.sendNode(nodes[1]);
                }
                if (debugActive) debugLog(`sendNode ok id=${id}`);
            } catch (err) {
                if (ackWaiter) ackWaiter.cancel();
                seen.delete(key);
                if (debugActive) debugLog(`sendNode failed id=${id} err=${err?.message || err}`);
                try { warn('[AUTO-STATUS-VIEW] Channel status view send failed.'); } catch (_) {}
            }
        } catch (err) {
            // A malformed event or setting failure must not affect other listeners.
            if (debugActive) debugLog(`handler error err=${err?.message || err}`);
            try { warn('[AUTO-STATUS-VIEW] Channel status could not be processed.'); } catch (_) {}
        }
    };
}

module.exports = {
    createChannelStatusAutoViewer,
    isDebugEnabled,
    parseServerId,
    buildStatusAckNode,
    buildReceiptNodes,
    defaultDelay,
    summarizeChildren,
};
