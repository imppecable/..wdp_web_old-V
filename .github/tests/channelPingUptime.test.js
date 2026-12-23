'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createChannelPingUptime } = require('../../utils/channelPingUptime');
const T = 1800000000000, JID = '120363123456789000@newsletter';
function fixture({ prefix = '.', pingCommand, uptimeCommand } = {}) {
    const sent = [], warnings = [];
    const sock = { sendMessage: async (jid, body, opts) => { sent.push({ jid, body, opts }); return {key: {remoteJid: jid, id: 'sent-id'}}; } };
    const ping = pingCommand || { execute: async (s, m, _a, extra) => { const sent = await s.sendMessage(extra.from, {text: '🏓 Ping...'}, {quoted: m}); await s.sendMessage(extra.from, {text: 'speed: 5 ms', edit: sent.key}, {quoted: m}); } };
    const uptime = uptimeCommand || { execute: async (_s, _m, _a, extra) => extra.reply('⏰ Uptime: 5 minutes') };
    return { sent, warnings, sock, handle: createChannelPingUptime({ sock, getPrefix: () => prefix, getPingCommand: () => ping, getUptimeCommand: () => uptime, now: () => T, warn: msg => warnings.push(msg) }) };
}
function msg(text, override = {}) { return { key: { remoteJid: JID, id: 'id-1', fromMe: false }, messageTimestamp: T/1000, message: { conversation: text }, ...override }; }
test('ping uses normal quote and edit; up stays unquoted, regardless of fromMe', async () => {
    for (const fromMe of [true, false]) {
        const f = fixture();
        await f.handle(msg('.ping', { key: { remoteJid: JID, id: 'a', fromMe } }), 'notify');
        await f.handle(msg('.up', { key: { remoteJid: JID, id: 'b', fromMe } }), 'notify');
        assert.equal(f.sent.length, 3); assert.match(f.sent[0].body.text, /Ping/); assert.equal(f.sent[0].opts.quoted.key.id, 'a'); assert.equal(f.sent[1].body.edit.id, 'sent-id'); assert.equal(f.sent[1].opts.quoted.key.id, 'a'); assert.match(f.sent[2].body.text, /Uptime/); assert.equal(f.sent[2].opts, undefined);
    }
});
test('no other commands, aliases, captions, malformed channels or other chats run', async () => {
    const f = fixture();
    for (const text of ['.menu','.p','.pong','.uptime','.runtime','.ping extra','.up extra','hello']) await f.handle(msg(text),'notify');
    for (const jid of ['123@g.us','123@s.whatsapp.net','status@broadcast','x@newsletter.example']) await f.handle(msg('.ping',{key:{id:'a',remoteJid:jid}}),'notify');
    await f.handle(msg('', {message:{imageMessage:{caption:'.ping'}}}),'notify');
    assert.equal(f.sent.length, 0);
});
test('only fresh notify events run; stale, future, missing timestamp, missing id and append are ignored', async () => {
    const f = fixture(); await f.handle(msg('.ping'),'append');
    for (const o of [{messageTimestamp:undefined},{messageTimestamp:(T-300001)/1000},{messageTimestamp:(T+60001)/1000},{key:{remoteJid:JID}}]) await f.handle(msg('.ping',o),'notify');
    assert.equal(f.sent.length, 0);
});
test('duplicates are suppressed concurrently, scoped per channel and across supported commands', async () => {
    const f=fixture(); await Promise.all([f.handle(msg('.ping'),'notify'),f.handle(msg('.ping'),'notify')]);
    await f.handle(msg('.up'),'notify');
    await f.handle(msg('.ping',{key:{id:'id-1',remoteJid:'222@newsletter'}}),'notify');
    assert.equal(f.sent.length, 4);
});
test('configured prefix is respected; empty prefix does not trigger', async () => {
    const f=fixture({prefix:'!'}); await f.handle(msg('.ping'),'notify');await f.handle(msg('!ping'),'notify');assert.equal(f.sent.length,2);
    const empty=fixture({prefix:''});await empty.handle(msg('ping'),'notify');assert.equal(empty.sent.length,0);
});
test('wrapped text works and send failure can be retried without leaking details', async () => {
    const f=fixture({pingCommand:{execute: async (sock,msg,_args,extra) => { await sock.sendMessage(extra.from,{text:'Ping'}, {quoted:msg}); }}});let count=0;f.sock.sendMessage=async()=>{if(++count===1)throw Error('secret /private/path')};
    const m=msg('',{message:{ephemeralMessage:{message:{extendedTextMessage:{text:' .PING '}}}}});await f.handle(m,'notify');await f.handle(m,'notify');
    assert.equal(count,2);assert.equal(f.warnings.length,1);assert.doesNotMatch(f.warnings[0],/secret|private|id-1|120363/);
});

test('real ping command uses the actual incoming quote and edits its sent message', async () => {
    const source=fs.readFileSync(path.join(__dirname,'../../commands/general/general.js'),'utf8');
    const start=source.indexOf('  // ---- .ping ----'), end=source.indexOf('  // ---- .playstore',start);
    assert.ok(start>0&&end>start);
    const block=source.slice(start,end),obj=block.slice(block.indexOf('{')).trim().replace(/,\s*$/,'');
    const ping=vm.runInNewContext('('+obj+')',{performance:{now:(()=>{let i=0;return()=>++i*5})()},database:{getBotSetting:()=> 'June'},console});
    const f=fixture({pingCommand:ping}), incoming=msg('.ping');await f.handle(incoming,'notify');
    assert.equal(f.sent.length,2);assert.equal(f.sent[0].opts.quoted,incoming);assert.match(f.sent[0].body.text,/Ping/);
    assert.equal(f.sent[1].body.edit.id,'sent-id');assert.equal(f.sent[1].opts.quoted,incoming);assert.match(f.sent[1].body.text,/speed/);
});
test('real uptime command uses the channel reply and retains its output format', async () => {
    const source=fs.readFileSync(path.join(__dirname,'../../commands/general/general.js'),'utf8');
    const helperStart=source.indexOf('function upDetectPlatform()');const helperEnd=source.indexOf('// Helpers for .wrt',helperStart);
    const start=source.indexOf('  // ---- .uptime (up) ----');const end=source.indexOf('  // ---- .write (wrt) ----',start);
    assert.ok(helperStart>0&&helperEnd>helperStart&&start>0&&end>start);
    const block=source.slice(start,end), obj=block.slice(block.indexOf('{')).trim().replace(/,\s*$/,'');
    const fakeProcess={env:{P_SERVER_UUID:'synthetic'},uptime:()=>3723,memoryUsage:()=>({heapUsed:1048576,heapTotal:2097152})};
    const uptime=vm.runInNewContext(source.slice(helperStart,helperEnd)+'\n('+obj+')',{process:fakeProcess,os:{platform:()=> 'linux'},console});
    const f=fixture({uptimeCommand:uptime});await f.handle(msg('.up'),'notify');
    assert.equal(f.sent.length,1);assert.match(f.sent[0].body.text,/1 hour, 2 minutes, 3 seconds/);assert.match(f.sent[0].body.text,/Memory/);assert.equal(f.sent[0].opts,undefined);
});
test('index uses isolated channel handler and retains standard JID exclusion', () => {
    const s=fs.readFileSync(path.join(__dirname,'../../index.js'),'utf8');
    assert.match(s,/await handleChannelPingUptime\(msg, type\)/);assert.match(s,/if \(!from \|\| isSystemJid\(from\)\) continue/);
});
