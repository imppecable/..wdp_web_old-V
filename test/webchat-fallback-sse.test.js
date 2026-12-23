'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

process.env.WEB_PASSWORD = process.env.WEB_PASSWORD || 'test-pass';

const { attachChatUI } = require('../utils/webChat');
const { createMessageStore } = require('../utils/messageStore');
const { createWebChatStore } = require('../utils/webChatStore');

test('sql.js WASM fallback boots without native SQLite and persists across restart', async () => {
    const prev = process.env.JUNE_FORCE_SQLJS;
    process.env.JUNE_FORCE_SQLJS = '1';
    try {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-sqljs-'));
        const dbPath = path.join(dir, 'webchat.db');
        const phonebookPath = path.join(dir, 'pb.json');

        const store1 = createWebChatStore({ dbPath, phonebookPath, log: () => {} });
        assert.equal(store1.driver, 'sql.js');
        // Write even BEFORE WASM finishes resolving to prove queued writes replay cleanly
        store1.logMessage({
            key: { id: 'M1', remoteJid: '2348111111111@s.whatsapp.net', fromMe: false },
            message: { conversation: 'queued before wasm ready' },
            messageTimestamp: 1700000000,
            pushName: 'Amaka',
        });
        await store1.ready;

        store1.logMessage({
            key: { id: 'M2', remoteJid: '2348111111111@s.whatsapp.net', fromMe: true },
            message: { conversation: 'written after wasm ready' },
            messageTimestamp: 1700000010,
        });
        store1.setRead('2348111111111@s.whatsapp.net', 1700000010000);
        store1.close();

        assert.ok(fs.existsSync(dbPath), 'webchat.db persisted by sql.js fallback');

        // Reopen in a fresh store instance (simulating bot restart)
        const store2 = createWebChatStore({ dbPath, phonebookPath, log: () => {} });
        await store2.ready;
        const hits1 = store2.search('queued before wasm', 10);
        const hits2 = store2.search('written after wasm', 10);
        assert.equal(hits1.length, 1);
        assert.equal(hits2.length, 1);
        assert.equal(store2.getRead('2348111111111@s.whatsapp.net'), 1700000010000);
        store2.close();
    } finally {
        if (prev === undefined) delete process.env.JUNE_FORCE_SQLJS;
        else process.env.JUNE_FORCE_SQLJS = prev;
    }
});

test('static modular assets and real-time /api/events SSE stream work', async (t) => {
    const app = express();
    const store = createMessageStore({ maxPerChat: 50, maxChats: 20 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-sse-'));
    const chatStore = createWebChatStore({
        dbPath: path.join(dir, 'webchat.db'),
        phonebookPath: path.join(dir, 'pb.json'),
        log: () => {},
    });
    const handle = attachChatUI(app, {
        getSock: () => ({ user: { id: '2348000000000:1@s.whatsapp.net' } }),
        getBotState: () => 'connected',
        store,
        chatStore,
        log: () => {},
    });

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    t.after(() => {
        server.close();
        chatStore.close();
    });

    // Unauthenticated SSE returns 401
    const unauth = await fetch(`${base}/api/events`);
    assert.equal(unauth.status, 401);

    // Modular assets load cleanly
    for (const asset of [
        '/webchat-assets/css/tokens.css',
        '/webchat-assets/css/layout.css',
        '/webchat-assets/css/components.css',
        '/webchat-assets/js/app.js',
        '/webchat-assets/js/chatList.js',
        '/webchat-assets/js/messages.js',
    ]) {
        const r = await fetch(`${base}${asset}`);
        assert.equal(r.status, 200, `${asset} returns 200`);
        assert.ok(r.headers.get('etag'), `${asset} sets ETag`);
    }

    // Login and subscribe to SSE
    const login = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: process.env.WEB_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
        headers: { cookie },
        signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let received = '';

    // Trigger an incoming message and verify SSE pushes it immediately
    handle.logMessage({
        key: { id: 'SSE-1', remoteJid: '2348111111111@s.whatsapp.net', fromMe: false },
        message: { conversation: 'hello over sse' },
        messageTimestamp: Math.floor(Date.now() / 1000),
        pushName: 'Friend',
    });

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !received.includes('event: message')) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
    }
    ac.abort();
    assert.ok(received.includes('event: message'), `expected SSE message event, got: ${received}`);
    assert.ok(received.includes('2348111111111@s.whatsapp.net'));
});
