'use strict';

const assert = require('assert');
const {
    readCgroupMemoryLimitMB,
    isKatabumpHost,
    detectHostMemory,
    applyHostMemoryProfile,
    enableRuntimeGc,
    triggerLowRamGc,
    ULTRA_LOW_RAM_DEFAULTS,
    LOW_RAM_DEFAULTS,
} = require('../../utils/runtime/memory');
const { loadCommands } = require('../../utils/commands/commandLoader');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
    }
}

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const noCgroup = () => { throw new Error('ENOENT'); };

console.log('\nhostMemoryProfile.test.js\n');

test('detects KataBump Free via cgroup v2 (308MB) and applies ultra profile', () => {
    const fakeRead = (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return `${308 * MB}\n`;
        throw new Error('ENOENT');
    };
    const env = { P_SERVER_UUID: 'abc-123', SERVER_MEMORY: '308' };
    const res = applyHostMemoryProfile({
        env,
        hostname: 'node-kb01',
        totalMemBytes: 64 * GB,
        readFileSync: fakeRead,
        skipGcEnable: true,
    });
    assert.strictEqual(res.applied, true);
    assert.strictEqual(res.tier, 'ultra');
    assert.strictEqual(res.label, 'katabump');
    assert.strictEqual(res.limitMB, 308);
    assert.strictEqual(env.JUNE_LOW_RAM_MODE, 'ultra');
    assert.strictEqual(env.JUNE_RSS_WARN_MB, ULTRA_LOW_RAM_DEFAULTS.JUNE_RSS_WARN_MB);
    assert.strictEqual(env.JUNE_MAX_MEDIA_MB, '16');
    assert.strictEqual(env.JUNE_HOT_RELOAD, 'false');
});

test('detects KataBump via hostname / kdns.fr even without cgroup or SERVER_MEMORY', () => {
    assert.strictEqual(isKatabumpHost({}, 'mybot.kdns.fr'), true);
    assert.strictEqual(isKatabumpHost({ P_SERVER_LOCATION: 'katabump-fr' }, 'srv1'), true);
    const env = { APP_URL: 'https://june.kdns.fr' };
    const res = applyHostMemoryProfile({
        env,
        hostname: 'container',
        totalMemBytes: 32 * GB,
        readFileSync: noCgroup,
        skipGcEnable: true,
    });
    assert.strictEqual(res.applied, true);
    assert.strictEqual(res.tier, 'ultra');
    assert.strictEqual(res.label, 'katabump');
    assert.strictEqual(res.limitMB, 308);
});

test('detects cgroup v1 512MB container and applies low tier', () => {
    const fakeRead = (p) => {
        if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return `${512 * MB}\n`;
        throw new Error('ENOENT');
    };
    const env = { P_SERVER_UUID: 'ptero-512' };
    const res = applyHostMemoryProfile({
        env,
        hostname: 'ptero-node',
        totalMemBytes: 16 * GB,
        readFileSync: fakeRead,
        skipGcEnable: true,
    });
    assert.strictEqual(res.applied, true);
    assert.strictEqual(res.tier, 'low');
    assert.strictEqual(res.limitMB, 512);
    assert.strictEqual(env.JUNE_LOW_RAM_MODE, 'low');
    assert.strictEqual(env.JUNE_RSS_WARN_MB, LOW_RAM_DEFAULTS.JUNE_RSS_WARN_MB);
    assert.strictEqual(env.JUNE_MAX_STORED_CHATS, '80');
});

test('detects Heroku / Render 512MB dynos when cgroup is unreadable', () => {
    const hEnv = { DYNO: 'web.1' };
    const hRes = applyHostMemoryProfile({ env: hEnv, hostname: 'dyno', totalMemBytes: 16 * GB, readFileSync: noCgroup, skipGcEnable: true });
    assert.strictEqual(hRes.tier, 'low');
    assert.strictEqual(hRes.label, 'heroku');

    const rEnv = { RENDER: 'true' };
    const rRes = applyHostMemoryProfile({ env: rEnv, hostname: 'srv', totalMemBytes: 16 * GB, readFileSync: noCgroup, skipGcEnable: true });
    assert.strictEqual(rRes.tier, 'low');
    assert.strictEqual(rRes.label, 'render');
});

test('unlimited server (cgroup max + SERVER_MEMORY=0) leaves env completely untouched', () => {
    const fakeRead = (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return 'max\n';
        throw new Error('ENOENT');
    };
    const env = { P_SERVER_UUID: 'wolv-unlimited', SERVER_MEMORY: '0' };
    const res = applyHostMemoryProfile({
        env,
        hostname: 'node.wolvarex.com',
        totalMemBytes: 32 * GB,
        readFileSync: fakeRead,
        skipGcEnable: true,
    });
    assert.strictEqual(res.applied, false);
    assert.strictEqual(res.tier, 'normal');
    assert.deepStrictEqual(res.setKeys, []);
    assert.strictEqual(env.JUNE_LOW_RAM_MODE, undefined);
    assert.strictEqual(env.JUNE_MAX_STORED_CHATS, undefined);
});

test('explicit user env overrides are never overwritten by auto-profile', () => {
    const env = {
        P_SERVER_UUID: 'kb-1',
        SERVER_MEMORY: '308',
        JUNE_MAX_STORED_CHATS: '75',
        JUNE_RSS_WARN_MB: '250',
    };
    const res = applyHostMemoryProfile({
        env,
        hostname: 'kb',
        totalMemBytes: 32 * GB,
        readFileSync: noCgroup,
        skipGcEnable: true,
    });
    assert.strictEqual(res.applied, true);
    assert.strictEqual(env.JUNE_MAX_STORED_CHATS, '75');
    assert.strictEqual(env.JUNE_RSS_WARN_MB, '250');
    assert.strictEqual(env.JUNE_CONTACTS_MAX, ULTRA_LOW_RAM_DEFAULTS.JUNE_CONTACTS_MAX);
});

test('JUNE_AUTO_MEMORY_PROFILE=false disables auto-detection cleanly', () => {
    const env = {
        P_SERVER_UUID: 'kb-1',
        SERVER_MEMORY: '308',
        JUNE_AUTO_MEMORY_PROFILE: 'false',
    };
    const res = applyHostMemoryProfile({ env, hostname: 'kb', totalMemBytes: 32 * GB, readFileSync: noCgroup, skipGcEnable: true });
    assert.strictEqual(res.applied, false);
    assert.strictEqual(res.tier, 'disabled');
    assert.strictEqual(env.JUNE_LOW_RAM_MODE, undefined);
});

test('readCgroupMemoryLimitMB ignores uncapped v1 sentinel values (>= 1TB)', () => {
    const fakeRead = (p) => {
        if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return '9223372036854771712\n';
        throw new Error('ENOENT');
    };
    assert.strictEqual(readCgroupMemoryLimitMB(fakeRead, 16 * GB), null);
});

test('enableRuntimeGc + triggerLowRamGc work cleanly without CLI flags', () => {
    const ok = enableRuntimeGc();
    assert.strictEqual(ok, true);
    assert.strictEqual(typeof global.gc, 'function');
    assert.strictEqual(triggerLowRamGc(), true);
});

test('detectHostMemory picks the tightest ceiling when both SERVER_MEMORY and cgroup exist', () => {
    const fakeRead = (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return `${308 * MB}\n`;
        throw new Error('ENOENT');
    };
    const info = detectHostMemory({
        env: { SERVER_MEMORY: '512' },
        hostname: 'box',
        totalMemBytes: 16 * GB,
        readFileSync: fakeRead,
    });
    assert.strictEqual(info.limitMB, 308);
    assert.strictEqual(info.tier, 'ultra');
});

test('commandLoader.loadCommands runs cleanly under JUNE_LOW_RAM_MODE=ultra without ReferenceError', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'june-cmd-ultra-'));
    const prev = process.env.JUNE_LOW_RAM_MODE;
    try {
        const catDir = path.join(tmpRoot, 'smoke');
        fs.mkdirSync(catDir, { recursive: true });
        // Pad > 100 KB so the per-category triggerLowRamGc() branch also executes!
        const pad = '// ' + 'x'.repeat(105 * 1024) + '\n';
        fs.writeFileSync(
            path.join(catDir, 'smoke.js'),
            `${pad}const commands = [{ name: 'smoketest', description: 'ok', execute: async () => {} }];\n`,
            'utf8'
        );
        process.env.JUNE_LOW_RAM_MODE = 'ultra';
        const map = loadCommands(tmpRoot);
        assert.strictEqual(map.loadErrors.length, 0);
        assert.strictEqual(map.has('smoketest'), true);
    } finally {
        if (prev === undefined) delete process.env.JUNE_LOW_RAM_MODE;
        else process.env.JUNE_LOW_RAM_MODE = prev;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
