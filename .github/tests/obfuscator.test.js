'use strict';

const assert = require('assert');
const vm = require('vm');
const {
    prepareSourceForObfuscation,
    selectProfile,
    createCustomStringEncodings,
} = require('../../obfuscator');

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

console.log('\nobfuscator.test.js\n');

test('selectProfile assigns 3 low-RAM crash-safe tiers (no buggy js-confuser 2.1.3 AST passes)', () => {
    const bigCmd = selectProfile('commands/owner/owner.js', 390 * 1024);
    assert.strictEqual(bigCmd.tier, 'lean');
    assert.strictEqual(bigCmd.options.identifierGenerator, 'randomized');
    assert.strictEqual(bigCmd.options.controlFlowFlattening, 0);
    assert.strictEqual(bigCmd.options.deadCode, 0);
    assert.strictEqual(bigCmd.options.pack, false);

    const entry = selectProfile('index.js', 160 * 1024);
    assert.strictEqual(entry.tier, 'balanced');
    assert.strictEqual(entry.options.controlFlowFlattening, 0);

    const util = selectProfile('utils/interactiveButtonPatch.js', 8 * 1024);
    assert.strictEqual(util.tier, 'hardened');
    assert.strictEqual(util.options.objectExtraction, true);
    assert.strictEqual(util.options.controlFlowFlattening, 0.2);
    assert.strictEqual(util.options.deadCode, 0);

    // Every tier must disable the js-confuser@2.1.3 passes that emit broken ASI
    // (`function __Uint8Array(...){...}[...]`) or corrupt local `let` bindings
    // (`globalConcealing`).
    for (const profile of [bigCmd, entry, util]) {
        assert.strictEqual(profile.options.dispatcher, false, `${profile.tier} must disable dispatcher`);
        assert.strictEqual(profile.options.variableMasking, false, `${profile.tier} must disable variableMasking`);
        assert.strictEqual(profile.options.globalConcealing, false, `${profile.tier} must disable globalConcealing`);
        assert.strictEqual(profile.options.movedDeclarations, false, `${profile.tier} must disable movedDeclarations`);
    }
});

test('dual per-file string encoders round-trip ASCII, Unicode, emojis, and empty strings via emitted decoder code', () => {
    const hash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const factories = createCustomStringEncodings(hash);
    assert.strictEqual(factories.length, 2);

    const samples = [
        '',
        'hello world',
        'limited_time_offer',
        '📋 Copy JID · 🔗 Open Repo · 💚',
        'https://github.com/imppecable/..wdp?x=1&y=2#top',
        'Line1\nLine2\t"quoted"\\slash',
        '日本語テスト — العربية — Кириллица',
    ];

    const identities = new Set();
    for (const make of factories) {
        const enc = make();
        identities.add(enc.identity);

        // Emitted decoder must NOT embed the plaintext standard Base64 alphabet
        assert.strictEqual(
            enc.code.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'),
            false,
            'emitted decoder must not contain plaintext standard Base64 alphabet'
        );

        // Execute the exact emitted JS decoder function in a VM sandbox
        const fnSrc = `(${enc.code.replace('{fnName}', 'dec')})`;
        const runtimeDecode = vm.runInNewContext(fnSrc, { Buffer, String });

        for (const s of samples) {
            const cipher = enc.encode(s);
            assert.strictEqual(enc.decode(cipher), s, `encode/decode mismatch for ${JSON.stringify(s)}`);
            assert.strictEqual(runtimeDecode(cipher), s, `emitted decoder mismatch for ${JSON.stringify(s)}`);
            if (s.length > 3) {
                assert.notStrictEqual(cipher, s);
                assert.notStrictEqual(cipher, Buffer.from(s, 'utf8').toString('base64'));
            }
        }
    }
    assert.strictEqual(identities.size, 2, 'both encoders must have distinct identities');
});

test('different file hashes produce distinct per-file ciphertexts for identical input', () => {
    const encA = createCustomStringEncodings('11111111111111111111111111111111')[0]();
    const encB = createCustomStringEncodings('22222222222222222222222222222222')[0]();
    assert.notStrictEqual(encA.encode('secret-token'), encB.encode('secret-token'));
    assert.notStrictEqual(encA.identity, encB.identity);
});

test('prepareSourceForObfuscation appends module.exports to command category files only', () => {
    const cmdOut = prepareSourceForObfuscation('const commands = [];', 'commands/tools/tools.js');
    assert.ok(cmdOut.includes('module.exports = commands;'));

    const utilOut = prepareSourceForObfuscation('const x = 1;', 'utils/foo.js');
    assert.strictEqual(utilOut, 'const x = 1;');
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
