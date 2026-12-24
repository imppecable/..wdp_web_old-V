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

async function startHarness({ sockRef, botStateRef = { value: 'connected' }, dbDir, downloadMedia } = {}) {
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
        ...(downloadMedia ? { downloadMedia } : {}),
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
    assert.equal(byJid.get(JXO)?.preview, '~ zerow left.');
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

test('sticker persistence across restart (protobuf Long + Uint8Array + legacy self-heal), reupload/thumbnail fallback, historical ticks, self-chat blue ticks & persisted quotes', async (t) => {
    const { proto } = require('@whiskeysockets/baileys');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-sticker-ticks-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const ME_PN = '2348158109977@s.whatsapp.net';
    const ME_LID = '79887280914666@lid';
    const WIFEY_PN = '2348152643302@s.whatsapp.net';
    const WIFEY_LID = '44556677889900@lid';
    const FRIEND_PN = '2348011122233@s.whatsapp.net';

    const baseSec = 1766525000;
    let reuploadCalls = 0;
    let downloadMode = 'ok';
    const downloadedKeys = [];

    const mockSock = {
        user: { id: `${ME_PN.split('@')[0]}:1@s.whatsapp.net`, lid: `${ME_LID.split('@')[0]}:1@lid`, name: 'impeccable' },
        authState: { creds: { me: { id: ME_PN, lid: ME_LID, name: 'impeccable' } } },
        async sendMessage(jid, payload) {
            return {
                key: { id: `SENT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, remoteJid: jid, fromMe: true },
                message: { conversation: payload.text || '' },
                messageTimestamp: baseSec + 500,
            };
        },
        async updateMediaMessage(msg) {
            reuploadCalls++;
            return {
                ...msg,
                message: {
                    stickerMessage: {
                        ...msg.message.stickerMessage,
                        url: 'https://mmg.whatsapp.net/refreshed-sticker',
                    },
                },
            };
        },
    };

    const fakeDownload = async (content, kind) => {
        downloadedKeys.push({ kind, isBuf: Buffer.isBuffer(content.mediaKey), url: content.url });
        if (downloadMode === 'fail-once' && content.url !== 'https://mmg.whatsapp.net/refreshed-sticker') {
            throw new Error('410 Gone');
        }
        if (downloadMode === 'always-fail') {
            throw new Error('410 Gone');
        }
        return Buffer.from('RIFF....WEBPFAKE');
    };

    // ── Session 1: ingest protobuf LID-canonicalized sticker, quotes, userReceipt & self-chat ──
    const ctx1 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir, downloadMedia: fakeDownload });
    try {
        // Real protobuf WebMessageInfo (Long messageTimestamp + Uint8Array mediaKey) under LID!
        const protoSticker = proto.WebMessageInfo.decode(proto.WebMessageInfo.encode({
            key: { id: 'W_STK', remoteJid: WIFEY_LID, fromMe: true },
            messageTimestamp: baseSec + 300,
            status: proto.WebMessageInfo.Status.READ,
            message: {
                stickerMessage: {
                    url: 'https://mmg.whatsapp.net/original-sticker',
                    mediaKey: Buffer.alloc(32, 9),
                    mimetype: 'image/webp',
                    pngThumbnail: Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex'),
                },
            },
        }).finish());

        // Message whose status is carried only in userReceipt (no top-level status)
        const receiptMsg = proto.WebMessageInfo.decode(proto.WebMessageInfo.encode({
            key: { id: 'F_RCPT', remoteJid: FRIEND_PN, fromMe: true },
            messageTimestamp: baseSec + 100,
            userReceipt: [{ userJid: FRIEND_PN, readTimestamp: baseSec + 105 }],
            message: { conversation: 'read via userReceipt' },
        }).finish());

        ctx1.handle.handleHistorySync({
            syncType: 0,
            progress: 100,
            lidPnMappings: [{ lid: WIFEY_LID, pn: WIFEY_PN }],
            contacts: [{ id: WIFEY_PN, name: 'Wifey' }],
            chats: [
                { id: WIFEY_LID, pnJid: WIFEY_PN, name: 'Wifey', conversationTimestamp: baseSec + 300 },
                { id: ME_PN, name: 'impeccable', conversationTimestamp: baseSec + 200 },
            ],
            messages: [
                // Pre-d9e2f99 style historical outgoing message (no status) followed by Wifey reply
                { key: { id: 'W_1', remoteJid: WIFEY_PN, fromMe: true }, message: { conversation: "You're welcome" }, messageTimestamp: baseSec + 10 },
                { key: { id: 'W_2', remoteJid: WIFEY_PN, fromMe: false }, message: { conversation: 'Alr' }, messageTimestamp: baseSec + 20, pushName: 'Wifey' },
                // Historical quoted reply (non-media, no webchat_raw -> must persist quote in webchat_meta)
                {
                    key: { id: 'W_3', remoteJid: WIFEY_PN, fromMe: true },
                    message: {
                        extendedTextMessage: {
                            text: 'Good night my love',
                            contextInfo: {
                                stanzaId: 'W_2',
                                participant: WIFEY_PN,
                                quotedMessage: { conversation: 'Alr' },
                            },
                        },
                    },
                    messageTimestamp: baseSec + 200,
                },
                protoSticker,
                // Self-chat message with no status
                { key: { id: 'ME_1', remoteJid: ME_PN, fromMe: true }, message: { conversation: 'Note to self' }, messageTimestamp: baseSec + 200 },
                receiptMsg,
            ],
        });

        // Simulate a legacy pre-fix corrupted webchat_raw row (Long { low, high, unsigned } + byte-map mediaKey)
        const legacyByteMap = {};
        for (let i = 0; i < 32; i++) legacyByteMap[String(i)] = (i * 7) & 0xff;
        const legacyRaw = {
            key: { id: 'W_LEGACY_STK', remoteJid: WIFEY_PN, fromMe: true },
            messageTimestamp: { low: baseSec + 250, high: 0, unsigned: true },
            status: 4,
            message: {
                stickerMessage: {
                    url: 'https://mmg.whatsapp.net/legacy-sticker',
                    mediaKey: legacyByteMap,
                    mimetype: 'image/webp',
                },
            },
        };
        ctx1.chatStore.logMessage({
            key: { id: 'W_LEGACY_STK', remoteJid: WIFEY_PN, fromMe: true },
            messageTimestamp: baseSec + 250,
            message: { stickerMessage: { mimetype: 'image/webp' } },
        });
        // Overwrite webchat_raw directly via saveRaw with raw legacy shape (no Buffer/Long prototype)
        ctx1.chatStore.saveRaw(WIFEY_PN, 'W_LEGACY_STK', (baseSec + 250) * 1000, legacyRaw);

        // Also clear webchat_meta.status on W_STK so we prove raw.status is recovered even on pre-d9e2f99 DBs!
        ctx1.chatStore.setMsgMeta(WIFEY_PN, 'W_STK', { status: null });

        // POST /api/send to friend -> SERVER_ACK (2), NOT PENDING (1); self-chat -> READ (4)
        const sendFriend = await ctx1.post('/api/send', { jid: FRIEND_PN, text: 'hello friend' });
        assert.equal(sendFriend.status, 200);
        assert.equal(sendFriend.json.ok, true);
        const friendMsgs = await ctx1.get(`/api/messages?jid=${encodeURIComponent(FRIEND_PN)}`);
        const sentF = friendMsgs.messages.find((m) => m.id === sendFriend.json.id);
        assert.equal(sentF?.status, 2, 'POST /api/send sets SERVER_ACK (2), not PENDING clock (1)');
        assert.equal(friendMsgs.messages.find((m) => m.id === 'F_RCPT')?.status, 4, 'userReceipt.readTimestamp resolves to READ (4)');

        const sendSelf = await ctx1.post('/api/send', { jid: ME_PN, text: 'self note 2' });
        assert.equal(sendSelf.status, 200);
        assert.equal(sendSelf.json.ok, true);
        const selfMsgs = await ctx1.get(`/api/messages?jid=${encodeURIComponent(ME_PN)}`);
        assert.equal(selfMsgs.messages.find((m) => m.id === sendSelf.json.id)?.status, 4, 'self-chat send immediately gets blue READ (4)');
    } finally {
        await ctx1.cleanup(true);
    }

    // ── Session 2: FULL RESTART (empty in-memory store!) ──
    const ctx2 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir, downloadMedia: fakeDownload });
    t.after(() => ctx2.cleanup(true));

    // 1. Chat list ticks after restart: Wifey (recovered from webchat_raw.status!) & self-chat both blue ✓✓ (4)
    const chatsData = await ctx2.get('/api/chats?limit=250');
    const chatByJid = new Map(chatsData.chats.map((c) => [c.jid, c]));
    assert.equal(chatByJid.get(WIFEY_PN)?.lastStatus, 4, 'Wifey chat list recovers READ (4) from webchat_raw after restart');
    assert.equal(chatByJid.get(ME_PN)?.lastStatus, 4, 'Self-chat (You) shows blue READ (4) in chat list');

    // 2. Wifey thread after restart: stickers stay in chronological order at the bottom (NOT ts = 0!)
    const wifeyData = await ctx2.get(`/api/messages?jid=${encodeURIComponent(WIFEY_PN)}`);
    const ids = wifeyData.messages.map((m) => m.id);
    assert.deepEqual(ids, ['W_1', 'W_2', 'W_3', 'W_LEGACY_STK', 'W_STK'], 'protobuf & legacy stickers stay in exact chronological order after restart');

    const byId = new Map(wifeyData.messages.map((m) => [m.id, m]));
    assert.equal(byId.get('W_STK')?.media?.kind, 'sticker');
    assert.equal(byId.get('W_STK')?.ts, (baseSec + 300) * 1000);
    assert.equal(byId.get('W_STK')?.status, 4, 'W_STK recovers blue READ (4) from webchat_raw');
    assert.equal(byId.get('W_LEGACY_STK')?.ts, (baseSec + 250) * 1000);
    assert.equal(byId.get('W_1')?.status, 4, 'earlier outgoing DM message inferred as READ (4)');
    assert.equal(byId.get('W_3')?.status, 4, 'outgoing DM message before READ sticker inferred as READ (4)');
    assert.equal(byId.get('W_3')?.quoted?.id, 'W_2', 'quoted reply persists across restart');
    assert.equal(byId.get('W_3')?.quoted?.text, 'Alr');
    assert.equal(byId.get('W_3')?.quoted?.pushName, 'Wifey');

    // 3. Pagination (?before=...) hydrates webchat_meta (quotes & ticks, not empty {})
    const olderPage = await ctx2.get(`/api/messages?jid=${encodeURIComponent(WIFEY_PN)}&before=${(baseSec + 250) * 1000}`);
    const olderW3 = olderPage.messages.find((m) => m.id === 'W_3');
    assert.equal(olderW3?.quoted?.id, 'W_2', 'before= pagination hydrates persisted quoted reply');

    // 4. GET /api/media serves both the new sticker AND the self-healed legacy byte-map sticker
    const rStk = await fetch(`${ctx2.base}/api/media?jid=${encodeURIComponent(WIFEY_PN)}&id=W_STK`, { headers: { cookie: ctx2.cookie } });
    assert.equal(rStk.status, 200);
    assert.equal(rStk.headers.get('content-type'), 'image/webp');

    const rLegacy = await fetch(`${ctx2.base}/api/media?jid=${encodeURIComponent(WIFEY_PN)}&id=W_LEGACY_STK`, { headers: { cookie: ctx2.cookie } });
    assert.equal(rLegacy.status, 200);
    assert.equal(downloadedKeys.at(-1)?.isBuf, true, 'legacy plain-object byte-map mediaKey is self-healed back into a Buffer');

    // 5. Expired CDN -> updateMediaMessage reupload succeeds; when reupload also fails -> pngThumbnail fallback serves PNG
    const ctx3 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir, downloadMedia: fakeDownload });
    t.after(() => ctx3.cleanup(true));
    downloadMode = 'fail-once';
    const rReup = await fetch(`${ctx3.base}/api/media?jid=${encodeURIComponent(WIFEY_PN)}&id=W_STK`, { headers: { cookie: ctx3.cookie } });
    assert.equal(rReup.status, 200, 'expired sticker retries via sock.updateMediaMessage');
    assert.equal(reuploadCalls, 1);

    const ctx4 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir, downloadMedia: fakeDownload });
    t.after(() => ctx4.cleanup(true));
    downloadMode = 'always-fail';
    const rThumb = await fetch(`${ctx4.base}/api/media?jid=${encodeURIComponent(WIFEY_PN)}&id=W_STK`, { headers: { cookie: ctx4.cookie } });
    assert.equal(rThumb.status, 200, 'falls back to embedded pngThumbnail when CDN and reupload fail');
    assert.equal(rThumb.headers.get('content-type'), 'image/png');
});

test('view-once messages (<unavailable type=view_once>, wrapped & opened), saved contact name over pushName in quotes, and centered group system pills', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-vo-sys-quote-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const ME_PN = '2348158109977@s.whatsapp.net';
    const TOSIN_PN = '2347055334594@s.whatsapp.net';
    const JXO_GRP = '120363099988877766@g.us';
    const MEMBER_A = '2348099991111@s.whatsapp.net';
    const baseSec = 1766560000;

    const mockSock = {
        user: { id: `${ME_PN.split('@')[0]}:1@s.whatsapp.net`, name: 'impeccable' },
        authState: { creds: { me: { id: ME_PN, name: 'impeccable' } } },
        async sendMessage(jid, payload) {
            return {
                key: { id: 'WEB_REPLY_1', remoteJid: jid, fromMe: true },
                message: { conversation: payload.text || '' },
                messageTimestamp: baseSec + 100,
            };
        },
    };

    const ctx1 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        // Save "Brother Tosin" in address book (saved: true) while his WA pushName is "HORLAR WEALTH GADGET"
        ctx1.handle.handleContacts([{ id: TOSIN_PN, name: 'Brother Tosin', notify: 'HORLAR WEALTH GADGET' }]);

        const incomingNormal = {
            key: { id: 'T_TXT', remoteJid: TOSIN_PN, fromMe: false },
            message: { conversation: 'Brother' },
            messageTimestamp: baseSec + 10,
            pushName: 'HORLAR WEALTH GADGET',
        };
        ctx1.store.storeMessage(TOSIN_PN, incomingNormal);
        ctx1.handle.logMessage(incomingNormal);

        // Reply from WebChat (POST /api/send) -> must show saved contact "Brother Tosin", NOT "HORLAR WEALTH GADGET"!
        const sendRes = await ctx1.post('/api/send', {
            jid: TOSIN_PN,
            text: 'Good morning',
            quotedMsgId: 'T_TXT',
        });
        assert.equal(sendRes.status, 200);

        // 1a. Live <unavailable type="view_once"> from WhatsApp Web (msg.key.isViewOnce === true, no msg.message)
        ctx1.handle.logMessage({
            key: { id: 'T_VO_LIVE', remoteJid: TOSIN_PN, fromMe: false, isViewOnce: true },
            messageTimestamp: baseSec + 120,
            pushName: 'HORLAR WEALTH GADGET',
        });

        // Reaction ❤️ to that view-once message
        ctx1.handle.handleReactions([{
            key: { id: 'T_VO_LIVE', remoteJid: TOSIN_PN, fromMe: false },
            reaction: { key: { id: 'RX_VO', remoteJid: TOSIN_PN, fromMe: true }, text: '❤️' },
        }]);

        // Reply from main WhatsApp quoting the View-Once photo
        ctx1.handle.logMessage({
            key: { id: 'T_REPLY_VO', remoteJid: TOSIN_PN, fromMe: true },
            message: {
                extendedTextMessage: {
                    text: 'Journey Mercy',
                    contextInfo: {
                        stanzaId: 'T_VO_LIVE',
                        participant: TOSIN_PN,
                        quotedMessage: {
                            viewOnceMessageV2: {
                                message: { imageMessage: { viewOnce: true, mimetype: 'image/jpeg' } },
                            },
                        },
                    },
                },
            },
            messageTimestamp: baseSec + 150,
            status: 3,
        });

        // 1b. Wrapped viewOnceMessageV2 WITH downloadable media (unopened, canView=true)
        ctx1.handle.logMessage({
            key: { id: 'T_VO_DL', remoteJid: TOSIN_PN, fromMe: false },
            message: {
                viewOnceMessageV2: {
                    message: {
                        imageMessage: {
                            viewOnce: true,
                            mimetype: 'image/jpeg',
                            url: 'https://mmg.whatsapp.net/vo-photo',
                            mediaKey: Buffer.alloc(32, 3),
                        },
                    },
                },
            },
            messageTimestamp: baseSec + 160,
            pushName: 'HORLAR WEALTH GADGET',
        });

        // 1c. Wrapped viewOnceMessageV2 already stripped/opened (no url/directPath/mediaKey -> opened=true)
        ctx1.handle.logMessage({
            key: { id: 'T_VO_STRIPPED', remoteJid: TOSIN_PN, fromMe: false },
            message: {
                viewOnceMessageV2: {
                    message: { imageMessage: { viewOnce: true, mimetype: 'image/jpeg' } },
                },
            },
            messageTimestamp: baseSec + 170,
            pushName: 'HORLAR WEALTH GADGET',
        });

        // Check before opening: T_VO_LIVE learned kind='image' from the reply quote and is unopened!
        let tosin = await ctx1.get(`/api/messages?jid=${encodeURIComponent(TOSIN_PN)}`);
        let byId = new Map(tosin.messages.map((m) => [m.id, m]));
        assert.equal(byId.get('T_TXT')?.pushName, 'Brother Tosin', 'saved contact name overrides raw pushName on incoming DM');
        assert.equal(byId.get('WEB_REPLY_1')?.quoted?.pushName, 'Brother Tosin', 'WebChat reply quote shows saved contact name, not pushName');
        assert.equal(byId.get('T_VO_LIVE')?.viewOnce?.kind, 'image', 'live view-once learns media kind from quoting reply');
        assert.equal(byId.get('T_VO_LIVE')?.viewOnce?.opened, false);
        assert.equal(byId.get('T_VO_LIVE')?.reactions?.[0]?.emoji, '❤️');
        assert.equal(byId.get('T_REPLY_VO')?.quoted?.viewOnce, true, 'quote card flags quoted view-once');
        assert.equal(byId.get('T_REPLY_VO')?.quoted?.pushName, 'Brother Tosin');
        assert.equal(byId.get('T_VO_DL')?.viewOnce?.canView, true);
        assert.equal(byId.get('T_VO_DL')?.media?.kind, 'image');
        assert.equal(byId.get('T_VO_STRIPPED')?.viewOnce?.opened, true);
        assert.equal(byId.get('T_VO_STRIPPED')?.media, null);

        // User opens T_VO_LIVE on their phone -> incoming played-self receipt flips it to Opened!
        ctx1.handle.handleReceiptUpdate([{
            key: { id: 'T_VO_LIVE', remoteJid: TOSIN_PN, fromMe: false },
            receipt: { type: 'played-self' },
        }]);
        tosin = await ctx1.get(`/api/messages?jid=${encodeURIComponent(TOSIN_PN)}`);
        byId = new Map(tosin.messages.map((m) => [m.id, m]));
        assert.equal(byId.get('T_VO_LIVE')?.viewOnce?.opened, true, 'played-self receipt flips incoming view-once to Opened');

        // 2. Group system stubs: live stub + multi-line Unicode legacy SQLite stub row
        ctx1.handle.handleHistorySync({
            syncType: 0,
            progress: 100,
            chats: [{ id: JXO_GRP, name: 'J.X.O', conversationTimestamp: baseSec + 300 }],
            contacts: [{ id: MEMBER_A, notify: 'mwashilindiobedi' }],
            messages: [
                {
                    key: { id: 'G_NORM', remoteJid: JXO_GRP, fromMe: false, participant: MEMBER_A },
                    message: { conversation: 'Deploy today!' },
                    messageTimestamp: baseSec + 200,
                    pushName: 'mwashilindiobedi',
                },
                {
                    key: { id: 'G_LEFT_1', remoteJid: JXO_GRP, fromMe: false },
                    message: null,
                    messageStubType: 32,
                    messageStubParameters: [MEMBER_A],
                    messageTimestamp: baseSec + 210,
                },
            ],
        });
        // Simulate pre-existing legacy SQLite row without webchat_meta.system (multi-line fancy Unicode name!)
        ctx1.chatStore.logMessage({
            key: { id: 'G_LEFT_LEGACY', remoteJid: JXO_GRP, fromMe: false },
            message: { conversation: '~"\n█▀█▀█ left.' },
            messageTimestamp: baseSec + 220,
        });
    } finally {
        await ctx1.cleanup(true);
    }

    // ── Full restart verification (empty memory store!) ──
    const ctx2 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx2.cleanup(true));

    const tosin2 = await ctx2.get(`/api/messages?jid=${encodeURIComponent(TOSIN_PN)}`);
    const byId2 = new Map(tosin2.messages.map((m) => [m.id, m]));
    assert.equal(byId2.get('WEB_REPLY_1')?.quoted?.pushName, 'Brother Tosin', 'saved contact quote name persists across restart');
    assert.equal(byId2.get('T_VO_LIVE')?.viewOnce?.opened, true, 'opened view-once state persists across restart');
    assert.equal(byId2.get('T_VO_LIVE')?.reactions?.[0]?.emoji, '❤️');
    assert.equal(byId2.get('T_REPLY_VO')?.quoted?.viewOnce, true, 'quoted view-once badge persists across restart');

    const jxo2 = await ctx2.get(`/api/messages?jid=${encodeURIComponent(JXO_GRP)}`);
    const gById = new Map(jxo2.messages.map((m) => [m.id, m]));
    assert.equal(gById.get('G_NORM')?.system, false, 'normal group messages stay regular bubbles');
    assert.equal(gById.get('G_LEFT_1')?.system, true, 'group leave stub renders as centered system pill');
    assert.equal(gById.get('G_LEFT_1')?.text, '~ mwashilindiobedi left.');
    assert.equal(gById.get('G_LEFT_LEGACY')?.system, true, 'legacy multi-line Unicode leave row auto-detected as centered system pill');
});

test('Blocked contacts parity (person vs business, blocklist bootstrap, unblock API, send guard, 30-day raw sticker retention & status reply quotes)', async (t) => {
    const { quotedFromContext, formatStubText } = require('../utils/webChatText');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-blocked-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const PERSON_PN = '2348011122233@s.whatsapp.net';
    const PERSON_LID = '14711122233344@lid';
    const BIZ_PN = '2348044455566@s.whatsapp.net';
    const blockCalls = [];
    const modifyCalls = [];

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
        signalRepository: {
            lidMapping: {
                async getPNForLID(lid) { return lid === PERSON_LID ? '2348011122233:0@s.whatsapp.net' : null; },
            },
        },
        async fetchBlocklist() { return [PERSON_LID, BIZ_PN]; },
        async updateBlockStatus(jid, action) { blockCalls.push({ jid, action }); },
        async chatModify(mod, jid) { modifyCalls.push({ mod, jid }); },
        async sendMessage() { return { key: { id: 'SHOULD_NOT_SEND', fromMe: true } }; },
    };

    const baseSec = Math.floor((Date.now() - 5 * 24 * 60 * 60 * 1000) / 1000);
    const ctx1 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });

    try {
        ctx1.handle.handleContacts([
            { id: PERSON_PN, name: 'Glory (Sam)', lid: PERSON_LID },
            { id: BIZ_PN, verifiedName: 'TSUNAMI WSV' },
        ], 'sync');

        ctx1.handle.handleHistorySync({
            syncType: 0,
            progress: 100,
            chats: [
                { id: PERSON_PN, conversationTimestamp: baseSec + 10 },
                { id: BIZ_PN, conversationTimestamp: baseSec + 20 },
            ],
            contacts: [],
            messages: [
                {
                    key: { id: 'OLD_STICKER_1', remoteJid: PERSON_PN, fromMe: false },
                    message: { stickerMessage: { mimetype: 'image/webp', url: 'https://mmg.whatsapp.net/s1' } },
                    messageTimestamp: baseSec,
                },
                {
                    key: { id: 'STATUS_REPLY_1', remoteJid: PERSON_PN, fromMe: true },
                    message: {
                        extendedTextMessage: {
                            text: 'Send me this',
                            contextInfo: {
                                stanzaId: 'ST_99',
                                participant: PERSON_PN,
                                remoteJid: 'status@broadcast',
                                quotedMessage: { imageMessage: { caption: 'My status' } },
                            },
                        },
                    },
                    messageTimestamp: baseSec + 10,
                },
                {
                    key: { id: 'BIZ_MSG_1', remoteJid: BIZ_PN, fromMe: false },
                    message: { conversation: 'Promo offer' },
                    messageTimestamp: baseSec + 20,
                },
            ],
        });

        // Also store an expired 3-day-old status raw row so restart prune() verifies only status@broadcast prunes at 2 days
        ctx1.chatStore.saveRaw('status@broadcast', 'OLD_STATUS_RAW', Date.now() - 3 * 24 * 60 * 60 * 1000, {
            key: { id: 'OLD_STATUS_RAW', remoteJid: 'status@broadcast' },
            message: { imageMessage: { mimetype: 'image/jpeg' } },
        });

        // Bootstrap fetches blocklist and resolves LID -> PN automatically
        await ctx1.handle.bootstrapChats(mockSock);

        const chats1 = await ctx1.get('/api/chats');
        const byJid1 = new Map(chats1.chats.map((c) => [c.jid, c]));
        assert.equal(byJid1.get(PERSON_PN)?.blocked, true);
        assert.equal(byJid1.get(PERSON_PN)?.isBusiness, false);
        assert.equal(byJid1.get(PERSON_PN)?.preview, 'You blocked this person');
        assert.equal(byJid1.get(PERSON_PN)?.lastFromMe, false);
        assert.equal(byJid1.get(PERSON_PN)?.lastMediaKind, null);

        assert.equal(byJid1.get(BIZ_PN)?.blocked, true);
        assert.equal(byJid1.get(BIZ_PN)?.isBusiness, true);
        assert.equal(byJid1.get(BIZ_PN)?.preview, 'You blocked this business');

        const msgs1 = await ctx1.get(`/api/messages?jid=${encodeURIComponent(PERSON_PN)}`);
        assert.equal(msgs1.blocked, true);
        assert.equal(msgs1.isBusiness, false);
        const sr = msgs1.messages.find((m) => m.id === 'STATUS_REPLY_1');
        assert.equal(sr?.quoted?.statusReply, true, 'status reply quotes carry statusReply flag for "Name • Status" header');
        assert.equal(sr?.quoted?.pushName, 'Glory (Sam)');

        // Sending while blocked is rejected with 403
        const blockedSend = await ctx1.post('/api/send', { jid: PERSON_PN, text: 'hello?' });
        assert.equal(blockedSend.status, 403);
        assert.equal(blockedSend.json.ok, false);
        assert.match(blockedSend.json.error, /blocked/i);

        // Unblocking via API calls updateBlockStatus and restores real chat preview
        const unblockRes = await ctx1.post('/api/chat/block', { jid: PERSON_PN, blocked: false });
        assert.equal(unblockRes.status, 200);
        assert.equal(unblockRes.json.ok, true);
        assert.equal(unblockRes.json.blocked, false);
        assert.equal(blockCalls.length, 1);
        assert.equal(blockCalls[0].action, 'unblock');
        assert.equal(blockCalls[0].jid, PERSON_LID, 'unblock prefers linked LID to avoid PN lookup');

        const chatsAfter = await ctx1.get('/api/chats');
        const personAfter = chatsAfter.chats.find((c) => c.jid === PERSON_PN);
        assert.equal(personAfter?.blocked, false);
        assert.equal(personAfter?.preview, 'Send me this');
    } finally {
        await ctx1.cleanup(true);
    }

    // Verify blocklist, business flags & 30-day raw sticker retention survive full restart + prune()!
    const ctx2 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx2.cleanup(true));
    ctx2.chatStore.prune();
    assert.ok(ctx2.chatStore.getRaw(PERSON_PN, 'OLD_STICKER_1'), '5-day-old chat sticker raw row survives prune (30-day retention)');
    assert.equal(ctx2.chatStore.getRaw('status@broadcast', 'OLD_STATUS_RAW'), null, '3-day-old status@broadcast raw row is pruned at 2 days');
    const chats2 = await ctx2.get('/api/chats');
    const bizAfterRestart = chats2.chats.find((c) => c.jid === BIZ_PN);
    assert.equal(bizAfterRestart?.blocked, true, 'blocked flag persists across restart');
    assert.equal(bizAfterRestart?.isBusiness, true, 'business flag persists across restart');
    assert.equal(bizAfterRestart?.preview, 'You blocked this business');

    // Deleting a blocked chat syncs deleteChatAction via chatModify, removes it from chat list, and keeps blocked flag intact
    const delRes = await ctx2.post('/api/chat/delete', { jid: BIZ_PN });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.ok, true);
    assert.equal(modifyCalls.length, 1);
    assert.equal(modifyCalls[0].jid, BIZ_PN);
    assert.equal(modifyCalls[0].mod.delete, true);
    assert.equal(modifyCalls[0].mod.lastMessages?.[0]?.key?.id, 'BIZ_MSG_1');
    const chatsAfterDel = await ctx2.get('/api/chats');
    assert.equal(chatsAfterDel.chats.find((c) => c.jid === BIZ_PN), undefined, 'deleted chat removed from chat list');
    assert.equal(ctx2.chatStore.getFlag(BIZ_PN, 'blocked'), true, 'deleting chat does not unblock the contact');

    // Verify UI markup: no top header block button, bottom bar has both Delete chat & Unblock
    const html = fs.readFileSync(path.join(__dirname, '..', 'utils', 'webchat', 'public', 'index.html'), 'utf8');
    assert.equal(html.includes('id="head-block"'), false, 'top header must not contain block/unblock toggle');
    assert.equal(html.includes('id="blocked-delete-btn"'), true, 'blocked bar contains Delete chat button');
    assert.equal(html.includes('id="blocked-unblock-btn"'), true, 'blocked bar contains Unblock button');

    // Verify stub formatting & quotedFromContext directly
    assert.equal(formatStubText({ messageStubType: 144, messageStubParameters: ['2348099999999@s.whatsapp.net'] }, () => ({ name: 'Alex', isPush: true })), '~ Alex requested to join.');
    assert.equal(formatStubText({ messageStubType: 122, messageStubParameters: ['block'] }), 'You blocked this contact');
    assert.equal(formatStubText({ messageStubType: 122, messageStubParameters: ['unblock'] }), 'You unblocked this contact');
    const qNormal = quotedFromContext({
        extendedTextMessage: {
            contextInfo: { stanzaId: 'M1', participant: PERSON_PN, quotedMessage: { conversation: 'hi' } },
        },
    });
    assert.equal(qNormal.statusReply, undefined);
});

test('Group chat list sender prefix (~ Silent Wolf vs saved contact) and unread count preservation across live chats.update deltas & restarts', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-group-unread-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const GROUP_JID = '120363999000111222@g.us';
    const WOLF_PN = '2348099911122@s.whatsapp.net';
    const SAVED_PN = '2348088877766@s.whatsapp.net';
    const baseSec = Math.floor(Date.now() / 1000) - 3600;

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
    };

    const ctx1 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        ctx1.handle.handleContacts([
            { id: SAVED_PN, name: 'Brother Tosin' },
        ], 'sync');

        // 1. Initial bootstrap: June Hosting is archived with 103 unread messages
        ctx1.handle.handleHistorySync({
            syncType: 0,
            progress: 100,
            chats: [{
                id: GROUP_JID,
                name: 'June Hosting',
                archived: true,
                unreadCount: 103,
                conversationTimestamp: baseSec,
            }],
            contacts: [],
            messages: [{
                key: { id: 'HIST_1', remoteJid: GROUP_JID, fromMe: false, participant: WOLF_PN },
                message: { conversation: 'Older message' },
                messageTimestamp: baseSec,
                pushName: 'Silent Wolf',
            }],
        });

        // 2. Live incoming photo arrives + Baileys processMessage emits chats.update with delta unreadCount: 1
        const liveMsg1 = {
            key: { id: 'LIVE_WOLF_1', remoteJid: GROUP_JID, fromMe: false, participant: WOLF_PN },
            message: { imageMessage: { caption: 'Deploy Your Bots with nodeX', mimetype: 'image/jpeg' } },
            messageTimestamp: baseSec + 60,
            pushName: 'Silent Wolf',
        };
        ctx1.store.messages.set(GROUP_JID, new Map([[liveMsg1.key.id, liveMsg1]]));
        ctx1.handle.logMessage(liveMsg1);
        ctx1.handle.handleChats([{ id: GROUP_JID, unreadCount: 1, conversationTimestamp: baseSec + 60 }], 'chats.update');

        const chats1 = await ctx1.get('/api/chats');
        const g1 = chats1.chats.find((c) => c.jid === GROUP_JID);
        assert.equal(g1?.unread, 104, 'chats.update unreadCount:1 delta must NOT wipe 103 baseline (103 + 1 = 104)');
        assert.equal(g1?.archived, true);
        assert.equal(g1?.lastSender, '~ Silent Wolf', 'unsaved group sender renders with "~ " prefix');
        assert.equal(g1?.lastMediaKind, 'image');
        assert.match(g1?.preview || '', /Deploy Your Bots with nodeX/);
    } finally {
        await ctx1.cleanup(true);
    }

    // 3. Restart (empty memory store!): verify 104 & "~ Silent Wolf" persist, then receive saved-contact msg -> 105 & "Brother Tosin"
    const ctx2 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx2.cleanup(true));

    const chatsRestart = await ctx2.get('/api/chats');
    const gRestart = chatsRestart.chats.find((c) => c.jid === GROUP_JID);
    assert.equal(gRestart?.unread, 104, '104 unread persists across restart');
    assert.equal(gRestart?.lastSender, '~ Silent Wolf', 'group sender persists across restart');

    const liveMsg2 = {
        key: { id: 'LIVE_SAVED_2', remoteJid: GROUP_JID, fromMe: false, participant: SAVED_PN },
        message: { conversation: 'Ready for deploy' },
        messageTimestamp: baseSec + 120,
        pushName: 'Tosin Push',
    };
    ctx2.store.messages.set(GROUP_JID, new Map([[liveMsg2.key.id, liveMsg2]]));
    ctx2.handle.logMessage(liveMsg2);
    ctx2.handle.handleChats([{ id: GROUP_JID, unreadCount: 1, conversationTimestamp: baseSec + 120 }], 'chats.update');

    const chats2 = await ctx2.get('/api/chats');
    const g2 = chats2.chats.find((c) => c.jid === GROUP_JID);
    assert.equal(g2?.unread, 105, 'pre-restart SQLite unread + post-restart live unread + 103 baseline = 105');
    assert.equal(g2?.lastSender, 'Brother Tosin', 'saved contact uses saved name without "~" prefix');

    // 4. Group system stub must NOT attach a sender prefix
    const stubMsg = {
        key: { id: 'STUB_LEFT_3', remoteJid: GROUP_JID, fromMe: false },
        message: null,
        messageStubType: 32,
        messageStubParameters: [WOLF_PN],
        messageTimestamp: baseSec + 180,
    };
    ctx2.store.messages.get(GROUP_JID).set(stubMsg.key.id, stubMsg);
    ctx2.handle.logMessage(stubMsg);
    const chats3 = await ctx2.get('/api/chats');
    assert.equal(chats3.chats.find((c) => c.jid === GROUP_JID)?.lastSender, null, 'system stub never gets a sender prefix');

    // 5. Outgoing message must NOT attach a sender prefix
    const outMsg = {
        key: { id: 'OUT_4', remoteJid: GROUP_JID, fromMe: true },
        message: { conversation: 'On it' },
        messageTimestamp: baseSec + 240,
    };
    ctx2.store.messages.get(GROUP_JID).set(outMsg.key.id, outMsg);
    ctx2.handle.logMessage(outMsg);
    const chats4 = await ctx2.get('/api/chats');
    assert.equal(chats4.chats.find((c) => c.jid === GROUP_JID)?.lastSender, null, 'outgoing message never gets a sender prefix');
});

test('Archived parity: group status mentions, suspended groups (history + w:g2 probe), getBusinessProfile on blocked business, +phone join request & active status ring', async (t) => {
    const { formatStubText, messageText, mediaKindOf } = require('../utils/webChatText');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-archive-parity-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const NURSES_GRP = '120363111222333444@g.us';
    const SUSPENDED_GRP = '120363555666777888@g.us';
    const MIMI_PN = '2348077766655@s.whatsapp.net';
    const BIZ_PN = '2348055544433@s.whatsapp.net';
    const STATUS_PN = '2348033322211@s.whatsapp.net';
    const baseSec = Math.floor(Date.now() / 1000) - 600;

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
        async groupFetchAllParticipating() {
            return { [NURSES_GRP]: { id: NURSES_GRP, subject: 'IUTH 200l Nurses 2025/2026', participants: [] } };
        },
        async fetchBlocklist() { return [BIZ_PN]; },
        async getBusinessProfile(jid) {
            return jid === BIZ_PN ? { wid: BIZ_PN, description: 'TSUNAMI WSV Shop', category: 'Shopping' } : null;
        },
        async query(iq) {
            if (iq?.attrs?.to === SUSPENDED_GRP) {
                return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'group', attrs: { id: SUSPENDED_GRP }, content: [{ tag: 'suspended', attrs: {} }] }] };
            }
            return { tag: 'iq', attrs: { type: 'result' }, content: [] };
        },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx.cleanup(true));

    // Seed archived chats (TSUNAMI WSV has NO verifiedName yet; J.X.O² has blank preview & is missing from participating)
    ctx.handle.handleHistorySync({
        syncType: 0,
        progress: 100,
        chats: [
            { id: NURSES_GRP, name: 'IUTH 200l Nurses 2025/2026', archived: true, conversationTimestamp: baseSec + 30 },
            { id: SUSPENDED_GRP, name: 'J.X.O²', archived: true, conversationTimestamp: baseSec + 20 },
            { id: BIZ_PN, name: 'TSUNAMI WSV', archived: true, conversationTimestamp: baseSec + 10 },
            { id: STATUS_PN, name: 'ANOITING 🕯️ luth', archived: true, conversationTimestamp: baseSec + 5 },
        ],
        contacts: [],
        messages: [
            {
                key: { id: 'GSM_1', remoteJid: NURSES_GRP, fromMe: false, participant: MIMI_PN },
                message: {
                    groupStatusMentionMessage: {
                        message: { protocolMessage: { key: { remoteJid: 'status@broadcast', id: 'ST_1' }, type: 25 } },
                    },
                },
                messageTimestamp: baseSec + 30,
                pushName: 'Mimi',
            },
            {
                key: { id: 'BIZ_TXT', remoteJid: BIZ_PN, fromMe: false },
                message: { conversation: 'Hi from shop' },
                messageTimestamp: baseSec + 10,
            },
            {
                key: { id: 'ANO_TXT', remoteJid: STATUS_PN, fromMe: true },
                message: { stickerMessage: { mimetype: 'image/webp' } },
                messageTimestamp: baseSec + 5,
            },
            {
                key: { id: 'ANO_STATUS_1', remoteJid: 'status@broadcast', fromMe: false, participant: STATUS_PN },
                message: { imageMessage: { caption: 'Morning!', mimetype: 'image/jpeg' } },
                messageTimestamp: baseSec + 40,
                pushName: 'Anointing',
            },
        ],
    });

    await ctx.handle.bootstrapChats(mockSock);

    const chatsRes = await ctx.get('/api/chats');
    const byJid = new Map(chatsRes.chats.map((c) => [c.jid, c]));

    // 1. Group status mention renders cleanly (never "Unsupported message")
    const nurses = byJid.get(NURSES_GRP);
    assert.equal(nurses?.lastSender, '~ Mimi');
    assert.equal(nurses?.lastMediaKind, 'statusMention');
    assert.equal(nurses?.preview, '◎ @ This group was mentioned in a status');

    // 2. Suspended group detected via w:g2 probe on already-paired session & blocks sending
    const jxo = byJid.get(SUSPENDED_GRP);
    assert.equal(jxo?.suspended, true);
    assert.equal(jxo?.preview, 'This group is suspended');
    const jxoMsgs = await ctx.get(`/api/messages?jid=${encodeURIComponent(SUSPENDED_GRP)}`);
    assert.equal(jxoMsgs.suspended, true);
    const sendSusp = await ctx.post('/api/send', { jid: SUSPENDED_GRP, text: 'hello' });
    assert.equal(sendSusp.status, 403);

    // 3. Blocked business account detected via getBusinessProfile even without verifiedName
    const biz = byJid.get(BIZ_PN);
    assert.equal(biz?.blocked, true);
    assert.equal(biz?.isBusiness, true);
    assert.equal(biz?.preview, 'You blocked this business');

    // 4. Active 24h status poster gets hasStatus=true for green avatar ring
    assert.equal(byJid.get(STATUS_PN)?.hasStatus, true, 'contact with active 24h status gets green ring');
    assert.equal(byJid.get(BIZ_PN)?.hasStatus, false, 'blocked contact does not show status ring');

    // 5. Join-request phone fallback includes leading "+" & 1:1 statusMentionMessage formats cleanly
    assert.equal(
        formatStubText({ messageStubType: 144, messageStubParameters: ['27612382466@s.whatsapp.net'] }),
        '+27612382466 requested to join.'
    );
    const dmMention = {
        key: { id: 'DM_SM', remoteJid: STATUS_PN, fromMe: false },
        message: { statusMentionMessage: { message: { protocolMessage: { type: 25 } } } },
    };
    assert.equal(messageText(dmMention), '◎ @ Mentioned you in a status');
    assert.equal(mediaKindOf(dmMention), 'statusMention');
});

test('Group chat parity: announce subtitle, pending join requests banner/approve/reject, forwarded channel card & legacy stub normalization', async (t) => {
    const { formatStubText, normalizeStubNoticeText, forwardedNewsletterOf, isForwardedMsg } = require('../utils/webChatText');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-group-parity-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const GROUP_JID = '120363099988877766@g.us';
    const CHAN_JID = '120363405182019728@newsletter';
    const REQ1_PN = '27612382466@s.whatsapp.net';
    const REQ2_LID = '155500011122233@lid';
    const REQ2_PN = '254712345678@s.whatsapp.net';
    const ME_PN = '2348158109977@s.whatsapp.net';

    let pendingList = [
        { jid: REQ1_PN, request_method: 'invite_link', request_time: String(Math.floor(Date.now() / 1000) - 120) },
        { jid: REQ2_LID, phone_number: REQ2_PN, request_method: 'non_admin_add', request_time: String(Math.floor(Date.now() / 1000) - 60) },
    ];
    const updateCalls = [];

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
        async groupMetadata(jid) {
            if (jid === GROUP_JID) {
                return {
                    id: GROUP_JID,
                    subject: 'June Hosting',
                    announce: true,
                    participants: [
                        { id: ME_PN, admin: 'admin' },
                        { id: '2348011112222@s.whatsapp.net', admin: null },
                    ],
                };
            }
            return null;
        },
        async groupRequestParticipantsList(jid) {
            return jid === GROUP_JID ? pendingList.slice() : [];
        },
        async groupRequestParticipantsUpdate(jid, participants, action) {
            updateCalls.push({ jid, participants, action });
            const target = participants[0];
            // Simulate a build that rejects PN for REQ2 and accepts its LID altJid
            if (target === REQ2_PN) return [{ jid: target, status: '404' }];
            pendingList = pendingList.filter((r) => r.jid !== target && r.phone_number !== target);
            return [{ jid: target, status: '200' }];
        },
        async newsletterMetadata(_type, jid) {
            if (jid === CHAN_JID) return { name: 'nodeX Updates' };
            return null;
        },
    };

    const baseSec = Math.floor(Date.now() / 1000) - 600;
    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx.cleanup(true));

    // Seed a legacy persisted SQLite stub row without "+" and without space after "~"
    // plus a forwarded channel image message
    ctx.handle.handleHistorySync({
        syncType: 0,
        progress: 100,
        chats: [{ id: GROUP_JID, name: 'June Hosting', conversationTimestamp: baseSec + 30 }],
        contacts: [{ id: '2348011112222@s.whatsapp.net', name: 'WOLVAREX' }],
        messages: [
            {
                key: { id: 'FWD_CHAN_1', remoteJid: GROUP_JID, participant: '2348011112222@s.whatsapp.net', fromMe: false },
                pushName: 'WOLVAREX',
                message: {
                    imageMessage: {
                        caption: 'Deploy Your Bots with nodeX.\nGet Started: https://nodex.wolvarex.com\n> nodeX - Bot Hosting.',
                        mimetype: 'image/jpeg',
                        contextInfo: {
                            isForwarded: true,
                            forwardingScore: 1,
                            forwardedNewsletterMessageInfo: {
                                newsletterJid: CHAN_JID,
                                newsletterName: 'nodeX Updates',
                                serverMessageId: 42,
                            },
                        },
                    },
                },
                messageTimestamp: baseSec + 10,
            },
            {
                key: { id: 'LEGACY_JOIN_1', remoteJid: GROUP_JID, fromMe: false },
                message: { conversation: '27612382466 requested to join.' },
                messageTimestamp: baseSec + 20,
            },
            {
                key: { id: 'LEGACY_LEAVE_1', remoteJid: GROUP_JID, fromMe: false },
                message: { conversation: '~NI KUCHAT TUU left.' },
                messageTimestamp: baseSec + 30,
            },
        ],
    });

    // Clear in-memory message store to prove SQLite read path also normalizes legacy stubs & preserves channel card!
    ctx.store.messages.delete(GROUP_JID);

    const msgsRes = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    assert.equal(msgsRes.groupAccess?.announce, true);
    assert.equal(msgsRes.groupAccess?.amAdmin, true);
    assert.equal(msgsRes.groupAccess?.canSend, true);
    assert.equal(msgsRes.pendingRequestsCount, 2);

    const byId = new Map(msgsRes.messages.map((m) => [m.id, m]));
    const fwd = byId.get('FWD_CHAN_1');
    assert.equal(fwd?.forwarded, true);
    assert.equal(fwd?.channel?.jid, CHAN_JID);
    assert.equal(fwd?.channel?.name, 'nodeX Updates');
    assert.equal(fwd?.channel?.serverMessageId, 42);

    assert.equal(byId.get('LEGACY_JOIN_1')?.system, true);
    assert.equal(byId.get('LEGACY_JOIN_1')?.text, '+27612382466 requested to join.');
    assert.equal(byId.get('LEGACY_LEAVE_1')?.system, true);
    assert.equal(byId.get('LEGACY_LEAVE_1')?.text, '~ NI KUCHAT TUU left.');

    // Chat list preview also normalizes legacy stub text
    const chatsRes = await ctx.get('/api/chats');
    const grpChat = chatsRes.chats.find((c) => c.jid === GROUP_JID);
    assert.equal(grpChat?.preview, '~ NI KUCHAT TUU left.');

    // GET /api/group/requests lists both pending requests
    const reqListRes = await ctx.get(`/api/group/requests?jid=${encodeURIComponent(GROUP_JID)}`);
    assert.equal(reqListRes.ok, true);
    assert.equal(reqListRes.requests.length, 2);
    const req2 = reqListRes.requests.find((r) => r.jid === REQ2_PN);
    assert.equal(req2?.altJid, REQ2_LID);

    // POST /api/group/requests retries with altJid when primary returns non-200
    const approveRes = await ctx.post('/api/group/requests', {
        jid: GROUP_JID,
        action: 'approve',
        participants: [{ jid: req2.jid, altJid: req2.altJid }],
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.ok, true);
    assert.equal(approveRes.json.results[0].ok, true);
    assert.equal(approveRes.json.remainingCount, 1);
    assert.equal(updateCalls.length, 2, 'retries altJid when PN fails');
    assert.equal(updateCalls[1].participants[0], REQ2_LID);

    // Reject remaining request
    const rejectRes = await ctx.post('/api/group/requests', {
        jid: GROUP_JID,
        action: 'reject',
        participants: [REQ1_PN],
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.remainingCount, 0);

    // Unit checks on stub formatting & newsletter helper
    assert.equal(
        formatStubText({ messageStubType: 144, messageStubParameters: ['27612382466'] }),
        '+27612382466 requested to join.'
    );
    assert.equal(
        formatStubText({ messageStubType: 144, messageStubParameters: ['{"username":"call_me_zavriel_254"}'] }),
        '@call_me_zavriel_254 requested to join.'
    );
    assert.equal(
        formatStubText({ messageStubType: 172, messageStubParameters: ['27612382466@s.whatsapp.net', 'revoked'] }),
        '+27612382466 canceled their request to join.'
    );
    assert.equal(normalizeStubNoticeText('27612382466 requested to join.'), '+27612382466 requested to join.');
    assert.equal(normalizeStubNoticeText('~NI KUCHAT TUU left.'), '~ NI KUCHAT TUU left.');
    assert.equal(
        isForwardedMsg({ extendedTextMessage: { text: 'x', contextInfo: { forwardedNewsletterMessageInfo: { newsletterJid: CHAN_JID } } } }),
        true
    );
    assert.equal(
        forwardedNewsletterOf({ extendedTextMessage: { text: 'x', contextInfo: { forwardedNewsletterMessageInfo: { newsletterJid: CHAN_JID, newsletterName: 'News' } } } })?.name,
        'News'
    );
});

test('Mentions resolution (@LID -> name + isMe pill), silent control frame filtering & group member labels', async (t) => {
    const { isSilentRow, messageText, unwrapMessage, memberLabelOf } = require('../utils/webChatText');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-mentions-tags-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const GROUP_JID = '120363077788899900@g.us';
    const ME_LID_DIGITS = '79887280914666';
    const SUPREMES_PN = '2348099887766@s.whatsapp.net';
    const SUPREMES_LID = '155511122233344@lid';
    const ISAAC_PN = '2348055443322@s.whatsapp.net';

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: `${ME_LID_DIGITS}:12@lid`, name: 'impeccable✌️😎' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: `${ME_LID_DIGITS}:12@lid`, name: 'impeccable✌️😎' } } },
    };

    const baseSec = Math.floor(Date.now() / 1000) - 300;
    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx.cleanup(true));

    ctx.handle.handleLidMapping({ lid: SUPREMES_LID, pn: SUPREMES_PN });
    ctx.handle.handleContacts([{ id: SUPREMES_PN, name: 'supremes', lid: SUPREMES_LID }], 'sync');

    // Sync group with participant memberLabel ("JuneX"), a silent senderKeyDistributionMessage,
    // a real piggybacked senderKeyDistributionMessage, and an @mention of our LID + another member's LID
    ctx.handle.handleHistorySync({
        syncType: 0,
        progress: 100,
        chats: [{
            id: GROUP_JID,
            name: 'June Hosting',
            conversationTimestamp: baseSec + 40,
            participant: [
                { userJid: SUPREMES_LID, memberLabel: { label: 'JuneX' } },
            ],
        }],
        contacts: [],
        messages: [
            {
                key: { id: 'SILENT_SKDM', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
                pushName: 'isaac',
                message: { senderKeyDistributionMessage: { groupId: GROUP_JID }, messageContextInfo: {} },
                messageTimestamp: baseSec + 10,
            },
            {
                key: { id: 'SILENT_HIST_BUNDLE', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
                pushName: 'isaac',
                message: { messageHistoryBundle: {} },
                messageTimestamp: baseSec + 12,
            },
            {
                key: { id: 'SILENT_PIN', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
                pushName: 'isaac',
                message: { pinInChatMessage: { type: 1 } },
                messageTimestamp: baseSec + 14,
            },
            {
                key: { id: 'PIGGYBACK_REAL', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
                pushName: 'isaac',
                message: { senderKeyDistributionMessage: { groupId: GROUP_JID }, conversation: 'Real message with key' },
                messageTimestamp: baseSec + 20,
            },
            {
                key: { id: 'MENTION_MSG', remoteJid: GROUP_JID, participant: SUPREMES_LID, fromMe: false },
                pushName: 'supremes',
                message: {
                    extendedTextMessage: {
                        text: `@${ME_LID_DIGITS} whats funny cc @155511122233344`,
                        contextInfo: {
                            mentionedJid: [`${ME_LID_DIGITS}@lid`, SUPREMES_LID],
                        },
                    },
                },
                messageTimestamp: baseSec + 30,
            },
            {
                key: { id: 'QUOTED_MENTION', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
                pushName: 'isaac',
                message: {
                    extendedTextMessage: {
                        text: 'haha',
                        contextInfo: {
                            stanzaId: 'MENTION_MSG',
                            participant: SUPREMES_LID,
                            quotedMessage: { conversation: `@${ME_LID_DIGITS} whats funny` },
                        },
                    },
                },
                messageTimestamp: baseSec + 40,
            },
        ],
    });

    // Also test live protocolMessage GROUP_MEMBER_LABEL_CHANGE (type 30) for isaac
    ctx.handle.logMessage({
        key: { id: 'TAG_PROTO_1', remoteJid: GROUP_JID, participant: ISAAC_PN, fromMe: false },
        message: { protocolMessage: { type: 30, memberLabel: { label: 'Mod' } } },
        messageTimestamp: baseSec + 45,
    });

    // Verify SQLite read path too (drop in-memory cache)
    ctx.store.messages.delete(GROUP_JID);

    const msgsRes = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    const ids = msgsRes.messages.map((m) => m.id);
    assert.ok(!ids.includes('SILENT_SKDM'), 'senderKeyDistributionMessage-only frame is hidden');
    assert.ok(!ids.includes('SILENT_HIST_BUNDLE'), 'messageHistoryBundle frame is hidden');
    assert.ok(!ids.includes('SILENT_PIN'), 'pinInChatMessage frame is hidden');
    assert.ok(!ids.includes('TAG_PROTO_1'), 'member label protocol message is hidden');
    assert.ok(ids.includes('PIGGYBACK_REAL'), 'real message carrying senderKeyDistributionMessage is preserved');

    const byId = new Map(msgsRes.messages.map((m) => [m.id, m]));
    const mentionMsg = byId.get('MENTION_MSG');
    assert.equal(mentionMsg?.memberLabel, 'JuneX', 'member label from historySync attaches to group messages');
    assert.equal(mentionMsg?.avatarJid, SUPREMES_PN, 'LID group sender canonicalizes avatarJid to PN');
    assert.deepEqual(mentionMsg?.mentionMap?.[ME_LID_DIGITS], {
        name: 'impeccable✌️😎',
        jid: '2348158109977@s.whatsapp.net',
        isMe: true,
    });
    assert.equal(mentionMsg?.mentionMap?.['155511122233344']?.name, 'supremes');
    assert.equal(mentionMsg?.mentionMap?.['155511122233344']?.isMe, false);

    const quotedMsg = byId.get('QUOTED_MENTION');
    assert.equal(quotedMsg?.memberLabel, 'Mod', 'GROUP_MEMBER_LABEL_CHANGE protocol updates member label');
    assert.equal(quotedMsg?.quoted?.text, '@impeccable✌️😎 whats funny', 'quoted mention resolves raw LID to name');

    // Verify chat list preview resolves @LID mentions too
    ctx.handle.logMessage({
        key: { id: 'LATEST_MENTION', remoteJid: GROUP_JID, participant: SUPREMES_LID, fromMe: false },
        pushName: 'supremes',
        message: { extendedTextMessage: { text: `@${ME_LID_DIGITS} ping`, contextInfo: { mentionedJid: [`${ME_LID_DIGITS}@lid`] } } },
        messageTimestamp: baseSec + 50,
    });
    const chatsRes = await ctx.get('/api/chats');
    const grp = chatsRes.chats.find((c) => c.jid === GROUP_JID);
    assert.equal(grp?.preview, '@impeccable✌️😎 ping');

    // Unit checks on silent detection, new unwraps, memberLabelOf & message types
    assert.equal(isSilentRow({ message: { senderKeyDistributionMessage: {} } }), true);
    assert.equal(isSilentRow({ message: { senderKeyDistributionMessage: {}, conversation: 'hi' } }), false);
    assert.equal(messageText({ message: { deviceSentMessage: { message: { conversation: 'from companion' } } } }), 'from companion');
    assert.equal(messageText({ message: { groupInviteMessage: { groupName: 'Devs' } } }), '🔗 Group invite: Devs');
    assert.equal(messageText({ message: { stickerPackMessage: { name: 'Pepe Pack' } } }), '🩹 Sticker pack: Pepe Pack');
    assert.equal(messageText({ message: { callLogMesssage: { isVideo: true } } }), '📞 Missed video call');
    assert.equal(memberLabelOf(unwrapMessage({ extendedTextMessage: { text: 'yo', contextInfo: { memberLabel: { label: 'JuneX' } } } })), 'JuneX');
});

test('HistorySync top-level participant extraction, LID groupMetadata learning, +phone fallback & legacy @g.us DB self-heal', async (t) => {
    const { msgSenderOf } = require('../utils/webChatText');
    const { openWebChatDb } = require('../utils/webchat/sqliteDriver');
    const GROUP_JID = '120363423796737468@g.us';
    const OLIVE_LID = '144000111222333@lid';
    const OLIVE_PN = '2348011112222@s.whatsapp.net';
    const MIMI_LID = '144000444555666@lid';
    const MIMI_PN = '2348033334444@s.whatsapp.net';
    const ANON_LID = '144000777888999@lid';
    const ANON_PN = '2348099988877@s.whatsapp.net';

    // Unit checks for msgSenderOf
    assert.equal(msgSenderOf({ key: { remoteJid: GROUP_JID, participant: OLIVE_LID } }), OLIVE_LID);
    assert.equal(msgSenderOf({ key: { remoteJid: GROUP_JID }, participant: MIMI_LID }), MIMI_LID);
    assert.equal(msgSenderOf({ key: { remoteJid: GROUP_JID, participantAlt: ANON_PN } }), ANON_PN);
    assert.equal(msgSenderOf({ key: { remoteJid: GROUP_JID } }), '', 'missing group participant never falls back to @g.us');
    assert.equal(msgSenderOf({ key: { remoteJid: OLIVE_PN } }), OLIVE_PN, 'DM still falls back to remoteJid');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-webchat-hist-part-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const baseSec = Math.floor(Date.now() / 1000) - 500;

    // Seed a pre-existing DB with corrupted legacy @g.us sender rows (as written by earlier builds)
    const dbPath = path.join(dir, 'webchat.db');
    const seedDb = openWebChatDb(dbPath);
    seedDb.exec(`
        CREATE TABLE IF NOT EXISTS webchat_messages (
            chat_jid TEXT NOT NULL, msg_id TEXT NOT NULL, from_me INTEGER NOT NULL,
            sender TEXT, push_name TEXT, text TEXT NOT NULL, ts INTEGER NOT NULL,
            deleted INTEGER DEFAULT 0, PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE TABLE IF NOT EXISTS webchat_raw (
            chat_jid TEXT NOT NULL, msg_id TEXT NOT NULL, ts INTEGER NOT NULL,
            body TEXT NOT NULL, PRIMARY KEY (chat_jid, msg_id)
        );
    `);
    seedDb.prepare(
        'INSERT INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted) VALUES (?, ?, 0, ?, ?, ?, ?, 0)'
    ).run(GROUP_JID, 'LEGACY_PHOTO_RAW', GROUP_JID, '', 'Reproductive health topics', (baseSec - 30) * 1000);
    seedDb.prepare(
        'INSERT INTO webchat_raw (chat_jid, msg_id, ts, body) VALUES (?, ?, ?, ?)'
    ).run(GROUP_JID, 'LEGACY_PHOTO_RAW', (baseSec - 30) * 1000, JSON.stringify({
        key: { id: 'LEGACY_PHOTO_RAW', remoteJid: GROUP_JID, fromMe: false },
        participant: OLIVE_LID,
        message: { imageMessage: { caption: 'Reproductive health topics', mimetype: 'image/jpeg', contextInfo: { isForwarded: true, forwardingScore: 1 } } },
        messageTimestamp: baseSec - 30,
    }));
    seedDb.prepare(
        'INSERT INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted) VALUES (?, ?, 0, ?, ?, ?, ?, 0)'
    ).run(GROUP_JID, 'LEGACY_TEXT_NO_RAW', GROUP_JID, '', 'https://chat.whatsapp.com/ABC123', (baseSec - 20) * 1000);
    if (seedDb.ready) await seedDb.ready;
    seedDb.flush?.();
    seedDb.close();

    // Mock sock returns LID-addressed groupMetadata (p.id is @lid, p.phoneNumber is PN, p.lid is undefined!)
    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '199999999999999:12@lid', name: 'Owner' },
        groupMetadata: async (jid) => jid === GROUP_JID ? ({
            id: GROUP_JID,
            subject: 'IUTH 200l Nurses',
            announce: false,
            participants: [
                { id: OLIVE_LID, phoneNumber: OLIVE_PN, admin: null },
                { id: MIMI_LID, phoneNumber: MIMI_PN, admin: null },
                { id: ANON_LID, phoneNumber: ANON_PN, admin: null },
                { id: '199999999999999@lid', phoneNumber: '2348158109977@s.whatsapp.net', admin: null },
            ],
        }) : null,
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx.cleanup(true));

    // Olive is saved in address book under her PN; Mimi only has a PUSH_NAME notify; Anon has neither!
    ctx.handle.handleContacts([
        { id: OLIVE_PN, name: 'Olive luth' },
        { id: MIMI_PN, notify: 'Mimi' },
    ], 'sync');

    // HistorySync messages carry sender ONLY on top-level `m.participant` (key.participant is undefined)
    ctx.handle.handleHistorySync({
        syncType: 0,
        chats: [{ id: GROUP_JID, name: 'IUTH 200l Nurses', conversationTimestamp: baseSec + 40 }],
        messages: [
            {
                key: { id: 'HS_FWD_IMG', remoteJid: GROUP_JID, fromMe: false },
                participant: OLIVE_LID,
                pushName: '',
                message: {
                    imageMessage: {
                        caption: 'Presentation list',
                        mimetype: 'image/jpeg',
                        contextInfo: { isForwarded: true, forwardingScore: 2 },
                    },
                },
                messageTimestamp: baseSec + 10,
            },
            {
                key: { id: 'HS_QUOTED_STICKER', remoteJid: GROUP_JID, fromMe: false },
                participant: MIMI_LID,
                pushName: '',
                message: {
                    stickerMessage: {
                        mimetype: 'image/webp',
                        contextInfo: {
                            stanzaId: 'HS_FWD_IMG',
                            participant: OLIVE_LID,
                            quotedMessage: { audioMessage: { ptt: true, seconds: 5 } },
                        },
                    },
                },
                messageTimestamp: baseSec + 20,
            },
            {
                key: { id: 'HS_ANON_TEXT', remoteJid: GROUP_JID, fromMe: false },
                participant: ANON_LID,
                pushName: '',
                message: { conversation: 'Follow this link to join' },
                messageTimestamp: baseSec + 30,
            },
        ],
    });

    // Opening the group warms groupAccess -> learns LID↔PN pairs BEFORE enrichQuotedNames runs!
    const res = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    const byId = new Map(res.messages.map((m) => [m.id, m]));

    // 1. Legacy raw-backed row self-healed from @g.us to Olive luth!
    const legPhoto = byId.get('LEGACY_PHOTO_RAW');
    assert.equal(legPhoto?.sender, OLIVE_LID, 'legacy media row recovered real participant from webchat_raw');
    assert.equal(legPhoto?.pushName, 'Olive luth', 'recovered sender resolved to saved contact name');
    assert.equal(legPhoto?.avatarJid, OLIVE_PN, 'recovered sender avatarJid canonicalized to PN');

    // 2. Legacy text-only row without webchat_raw NEVER exposes group JID as sender or avatar
    const legText = byId.get('LEGACY_TEXT_NO_RAW');
    assert.equal(legText?.sender, '', 'legacy text row cleared @g.us sender instead of showing group ID');
    assert.ok(!legText?.avatarJid, 'legacy text row has no bogus group avatarJid');

    // 3. HistorySync top-level participant messages resolve saved name, pushName, and +phone cleanly
    const fwdImg = byId.get('HS_FWD_IMG');
    assert.equal(fwdImg?.sender, OLIVE_LID);
    assert.equal(fwdImg?.pushName, 'Olive luth');
    assert.equal(fwdImg?.avatarJid, OLIVE_PN);
    assert.equal(fwdImg?.forwarded, true);

    const sticker = byId.get('HS_QUOTED_STICKER');
    assert.equal(sticker?.sender, MIMI_LID);
    assert.equal(sticker?.pushName, 'Mimi', 'unsaved group sender resolved from notify/phonebook across LID↔PN');
    assert.equal(sticker?.avatarJid, MIMI_PN);
    assert.equal(sticker?.media?.kind, 'sticker');
    assert.equal(sticker?.quoted?.pushName, 'Olive luth', 'quoted sender resolved to saved contact name');

    const anon = byId.get('HS_ANON_TEXT');
    assert.equal(anon?.sender, ANON_LID);
    assert.equal(anon?.pushName, '+2348099988877', 'unknown unsaved LID member formats linked +phone instead of raw LID');
    assert.equal(anon?.avatarJid, ANON_PN);

    // Sanity check: ZERO messages in the response contain @g.us in sender or avatarJid
    for (const m of res.messages) {
        assert.ok(!String(m.sender || '').endsWith('@g.us'), `message ${m.id} must not have @g.us sender`);
        assert.ok(!String(m.avatarJid || '').endsWith('@g.us'), `message ${m.id} must not have @g.us avatarJid`);
    }
});

test('Group invite link previews + join API, all 4 status-mention encodings, pinned message banner, group member subtitle & doc pageCount/size', async (t) => {
    const GROUP_JID = '120363423796737468@g.us';
    const MIMI_LID = '144000444555666@lid';
    const MIMI_PN = '2348058885649@s.whatsapp.net';
    const BSHOP_PN = '2348011112222@s.whatsapp.net';
    const IFY_PN = '2348022223333@s.whatsapp.net';
    const CODE_3 = 'LANLJNdUcpHGPWqhiTZVFQ';
    const CODE_4 = 'IOD3SOTkAI6FXbxfrbc9HC';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'june-webchat-invites-sm-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const baseSec = Math.floor(Date.now() / 1000) - 600;

    let acceptedCode = null;
    const sentPins = [];
    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '199999999999999:12@lid', name: 'Owner' },
        sendMessage: async (jid, content) => {
            sentPins.push({ jid, content });
            return { key: { id: 'SENT_PIN_' + sentPins.length, remoteJid: jid, fromMe: true } };
        },
        groupMetadata: async (jid) => {
            if (jid === GROUP_JID) {
                return {
                    id: GROUP_JID,
                    subject: 'IUTH 200l Nurses',
                    announce: false,
                    participants: [
                        { id: IFY_PN, admin: 'admin' },
                        { id: MIMI_LID, phoneNumber: MIMI_PN, admin: null },
                        { id: BSHOP_PN, admin: null },
                        { id: '199999999999999@lid', phoneNumber: '2348158109977@s.whatsapp.net', admin: null },
                    ],
                };
            }
            if (jid === '120363999000111@g.us') {
                return { id: jid, subject: 'Group 3 Reproductive health', participants: [] };
            }
            return null;
        },
        groupGetInviteInfo: async (code) => {
            if (code === CODE_3) return { id: '120363999000111@g.us', subject: 'Group 3 Reproductive health', size: 28 };
            if (code === CODE_4) return { id: '120363999000222@g.us', subject: 'Group 4 (Reproductive Health)', size: 19 };
            throw new Error('not found');
        },
        groupAcceptInvite: async (code) => {
            acceptedCode = code;
            return '120363999000111@g.us';
        },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {

    ctx.handle.handleContacts([
        { id: IFY_PN, name: 'Ify Digital Agency' },
        { id: BSHOP_PN, name: 'Bshop' },
        { id: MIMI_PN, notify: 'Mimi' },
    ], 'sync');

    const fakeThumb = Buffer.alloc(32, 0xff);
    ctx.handle.handleHistorySync({
        syncType: 0,
        chats: [{ id: GROUP_JID, name: 'IUTH 200l Nurses', conversationTimestamp: baseSec + 90 }],
        messages: [
            // Pinned bank account message + pinInChat control frame
            {
                key: { id: 'BANK_PIN_TARGET', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: { conversation: '1916671131 Access bank' },
                messageTimestamp: baseSec,
            },
            {
                key: { id: 'PIN_FRAME_1', remoteJid: GROUP_JID, fromMe: false },
                participant: IFY_PN,
                message: {
                    pinInChatMessage: {
                        key: { id: 'BANK_PIN_TARGET', remoteJid: GROUP_JID, fromMe: false },
                        type: 1,
                        senderTimestampMs: (baseSec + 5) * 1000,
                    },
                },
                messageTimestamp: baseSec + 5,
            },
            // URL-only group invite link
            {
                key: { id: 'INV_3', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: { conversation: `https://chat.whatsapp.com/${CODE_3}?s=cl&p=a&iam=2` },
                messageTimestamp: baseSec + 10,
            },
            // Text + group invite link
            {
                key: { id: 'INV_4', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: { conversation: `Follow this link to join my WhatsApp group: https://chat.whatsapp.com/${CODE_4}?s=sw&p=a&iam=2` },
                messageTimestamp: baseSec + 20,
            },
            // Native groupInviteMessage proto
            {
                key: { id: 'INV_NATIVE', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: {
                    groupInviteMessage: {
                        groupJid: '120363777888999@g.us',
                        inviteCode: 'NATIVEINVITECODE12345',
                        groupName: 'Clinical Skills Lab',
                        caption: 'Join our lab group',
                        jpegThumbnail: fakeThumb,
                    },
                },
                messageTimestamp: baseSec + 25,
            },
            // Mimi's status mention as bare protocolMessage type 25 (previously dropped!)
            {
                key: { id: 'SM_PROTO25', remoteJid: GROUP_JID, fromMe: false },
                participant: MIMI_LID,
                pushName: 'Mimi',
                message: {
                    protocolMessage: {
                        key: { remoteJid: 'status@broadcast', id: 'ST_MIMI_1', fromMe: false },
                        type: 25,
                    },
                },
                messageTimestamp: baseSec + 30,
            },
            // Wrapped groupStatusMentionMessage
            {
                key: { id: 'SM_WRAPPER', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: {
                    groupStatusMentionMessage: {
                        message: {
                            protocolMessage: {
                                key: { remoteJid: 'status@broadcast', id: 'ST_BSHOP_1', fromMe: false },
                                type: 25,
                            },
                        },
                    },
                },
                messageTimestamp: baseSec + 35,
            },
            // HistorySync status mention stub 210 with quotedStatus thumbnail
            {
                key: { id: 'SM_STUB210', remoteJid: GROUP_JID, fromMe: false },
                participant: MIMI_LID,
                messageStubType: 210,
                statusMentionMessageInfo: {
                    quotedStatus: {
                        imageMessage: { caption: 'Check this', jpegThumbnail: fakeThumb },
                    },
                },
                messageTimestamp: baseSec + 40,
            },
            // Document with pageCount & fileLength
            {
                key: { id: 'DOC_RESP', remoteJid: GROUP_JID, fromMe: false },
                participant: BSHOP_PN,
                message: {
                    documentMessage: {
                        fileName: 'Diagnostics procedures for respiratory system.docx',
                        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                        fileLength: 24576,
                        pageCount: 24,
                    },
                },
                messageTimestamp: baseSec + 50,
            },
        ],
    });

    const res = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    const byId = new Map(res.messages.map((m) => [m.id, m]));

    // 1. Group header participant subtitle & pinned message banner
    assert.ok(res.groupAccess?.participantsPreview?.includes('Ify Digital Agency'), 'group subtitle includes saved member names');
    assert.ok(res.groupAccess?.participantsPreview?.includes('You'), 'group subtitle includes You');
    assert.equal(res.pinnedMessage?.msgId, 'BANK_PIN_TARGET');
    assert.equal(res.pinnedMessage?.text, '1916671131 Access bank');
    assert.ok(!byId.has('PIN_FRAME_1'), 'pinInChatMessage control frame stays hidden from bubble list');

    // 2. Group invite link previews hydrated via groupGetInviteInfo
    const inv3 = byId.get('INV_3');
    assert.equal(inv3?.groupInvite?.code, CODE_3);
    assert.equal(inv3?.groupInvite?.name, 'Group 3 Reproductive health');
    assert.equal(inv3?.groupInvite?.urlOnly, true);

    const inv4 = byId.get('INV_4');
    assert.equal(inv4?.groupInvite?.code, CODE_4);
    assert.equal(inv4?.groupInvite?.name, 'Group 4 (Reproductive Health)');
    assert.equal(inv4?.groupInvite?.urlOnly, false);

    const invNative = byId.get('INV_NATIVE');
    assert.equal(invNative?.groupInvite?.code, 'NATIVEINVITECODE12345');
    assert.equal(invNative?.groupInvite?.name, 'Clinical Skills Lab');
    assert.equal(invNative?.groupInvite?.groupJid, '120363777888999@g.us');
    assert.ok(invNative?.groupInvite?.thumbnail?.startsWith('data:image/jpeg;base64,'));

    // 3. Status mention messages (protocol type 25, wrapper & stub 210) render as real user cards
    const smProto = byId.get('SM_PROTO25');
    assert.ok(smProto, 'protocolMessage type 25 (STATUS_MENTION_MESSAGE) is no longer dropped');
    assert.equal(smProto?.system, false);
    assert.equal(smProto?.statusMention?.isGroup, true);
    assert.equal(smProto?.statusMention?.posterLabel, "+234 805 888 5649's status");
    assert.equal(smProto?.senderIsPush, true);
    assert.equal(smProto?.senderPhone, '+234 805 888 5649');

    const smWrap = byId.get('SM_WRAPPER');
    assert.ok(smWrap, 'groupStatusMentionMessage wrapper is captured');
    assert.equal(smWrap?.system, false);
    assert.equal(smWrap?.statusMention?.isGroup, true);
    assert.equal(smWrap?.statusMention?.posterLabel, "Bshop's status");

    const smStub = byId.get('SM_STUB210');
    assert.ok(smStub, 'HistorySync stub 210 (STATUS_MENTION) is captured');
    assert.equal(smStub?.system, false);
    assert.equal(smStub?.statusMention?.isGroup, true);
    assert.ok(smStub?.statusMention?.thumbnail?.startsWith('data:image/jpeg;base64,'), 'quotedStatus thumbnail extracted');

    // 4. Document exposes size & pageCount
    const doc = byId.get('DOC_RESP');
    assert.equal(doc?.media?.kind, 'document');
    assert.equal(doc?.media?.size, 24576);
    assert.equal(doc?.media?.pageCount, 24);

    // 5. POST /api/group/join calls groupAcceptInvite
    const joinRes = await ctx.post('/api/group/join', { code: CODE_3 });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.json.ok, true);
    assert.equal(acceptedCode, CODE_3);
    assert.equal(joinRes.json.jid, '120363999000111@g.us');
    assert.equal(joinRes.json.name, 'Group 3 Reproductive health');

    // 6. Unpinning clears the pinned banner
    ctx.handle.logMessage({
        key: { id: 'UNPIN_FRAME_1', remoteJid: GROUP_JID, fromMe: false },
        participant: IFY_PN,
        message: {
            pinInChatMessage: {
                key: { id: 'BANK_PIN_TARGET', remoteJid: GROUP_JID, fromMe: false },
                type: 2,
                senderTimestampMs: (baseSec + 80) * 1000,
            },
        },
        messageTimestamp: baseSec + 80,
    });
    const resAfterUnpin = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    assert.equal(resAfterUnpin.pinnedMessage, null, 'UNPIN_FOR_ALL clears the pinned message banner');

    // 7. POST /api/pin persists pinned message and survives restart (also tests dbRowToDto fallback)
    const pinApiRes = await ctx.post('/api/pin', { jid: GROUP_JID, msgId: 'BANK_PIN_TARGET', pin: true });
    assert.equal(pinApiRes.status, 200);
    assert.equal(pinApiRes.json.ok, true);
    assert.equal(sentPins.length, 1);
    } finally {
        await ctx.cleanup(true);
    }

    const ctx2 = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    t.after(() => ctx2.cleanup(true));

    const resRestart = await ctx2.get(`/api/messages?jid=${encodeURIComponent(GROUP_JID)}`);
    const byId2 = new Map(resRestart.messages.map((m) => [m.id, m]));
    assert.equal(resRestart.pinnedMessage?.msgId, 'BANK_PIN_TARGET', 'pinned message persists across restart');
    assert.equal(byId2.get('SM_PROTO25')?.statusMention?.isGroup, true, 'statusMention persists across restart');
    assert.ok(byId2.get('SM_STUB210')?.statusMention?.thumbnail?.startsWith('data:image/jpeg;base64,'), 'statusMention thumbnail persists across restart');
    assert.equal(byId2.get('INV_3')?.groupInvite?.code, CODE_3, 'groupInvite persists across restart');
    assert.equal(byId2.get('INV_3')?.groupInvite?.name, 'Group 3 Reproductive health', 'groupInvite hydrates after restart');
    assert.equal(byId2.get('INV_NATIVE')?.groupInvite?.name, 'Clinical Skills Lab', 'native groupInvite persists across restart');
});

test('Test 21: Pinned HistorySync msg.pinInChat + newest-first backfill, quoted voice duration, Contact/Group Info, Media/Starred, Favorites, Mute, Clear & Group Actions', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-info-pins-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const ME_PN = '2348158109977@s.whatsapp.net';
    const BSHOP_PN = '2348011122233@s.whatsapp.net';
    const BSHOP_LID = '1470011223344@lid';
    const ALICE_PN = '2349129976242@s.whatsapp.net';
    const GROUP_1 = '120363999000111222@g.us';
    const GROUP_2 = '120363999000333444@g.us';

    const sentPayloads = [];
    const modifyCalls = [];
    const partUpdates = [];
    const starCalls = [];
    const leftGroups = [];
    const memberLabels = [];

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
        async sendMessage(jid, content) {
            sentPayloads.push({ jid, content });
            return { key: { id: 'SENT_' + sentPayloads.length, remoteJid: jid, fromMe: true } };
        },
        async star(jid, msgs, star) {
            starCalls.push({ jid, msgs, star });
        },
        async chatModify(mod, jid) {
            modifyCalls.push({ mod, jid });
        },
        async fetchStatus(jid) {
            if (jid === ALICE_PN) return [{ status: { status: 'Always nursing with love' } }];
            return [];
        },
        async groupMetadata(jid) {
            if (jid === GROUP_1) {
                return {
                    id: GROUP_1,
                    subject: 'IUTH 200l Nurses 2025/2026',
                    desc: 'Official 200L class updates',
                    ownerPn: BSHOP_PN,
                    creation: 1730000000,
                    size: 3,
                    announce: false,
                    memberAddMode: true,
                    ephemeralDuration: 604800,
                    participants: [
                        { id: ALICE_PN, phoneNumber: ALICE_PN, admin: null },
                        { id: BSHOP_LID, phoneNumber: BSHOP_PN, admin: 'superadmin' },
                        { id: ME_PN, phoneNumber: ME_PN, admin: 'admin' },
                    ],
                };
            }
            if (jid === GROUP_2) {
                return {
                    id: GROUP_2,
                    subject: 'IUTH BROTHERHOOD',
                    size: 2,
                    participants: [
                        { id: ALICE_PN, phoneNumber: ALICE_PN, admin: null },
                        { id: ME_PN, phoneNumber: ME_PN, admin: null },
                    ],
                };
            }
            return null;
        },
        async groupFetchAllParticipating() {
            return {
                [GROUP_1]: await this.groupMetadata(GROUP_1),
                [GROUP_2]: await this.groupMetadata(GROUP_2),
            };
        },
        async groupParticipantsUpdate(jid, list, action) {
            partUpdates.push({ jid, list, action });
            return list.map((p) => ({ jid: p, status: '200' }));
        },
        async groupLeave(jid) {
            leftGroups.push(jid);
        },
        async updateMemberLabel(jid, label) {
            memberLabels.push({ jid, label });
        },
    };

    const baseSec = Math.floor(Date.now() / 1000) - 3600;
    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });

    try {
        ctx.handle.handleContacts([
            { id: BSHOP_PN, name: 'Bshop', lid: BSHOP_LID },
            { id: ALICE_PN, name: 'Mummy' },
        ], 'sync');
        ctx.handle.handleGroups([
            await mockSock.groupMetadata(GROUP_1),
            await mockSock.groupMetadata(GROUP_2),
        ], 'sync');

        // 1. HistorySync msg.pinInChat attached directly on target message (target ID = msg.key.id, NOT pinInChat.key.id!)
        ctx.handle.handleHistorySync({
            syncType: 0,
            progress: 100,
            chats: [{ id: GROUP_1, name: 'IUTH 200l Nurses 2025/2026' }],
            messages: [
                // Quoted voice note with seconds = 37 (Screenshot 143232 bottom)
                {
                    key: { id: 'QUOTE_VN_1', remoteJid: GROUP_1, fromMe: false, participant: ALICE_PN },
                    messageTimestamp: baseSec + 300,
                    message: {
                        extendedTextMessage: {
                            text: 'Listen to this',
                            contextInfo: {
                                stanzaId: 'VN_ORIG_1',
                                participant: BSHOP_PN,
                                quotedMessage: {
                                    audioMessage: { ptt: true, seconds: 37, mimetype: 'audio/ogg; codecs=opus' },
                                },
                            },
                        },
                    },
                },
                // Link + doc + image messages for Media, links and docs gallery
                {
                    key: { id: 'LINK_MSG_1', remoteJid: GROUP_1, fromMe: false, participant: ALICE_PN },
                    messageTimestamp: baseSec + 250,
                    message: { conversation: 'Notes at https://nursing.example.org/week4' },
                },
                {
                    key: { id: 'IMG_MSG_1', remoteJid: GROUP_1, fromMe: false, participant: ALICE_PN },
                    messageTimestamp: baseSec + 200,
                    message: { imageMessage: { caption: 'Timetable', mimetype: 'image/jpeg', url: 'https://mmg.whatsapp.net/x' } },
                },
                {
                    key: { id: 'DOC_MSG_1', remoteJid: GROUP_1, fromMe: false, participant: ALICE_PN },
                    messageTimestamp: baseSec + 180,
                    message: { documentMessage: { fileName: 'Anatomy.pdf', mimetype: 'application/pdf', pageCount: 12, fileLength: 40960 } },
                },
                // Target message carrying HistorySync `msg.pinInChat` directly!
                {
                    key: { id: 'PIN_TARGET_HS', remoteJid: GROUP_1, fromMe: false, participant: BSHOP_PN },
                    messageTimestamp: baseSec + 100,
                    message: { conversation: '1916671131 Access bank' },
                    pinInChat: {
                        type: 1,
                        key: { id: 'ADDON_STANZA_999', remoteJid: GROUP_1, fromMe: false },
                        senderTimestampMs: (baseSec + 110) * 1000,
                        messageAddOnContextInfo: { messageAddOnDurationInSecs: 604800 },
                    },
                },
            ],
        });

        const msgs1 = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_1)}`);
        assert.equal(msgs1.pinnedMessage?.msgId, 'PIN_TARGET_HS', 'HistorySync msg.pinInChat resolves target from msg.key.id');
        assert.equal(msgs1.pinnedMessage?.text, '1916671131 Access bank');
        assert.equal(msgs1.pinnedMessage?.sender, 'Bshop', 'group pinned banner preserves sender name');

        const qMsg = msgs1.messages.find((m) => m.id === 'QUOTE_VN_1');
        assert.equal(qMsg?.quoted?.mediaKind, 'audio');
        assert.equal(qMsg?.quoted?.mediaSeconds, 37, 'quoted voice note carries 37s duration');

        // 2. Newest-first HistorySync: pinInChatMessage arrives BEFORE target message -> target backfills text & sender!
        ctx.handle.logMessage({
            key: { id: 'PIN_CTRL_G2', remoteJid: GROUP_2, fromMe: false, participant: ALICE_PN },
            messageTimestamp: baseSec + 500,
            message: {
                messageContextInfo: { messageAddOnDurationInSecs: 2592000 },
                pinInChatMessage: {
                    type: 1,
                    key: { id: 'G2_LATE_TARGET', remoteJid: GROUP_2, fromMe: false },
                    senderTimestampMs: (baseSec + 500) * 1000,
                },
            },
        }, { silent: true });
        // Now the older target message arrives AFTER the pin frame!
        ctx.handle.logMessage({
            key: { id: 'G2_LATE_TARGET', remoteJid: GROUP_2, fromMe: false, participant: ALICE_PN },
            messageTimestamp: baseSec + 100,
            message: { conversation: 'Exam hall changed to LT 2' },
        }, { silent: true });
        const g2Msgs = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_2)}`);
        assert.equal(g2Msgs.pinnedMessage?.msgId, 'G2_LATE_TARGET');
        assert.equal(g2Msgs.pinnedMessage?.text, 'Exam hall changed to LT 2', 'late target message backfills pinned text');
        assert.equal(g2Msgs.pinnedMessage?.sender, 'Mummy', 'late target message backfills pinned sender');

        // 3. POST /api/pin uses exact JuneX-baileys `{ pin: key, type: 1|2, time }` shape
        const pinRes = await ctx.post('/api/pin', { jid: GROUP_1, msgId: 'LINK_MSG_1', pin: true, time: 2592000 });
        assert.equal(pinRes.status, 200);
        assert.equal(sentPayloads.at(-1).content.pin.id, 'LINK_MSG_1');
        assert.equal(sentPayloads.at(-1).content.type, 1);
        assert.equal(sentPayloads.at(-1).content.time, 2592000);
        const unpinRes = await ctx.post('/api/pin', { jid: GROUP_1, msgId: 'LINK_MSG_1', pin: false });
        assert.equal(unpinRes.status, 200);
        assert.equal(sentPayloads.at(-1).content.type, 2);

        // 4. Starred messages persist & appear in GET /api/chat/starred
        const starRes = await ctx.post('/api/star', { jid: GROUP_1, msgId: 'PIN_TARGET_HS', star: true });
        assert.equal(starRes.status, 200);
        assert.equal(starCalls.at(-1).star, true);
        const starredList = await ctx.get(`/api/chat/starred?jid=${encodeURIComponent(GROUP_1)}`);
        assert.equal(starredList.items.length, 1);
        assert.equal(starredList.items[0].id, 'PIN_TARGET_HS');

        // 4b. Unified reactions & GET /api/reactions breakdown popup (group phone-echo + LID reactor + Tap to remove)
        ctx.handle.handleReactions([
            {
                key: { id: 'PIN_TARGET_HS', remoteJid: GROUP_1, fromMe: false },
                reaction: { text: '💙', key: { id: 'RX_1', remoteJid: GROUP_1, fromMe: false, participant: BSHOP_LID } },
            },
            {
                key: { id: 'PIN_TARGET_HS', remoteJid: GROUP_1, fromMe: false },
                reaction: { text: '😂', key: { id: 'RX_2', remoteJid: GROUP_1, fromMe: true, participant: ME_PN } },
            },
        ]);
        const rxInfo = await ctx.get(`/api/reactions?jid=${encodeURIComponent(GROUP_1)}&msgId=PIN_TARGET_HS`);
        assert.equal(rxInfo.ok, true);
        assert.equal(rxInfo.total, 2, 'two distinct reactors combined cleanly');
        assert.equal(rxInfo.counts.length, 2);
        assert.equal(rxInfo.reactors[0].fromMe, true, 'You sorts first in reactions popup');
        assert.equal(rxInfo.reactors[0].name, 'You');
        assert.equal(rxInfo.reactors[0].emoji, '😂');
        assert.equal(rxInfo.reactors[1].name, 'Bshop', 'LID reactor resolves to saved contact name');
        assert.equal(rxInfo.reactors[1].emoji, '💙');
        // Tap to remove own reaction leaves only Bshop's 💙
        const rmRx = await ctx.post('/api/react', { jid: GROUP_1, msgId: 'PIN_TARGET_HS', emoji: '' });
        assert.equal(rmRx.status, 200);
        const rxAfterRm = await ctx.get(`/api/reactions?jid=${encodeURIComponent(GROUP_1)}&msgId=PIN_TARGET_HS`);
        assert.equal(rxAfterRm.total, 1);
        assert.equal(rxAfterRm.reactors[0].name, 'Bshop');
        assert.equal(rxAfterRm.reactors[0].emoji, '💙');

        // 5. Favorites flag persists & appears on GET /api/chats
        const favRes = await ctx.post('/api/chat/action', { jid: GROUP_1, action: 'favorite' });
        assert.equal(favRes.status, 200);
        assert.equal(favRes.json.favorite, true);
        const chatsAfterFav = await ctx.get('/api/chats');
        assert.equal(chatsAfterFav.chats.find((c) => c.jid === GROUP_1)?.favorite, true);

        // 6. Member tag ("Add member tag") persists and shows in GET /api/chat/info
        const tagRes = await ctx.post('/api/group/member-label', { jid: GROUP_1, label: 'Class Rep' });
        assert.equal(tagRes.status, 200);
        assert.equal(memberLabels.at(-1).label, 'Class Rep');

        // 7. GET /api/chat/info (Group Info) + GET /api/chat/media
        const gInfo = await ctx.get(`/api/chat/info?jid=${encodeURIComponent(GROUP_1)}`);
        assert.equal(gInfo.ok, true);
        assert.equal(gInfo.isGroup, true);
        assert.equal(gInfo.desc, 'Official 200L class updates');
        assert.equal(gInfo.createdBy, 'Bshop');
        assert.equal(gInfo.disappearingDuration, 604800);
        assert.equal(gInfo.starredCount, 1);
        assert.equal(gInfo.favorite, true);
        assert.equal(gInfo.members[0].me, true, 'You sorts first in Group Info');
        assert.equal(gInfo.members[0].memberLabel, 'Class Rep');
        assert.equal(gInfo.members[1].admin, true, 'Group admins sort before regular members');
        assert.equal(gInfo.mediaCount >= 3, true, 'mediaCount includes image + doc + link');

        const mediaRes = await ctx.get(`/api/chat/media?jid=${encodeURIComponent(GROUP_1)}`);
        assert.equal(mediaRes.media.length, 1);
        assert.equal(mediaRes.docs.length, 1);
        assert.equal(mediaRes.docs[0].fileName, 'Anatomy.pdf');
        assert.equal(mediaRes.links.length, 1);
        assert.equal(mediaRes.links[0].host, 'nursing.example.org');

        // 8. GET /api/chat/info (Contact Info: About + Groups in common!)
        const cInfo = await ctx.get(`/api/chat/info?jid=${encodeURIComponent(ALICE_PN)}`);
        assert.equal(cInfo.ok, true);
        assert.equal(cInfo.isGroup, false);
        assert.equal(cInfo.about, 'Always nursing with love');
        assert.equal(cInfo.commonGroups.length, 2, 'Contact Info lists both groups in common');

        // 9. Mute / Unmute, Group Participants, Clear Chat & Exit Group
        const muteRes = await ctx.post('/api/chat/mute', { jid: GROUP_1, durationSec: 28800 });
        assert.equal(muteRes.status, 200);
        assert.equal(muteRes.json.muted, true);
        assert.ok(modifyCalls.at(-1).mod.mute > Date.now());

        const addRes = await ctx.post('/api/group/participants', { jid: GROUP_1, participants: ['2348099988877'], action: 'add' });
        assert.equal(addRes.status, 200);
        assert.deepEqual(partUpdates.at(-1), { jid: GROUP_1, list: ['2348099988877@s.whatsapp.net'], action: 'add' });

        const clearRes = await ctx.post('/api/chat/clear', { jid: GROUP_1 });
        assert.equal(clearRes.status, 200);
        const afterClear = await ctx.get(`/api/messages?jid=${encodeURIComponent(GROUP_1)}`);
        assert.equal(afterClear.messages.length, 0);
        assert.equal(afterClear.pinnedMessage, null);

        const leaveRes = await ctx.post('/api/group/leave', { jid: GROUP_1 });
        assert.equal(leaveRes.status, 200);
        assert.equal(leftGroups.at(-1), GROUP_1);
    } finally {
        await ctx.cleanup(true);
    }
});

test('DM & group delivery/read ticks: device-suffixed receipts, unmapped LID receipts, fast-receipt race, Baileys v7 timestamps & DB self-heal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-ticks-'));
    const ENDURANCE_PN = '2348011112222@s.whatsapp.net';
    const GLORY_PN = '2349152235059@s.whatsapp.net';
    const GLORY_LID = '14799998888@lid';
    const FAST_PN = '2348055556666@s.whatsapp.net';
    const GRP_JID = '120363011122233344@g.us';
    const baseSec = Math.floor(Date.now() / 1000) - 120;
    let seq = 0;
    let ctxRef = null;

    const mockSock = {
        user: { id: '2348000000000:1@s.whatsapp.net', name: 'Me' },
        authState: { creds: { me: { id: '2348000000000@s.whatsapp.net', name: 'Me' } } },
        async sendMessage(jid, payload) {
            const id = `SENT_${++seq}`;
            const sent = {
                key: { id, remoteJid: jid, fromMe: true },
                message: { conversation: payload.text || '' },
                messageTimestamp: baseSec + seq * 10,
            };
            // Simulate a fast delivery receipt arriving before POST /api/send finishes persisting initialStatus
            if (jid === FAST_PN && ctxRef) {
                ctxRef.handle.handleMessageUpdate([{
                    key: { remoteJid: `${FAST_PN.split('@')[0]}:0@s.whatsapp.net`, id, fromMe: true },
                    update: { status: 3 },
                }]);
            }
            return sent;
        },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    ctxRef = ctx;
    try {
        // 1. Send "Hmm 🤐🤐" to Endurance -> initial status is SERVER_ACK (2, single tick)
        const s1 = await ctx.post('/api/send', { jid: ENDURANCE_PN, text: 'Hmm 🤐🤐' });
        assert.equal(s1.status, 200);
        const msgId1 = s1.json.id;
        let m1 = await ctx.get(`/api/messages?jid=${encodeURIComponent(ENDURANCE_PN)}`);
        assert.equal(m1.messages.find((m) => m.id === msgId1)?.status, 2);

        // Baileys 1:1 receipt stanza carries attrs.from with ":0" / ":37" device suffix
        ctx.handle.handleMessageUpdate([{
            key: { remoteJid: '2348011112222:0@s.whatsapp.net', id: msgId1, fromMe: true },
            update: { status: 3 },
        }]);
        m1 = await ctx.get(`/api/messages?jid=${encodeURIComponent(ENDURANCE_PN)}`);
        assert.equal(m1.messages.find((m) => m.id === msgId1)?.status, 3, 'device-suffixed :0 delivery receipt upgrades tick to 3 (✓✓)');
        let chats = await ctx.get('/api/chats');
        assert.equal(chats.chats.find((c) => c.jid === ENDURANCE_PN)?.lastStatus, 3, 'chat list lastStatus reflects delivery tick (3)');

        ctx.handle.handleMessageUpdate([{
            key: { remoteJid: '2348011112222:37@s.whatsapp.net', id: msgId1, fromMe: true },
            update: { status: 4 },
        }]);
        m1 = await ctx.get(`/api/messages?jid=${encodeURIComponent(ENDURANCE_PN)}`);
        assert.equal(m1.messages.find((m) => m.id === msgId1)?.status, 4, 'device-suffixed :37 read receipt upgrades tick to 4 (blue ✓✓)');
        chats = await ctx.get('/api/chats');
        assert.equal(chats.chats.find((c) => c.jid === ENDURANCE_PN)?.lastStatus, 4, 'chat list lastStatus reflects read tick (4)');

        // 2. Unmapped device-suffixed LID receipt for a message sent to PN -> updates tick & auto-links LID <-> PN
        const s2 = await ctx.post('/api/send', { jid: GLORY_PN, text: 'Okay' });
        assert.equal(s2.status, 200);
        const msgId2 = s2.json.id;
        ctx.handle.handleMessageUpdate([{
            key: { remoteJid: `${GLORY_LID.split('@')[0]}:12@lid`, id: msgId2, fromMe: true },
            update: { status: 4 },
        }]);
        const m2 = await ctx.get(`/api/messages?jid=${encodeURIComponent(GLORY_PN)}`);
        assert.equal(m2.messages.find((m) => m.id === msgId2)?.status, 4, 'unmapped LID receipt updates PN message status to READ (4)');
        chats = await ctx.get('/api/chats');
        assert.equal(chats.chats.find((c) => c.jid === GLORY_PN)?.lastStatus, 4, 'chat list lastStatus merges max status across PN + LID');

        // 3. Fast receipt arriving during sock.sendMessage must NOT be downgraded back to SERVER_ACK (2)
        const s3 = await ctx.post('/api/send', { jid: FAST_PN, text: 'Quick' });
        assert.equal(s3.status, 200);
        const m3 = await ctx.get(`/api/messages?jid=${encodeURIComponent(FAST_PN)}`);
        assert.equal(m3.messages.find((m) => m.id === s3.json.id)?.status, 3, 'fast delivery receipt is not overwritten by SERVER_ACK');

        // 4. Baileys v7 group message-receipt.update uses readTimestamp/playedTimestamp (no receipt.type)
        const s4 = await ctx.post('/api/send', { jid: GRP_JID, text: 'Group ping' });
        assert.equal(s4.status, 200);
        const grpMsgId = s4.json.id;
        ctx.handle.handleReceiptUpdate([{
            key: { remoteJid: GRP_JID, id: grpMsgId, fromMe: true },
            receipt: { userJid: ENDURANCE_PN, readTimestamp: baseSec + 90 },
        }]);
        const m4 = await ctx.get(`/api/messages?jid=${encodeURIComponent(GRP_JID)}`);
        assert.equal(m4.messages.find((m) => m.id === grpMsgId)?.status, 4, 'group receipt with readTimestamp upgrades status to READ (4)');
    } finally {
        await ctx.cleanup(false);
    }

    // 5. Startup self-heal: legacy device-suffixed webchat_meta row merges into clean chat_jid on reopen
    const { createWebChatStore } = require('../utils/webChatStore');
    const dbPath = path.join(dir, 'webchat.sqlite');
    const pbPath = path.join(dir, 'phonebook.json');
    const st1 = createWebChatStore({ dbPath, phonebookPath: pbPath, log: () => {} });
    await st1.ready;
    st1.setMsgMeta('2348099998888@s.whatsapp.net', 'LEGACY_M1', { status: 2 });
    st1.setMsgMeta('2348099998888:0@s.whatsapp.net', 'LEGACY_M1', { status: 4 });
    st1.flush();
    st1.close();

    const st2 = createWebChatStore({ dbPath, phonebookPath: pbPath, log: () => {} });
    await st2.ready;
    assert.equal(st2.getMsgMeta('2348099998888@s.whatsapp.net', 'LEGACY_M1')?.status, 4, 'startup repair promotes legacy :0 receipt status into clean JID');
    assert.equal(st2.getMsgMeta('2348099998888:0@s.whatsapp.net', 'LEGACY_M1'), null, 'startup repair removes ghost :0 meta row');
    st2.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('Blocklist live sync: LID-only/device-suffixed blocklist.update unblock and on-demand fetchBlocklist reconciliation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-block-sync-'));
    const GLORY_PN = '2349152235059@s.whatsapp.net';
    const GLORY_LID = '14755556666@lid';
    const OTHER_PN = '2348077778888@s.whatsapp.net';
    const baseSec = Math.floor(Date.now() / 1000) - 60;
    let serverBlocklist = [GLORY_PN, OTHER_PN];
    let fetchCalls = 0;

    const mockSock = {
        user: { id: '2348000000000:1@s.whatsapp.net', name: 'Me' },
        authState: { creds: { me: { id: '2348000000000@s.whatsapp.net', name: 'Me' } } },
        signalRepository: {
            lidMapping: {
                async getPNForLID(lid) {
                    if (lid === GLORY_LID) return GLORY_PN;
                    return null;
                },
            },
        },
        async fetchBlocklist() {
            fetchCalls++;
            return [...serverBlocklist];
        },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        // Seed Glory & Other chats and mark both blocked
        ctx.handle.logMessage({
            key: { id: 'G_1', remoteJid: GLORY_PN, fromMe: true },
            message: { conversation: 'Okay' },
            messageTimestamp: baseSec,
        });
        ctx.handle.logMessage({
            key: { id: 'O_1', remoteJid: OTHER_PN, fromMe: false },
            message: { conversation: 'Hey' },
            messageTimestamp: baseSec + 1,
        });
        ctx.handle.handleBlocklist([GLORY_PN, OTHER_PN], 'set');

        // Confirm Glory is initially blocked (serverBlocklist still contains GLORY_PN)
        let gloryMsgs = await ctx.get(`/api/messages?jid=${encodeURIComponent(GLORY_PN)}`);
        assert.equal(gloryMsgs.blocked, true, 'Glory starts blocked');

        // Scenario A: Primary phone unblocks Glory; WhatsApp emits blocklist.update with device-suffixed LID only
        // (lid_map does NOT yet have GLORY_LID -> GLORY_PN, so handleBlocklist resolves via sock.signalRepository.lidMapping)
        serverBlocklist = [OTHER_PN];
        ctx.handle.handleBlocklist([`${GLORY_LID.split('@')[0]}:0@lid`], 'remove');
        await new Promise((r) => setTimeout(r, 80));

        gloryMsgs = await ctx.get(`/api/messages?jid=${encodeURIComponent(GLORY_PN)}`);
        assert.equal(gloryMsgs.blocked, false, 'LID-only blocklist.update remove clears PN blocked flag immediately');
        let chats = await ctx.get('/api/chats');
        assert.equal(chats.chats.find((c) => c.jid === GLORY_PN)?.blocked, false, 'chat list clears blocked flag for Glory');
        assert.equal(chats.chats.find((c) => c.jid === OTHER_PN)?.blocked, true, 'other blocked contact remains blocked');

        // Scenario B: Primary phone unblocks Other WITHOUT any blocklist.update event reaching Baileys
        // (e.g. md_blocklist_v2 hash-only notification or missed push). Opening the chat reconciles on demand.
        serverBlocklist = [];
        const beforeCalls = fetchCalls;
        await ctx.handle.refreshBlocklist(mockSock, { force: true });
        assert.ok(fetchCalls > beforeCalls, 'refreshBlocklist queries authoritative fetchBlocklist');
        const otherMsgs = await ctx.get(`/api/messages?jid=${encodeURIComponent(OTHER_PN)}`);
        assert.equal(otherMsgs.blocked, false, 'authoritative blocklist refresh unblocks Other');

        // Scenario C: Re-flag Other locally (simulate missed push with stale lastBlocklistSyncAt) and verify
        // GET /api/messages reconciles when refreshBlocklist is eligible (force test via fresh harness below).
        chats = await ctx.get('/api/chats');
        assert.equal(chats.chats.find((c) => c.jid === OTHER_PN)?.blocked, false);
    } finally {
        await ctx.cleanup(true);
    }

    // Fresh harness to verify GET /api/messages itself triggers on-demand fetchBlocklist when a blocked chat is opened
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-block-ondemand-'));
    let onDemandFetches = 0;
    const mockSock2 = {
        user: { id: '2348000000000:1@s.whatsapp.net', name: 'Me' },
        authState: { creds: { me: { id: '2348000000000@s.whatsapp.net', name: 'Me' } } },
        async fetchBlocklist() {
            onDemandFetches++;
            return []; // Contact was already unblocked on main WhatsApp
        },
    };
    const ctx2 = await startHarness({ sockRef: { current: mockSock2 }, dbDir: dir2 });
    try {
        ctx2.handle.logMessage({
            key: { id: 'G_OD', remoteJid: GLORY_PN, fromMe: true },
            message: { conversation: 'Okay' },
            messageTimestamp: baseSec,
        });
        // Local flag still thinks Glory is blocked (stale from earlier session)
        ctx2.handle.handleBlocklist([GLORY_PN], 'set');
        // Opening Glory's chat reconciles against WhatsApp's authoritative blocklist on the very first load!
        const r = await ctx2.get(`/api/messages?jid=${encodeURIComponent(GLORY_PN)}`);
        assert.equal(onDemandFetches, 1, 'opening a locally-blocked chat triggers on-demand fetchBlocklist');
        assert.equal(r.blocked, false, 'GET /api/messages returns unblocked on the very first load');
    } finally {
        await ctx2.cleanup(true);
    }
});

test('Raw CB:receipt handler (type=inactive, multi-child batched <list><item/>, safety guards) & alias/retry messageStore lookup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-raw-receipt-'));
    const BIZ_PN = '2348066667777@s.whatsapp.net';
    const ME_PN = '2348000000000@s.whatsapp.net';
    const baseSec = Math.floor(Date.now() / 1000) - 60;
    let seq = 0;

    const mockSock = {
        user: { id: `${ME_PN.split('@')[0]}:1@s.whatsapp.net`, name: 'Me' },
        authState: { creds: { me: { id: ME_PN, name: 'Me' } } },
        async sendMessage(jid, payload) {
            const id = `RAW_${++seq}`;
            return {
                key: { id, remoteJid: jid, fromMe: true },
                message: { conversation: payload.text || '' },
                messageTimestamp: baseSec + seq * 5,
            };
        },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        // Send 4 rapid messages like 😬, Hmm, Ok, Test 401
        const r1 = await ctx.post('/api/send', { jid: BIZ_PN, text: 'Hmm' });
        const r2 = await ctx.post('/api/send', { jid: BIZ_PN, text: 'Ok' });
        const r3 = await ctx.post('/api/send', { jid: BIZ_PN, text: 'Test 401' });
        const r4 = await ctx.post('/api/send', { jid: BIZ_PN, text: 'Still pending retry' });

        // Also seed an incoming message from recipient
        ctx.handle.logMessage({
            key: { id: 'IN_SHARP', remoteJid: BIZ_PN, fromMe: false },
            message: { conversation: 'Sharp' },
            messageTimestamp: baseSec,
        });

        // 1. type="inactive" from recipient's backgrounded WhatsApp Business device -> DELIVERY_ACK (3)
        const u1 = ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: `${BIZ_PN.split('@')[0]}:0@s.whatsapp.net`, id: r1.json.id, type: 'inactive', t: String(baseSec + 20) },
        });
        assert.equal(u1, 1);

        // 2. Batched receipt where <list> is content[1] (preceded by another node) plus direct <item/>
        const u2 = ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: `${BIZ_PN.split('@')[0]}:2@s.whatsapp.net`, id: r2.json.id, t: String(baseSec + 25) },
            content: [
                { tag: 'device-identity', attrs: {} },
                { tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { id: r3.json.id } }] },
            ],
        });
        assert.equal(u2, 2);

        // 3. Safety guards: retry receipt & own-device inactive/read-self MUST NOT upgrade r4
        ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: BIZ_PN, id: r4.json.id, type: 'retry', t: String(baseSec + 30) },
        });
        ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: `${ME_PN.split('@')[0]}:5@s.whatsapp.net`, recipient: BIZ_PN, id: r4.json.id, type: 'inactive', t: String(baseSec + 31) },
        });
        ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: `${ME_PN.split('@')[0]}:5@s.whatsapp.net`, recipient: BIZ_PN, id: r4.json.id, type: 'read-self', t: String(baseSec + 32) },
        });
        // Incoming message receipt must not turn IN_SHARP into an outgoing tick
        ctx.handle.handleRawReceipt({
            tag: 'receipt',
            attrs: { from: BIZ_PN, id: 'IN_SHARP', type: 'read', t: String(baseSec + 33) },
        });

        const res = await ctx.get(`/api/messages?jid=${encodeURIComponent(BIZ_PN)}`);
        const byId = new Map(res.messages.map((m) => [m.id, m]));
        assert.equal(byId.get(r1.json.id)?.status, 3, 'type=inactive from recipient upgrades Hmm to ✓✓ (3)');
        assert.equal(byId.get(r2.json.id)?.status, 3, 'batched receipt attrs.id upgrades Ok to ✓✓ (3)');
        assert.equal(byId.get(r3.json.id)?.status, 3, 'batched receipt content[1] <list><item/> upgrades Test 401 to ✓✓ (3)');
        assert.equal(byId.get(r4.json.id)?.status, 2, 'retry & own-device inactive/read-self do NOT falsely upgrade r4');
        assert.equal(byId.get('IN_SHARP')?.status, null, 'incoming message never gets outgoing status');

        // 4. messageStore retry lookup: device-suffixed key & cross-LID getMessageById both succeed
        const { createMessageStore } = require('../utils/messageStore');
        const ms = createMessageStore();
        ms.storeMessage(BIZ_PN, { key: { id: 'RETRY_1', remoteJid: BIZ_PN, fromMe: true }, message: { conversation: 'Hmm' } });
        assert.equal(ms.getMessageForKey({ id: 'RETRY_1', remoteJid: `${BIZ_PN.split('@')[0]}:0@s.whatsapp.net` })?.message?.conversation, 'Hmm');
        assert.equal(ms.getMessageById('RETRY_1')?.message?.conversation, 'Hmm');
    } finally {
        await ctx.cleanup(true);
    }
});

test('Status viewer API merges LID/PN/device posters, hydrates media & colored text, and updates statusViewed rings', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-status-viewer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const HOPE_PN = '2348011122233@s.whatsapp.net';
    const HOPE_LID = '1555000111222@lid';
    const HOPE_DEV_PN = '2348011122233:14@s.whatsapp.net';
    const nowSec = Math.floor(Date.now() / 1000);
    const readCalls = [];

    const mockSock = {
        user: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' },
        authState: { creds: { me: { id: '2348158109977:12@s.whatsapp.net', lid: '79887280914666:12@lid', name: 'Me' } } },
        async readMessages(keys) { readCalls.push(keys); },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        // Link Hope's LID <-> PN via lid-mapping.update and save her contact name + DM chat row
        ctx.handle.handleLidMapping({ lid: HOPE_LID, pn: HOPE_PN });
        ctx.handle.handleContacts([{ id: HOPE_PN, lid: HOPE_LID, name: 'Hope' }], 'sync');
        ctx.handle.logMessage({
            key: { id: 'DM_HOPE_1', remoteJid: HOPE_PN, fromMe: false },
            message: { conversation: 'Hey!' },
            messageTimestamp: nowSec - 600,
            pushName: 'Hope',
        });

        // 1. Captionless photo status posted under LID (must hydrate media & NOT leak "[Photo]" into caption)
        const stPhoto = {
            key: { id: 'ST_PHOTO_1', remoteJid: 'status@broadcast', participant: HOPE_LID, fromMe: false },
            message: { imageMessage: { mimetype: 'image/jpeg', url: 'https://example.test/p.enc' } },
            messageTimestamp: nowSec - 300,
            pushName: 'Hope',
        };
        // 2. Video status with caption posted under LID
        const stVideo = {
            key: { id: 'ST_VIDEO_2', remoteJid: 'status@broadcast', participant: HOPE_LID, fromMe: false },
            message: { videoMessage: { mimetype: 'video/mp4', caption: 'Weekend vibes', url: 'https://example.test/v.enc' } },
            messageTimestamp: nowSec - 200,
            pushName: 'Hope',
        };
        // 3. Colored text status posted under device-suffixed PN
        const stText = {
            key: { id: 'ST_TEXT_3', remoteJid: 'status@broadcast', participant: HOPE_DEV_PN, fromMe: false },
            message: {
                extendedTextMessage: {
                    text: 'Grateful always!',
                    backgroundArgb: 0xFF2B6CB0,
                    textArgb: 0xFFFFFFFF,
                },
            },
            messageTimestamp: nowSec - 100,
            pushName: 'Hope',
        };
        ctx.handle.logMessage(stPhoto);
        ctx.handle.logMessage(stVideo);
        ctx.handle.logMessage(stText);

        // Chat list ring shows active unviewed status on canonical PN chat
        const chatsBefore = await ctx.get('/api/chats');
        const hopeChatBefore = chatsBefore.chats.find((c) => c.jid === HOPE_PN);
        assert.equal(hopeChatBefore?.hasStatus, true, 'chat row shows status ring');
        assert.equal(hopeChatBefore?.statusViewed, false, 'status ring starts unviewed');

        // /api/updates merges LID + device-PN into ONE canonical poster entry
        const updBefore = await ctx.get('/api/updates');
        const hopePosters = updBefore.statuses.filter((s) => s.sender === HOPE_PN || s.sender === HOPE_LID || s.sender === HOPE_DEV_PN);
        assert.equal(hopePosters.length, 1, 'LID + PN status posters merge into a single entry');
        assert.equal(hopePosters[0].sender, HOPE_PN);
        assert.equal(hopePosters[0].name, 'Hope');
        assert.equal(hopePosters[0].count, 3);
        assert.equal(hopePosters[0].unread, 3);

        // Querying /api/updates/status by canonical PN (as the Chats list ring does!) finds all 3 items with hydrated media/bgColor
        const stRes = await ctx.get(`/api/updates/status?sender=${encodeURIComponent(HOPE_PN)}`);
        assert.equal(stRes.ok, true);
        assert.equal(stRes.sender, HOPE_PN);
        assert.equal(stRes.name, 'Hope');
        assert.equal(stRes.firstUnreadIndex, 0);
        assert.equal(stRes.items.length, 3);

        assert.equal(stRes.items[0].id, 'ST_PHOTO_1');
        assert.deepStrictEqual(stRes.items[0].media, { kind: 'image', mime: 'image/jpeg' });
        assert.equal(stRes.items[0].text, '', 'captionless photo status does not show [Photo] placeholder');

        assert.equal(stRes.items[1].id, 'ST_VIDEO_2');
        assert.deepStrictEqual(stRes.items[1].media, { kind: 'video', mime: 'video/mp4' });
        assert.equal(stRes.items[1].text, 'Weekend vibes');

        assert.equal(stRes.items[2].id, 'ST_TEXT_3');
        assert.equal(stRes.items[2].media, undefined);
        assert.equal(stRes.items[2].text, 'Grateful always!');
        assert.equal(stRes.items[2].bgColor, '#2b6cb0');
        assert.equal(stRes.items[2].textColor, '#ffffff');

        // Viewing via canonical PN sends exact stored participant JIDs (LID & device-PN) to WhatsApp
        const viewedRes = await ctx.post('/api/updates/viewed', { sender: HOPE_PN });
        assert.equal(viewedRes.status, 200);
        assert.equal(viewedRes.json.viewed, 3);
        const flatKeys = readCalls.flat();
        assert.equal(flatKeys.find((k) => k.id === 'ST_PHOTO_1')?.participant, HOPE_LID);
        assert.equal(flatKeys.find((k) => k.id === 'ST_VIDEO_2')?.participant, HOPE_LID);
        assert.equal(flatKeys.find((k) => k.id === 'ST_TEXT_3')?.participant, HOPE_DEV_PN);

        // After viewing: unread drops to 0 and chat-list ring transitions to statusViewed=true
        const updAfter = await ctx.get('/api/updates');
        assert.equal(updAfter.statuses.find((s) => s.sender === HOPE_PN)?.unread, 0);
        const chatsAfter = await ctx.get('/api/chats');
        const hopeChatAfter = chatsAfter.chats.find((c) => c.jid === HOPE_PN);
        assert.equal(hopeChatAfter?.hasStatus, true);
        assert.equal(hopeChatAfter?.statusViewed, true, 'chat row ring turns viewed after watching statuses');
    } finally {
        await ctx.cleanup(true);
    }
});

test('Call history parity: peer attribution (never self-chat), terminate/reject/timeout missed calls, accepted_elsewhere, stub dedup, group calls & DB self-heal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webchat-calls-'));
    const ME_PN = '2348011110000@s.whatsapp.net';
    const ME_DEV = '2348011110000:12@s.whatsapp.net';
    const ME_LID = '900011110000@lid';
    const WIFEY_PN = '2348099998888@s.whatsapp.net';
    const WIFEY_LID = '800099998888@lid';
    const FRIEND_PN = '2348077776666@s.whatsapp.net';
    const GROUP_JID = '12036309988776655@g.us';
    const nowSec = Math.floor(Date.now() / 1000);

    // Pre-seed a polluted SQLite database mimicking pre-fix VPS state:
    //  - A real note in self-chat + a bogus CALL-OLDSELF missed-call row inside self-chat
    //  - A bogus webchat_calls entry pointing to self-chat
    //  - A historical missed video call message in Friend's chat with no webchat_calls row
    {
        const pre = createWebChatStore({
            dbPath: path.join(dir, 'webchat.db'),
            phonebookPath: path.join(dir, 'phonebook.json'),
            log: () => {},
        });
        await pre.ready;
        pre.logMessage({
            key: { id: 'SELF_REAL_1', remoteJid: ME_PN, fromMe: true },
            message: { conversation: 'My real saved note' },
            messageTimestamp: nowSec - 7200,
        });
        pre.logMessage({
            key: { id: 'CALL-OLDSELF', remoteJid: ME_PN, fromMe: false },
            message: { callLogMessage: { isVideo: false } },
            messageTimestamp: nowSec - 3600,
        });
        pre.recordCall('OLDSELF', ME_PN, 'incoming', 'missed', false, (nowSec - 3600) * 1000, true);
        pre.logMessage({
            key: { id: 'HIST_VID_1', remoteJid: FRIEND_PN, fromMe: false },
            messageStubType: 41, // CALL_MISSED_VIDEO
            messageTimestamp: nowSec - 1800,
        });
        pre.flush();
        pre.close();
    }

    const mockSock = {
        user: { id: ME_DEV, lid: ME_LID, name: 'impeccable' },
        authState: { creds: { me: { id: ME_DEV, lid: ME_LID, name: 'impeccable' } } },
    };

    const ctx = await startHarness({ sockRef: { current: mockSock }, dbDir: dir });
    try {
        ctx.handle.handleContacts([
            { id: WIFEY_PN, name: 'Wifey ❤️😍🥰' },
            { id: FRIEND_PN, name: 'Best Friend' },
        ]);
        // Seed an active status from Wifey so /api/calls can also expose her status ring.
        ctx.handle.logMessage({
            key: { id: 'WIFEY_ST_1', remoteJid: 'status@broadcast', participant: WIFEY_PN, fromMe: false },
            message: { conversation: 'Busy evening!' },
            messageTimestamp: nowSec - 120,
        });

        // 1) 10:18 PM — Wifey calls, rings, Wifey hangs up before answer (<terminate> without reason="timeout")
        const t1 = (nowSec - 300) * 1000;
        ctx.handle.handleRawCall({
            tag: 'call',
            attrs: { from: WIFEY_LID, t: String(Math.floor(t1 / 1000)) },
            content: [{ tag: 'offer', attrs: { 'call-id': 'W1', 'call-creator': WIFEY_LID, caller_pn: WIFEY_PN } }],
        });
        ctx.handle.logCall({ id: 'W1', chatId: WIFEY_LID, from: WIFEY_LID, callerPn: WIFEY_PN, status: 'offer', isVideo: false, date: new Date(t1) });
        ctx.handle.handleRawCall({
            tag: 'call',
            attrs: { from: WIFEY_LID, t: String(Math.floor((t1 + 15000) / 1000)) },
            content: [{ tag: 'terminate', attrs: { 'call-id': 'W1', 'call-creator': WIFEY_LID } }],
        });
        ctx.handle.logCall({ id: 'W1', chatId: WIFEY_LID, from: WIFEY_LID, status: 'terminate', isVideo: false, date: new Date(t1 + 15000) });

        // 2) 10:20 PM — Wifey calls, declined on primary phone -> WhatsApp mirrors <reject> with attrs.from = ME_PN!
        const t2 = (nowSec - 180) * 1000;
        ctx.handle.logCall({ id: 'W2', chatId: WIFEY_LID, from: WIFEY_LID, callerPn: WIFEY_PN, status: 'offer', isVideo: false, date: new Date(t2) });
        ctx.handle.logCall({ id: 'W2', chatId: ME_PN, from: ME_PN, status: 'reject', isVideo: false, date: new Date(t2 + 8000) });

        // 3) 10:22 PM — Wifey calls, rings out (timeout) with chatId=ME_PN + Baileys' internal CALL_MISSED_VOICE stub!
        const t3 = (nowSec - 60) * 1000;
        ctx.handle.logCall({ id: 'W3', chatId: ME_PN, from: WIFEY_LID, callerPn: WIFEY_PN, status: 'timeout', isVideo: false, date: new Date(t3) });
        // Baileys' internal messages-recv.ts:2575 emits a stub using remoteJid = call.chatId (ME_PN) and id = 'W3'
        ctx.handle.logMessage({
            key: { id: 'W3', remoteJid: ME_PN, fromMe: false },
            messageStubType: 40, // CALL_MISSED_VOICE
            messageTimestamp: Math.floor(t3 / 1000),
        });

        // 4) Answered on primary phone -> mirror <terminate reason="accepted_elsewhere"/> MUST become 'answered', NOT 'missed'!
        const t4 = (nowSec - 30) * 1000;
        ctx.handle.logCall({ id: 'W4', chatId: WIFEY_LID, from: WIFEY_LID, callerPn: WIFEY_PN, status: 'offer', isVideo: false, date: new Date(t4) });
        ctx.handle.handleRawCall({
            tag: 'call',
            attrs: { from: ME_PN, t: String(Math.floor((t4 + 5000) / 1000)) },
            content: [{ tag: 'terminate', attrs: { 'call-id': 'W4', 'call-creator': WIFEY_LID, reason: 'accepted_elsewhere' } }],
        });
        ctx.handle.logCall({ id: 'W4', chatId: ME_PN, from: WIFEY_LID, status: 'terminate', isVideo: false, date: new Date(t4 + 5000) });

        // 5) Group video call appears in Calls tab with isGroup=true
        const t5 = (nowSec - 15) * 1000;
        ctx.handle.logCall({ id: 'GRP1', chatId: GROUP_JID, groupJid: GROUP_JID, from: FRIEND_PN, status: 'timeout', isGroup: true, isVideo: true, date: new Date(t5) });

        // Check self-chat `(You)`: healed on first /api/chats call, ZERO missed calls, real preview restored!
        const chatsRes = await ctx.get('/api/chats');
        const selfChat = chatsRes.chats.find((c) => c.jid === ME_PN);
        assert.ok(selfChat, 'self-chat exists');
        assert.equal(selfChat.preview, 'My real saved note', 'self-chat preview restored after purging bogus missed call');

        const selfMsgs = await ctx.get('/api/messages?jid=' + encodeURIComponent(ME_PN));
        const selfCallMsgs = selfMsgs.messages.filter((m) => m.callLog || String(m.id).startsWith('CALL-'));
        assert.equal(selfCallMsgs.length, 0, 'self-chat has ZERO missed-call bubbles');

        // Check Wifey's chat: EXACTLY 3 missed voice calls (W1, W2, W3), ZERO duplicates, NO false bubble for W4!
        const wifeyMsgs = await ctx.get('/api/messages?jid=' + encodeURIComponent(WIFEY_PN));
        const wifeyCallMsgs = wifeyMsgs.messages.filter((m) => m.callLog);
        assert.equal(wifeyCallMsgs.length, 3, 'Wifey chat shows all 3 missed voice calls (10:18, 10:20, 10:22) with zero duplicates');
        assert.deepStrictEqual(
            wifeyCallMsgs.map((m) => m.id).sort(),
            ['CALL-W1', 'CALL-W2', 'CALL-W3']
        );
        for (const cm of wifeyCallMsgs) {
            assert.equal(cm.text, '📞 Missed voice call');
            assert.equal(cm.callLog.isVideo, false);
            assert.equal(cm.callLog.outcome, 'missed');
            assert.equal(cm.callLog.direction, 'incoming');
            assert.equal(cm.callLog.missed, true);
            assert.ok(cm.ts > 1e12 && cm.ts < 2e12, 'missed call timestamp is in valid milliseconds (not microseconds)');
        }

        // Check /api/calls: zero self-chat calls, all 4 Wifey calls with exact outcomes, historical video call backfilled, group call included!
        const callsRes = await ctx.get('/api/calls');
        assert.equal(callsRes.ok, true);
        assert.equal(callsRes.calls.some((c) => c.jid === ME_PN || c.id === 'OLDSELF'), false, 'no self-chat rows in /api/calls');

        const byId = new Map(callsRes.calls.map((c) => [c.id, c]));
        assert.equal(byId.get('W1')?.jid, WIFEY_PN);
        assert.equal(byId.get('W1')?.outcome, 'missed');
        assert.equal(byId.get('W1')?.hasStatus, true);
        assert.equal(byId.get('W2')?.jid, WIFEY_PN);
        assert.equal(byId.get('W2')?.outcome, 'missed');
        assert.equal(byId.get('W3')?.jid, WIFEY_PN);
        assert.equal(byId.get('W3')?.outcome, 'missed');
        assert.equal(byId.get('W4')?.jid, WIFEY_PN);
        assert.equal(byId.get('W4')?.outcome, 'answered', 'accepted_elsewhere recorded as answered, not missed');
        assert.equal(byId.get('HIST_VID_1')?.jid, FRIEND_PN);
        assert.equal(byId.get('HIST_VID_1')?.isVideo, true);
        assert.equal(byId.get('HIST_VID_1')?.outcome, 'missed', 'historical CALL_MISSED_VIDEO stub backfilled into Calls tab');
        assert.equal(byId.get('GRP1')?.jid, GROUP_JID);
        assert.equal(byId.get('GRP1')?.isGroup, true);
        assert.equal(byId.get('GRP1')?.isVideo, true);
    } finally {
        await ctx.cleanup(true);
    }
});











