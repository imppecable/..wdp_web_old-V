'use strict';
/**
 * Pending .setfont number selection.
 *
 * Replying to the font list with a number used to work only when the
 * quote carried the exact "Bot Font Styles" text. A plain number sent
 * after the list (no quote), a truncated quote, or a list quoted back
 * in a fancy font was silently ignored. Now showing the list remembers
 * a short-lived pending selection for that chat+sender, and the next
 * bare number from them selects the font — quoted or not.
 */
const { FONTS } = require('./fontConverter');

const TTL_MS = 10 * 60 * 1000;
const pending = new Map(); // `${chat}|${sender}` -> expiry timestamp

// Fancy digit glyphs from every font table fold back to ASCII, so a
// number typed/pasted in the current bot font still parses.
const DIGIT_MAP = new Map();
for (const font of Object.values(FONTS || {})) {
  if (!font.digits) continue;
  [...font.digits].forEach((ch, i) => {
    if (!/^[0-9]$/.test(ch)) DIGIT_MAP.set(ch, String(i));
  });
}

/** "5", " 5 ", ".5", "5.", "*5*", fancy digits -> 5; anything else -> null. */
function parseFontNumberReply(text) {
  if (typeof text !== 'string') return null;
  let mapped = '';
  for (const ch of text.trim()) mapped += DIGIT_MAP.get(ch) || ch;
  const match = mapped.match(/^[.*_~\s]*(\d{1,3})[.*_~\s]*$/);
  if (!match) return null;
  const number = parseInt(match[1], 10);
  return number > 0 ? number : null;
}

function key(chat, sender) {
  return `${chat || ''}|${sender || ''}`;
}

function rememberFontSelection(chat, senders) {
  const expiry = Date.now() + TTL_MS;
  for (const sender of [].concat(senders || [])) {
    if (chat && sender) pending.set(key(chat, sender), expiry);
  }
  // Opportunistic sweep so the map cannot grow unbounded.
  if (pending.size > 200) {
    const now = Date.now();
    for (const [k, exp] of pending) if (exp < now) pending.delete(k);
  }
}

function hasPendingFontSelection(chat, senders) {
  const now = Date.now();
  for (const sender of [].concat(senders || [])) {
    const exp = pending.get(key(chat, sender));
    if (exp && exp > now) return true;
    if (exp) pending.delete(key(chat, sender));
  }
  return false;
}

function clearFontSelection(chat, senders) {
  for (const sender of [].concat(senders || [])) pending.delete(key(chat, sender));
}

/** True when quoted text is the .setfont list, even fonted/truncated. */
function isFontListText(text) {
  if (typeof text !== 'string' || !text) return false;
  if (text.includes('Bot Font Styles')) return true;
  // Fold fancy glyphs (NFKD covers most fonts) before matching.
  const folded = text.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  if (/Bot Font Styles/i.test(folded)) return true;
  // Truncated quote: numbered font rows + the reply instruction.
  return /reply to this list with a number/i.test(folded) ||
    (/\bCurrent:\s*\*?\w+/i.test(folded) && /\*\d+\.\*\s+\w+\s+—/.test(folded));
}

module.exports = {
  parseFontNumberReply,
  rememberFontSelection,
  hasPendingFontSelection,
  clearFontSelection,
  isFontListText,
  _pending: pending,
};
