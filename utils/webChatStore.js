/**
 * June-X Ultra — Web Chat persistence (utils/webChatStore.js)
 *
 * Four jobs:
 *   1. Message search index — every message is written to a small SQLite
 *      database (better-sqlite3, already a project dependency) so the web
 *      chat can search and page through history that survives restarts.
 *   2. Phonebook — number → WhatsApp profile name (pushName), persisted to a
 *      JSON file, so the chat list shows "Amaka" instead of 2348111111111.
 *   3. Message meta — per-message status (✓/✓✓ ticks), reactions, quoted
 *      blocks, edits, deletes and poll state.
 *   4. Read state — per-chat last-read timestamp that drives unread badges.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { openWebChatDb } = require('./webchat/sqliteDriver');
const { messageText, msgTs, digits, msgSenderOf, unwrapMessage, cleanDisplayName } = require('./webChatText');

const MAX_ROWS = 500000;
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000; // keep a year of history, like WhatsApp

function createWebChatStore({ dbPath, phonebookPath, log }) {
    try { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); } catch (_) {}
    try { fs.mkdirSync(path.dirname(phonebookPath), { recursive: true }); } catch (_) {}

    const db = openWebChatDb(dbPath, { log });
    db.exec(`
        CREATE TABLE IF NOT EXISTS webchat_messages (
            chat_jid  TEXT NOT NULL,
            msg_id    TEXT NOT NULL,
            from_me   INTEGER NOT NULL,
            sender    TEXT,
            push_name TEXT,
            text      TEXT,
            ts        INTEGER NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_text ON webchat_messages(text);
        CREATE INDEX IF NOT EXISTS idx_webchat_ts ON webchat_messages(ts);
        CREATE INDEX IF NOT EXISTS idx_webchat_chat_ts ON webchat_messages(chat_jid, ts);
        CREATE INDEX IF NOT EXISTS idx_webchat_messages_msgid ON webchat_messages(msg_id);
        CREATE TABLE IF NOT EXISTS webchat_meta (
            chat_jid   TEXT NOT NULL,
            msg_id     TEXT NOT NULL,
            status     INTEGER,
            reactions  TEXT,
            edited     INTEGER DEFAULT 0,
            deleted    INTEGER DEFAULT 0,
            quoted     TEXT,
            updated_ts INTEGER NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_meta_msgid ON webchat_meta(msg_id);
        CREATE TABLE IF NOT EXISTS webchat_raw (
            chat_jid TEXT NOT NULL,
            msg_id   TEXT NOT NULL,
            ts       INTEGER NOT NULL,
            body     TEXT NOT NULL,
            PRIMARY KEY (chat_jid, msg_id)
        );
        CREATE TABLE IF NOT EXISTS webchat_read (
            chat_jid     TEXT PRIMARY KEY,
            last_read_ts INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_archived (
            chat_jid TEXT PRIMARY KEY,
            archived INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_calls (
            call_id   TEXT PRIMARY KEY,
            chat_jid  TEXT NOT NULL,
            direction TEXT NOT NULL,
            outcome   TEXT NOT NULL,
            is_video  INTEGER NOT NULL,
            ts        INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webchat_flags (
            chat_jid      TEXT PRIMARY KEY,
            pinned        INTEGER NOT NULL DEFAULT 0,
            manual_unread INTEGER NOT NULL DEFAULT 0,
            blocked       INTEGER NOT NULL DEFAULT 0,
            business      INTEGER NOT NULL DEFAULT 0,
            suspended     INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS webchat_chats (
            chat_jid        TEXT PRIMARY KEY,
            name            TEXT,
            is_group        INTEGER NOT NULL DEFAULT 0,
            last_ts         INTEGER NOT NULL DEFAULT 0,
            preview         TEXT,
            unread_count    INTEGER NOT NULL DEFAULT 0,
            mute_end        INTEGER NOT NULL DEFAULT 0,
            updated_ts      INTEGER NOT NULL DEFAULT 0,
            last_from_me    INTEGER NOT NULL DEFAULT 0,
            last_msg_id     TEXT,
            last_media      TEXT,
            unread_mentions INTEGER NOT NULL DEFAULT 0,
            last_reaction   TEXT,
            last_sender     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_webchat_chats_ts ON webchat_chats(last_ts DESC);
        CREATE TABLE IF NOT EXISTS webchat_member_labels (
            group_jid  TEXT NOT NULL,
            member_jid TEXT NOT NULL,
            label      TEXT NOT NULL,
            updated_ts INTEGER NOT NULL,
            PRIMARY KEY (group_jid, member_jid)
        );
        CREATE TABLE IF NOT EXISTS webchat_pinned_msgs (
            chat_jid   TEXT PRIMARY KEY,
            msg_id     TEXT NOT NULL,
            sender     TEXT NOT NULL DEFAULT '',
            text       TEXT NOT NULL DEFAULT '',
            ts         INTEGER NOT NULL,
            expires_ts INTEGER NOT NULL DEFAULT 0
        );
    `);
    // Reaction rows and silent-control "· Unsupported message ·" rows written by earlier builds
    // show up as ghost bubbles that do not exist on WhatsApp. Remove them.
    db.prepare('DELETE FROM webchat_messages WHERE text = ?').run('❤️ Reaction');
    db.prepare('DELETE FROM webchat_messages WHERE text = ?').run('· Unsupported message ·');
    // Self-heal legacy group rows whose sender was stored as the group's own @g.us JID
    // (earlier builds ignored top-level HistorySync `msg.participant`). Recover real
    // senders from saved raw frames when available, then clear any remaining @g.us senders.
    function repairLegacyGroupSenders() {
        try {
            const badRaw = db.prepare(
                `SELECT m.chat_jid, m.msg_id, r.body
                   FROM webchat_messages m
                   JOIN webchat_raw r ON r.chat_jid = m.chat_jid AND r.msg_id = m.msg_id
                  WHERE m.chat_jid LIKE '%@g.us' AND m.sender LIKE '%@g.us'`
            ).all();
            if (badRaw.length) {
                const fixStmt = db.prepare(
                    `UPDATE webchat_messages
                        SET sender = ?, push_name = CASE WHEN push_name = '' AND ? <> '' THEN ? ELSE push_name END
                      WHERE chat_jid = ? AND msg_id = ?`
                );
                for (const row of badRaw) {
                    try {
                        const parsed = JSON.parse(row.body);
                        const realSender = msgSenderOf(parsed);
                        if (realSender && !realSender.endsWith('@g.us')) {
                            const realPush = cleanDisplayName(parsed?.pushName || '');
                            fixStmt.run(realSender, realPush, realPush, row.chat_jid, row.msg_id);
                        }
                    } catch (_) {}
                }
            }
            db.prepare(`UPDATE webchat_messages SET sender = '' WHERE chat_jid LIKE '%@g.us' AND sender LIKE '%@g.us'`).run();
        } catch (_) {}
    }
    let storeReady;
    if (db.driver === 'sql.js' && db.ready && typeof db.ready.then === 'function') {
        storeReady = db.ready.then(() => { repairLegacyGroupSenders(); }).catch(() => {});
    } else {
        repairLegacyGroupSenders();
        storeReady = db.ready || Promise.resolve();
    }
    // Prune blank non-group ghost rows created by stale app-state pin actions (no messages, no timestamp, no preview).
    try {
        db.prepare(
            `DELETE FROM webchat_chats
              WHERE is_group = 0 AND last_ts = 0 AND (preview IS NULL OR preview = '')
                AND chat_jid NOT IN (SELECT DISTINCT chat_jid FROM webchat_messages)
                AND chat_jid NOT IN (SELECT chat_jid FROM webchat_archived WHERE archived = 1)`
        ).run();
    } catch (_) {}
    // Forward-only migrations for databases created by earlier phases.
    for (const sql of [
        'ALTER TABLE webchat_meta ADD COLUMN quoted TEXT',
        'ALTER TABLE webchat_meta ADD COLUMN extra TEXT',
        'ALTER TABLE webchat_messages ADD COLUMN deleted INTEGER DEFAULT 0',
        'ALTER TABLE webchat_chats ADD COLUMN last_from_me INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE webchat_chats ADD COLUMN last_msg_id TEXT',
        'ALTER TABLE webchat_chats ADD COLUMN last_media TEXT',
        'ALTER TABLE webchat_chats ADD COLUMN unread_mentions INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE webchat_chats ADD COLUMN last_reaction TEXT',
        'ALTER TABLE webchat_chats ADD COLUMN last_sender TEXT',
        'ALTER TABLE webchat_flags ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE webchat_flags ADD COLUMN business INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE webchat_flags ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0',
        'ALTER TABLE webchat_flags ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0',
        "ALTER TABLE webchat_pinned_msgs ADD COLUMN sender TEXT NOT NULL DEFAULT ''",
    ]) {
        try { db.exec(sql); } catch (_) {}
    }

    const insertStmt = db.prepare(
        'INSERT OR REPLACE INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 0)'
    );
    const searchStmt = db.prepare(
        `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
           FROM webchat_messages
          WHERE text LIKE ? ESCAPE '\\' AND deleted = 0 AND chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast'
          ORDER BY ts DESC
          LIMIT ?`
    );
    const pruneStmt = db.prepare('DELETE FROM webchat_messages WHERE ts < ?');
    const pruneMetaStmt = db.prepare('DELETE FROM webchat_meta WHERE updated_ts < ?');
    const countStmt = db.prepare('SELECT COUNT(*) AS c FROM webchat_messages');
    const pruneOverflowStmt = db.prepare(
        'DELETE FROM webchat_messages WHERE ts < (SELECT ts FROM webchat_messages ORDER BY ts DESC LIMIT 1 OFFSET ?)'
    );
    const getMetaStmt = db.prepare(
        'SELECT status, reactions, edited, deleted, quoted, extra FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?'
    );
    const upsertMetaStmt = db.prepare(
        `INSERT INTO webchat_meta (chat_jid, msg_id, status, reactions, edited, deleted, quoted, extra, updated_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid, msg_id) DO UPDATE SET
            status = excluded.status,
            reactions = excluded.reactions,
            edited = excluded.edited,
            deleted = excluded.deleted,
            quoted = excluded.quoted,
            extra = excluded.extra,
            updated_ts = excluded.updated_ts`
    );
    const metasStmtCache = new Map();
    const getMetasStmt = (n) => {
        if (!metasStmtCache.has(n)) {
            metasStmtCache.set(n, db.prepare(
                `SELECT msg_id, status, reactions, edited, deleted, quoted, extra
                   FROM webchat_meta
                  WHERE chat_jid = ? AND msg_id IN (${Array(n).fill('?').join(',')})`
            ));
        }
        return metasStmtCache.get(n);
    };
    const setReadStmt = db.prepare(
        'INSERT INTO webchat_read (chat_jid, last_read_ts) VALUES (?, ?) ON CONFLICT(chat_jid) DO UPDATE SET last_read_ts = excluded.last_read_ts'
    );
    const getReadStmt = db.prepare('SELECT last_read_ts FROM webchat_read WHERE chat_jid = ?');
    const setArchivedStmt = db.prepare('INSERT OR REPLACE INTO webchat_archived (chat_jid, archived) VALUES (?, ?)');
    const getArchivedStmt = db.prepare('SELECT archived FROM webchat_archived WHERE chat_jid = ?');

    function setArchived(chatJid, archived) {
        try { setArchivedStmt.run(String(chatJid), archived ? 1 : 0); } catch (_) {}
    }
    function isArchived(chatJid) {
        try { return getArchivedStmt.get(String(chatJid))?.archived === 1; } catch (_) { return false; }
    }
    const updateTextStmt = db.prepare('UPDATE webchat_messages SET text = ? WHERE chat_jid = ? AND msg_id = ?');
    const markDeletedStmt = db.prepare('UPDATE webchat_messages SET deleted = 1 WHERE chat_jid = ? AND msg_id = ?');
    const upsertChatInsertStmt = db.prepare(
        `INSERT OR IGNORE INTO webchat_chats
            (chat_jid, name, is_group, last_ts, preview, unread_count, mute_end, updated_ts, last_from_me, last_msg_id, last_media, unread_mentions, last_sender)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const upsertChatUpdateStmt = db.prepare(
        `UPDATE webchat_chats SET
            name = CASE WHEN ? IS NOT NULL AND ? <> '' THEN ? ELSE name END,
            is_group = CASE WHEN ? = 1 THEN 1 ELSE is_group END,
            last_from_me = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_from_me END,
            last_msg_id = CASE WHEN ? IS NOT NULL AND ? <> '' AND ? >= last_ts THEN ? ELSE last_msg_id END,
            last_media = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_media END,
            last_sender = CASE WHEN ? >= 0 AND ? >= last_ts THEN ? ELSE last_sender END,
            preview = CASE
                WHEN ? IS NOT NULL AND ? <> '' AND ? >= last_ts THEN ?
                WHEN (preview IS NULL OR preview = '') AND ? IS NOT NULL AND ? <> '' THEN ?
                ELSE preview
            END,
            last_ts = CASE WHEN ? > last_ts THEN ? ELSE last_ts END,
            unread_count = CASE WHEN ? >= 0 THEN ? ELSE unread_count END,
            unread_mentions = CASE WHEN ? >= 0 THEN ? ELSE unread_mentions END,
            mute_end = CASE WHEN ? >= 0 THEN ? ELSE mute_end END,
            updated_ts = ?
         WHERE chat_jid = ?`
    );
    const clearChatUnreadStmt = db.prepare('UPDATE webchat_chats SET unread_count = 0, unread_mentions = 0 WHERE chat_jid = ?');
    const incMentionStmt = db.prepare('UPDATE webchat_chats SET unread_mentions = unread_mentions + 1 WHERE chat_jid = ?');
    const getLastReactionStmt = db.prepare('SELECT last_reaction FROM webchat_chats WHERE chat_jid = ?');
    const setLastReactionStmt = db.prepare('UPDATE webchat_chats SET last_reaction = ?, updated_ts = ? WHERE chat_jid = ?');
    const updatePreviewByMsgStmt = db.prepare('UPDATE webchat_chats SET preview = ?, updated_ts = ? WHERE chat_jid = ? AND last_msg_id = ?');
    const deleteChatStmt = db.prepare('DELETE FROM webchat_chats WHERE chat_jid = ?');
    const listChatsStmt = db.prepare(
        `SELECT chat_jid, name, is_group, last_ts, preview, unread_count, mute_end,
                last_from_me, last_msg_id, last_media, unread_mentions, last_reaction, last_sender
           FROM webchat_chats
          WHERE chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast'
          ORDER BY last_ts DESC, updated_ts DESC
          LIMIT ?`
    );
    const chatCountStmt = db.prepare(
        `SELECT COUNT(*) AS c FROM webchat_chats
          WHERE chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid NOT LIKE '%@broadcast'`
    );

    /* ── phonebook ─────────────────────────────────────────────────────── */
    let phonebook = {};
    try {
        phonebook = JSON.parse(fs.readFileSync(phonebookPath, 'utf8')) || {};
    } catch (_) {}
    let phonebookDirty = false;
    for (const [k, v] of Object.entries(phonebook)) {
        const cleaned = cleanDisplayName(v?.name || '');
        if (!cleaned) {
            delete phonebook[k];
            phonebookDirty = true;
        } else if (cleaned !== v.name) {
            phonebook[k] = { ...v, name: cleaned };
            phonebookDirty = true;
        }
    }

    function savePhonebook() {
        if (!phonebookDirty) return;
        phonebookDirty = false;
        try {
            const tmp = phonebookPath + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(phonebook, null, 1));
            fs.renameSync(tmp, phonebookPath);
        } catch (_) {}
    }
    setInterval(savePhonebook, 30 * 1000).unref?.();

    /* ── message index ─────────────────────────────────────────────────── */
    function logMessage(msg, opts) {
        try {
            if (!msg?.key?.id || !msg?.key?.remoteJid) return;
            const jid = msg.key.remoteJid;
            // Reactions are not messages. They update the reacted-to message's meta
            // (webchat_meta.reactions), so they must never become rows of their own.
            if (unwrapMessage(msg.message || {}).reactionMessage) return;
            const text = messageText(msg, opts);
            if (!text) return;
            const push = cleanDisplayName(msg.pushName || '');
            const sender = msgSenderOf(msg);
            insertStmt.run(
                jid,
                String(msg.key.id),
                msg.key.fromMe ? 1 : 0,
                sender,
                push,
                text,
                msgTs(msg) || Date.now()
            );
            // Keep the full body of media messages so /api/media still works after the
            // in-memory recent store has dropped them (restart, eviction, or a missed echo).
            const inner = unwrapMessage(msg.message || {});
            if (['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'documentMessage', 'stickerMessage'].some((k) => inner[k])) {
                saveRaw(jid, String(msg.key.id), msgTs(msg) || Date.now(), msg);
            }
            // Phonebook: remember the WhatsApp profile name of incoming senders (both 1:1 DMs
            // and group participants), never attributing a member's pushName to a group JID.
            const hasParticipant = !!(msg.key.participant || msg.participant || msg.key.participantAlt);
            if (!msg.key.fromMe && push) {
                const targetJid = hasParticipant ? sender : (!jid.endsWith('@g.us') ? jid : '');
                const num = targetJid ? digits(targetJid) : '';
                // A saved contact name (from the address book) always wins over a profile name.
                if (num && !phonebook[num]?.saved && phonebook[num]?.name !== push) {
                    phonebook[num] = { name: push, updated: Date.now() };
                    phonebookDirty = true;
                }
            }
        } catch (_) {}
    }

    // Optional chat scope: `jids` restricts the search to those chat addresses.
    function search(q, limit = 50, jids = null) {
        // Escape LIKE wildcards so user input can't break out of the pattern.
        const escaped = String(q).replace(/[\\%_]/g, (ch) => '\\' + ch);
        const pattern = `%${escaped}%`;
        let rows;
        if (jids && jids.length) {
            const placeholders = jids.map(() => '?').join(',');
            rows = db.prepare(
                `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
                   FROM webchat_messages
                  WHERE text LIKE ? ESCAPE '\\' AND deleted = 0 AND chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' AND chat_jid IN (${placeholders})
                  ORDER BY ts DESC LIMIT ?`
            ).all(pattern, ...jids, limit);
        } else {
            rows = searchStmt.all(pattern, limit);
        }
        return rows.map((r) => ({
            chatJid: r.chat_jid,
            msgId: r.msg_id,
            fromMe: !!r.from_me,
            sender: r.sender,
            pushName: r.push_name,
            text: r.text,
            ts: r.ts,
        }));
    }

    // Older history for infinite scroll: rows strictly before `beforeTs`.
    // Older rows strictly before the cursor (beforeTs, beforeId). Ties on the
    // timestamp are broken by msg_id so a page boundary never drops messages
    // that share a second with it. Returned oldest-first.
    function pageBefore(jids, beforeTs, limit = 50, beforeId = '') {
        const list = (jids || []).filter(Boolean);
        if (!list.length) return [];
        const placeholders = list.map(() => '?').join(',');
        const cond = beforeId ? '(ts < ? OR (ts = ? AND msg_id < ?))' : 'ts < ?';
        const params = beforeId
            ? [...list, beforeTs, beforeTs, String(beforeId), limit]
            : [...list, beforeTs, limit];
        return db.prepare(
            `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
               FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND ${cond} AND deleted = 0
              ORDER BY ts DESC, msg_id DESC LIMIT ?`
        ).all(...params).reverse().map((r) => ({
            id: r.msg_id,
            chatJid: r.chat_jid,
            fromMe: !!r.from_me,
            sender: r.sender,
            pushName: r.push_name,
            text: r.text,
            ts: r.ts,
        }));
    }

    // Statuses (status@broadcast), grouped by poster, newest first.
    function statusPosters(sinceTs) {
        return db.prepare(
            `SELECT sender, MAX(push_name) AS push_name, COUNT(*) AS n, MAX(ts) AS last_ts
               FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND from_me = 0 AND deleted = 0 AND ts > ?
              GROUP BY sender ORDER BY last_ts DESC LIMIT 200`
        ).all(Number(sinceTs) || 0).map((r) => ({
            sender: r.sender, pushName: r.push_name || '', count: r.n, lastTs: r.last_ts,
        }));
    }

    // One poster's statuses, oldest first. Accepts a single JID or an array of related JIDs (LID <-> PN).
    function statusItems(senderOrList, sinceTs) {
        const list = (Array.isArray(senderOrList) ? senderOrList : [senderOrList])
            .map((s) => String(s || '')).filter(Boolean);
        if (!list.length) return [];
        const placeholders = list.map(() => '?').join(',');
        return db.prepare(
            `SELECT msg_id, sender, text, ts, push_name FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND sender IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?
              ORDER BY ts ASC, msg_id ASC LIMIT 100`
        ).all(...list, Number(sinceTs) || 0).map((r) => ({
            id: r.msg_id, sender: r.sender || list[0], text: r.text || '', ts: r.ts, pushName: r.push_name || '',
        }));
    }

    function countStatusesSince(senderOrList, sinceTs) {
        const list = (Array.isArray(senderOrList) ? senderOrList : [senderOrList])
            .map((s) => String(s || '')).filter(Boolean);
        if (!list.length) return 0;
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT COUNT(*) AS n FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND sender IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?`
        ).get(...list, Number(sinceTs) || 0);
        return row ? row.n : 0;
    }

    // How often I message each chat (my outgoing messages), most messaged first.
    function outgoingCounts(limit = 30) {
        return db.prepare(
            `SELECT chat_jid, COUNT(*) AS n FROM webchat_messages
              WHERE from_me = 1 AND deleted = 0 AND chat_jid != 'status@broadcast'
                AND (chat_jid LIKE '%@s.whatsapp.net' OR chat_jid LIKE '%@lid')
              GROUP BY chat_jid ORDER BY n DESC LIMIT ?`
        ).all(Number(limit) || 30).map((r) => ({ jid: r.chat_jid, count: r.n }));
    }

    // Saved address-book contacts (name and number), from the phonebook.
    function savedContacts() {
        return Object.entries(phonebook)
            .filter(([, v]) => v && v.saved && v.name)
            .map(([num, v]) => ({ jid: num + '@s.whatsapp.net', number: num, name: v.name }));
    }

    // Every chat that has at least one stored message.
    function chatJidsWithMessages() {
        try {
            return db.prepare(`SELECT DISTINCT chat_jid FROM webchat_messages WHERE chat_jid != 'status@broadcast'`)
                .all().map((r) => r.chat_jid);
        } catch (_) { return []; }
    }

    // Statuses I posted, kept so the Status viewer can show them.
    function recordOwnStatus(msgId, text, ts, pushName) {
        try {
            db.prepare(
                `INSERT OR IGNORE INTO webchat_messages (chat_jid, msg_id, from_me, sender, push_name, text, ts)
                 VALUES ('status@broadcast', ?, 1, 'me', ?, ?, ?)`
            ).run(String(msgId), pushName || '', text || '', Number(ts) || Date.now());
        } catch (_) {}
    }
    function ownStatuses(sinceTs) {
        return db.prepare(
            `SELECT msg_id, text, ts, push_name FROM webchat_messages
              WHERE chat_jid = 'status@broadcast' AND from_me = 1 AND deleted = 0 AND ts > ?
              ORDER BY ts ASC LIMIT 100`
        ).all(Number(sinceTs) || 0).map((r) => ({ id: r.msg_id, text: r.text || '', ts: r.ts, pushName: r.push_name || '' }));
    }

    // Channels (newsletters): one entry per channel, newest first.
    function channelList(limit = 100) {
        return db.prepare(
            `SELECT chat_jid, MAX(ts) AS last_ts FROM webchat_messages
              WHERE chat_jid LIKE '%@newsletter' AND deleted = 0
              GROUP BY chat_jid ORDER BY last_ts DESC LIMIT ?`
        ).all(limit).map((r) => ({ jid: r.chat_jid, lastTs: r.last_ts }));
    }

    // Raw message JSON (Buffers / Uint8Arrays / protobuf Longs kept), so media
    // and timestamps survive restarts intact — and self-heal older rows where a
    // Uint8Array was previously serialized as a plain {"0":...} object.
    const RAW_BUF = '__buf64';
    const BINARY_MEDIA_KEYS = new Set([
        'mediaKey', 'fileSha256', 'fileEncSha256', 'jpegThumbnail', 'pngThumbnail',
        'firstFrameSidecar', 'scansSidecar', 'midQualityFileSha256',
        'streamingSidecar', 'waveform', 'messageSecret', 'encIv', 'encPayload',
    ]);
    function byteMapToBuffer(obj) {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Buffer.isBuffer(obj)) return null;
        const keys = Object.keys(obj);
        if (!keys.length || keys.length > 65536) return null;
        const arr = new Uint8Array(keys.length);
        for (let i = 0; i < keys.length; i++) {
            const val = obj[String(i)];
            if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 255) return null;
            arr[i] = val;
        }
        return Buffer.from(arr);
    }
    function rawReplacer(k, v) {
        if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { [RAW_BUF]: Buffer.from(v.data).toString('base64') };
        if (ArrayBuffer.isView(v)) {
            return { [RAW_BUF]: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
        }
        if (v && typeof v === 'object' && typeof v.low === 'number' && typeof v.high === 'number' &&
            (typeof v.unsigned === 'boolean' || typeof v.toNumber === 'function')) {
            const low = v.low >>> 0;
            const high = v.unsigned ? (v.high >>> 0) : (v.high | 0);
            return high * 4294967296 + low;
        }
        return v;
    }
    function rawReviver(k, v) {
        if (v && typeof v === 'object' && typeof v[RAW_BUF] === 'string') return Buffer.from(v[RAW_BUF], 'base64');
        if (k && BINARY_MEDIA_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v)) {
            const healed = byteMapToBuffer(v);
            if (healed) return healed;
        }
        return v;
    }
    function saveRaw(chatJid, msgId, ts, msg) {
        try {
            db.prepare('INSERT OR REPLACE INTO webchat_raw (chat_jid, msg_id, ts, body) VALUES (?, ?, ?, ?)')
                .run(String(chatJid), String(msgId), Number(ts) || Date.now(), JSON.stringify(msg, rawReplacer));
        } catch (_) {}
    }
    function getRaw(chatJid, msgId) {
        try {
            const row = db.prepare('SELECT body FROM webchat_raw WHERE chat_jid = ? AND msg_id = ?').get(String(chatJid), String(msgId));
            return row ? JSON.parse(row.body, rawReviver) : null;
        } catch (_) { return null; }
    }

    // One indexed message by id (used to quote a message after a restart).
    function getIndexed(chatJid, msgId) {
        const row = db.prepare(
            'SELECT chat_jid, msg_id, from_me, sender, text, ts FROM webchat_messages WHERE chat_jid = ? AND msg_id = ? AND deleted = 0'
        ).get(String(chatJid), String(msgId));
        return row ? { chatJid: row.chat_jid, id: row.msg_id, fromMe: !!row.from_me, sender: row.sender, text: row.text || '', ts: row.ts } : null;
    }

    // Newest indexed message of every chat — chats that exist only in SQLite (after a restart).
    function latestPerChat(limit = 200) {
        // Newest timestamp per chat (index-backed), then the row at that timestamp.
        return db.prepare(
            `SELECT w.chat_jid, w.msg_id, w.from_me, w.sender, w.push_name, w.text, w.ts
               FROM (SELECT chat_jid, MAX(ts) AS mts FROM webchat_messages WHERE deleted = 0 AND chat_jid NOT LIKE '%@newsletter' AND chat_jid <> 'status@broadcast' GROUP BY chat_jid) m
               JOIN webchat_messages w ON w.chat_jid = m.chat_jid AND w.ts = m.mts AND w.deleted = 0
              GROUP BY w.chat_jid
              ORDER BY w.ts DESC LIMIT ?`
        ).all(limit).map((r) => ({
            chatJid: r.chat_jid, id: r.msg_id, fromMe: !!r.from_me,
            sender: r.sender, pushName: r.push_name, text: r.text, ts: r.ts,
        }));
    }

    // Incoming messages newer than sinceTs — the unread count for a chat.
    function countSince(chatJids, sinceTs) {
        const list = (chatJids || []).filter(Boolean);
        if (!list.length) return 0;
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT COUNT(*) AS n FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND ts > ?`
        ).get(...list, Number(sinceTs) || 0);
        return row ? row.n : 0;
    }

    function updateIndexText(chatJid, msgId, text) {
        try { updateTextStmt.run(String(text), chatJid, String(msgId)); } catch (_) {}
    }

    function markIndexDeleted(chatJid, msgId) {
        try { markDeletedStmt.run(chatJid, String(msgId)); } catch (_) {}
    }

    // Saved contact name from WhatsApp's address book (contacts.upsert / contacts.update).
    function setContactName(jid, name) {
        const num = digits(jid);
        const clean = cleanDisplayName(name);
        if (!num || !clean) return;
        if (phonebook[num]?.saved && phonebook[num].name === clean) return;
        phonebook[num] = { name: clean, saved: true, updated: Date.now() };
        phonebookDirty = true;
    }

    // Profile push name (PUSH_NAME history sync or contacts.update): never overwrites a saved address-book name.
    function setPushName(jid, name) {
        const num = digits(jid);
        const clean = cleanDisplayName(name);
        if (!num || !clean) return;
        if (phonebook[num]?.saved) return;
        if (phonebook[num]?.name === clean) return;
        phonebook[num] = { name: clean, updated: Date.now() };
        phonebookDirty = true;
    }

    function phonebookSize() {
        return Object.keys(phonebook).length;
    }

    function normTsMs(v) {
        if (v == null) return 0;
        const n = typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n);
    }

    function upsertChat(chat) {
        try {
            const jid = String(chat?.jid || '').trim();
            if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return;
            const name = cleanDisplayName(chat.name);
            const isGroup = (chat.isGroup === true || jid.endsWith('@g.us')) ? 1 : 0;
            const lastTs = normTsMs(chat.lastTs);
            const preview = typeof chat.preview === 'string' ? chat.preview.slice(0, 140) : '';
            const unread = (typeof chat.unreadCount === 'number' && Number.isFinite(chat.unreadCount) && chat.unreadCount >= 0)
                ? Math.floor(chat.unreadCount) : -1;
            const unreadMentions = (typeof chat.unreadMentions === 'number' && Number.isFinite(chat.unreadMentions) && chat.unreadMentions >= 0)
                ? Math.floor(chat.unreadMentions) : -1;
            const muteEnd = (chat.muteEnd != null && chat.muteEnd !== -1)
                ? normTsMs(chat.muteEnd) : -1;
            const lastFromMe = typeof chat.lastFromMe === 'boolean' ? (chat.lastFromMe ? 1 : 0) : -1;
            const lastMsgId = typeof chat.lastMsgId === 'string' && chat.lastMsgId ? chat.lastMsgId : null;
            const hasMediaFlag = 'lastMedia' in chat && chat.lastMedia !== undefined;
            const lastMediaVal = hasMediaFlag ? (chat.lastMedia || null) : null;
            const hasSenderFlag = 'lastSender' in chat && chat.lastSender !== undefined;
            const lastSenderVal = hasSenderFlag ? (typeof chat.lastSender === 'string' && chat.lastSender.trim() ? chat.lastSender.trim().slice(0, 80) : null) : null;
            const now = Date.now();
            upsertChatInsertStmt.run(
                jid,
                name || null,
                isGroup,
                lastTs,
                preview || null,
                unread >= 0 ? unread : 0,
                muteEnd >= 0 ? muteEnd : 0,
                now,
                lastFromMe >= 0 ? lastFromMe : 0,
                lastMsgId,
                lastMediaVal,
                unreadMentions >= 0 ? unreadMentions : 0,
                lastSenderVal
            );
            upsertChatUpdateStmt.run(
                name || null, name || null, name || null,
                isGroup,
                lastFromMe, lastTs, lastFromMe >= 0 ? lastFromMe : 0,
                lastMsgId, lastMsgId, lastTs, lastMsgId,
                hasMediaFlag ? 1 : -1, lastTs, lastMediaVal,
                hasSenderFlag ? 1 : -1, lastTs, lastSenderVal,
                preview || null, preview || null, lastTs, preview || null,
                preview || null, preview || null, preview || null,
                lastTs, lastTs,
                unread, unread,
                unreadMentions, unreadMentions,
                muteEnd, muteEnd,
                now,
                jid
            );
        } catch (_) {}
    }

    function setLastReaction(chatJid, reaction) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid || !reaction?.emoji) return;
            const ts = normTsMs(reaction.ts) || Date.now();
            const existingRow = getLastReactionStmt.get(jid);
            const existing = parseJson(existingRow?.last_reaction, null);
            if (existing && (existing.ts || 0) > ts) return;
            const payload = {
                emoji: String(reaction.emoji).slice(0, 16),
                fromMe: !!reaction.fromMe,
                sender: String(reaction.sender || ''),
                senderName: cleanDisplayName(reaction.senderName || ''),
                msgId: String(reaction.msgId || ''),
                targetText: String(reaction.targetText || '').slice(0, 90),
                ts,
            };
            if (!existingRow) {
                upsertChat({ jid, isGroup: jid.endsWith('@g.us'), lastTs: ts });
            }
            setLastReactionStmt.run(JSON.stringify(payload), Date.now(), jid);
        } catch (_) {}
    }

    function clearLastReactionIfMatch(chatJid, msgId, sender) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid) return;
            const existingRow = getLastReactionStmt.get(jid);
            const existing = parseJson(existingRow?.last_reaction, null);
            if (!existing) return;
            if (existing.msgId === String(msgId || '') && (!sender || existing.sender === String(sender))) {
                setLastReactionStmt.run(null, Date.now(), jid);
            }
        } catch (_) {}
    }

    function incrementUnreadMentions(chatJid) {
        try {
            const jid = String(chatJid || '').trim();
            if (!jid) return;
            incMentionStmt.run(jid);
        } catch (_) {}
    }

    function updateChatPreviewForMsg(chatJid, msgId, newText) {
        try {
            const jid = String(chatJid || '').trim();
            const text = String(newText || '').slice(0, 140);
            if (!jid || !msgId || !text) return;
            updatePreviewByMsgStmt.run(text, Date.now(), jid, String(msgId));
        } catch (_) {}
    }

    function listChats(limit = 500) {
        try {
            return listChatsStmt.all(limit).map((r) => ({
                chatJid: r.chat_jid,
                name: cleanDisplayName(r.name || ''),
                isGroup: r.is_group === 1,
                lastTs: r.last_ts || 0,
                preview: r.preview || '',
                unreadCount: Math.max(0, r.unread_count || 0),
                unreadMentions: Math.max(0, r.unread_mentions || 0),
                muteEnd: r.mute_end || 0,
                lastFromMe: r.last_from_me === 1,
                lastMsgId: r.last_msg_id || '',
                lastMedia: r.last_media || null,
                lastSender: r.last_sender || null,
                lastReaction: parseJson(r.last_reaction, null),
            }));
        } catch (_) { return []; }
    }

    function deleteChat(chatJid) {
        try { deleteChatStmt.run(String(chatJid)); } catch (_) {}
    }

    function purgeChat(chatJids) {
        const list = Array.from(new Set((Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String)));
        for (const j of list) {
            try { db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_chats WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_archived WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_read WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('UPDATE webchat_flags SET pinned = 0, manual_unread = 0, favorite = 0 WHERE chat_jid = ?').run(j); } catch (_) {}
        }
    }

    function clearChatMessages(chatJids) {
        const list = Array.from(new Set((Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String)));
        for (const j of list) {
            try { db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ?').run(j); } catch (_) {}
            try { db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ?').run(j); } catch (_) {}
            try {
                db.prepare(
                    `UPDATE webchat_chats
                        SET preview = '', last_media = NULL, last_msg_id = NULL, last_reaction = NULL,
                            last_sender = NULL, unread = 0, unread_mentions = 0
                      WHERE chat_jid = ?`
                ).run(j);
            } catch (_) {}
        }
    }

    function setChatMute(chatJid, muteEndTime) {
        if (!chatJid) return;
        const val = muteEndTime && Number(muteEndTime) > 0 ? Number(muteEndTime) : 0;
        try {
            db.prepare('UPDATE webchat_chats SET mute_end_time = ? WHERE chat_jid = ?').run(val, String(chatJid));
        } catch (_) {}
    }

    function chatCount() {
        try { return chatCountStmt.get()?.c || 0; } catch (_) { return 0; }
    }

    function clearSyncedUnread(chatJids) {
        const list = Array.isArray(chatJids) ? chatJids : [chatJids];
        for (const j of list) {
            if (!j) continue;
            try { clearChatUnreadStmt.run(String(j)); } catch (_) {}
        }
    }

    // Latest name the other side used in this chat (never one of our own messages).
    function lastIncomingName(jids) {
        const list = (jids || []).filter(Boolean);
        if (!list.length) return '';
        const placeholders = list.map(() => '?').join(',');
        const row = db.prepare(
            `SELECT push_name FROM webchat_messages
              WHERE chat_jid IN (${placeholders}) AND from_me = 0 AND deleted = 0 AND push_name <> ''
              ORDER BY ts DESC LIMIT 1`
        ).get(...list);
        return row ? row.push_name : '';
    }

    function phonebookName(jid) {
        const name = phonebook[digits(jid)]?.name;
        return cleanDisplayName(name) || null;
    }

    function phonebookEntry(jid) {
        const entry = phonebook[digits(jid)];
        if (!entry) return null;
        const name = cleanDisplayName(entry.name);
        return name ? { name, saved: !!entry.saved } : null;
    }

    // Last WhatsApp display name seen for a sender address (LID or PN).
    function senderName(jid) {
        try {
            const row = db.prepare(
                `SELECT push_name FROM webchat_messages
                  WHERE sender = ? AND push_name <> '' ORDER BY ts DESC LIMIT 1`
            ).get(String(jid || ''));
            return row?.push_name || null;
        } catch (_) { return null; }
    }

    /* ── message meta (status, reactions, quoted, edits, deletes, polls) ── */

    function parseJson(raw, fallback) {
        try {
            const v = JSON.parse(raw == null ? 'null' : raw);
            return v == null ? fallback : v;
        } catch (_) {
            return fallback;
        }
    }

    function rowToMeta(row) {
        const extra = parseJson(row.extra, {});
        return {
            status: row.status,
            reactions: Array.isArray(parseJson(row.reactions, [])) ? parseJson(row.reactions, []) : [],
            edited: !!row.edited,
            deleted: !!row.deleted,
            quoted: parseJson(row.quoted, null),
            editText: extra.editText ?? null,
            poll: extra.poll ?? null,
            pollSecret: extra.pollSecret ?? null,
            messageSecret: extra.messageSecret ?? null,
            viewOnce: extra.viewOnce ?? null,
            system: !!extra.system,
            forwarded: !!extra.forwarded,
            channel: extra.channel ?? null,
            mentions: Array.isArray(extra.mentions) ? extra.mentions : [],
            memberLabel: extra.memberLabel ?? null,
            statusMention: extra.statusMention ?? null,
            groupInvite: extra.groupInvite ?? null,
            starred: !!extra.starred,
        };
    }

    function getMsgMeta(chatJid, msgId) {
        try {
            const row = getMetaStmt.get(chatJid, String(msgId));
            return row ? rowToMeta(row) : null;
        } catch (_) {
            return null;
        }
    }

    function getMsgMetas(chatJid, msgIds) {
        const out = new Map();
        try {
            const ids = (msgIds || []).map(String).filter(Boolean);
            for (let i = 0; i < ids.length; i += 200) {
                const chunk = ids.slice(i, i + 200);
                for (const row of getMetasStmt(chunk.length).all(chatJid, ...chunk)) {
                    out.set(row.msg_id, rowToMeta(row));
                }
            }
        } catch (_) {}
        return out;
    }

    function setMsgMeta(chatJid, msgId, patch) {
        try {
            if (!chatJid || !msgId || !patch) return;
            const existing = getMsgMeta(chatJid, String(msgId)) || {
                status: null, reactions: [], edited: false, deleted: false, quoted: null,
                editText: null, poll: null, pollSecret: null, messageSecret: null,
                viewOnce: null, system: false,
                forwarded: false, channel: null, mentions: [], memberLabel: null,
                statusMention: null, groupInvite: null, starred: false,
            };
            let status = existing.status;
            if (typeof patch.status === 'number') {
                // Statuses only move forward (a hard ERROR always wins).
                if (status == null || patch.status >= status || patch.status === 0) {
                    status = patch.status;
                }
            }
            const pick = (key) => (patch[key] !== undefined ? patch[key] : existing[key]);
            const extra = {
                editText: pick('editText'),
                poll: pick('poll'),
                pollSecret: pick('pollSecret'),
                messageSecret: pick('messageSecret'),
                viewOnce: pick('viewOnce'),
                system: !!pick('system'),
                forwarded: !!pick('forwarded'),
                channel: pick('channel'),
                mentions: pick('mentions'),
                memberLabel: pick('memberLabel'),
                statusMention: pick('statusMention'),
                groupInvite: pick('groupInvite'),
                starred: !!pick('starred'),
            };
            upsertMetaStmt.run(
                chatJid,
                String(msgId),
                status,
                JSON.stringify(pick('reactions') || []),
                pick('edited') ? 1 : 0,
                pick('deleted') ? 1 : 0,
                pick('quoted') ? JSON.stringify(pick('quoted')) : null,
                JSON.stringify(extra),
                Date.now()
            );
        } catch (_) {}
    }

    const findChatByMsgIdStmt = db.prepare(
        `SELECT chat_jid FROM webchat_messages
          WHERE msg_id = ? AND chat_jid <> 'status@broadcast'
          ORDER BY ts DESC LIMIT 1`
    );
    const getStatusesByMsgIdStmt = db.prepare(
        `SELECT status FROM webchat_meta
          WHERE msg_id = ? AND status IS NOT NULL AND chat_jid <> 'status@broadcast'`
    );
    const bestStatusesStmtCache = new Map();
    const getBestStatusesStmt = (n) => {
        if (!bestStatusesStmtCache.has(n)) {
            bestStatusesStmtCache.set(n, db.prepare(
                `SELECT msg_id, status FROM webchat_meta
                  WHERE msg_id IN (${new Array(n).fill('?').join(',')})
                    AND status IS NOT NULL
                    AND chat_jid <> 'status@broadcast'`
            ));
        }
        return bestStatusesStmtCache.get(n);
    };

    function pickHigherStatus(prev, next) {
        if (typeof next !== 'number' || !Number.isFinite(next)) return prev;
        if (typeof prev !== 'number' || !Number.isFinite(prev)) return next;
        if (next > 0 && prev === 0) return next;
        if (prev > 0 && next === 0) return prev;
        return Math.max(prev, next);
    }

    function findChatByMsgId(msgId) {
        try {
            if (!msgId) return null;
            return findChatByMsgIdStmt.get(String(msgId))?.chat_jid || null;
        } catch (_) {
            return null;
        }
    }

    function getBestStatusByMsgId(msgId) {
        try {
            if (!msgId) return null;
            let best = null;
            for (const row of getStatusesByMsgIdStmt.all(String(msgId))) {
                best = pickHigherStatus(best, row.status);
            }
            return best;
        } catch (_) {
            return null;
        }
    }

    function getBestStatusesByMsgIds(msgIds) {
        const out = new Map();
        try {
            const ids = Array.from(new Set((msgIds || []).map(String).filter(Boolean)));
            for (let i = 0; i < ids.length; i += 200) {
                const chunk = ids.slice(i, i + 200);
                for (const row of getBestStatusesStmt(chunk.length).all(...chunk)) {
                    out.set(row.msg_id, pickHigherStatus(out.get(row.msg_id), row.status));
                }
            }
        } catch (_) {}
        return out;
    }

    // Self-heal legacy webchat_meta rows written under a device-suffixed JID
    // (e.g. "23480...:0@s.whatsapp.net" or "147...:12@lid" from Baileys 1:1 receipt stanzas).
    function repairDeviceSuffixedMeta() {
        try {
            const rows = db.prepare(
                `SELECT chat_jid, msg_id, status, reactions, edited, deleted, quoted, extra
                   FROM webchat_meta
                  WHERE chat_jid LIKE '%:%@%'`
            ).all();
            if (!rows.length) return;
            const delStmt = db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?');
            for (const row of rows) {
                const rawJid = String(row.chat_jid || '');
                const at = rawJid.indexOf('@');
                const colon = rawJid.indexOf(':');
                if (at <= 0 || colon <= 0 || colon > at) continue;
                const cleanJid = `${rawJid.slice(0, colon)}@${rawJid.slice(at + 1)}`;
                if (!cleanJid || cleanJid === rawJid) continue;
                const src = rowToMeta(row);
                const patch = {};
                if (typeof src.status === 'number') patch.status = src.status;
                if (Array.isArray(src.reactions) && src.reactions.length) patch.reactions = src.reactions;
                if (src.edited) patch.edited = true;
                if (src.deleted) patch.deleted = true;
                if (src.quoted) patch.quoted = src.quoted;
                if (src.editText != null) patch.editText = src.editText;
                if (src.viewOnce) patch.viewOnce = src.viewOnce;
                if (Object.keys(patch).length) setMsgMeta(cleanJid, row.msg_id, patch);
                delStmt.run(rawJid, row.msg_id);
            }
        } catch (_) {}
    }
    if (db.driver === 'sql.js' && storeReady && typeof storeReady.then === 'function') {
        storeReady = storeReady.then(() => { repairDeviceSuffixedMeta(); }).catch(() => {});
    } else {
        repairDeviceSuffixedMeta();
    }

    /* ── read state (unread badges) ────────────────────────────────────── */

    // Pinned and manually-marked-unread flags, kept beside the archive flag.
    const ALLOWED_FLAGS = new Set(['pinned', 'manual_unread', 'blocked', 'business', 'suspended', 'favorite']);
    function setFlag(chatJid, column, on) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return;
            db.prepare(`INSERT INTO webchat_flags (chat_jid, ${column}) VALUES (?, ?)
                ON CONFLICT(chat_jid) DO UPDATE SET ${column} = excluded.${column}`)
                .run(String(chatJid), on ? 1 : 0);
        } catch (_) {}
    }
    function getFlag(chatJid, column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return false;
            return db.prepare(`SELECT ${column} AS v FROM webchat_flags WHERE chat_jid = ?`).get(String(chatJid))?.v === 1;
        } catch (_) { return false; }
    }
    function clearFlagAll(column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return;
            db.prepare(`UPDATE webchat_flags SET ${column} = 0 WHERE ${column} = 1`).run();
        } catch (_) {}
    }
    function listFlagged(column) {
        try {
            if (!ALLOWED_FLAGS.has(column)) return [];
            return db.prepare(`SELECT chat_jid FROM webchat_flags WHERE ${column} = 1`).all().map((r) => r.chat_jid);
        } catch (_) { return []; }
    }

    // Call history. A final outcome overrides an earlier "ringing"; otherwise the first write wins.
    // Never downgrade an already-answered call to missed/ended, and upgrade LID -> PN chat_jid when learned.
    function getCall(callId) {
        try {
            const r = db.prepare(
                'SELECT call_id, chat_jid, direction, outcome, is_video, ts FROM webchat_calls WHERE call_id = ?'
            ).get(String(callId));
            if (!r) return null;
            return {
                id: r.call_id,
                jid: r.chat_jid,
                direction: r.direction,
                outcome: r.outcome,
                isVideo: r.is_video === 1,
                ts: Number(r.ts) > 1e14 ? Math.floor(Number(r.ts) / 1000) : r.ts,
            };
        } catch (_) { return null; }
    }

    function recordCall(callId, chatJid, direction, outcome, isVideo, ts, final) {
        try {
            const id = String(callId || '').trim();
            const jid = String(chatJid || '').trim();
            if (!id || !jid) return;
            const sql = final
                ? `INSERT INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts) VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(call_id) DO UPDATE SET
                       outcome = CASE
                           WHEN webchat_calls.outcome = 'answered' AND excluded.outcome IN ('ended', 'missed', 'no answer')
                           THEN webchat_calls.outcome
                           ELSE excluded.outcome
                       END,
                       chat_jid = CASE
                           WHEN (webchat_calls.chat_jid = '' OR webchat_calls.chat_jid LIKE '%@lid')
                                AND excluded.chat_jid LIKE '%@s.whatsapp.net'
                           THEN excluded.chat_jid
                           ELSE webchat_calls.chat_jid
                       END,
                       is_video = CASE WHEN excluded.is_video = 1 THEN 1 ELSE webchat_calls.is_video END`
                : 'INSERT OR IGNORE INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts) VALUES (?, ?, ?, ?, ?, ?)';
            db.prepare(sql).run(id, jid, direction || 'incoming', outcome || 'ringing', isVideo ? 1 : 0, Number(ts) || Date.now());
        } catch (_) {}
    }

    function listCalls(limit = 100) {
        try {
            return db.prepare('SELECT call_id, chat_jid, direction, outcome, is_video, ts FROM webchat_calls ORDER BY ts DESC LIMIT ?')
                .all(limit).map((r) => ({
                    id: r.call_id, jid: r.chat_jid, direction: r.direction, outcome: r.outcome, isVideo: r.is_video === 1,
                    // Rows stored before the fix can hold microseconds (1000x too large). Bring them back to ms.
                    ts: Number(r.ts) > 1e14 ? Math.floor(Number(r.ts) / 1000) : r.ts,
                }));
        } catch (_) { return []; }
    }

    // One-time startup/connect self-heal:
    //  1) Remove bogus self-chat rows from webchat_calls and webchat_messages (caused by mirror
    //     <call from="self"> stanzas before peer-JID resolution was fixed), and refresh self-chat preview.
    //  2) Backfill webchat_calls from historical call rows already indexed in webchat_messages.
    function repairCallsAndSelfChat(selfDigitsInput) {
        const res = { removedCalls: 0, removedSelfMsgs: 0, backfilledCalls: 0 };
        try {
            const selfSet = new Set(
                Array.from(selfDigitsInput || [])
                    .map((v) => digits(v))
                    .filter(Boolean)
            );

            // 1) Remove self-chat rows in webchat_calls.
            if (selfSet.size) {
                const allCalls = db.prepare('SELECT call_id, chat_jid FROM webchat_calls').all();
                const delCall = db.prepare('DELETE FROM webchat_calls WHERE call_id = ?');
                for (const row of allCalls) {
                    if (selfSet.has(digits(row.chat_jid))) {
                        delCall.run(row.call_id);
                        res.removedCalls++;
                    }
                }

                // 2) Remove bogus CALL-* / missed-call rows stored inside self-chat and restore preview.
                const candidateMsgs = db.prepare(
                    `SELECT chat_jid, msg_id, text FROM webchat_messages
                      WHERE msg_id LIKE 'CALL-%'
                         OR text LIKE '📞 Missed %call%'
                         OR text LIKE '📞 Declined %call%'
                         OR text LIKE '📞 Unanswered %call%'`
                ).all();
                const touchedSelfChats = new Set();
                const delMsg = db.prepare('DELETE FROM webchat_messages WHERE chat_jid = ? AND msg_id = ?');
                const delRaw = db.prepare('DELETE FROM webchat_raw WHERE chat_jid = ? AND msg_id = ?');
                const delMeta = db.prepare('DELETE FROM webchat_meta WHERE chat_jid = ? AND msg_id = ?');
                for (const row of candidateMsgs) {
                    if (!selfSet.has(digits(row.chat_jid))) continue;
                    delMsg.run(row.chat_jid, row.msg_id);
                    delRaw.run(row.chat_jid, row.msg_id);
                    delMeta.run(row.chat_jid, row.msg_id);
                    touchedSelfChats.add(row.chat_jid);
                    res.removedSelfMsgs++;
                }
                for (const sj of touchedSelfChats) {
                    const latest = db.prepare(
                        `SELECT msg_id, from_me, text, ts FROM webchat_messages
                          WHERE chat_jid = ? AND deleted = 0 ORDER BY ts DESC LIMIT 1`
                    ).get(sj);
                    if (latest) {
                        db.prepare(
                            `UPDATE webchat_chats
                                SET last_ts = ?, preview = ?, last_from_me = ?, last_msg_id = ?, last_media = NULL, updated_ts = ?
                              WHERE chat_jid = ?`
                        ).run(latest.ts, String(latest.text || '').slice(0, 120), latest.from_me ? 1 : 0, latest.msg_id, Date.now(), sj);
                    } else {
                        db.prepare(
                            `UPDATE webchat_chats
                                SET preview = '', last_msg_id = NULL, last_media = NULL, updated_ts = ?
                              WHERE chat_jid = ?`
                        ).run(Date.now(), sj);
                    }
                }
            }

            // 3) Backfill webchat_calls from non-self historical call messages in webchat_messages.
            const callMsgs = db.prepare(
                `SELECT chat_jid, msg_id, from_me, text, ts FROM webchat_messages
                  WHERE deleted = 0
                    AND chat_jid <> 'status@broadcast'
                    AND chat_jid NOT LIKE '%@newsletter'
                    AND chat_jid NOT LIKE '%@broadcast'
                    AND (msg_id LIKE 'CALL-%'
                         OR text LIKE '📞 Missed %call%'
                         OR text LIKE '📞 Declined %call%'
                         OR text LIKE '📞 Unanswered %call%'
                         OR text = '📞 Voice call'
                         OR text = '📞 Video call')
                  ORDER BY ts DESC LIMIT 200`
            ).all();
            const insertBackfill = db.prepare(
                'INSERT OR IGNORE INTO webchat_calls (call_id, chat_jid, direction, outcome, is_video, ts) VALUES (?, ?, ?, ?, ?, ?)'
            );
            for (const row of callMsgs) {
                if (selfSet.size && selfSet.has(digits(row.chat_jid))) continue;
                const callId = String(row.msg_id || '').replace(/^CALL-/, '');
                if (!callId) continue;
                const lower = String(row.text || '').toLowerCase();
                if (lower.includes('scheduled call')) continue;
                const isVideo = lower.includes('video') ? 1 : 0;
                let outcome = 'missed';
                if (lower.includes('declined')) outcome = 'declined';
                else if (lower.includes('unanswered') || lower.includes('no answer')) outcome = 'no answer';
                else if (!lower.includes('missed') && (lower.includes('voice call') || lower.includes('video call'))) outcome = 'answered';
                const direction = row.from_me ? 'outgoing' : 'incoming';
                const info = insertBackfill.run(callId, row.chat_jid, direction, outcome, isVideo, Number(row.ts) || Date.now());
                if (info && info.changes > 0) res.backfilledCalls++;
            }
        } catch (_) {}
        return res;
    }

    // Newest stored message of a chat (works after a restart, unlike the memory store).
    function latestKey(chatJid) {
        try {
            const r = db.prepare(
                'SELECT msg_id, from_me, ts, sender FROM webchat_messages WHERE chat_jid = ? AND deleted = 0 ORDER BY ts DESC LIMIT 1'
            ).get(String(chatJid));
            return r ? { id: r.msg_id, fromMe: r.from_me === 1, ts: r.ts, sender: r.sender || null } : null;
        } catch (_) { return null; }
    }

    // Oldest stored message of a chat (anchor for on-demand history fetch from phone).
    function oldestKey(chatJids) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return null;
            const placeholders = list.map(() => '?').join(',');
            const r = db.prepare(
                `SELECT chat_jid, msg_id, from_me, ts, sender FROM webchat_messages
                  WHERE chat_jid IN (${placeholders}) AND deleted = 0
                  ORDER BY ts ASC, msg_id ASC LIMIT 1`
            ).get(...list);
            return r ? { chatJid: r.chat_jid, id: r.msg_id, fromMe: r.from_me === 1, ts: r.ts, sender: r.sender || null } : null;
        } catch (_) { return null; }
    }

    function setRead(chatJid, ts, opts) {
        try {
            setReadStmt.run(chatJid, ts);
            if (!opts?.keepSyncedUnread) {
                clearChatUnreadStmt.run(String(chatJid));
            }
        } catch (_) {}
    }

    function getRead(chatJid) {
        try {
            return getReadStmt.get(chatJid)?.last_read_ts || 0;
        } catch (_) {
            return 0;
        }
    }

    // Retention: drop messages & chat raw media older than 30 days (statuses after 2 days), cap at MAX_ROWS.
    function prune() {
        try {
            pruneStmt.run(Date.now() - RETENTION_MS);
            pruneMetaStmt.run(Date.now() - RETENTION_MS);
            db.prepare("DELETE FROM webchat_messages WHERE chat_jid = 'status@broadcast' AND ts < ?").run(Date.now() - 2 * 24 * 60 * 60 * 1000);
            db.prepare("DELETE FROM webchat_raw WHERE chat_jid = 'status@broadcast' AND ts < ?").run(Date.now() - 2 * 24 * 60 * 60 * 1000);
            db.prepare('DELETE FROM webchat_raw WHERE ts < ?').run(Date.now() - RETENTION_MS);
            const count = countStmt.get().c;
            if (count > MAX_ROWS) pruneOverflowStmt.run(MAX_ROWS);
        } catch (_) {}
    }
    const setMemberLabelStmt = db.prepare(
        `INSERT INTO webchat_member_labels (group_jid, member_jid, label, updated_ts)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_jid, member_jid) DO UPDATE SET label = excluded.label, updated_ts = excluded.updated_ts`
    );
    const delMemberLabelStmt = db.prepare(
        'DELETE FROM webchat_member_labels WHERE group_jid = ? AND member_jid = ?'
    );
    const getMemberLabelsStmt = db.prepare(
        'SELECT member_jid, label FROM webchat_member_labels WHERE group_jid = ?'
    );

    function setMemberLabel(groupJid, memberJid, label) {
        if (!groupJid || !memberJid) return;
        const clean = cleanDisplayName(String(label || '')).slice(0, 30);
        try {
            if (!clean) delMemberLabelStmt.run(String(groupJid), String(memberJid));
            else setMemberLabelStmt.run(String(groupJid), String(memberJid), clean, Date.now());
        } catch (_) {}
    }

    function getMemberLabels(groupJid) {
        const out = new Map();
        if (!groupJid) return out;
        try {
            for (const row of getMemberLabelsStmt.all(String(groupJid))) {
                if (row?.member_jid && row?.label) out.set(String(row.member_jid), String(row.label));
            }
        } catch (_) {}
        return out;
    }

    const setPinnedMsgStmt = db.prepare(
        `INSERT INTO webchat_pinned_msgs (chat_jid, msg_id, sender, text, ts, expires_ts)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
            msg_id = excluded.msg_id,
            sender = CASE WHEN excluded.sender <> '' THEN excluded.sender ELSE webchat_pinned_msgs.sender END,
            text = CASE WHEN excluded.text <> '' THEN excluded.text ELSE webchat_pinned_msgs.text END,
            ts = CASE WHEN excluded.msg_id = webchat_pinned_msgs.msg_id AND webchat_pinned_msgs.ts > excluded.ts THEN webchat_pinned_msgs.ts ELSE excluded.ts END,
            expires_ts = CASE WHEN excluded.expires_ts > 0 THEN excluded.expires_ts ELSE webchat_pinned_msgs.expires_ts END`
    );
    const clearPinnedMsgStmt = db.prepare('DELETE FROM webchat_pinned_msgs WHERE chat_jid = ? AND (? = \'\' OR msg_id = ?)');
    const getPinnedMsgStmt = db.prepare('SELECT msg_id, sender, text, ts, expires_ts FROM webchat_pinned_msgs WHERE chat_jid = ?');

    function setPinnedMsg(chatJid, { msgId, sender = '', text = '', ts = Date.now(), expiresTs = 0 } = {}) {
        if (!chatJid || !msgId) return;
        try {
            const existing = getPinnedMsgStmt.get(String(chatJid));
            if (existing && existing.msg_id !== String(msgId) && existing.ts > Number(ts)) return;
            setPinnedMsgStmt.run(
                String(chatJid),
                String(msgId),
                String(sender || '').slice(0, 120),
                String(text || '').slice(0, 240),
                Number(ts) || Date.now(),
                Number(expiresTs) || 0
            );
        } catch (_) {}
    }

    function clearPinnedMsg(chatJid, msgId = '') {
        if (!chatJid) return;
        try { clearPinnedMsgStmt.run(String(chatJid), String(msgId || ''), String(msgId || '')); } catch (_) {}
    }

    function getPinnedMsg(chatJid) {
        if (!chatJid) return null;
        try {
            const row = getPinnedMsgStmt.get(String(chatJid));
            if (!row || !row.msg_id) return null;
            if (row.expires_ts && row.expires_ts > 0 && row.expires_ts < Date.now()) {
                clearPinnedMsgStmt.run(String(chatJid), String(row.msg_id), String(row.msg_id));
                return null;
            }
            return {
                msgId: row.msg_id,
                sender: row.sender || '',
                text: row.text || '',
                ts: row.ts,
                expiresTs: row.expires_ts || 0,
            };
        } catch (_) {
            return null;
        }
    }

    // List starred messages for a chat (from webchat_meta.extra.starred).
    function listStarred(chatJids, limit = 100) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return [];
            const ph = list.map(() => '?').join(',');
            const rows = db.prepare(
                `SELECT m.chat_jid, m.msg_id, m.from_me, m.sender, m.push_name, m.text, m.ts, mt.extra
                   FROM webchat_meta mt
                   JOIN webchat_messages m ON m.chat_jid = mt.chat_jid AND m.msg_id = mt.msg_id
                  WHERE mt.chat_jid IN (${ph}) AND m.deleted = 0 AND mt.extra LIKE '%"starred":true%'
                  ORDER BY m.ts DESC
                  LIMIT ?`
            ).all(...list, Math.min(Math.max(Number(limit) || 100, 1), 300));
            return rows.map((r) => ({
                chatJid: r.chat_jid,
                id: r.msg_id,
                fromMe: r.from_me === 1,
                sender: r.sender || '',
                pushName: r.push_name || '',
                text: r.text || '',
                ts: r.ts,
            }));
        } catch (_) {
            return [];
        }
    }

    // List raw + indexed media, documents, and links for a chat's "Media, links and docs" panel.
    function listChatMedia(chatJids, limit = 120) {
        try {
            const list = (Array.isArray(chatJids) ? chatJids : [chatJids]).filter(Boolean).map(String);
            if (!list.length) return { rawRows: [], linkRows: [] };
            const ph = list.map(() => '?').join(',');
            const cap = Math.min(Math.max(Number(limit) || 120, 1), 400);
            const rawRows = db.prepare(
                `SELECT r.chat_jid, r.msg_id, r.ts, r.body
                   FROM webchat_raw r
                   LEFT JOIN webchat_messages m ON m.chat_jid = r.chat_jid AND m.msg_id = r.msg_id
                  WHERE r.chat_jid IN (${ph}) AND (m.deleted IS NULL OR m.deleted = 0)
                  ORDER BY r.ts DESC
                  LIMIT ?`
            ).all(...list, cap);
            const linkRows = db.prepare(
                `SELECT chat_jid, msg_id, from_me, sender, push_name, text, ts
                   FROM webchat_messages
                  WHERE chat_jid IN (${ph}) AND deleted = 0
                    AND (text LIKE '%http://%' OR text LIKE '%https://%' OR text LIKE '%www.%')
                  ORDER BY ts DESC
                  LIMIT ?`
            ).all(...list, cap);
            return { rawRows, linkRows };
        } catch (_) {
            return { rawRows: [], linkRows: [] };
        }
    }

    // Scan saved raw messages for any pinInChat / pinInChatMessage frames (used on startup to
    // recover pins from already-synced databases).
    function scanRawForPins(limit = 500) {
        try {
            return db.prepare(
                `SELECT chat_jid, msg_id, ts, body
                   FROM webchat_raw
                  WHERE body LIKE '%pinInChat%'
                  ORDER BY ts ASC
                  LIMIT ?`
            ).all(limit);
        } catch (_) {
            return [];
        }
    }

    setInterval(prune, 6 * 60 * 60 * 1000).unref?.();

    function flush() {
        savePhonebook();
        try { if (typeof db.flush === 'function') db.flush(); else db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
    }

    function close() {
        flush();
        try { db.close(); } catch (_) {}
    }

    return {
        get driver() { return db.driver || 'unknown'; },
        ready: storeReady,
        logMessage,
        search,
        pageBefore,
        latestPerChat,
        getIndexed,
        saveRaw,
        getRaw,
        statusPosters,
        statusItems,
        countStatusesSince,
        channelList,
        countSince,
        senderName,
        phonebookName,
        phonebookEntry,
        setContactName,
        setPushName,
        phonebookSize,
        upsertChat,
        setLastReaction,
        clearLastReactionIfMatch,
        incrementUnreadMentions,
        updateChatPreviewForMsg,
        listChats,
        deleteChat,
        purgeChat,
        clearChatMessages,
        setChatMute,
        chatCount,
        clearSyncedUnread,
        lastIncomingName,
        getMsgMeta,
        getMsgMetas,
        setMsgMeta,
        findChatByMsgId,
        getBestStatusByMsgId,
        getBestStatusesByMsgIds,
        updateIndexText,
        markIndexDeleted,
        setRead,
        getRead,
        setArchived,
        isArchived,
        setFlag,
        getFlag,
        clearFlagAll,
        listFlagged,
        setMemberLabel,
        getMemberLabels,
        setPinnedMsg,
        clearPinnedMsg,
        getPinnedMsg,
        listStarred,
        listChatMedia,
        scanRawForPins,
        latestKey,
        oldestKey,
        getCall,
        recordCall,
        repairCallsAndSelfChat,
        outgoingCounts,
        savedContacts,
        chatJidsWithMessages,
        recordOwnStatus,
        ownStatuses,
        listCalls,
        prune,
        flush,
        close,
    };
}

module.exports = { createWebChatStore };
