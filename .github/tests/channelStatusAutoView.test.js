'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { createChannelStatusAutoViewer } = require('../../utils/channelStatusAutoView');
const T = 1800000000000, CHANNEL = '120363123456789000@newsletter';
function fixture({ enabled = true, stealth = false, current = true, seen = new Map(), delay = async () => {}, ws } = {}) {
    const sent = [], warnings = [];
    const state = { enabled, stealth, current, time: T };
    const sock = { sendNode: async node => sent.push(node), ...(ws ? { ws } : {}) };
    const handle = createChannelStatusAutoViewer({ sock, shouldView: () => state.enabled, isStealthEnabled: () => state.stealth, isCurrent: () => state.current, seen, now: () => state.time, delay, warn: x => warnings.push(x) });
    return { sent, warnings, state, sock, handle, seen };
}
function status(extra = {}) { return { id: 'stanza-id', channelJid: CHANNEL, type: 'text', serverId: '312', messageTimestamp: T / 1000, offline: false, ...extra }; }
test('global auto-view sends WA Web delivery ack + read-self + PublishView stanzas', async () => {
    const f = fixture(); await f.handle(status({ type: 'media' }));
    assert.deepEqual(f.sent, [
        { tag: 'ack', attrs: { to: CHANNEL, class: 'status', id: 'stanza-id', type: 'media' } },
        { tag: 'receipt', attrs: { to: CHANNEL, type: 'read-self', class: 'status', id: 'stanza-id', t: String(T/1000) } },
        {
            tag: 'receipt',
            attrs: { to: CHANNEL, class: 'status', type: 'view', id: 'stanza-id' },
            content: [{ tag: 'list', attrs: {}, content: [{ tag: 'item', attrs: { server_id: '312' } }] }],
        },
    ]);
    assert.equal('participant' in f.sent[1].attrs, false);
    assert.equal('sortId' in f.sent[1].attrs, false);
});
test('missing or non-positive serverId sends delivery ack and read-self without malformed PublishView item', async () => {
    for (const serverId of [undefined, '', '0', '-5', 'abc']) {
        const f = fixture(); await f.handle(status({ serverId }));
        assert.deepEqual(f.sent, [
            { tag: 'ack', attrs: { to: CHANNEL, class: 'status', id: 'stanza-id', type: 'text' } },
            { tag: 'receipt', attrs: { to: CHANNEL, type: 'read-self', class: 'status', id: 'stanza-id', t: String(T/1000) } },
        ]);
    }
});
test('waits for read-self ack before sending PublishView when ws is present', async () => {
    const ws = new EventEmitter();
    const f = fixture({ ws });
    const pending = f.handle(status());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[0].tag, 'ack');
    assert.equal(f.sent[1].attrs.type, 'read-self');
    ws.emit('CB:ack', { tag: 'ack', attrs: { from: CHANNEL, class: 'receipt', type: 'read-self', id: 'stanza-id' } });
    await pending;
    assert.equal(f.sent.length, 3);
    assert.equal(f.sent[2].attrs.type, 'view');
    assert.equal(ws.listenerCount('CB:ack'), 0);
});
test('passes status into delay so media statuses can wait longer than text statuses', async () => {
    const received = [];
    const f = fixture({ delay: async s => { received.push(s.type); } });
    await f.handle(status({ id: 'a', type: 'text' }));
    await f.handle(status({ id: 'b', type: 'media' }));
    assert.deepEqual(received, ['text', 'media']);
});
test('auto-view off, stealth on or stale socket means no stanza', async () => {
    for (const options of [{enabled:false}, {stealth:true}, {current:false}]) {const f=fixture(options); await f.handle(status()); assert.equal(f.sent.length,0);}
});
test('group-only view does not cause a channel view', async () => {
    const settings={enabled:false,groupView:true}; const f=fixture({enabled:Boolean(settings.enabled || (false && settings.groupView))});
    await f.handle(status()); assert.equal(f.sent.length,0);
});
test('invalid, non-channel, reaction, explicitly own, stale, future and old offline statuses are ignored', async () => {
    const f=fixture();
    for (const change of [
        {id:''}, {channelJid:'status@broadcast'}, {channelJid:'abc@newsletter'}, {channelJid:'123@g.us'},
        {type:'reaction'}, {fromMe:true}, {key:{fromMe:true}}, {messageTimestamp:undefined}, {messageTimestamp:0},
        {messageTimestamp:(T-86400001)/1000}, {messageTimestamp:(T+60001)/1000},
        {offline:true,messageTimestamp:(T-120001)/1000}
    ]) await f.handle(status(change));
    assert.equal(f.sent.length,0);
});
test('fresh offline events are supported and duplicate events are suppressed concurrently', async () => {
    const f=fixture(); await Promise.all([f.handle(status({offline:true})),f.handle(status({offline:true}))]); assert.equal(f.sent.length,3);
});
test('same id in different channels is distinct and shared cache deduplicates reconnects', async () => {
    const seen=new Map(), a=fixture({seen}), b=fixture({seen}); await a.handle(status()); await b.handle(status());
    await b.handle(status({channelJid:'222@newsletter'})); assert.equal(a.sent.length,3); assert.equal(b.sent.length,3);
});
test('failure permits retry and logs never expose event details, IDs or paths', async () => {
    const f=fixture();let calls=0;f.sock.sendNode=async()=>{if(++calls===1)throw Error('secret /private/path')};
    await f.handle(status());await f.handle(status());assert.equal(calls,4);assert.equal(f.warnings.length,1);
    assert.doesNotMatch(f.warnings[0],/secret|private|stanza-id|120363|\//);
});
test('settings, stealth and socket are rechecked after the delay before sending receipts', async () => {
    for(const property of ['enabled','stealth','current']) {
        let release; const waiting=new Promise(r=>release=r); const f=fixture({delay:()=>waiting});
        const pending=f.handle(status()); f.state[property]=property==='stealth'; release();await pending;
        const receipts = f.sent.filter(n => n.tag === 'receipt');
        assert.equal(receipts.length,0,property);assert.equal(f.seen.size,0,property);
    }
});
test('status reaction and personal-status pipeline remain separate', () => {
    const s=fs.readFileSync(path.join(__dirname,'../../index.js'),'utf8');
    assert.match(s,/sock\.ev\.on\('newsletter\.status', status =>/);
    assert.match(s,/from !== 'status@broadcast' \|\| msg\.key\.fromMe/);
    assert.match(s,/sendReceipt\('status@broadcast', receiptPart/);
    assert.match(s,/shouldAutoReactStatus\(s, fromGroupMember\)/);
});

test('actual listener wiring uses global view and react settings and current socket', async () => {
    const { createChannelStatusAutoReactor } = require('../../utils/channelStatusAutoReact');
    const source=fs.readFileSync(path.join(__dirname,'../../index.js'),'utf8');
    const begin=source.indexOf('        // Channel statuses are emitted independently');
    const end=source.indexOf('        // The channel path intentionally supports',begin);
    assert.ok(begin>=0&&end>begin);
    const vm=require('node:vm'); const listeners={};const sent=[];
    const sock={ev:{on:(name,fn)=>{listeners[name]=fn}},sendNode:async node=>sent.push(node)};
    let enabled=false,react=false,stealth=false,current=true;
    const database={
      loadSettings:()=>({enabled,react,groupView:true,groupReact:true}),
      shouldAutoViewStatus:(s,isGroup)=>Boolean(s.enabled||(isGroup&&s.groupView)),
      shouldAutoReactStatus:(s,isGroup)=>Boolean(s.react||(isGroup&&s.groupReact)),
    };
    const context={sock,juneDatabase:database,generation:1,isCurrentSocket:()=>current,global:{},log:()=>{},Map,
      require:name=>{
        if(name==='./utils/stealthMode') return {isEnabled:()=>stealth};
        if(name==='./utils/channelStatusAutoView') return {createChannelStatusAutoViewer:opts=>createChannelStatusAutoViewer({...opts,now:()=>T,delay:async()=>{}})};
        if(name==='./utils/channelStatusAutoReact') return {createChannelStatusAutoReactor:opts=>createChannelStatusAutoReactor({...opts,now:()=>T,delay:async()=>{},makeId:()=>'3EB0FIXEDID0000000001'})};
        throw new Error(`unexpected require: ${name}`);
      }};
    const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
    vm.runInNewContext(source.slice(begin,end),context);
    listeners['newsletter.status'](status());await flush();assert.equal(sent.length,0);
    enabled=true;listeners['newsletter.status'](status());await flush();assert.equal(sent.length,3);
    react=true;listeners['newsletter.status'](status({id:'with-react',serverId:'313'}));await flush();
    assert.equal(sent.length,7);
    assert.equal(sent[6].tag,'status');
    assert.deepEqual(sent[6].attrs,{to:CHANNEL,id:'3EB0FIXEDID0000000001',server_id:'313',type:'reaction'});
    assert.deepEqual(sent[6].content,[{tag:'reaction',attrs:{code:'💚'}}]);
    stealth=true;listeners['newsletter.status'](status({id:'stealth-react',serverId:'314'}));await flush();
    assert.equal(sent.length,8);
    assert.equal(sent[7].tag,'status');
    stealth=false;current=false;listeners['newsletter.status'](status({id:'stale-sock',serverId:'315'}));await flush();
    assert.equal(sent.length,8);
});

test('missing sendNode fails closed without logging channel data', async () => {
    const warnings=[];
    const handle=createChannelStatusAutoViewer({sock:{},shouldView:()=>true,isStealthEnabled:()=>false,now:()=>T,delay:async()=>{},warn:m=>warnings.push(m)});
    await handle(status());assert.equal(warnings.length,1);assert.doesNotMatch(warnings[0],/120363|stanza-id|\//);
});
