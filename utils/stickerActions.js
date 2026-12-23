'use strict';

// .setsticker triggers: an admin replies to a member's message with a
// sticker previously bound via `.setsticker <action>` (replying to that
// sticker), and the action runs on the quoted member. The binding lives
// in group settings (`stickerActions`, keyed by action, holding the
// sticker's file hashes). This module is the execution side; the
// command itself only stores/clears bindings.

// All safe admin commands bindable to a sticker. Mass-destructive
// (kickall/demoteall/killgc/...) and argument-required (setgname,
// setwelcome, autoapprove, ...) commands are deliberately excluded:
// a sticker carries no arguments and must never wipe a group.
const TARGET_ACTIONS = ['promote', 'demote', 'kick', 'warn', 'add', 'mute',
  'unmute', 'resetwarn', 'approve', 'reject'];
const GROUP_ACTIONS = ['tagall', 'hidetag', 'staff', 'grouplink', 'revokelink',
  'acceptall', 'rejectall', 'listrequests', 'getgroupdesc'];
// Toggle actions flip the named group setting on each sticker send.
const TOGGLE_ACTIONS = {
  welcome: 'welcome', goodbye: 'goodbye', chatbot: 'chatbot',
  autosticker: 'autosticker', antiall: 'antiall', antiaudio: 'antiaudio',
  antibadword: 'antibadword', antibot: 'antibot', anticontact: 'anticontact',
  antidemote: 'antidemote', antiforward: 'antiforward', antigif: 'antigif',
  antigroupcall: 'antigroupcall', antigroupmention: 'antigroupmention',
  antigroupstatus: 'antigroupstatus', antiimage: 'antiimage',
  antilink: 'antilink', antipromote: 'antipromote', antispam: 'antiSpam',
  antisticker: 'antisticker', antitag: 'antitag',
  antitagadmins: 'antitagadmins', antivideo: 'antivideo',
};
const ACTIONS = [...TARGET_ACTIONS, ...GROUP_ACTIONS, ...Object.keys(TOGGLE_ACTIONS)];
// Friendly names: `.setsticker out` / `remove` = kick, `all` = tagall.
const ACTION_ALIASES = { out: 'kick', remove: 'kick', all: 'tagall' };

function normalizeStickerAction(action) {
  const name = String(action || '').toLowerCase();
  return ACTION_ALIASES[name] || name;
}

function hashToBase64(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw || null;
  if (Buffer.isBuffer(raw)) return raw.toString('base64');
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString('base64');
  if (typeof raw === 'object') {
    const values = Object.values(raw);
    if (values.length && values.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
      return Buffer.from(values).toString('base64');
    }
  }
  return null;
}

function stickerHashes(sticker) {
  if (!sticker) return [];
  return [hashToBase64(sticker.fileSha256), hashToBase64(sticker.fileEncSha256)].filter(Boolean);
}

// Which action (if any) is bound to this sticker in this group?
function matchStickerAction(stickerActions, sticker) {
  const hashes = stickerHashes(sticker);
  if (!hashes.length || !stickerActions) return null;
  for (const [stored, bound] of Object.entries(stickerActions)) {
    const action = normalizeStickerAction(stored);
    if (!ACTIONS.includes(action) || !bound) continue;
    const boundHashes = [bound.fileSha256, bound.fileEncSha256].filter(Boolean);
    if (boundHashes.some((h) => hashes.includes(h))) return action;
  }
  return null;
}

function participantIds(p) {
  if (!p) return [];
  return [p.id, p.lid, p.userJid, p.phoneNumber, p.pn].filter(Boolean);
}

function sameUser(a, b) {
  if (!a || !b) return false;
  const user = (jid) => String(jid).split(':')[0].split('@')[0];
  return String(a) === String(b) || user(a) === user(b);
}

function findParticipant(participants, jid) {
  return (participants || []).find((p) => participantIds(p).some((id) => sameUser(id, jid))) || null;
}

// Prefer the phone JID for mentions/actions; never dress LID digits up
// as a phone number.
function phoneJid(participant, fallback) {
  const candidates = participantIds(participant);
  const phone = candidates.find((id) => /@(s\.whatsapp\.net|c\.us)$/.test(String(id)));
  if (phone) return `${String(phone).split(':')[0].split('@')[0]}@s.whatsapp.net`;
  return fallback || candidates[0] || null;
}

const seen = new Map();
function alreadyHandled(key) {
  if (!key) return false;
  const now = Date.now();
  for (const [k, ts] of seen) if (now - ts > 10 * 60 * 1000) seen.delete(k);
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

// Runs one matched trigger. Returns true when the sticker was consumed
// (caller should stop dispatch), false when it was not a trigger for
// this sender (caller continues normal handling, e.g. antisticker).
async function handleStickerAction({
  sock,
  msg,
  from,
  content,
  groupMetadata,
  senderIsAdmin,
  database,
  send,
  isBotAdmin,
  isOwnerJid,
}) {
  const sticker = content?.stickerMessage || content?.lottieStickerMessage?.message?.stickerMessage;
  if (!sticker || !from?.endsWith('@g.us')) return false;

  let settings;
  try {
    settings = database.getGroupSettings(from) || {};
  } catch (_) {
    return false;
  }
  const action = matchStickerAction(settings.stickerActions, sticker);
  if (!action) return false;
  // Only admins/owner fire triggers; anyone else's sticker falls
  // through to antisticker and the normal gates.
  if (!senderIsAdmin) return false;
  if (alreadyHandled(`${from}:${msg?.key?.id || ''}`)) return true;

  const reply = (text, mentions) =>
    send(sock, from, mentions?.length ? { text, mentions } : { text }, { quoted: msg });

  const participants = groupMetadata?.participants || [];
  const ctx = sticker.contextInfo || {};
  const quotedAuthor = ctx.participant || null;

  try {
    if (TOGGLE_ACTIONS[action]) {
      const key = TOGGLE_ACTIONS[action];
      const next = settings[key] !== true;
      database.updateGroupSettings(from, { [key]: next });
      await reply(`${next ? '✅' : '🛑'} *${action}* ${next ? 'ON' : 'OFF'}.`);
      return true;
    }
    if (GROUP_ACTIONS.includes(action)) {
      const mentions = participants.map((p) => phoneJid(p)).filter(Boolean);
      if (action === 'tagall') {
        await reply(`📣 ${mentions.map((j) => `@${j.split('@')[0]}`).join(' ')}`, mentions);
      } else if (action === 'hidetag') {
        await reply('📣', mentions);
      } else if (action === 'staff') {
        const admins = participants.filter((p) => p.admin).map((p) => phoneJid(p)).filter(Boolean);
        await reply(`👑 ${admins.map((j) => `@${j.split('@')[0]}`).join(' ') || 'No admins.'}`, admins);
      } else if (action === 'getgroupdesc') {
        await reply(groupMetadata?.desc?.trim() || '📋 No group description.');
      } else if (action === 'grouplink' || action === 'revokelink') {
        if (!(await isBotAdmin())) await reply('❌ Make me admin first.');
        else {
          const code = action === 'revokelink'
            ? await sock.groupRevokeInvite(from) : await sock.groupInviteCode(from);
          await reply(`🔗 https://chat.whatsapp.com/${code}`);
        }
      } else { // acceptall / rejectall / listrequests
        if (typeof sock.groupRequestParticipantsList !== 'function') {
          await reply('❌ Join requests not supported here.');
        } else {
          const pending = (await sock.groupRequestParticipantsList(from)) || [];
          const jids = pending.map((r) => r.jid || r.id || r).filter((j) => typeof j === 'string');
          if (action === 'listrequests') {
            await reply(jids.length
              ? `📋 ${jids.map((j) => `@${j.split('@')[0]}`).join(' ')}` : '📋 No pending requests.', jids);
          } else if (!jids.length) await reply('📋 No pending requests.');
          else if (!(await isBotAdmin())) await reply('❌ Make me admin first.');
          else {
            await sock.groupRequestParticipantsUpdate(from, jids,
              action === 'acceptall' ? 'approve' : 'reject');
            await reply(`${action === 'acceptall' ? '✅' : '🚫'} *${jids.length}* request(s) ${action === 'acceptall' ? 'accepted' : 'rejected'}.`);
          }
        }
      }
      return true;
    }
  } catch (error) {
    await reply(`❌ ${action} failed: ${String(error?.message || error).slice(0, 120)}`);
    return true;
  }

  if (!quotedAuthor) {
    await reply(`⚠️ Reply to a member's message with that sticker to *${action}* them.`);
    return true;
  }

  const targetParticipant = findParticipant(participants, quotedAuthor);
  const target = phoneJid(targetParticipant, quotedAuthor);
  const tag = `@${String(target).split('@')[0]}`;
  const targetIsAdmin =
    targetParticipant?.admin === 'admin' || targetParticipant?.admin === 'superadmin';
  const botJids = [sock?.user?.id, sock?.user?.lid].filter(Boolean);
  const targetIsBot = botJids.some((id) => sameUser(id, target) || sameUser(id, quotedAuthor));
  const targetIsOwner = typeof isOwnerJid === 'function' && isOwnerJid([target, quotedAuthor]);

  if (targetIsBot) {
    await reply('🤖 Not on me bro.');
    return true;
  }
  if (['warn', 'kick', 'demote', 'mute'].includes(action) && (targetIsAdmin || targetIsOwner)) {
    await reply(`❌ Can't ${action} an admin.`, [target]);
    return true;
  }

  const needsBotAdmin = ['promote', 'demote', 'kick', 'add', 'approve', 'reject'].includes(action);
  if (needsBotAdmin && !(await isBotAdmin())) {
    await reply('❌ Make me admin first.');
    return true;
  }

  try {
    if (action === 'promote') {
      if (targetIsAdmin) await reply(`✅ ${tag} is already admin.`, [target]);
      else {
        await sock.groupParticipantsUpdate(from, [target], 'promote');
        await reply(`👑 ${tag} promoted to admin.`, [target]);
      }
    } else if (action === 'demote') {
      await sock.groupParticipantsUpdate(from, [target], 'demote');
      await reply(`⬇️ ${tag} demoted.`, [target]);
    } else if (action === 'kick') {
      await sock.groupParticipantsUpdate(from, [target], 'remove');
      await reply(`🚫 ${tag} removed.`, [target]);
    } else if (action === 'add') {
      if (targetParticipant) await reply(`✅ ${tag} is already in the group.`, [target]);
      else {
        await sock.groupParticipantsUpdate(from, [target], 'add');
        await reply(`➕ ${tag} added.`, [target]);
      }
    } else if (action === 'unmute') {
      database.unmuteUser(from, target);
      await reply(`🔊 ${tag} unmuted.`, [target]);
    } else if (action === 'resetwarn') {
      database.clearWarnings?.(from, target);
      await reply(`✅ ${tag} warnings cleared.`, [target]);
    } else if (action === 'approve' || action === 'reject') {
      await sock.groupRequestParticipantsUpdate(from, [target], action);
      await reply(`${action === 'approve' ? '✅' : '🚫'} ${tag} ${action === 'approve' ? 'approved' : 'rejected'}.`, [target]);
    } else if (action === 'mute') {
      database.muteUser(from, target);
      await reply(`🔇 ${tag} muted.`, [target]);
    } else if (action === 'warn') {
      const configured = Number(database.getBotSetting?.('maxWarnings'));
      const maxWarnings =
        Number.isInteger(configured) && configured >= 1 && configured <= 20 ? configured : 3;
      const count = Number(database.addWarning(from, target, 'Sticker warn')) || 0;
      await reply(`⚠️ ${tag}\nWarning: ${count}/${maxWarnings}`, [target]);
      if (count >= maxWarnings && (await isBotAdmin())) {
        await sock.groupParticipantsUpdate(from, [target], 'remove');
        database.clearWarnings?.(from, target);
      }
    }
  } catch (error) {
    await reply(`❌ ${action} failed: ${String(error?.message || error).slice(0, 120)}`);
  }
  return true;
}

module.exports = {
  ACTIONS,
  TARGET_ACTIONS,
  GROUP_ACTIONS,
  TOGGLE_ACTIONS,
  ACTION_ALIASES,
  normalizeStickerAction,
  hashToBase64,
  stickerHashes,
  matchStickerAction,
  handleStickerAction,
};
