const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
const { execFileSync } = require("child_process");
// Required lazily so this file can be loaded (and its source-preparation
// helper unit-tested) where js-confuser is not installed; the build CI
// installs it under .github/build/node_modules.
let JSConfuser = null;
let JSConfuserVersion = "uninstalled";
try {
  JSConfuserVersion = require("js-confuser/package.json").version;
} catch (_) { /* obfuscateSource() will surface the real error */ }
function loadJSConfuser() {
  if (!JSConfuser) JSConfuser = require("js-confuser");
  return JSConfuser;
}

const SOURCE = __dirname;
const OUTPUT = path.join(__dirname, "June x on");
const OUTPUT_RESOLVED = path.resolve(OUTPUT);
const CACHE_FILE = path.join(__dirname, ".obfuscate-cache.json");

// Low-RAM, crash-safe 3-tier JS-Confuser pipeline with dual in-place XOR/Affine
// shuffled-Base64 string ciphers.
// NOTE: `dispatcher`, `variableMasking`, `globalConcealing`, and `movedDeclarations`
// are deliberately disabled on js-confuser 2.1.3 because they have known AST bugs:
//  - `variableMasking` + `dispatcher` + `stringConcealing` can emit
//    `function __Uint8Array(...){...}[...]=...` (turning a function declaration
//    into an unbound expression -> `TypeError: __Uint8Array is not a function`).
//  - `globalConcealing` can misclassify local `let` destructuring bindings as
//    `globalThis[...]` -> `TypeError: fn(...) is not a function`.
//  - `movedDeclarations` collides with local scopes under hoisting.
const OBFUSCATOR_CONFIG_ID = "js-confuser-katabump-safe-v4";
const STANDARD_BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const LARGE_COMMAND_MIN_BYTES = 50 * 1024;
const SMALL_CORE_MAX_BYTES = 50 * 1024;

const BASE_OBFUSCATION_OPTIONS = {
  target: "node",
  compact: true,
  minify: true,
  pack: false,
  renameVariables: true,
  renameGlobals: false,
  renameLabels: true,
  identifierGenerator: "randomized",
  stringConcealing: true,
  stringEncoding: false,
  duplicateLiteralsRemoval: 0.75,
  hexadecimalNumbers: true,
  deadCode: 0,
  dispatcher: false,
  variableMasking: false,
  globalConcealing: false,
  movedDeclarations: false
};

// Tier 1 (lean): giant command categories (commands/*/*.js >= 50 KB)
// All 22 categories load eagerly at boot; keeping CFF/opaquePredicates off
// keeps boot RAM & CPU lean enough for tight containers (KataBump 308 MB).
const LEAN_COMMAND_OPTIONS = {
  ...BASE_OBFUSCATION_OPTIONS,
  calculator: false,
  astScrambler: false,
  objectExtraction: false,
  controlFlowFlattening: 0,
  opaquePredicates: 0,
  stringSplitting: 0
};

// Tier 2 (balanced): smaller command categories + large root entry files
// (index.js, database.js, handler.js)
const BALANCED_OPTIONS = {
  ...BASE_OBFUSCATION_OPTIONS,
  calculator: true,
  astScrambler: true,
  objectExtraction: false,
  controlFlowFlattening: 0,
  opaquePredicates: 0,
  stringSplitting: 0.15
};

// Tier 3 (hardened): core engine & utility modules (utils/**/*.js < 50 KB)
const HARDENED_CORE_OPTIONS = {
  ...BASE_OBFUSCATION_OPTIONS,
  calculator: true,
  astScrambler: true,
  objectExtraction: true,
  controlFlowFlattening: 0.2,
  opaquePredicates: 0.15,
  stringSplitting: 0.25
};

function selectProfile(relPath, byteLength) {
  const normalized = String(relPath || "").split(path.sep).join("/");
  const size = Number(byteLength) || 0;
  const isCommand = /^commands\//.test(normalized);
  const isUtil = /^utils\//.test(normalized);

  if (isCommand && size >= LARGE_COMMAND_MIN_BYTES) {
    return { tier: "lean", options: LEAN_COMMAND_OPTIONS };
  }
  if (isUtil && size < SMALL_CORE_MAX_BYTES) {
    return { tier: "hardened", options: HARDENED_CORE_OPTIONS };
  }
  return { tier: "balanced", options: BALANCED_OPTIONS };
}

// Deterministic JSON: object keys sorted recursively, so the signature
// depends on option VALUES, not on the order they happen to be written in.
function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

// Anything in this set is skipped entirely, at EVERY directory level.
const EXCLUDE_NAMES = new Set([
  ".git",
  ".github",
  "node_modules",
  "June x on",
  "obfuscator.js",
  "package-lock.json",
  ".gitignore",
  ".env",
  "README.md",
  ".obfuscate-cache.json",
  "buildMeta.json"
]);

// Load previous run's cache: relative path -> { hash, signature, output }.
let cache = {};
if (fs.existsSync(CACHE_FILE)) {
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch (err) {
    console.log(`⚠ Could not parse cache file, starting fresh: ${err.message}`);
  }
}
const newCache = {};

function hashContent(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

// Category command files contain only command code ending in
// `const commands = [...]` — no export line; the command loader appends
// it in memory. Obfuscated output cannot rely on that (renameVariables
// renames `commands`), so for commands/<category>/<file>.js the export
// is appended to the SOURCE before obfuscation and renamed consistently
// with the array. The loader detects the already-exporting result and
// uses it as-is.
function prepareSourceForObfuscation(code, relPath) {
  const normalized = String(relPath).split(path.sep).join("/");
  if (/^commands\/[^/]+\/[^/]+\.js$/.test(normalized) && !code.includes("module.exports")) {
    return code + "\nmodule.exports = commands;\n";
  }
  return code;
}

function createSeededRandom(seedText) {
  let seed = Number.parseInt(seedText.slice(0, 8), 16) >>> 0;
  if (seed === 0) seed = 0x6d2b79f5;

  return function seededRandom() {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function deriveShuffledAlphabet(random) {
  const alphabet = STANDARD_BASE64.split("");
  for (let i = alphabet.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [alphabet[i], alphabet[j]] = [alphabet[j], alphabet[i]];
  }
  return alphabet.join("");
}

function deriveKeyBytes(random, length) {
  const key = [];
  for (let i = 0; i < length; i++) {
    key.push(Math.floor(random() * 251) + 3);
  }
  return key;
}

// Fast, zero-alphabet-loop, in-place-Buffer XOR + shuffled-Base64 encoder.
// Decodes with a single Buffer allocation and no plaintext "ABC..." literal.
function createXorBase64Encoding(fileHash) {
  const random = createSeededRandom(fileHash);
  const customAlphabet = deriveShuffledAlphabet(random);
  const key = deriveKeyBytes(random, 8);
  const stride = (Math.floor(random() * 29) * 2) + 13;

  function encode(value) {
    const buf = Buffer.from(value, "utf8");
    for (let i = 0; i < buf.length; i++) {
      buf[i] ^= key[i & 7] ^ ((i * stride) & 255);
    }
    const base64 = buf.toString("base64");
    let encoded = "";
    for (let i = 0; i < base64.length; i++) {
      const ch = base64[i];
      const idx = STANDARD_BASE64.indexOf(ch);
      encoded += idx < 0 ? ch : customAlphabet[idx];
    }
    return encoded;
  }

  function decode(value) {
    let base64 = "";
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      const idx = customAlphabet.indexOf(ch);
      base64 += idx < 0 ? ch : STANDARD_BASE64[idx];
    }
    const buf = Buffer.from(base64, "base64");
    for (let i = 0; i < buf.length; i++) {
      buf[i] ^= key[i & 7] ^ ((i * stride) & 255);
    }
    return buf.toString("utf8");
  }

  return {
    identity: `${OBFUSCATOR_CONFIG_ID}-xor-${fileHash.slice(0, 12)}`,
    code: `function {fnName}(s){const a=${JSON.stringify(customAlphabet)},k=${JSON.stringify(key)};let r="";for(let i=0;i<s.length;i++){const j=a.indexOf(s[i]);r+=j<0?s[i]:String.fromCharCode(j<26?j+65:j<52?j+71:j<62?j-4:j===62?43:47)}const b=Buffer.from(r,"base64");for(let i=0;i<b.length;i++)b[i]^=k[i&7]^((i*${stride})&255);return b.toString("utf8")}`,
    encode,
    decode
  };
}

// Second independent per-file encoder: in-place rolling affine byte cipher +
// independent shuffled Base64 alphabet.
function createAffineBase64Encoding(fileHash) {
  const secondSeed = hashContent(`affine:${fileHash}`);
  const random = createSeededRandom(secondSeed);
  const customAlphabet = deriveShuffledAlphabet(random);
  const key = deriveKeyBytes(random, 8);
  const stride = (Math.floor(random() * 23) * 2) + 17;

  function encode(value) {
    const buf = Buffer.from(value, "utf8");
    for (let i = 0; i < buf.length; i++) {
      buf[i] = (buf[i] + key[i & 7] + ((i * stride) & 255)) & 255;
    }
    const base64 = buf.toString("base64");
    let encoded = "";
    for (let i = 0; i < base64.length; i++) {
      const ch = base64[i];
      const idx = STANDARD_BASE64.indexOf(ch);
      encoded += idx < 0 ? ch : customAlphabet[idx];
    }
    return encoded;
  }

  function decode(value) {
    let base64 = "";
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      const idx = customAlphabet.indexOf(ch);
      base64 += idx < 0 ? ch : STANDARD_BASE64[idx];
    }
    const buf = Buffer.from(base64, "base64");
    for (let i = 0; i < buf.length; i++) {
      buf[i] = (buf[i] - key[i & 7] - ((i * stride) & 255)) & 255;
    }
    return buf.toString("utf8");
  }

  return {
    identity: `${OBFUSCATOR_CONFIG_ID}-aff-${secondSeed.slice(0, 12)}`,
    code: `function {fnName}(s){const a=${JSON.stringify(customAlphabet)},k=${JSON.stringify(key)};let r="";for(let i=0;i<s.length;i++){const j=a.indexOf(s[i]);r+=j<0?s[i]:String.fromCharCode(j<26?j+65:j<52?j+71:j<62?j-4:j===62?43:47)}const b=Buffer.from(r,"base64");for(let i=0;i<b.length;i++)b[i]=(b[i]-k[i&7]-((i*${stride})&255))&255;return b.toString("utf8")}`,
    encode,
    decode
  };
}

function createCustomStringEncodings(fileHash) {
  return [
    () => createXorBase64Encoding(fileHash),
    () => createAffineBase64Encoding(fileHash)
  ];
}

// Cache signature: everything that can change the obfuscated output for an
// unchanged source file. Any tweak to any tier's options, cutoffs, or custom
// encoder source automatically invalidates stale cached entries.
const BUILD_SIGNATURE = crypto
  .createHash("sha256")
  .update(stableStringify({
    jsConfuserVersion: JSConfuserVersion,
    configId: OBFUSCATOR_CONFIG_ID,
    largeCommandMinBytes: LARGE_COMMAND_MIN_BYTES,
    smallCoreMaxBytes: SMALL_CORE_MAX_BYTES,
    leanCommandOptions: LEAN_COMMAND_OPTIONS,
    balancedOptions: BALANCED_OPTIONS,
    hardenedCoreOptions: HARDENED_CORE_OPTIONS,
    standardBase64: STANDARD_BASE64,
    xorEncodingSource: String(createXorBase64Encoding),
    affineEncodingSource: String(createAffineBase64Encoding),
    selectProfileSource: String(selectProfile),
    prepareSource: String(prepareSourceForObfuscation),
    seededRandomSource: String(createSeededRandom)
  }))
  .digest("hex");

// Guard against js-confuser emitting a function declaration immediately
// followed by `[` (without a semicolon), which JS parses as an unbound
// function expression + computed property access (`X is not a function`).
const BROKEN_FUNC_BRACKET_RE = /function\s+[A-Za-z0-9_$]+\([^)]*\)\{[^}]*\}\[/;

async function obfuscateSource(code, fileHash, relPath = "") {
  const originalRandom = Math.random;
  Math.random = createSeededRandom(fileHash);
  const { options } = selectProfile(relPath, Buffer.byteLength(code, "utf8"));

  try {
    const result = await loadJSConfuser().obfuscate(code, {
      ...options,
      customStringEncodings: createCustomStringEncodings(fileHash)
    });

    // Fail fast if JS-Confuser ever emits invalid JS syntax or broken ASI.
    new vm.Script(`(function(exports,require,module,__filename,__dirname){${result.code}\n})`, {
      filename: relPath || "obfuscated.js"
    });
    if (BROKEN_FUNC_BRACKET_RE.test(result.code)) {
      throw new Error(`Unsafe function-bracket ASI sequence emitted in ${relPath || "obfuscated.js"}`);
    }

    return result.code;
  } finally {
    Math.random = originalRandom;
  }
}

async function processDirectory(source, output) {
  // Belt-and-suspenders: never recurse into the output directory itself.
  if (path.resolve(source) === OUTPUT_RESOLVED) {
    console.log(`⨯ Refused to walk into output dir: ${source}`);
    return;
  }

  // Read the source listing before creating the output directory.
  const items = fs.readdirSync(source);
  fs.mkdirSync(output, { recursive: true });

  for (const item of items) {
    if (EXCLUDE_NAMES.has(item)) {
      console.log(`⨯ Skipped: ${path.relative(SOURCE, path.join(source, item))}`);
      continue;
    }

    const sourcePath = path.join(source, item);
    const outputPath = path.join(output, item);

    if (path.resolve(sourcePath) === OUTPUT_RESOLVED) {
      console.log(`⨯ Skipped (is output dir): ${item}`);
      continue;
    }

    // lstatSync detects the link itself rather than following its target.
    const stat = fs.lstatSync(sourcePath);
    if (stat.isSymbolicLink()) {
      console.log(`⨯ Skipped symlink: ${item}`);
      continue;
    }

    if (stat.isDirectory()) {
      await processDirectory(sourcePath, outputPath);
      continue;
    }

    if (path.extname(item).toLowerCase() === ".js") {
      const code = fs.readFileSync(sourcePath, "utf8");
      const relPath = path.relative(SOURCE, sourcePath);
      const hash = hashContent(code);
      const cached = cache[relPath];
      const { tier } = selectProfile(relPath, Buffer.byteLength(code, "utf8"));
      let obfuscatedCode;

      if (cached && cached.hash === hash && cached.signature === BUILD_SIGNATURE) {
        obfuscatedCode = cached.output;
        console.log(`= Unchanged, reused cache: ${relPath}`);
      } else {
        obfuscatedCode = await obfuscateSource(prepareSourceForObfuscation(code, relPath), hash, relPath);
        console.log(`✓ Obfuscated [${tier}] with JS-Confuser ${JSConfuserVersion}: ${relPath}`);
      }

      newCache[relPath] = {
        hash,
        signature: BUILD_SIGNATURE,
        output: obfuscatedCode
      };
      fs.writeFileSync(outputPath, obfuscatedCode, "utf8");
    } else {
      fs.copyFileSync(sourcePath, outputPath);
      console.log(`→ Copied: ${path.relative(SOURCE, sourcePath)}`);
    }
  }
}

function collectBuildMeta() {
  const git = (args) => {
    try {
      return execFileSync("git", args, {
        cwd: SOURCE,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000
      }).trim();
    } catch (_) {
      return "";
    }
  };

  const gitSha = git(["rev-parse", "--short=7", "HEAD"]);
  const envSha = String(process.env.GITHUB_SHA || "").trim().slice(0, 7);
  const id = gitSha || envSha || null;
  if (!id) return null;

  const gitBranch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  const envBranch = String(process.env.GITHUB_REF_NAME || "").trim();
  const branch = (gitBranch && gitBranch !== "HEAD" ? gitBranch : envBranch) || null;

  const epoch = Number(git(["show", "-s", "--format=%ct", "HEAD"]));
  const when = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : new Date();
  const date = when.toISOString().slice(0, 16).replace("T", " ") + " UTC";

  return { id, branch, date };
}

function writeBuildMeta(outputDir) {
  const meta = collectBuildMeta();
  if (!meta) return null;
  const metaDir = path.join(outputDir, "utils");
  fs.mkdirSync(metaDir, { recursive: true });
  const metaPath = path.join(metaDir, "buildMeta.json");
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  console.log(`✓ Wrote build metadata: utils/buildMeta.json (${meta.id} · ${meta.date})`);
  return meta;
}

async function main() {
  // Remove the previous generated build before creating a fresh one.
  if (fs.existsSync(OUTPUT)) {
    fs.rmSync(OUTPUT, { recursive: true, force: true });
  }

  await processDirectory(SOURCE, OUTPUT);
  writeBuildMeta(OUTPUT);

  const temporaryCache = `${CACHE_FILE}.tmp`;
  fs.writeFileSync(temporaryCache, JSON.stringify(newCache, null, 2), "utf8");
  fs.renameSync(temporaryCache, CACHE_FILE);
  console.log(`\nCache written: ${Object.keys(newCache).length} JS file(s) tracked.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Obfuscation failed:", err);
    process.exitCode = 1;
  });
}

module.exports = {
  prepareSourceForObfuscation,
  collectBuildMeta,
  writeBuildMeta,
  selectProfile,
  createCustomStringEncodings
};
