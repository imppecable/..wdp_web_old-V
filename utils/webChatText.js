/**
 * June-X Ultra — Web Chat text/media helpers (utils/webChatText.js)
 *
 * Pure functions shared by the web chat server (webChat.js) and the
 * search/phonebook store (webChatStore.js). No I/O in here.
 */
'use strict';

const MEDIA_MAP = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio',
    stickerMessage: 'sticker',
    documentMessage: 'document',
};

const MEDIA_LABELS = {
    imageMessage: '🖼️ Photo',
    videoMessage: '🎬 Video',
    audioMessage: '🎵 Audio',
    stickerMessage: '🩹 Sticker',
    documentMessage: '📄 Document',
    locationMessage: '📍 Location',
    liveLocationMessage: '📍 Live location',
    contactMessage: '👤 Contact',
    contactsArrayMessage: '👤 Contacts',
    pollCreationMessage: '📊 Poll',
    pollCreationMessageV2: '📊 Poll',
    pollCreationMessageV3: '📊 Poll',
    pollUpdateMessage: '📊 Poll vote',
    reactionMessage: '❤️ Reaction',
    editedMessage: '✏️ Edited message',
};

const DEFAULT_MIME = {
    image: 'image/jpeg',
    video: 'video/mp4',
    audio: 'audio/ogg',
    sticker: 'image/webp',
    document: 'application/octet-stream',
};

// WhatsApp message status (proto.WebMessageInfo.Status) — drives the
// ✓ / ✓✓ / blue ✓✓ ticks on our own messages.
const STATUS = {
    ERROR: 0,
    PENDING: 1,
    SERVER_ACK: 2,
    DELIVERY_ACK: 3,
    READ: 4,
    PLAYED: 5,
};

const STATUS_NAMES = {
    ERROR: 0,
    PENDING: 1,
    SERVER_ACK: 2,
    DELIVERY_ACK: 3,
    READ: 4,
    PLAYED: 5,
};

function normalizeStatus(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 5) return Math.floor(raw);
    if (typeof raw === 'string') {
        const key = raw.trim().toUpperCase();
        if (key in STATUS_NAMES) return STATUS_NAMES[key];
        const num = Number(key);
        if (Number.isFinite(num) && num >= 0 && num <= 5) return Math.floor(num);
    }
    return null;
}

// Convert protobufjs Long (live instance or JSON-deserialized { low, high, unsigned }),
// numeric string, or number into a JS number. Returns 0 when absent/unparseable.
function toLongNumber(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v === 'string') {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
    }
    if (typeof v === 'object') {
        if (typeof v.toNumber === 'function') {
            const n = v.toNumber();
            return Number.isFinite(n) ? n : 0;
        }
        if (typeof v.low === 'number' && typeof v.high === 'number') {
            const low = v.low >>> 0;
            const high = v.unsigned ? (v.high >>> 0) : (v.high | 0);
            const n = high * 4294967296 + low;
            return Number.isFinite(n) ? n : 0;
        }
    }
    return 0;
}

// Derive outgoing tick status from a WebMessageInfo (checks both msg.status
// and msg.userReceipt timestamps, returning the highest known status).
function extractMessageStatus(msg) {
    if (!msg || typeof msg !== 'object') return null;
    let best = normalizeStatus(msg.status);
    if (Array.isArray(msg.userReceipt) && msg.userReceipt.length) {
        for (const r of msg.userReceipt) {
            if (!r || typeof r !== 'object') continue;
            let st = null;
            if (toLongNumber(r.playedTimestamp) > 0) st = STATUS.PLAYED;
            else if (toLongNumber(r.readTimestamp) > 0) st = STATUS.READ;
            else if (toLongNumber(r.receiptTimestamp) > 0) st = STATUS.DELIVERY_ACK;
            if (st != null && (best == null || st > best)) best = st;
        }
    }
    return best;
}

// Strip invisible Unicode fillers (Hangul Filler U+3164, Braille Blank U+2800,
// zero-width spaces/marks, bidi/format controls) so contacts whose profile name
// is an invisible character never render as completely blank chat rows.
const INVISIBLE_EDGE_RE = /^[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+|[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+$/g;
const INVISIBLE_ALL_RE = /[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0\p{Cc}\p{Cf}]+/gu;

function cleanDisplayName(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.replace(INVISIBLE_EDGE_RE, '').trim();
    if (!trimmed || trimmed === '~') return '';
    const visible = trimmed.replace(INVISIBLE_ALL_RE, '');
    if (!visible || visible === '~') return '';
    return trimmed;
}

// Unwrap ephemeral / view-once / document-with-caption / bot / group-status wrappers.
function unwrapMessage(m) {
    let inner = m || {};
    for (let i = 0; i < 6 && inner; i++) {
        const next =
            inner.deviceSentMessage?.message ||
            inner.ephemeralMessage?.message ||
            inner.viewOnceMessage?.message ||
            inner.viewOnceMessageV2?.message ||
            inner.viewOnceMessageV2Extension?.message ||
            inner.documentWithCaptionMessage?.message ||
            inner.editedMessage?.message ||
            inner.lottieStickerMessage?.message ||
            inner.audioStickerMessage?.message ||
            inner.botForwardedMessage?.message ||
            inner.botInvokeMessage?.message ||
            inner.associatedChildMessage?.message ||
            inner.groupMentionedMessage?.message ||
            inner.limitSharingMessage?.message ||
            inner.questionMessage?.message ||
            inner.questionReplyMessage?.message ||
            inner.pollCreationMessageV4?.message ||
            inner.commentMessage?.message ||
            inner.groupStatusMessage?.message ||
            inner.groupStatusMessageV2?.message;
        if (!next) break;
        inner = next;
    }
    return inner;
}

function collectUnifiedText(node, out, depth = 0) {
    if (!node || depth > 8 || out.length >= 20) return;
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
        for (const item of node) collectUnifiedText(item, out, depth + 1);
        return;
    }
    if (typeof node !== 'object') return;
    for (const key of ['messageText', 'text', 'markdown', 'content', 'body']) {
        const v = node[key];
        if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
    for (const v of Object.values(node)) {
        if (v && typeof v === 'object') collectUnifiedText(v, out, depth + 1);
    }
}

// Extract text from Meta AI AIRichResponseMessage payloads.
function extractRichResponseText(rich) {
    if (!rich || typeof rich !== 'object') return '';
    const parts = [];
    if (Array.isArray(rich.submessages)) {
        for (const sub of rich.submessages) {
            if (!sub || typeof sub !== 'object') continue;
            if (typeof sub.messageText === 'string' && sub.messageText.trim()) {
                parts.push(sub.messageText.trim());
            }
            if (Array.isArray(sub.codeMetadata?.codeBlocks)) {
                const code = sub.codeMetadata.codeBlocks.map((b) => b?.codeContent || '').join('').trim();
                if (code) parts.push(code);
            }
            if (typeof sub.latexMetadata?.text === 'string' && sub.latexMetadata.text.trim()) {
                parts.push(sub.latexMetadata.text.trim());
            }
        }
    }
    if (!parts.length && rich.unifiedResponse?.data) {
        try {
            const raw = Buffer.from(rich.unifiedResponse.data).toString('utf8');
            const parsed = JSON.parse(raw);
            collectUnifiedText(parsed, parts, 0);
        } catch (_) {}
    }
    return parts.join('\n').trim();
}

const STUB_TYPE_NAMES = {
    REVOKE: 1,
    GROUP_CREATE: 20,
    GROUP_CHANGE_SUBJECT: 21,
    GROUP_CHANGE_ICON: 22,
    GROUP_CHANGE_INVITE_LINK: 23,
    GROUP_CHANGE_DESCRIPTION: 24,
    GROUP_PARTICIPANT_ADD: 27,
    GROUP_PARTICIPANT_REMOVE: 28,
    GROUP_PARTICIPANT_PROMOTE: 29,
    GROUP_PARTICIPANT_DEMOTE: 30,
    GROUP_PARTICIPANT_INVITE: 31,
    GROUP_PARTICIPANT_LEAVE: 32,
    CALL_MISSED_VOICE: 40,
    CALL_MISSED_VIDEO: 41,
    GROUP_DELETE: 43,
    CALL_MISSED_GROUP_VOICE: 45,
    CALL_MISSED_GROUP_VIDEO: 46,
    GROUP_PARTICIPANT_ADD_REQUEST_JOIN: 71,
    BLOCK_CONTACT: 122,
    GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST: 144,
    GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD: 172,
    GROUP_DEACTIVATED: 203,
    STATUS_MENTION: 210,
};

// Group & contact lifecycle stubs rendered as centered system pills in the thread (matches WhatsApp).
const GROUP_SYSTEM_STUB_CODES = new Set([20, 21, 22, 23, 24, 27, 28, 29, 30, 31, 32, 43, 71, 122, 144, 172, 203]);

const SYSTEM_NOTICE_TEXT_RE = /^(?:You left\.|.+ left\.|.+ joined|.+ requested to join\.|.+ canceled their request to join\.|.+ request to join was declined\.|.+ was removed|.+ is now an admin|.+ is no longer an admin|Group admin updated|Created this group|Changed the group name.*|Changed this group's icon|Reset the group invite link|Changed the group description|This group is suspended|This group was deleted|You (?:blocked|unblocked) this (?:contact|person|business).*)$/s;

function isSystemNoticeText(text) {
    if (typeof text !== 'string') return false;
    const s = text.trim();
    if (!s || s.length > 240) return false;
    return SYSTEM_NOTICE_TEXT_RE.test(s);
}

// Normalize legacy persisted stub rows from older SQLite indices (e.g.
// "27612382466 requested to join." -> "+27612382466 requested to join.",
// "~NI KUCHAT TUU left." -> "~ NI KUCHAT TUU left.") without requiring a re-sync.
const LEGACY_BARE_PHONE_STUB_RE = /^(\d{7,15})(\s+(?:requested to join\.|canceled their request to join\.|left\.|joined|was removed|is now an admin|is no longer an admin))/;
function normalizeStubNoticeText(text) {
    if (typeof text !== 'string' || !text) return text;
    let s = text;
    if (LEGACY_BARE_PHONE_STUB_RE.test(s)) {
        s = '+' + s;
    } else if (/^~([^\s~])/.test(s)) {
        s = '~ ' + s.slice(1);
    }
    return s;
}

// Detect View-Once wrapper or viewOnce flag anywhere inside a raw message payload.
function isViewOnceContent(m) {
    let cur = m;
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
        if (cur.viewOnceMessage || cur.viewOnceMessageV2 || cur.viewOnceMessageV2Extension) return true;
        if (
            cur.imageMessage?.viewOnce ||
            cur.videoMessage?.viewOnce ||
            cur.ptvMessage?.viewOnce ||
            cur.audioMessage?.viewOnce ||
            cur.documentMessage?.viewOnce ||
            cur.extendedTextMessage?.viewOnce
        ) {
            return true;
        }
        cur =
            cur.ephemeralMessage?.message ||
            cur.documentWithCaptionMessage?.message ||
            cur.editedMessage?.message ||
            cur.botForwardedMessage?.message ||
            cur.botInvokeMessage?.message ||
            cur.associatedChildMessage?.message ||
            cur.groupStatusMessage?.message ||
            cur.groupStatusMessageV2?.message ||
            null;
    }
    return false;
}

// Live Web companions receive <unavailable type="view_once"/> as msg.key.isViewOnce === true
// with no msg.message body; wrapped/history rows carry viewOnceMessage* or *.viewOnce === true.
function isViewOnceMsg(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.key?.isViewOnce === true) return true;
    return isViewOnceContent(msg.message);
}

function viewOnceLabel(vo) {
    if (!vo) return '';
    if (vo.opened) return '① Opened';
    if (vo.kind === 'image') return '① Photo';
    if (vo.kind === 'video') return '① Video';
    if (vo.kind === 'audio') return '① Voice message';
    return '① View once';
}

function viewOnceInfo(msg, meta) {
    const stored = meta?.viewOnce && typeof meta.viewOnce === 'object' ? meta.viewOnce : null;
    const isVo = isViewOnceMsg(msg) || !!stored;
    if (!isVo) return null;
    const inner = unwrapMessage(msg?.message || {});
    const media = extractMedia(inner);
    const kind = media?.kind || stored?.kind || 'media';
    const hasDownloadLoc = !!(media && (media.content?.url || media.content?.directPath || media.content?.mediaKey));
    const st = (meta && meta.status != null) ? meta.status : extractMessageStatus(msg);
    const strippedBody = !msg?.key?.isViewOnce && isViewOnceContent(msg?.message) && !hasDownloadLoc;
    const opened = !!(stored?.opened || st === STATUS.PLAYED || strippedBody);
    const canView = hasDownloadLoc && !opened;
    return { kind, opened, canView };
}

function stubCodeOf(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
        const up = raw.trim().toUpperCase();
        if (up in STUB_TYPE_NAMES) return STUB_TYPE_NAMES[up];
        const n = Number(up);
        if (Number.isFinite(n)) return n;
    }
    return NaN;
}

function parseStubActor(param, resolveName, fallbackPushName = '') {
    if (!param && !fallbackPushName) return { label: '', isPush: false };
    let raw = param ? String(param).trim() : '';
    let jid = '';
    let embeddedName = '';
    let username = '';
    if (raw.startsWith('{') && raw.endsWith('}')) {
        try {
            const parsed = JSON.parse(raw);
            jid = String(parsed.pn || parsed.phoneNumber || parsed.id || parsed.lid || '').trim();
            embeddedName = cleanDisplayName(parsed.displayName || parsed.name || parsed.notify || '');
            const u = cleanDisplayName(parsed.username || '');
            if (u) username = u.startsWith('@') ? u : `@${u}`;
        } catch (_) {}
    } else if (raw.includes('@')) {
        if (/^@[A-Za-z0-9._-]{2,}$/.test(raw)) username = raw;
        else jid = raw;
    } else if (/^\+?\d{6,15}$/.test(raw)) {
        jid = `${raw.replace(/^\+/, '')}@s.whatsapp.net`;
    } else if (raw) {
        embeddedName = cleanDisplayName(raw);
    }
    if (jid && typeof resolveName === 'function') {
        const info = resolveName(jid);
        if (info && typeof info === 'object' && info.name) {
            const cleaned = cleanDisplayName(info.name);
            if (cleaned) {
                if (/^\d{6,15}$/.test(cleaned)) return { label: `+${cleaned}`, isPush: false };
                return { label: cleaned, isPush: !!info.isPush };
            }
        }
        if (typeof info === 'string' && cleanDisplayName(info)) {
            const cleaned = cleanDisplayName(info);
            if (/^\d{6,15}$/.test(cleaned)) return { label: `+${cleaned}`, isPush: false };
            return { label: cleaned, isPush: false };
        }
    }
    if (username) return { label: username, isPush: false };
    if (embeddedName) {
        if (/^\d{6,15}$/.test(embeddedName)) return { label: `+${embeddedName}`, isPush: false };
        return { label: embeddedName, isPush: true };
    }
    const pushFallback = cleanDisplayName(fallbackPushName || '');
    if (pushFallback && !/^\d{6,15}$/.test(pushFallback)) {
        return { label: pushFallback, isPush: true };
    }
    if (jid) {
        const bare = jid.split('@')[0].split(':')[0];
        if (jid.endsWith('@s.whatsapp.net') && /^\d{6,}$/.test(bare)) {
            return { label: `+${bare}`, isPush: false };
        }
        return { label: bare, isPush: false };
    }
    return { label: '', isPush: false };
}

// Human-readable text for WhatsApp WebMessageInfo.messageStubType notifications
// (e.g. "~ zerow left." on group leave). Silent encryption/verification stubs
// return '' so they never pollute chat previews or create empty chats.
function formatStubText(msg, resolveName) {
    if (!msg || msg.messageStubType == null) return '';
    const code = stubCodeOf(msg.messageStubType);
    const params = Array.isArray(msg.messageStubParameters) ? msg.messageStubParameters : [];
    const fallbackPush = msg?.pushName || '';
    const first = parseStubActor(params[0] || msg?.participant || msg?.key?.participant, resolveName, fallbackPush);
    const rawLabel = first.label;
    const who = rawLabel
        ? (first.isPush && !rawLabel.startsWith('~') && !rawLabel.startsWith('+') && !rawLabel.startsWith('@')
            ? `~ ${rawLabel}`
            : (rawLabel.startsWith('~') ? `~ ${rawLabel.replace(/^~\s*/, '')}` : rawLabel))
        : '';
    switch (code) {
        case 32: // GROUP_PARTICIPANT_LEAVE
            return msg.key?.fromMe ? 'You left.' : (who ? `${who} left.` : 'A participant left.');
        case 27: // GROUP_PARTICIPANT_ADD
        case 31: // GROUP_PARTICIPANT_INVITE
            return who ? `${who} joined` : 'A participant joined';
        case 28: // GROUP_PARTICIPANT_REMOVE
            return who ? `${who} was removed` : 'A participant was removed';
        case 29: // GROUP_PARTICIPANT_PROMOTE
            return who ? `${who} is now an admin` : 'Group admin updated';
        case 30: // GROUP_PARTICIPANT_DEMOTE
            return who ? `${who} is no longer an admin` : 'Group admin updated';
        case 20: // GROUP_CREATE
            return 'Created this group';
        case 21: // GROUP_CHANGE_SUBJECT
            return params[0] ? `Changed the group name to "${cleanDisplayName(String(params[0])) || String(params[0]).trim()}"` : 'Changed the group name';
        case 22: // GROUP_CHANGE_ICON
            return "Changed this group's icon";
        case 23: // GROUP_CHANGE_INVITE_LINK
            return 'Reset the group invite link';
        case 24: // GROUP_CHANGE_DESCRIPTION
            return 'Changed the group description';
        case 40: // CALL_MISSED_VOICE
            return '📞 Missed voice call';
        case 41: // CALL_MISSED_VIDEO
            return '📞 Missed video call';
        case 45: // CALL_MISSED_GROUP_VOICE
            return '📞 Missed group voice call';
        case 46: // CALL_MISSED_GROUP_VIDEO
            return '📞 Missed group voice call'.replace('voice', 'video');
        case 43: // GROUP_DELETE
            return 'This group was deleted';
        case 203: // GROUP_DEACTIVATED
            return 'This group is suspended';
        case 71: // GROUP_PARTICIPANT_ADD_REQUEST_JOIN
        case 144: // GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST
        case 172: { // GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
            const action = String(params[1] || '').trim().toLowerCase();
            if (action === 'revoked') {
                return who ? `${who} canceled their request to join.` : 'A join request was canceled.';
            }
            if (action === 'rejected') {
                return who ? `${who}'s request to join was declined.` : 'A join request was declined.';
            }
            return who ? `${who} requested to join.` : 'Someone requested to join.';
        }
        case 122: // BLOCK_CONTACT
            return String(params[0] || '').toLowerCase() === 'unblock'
                ? 'You unblocked this contact'
                : 'You blocked this contact';
        case 1: // REVOKE
            return 'This message was deleted';
        default:
            return '';
    }
}

// Mathematical Bold Italic letters (𝑻𝒉𝒆 𝒎𝒆𝒔𝒔𝒂𝒈𝒆), used for June's own notices.
function boldItalic(text) {
    return String(text).replace(/[A-Za-z]/g, (c) => {
        const code = c.charCodeAt(0);
        return c <= 'Z'
            ? String.fromCodePoint(0x1D468 + code - 65)
            : String.fromCodePoint(0x1D482 + code - 97);
    });
}

// Protocol types arrive as numbers (0, 14, 25, 30) or as enum names.
const PROTO_TYPE_NAMES = { REVOKE: 0, MESSAGE_EDIT: 14, STATUS_MENTION_MESSAGE: 25, GROUP_MEMBER_LABEL_CHANGE: 30 };
function protoTypeOf(proto) {
    const t = proto?.type;
    if (typeof t === 'number') return t;
    if (typeof t === 'string' && t in PROTO_TYPE_NAMES) return PROTO_TYPE_NAMES[t];
    return NaN;
}

// Convert a small protobuf jpegThumbnail (Buffer, Uint8Array, base64 string, or plain
// numeric-keyed object) into a compact data URI (<= 32 KB). Returns null if absent/invalid.
function tinyThumbDataUri(raw) {
    if (!raw) return null;
    try {
        let buf = null;
        if (Buffer.isBuffer(raw)) buf = raw;
        else if (raw instanceof Uint8Array) buf = Buffer.from(raw);
        else if (typeof raw === 'string' && raw.length > 16) {
            if (raw.startsWith('data:image/')) return raw.length <= 45000 ? raw : null;
            buf = Buffer.from(raw, 'base64');
        } else if (typeof raw === 'object' && raw.type === 'Buffer' && Array.isArray(raw.data)) {
            buf = Buffer.from(raw.data);
        } else if (typeof raw === 'object') {
            const vals = Object.values(raw);
            if (vals.length > 16 && vals.length <= 32768 && vals.every((n) => typeof n === 'number')) {
                buf = Buffer.from(vals);
            }
        }
        if (!buf || buf.length < 16 || buf.length > 32768) return null;
        return `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch (_) {
        return null;
    }
}

// Detect all 4 WhatsApp encodings of a status-mention message (in groups or 1:1 DMs):
// 1. groupStatusMentionMessage / groupStatusMentionMessageV2
// 2. statusMentionMessage / statusMentionMessageV2
// 3. bare protocolMessage { type: 25 (STATUS_MENTION_MESSAGE) }
// 4. HistorySync WebMessageInfo { messageStubType: 210 (STATUS_MENTION) } or statusMentionMessageInfo
function statusMentionOf(msg, innerArg) {
    if (!msg && !innerArg) return null;
    const inner = innerArg || (msg?.message ? unwrapMessage(msg.message) : {});
    const grpWrap = inner.groupStatusMentionMessage || inner.groupStatusMentionMessageV2 || null;
    const dmWrap = inner.statusMentionMessage || inner.statusMentionMessageV2 || null;
    const bareProto = inner.protocolMessage && protoTypeOf(inner.protocolMessage) === 25 ? inner.protocolMessage : null;
    const stubIsMention = stubCodeOf(msg?.messageStubType) === 210;
    const info = msg?.statusMentionMessageInfo || null;
    if (!grpWrap && !dmWrap && !bareProto && !stubIsMention && !info) return null;

    const proto = grpWrap?.message?.protocolMessage || dmWrap?.message?.protocolMessage || bareProto || null;
    const remote = String(msg?.key?.remoteJid || '');
    const isGroup = !!(grpWrap || remote.endsWith('@g.us'));
    const statusId = proto?.key?.id ? String(proto.key.id) : null;
    let thumbnail = null;
    let statusText = '';
    if (info?.quotedStatus && typeof info.quotedStatus === 'object') {
        const qs = unwrapMessage(info.quotedStatus);
        const qThumb = qs.imageMessage?.jpegThumbnail || qs.videoMessage?.jpegThumbnail || qs.extendedTextMessage?.jpegThumbnail || null;
        thumbnail = tinyThumbDataUri(qThumb);
        statusText = cleanDisplayName(qs.conversation || qs.extendedTextMessage?.text || qs.imageMessage?.caption || qs.videoMessage?.caption || '').slice(0, 120);
    }
    return {
        isGroup,
        statusId,
        thumbnail,
        statusText,
    };
}

const GROUP_INVITE_URL_RE = /https?:\/\/chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9]{15,30})(?:[/?#][^\s<>"'`]*)?/i;

// Extract a WhatsApp group invite card from either a native groupInviteMessage,
// an extendedTextMessage carrying a chat.whatsapp.com invite link, or plain text.
function groupInviteOf(inner, fallbackText = '') {
    if (inner?.groupInviteMessage) {
        const gi = inner.groupInviteMessage;
        const code = String(gi.inviteCode || '').trim();
        const name = cleanDisplayName(gi.groupName || '') || '';
        const groupJid = gi.groupJid ? String(gi.groupJid) : null;
        if (code || name) {
            return {
                code: code || null,
                name,
                groupJid,
                thumbnail: tinyThumbDataUri(gi.jpegThumbnail),
                urlOnly: !cleanDisplayName(gi.caption || ''),
            };
        }
    }
    const ext = inner?.extendedTextMessage || null;
    const text = String(ext?.text || inner?.conversation || fallbackText || '');
    const m = text.match(GROUP_INVITE_URL_RE) || String(ext?.matchedText || '').match(GROUP_INVITE_URL_RE);
    if (!m) return null;
    const matchedUrl = m[0];
    const code = m[1];
    let title = cleanDisplayName(ext?.title || '') || '';
    if (/^whatsapp group invite$/i.test(title)) title = '';
    const trimmed = text.trim();
    const urlOnly = !!trimmed && trimmed === matchedUrl;
    return {
        code,
        name: title,
        groupJid: null,
        thumbnail: tinyThumbDataUri(ext?.jpegThumbnail),
        urlOnly,
    };
}

// The encrypted-edit block (secretEncryptedMessage) can sit under any wrapper
// (ephemeral, edited, etc.), so search the body a few levels deep.
function findSecretEnc(body, depth = 0) {
    if (!body || typeof body !== 'object' || depth > 4) return null;
    if (body.secretEncryptedMessage) return body.secretEncryptedMessage;
    for (const k of Object.keys(body)) {
        const v = body[k];
        if (!v || typeof v !== 'object' || Buffer.isBuffer(v) || v instanceof Uint8Array) continue;
        const found = findSecretEnc(v, depth + 1);
        if (found) return found;
    }
    return null;
}

// Edit whose new text is encrypted (secretEncryptedMessage, secretEncType MESSAGE_EDIT).
function secretEditOf(inner) {
    const sem = findSecretEnc(inner);
    return sem && sem.secretEncType === 'MESSAGE_EDIT' ? sem : null;
}

const NOTICE_TEXT = {
    deleted: boldItalic('The message above was deleted but June x got you covered') + ' 😂',
    edited: boldItalic('The message above was edited but June x got you covered') + ' ✏️',
};

function isSystemStub(msg) {
    if (!msg || msg.message || msg.messageStubType == null) return false;
    const code = stubCodeOf(msg.messageStubType);
    if (!GROUP_SYSTEM_STUB_CODES.has(code)) return false;
    return !!formatStubText(msg);
}

function messageText(msg, opts) {
    if (!msg) return '';
    if (isViewOnceMsg(msg)) {
        return viewOnceLabel(viewOnceInfo(msg));
    }
    const sm = statusMentionOf(msg);
    if (sm) {
        if (sm.isGroup) return '◎ @ This group was mentioned in a status';
        return msg.key?.fromMe
            ? '◎ @ You mentioned them in a status'
            : '◎ @ Mentioned you in a status';
    }
    if (!msg.message) {
        return msg.messageStubType != null ? formatStubText(msg, opts?.resolveName) : '';
    }
    const inner = unwrapMessage(msg.message);
    if (inner.conversation) return String(inner.conversation);
    if (inner.extendedTextMessage?.text) return String(inner.extendedTextMessage.text);
    if (inner.richResponseMessage) {
        const richText = extractRichResponseText(inner.richResponseMessage);
        if (richText) return richText;
    }
    if (inner.ptvMessage) return '🎬 Video note';
    if (inner.eventMessage) {
        const evName = cleanDisplayName(inner.eventMessage.name || '');
        return evName ? `📅 ${evName}` : '📅 Event';
    }
    if (inner.albumMessage) return '🖼️ Album';
    for (const [key, label] of Object.entries(MEDIA_LABELS)) {
        if (inner[key]) {
            const caption = inner[key].caption;
            return caption ? `${label}: ${caption}` : label;
        }
    }
    if (inner.interactiveMessage) {
        const im = inner.interactiveMessage;
        const txt = im.body?.text || im.header?.title || im.footer?.text || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.buttonsMessage) {
        const bm = inner.buttonsMessage;
        const txt = bm.contentText || bm.caption || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.templateMessage) {
        const tm = inner.templateMessage;
        const txt = tm.hydratedTemplate?.hydratedContentText || tm.hydratedFourRowTemplate?.hydratedContentText || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.listMessage) {
        const lm = inner.listMessage;
        const txt = lm.description || lm.title || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.buttonsResponseMessage) {
        const txt = inner.buttonsResponseMessage.selectedDisplayText || inner.buttonsResponseMessage.selectedButtonId || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.listResponseMessage) {
        const txt = inner.listResponseMessage.title || inner.listResponseMessage.description || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.templateButtonReplyMessage) {
        const txt = inner.templateButtonReplyMessage.selectedDisplayText || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.interactiveResponseMessage) {
        const txt = inner.interactiveResponseMessage.body?.text || '';
        if (String(txt).trim()) return String(txt).trim();
    }
    if (inner.groupInviteMessage) {
        const gn = cleanDisplayName(inner.groupInviteMessage.groupName || '');
        return gn ? `🔗 Group invite: ${gn}` : '🔗 Group invite';
    }
    if (inner.stickerPackMessage) {
        const sn = cleanDisplayName(inner.stickerPackMessage.name || '');
        return sn ? `🩹 Sticker pack: ${sn}` : '🩹 Sticker pack';
    }
    if (inner.productMessage) {
        const pn = cleanDisplayName(inner.productMessage.product?.title || '');
        return pn ? `🛍️ ${pn}` : '🛍️ Product';
    }
    if (inner.orderMessage) {
        const on = cleanDisplayName(inner.orderMessage.orderTitle || inner.orderMessage.message || '');
        return on ? `🛍️ ${on}` : '🛍️ Order';
    }
    if (inner.pollCreationMessageV5) return '📊 Poll';
    if (inner.pollResultSnapshotMessage || inner.pollResultSnapshotMessageV3) {
        const snap = inner.pollResultSnapshotMessage || inner.pollResultSnapshotMessageV3;
        const pn = cleanDisplayName(snap.name || '');
        return pn ? `📊 Poll results: ${pn}` : '📊 Poll results';
    }
    if (inner.scheduledCallCreationMessage) {
        const ct = cleanDisplayName(inner.scheduledCallCreationMessage.title || '');
        return ct ? `📞 Scheduled call: ${ct}` : '📞 Scheduled call';
    }
    if (inner.newsletterAdminInviteMessage || inner.newsletterFollowerInviteMessageV2) {
        const ni = inner.newsletterAdminInviteMessage || inner.newsletterFollowerInviteMessageV2;
        const nn = cleanDisplayName(ni.newsletterName || '');
        return nn ? `📢 Channel invite: ${nn}` : '📢 Channel invite';
    }
    if (inner.callLogMessage || inner.callLogMesssage) {
        const info = callLogInfoOf(msg, inner);
        if (info) {
            const kind = info.isVideo ? 'video' : 'voice';
            if (info.outcome === 'answered') {
                return `📞 ${info.isVideo ? 'Video' : 'Voice'} call`;
            }
            if (info.outcome === 'declined') {
                return `📞 Declined ${kind} call`;
            }
            if (info.outcome === 'no answer') {
                return `📞 Unanswered ${kind} call`;
            }
            return `📞 Missed ${kind} call`;
        }
        const c = inner.callLogMessage || inner.callLogMesssage;
        return `📞 Missed ${c.isVideo ? 'video' : 'voice'} call`;
    }
    if (inner.protocolMessage) {
        // Delete-for-everyone and edit notices read as June notes, not system messages.
        const t = protoTypeOf(inner.protocolMessage);
        if (t === 0) return NOTICE_TEXT.deleted;
        if (t === 14) return NOTICE_TEXT.edited;
        return '⚙️ System message';
    }
    if (secretEditOf(inner)) return NOTICE_TEXT.edited;
    if (msg.messageStubType != null) return formatStubText(msg, opts?.resolveName);
    if (isSilentRow(msg)) return '';
    return '· Unsupported message ·';
}

// Media kind for chat-list preview icons (distinguishes voice notes from music audio).
function mediaKindOf(msg) {
    if (!msg) return null;
    if (isViewOnceMsg(msg)) return 'viewonce';
    if (statusMentionOf(msg)) return 'statusMention';
    if (!msg.message) return null;
    const inner = unwrapMessage(msg.message);
    if (inner.imageMessage || inner.albumMessage) return 'image';
    if (inner.videoMessage || inner.ptvMessage) return 'video';
    if (inner.audioMessage) return inner.audioMessage.ptt ? 'ptt' : 'audio';
    if (inner.stickerMessage) return 'sticker';
    if (inner.documentMessage) return 'document';
    if (inner.locationMessage || inner.liveLocationMessage) return 'location';
    if (inner.contactMessage || inner.contactsArrayMessage) return 'contact';
    if (inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3) return 'poll';
    return null;
}

// Find downloadable media in an (already unwrapped) message body.
function extractMedia(inner) {
    for (const [key, kind] of Object.entries(MEDIA_MAP)) {
        const content = inner?.[key];
        if (content) {
            return {
                kind,
                mime: content.mimetype || DEFAULT_MIME[kind],
                fileName: content.fileName || null,
                caption: content.caption || '',
                content,
            };
        }
    }
    return null;
}

function msgTs(m) {
    const raw = toLongNumber(m?.messageTimestamp);
    if (!raw || raw <= 0) return 0;
    return raw > 1e12 ? raw : raw * 1000;
}

function digits(v) {
    return String(v || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

// Apply one reaction update to a reactions list ([{ emoji, senders: [] }]).
// WhatsApp allows a single reaction per user: a new emoji replaces their
// previous one, and an empty emoji removes it. Returns a new list.
function applyReaction(reactions, emoji, sender) {
    let list = Array.isArray(reactions)
        ? reactions.map((r) => ({ emoji: r.emoji, senders: [...(r.senders || [])] }))
        : [];
    list = list
        .map((r) => ({ emoji: r.emoji, senders: r.senders.filter((s) => s !== sender) }))
        .filter((r) => r.senders.length > 0);
    const target = typeof emoji === 'string' ? emoji.trim() : '';
    if (!target) return list;
    const existing = list.find((r) => r.emoji === target);
    if (existing) existing.senders.push(sender);
    else list.push({ emoji: target, senders: [sender] });
    return list;
}

// First contextInfo found on any message node (replies, mentions, forwards).
function firstContext(inner) {
    for (const value of Object.values(inner || {})) {
        const ctx = value && typeof value === 'object' ? value.contextInfo : null;
        if (ctx) return ctx;
    }
    return null;
}

// Quoted-reply descriptor from a message node's contextInfo (incoming
// replies carry stanzaId + participant + quotedMessage on the node).
function quotedFromContext(inner) {
    const ctx = firstContext(inner);
    if (!ctx || (!ctx.stanzaId && !ctx.quotedMessage)) return null;
    const qm = ctx.quotedMessage || {};
    const viewOnce = isViewOnceContent(qm);
    const media = extractMedia(unwrapMessage(qm));
    const statusReply = ctx.remoteJid === 'status@broadcast';
    const mediaSeconds = media && Number(media.content?.seconds) > 0 ? Math.round(Number(media.content.seconds)) : undefined;
    const mediaFileName = media?.kind === 'document' && media.fileName ? String(media.fileName).slice(0, 120) : undefined;
    return {
        id: String(ctx.stanzaId || ''),
        sender: ctx.participant || '',
        pushName: '',
        text: media ? (media.caption || '') : (viewOnce ? '' : messageText({ message: qm })),
        mediaKind: media ? media.kind : null,
        mediaSeconds,
        mediaFileName,
        viewOnce: viewOnce || undefined,
        statusReply: statusReply || undefined,
        fromMe: null,
    };
}

// True sender JID of a message.
// WhatsApp HistorySync WebMessageInfo puts the group sender on top-level
// `m.participant` (leaving `m.key.participant` undefined); live messages set
// `m.key.participant` (and Baileys v7 may also set `m.key.participantAlt`).
// Never fall back to a group JID (`@g.us`) as the sender when no participant
// is present — an unknown group sender stays empty instead of showing the
// group's own numeric ID and avatar.
function msgSenderOf(m) {
    const part = m?.key?.participant || m?.participant || m?.key?.participantAlt || '';
    if (part) return String(part);
    const remote = String(m?.key?.remoteJid || '');
    if (remote.endsWith('@g.us')) return '';
    return remote;
}

// Quoted-reply descriptor from a full message (fallback for sent echoes
// that do not carry contextInfo).
function quotedDescriptor(msg) {
    const inner = unwrapMessage(msg?.message || {});
    const viewOnce = isViewOnceMsg(msg);
    const media = extractMedia(inner);
    const mediaSeconds = media && Number(media.content?.seconds) > 0 ? Math.round(Number(media.content.seconds)) : undefined;
    const mediaFileName = media?.kind === 'document' && media.fileName ? String(media.fileName).slice(0, 120) : undefined;
    return {
        id: msg?.key?.id || '',
        sender: msgSenderOf(msg),
        pushName: msg?.pushName || '',
        text: media ? (media.caption || '') : (viewOnce ? '' : messageText(msg)),
        mediaKind: media ? media.kind : null,
        mediaSeconds,
        mediaFileName,
        viewOnce: viewOnce || undefined,
        fromMe: !!msg?.key?.fromMe,
    };
}

// @mentioned JIDs of an incoming message (contextInfo.mentionedJid).
function extractMentions(inner) {
    const ctx = firstContext(inner);
    const list = ctx?.mentionedJid;
    return Array.isArray(list) ? list.map(String).filter(Boolean) : [];
}

// Forwarded channel/newsletter metadata (contextInfo.forwardedNewsletterMessageInfo).
function forwardedNewsletterOf(inner) {
    const ctx = firstContext(inner);
    const info = ctx?.forwardedNewsletterMessageInfo;
    if (!info || !info.newsletterJid) return null;
    const jid = String(info.newsletterJid).trim();
    if (!jid) return null;
    return {
        jid,
        name: cleanDisplayName(info.newsletterName || '') || '',
        serverMessageId: info.serverMessageId != null ? Number(info.serverMessageId) : null,
    };
}

// Forwarded label (contextInfo.forwardingScore / isForwarded / forwardedNewsletterMessageInfo).
function isForwardedMsg(inner) {
    const ctx = firstContext(inner);
    return !!(ctx && (
        Number(ctx.forwardingScore) > 0 ||
        ctx.isForwarded === true ||
        ctx.forwardedNewsletterMessageInfo?.newsletterJid
    ));
}

// Poll card: creation info from the message + votes from the meta store.
// `meJids` (optional Set) marks the bot's own votes.
function pollDto(inner, meta, meJids) {
    const creation = inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3;
    const stored = meta?.poll || null;
    if (!creation && !stored) return null;
    const name = creation?.name || stored?.name || '';
    const baseOptions = (creation?.options || []).map((o) => o.optionName || '').filter(Boolean);
    const optionTexts = baseOptions.length ? baseOptions : (stored?.options || []);
    if (!optionTexts.length) return null;
    const votes = stored?.votes || {};
    const isMe = (jid) => !meJids || meJids.has(String(jid));
    const options = optionTexts.map((text) => {
        const voters = Object.keys(votes).filter((jid) => (votes[jid]?.sel || []).includes(text));
        return { text, count: voters.length, voters, byMe: voters.some(isMe) };
    });
    const myEntry = Object.entries(votes).find(([jid]) => isMe(jid));
    return {
        name,
        selectableCount: creation?.selectableCount ?? stored?.selectableCount ?? 1,
        options,
        totalVotes: Object.keys(votes).length,
        myVote: myEntry ? (myEntry[1].sel || []) : [],
    };
}

// Incoming edit (protocolMessage.editedMessage) — returns the new text.
function editedTextFromProtocol(inner) {
    const proto = inner?.protocolMessage;
    if (!proto?.editedMessage) return null;
    return messageText({ message: proto.editedMessage });
}

// Incoming delete-for-everyone (protocolMessage REVOKE) — returns the key of
// the message that was deleted.
function revokedTargetKey(inner) {
    const proto = inner?.protocolMessage;
    if (!proto || protoTypeOf(proto) !== 0 || !proto.key) return null;
    return proto.key;
}

// Delete / edit notice: which message it is about (the quote target).
function noticeOf(inner, outerKey) {
    const senderChat = String(outerKey?.remoteJid || '');
    const sem = secretEditOf(inner);
    if (sem && sem.targetMessageKey?.id) {
        return {
            kind: 'edited',
            targetId: String(sem.targetMessageKey.id),
            targetChat: String(sem.targetMessageKey.remoteJid || ''),
            senderChat,
        };
    }
    const proto = inner?.protocolMessage;
    if (!proto || !proto.key?.id) return null;
    const t = protoTypeOf(proto);
    if (t !== 0 && t !== 14) return null;
    return {
        kind: t === 0 ? 'deleted' : 'edited',
        targetId: String(proto.key.id),
        targetChat: String(proto.key.remoteJid || ''),
        senderChat,
    };
}

// Group member label/tag attached to contextInfo (e.g. "JuneX" pill next to sender name).
function memberLabelOf(inner) {
    const ctx = firstContext(inner);
    const raw = ctx?.memberLabel?.label;
    if (typeof raw !== 'string') return null;
    const clean = cleanDisplayName(raw).slice(0, 30);
    return clean || null;
}

// Non-chat control/key/metadata frames that never render as visible bubbles on WhatsApp.
// Note: senderKeyDistributionMessage & messageContextInfo frequently ride alongside a real
// message (e.g. conversation), so a row is only silent when EVERY present key is silent.
const SILENT_ONLY_KEYS = new Set([
    'senderKeyDistributionMessage',
    'fastRatchetKeySenderKeyDistributionMessage',
    'messageContextInfo',
    'protocolMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'encReactionMessage',
    'encEventResponseMessage',
    'encCommentMessage',
    'stickerSyncRmrMessage',
    'placeholderMessage',
    'messageHistoryBundle',
    'messageHistoryNotice',
    'statusNotificationMessage',
    'pollUpdateMessage',
    'reactionMessage',
    'call',
    'bcallMessage',
    'requestPhoneNumberMessage',
]);

// Protocol rows (deletes, edits, key distributions, pin/keep control frames, and other
// device-to-device messages) are never shown as chat bubbles.
function isSilentRow(m) {
    if (!m || !m.message || typeof m.message !== 'object') return false;
    const inner = unwrapMessage(m.message);
    if (statusMentionOf(m, inner)) return false;
    if (inner.protocolMessage || findSecretEnc(inner)) return true;
    const keys = Object.keys(inner).filter((k) => inner[k] != null);
    if (!keys.length) return m.messageStubType == null && !isViewOnceMsg(m);
    return keys.every((k) => SILENT_ONLY_KEYS.has(k));
}

// Structured call-log descriptor for rendering WhatsApp-style call cards inside chat
// threads and populating the Calls tab from live/synced call messages & stubs.
function callLogInfoOf(msg, innerOpt, fallbackText) {
    const inner = innerOpt || unwrapMessage(msg?.message || {});
    const isGroup = String(msg?.key?.remoteJid || '').endsWith('@g.us');
    const c = inner?.callLogMessage || inner?.callLogMesssage;
    if (c) {
        const rawOut = c.callOutcome;
        let outcome = 'missed';
        if (rawOut === 0 || rawOut === 'CONNECTED' || rawOut === 4 || rawOut === 'ACCEPTED_ELSEWHERE') {
            outcome = 'answered';
        } else if (rawOut === 2 || rawOut === 'FAILED') {
            outcome = 'no answer';
        } else if (rawOut === 3 || rawOut === 'REJECTED') {
            outcome = 'declined';
        } else if (rawOut === 5 || rawOut === 'ONGOING') {
            outcome = 'ringing';
        } else if (rawOut === 1 || rawOut === 'MISSED' || rawOut === 6 || rawOut === 'SILENCED_BY_DND' || rawOut === 7 || rawOut === 'SILENCED_UNKNOWN_CALLER' || rawOut == null) {
            outcome = 'missed';
        }
        const durationSecs = Math.max(0, Math.round(toLongNumber(c.durationSecs) || 0));
        if (durationSecs > 0 && outcome !== 'answered') outcome = 'answered';
        const direction = msg?.key?.fromMe ? 'outgoing' : 'incoming';
        return {
            isVideo: !!c.isVideo,
            isGroup,
            outcome,
            direction,
            durationSecs,
            missed: outcome === 'missed' || outcome === 'no answer' || outcome === 'declined',
        };
    }
    const stubCode = typeof msg?.messageStubType === 'string'
        ? STUB_TYPE_NAMES[msg.messageStubType]
        : Number(msg?.messageStubType);
    if (stubCode === 40 || stubCode === 41 || stubCode === 45 || stubCode === 46) {
        return {
            isVideo: stubCode === 41 || stubCode === 46,
            isGroup: isGroup || stubCode === 45 || stubCode === 46,
            outcome: 'missed',
            direction: 'incoming',
            durationSecs: 0,
            missed: true,
        };
    }
    if (typeof fallbackText === 'string' && fallbackText.startsWith('📞 ')) {
        const lower = fallbackText.toLowerCase();
        if (lower.includes('scheduled call')) return null;
        const isVideo = lower.includes('video');
        const groupHint = isGroup || lower.includes('group');
        if (lower.includes('missed')) {
            return { isVideo, isGroup: groupHint, outcome: 'missed', direction: 'incoming', durationSecs: 0, missed: true };
        }
        if (lower.includes('declined')) {
            return { isVideo, isGroup: groupHint, outcome: 'declined', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: true };
        }
        if (lower.includes('unanswered') || lower.includes('no answer')) {
            return { isVideo, isGroup: groupHint, outcome: 'no answer', direction: 'outgoing', durationSecs: 0, missed: true };
        }
        if (lower.includes('voice call') || lower.includes('video call')) {
            return { isVideo, isGroup: groupHint, outcome: 'answered', direction: msg?.fromMe ? 'outgoing' : 'incoming', durationSecs: 0, missed: false };
        }
    }
    return null;
}

// Slim DTO sent to the browser. Media messages carry a descriptor so the page
// can render them via /api/media (the text is the caption, not a label).
// `meta` (optional) attaches status ticks, reactions, quoted blocks, polls
// and edited/deleted flags. `meJids` (optional Set) marks the bot's own votes.
function slimMessage(m, meta, meJids, opts) {
    const inner = unwrapMessage(m?.message || {});
    const media = extractMedia(inner);
    const vo = viewOnceInfo(m, meta);
    const exposeMedia = media && (!vo || vo.canView);
    const reactions = Array.isArray(meta?.reactions) ? meta.reactions : [];
    const statusMention = statusMentionOf(m, inner) || meta?.statusMention || null;
    const system = !statusMention && !!(meta?.system || isSystemStub(m));
    const channel = forwardedNewsletterOf(inner) || meta?.channel || null;
    const forwarded = isForwardedMsg(inner) || !!meta?.forwarded || !!channel;
    const memberLabel = memberLabelOf(inner) || meta?.memberLabel || null;
    const text = meta?.editText != null ? meta.editText : (vo ? viewOnceLabel(vo) : (media ? media.caption : messageText(m, opts)));
    const groupInvite = groupInviteOf(inner, text) || meta?.groupInvite || null;
    const callLog = callLogInfoOf(m, inner, text);
    return {
        id: m?.key?.id || '',
        fromMe: !!m?.key?.fromMe,
        sender: msgSenderOf(m),
        pushName: m?.pushName || '',
        memberLabel,
        text,
        ts: msgTs(m) || null,
        media: exposeMedia ? {
            kind: media.kind,
            mime: media.mime,
            fileName: media.fileName,
            size: toLongNumber(media.content?.fileLength) || null,
            pageCount: Number(media.content?.pageCount) || null,
            seconds: typeof media.content?.seconds === 'number' ? media.content.seconds : null,
            waveform: media.content?.waveform ? Array.from(media.content.waveform) : null,
        } : null,
        viewOnce: vo,
        system,
        statusMention,
        groupInvite,
        callLog,
        status: (meta && meta.status != null) ? meta.status : extractMessageStatus(m),
        reactions: reactions.map((r) => ({
            emoji: r.emoji,
            count: (r.senders || []).length,
            byMe: (r.senders || []).includes('me'),
        })),
        quoted: quotedFromContext(inner) || (meta && meta.quoted) || null,
        edited: !!(meta && meta.edited),
        deleted: !!(meta && meta.deleted),
        mentions: extractMentions(inner),
        forwarded,
        channel,
        poll: pollDto(inner, meta, meJids),
        notice: noticeOf(inner, m?.key),
        hidden: isSilentRow(m),
        history: false,
    };
}

module.exports = {
    MEDIA_MAP,
    MEDIA_LABELS,
    DEFAULT_MIME,
    STATUS,
    normalizeStatus,
    toLongNumber,
    extractMessageStatus,
    cleanDisplayName,
    unwrapMessage,
    extractRichResponseText,
    formatStubText,
    normalizeStubNoticeText,
    isSystemStub,
    isSystemNoticeText,
    isViewOnceContent,
    isViewOnceMsg,
    viewOnceInfo,
    viewOnceLabel,
    messageText,
    mediaKindOf,
    extractMedia,
    msgTs,
    digits,
    msgSenderOf,
    applyReaction,
    quotedFromContext,
    quotedDescriptor,
    extractMentions,
    forwardedNewsletterOf,
    memberLabelOf,
    statusMentionOf,
    groupInviteOf,
    callLogInfoOf,
    tinyThumbDataUri,
    isForwardedMsg,
    pollDto,
    editedTextFromProtocol,
    revokedTargetKey,
    noticeOf,
    isSilentRow,
    protoTypeOf,
    secretEditOf,
    toLongNumber,
    slimMessage,
};
