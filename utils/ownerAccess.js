'use strict';

/**
 * Owner recognition and mode gates — pure, dependency-free.
 *
 * handler.js cannot be required in tests (baileys/axios come from the
 * loader image), so every decision that decides "does the owner get a
 * response" lives here where it can be simulated directly:
 *
 *   - owner number normalisation (+254…, 00254…, device suffix, JID,
 *     local trunk-0 form) and OWNER_NUMBER / OWNER_NUMBERS env seeding
 *   - LID sender matching (participantAlt / remoteJidAlt phone JIDs and
 *     the persisted LID↔PN map)
 *   - mode gates: the owner is exempt from selfMode and from every
 *     botMode (private/silent/group/pm), from a second number exactly
 *     as from the paired account (fromMe). Non-owner behaviour is
 *     unchanged: selfMode still admits only the owner, private/silent
 *     still admits sudo, group/pm still admit sudo out of place.
 *   - explicit self-command detection for fromMe echoes: a prefixed
 *     KNOWN command (text, extended text, image/video/document
 *     caption, through ephemeral/viewOnce/document wrappers), a
 *     button/list/template/interactive reply, a numeric selection
 *     reply quoting a list, or a quoted sticker/emoji trigger.
 *     Ordinary bot replies never qualify, so the echo loop stays shut.
 */

// ── Numbers ─────────────────────────────────────────────────────────────

// Digits only, JID/device parts dropped, international "00" call prefix
// removed. A local trunk-0 number keeps its 0 here; matching (below)
// knows how to compare it with the international form.
function normalizeOwnerNumber(value) {
  let digits = String(value ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
  if (digits.startsWith('00') && digits.length > 9) digits = digits.slice(2);
  return digits;
}

// OWNER_NUMBERS (comma/semicolon/space list) and OWNER_NUMBER (single,
// may itself be a list) from the deployment env. Panel/Heroku owners
// set these expecting recognition; database.getOwners() merges them
// with the stored list so a wiped DB never locks the owner out.
function parseEnvOwners(env = process.env) {
  const raw = [env?.OWNER_NUMBERS, env?.OWNER_NUMBER]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(',');
  const seen = new Set();
  const owners = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const number = normalizeOwnerNumber(part);
    if (number.length < 7 || number.length > 15 || seen.has(number)) continue;
    seen.add(number);
    owners.push(number);
  }
  return owners;
}

// Exact match, or local trunk form vs international form:
// owner stored as 0798570132 must match sender 254798570132 (and the
// reverse). The trunk-stripped part must be at least 7 digits and the
// other side may only add a 1–3 digit country code in front of it.
function ownerNumberMatches(owner, senderNumber) {
  const a = normalizeOwnerNumber(owner);
  const b = normalizeOwnerNumber(senderNumber);
  if (!a || !b) return false;
  if (a === b) return true;
  const trunkMatch = (local, intl) => {
    if (!local.startsWith('0') || intl.startsWith('0')) return false;
    const rest = local.slice(1);
    if (rest.length < 7) return false;
    const countryLen = intl.length - rest.length;
    return countryLen >= 1 && countryLen <= 3 && intl.endsWith(rest);
  };
  return trunkMatch(a, b) || trunkMatch(b, a);
}

function jidParts(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { user: '', server: '' };
  const [userPart, serverPart = ''] = raw.split('@');
  return {
    user: userPart.split(':')[0].replace(/\D/g, ''),
    server: serverPart.trim().toLowerCase(),
  };
}

const isLidServer = (server) => server === 'lid' || server === 'hosted.lid';
const isPnServer = (server) =>
  server === 's.whatsapp.net' || server === 'c.us' || server === 'hosted' || server === '';

/**
 * Is this sender (or any of these candidate JIDs for the same sender)
 * an owner? Candidates cover participant + participantAlt and
 * remoteJid + remoteJidAlt, so a group LID sender whose key carries
 * the phone JID in participantAlt matches even before the LID↔PN map
 * has learned the pair. `lidToPn` / `pnToLid` are optional lookups
 * (user digits -> user digits) for the persisted mapping.
 */
function isOwnerSender(sender, owners, { lidToPn = null, pnToLid = null } = {}) {
  const list = (Array.isArray(owners) ? owners : [owners])
    .map(normalizeOwnerNumber)
    .filter(Boolean);
  if (!list.length) return false;
  const candidates = (Array.isArray(sender) ? sender : [sender]).filter(Boolean);

  for (const candidate of candidates) {
    const { user, server } = jidParts(candidate);
    if (!user) continue;
    const numbers = [user];
    try {
      if (isLidServer(server) && lidToPn) {
        const pn = normalizeOwnerNumber(lidToPn(user));
        if (pn) numbers.push(pn);
      } else if (isPnServer(server) && pnToLid) {
        // Owner list accidentally holding LID digits (older auto-claim)
        // still matches the owner's phone JID once the pair is known.
        const lid = normalizeOwnerNumber(pnToLid(user));
        if (lid) numbers.push(lid);
      }
    } catch (_) {}
    if (numbers.some((n) => list.some((owner) => ownerNumberMatches(owner, n)))) {
      return true;
    }
  }
  return false;
}

// ── Sender / self JIDs ──────────────────────────────────────────────────

// The paired account's own JID. sock.user.id may carry a device suffix
// (254…:12@s.whatsapp.net), a c.us server, or — on newer Baileys — be
// a LID with the phone number in user.phoneNumber.
function getSelfJidFromUser(user) {
  if (!user) return '';
  const { user: idUser, server } = jidParts(user.id);
  if (idUser && isPnServer(server) && server !== '') {
    return `${idUser}@s.whatsapp.net`;
  }
  const phone = normalizeOwnerNumber(user.phoneNumber);
  if (phone) return `${phone}@s.whatsapp.net`;
  if (idUser && isLidServer(server)) return `${idUser}@${server}`;
  if (idUser) return `${idUser}@s.whatsapp.net`;
  return '';
}

/**
 * Resolve who sent a message from its key.
 *
 * Returns the identity JID the rest of the handler keys state on
 * (unchanged from before: participant in groups, remoteJid in DMs,
 * self JID for fromMe) plus the alternate JID WhatsApp attached
 * (participantAlt/participantPn in groups, remoteJidAlt/remotePn in
 * DMs). When one side is a LID and the other a phone JID, lidPair is
 * [lidJid, pnJid] so the caller can persist the mapping — group LID
 * senders were previously never learned, so isOwner() failed for the
 * owner in groups until some other path taught the map.
 */
function resolveSenderFromKey(key, selfJid = '') {
  const k = key || {};
  const remoteJid = typeof k.remoteJid === 'string' ? k.remoteJid : '';
  const isGroup = remoteJid.endsWith('@g.us');
  if (k.fromMe) {
    return { sender: selfJid || remoteJid, altSender: null, isGroup, lidPair: null };
  }
  const sender = (isGroup ? k.participant : k.participant || remoteJid) || remoteJid;
  const altSender = (isGroup
    ? k.participantAlt || k.participantPn
    : k.remoteJidAlt || k.remotePn || k.participantAlt || k.participantPn) || null;

  let lidPair = null;
  if (sender && altSender && sender !== altSender) {
    const a = jidParts(sender);
    const b = jidParts(altSender);
    if (isLidServer(a.server) && isPnServer(b.server) && b.server) {
      lidPair = [sender, altSender];
    } else if (isPnServer(a.server) && a.server && isLidServer(b.server)) {
      lidPair = [altSender, sender];
    }
  }
  return { sender, altSender, isGroup, lidPair };
}

// ── Mode gates ──────────────────────────────────────────────────────────

/**
 * True when a command must be silently ignored because of the mode.
 * The owner (paired account via fromMe, or a recognised owner number
 * on a second device) is exempt from every mode. Everyone else keeps
 * the previous behaviour exactly.
 */
function modeAccessDenied({
  fromMe = false,
  senderIsOwner = false,
  senderIsSudo = false,
  isGroup = false,
  selfMode = false,
  botMode = 'public',
} = {}) {
  if (fromMe || senderIsOwner) return false;
  if (selfMode) return true;
  const mode = String(botMode || 'public').trim().toLowerCase();
  if ((mode === 'private' || mode === 'silent') && !senderIsSudo) return true;
  if ((mode === 'group' || mode === 'groups') && !isGroup && !senderIsSudo) return true;
  if ((mode === 'pm' || mode === 'dms') && isGroup && !senderIsSudo) return true;
  return false;
}

// ── Explicit self commands (fromMe echo gate) ───────────────────────────

const MESSAGE_WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'deviceSentMessage',
];

function unwrapMessageContent(message) {
  let current = message || null;
  for (let depth = 0; current && depth < 8; depth++) {
    const wrapper = MESSAGE_WRAPPERS.find((key) => current[key]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current || {};
}

// Command-bearing text of a message content object: plain/extended
// text and image/video/document captions.
function messageCommandText(content) {
  const c = content || {};
  return String(
    c.conversation ||
    c.extendedTextMessage?.text ||
    c.imageMessage?.caption ||
    c.videoMessage?.caption ||
    c.documentMessage?.caption ||
    ''
  ).trim();
}

function isButtonReplyContent(content) {
  const c = content || {};
  return Boolean(
    c.buttonsResponseMessage ||
    c.templateButtonReplyMessage ||
    c.listResponseMessage ||
    c.interactiveResponseMessage
  );
}

/**
 * Does this text invoke a known command under the current prefix?
 * The first token must be a real command/alias (or the custom
 * view-once command name): a bot reply that merely starts with the
 * prefix character (".5s", a quoted ".menu" in help text) is not a
 * command and must not re-enter dispatch fromMe.
 */
function isCommandText(text, { prefix = '.', hasCommand = () => false, viewOnceCommand = '' } = {}) {
  const body = String(text || '').trim();
  if (!body) return false;
  const pfx = prefix == null ? '.' : String(prefix);
  let rest = body;
  if (pfx) {
    if (!body.startsWith(pfx)) return false;
    rest = body.slice(pfx.length).trim();
  }
  const token = (rest.split(/\s+/)[0] || '').toLowerCase();
  if (!token) return false;
  if (viewOnceCommand && token === String(viewOnceCommand).toLowerCase()) return true;
  try {
    return Boolean(hasCommand(token));
  } catch (_) {
    return false;
  }
}

function quotedContextOf(content) {
  const c = content || {};
  return (
    c.extendedTextMessage?.contextInfo ||
    c.imageMessage?.contextInfo ||
    c.videoMessage?.contextInfo ||
    c.documentMessage?.contextInfo ||
    c.audioMessage?.contextInfo ||
    c.stickerMessage?.contextInfo ||
    c.messageContextInfo ||
    null
  );
}

/**
 * Is this fromMe message the owner deliberately invoking the bot, as
 * opposed to WhatsApp echoing the bot's own reply? Accepts:
 *   - button / template / list / interactive replies (any wrapper)
 *   - a prefixed known command in text or media caption (any wrapper,
 *     custom or empty prefix)
 *   - a numeric selection reply ("2") quoting a list message
 *     (.setfont / .mygroups / .groupstatus / .fancy pickers)
 *   - a quoted sticker/emoji view-once trigger (via triggerCheck,
 *     supplied by handler.js which owns those detectors)
 */
function isExplicitSelfCommand(msg, {
  prefix = '.',
  hasCommand = () => false,
  viewOnceCommand = '',
  triggerCheck = null,
} = {}) {
  const content = unwrapMessageContent(msg?.message);
  if (isButtonReplyContent(content)) return true;

  const text = messageCommandText(content);
  if (text && isCommandText(text, { prefix, hasCommand, viewOnceCommand })) return true;

  const context = quotedContextOf(content);
  const hasQuote = Boolean(context?.quotedMessage || context?.stanzaId);
  if (hasQuote && /^\d+$/.test(text)) return true;

  if (hasQuote && typeof triggerCheck === 'function') {
    try {
      if (triggerCheck(content)) return true;
    } catch (_) {}
  }
  return false;
}

module.exports = {
  normalizeOwnerNumber,
  parseEnvOwners,
  ownerNumberMatches,
  isOwnerSender,
  getSelfJidFromUser,
  resolveSenderFromKey,
  modeAccessDenied,
  unwrapMessageContent,
  messageCommandText,
  isButtonReplyContent,
  isCommandText,
  isExplicitSelfCommand,
};
