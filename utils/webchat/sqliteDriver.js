'use strict';

/**
 * Resilient SQLite driver for June-X Web Chat.
 *
 * Resolution order:
 *   1. better-sqlite3 (native, fastest — falls back from WAL to DELETE if container FS rejects WAL)
 *   2. node:sqlite    (Node >= 22.13 built-in — zero native addon required)
 *   3. sql.js WASM    (works on any VPS / restricted Pterodactyl container where native SQLite
 *                      throws SQLITE_CANTOPEN "unable to open database file")
 *   4. memory no-op   (never crashes /chat even if all SQLite drivers are missing)
 */

const fs = require('fs');
const path = require('path');

function normaliseParam(value) {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.getTime();
    return value;
}

class SqlJsStatementProxy {
    constructor(wrapper, sql) {
        this._w = wrapper;
        this._sql = sql;
    }

    run(...params) {
        const clean = params.map(normaliseParam);
        const sqlDb = this._w._sqlDb;
        if (!sqlDb) {
            this._w._queue.push({ type: 'run', sql: this._sql, params: clean });
            return { changes: 0 };
        }
        const stmt = sqlDb.prepare(this._sql);
        try {
            stmt.bind(clean);
            stmt.step();
            this._w._markDirty();
            return { changes: sqlDb.getRowsModified ? sqlDb.getRowsModified() : 1 };
        } finally {
            stmt.free();
        }
    }

    get(...params) {
        const sqlDb = this._w._sqlDb;
        if (!sqlDb) return undefined;
        const stmt = sqlDb.prepare(this._sql);
        try {
            stmt.bind(params.map(normaliseParam));
            return stmt.step() ? stmt.getAsObject() : undefined;
        } finally {
            stmt.free();
        }
    }

    all(...params) {
        const sqlDb = this._w._sqlDb;
        if (!sqlDb) return [];
        const stmt = sqlDb.prepare(this._sql);
        try {
            stmt.bind(params.map(normaliseParam));
            const out = [];
            while (stmt.step()) out.push(stmt.getAsObject());
            return out;
        } finally {
            stmt.free();
        }
    }
}

class SqlJsAsyncProxyDb {
    constructor(filePath, { onReady, log } = {}) {
        this.driver = 'sql.js';
        this.filePath = filePath;
        this._sqlDb = null;
        this._queue = [];
        this._dirty = false;
        this._saveTimer = null;
        this._closed = false;
        this._log = log || (() => {});

        this.ready = this._init(onReady).catch((err) => {
            this.driver = 'memory';
            this._log(`[ WEB ] sql.js fallback unavailable (${err.message}); running in-memory`, 'yellow');
        });
    }

    async _init(onReady) {
        const sqlJsModule = require('sql.js');
        const initSqlJs = typeof sqlJsModule === 'function' ? sqlJsModule : sqlJsModule.default;
        if (typeof initSqlJs !== 'function') throw new Error('sql.js initializer not found');

        const wasmDir = path.dirname(require.resolve('sql.js'));
        const SQL = await initSqlJs({
            locateFile: (file) => path.join(wasmDir, file),
        });
        if (this._closed) return;

        let initialBytes = null;
        try {
            if (fs.existsSync(this.filePath)) {
                const buf = fs.readFileSync(this.filePath);
                if (buf && buf.length > 0) initialBytes = buf;
            }
        } catch (_) {}

        let sqlDb;
        try {
            sqlDb = new SQL.Database(initialBytes);
        } catch (_) {
            // Corrupt/unreadable file — start clean rather than crashing the web UI.
            sqlDb = new SQL.Database();
        }
        this._sqlDb = sqlDb;

        // Replay schema, migrations, and any early writes buffered while WASM loaded.
        const queued = this._queue.splice(0, this._queue.length);
        for (const item of queued) {
            try {
                if (item.type === 'exec') {
                    this._sqlDb.exec(item.sql);
                } else if (item.type === 'run') {
                    const stmt = this._sqlDb.prepare(item.sql);
                    try {
                        stmt.bind(item.params);
                        stmt.step();
                    } finally {
                        stmt.free();
                    }
                }
            } catch (_) {}
        }
        this._markDirty();
        this._log('[ WEB ] Chat store ready (sql.js WASM fallback)', 'cyan');
        if (typeof onReady === 'function') onReady();
    }

    prepare(sql) {
        return new SqlJsStatementProxy(this, sql);
    }

    exec(sql) {
        if (!this._sqlDb) {
            this._queue.push({ type: 'exec', sql });
            return;
        }
        this._sqlDb.exec(sql);
        this._markDirty();
    }

    pragma() {
        return [];
    }

    _markDirty() {
        this._dirty = true;
        if (this._saveTimer || this._closed) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this.flush();
        }, 2000);
        this._saveTimer.unref?.();
    }

    flush() {
        if (this._saveTimer) {
            clearTimeout(this._saveTimer);
            this._saveTimer = null;
        }
        if (!this._sqlDb || !this._dirty) return;
        this._dirty = false;
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            const data = Buffer.from(this._sqlDb.export());
            const tmp = `${this.filePath}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, data);
            fs.renameSync(tmp, this.filePath);
        } catch (_) {}
    }

    close() {
        this._closed = true;
        this.flush();
        try { this._sqlDb?.close?.(); } catch (_) {}
        this._sqlDb = null;
    }
}

function tryOpenBetterSqlite(dbPath) {
    const forceSqlJs = /^(1|true|yes|on)$/i.test(String(process.env.JUNE_FORCE_SQLJS || ''))
        || ['wasm', 'sqljs', 'sql.js'].includes(String(process.env.JUNE_SQLITE_DRIVER || '').trim().toLowerCase());
    if (forceSqlJs) return null;

    let Database;
    try {
        Database = require('better-sqlite3');
    } catch (_) {
        return null;
    }

    let db = null;
    try {
        db = new Database(dbPath);
        try {
            db.pragma('journal_mode = WAL');
        } catch (_) {
            // Some container overlay filesystems disallow WAL shm locks; fall back to DELETE mode.
            try { db.pragma('journal_mode = DELETE'); } catch (_) {}
        }
        // Quick write/read smoke test so restricted mounts fall through cleanly.
        db.exec('CREATE TABLE IF NOT EXISTS _wc_probe (k INTEGER PRIMARY KEY)');
        db.driver = 'better-sqlite3';
        db.ready = Promise.resolve();
        db.flush = () => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {} };
        return db;
    } catch (_) {
        try { db?.close?.(); } catch (_) {}
        return null;
    }
}

function tryOpenNodeSqlite(dbPath) {
    const forceSqlJs = /^(1|true|yes|on)$/i.test(String(process.env.JUNE_FORCE_SQLJS || ''))
        || ['wasm', 'sqljs', 'sql.js'].includes(String(process.env.JUNE_SQLITE_DRIVER || '').trim().toLowerCase());
    if (forceSqlJs) return null;

    let db = null;
    try {
        const nodeSqlite = require('../juneDb/nodeSqliteDatabase');
        if (!nodeSqlite.init()) return null;
        db = new nodeSqlite.NodeSqliteDatabase(dbPath);
        try { db.pragma('journal_mode = WAL'); } catch (_) {
            try { db.pragma('journal_mode = DELETE'); } catch (_) {}
        }
        db.exec('CREATE TABLE IF NOT EXISTS _wc_probe (k INTEGER PRIMARY KEY)');
        db.driver = 'node:sqlite';
        db.ready = Promise.resolve();
        db.flush = () => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {} };
        return db;
    } catch (_) {
        try { db?.close?.(); } catch (_) {}
        return null;
    }
}

function openWebChatDb(dbPath, { log } = {}) {
    try {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    } catch (_) {}

    const better = tryOpenBetterSqlite(dbPath);
    if (better) return better;

    const builtin = tryOpenNodeSqlite(dbPath);
    if (builtin) {
        if (log) log('[ WEB ] Chat store using Node built-in node:sqlite', 'cyan');
        return builtin;
    }

    if (log) log('[ WEB ] Native SQLite unavailable for chat store; falling back to sql.js WASM', 'yellow');
    return new SqlJsAsyncProxyDb(dbPath, { log });
}

module.exports = { openWebChatDb };
