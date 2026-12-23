'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const {
    createChannelStatusAutoReactor,
    buildReactionNode,
    generateReactionId,
    DEFAULT_STATUS_LIKE_EMOJI,
} = require('../../utils/channelStatusAutoReact');

const T = 1800000000000;
const CHANNEL = '120363123456789000@newsletter';

function fixture({
    enabled = true,
    current = true,
    seen = new Map(),
    delay = async () => {},
    ws,
    debug,
} = {}) {
    const sent = [];
    const warnings = [];
    const state = { enabled, current, time: T };
    let seq = 0;
    const sock = {
        sendNode: async node => sent.push(node),
        ...(ws ? { ws } : {}),
    };
    const handle = createChannelStatusAutoReactor({
        sock,
        shouldReact: () => state.enabled,
        isCurrent: () => state.current,
        seen,
        now: () => state.time,
        delay,
        makeId: () => `3EB0TESTREACT00000000${++seq}`,
        warn: msg => warnings.push(msg),
        ...(debug ? { debug } : {}),
    });
    return { sent, warnings, state, sock, handle, seen };
}

function status(extra = {}) {
    return {
        id: 'stanza-id',
        channelJid: CHANNEL,
        type: 'text',
        serverId: '312',
        messageTimestamp: T / 1000,
        offline: false,
        ...extra,
    };
}

test('global auto-react directly sends WA Web channel status like stanza with green heart', async () => {
    const f = fixture();
    await f.handle(status({ type: 'media', serverId: '136' }));
    assert.deepEqual(f.sent, [
        {
            tag: 'status',
            attrs: {
                to: CHANNEL,
                id: '3EB0TESTREACT000000001',
                server_id: '136',
                type: 'reaction',
            },
            content: [
                {
                    tag: 'reaction',
                    attrs: { code: DEFAULT_STATUS_LIKE_EMOJI },
                },
            ],
        },
    ]);
});

test('generateReactionId matches WA Web 22-char 3EB0 uppercase hex format', () => {
    const id = generateReactionId();
    assert.match(id, /^3EB0[0-9A-F]{18}$/);
    assert.notEqual(id, generateReactionId());
});

test('buildReactionNode defaults invalid or blank emoji to green heart', () => {
    for (const bad of ['', '   ', null, undefined, 123]) {
        const node = buildReactionNode({ jid: CHANNEL, serverId: '139', emoji: bad, reactionId: '3EB0FIXED' });
        assert.equal(node.content[0].attrs.code, DEFAULT_STATUS_LIKE_EMOJI);
    }
});

test('debug mode observes server reaction ack and removes listener cleanly', async () => {
    const ws = new EventEmitter();
    const logs = [];
    const f = fixture({ ws, debug: msg => logs.push(msg) });
    f.sock.sendNode = async node => {
        f.sent.push(node);
        setImmediate(() => {
            ws.emit('CB:ack', {
                tag: 'ack',
                attrs: { from: CHANNEL, class: 'status', id: node.attrs.id, server_id: '312' },
            });
        });
    };
    await f.handle(status());
    assert.equal(f.sent.length, 1);
    assert.equal(ws.listenerCount('CB:ack'), 0);
    assert.ok(logs.some(line => line.includes('react ack') && line.includes('error=none')));
});

test('missing or non-positive serverId, reaction stanzas, own, invalid, stale or old offline are skipped', async () => {
    const f = fixture();
    for (const change of [
        { serverId: undefined },
        { serverId: '' },
        { serverId: '0' },
        { serverId: '-5' },
        { serverId: 'abc' },
        { type: 'reaction' },
        { id: '' },
        { channelJid: 'status@broadcast' },
        { channelJid: 'abc@newsletter' },
        { fromMe: true },
        { key: { fromMe: true } },
        { messageTimestamp: undefined },
        { messageTimestamp: 0 },
        { messageTimestamp: (T - 86400001) / 1000 },
        { messageTimestamp: (T + 60001) / 1000 },
        { offline: true, messageTimestamp: (T - 120001) / 1000 },
    ]) {
        await f.handle(status(change));
    }
    assert.equal(f.sent.length, 0);
});

test('auto-react off, group-only react, or stale socket sends nothing', async () => {
    for (const options of [{ enabled: false }, { current: false }]) {
        const f = fixture(options);
        await f.handle(status());
        assert.equal(f.sent.length, 0);
    }
    const groupOnly = { react: false, groupReact: true };
    const f = fixture({ enabled: Boolean(groupOnly.react || (false && groupOnly.groupReact)) });
    await f.handle(status());
    assert.equal(f.sent.length, 0);
});

test('concurrent duplicates are suppressed and shared cache deduplicates reconnects', async () => {
    const seen = new Map();
    const a = fixture({ seen });
    const b = fixture({ seen });
    await Promise.all([a.handle(status({ offline: true })), a.handle(status({ offline: true }))]);
    await b.handle(status());
    await b.handle(status({ channelJid: '222@newsletter' }));
    assert.equal(a.sent.length, 1);
    assert.equal(b.sent.length, 1);
});

test('failure allows retry and warning never exposes channel data, IDs or paths', async () => {
    const f = fixture();
    let calls = 0;
    f.sock.sendNode = async () => {
        if (++calls === 1) throw new Error('secret /private/path');
    };
    await f.handle(status());
    await f.handle(status());
    assert.equal(calls, 2);
    assert.equal(f.warnings.length, 1);
    assert.doesNotMatch(f.warnings[0], /secret|private|stanza-id|120363|\//);
});

test('settings and socket are rechecked after delay before sending reaction', async () => {
    for (const property of ['enabled', 'current']) {
        let release;
        const waiting = new Promise(r => { release = r; });
        const f = fixture({ delay: () => waiting });
        const pending = f.handle(status());
        f.state[property] = false;
        release();
        await pending;
        assert.equal(f.sent.length, 0, property);
        assert.equal(f.seen.size, 0, property);
    }
});

test('missing sendNode fails closed without leaking identifiers', async () => {
    const warnings = [];
    const handle = createChannelStatusAutoReactor({
        sock: {},
        shouldReact: () => true,
        now: () => T,
        delay: async () => {},
        warn: m => warnings.push(m),
    });
    await handle(status());
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /120363|stanza-id|\//);
});
