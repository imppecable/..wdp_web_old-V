'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
process.env.WEB_PASSWORD = process.env.WEB_PASSWORD || 'sync-test-password';
const { createWebChatStore } = require('../utils/webChatStore');
const { attachChatUI } = require('../utils/webChat');
const { createMessageStore } = require('../utils/messageStore');

function makeJidMap() {
    const lidToPn = new Map();
    const pnToLid = new Map();
    return {
        link(a, b) {
            if (!a || !b) return;
            if (a.endsWith('@lid') && b.endsWith('@s.whatsapp.net')) {
                lidToPn.set(a, b);
                pnToLid.set(b, a);
            } else if (b.endsWith('@lid') && a.endsWith('@s.whatsapp.net')) {
                lidToPn.set(b, a);
                pnToLid.set(a, b);
            }
        },
        canonical(j) {
            return lidToPn.get(j) || j;
        },
        related(j) {
            const c = lidToPn.get(j) || j;
            const l = pnToLid.get(c);
            return l ? [c, l] : [c];
        },
        enrich(list) {
            return list;
        },
    };
}

function makeMsg({ id, jid, text, ts, fromMe = false, pushName = '', participant }) {
    return {
        key: { id, remoteJid: jid, fromMe, ...(participant ? { participant } : {}) },
        message: { conversation: text },
        messageTimestamp: ts,
        pushName,
    };
}

async function startHarness({ sockRef, botStateRef = { value: 'connected' }, dbDir } = {}) {
    const dir = dbDir || fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-sync-'));
    const chatStore = createWebChatStore({
        dbPath: path.join(dir, 'webchat.db'),
        phonebookPath: path.join(dir, 'phonebook.json'),
        log: () => {},
    });
    await chatStore.ready;
    const store = createMessageStore();
    const jidMap = makeJidMap();
    const password = process.env.WEB_PASSWORD;

    const app = express();
    const handle = attachChatUI(app, {
        getSock: () => sockRef?.current ?? null,
        getBotState: () => botStateRef.value,
        store,
        chatStore,
        jidMap,
        log: () => {},
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    let cookie;
    try {
        const loginRes = await fetch(`${base}/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password }),
        });
        const sc = loginRes.headers.get('set-cookie');
        if (!sc) throw new Error(`login failed (${loginRes.status})`);
        cookie = sc.split(';')[0];
    } catch (err) {
        await new Promise((r) => server.close(r));
        chatStore.close();
        if (!dbDir) fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }

    return {
        dir,
        base,
        cookie,
        handle,
        chatStore,
        store,
        jidMap,
        async get(urlPath) {
            const r = await fetch(`${base}${urlPath}`, { headers: { cookie } });
            return r.json();
        },
        async post(urlPath, body = {}) {
            const r = await fetch(`${base}${urlPath}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', cookie },
                body: JSON.stringify(body),
            });
            return { status: r.status, json: await r.json() };
        },
        async cleanup(keepDir = false) {
            await new Promise((r) => server.close(r));
            chatStore.close();
            if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test('handleHistorySync syncs chats without messages, LID->PN names, unread counts, archived, pinned & muted', async (t) => {
    const ME_PN = '2348158109977@s.whatsapp.net';
    const RACHY_PN = '2348011112222@s.whatsapp.net';
    const RACHY_LID = '79000111222333@lid';
    const HOPE_PN = '2348033334444@s.whatsapp.net';
    const ARCH_PN = '2348055556666@s.whatsapp.net';
    const GRP = '120363000000123456@g.us';
    const sockRef = {
        current: {
            user: { id: '2348158109977:12@s.whatsapp.net', name: '@Impeccable01' },
            authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', name: '@Impeccable01' } } },
        },
    };
    const ctx = await startHarness({ sockRef });
    t.after(() => ctx.cleanup());

    const nowSec = Math.floor(Date.now() / 1000);
    const futureMuteSec = nowSec + 7200;

    ctx.handle.handleHistorySync({
        syncType: 0, // INITIAL_BOOTSTRAP
        progress: 100,
        lidPnMappings: [{ lid: RACHY_LID, pn: RACHY_PN }],
        contacts: [
            { id: RACHY_LID, name: 'Rachy' },
            { id: HOPE_PN, notify: 'Hope' },
        ],
        chats: [
            { id: RACHY_LID, conversationTimestamp: nowSec - 60, unreadCount: 5, pinned: nowSec },
            { id: HOPE_PN, conversationTimestamp: nowSec - 120, unreadCount: 0, muteEndTime: futureMuteSec },
            { id: ARCH_PN, name: 'Old Client', conversationTimestamp: nowSec - 3600, archived: true, unreadCount: 2 },
            { id: GRP, name: 'J.X.O Squad', conversationTimestamp: nowSec - 30, unreadCount: 3 },
        ],
        messages: [
            makeMsg({ id: 'M-RACHY-1', jid: RACHY_LID, text: 'See you tonight!', ts: nowSec - 60, pushName: 'Rachy' }),
            makeMsg({ id: 'M-ME-1', jid: ME_PN, text: 'CONNECTED', ts: nowSec - 10, fromMe: true }),
        ],
    });

    const data = await ctx.get('/api/chats?limit=200');
    assert.equal(data.ok, true);
    const byJid = new Map(data.chats.map((c) => [c.jid, c]));

    // 1. LID chat collapsed into canonical PN with real saved name, pinned first, and exact WhatsApp unread count
    assert.equal(byJid.has(RACHY_LID), false, 'LID alias must collapse to canonical PN');
    const rachy = byJid.get(RACHY_PN);
    assert.ok(rachy, 'Rachy chat present');
    assert.equal(rachy.name, 'Rachy');
    assert.equal(rachy.pinned, true);
    assert.equal(rachy.unread, 5);
    assert.equal(rachy.preview, 'See you tonight!');
    assert.equal(data.chats[0].jid, RACHY_PN, 'Pinned chat sorts first');

    // 2. Chat with NO messages in payload still appears with push name & muted flag
    const hope = byJid.get(HOPE_PN);
    assert.ok(hope, 'Message-less chat from INITIAL_BOOTSTRAP is visible');
    assert.equal(hope.name, 'Hope');
    assert.equal(hope.muted, true);
    assert.equal(hope.unread, 0);

    // 3. Archived chat without messages is visible with archived=true & unread=2
    const arch = byJid.get(ARCH_PN);
    assert.ok(arch, 'Archived chat present');
    assert.equal(arch.name, 'Old Client');
    assert.equal(arch.archived, true);
    assert.equal(arch.unread, 2);

    // 4. Group without messages appears with real subject & unread=3
    const grp = byJid.get(GRP);
    assert.ok(grp, 'Group chat present');
    assert.equal(grp.name, 'J.X.O Squad');
    assert.equal(grp.isGroup, true);
    assert.equal(grp.unread, 3);

    // 5. New incoming message increments synced unread (5 -> 6), then opening chat resets to 0
    ctx.handle.logMessage(makeMsg({ id: 'M-RACHY-2', jid: RACHY_PN, text: 'Are you there?', ts: nowSec - 5 }));
    const afterIncoming = (await ctx.get('/api/chats?limit=200')).chats.find((c) => c.jid === RACHY_PN);
    assert.equal(afterIncoming.unread, 6);

    await ctx.get(`/api/messages?jid=${encodeURIComponent(RACHY_PN)}`);
    const afterRead = (await ctx.get('/api/chats?limit=200')).chats.find((c) => c.jid === RACHY_PN);
    assert.equal(afterRead.unread, 0);

    // 6. Own chat keeps "@Impeccable01 (You)" even when socket is temporarily null during reconnect
    const meOnline = byJid.get(ME_PN);
    assert.equal(meOnline.name, '@Impeccable01 (You)');
    sockRef.current = null;
    const meReconnecting = (await ctx.get('/api/chats?limit=200')).chats.find((c) => c.jid === ME_PN);
    assert.equal(meReconnecting.name, '@Impeccable01 (You)');
});

test('bootstrapChats & POST /api/sync hydrate groups, contacts & archived chats on already-paired sessions', async (t) => {
    const GRP1 = '120363000000999111@g.us';
    const GRP2 = '120363000000999222@g.us';
    const ARCH_PN = '2348099998888@s.whatsapp.net';
    const resetVersions = [];
    const syncedCollections = [];

    let handleRef = null;
    const sockRef = {
        current: {
            user: { id: '2348158109977:12@s.whatsapp.net', name: '@Impeccable01' },
            authState: {
                creds: { me: { id: '2348158109977:12@s.whatsapp.net', name: '@Impeccable01' } },
                keys: {
                    async set(data) {
                        if (data['app-state-sync-version']) {
                            resetVersions.push(...Object.keys(data['app-state-sync-version']));
                        }
                    },
                },
            },
            async groupFetchAllParticipating() {
                return {
                    [GRP1]: { id: GRP1, subject: 'Dev Team', creation: 1730000000, participants: [] },
                    [GRP2]: { id: GRP2, subject: 'Family', creation: 1730005000, participants: [] },
                };
            },
            async resyncAppState(cols) {
                syncedCollections.push(...cols);
                if (cols.includes('critical_unblock_low')) {
                    handleRef.handleContacts([{ id: ARCH_PN, name: 'Hifey' }], 'event');
                }
                if (cols.includes('regular_high')) {
                    handleRef.handleChats([{ id: ARCH_PN, archived: true, unreadCount: -1 }], 'chats.update');
                }
            },
        },
    };

    const ctx = await startHarness({ sockRef });
    handleRef = ctx.handle;
    t.after(() => ctx.cleanup());

    const res = await ctx.post('/api/sync', {});
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.groupsSynced, 2);
    assert.ok(resetVersions.includes('critical_unblock_low'), 'resets app-state version to request snapshot');
    assert.ok(syncedCollections.includes('critical_unblock_low'));
    assert.ok(syncedCollections.includes('regular_high'));

    const chats = (await ctx.get('/api/chats?limit=200')).chats;
    const byJid = new Map(chats.map((c) => [c.jid, c]));
    assert.equal(byJid.get(GRP1)?.name, 'Dev Team');
    assert.equal(byJid.get(GRP2)?.name, 'Family');
    assert.equal(byJid.get(ARCH_PN)?.name, 'Hifey');
    assert.equal(byJid.get(ARCH_PN)?.archived, true);
    assert.equal(byJid.get(ARCH_PN)?.unread, 1);
});

test('POST /api/chat/fetch-history calls sock.fetchMessageHistory with oldest indexed anchor', async (t) => {
    const DM = '2348077776666@s.whatsapp.net';
    const calls = [];
    const sockRef = {
        current: {
            user: { id: '2348158109977:12@s.whatsapp.net', name: '@Impeccable01' },
            async fetchMessageHistory(count, key, ts) {
                calls.push({ count, key, ts });
                return 'PDO-REQ-1';
            },
        },
    };
    const ctx = await startHarness({ sockRef });
    t.after(() => ctx.cleanup());

    ctx.handle.logMessage(makeMsg({ id: 'OLD-1', jid: DM, text: 'first', ts: 1700000100 }));
    ctx.handle.logMessage(makeMsg({ id: 'NEW-2', jid: DM, text: 'second', ts: 1700000500 }));

    const res = await ctx.post('/api/chat/fetch-history', { jid: DM, count: 40 });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.requestId, 'PDO-REQ-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].count, 40);
    assert.equal(calls[0].key.id, 'OLD-1');
    assert.equal(calls[0].ts, 1700000100000);
});

test('notifyStatus pushes live SSE status event immediately', async (t) => {
    const botStateRef = { value: 'connecting' };
    const ctx = await startHarness({ botStateRef });
    t.after(() => ctx.cleanup());

    const ac = new AbortController();
    const sseRes = await fetch(`${ctx.base}/api/events`, {
        headers: { cookie: ctx.cookie },
        signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);

    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';

    // Consume initial retry header
    const first = await reader.read();
    buf += dec.decode(first.value, { stream: true });

    botStateRef.value = 'connected';
    ctx.handle.notifyStatus('connected');

    const second = await reader.read();
    buf += dec.decode(second.value, { stream: true });
    ac.abort();

    assert.match(buf, /event:\s*status/);
    assert.match(buf, /"botState":"connected"/);
});

test('synced chat directory, push names & unread counts persist across restarts', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-sync-persist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const DM = '2348066665555@s.whatsapp.net';
    const GRP = '120363000000777888@g.us';

    const ctx1 = await startHarness({ dbDir: dir });
    ctx1.handle.handleHistorySync({
        syncType: 4, // PUSH_NAME
        contacts: [{ id: DM, notify: 'Amaka Push' }],
    });
    ctx1.handle.handleHistorySync({
        syncType: 0, // INITIAL_BOOTSTRAP
        chats: [
            { id: DM, conversationTimestamp: 1735000000, unreadCount: 4 },
            { id: GRP, name: 'Persistent Group', conversationTimestamp: 1735000100, archived: true },
        ],
        messages: [],
    });
    await ctx1.cleanup(true);

    // Cold restart on the same DB directory (empty in-memory store!)
    const ctx2 = await startHarness({ dbDir: dir });
    t.after(() => ctx2.cleanup(true));
    const chats = (await ctx2.get('/api/chats?limit=200')).chats;
    const byJid = new Map(chats.map((c) => [c.jid, c]));

    assert.equal(byJid.get(DM)?.name, 'Amaka Push');
    assert.equal(byJid.get(DM)?.unread, 4);
    assert.equal(byJid.get(GRP)?.name, 'Persistent Group');
    assert.equal(byJid.get(GRP)?.archived, true);
});

test('multi-chunk history sync never inflates unread, counts archived unread chats (not messages), and suppresses blank pinned ghosts', async (t) => {
    const ACTIVE = '2348010101010@s.whatsapp.net';
    const ARCH1 = '2348020202020@s.whatsapp.net';
    const ARCH2 = '2348030303030@s.whatsapp.net';
    const DUP_LID = '79999999999999@lid';
    const GHOST = '2348040404040@s.whatsapp.net';
    const ctx = await startHarness();
    t.after(() => ctx.cleanup());

    const nowSec = Math.floor(Date.now() / 1000);

    // Pre-existing wrong archive flag on ACTIVE (simulating earlier stale snapshot)
    ctx.chatStore.setArchived(ACTIVE, true);

    // Chunk 1: INITIAL_BOOTSTRAP — 2 archived chats with 50 + 44 = 94 unread messages total
    ctx.handle.handleHistorySync({
        syncType: 0,
        chats: [
            { id: ACTIVE, name: 'Active Friend', conversationTimestamp: nowSec - 60, unreadCount: 3, pinned: { toNumber: () => 0 } },
            { id: ARCH1, name: 'Archived Group 1', conversationTimestamp: nowSec - 120, archived: true, unreadCount: 50 },
            { id: ARCH2, name: 'Archived Group 2', conversationTimestamp: nowSec - 180, archived: true, unreadCount: 44 },
            { id: DUP_LID, name: 'Shadow Dup', pnhDuplicateLidThread: true, conversationTimestamp: nowSec - 30, unreadCount: 9 },
        ],
        messages: [
            makeMsg({ id: 'B1', jid: ACTIVE, text: 'hello', ts: nowSec - 100 }),
        ],
    });

    // Chunk 2: RECENT follow-up with newer historical messages and no unreadCount
    ctx.handle.handleHistorySync({
        syncType: 3,
        chats: [{ id: ACTIVE, conversationTimestamp: nowSec - 50 }],
        messages: [
            makeMsg({ id: 'R1', jid: ACTIVE, text: 'recent 1', ts: nowSec - 80 }),
            makeMsg({ id: 'R2', jid: ACTIVE, text: 'recent 2', ts: nowSec - 60 }),
        ],
    });

    // Stale bare pinAction for a deleted/empty chat ("supremes" ghost bug)
    ctx.handle.handleChats([{ id: GHOST, pinned: 1700000000 }], 'chats.update');

    const data = await ctx.get('/api/chats?limit=250');
    const byJid = new Map(data.chats.map((c) => [c.jid, c]));

    // Active chat healed from archived=true -> false, pinned=Long(0) -> false, unread stays exact 3 (NOT 3+2=5!)
    assert.equal(byJid.get(ACTIVE)?.archived, false);
    assert.equal(byJid.get(ACTIVE)?.pinned, false);
    assert.equal(byJid.get(ACTIVE)?.unread, 3);

    // Duplicate LID shadow thread skipped; blank pinned ghost suppressed
    assert.equal(byJid.has(DUP_LID), false);
    assert.equal(byJid.has(GHOST), false);

    // 2 archived unread CHATS (not 94 messages!), 1 active unread chat
    assert.equal(data.archivedUnreadChats, 2);
    assert.equal(data.unreadChats, 1);
});

test('ensureAppStateSynced uses isInitialSync=true on version-0 snapshot and false on incremental sync', async () => {
    const { ensureAppStateSynced } = require('../utils/appState/chatPatch');
    const calls = [];
    const versions = { regular_high: null, regular_low: { version: 7 } };
    const sock = {
        authState: {
            keys: {
                async get(type, ids) {
                    const out = {};
                    for (const id of ids) out[id] = versions[id] || null;
                    return out;
                },
            },
        },
        async resyncAppState(cols, isInitial) {
            calls.push({ cols, isInitial });
        },
    };
    await ensureAppStateSynced(sock, ['regular_high', 'regular_low']);
    assert.deepEqual(calls, [
        { cols: ['regular_high'], isInitial: true },
        { cols: ['regular_low'], isInitial: false },
    ]);
});

test('resolveBrowserProfile keeps consistent Chrome Web identity across restarts (no Android 401 flip) and formats disconnect diagnostics', () => {
    const juneAuth = require('../utils/store/juneAuth');
    const mockBrowsers = {
        macOS: (b) => ['Mac OS', b, '14.4.1'],
        android: (b) => [b, 'Android', ''],
    };

    // Unregistered pairing and registered restarts both stay on Chrome/Web by default
    assert.deepEqual(
        juneAuth.resolveBrowserProfile({ Browsers: mockBrowsers, credsRegistered: false, envProfile: '' }),
        ['Mac OS', 'Chrome', '14.4.1'],
    );
    assert.deepEqual(
        juneAuth.resolveBrowserProfile({ Browsers: mockBrowsers, credsRegistered: true, envProfile: '' }),
        ['Mac OS', 'Chrome', '14.4.1'],
    );
    assert.deepEqual(
        juneAuth.resolveBrowserProfile({ Browsers: mockBrowsers, credsRegistered: true, envProfile: 'web' }),
        ['Mac OS', 'Chrome', '14.4.1'],
    );

    // Explicit opt-in JUNE_BROWSER_PROFILE=android only activates after registration
    assert.deepEqual(
        juneAuth.resolveBrowserProfile({ Browsers: mockBrowsers, credsRegistered: false, envProfile: 'android' }),
        ['Mac OS', 'Chrome', '14.4.1'],
    );
    assert.deepEqual(
        juneAuth.resolveBrowserProfile({ Browsers: mockBrowsers, credsRegistered: true, envProfile: 'android' }),
        ['13', 'Android', ''],
    );

    // Disconnect diagnostics surface CB:failure location & stream:error conflict
    assert.equal(
        juneAuth.formatDisconnectDetail({ data: { reason: '401', location: 'cco' } }),
        ' [reason=401, location=cco]',
    );
    assert.equal(
        juneAuth.formatDisconnectDetail({
            data: {
                tag: 'stream:error',
                attrs: { code: '516' },
                content: [{ tag: 'conflict', attrs: { type: 'device_removed' } }],
            },
        }),
        ' [code=516, conflict=device_removed]',
    );
    assert.equal(juneAuth.formatDisconnectDetail({}), '');
});

test('chat list parity: outgoing ticks, reaction previews, Meta AI richResponse, group leave stubs, @ mentions, invisible names & phantom DM filter', async (t) => {
    const SAMSON = '2348055551111@s.whatsapp.net';
    const WIFEY = '2348055552222@s.whatsapp.net';
    const ISRAEL = '2348055553333@s.whatsapp.net';
    const ZEROW = '2348055554444@s.whatsapp.net';
    const BLANK_NAME = '2348055556666@s.whatsapp.net';
    const PHANTOM_LID = '153133468623014@lid';
    const JXO = '120363999000111222@g.us';
    const META_AI = '13135550002@s.whatsapp.net';
    const ctx = await startHarness();
    t.after(() => ctx.cleanup());

    const nowSec = Math.floor(Date.now() / 1000);

    ctx.handle.handleHistorySync({
        syncType: 4, // PUSH_NAME
        contacts: [
            { id: ZEROW, notify: 'zerow' },
            { id: BLANK_NAME, notify: '\u3164\u2800' }, // invisible Hangul Filler + Braille Blank!
        ],
    });

    ctx.handle.handleHistorySync({
        syncType: 0, // INITIAL_BOOTSTRAP
        chats: [
            { id: SAMSON, name: 'Samson', conversationTimestamp: nowSec - 10, unreadCount: 0 },
            { id: WIFEY, name: 'Wifey', conversationTimestamp: nowSec - 20, unreadCount: 0 },
            { id: JXO, name: 'J.X.O', conversationTimestamp: nowSec - 30, unreadCount: 8, unreadMentionCount: 2 },
            { id: META_AI, conversationTimestamp: nowSec - 40, unreadCount: 0 },
            { id: ISRAEL, name: 'Israel', conversationTimestamp: nowSec - 50, unreadCount: 0 },
            { id: BLANK_NAME, name: '\u3164', conversationTimestamp: nowSec - 60, unreadCount: 0 },
            // Phantom contact-only & raw LID threads with timestamp but 0 messages/preview/unread
            { id: ZEROW, conversationTimestamp: nowSec - 35, unreadCount: 0 },
            { id: PHANTOM_LID, conversationTimestamp: nowSec - 36, unreadCount: 0 },
        ],
        messages: [
            // Outgoing SERVER_ACK (single grey tick)
            {
                key: { id: 'S1', remoteJid: SAMSON, fromMe: true },
                message: { conversation: 'Everywhere kponmo na' },
                messageTimestamp: nowSec - 10,
                status: 2,
            },
            // Outgoing READ sticker (blue double tick + sticker media icon)
            {
                key: { id: 'W1', remoteJid: WIFEY, fromMe: true },
                message: { stickerMessage: { mimetype: 'image/webp' } },
                messageTimestamp: nowSec - 20,
                status: 4,
            },
            // Group photo followed by "~zerow left." stub notification
            {
                key: { id: 'J1', remoteJid: JXO, fromMe: false, participant: SAMSON },
                message: { imageMessage: { caption: 'JUNEX HOSTING', mimetype: 'image/jpeg' } },
                messageTimestamp: nowSec - 35,
            },
            {
                key: { id: 'J2', remoteJid: JXO, fromMe: false },
                message: null,
                messageStubType: 32, // GROUP_PARTICIPANT_LEAVE
                messageStubParameters: [ZEROW],
                messageTimestamp: nowSec - 30,
            },
            // Meta AI outgoing "hi" + richResponseMessage reply
            {
                key: { id: 'M1', remoteJid: META_AI, fromMe: true },
                message: { conversation: 'hi' },
                messageTimestamp: nowSec - 45,
                status: 4,
            },
            {
                key: { id: 'M2', remoteJid: '13135550002@bot', fromMe: false },
                message: {
                    botForwardedMessage: {
                        message: {
                            richResponseMessage: {
                                submessages: [{ messageText: 'Hi! You dey greet me again, abi?' }],
                            },
                        },
                    },
                },
                messageTimestamp: nowSec - 40,
            },
            // Message with embedded ✅ reaction from owner
            {
                key: { id: 'I1', remoteJid: ISRAEL, fromMe: false },
                message: { conversation: '.metaai hi' },
                messageTimestamp: nowSec - 50,
                reactions: [
                    { key: { remoteJid: ISRAEL, fromMe: true, id: 'RX1' }, text: '✅', senderTimestampMs: (nowSec - 48) * 1000 },
                ],
            },
            // Real message on invisible-name contact -> must fall back to phone number, never blank!
            {
                key: { id: 'B1', remoteJid: BLANK_NAME, fromMe: false },
                message: { conversation: 'hello' },
                messageTimestamp: nowSec - 60,
                pushName: '\u3164',
            },
        ],
    });

    const data = await ctx.get('/api/chats?limit=250');
    const byJid = new Map(data.chats.map((c) => [c.jid, c]));

    // 1. Outgoing ticks & sticker media kind
    assert.equal(byJid.get(SAMSON)?.lastFromMe, true);
    assert.equal(byJid.get(SAMSON)?.lastStatus, 2);
    assert.equal(byJid.get(WIFEY)?.lastFromMe, true);
    assert.equal(byJid.get(WIFEY)?.lastStatus, 4);
    assert.equal(byJid.get(WIFEY)?.lastMediaKind, 'sticker');

    // 2. Group leave stub + @ mention badge
    assert.equal(byJid.get(JXO)?.preview, '~zerow left.');
    assert.equal(byJid.get(JXO)?.unreadMentions, 2);
    assert.equal(byJid.get(JXO)?.lastFromMe, false);

    // 3. Meta AI label + richResponseMessage merged across @s.whatsapp.net and @bot
    assert.equal(byJid.get(META_AI)?.name, 'Meta AI');
    assert.equal(byJid.get(META_AI)?.preview, 'Hi! You dey greet me again, abi?');

    // 4. Reaction preview ("You reacted ✅ to: \".metaai hi\"") with no outgoing tick
    assert.equal(byJid.get(ISRAEL)?.preview, 'You reacted ✅ to: ".metaai hi"');
    assert.equal(byJid.get(ISRAEL)?.isReactionPreview, true);
    assert.equal(byJid.get(ISRAEL)?.lastFromMe, false);

    // Removing the reaction restores the original message preview
    ctx.handle.handleReactions([{
        key: { id: 'I1', remoteJid: ISRAEL },
        reaction: { text: '', key: { remoteJid: ISRAEL, fromMe: true } },
    }]);
    const afterUnreact = new Map((await ctx.get('/api/chats?limit=250')).chats.map((c) => [c.jid, c]));
    assert.equal(afterUnreact.get(ISRAEL)?.preview, '.metaai hi');
    assert.equal(afterUnreact.get(ISRAEL)?.isReactionPreview, false);

    // 5. Invisible Unicode name falls back cleanly to phone number; phantom empty DMs suppressed
    assert.equal(byJid.get(BLANK_NAME)?.name, '2348055556666');
    assert.equal(byJid.has(ZEROW), false);
    assert.equal(byJid.has(PHANTOM_LID), false);
});




