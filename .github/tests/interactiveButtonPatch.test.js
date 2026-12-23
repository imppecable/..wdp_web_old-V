'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
    patchMessageBeforeSending,
    patchInteractiveForDevice,
    toCopyOfferMessage,
    normalizeNativeFlowMessage,
    isLinkedDeviceJid,
} = require('../../utils/interactiveButtonPatch');
const { sendButtons, sendInteractiveMessage } = require('../../utils/juneButtons');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
    }
}

function makeInteractiveMsg({
    body = 'hello',
    footer,
    header,
    buttons = [],
    messageParamsJson = '{}',
    messageVersion,
    contextInfo,
    messageContextInfo,
} = {}) {
    const flow = { buttons };
    if (messageParamsJson !== undefined) flow.messageParamsJson = messageParamsJson;
    if (messageVersion !== undefined) flow.messageVersion = messageVersion;

    const interactiveMessage = {
        body: { text: body },
        nativeFlowMessage: flow,
    };
    if (footer) interactiveMessage.footer = { text: footer };
    if (header) interactiveMessage.header = header;
    if (contextInfo) interactiveMessage.contextInfo = contextInfo;

    const msg = { interactiveMessage };
    if (messageContextInfo) msg.messageContextInfo = messageContextInfo;
    return msg;
}

(async () => {
    console.log('\ninteractiveButtonPatch.test.js\n');

    await test('isLinkedDeviceJid distinguishes primary phone (device 0) vs linked devices (device > 0)', () => {
        assert.strictEqual(isLinkedDeviceJid('2348158109977@s.whatsapp.net'), false);
        assert.strictEqual(isLinkedDeviceJid('2348158109977:0@s.whatsapp.net'), false);
        assert.strictEqual(isLinkedDeviceJid('79887280914666@lid'), false);
        assert.strictEqual(isLinkedDeviceJid('79887280914666:0@lid'), false);
        assert.strictEqual(isLinkedDeviceJid('2348158109977:12@s.whatsapp.net'), true);
        assert.strictEqual(isLinkedDeviceJid('79887280914666:4@lid'), true);
        assert.strictEqual(isLinkedDeviceJid('120363432583009264@g.us'), false);
    });

    await test('non-interactive messages pass through untouched by identity', () => {
        const plain = { conversation: 'hi' };
        assert.strictEqual(patchMessageBeforeSending(plain), plain);
        assert.strictEqual(
            patchMessageBeforeSending(plain, ['2348158109977@s.whatsapp.net', '2348158109977:5@s.whatsapp.net']),
            plain
        );
    });

    await test('normalizeNativeFlowMessage adds messageVersion=1 and strips empty "{}" messageParamsJson', () => {
        const msg = makeInteractiveMsg({
            buttons: [
                {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({ display_text: 'Open Repo', url: 'https://github.com/a/b' }),
                },
            ],
            messageParamsJson: '{}',
        });
        const out = normalizeNativeFlowMessage(msg.interactiveMessage);
        assert.strictEqual(out.nativeFlowMessage.messageVersion, 1);
        assert.strictEqual(out.nativeFlowMessage.messageParamsJson, undefined);
    });

    await test('text-only cta_copy (.jid / .pair / .mygroups) becomes limited_time_offer on phone & groups', () => {
        const jid = '120363432583009264@g.us';
        const msg = makeInteractiveMsg({
            body: `*JID*\n\`${jid}\``,
            buttons: [
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: jid }),
                },
            ],
            contextInfo: { stanzaId: 'Q1', participant: '2348158109977@s.whatsapp.net' },
        });

        // Group send (recipientJids = undefined) must return a single message, NOT an Array
        const groupPatched = patchMessageBeforeSending(msg);
        assert.strictEqual(Array.isArray(groupPatched), false);
        assert.strictEqual(groupPatched.interactiveMessage.nativeFlowMessage.messageVersion, 1);
        assert.deepStrictEqual(groupPatched.interactiveMessage.nativeFlowMessage.buttons, []);
        const params = JSON.parse(groupPatched.interactiveMessage.nativeFlowMessage.messageParamsJson);
        assert.deepStrictEqual(params, {
            limited_time_offer: {
                text: '📋 Copy JID',
                url: '',
                copy_code: jid,
            },
        });
        assert.strictEqual(groupPatched.interactiveMessage.contextInfo.stanzaId, 'Q1');

        // Reporting token call ([jid]) must ALSO return a single message, NOT an Array
        const reportingPatched = patchMessageBeforeSending(msg, ['2348158109977@s.whatsapp.net']);
        assert.strictEqual(Array.isArray(reportingPatched), false);
        assert.ok(reportingPatched.interactiveMessage.nativeFlowMessage.messageParamsJson.includes(jid));
    });

    await test('text-only cta_url + cta_copy (.tourl / .uguu / .shorturl / .weather / .calllink) keeps cta_url + adds offer card', () => {
        const url = 'https://files.catbox.moe/abc123.png';
        const msg = makeInteractiveMsg({
            body: `URL: ${url}`,
            footer: '> Powered by June-X',
            buttons: [
                {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({ display_text: '🌐 Open File', url }),
                },
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy Link', copy_code: url }),
                },
            ],
        });

        const phoneOut = patchInteractiveForDevice(msg, false);
        const flow = phoneOut.interactiveMessage.nativeFlowMessage;
        assert.strictEqual(flow.messageVersion, 1);
        assert.strictEqual(flow.buttons.length, 1);
        assert.strictEqual(flow.buttons[0].name, 'cta_url');
        const params = JSON.parse(flow.messageParamsJson);
        assert.deepStrictEqual(params.limited_time_offer, {
            text: '📋 Copy Link',
            url: '',
            copy_code: url,
        });

        // Linked device (WhatsApp Web / Windows) gets unwrapped cta_url + cta_copy with messageVersion=1
        const webOut = patchInteractiveForDevice(msg, true);
        const webFlow = webOut.interactiveMessage.nativeFlowMessage;
        assert.strictEqual(webFlow.messageVersion, 1);
        assert.strictEqual(webFlow.buttons.length, 2);
        assert.strictEqual(webFlow.buttons[0].name, 'cta_url');
        assert.strictEqual(webFlow.buttons[1].name, 'cta_copy');
        assert.strictEqual(webFlow.messageParamsJson, undefined);
    });

    await test('text-only cta_copy + quick_reply (.chatbot) preserves quick_reply and converts cta_copy to offer card', () => {
        const gid = '120363000000000000@g.us';
        const msg = makeInteractiveMsg({
            body: 'Chatbot Group Detail',
            buttons: [
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: gid }),
                },
                {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({ display_text: '🗑️ Remove Group', id: `.chatbot removegroup ${gid}` }),
                },
            ],
        });

        const offer = toCopyOfferMessage(msg.interactiveMessage);
        assert.ok(offer);
        assert.strictEqual(offer.nativeFlowMessage.buttons.length, 1);
        assert.strictEqual(offer.nativeFlowMessage.buttons[0].name, 'quick_reply');
        assert.strictEqual(JSON.parse(offer.nativeFlowMessage.messageParamsJson).limited_time_offer.copy_code, gid);
    });

    await test('media-header cta_copy (.newsletter with image) wraps in documentWithCaptionMessage on phone, unwrapped on Web', () => {
        const msg = makeInteractiveMsg({
            body: 'Channel Info',
            header: {
                hasMediaAttachment: true,
                imageMessage: { url: 'https://mmg.whatsapp.net/img.enc', mimetype: 'image/jpeg' },
            },
            buttons: [
                {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({ display_text: '📢 Open Channel', url: 'https://whatsapp.com/channel/abc' }),
                },
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: '120363432583009264@newsletter' }),
                },
            ],
            messageContextInfo: { messageSecret: Buffer.alloc(32, 7) },
        });

        const phoneOut = patchInteractiveForDevice(msg, false);
        assert.ok(phoneOut.documentWithCaptionMessage);
        assert.ok(phoneOut.messageContextInfo?.messageSecret);
        const inner = phoneOut.documentWithCaptionMessage.message.interactiveMessage;
        assert.strictEqual(inner.nativeFlowMessage.messageVersion, 1);
        assert.strictEqual(inner.nativeFlowMessage.buttons.length, 2);

        const webOut = patchInteractiveForDevice(msg, true);
        assert.strictEqual(webOut.documentWithCaptionMessage, undefined);
        assert.strictEqual(webOut.interactiveMessage.nativeFlowMessage.messageVersion, 1);
        assert.strictEqual(webOut.interactiveMessage.nativeFlowMessage.buttons.length, 2);
    });

    await test('1:1 mixed fan-out (phone + linked Web) returns per-recipient array with right variant for each device', () => {
        const msg = makeInteractiveMsg({
            body: 'Your pair code',
            buttons: [
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy Code', copy_code: 'ABCD-1234' }),
                },
            ],
        });

        const recipients = ['79887280914666@lid', '79887280914666:8@lid'];
        const out = patchMessageBeforeSending(msg, recipients);
        assert.strictEqual(Array.isArray(out), true);
        assert.strictEqual(out.length, 2);

        const phoneEntry = out.find(e => e.recipientJid === '79887280914666@lid');
        const webEntry = out.find(e => e.recipientJid === '79887280914666:8@lid');
        assert.ok(phoneEntry.message.interactiveMessage.nativeFlowMessage.messageParamsJson.includes('ABCD-1234'));
        assert.deepStrictEqual(phoneEntry.message.interactiveMessage.nativeFlowMessage.buttons, []);
        assert.strictEqual(webEntry.message.interactiveMessage.nativeFlowMessage.buttons[0].name, 'cta_copy');
        assert.strictEqual(webEntry.message.interactiveMessage.nativeFlowMessage.messageParamsJson, undefined);
    });

    await test('deviceSentMessage (own phone + own linked Web) patches inner message per device', () => {
        const inner = makeInteractiveMsg({
            body: 'JID',
            buttons: [
                {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({ display_text: '📋 Copy JID', copy_code: '2348158109977@s.whatsapp.net' }),
                },
            ],
        });
        const dsm = {
            deviceSentMessage: {
                destinationJid: '2348158109977@s.whatsapp.net',
                message: inner,
            },
        };

        const out = patchMessageBeforeSending(dsm, [
            '2348000000000:0@s.whatsapp.net',
            '2348000000000:15@s.whatsapp.net',
        ]);
        assert.strictEqual(Array.isArray(out), true);
        const ownPhone = out[0].message.deviceSentMessage.message.interactiveMessage;
        const ownWeb = out[1].message.deviceSentMessage.message.interactiveMessage;
        assert.ok(ownPhone.nativeFlowMessage.messageParamsJson.includes('limited_time_offer'));
        assert.strictEqual(ownWeb.nativeFlowMessage.buttons[0].name, 'cta_copy');
    });

    await test('non-copy interactive messages (.repo / .menu) do not split per-device and still get messageVersion=1', () => {
        const msg = makeInteractiveMsg({
            body: 'Repo details',
            buttons: [
                { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open Repo', url: 'https://github.com/a/b' }) },
                { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Download ZIP', id: '.ghzip a/b main gz1' }) },
            ],
        });
        const out = patchMessageBeforeSending(msg, [
            '2348158109977@s.whatsapp.net',
            '2348158109977:12@s.whatsapp.net',
        ]);
        assert.strictEqual(Array.isArray(out), false);
        assert.strictEqual(out.interactiveMessage.nativeFlowMessage.messageVersion, 1);
        assert.strictEqual(out.interactiveMessage.nativeFlowMessage.buttons.length, 2);
    });

    await test('juneButtons strips externalAdReply on interactive button payloads while preserving mentionedJid', async () => {
        const sent = [];
        const fakeSock = {
            sendMessage: async (jid, content, opts) => {
                sent.push({ jid, content, opts });
                return { key: { id: 'M1' } };
            },
        };

        await sendButtons(fakeSock, '123@g.us', {
            text: 'Hello @234',
            footer: 'Footer',
            mentions: ['234@s.whatsapp.net'],
            contextInfo: {
                mentionedJid: ['234@s.whatsapp.net'],
                externalAdReply: { title: 'Ad', renderLargerThumbnail: true },
            },
            buttons: [{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open', url: 'https://example.com' }) }],
        });

        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].content.contextInfo.externalAdReply, undefined);
        assert.deepStrictEqual(sent[0].content.contextInfo.mentionedJid, ['234@s.whatsapp.net']);
        assert.strictEqual(sent[0].content.nativeFlow.length, 1);

        // Media-header interactive button path also strips externalAdReply
        await sendInteractiveMessage(fakeSock, '123@g.us', {
            image: { buffer: Buffer.from([1, 2, 3]), mimetype: 'image/jpeg' },
            text: 'Repo card',
            contextInfo: {
                mentionedJid: ['234@s.whatsapp.net'],
                externalAdReply: { title: 'Ad', renderLargerThumbnail: true },
            },
            interactiveButtons: [{ name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Open', url: 'https://example.com' }) }],
        });
        assert.strictEqual(sent.length, 2);
        assert.strictEqual(sent[1].content.contextInfo.externalAdReply, undefined);
        assert.deepStrictEqual(sent[1].content.contextInfo.mentionedJid, ['234@s.whatsapp.net']);
        assert.ok(Buffer.isBuffer(sent[1].content.image));
    });

    await test('.repo command does not pass externalAdReply into sendButtons', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'commands', 'tools', 'tools.js'), 'utf8');
        const repoStart = src.indexOf("name: 'repo'");
        const repoEnd = src.indexOf('// ---- .ghzip', repoStart);
        assert.ok(repoStart > 0 && repoEnd > repoStart, 'could not locate .repo block');
        const repoBlock = src.slice(repoStart, repoEnd);
        assert.strictEqual(repoBlock.includes('externalAdReply'), false, '.repo must not attach externalAdReply to sendButtons');
    });

    console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
    if (failed > 0) process.exit(1);
})();
