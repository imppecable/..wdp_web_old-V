'use strict';

// .enc levels, modelled on javascript-obfuscator / JS-Confuser presets:
// hexadecimal _0x identifiers (no Chinese identifiers), strings concealed,
// encoded and split at every level, stronger control-flow protection as
// the level rises. pack/globalConcealing/variableMasking stay off: in
// JS-Confuser 2.1.3 they balloon tiny files to hundreds of KB and can
// break CommonJS module scope, which is wrong for bot command files.

const LEVELS = {
  low: {
    preset: 'low',
    stringSplitting: 0.25,
    controlFlowFlattening: 0,
    deadCode: 0,
    dispatcher: false,
    opaquePredicates: 0,
    maxBytes: 2 * 1024 * 1024,
  },
  medium: {
    preset: 'medium',
    stringSplitting: 0.5,
    controlFlowFlattening: 0.25,
    deadCode: 0.05,
    dispatcher: 0.5,
    opaquePredicates: 0.25,
    maxBytes: 1024 * 1024,
  },
  hard: {
    preset: 'high',
    stringSplitting: 0.75,
    controlFlowFlattening: 0.5,
    deadCode: 0.1,
    dispatcher: true,
    opaquePredicates: 0.5,
    maxBytes: 512 * 1024,
  },
};

const LEVEL_ALIASES = {
  low: 'low',
  easy: 'low',
  medium: 'medium',
  med: 'medium',
  normal: 'medium',
  hard: 'hard',
  high: 'hard',
};

// First recognised level word in args wins; unknown words are reported so
// the command can show usage instead of silently picking a level.
function parseEncLevel(args) {
  const words = (Array.isArray(args) ? args : String(args || '').split(/\s+/))
    .map((w) => String(w || '').trim().toLowerCase().replace(/^[.\-]/, ''))
    .filter(Boolean);
  for (const word of words) {
    if (LEVEL_ALIASES[word]) return { level: LEVEL_ALIASES[word], invalid: null };
  }
  return { level: 'hard', invalid: words[0] || null };
}

function encOptions(level) {
  const cfg = LEVELS[level] || LEVELS.hard;
  return {
    target: 'node',
    preset: false,
    compact: true,
    minify: true,
    pack: false,
    flatten: false,
    identifierGenerator: 'hexadecimal',
    renameVariables: true,
    renameGlobals: false,
    renameLabels: true,
    stringConcealing: true,
    stringEncoding: true,
    stringSplitting: cfg.stringSplitting,
    duplicateLiteralsRemoval: 1,
    calculator: true,
    hexadecimalNumbers: true,
    controlFlowFlattening: cfg.controlFlowFlattening,
    deadCode: cfg.deadCode,
    dispatcher: cfg.dispatcher,
    opaquePredicates: cfg.opaquePredicates,
    globalConcealing: false,
    variableMasking: false,
    objectExtraction: true,
    movedDeclarations: true,
    astScrambler: true,
  };
}

let JsConfuser = null;
const loadJsConfuser = () => (JsConfuser ||= require('js-confuser'));

// Returns the obfuscated code string. JS-Confuser 2.x resolves to
// { code } — older callers treating the result as a string broke .enc.
async function obfuscateJs(code, level, impl) {
  const confuser = impl || loadJsConfuser();
  const result = await confuser.obfuscate(String(code), encOptions(level));
  const out = typeof result === 'string' ? result : result && result.code;
  if (!out || typeof out !== 'string') throw new Error('Obfuscator returned no code');
  return out;
}

module.exports = { LEVELS, parseEncLevel, encOptions, obfuscateJs };
