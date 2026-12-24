// Keyed Chat List, Search, Filter Pills, Swipe Actions, Calls & Updates Tabs

import { api, postJson } from './api.js';
import { $, el, fmtChatTime, fmtTime, createAvatar, updateAvatar, toast } from './dom.js';
import { iconHtml } from './icons.js';
import { state } from './state.js';

let callbacks = {
  onOpenChat: () => {},
  onOpenStatus: () => {},
  onChatsUpdated: () => {},
};

export function initChatList(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindSearch();
  bindFilters();
}

/* ── Keyed DOM Reconciliation for Chat Rows (zero flicker / zero scroll jump) ── */
const rowCache = new Map(); // jid -> { wrap, item, av, nameEl, timeEl, previewEl, pinEl, unreadEl, data }

function buildChatRow(c) {
  const wrap = el('div', 'swipe-wrap');
  wrap.dataset.jid = c.jid;

  const leftAct = buildSwipeActions(c, 'left', wrap);
  const rightAct = buildSwipeActions(c, 'right', wrap);

  const item = el('div', 'chat-item');
  item.setAttribute('role', 'listitem');
  const av = createAvatar(c.jid, c.name || c.number);

  const col = el('div', 'chat-col');
  const row1 = el('div', 'chat-row1');
  const nameEl = el('span', 'chat-name');
  const timeEl = el('span', 'chat-time');
  row1.append(nameEl, timeEl);

  const row2 = el('div', 'chat-row2');
  const previewWrap = el('span', 'chat-preview-wrap');
  const tickEl = el('span', 'chat-tick');
  tickEl.hidden = true;
  const senderEl = el('span', 'chat-sender');
  senderEl.hidden = true;
  const mediaEl = el('span', 'chat-media-ico');
  mediaEl.hidden = true;
  const previewEl = el('span', 'chat-preview');
  previewWrap.append(tickEl, senderEl, mediaEl, previewEl);

  const badges = el('span', 'chat-badges');
  const muteEl = el('span', 'mute-ico');
  muteEl.innerHTML = iconHtml('muted');
  muteEl.hidden = true;
  const pinEl = el('span', 'pin-ico');
  pinEl.innerHTML = iconHtml('pin');
  const mentionEl = el('span', 'mention-ico', '@');
  mentionEl.hidden = true;
  const unreadEl = el('span', 'unread-pill');
  badges.append(muteEl, pinEl, mentionEl, unreadEl);
  row2.append(previewWrap, badges);

  col.append(row1, row2);
  item.append(av, col);

  const entry = {
    wrap, item, av, nameEl, timeEl, tickEl, senderEl, mediaEl, previewEl,
    muteEl, pinEl, mentionEl, unreadEl, leftAct, rightAct, data: c,
  };

  av.addEventListener('click', (ev) => {
    const cur = entry.data;
    if (!cur?.hasStatus) return;
    if (wrap.classList.contains('open-left') || wrap.classList.contains('open-right')) {
      ev.stopPropagation();
      closeSwipe(wrap);
      return;
    }
    ev.stopPropagation();
    callbacks.onOpenStatus({ sender: cur.jid, name: cur.name || cur.number });
  });

  item.addEventListener('click', () => {
    if (wrap.classList.contains('open-left') || wrap.classList.contains('open-right')) {
      closeSwipe(wrap);
      return;
    }
    const cur = entry.data;
    callbacks.onOpenChat(cur.jid, cur.name, cur.isGroup);
  });

  attachChatSwipe(wrap, item);
  wrap.append(leftAct, rightAct, item);
  patchChatRow(entry, c);
  return entry;
}

const INVISIBLE_NAME_RE = /[\s\u00A0\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u2800\u3000\u3164\uFEFF\uFFA0]+/g;

const MEDIA_PREFIX_RULES = [
  { re: /^①\s*(Opened|Photo|Video|Voice message|View once)(?::\s*)?/u, kind: 'viewonce', fallback: 'View once' },
  { re: /^◎\s*/u, kind: 'statusMention', fallback: '@ Status mention' },
  { re: /^📞\s*/u, kind: 'call', fallback: 'Voice call' },
  { re: /^🖼️\s*(Photo|Album)(?::\s*)?/u, kind: 'image', fallback: 'Photo' },
  { re: /^🎬\s*(Video note|Video)(?::\s*)?/u, kind: 'video', fallback: 'Video' },
  { re: /^🎵\s*Audio(?::\s*)?/u, kind: 'audio', fallback: 'Audio' },
  { re: /^🩹\s*Sticker(?::\s*)?/u, kind: 'sticker', fallback: 'Sticker' },
  { re: /^📄\s*Document(?::\s*)?/u, kind: 'document', fallback: 'Document' },
  { re: /^📍\s*(Live location|Location)(?::\s*)?/u, kind: 'location', fallback: 'Location' },
  { re: /^👤\s*(Contacts|Contact)(?::\s*)?/u, kind: 'contact', fallback: 'Contact' },
  { re: /^📊\s*(Poll vote|Poll)(?::\s*)?/u, kind: 'poll', fallback: 'Poll' },
];

const MEDIA_ICON_MAP = {
  viewonce: 'viewOnce',
  statusMention: 'mediaStatus',
  call: 'mediaCall',
  image: 'mediaPhoto',
  video: 'mediaVideo',
  audio: 'mediaAudio',
  ptt: 'mediaVoice',
  sticker: 'mediaSticker',
  document: 'mediaDoc',
  location: 'mediaLocation',
  contact: 'mediaContact',
  poll: 'mediaPoll',
  joinRequest: 'userPlus',
  suspended: 'block',
};

function formatPreviewForRow(c) {
  if (c.blocked) {
    return { text: c.preview || (c.isBusiness ? 'You blocked this business' : 'You blocked this person'), icon: '' };
  }
  if (c.suspended) {
    return { text: c.preview || 'This group is suspended', icon: MEDIA_ICON_MAP.suspended, italic: true };
  }
  let text = String(c.preview || '');
  let kind = c.lastMediaKind || null;
  if (!c.isReactionPreview && text) {
    for (const rule of MEDIA_PREFIX_RULES) {
      const m = rule.re.exec(text);
      if (m) {
        if (!kind) kind = rule.kind;
        const rest = text.slice(m[0].length).trim();
        text = rest || (kind === 'ptt' ? 'Voice message' : (m[1] || rule.fallback));
        break;
      }
    }
    if (!kind && !c.lastFromMe && /requested to join\.?$/i.test(text)) {
      kind = 'joinRequest';
    }
  }
  return { text, icon: kind ? (MEDIA_ICON_MAP[kind] || '') : '', italic: false };
}

function patchTick(tickEl, c) {
  const show = Boolean(!c.blocked && c.lastFromMe && !c.isReactionPreview && c.preview);
  tickEl.hidden = !show;
  if (!show) return;
  const st = c.lastStatus;
  let icon = 'tick1';
  let cls = 'chat-tick';
  if (st === 0) {
    icon = 'alert';
    cls = 'chat-tick err';
  } else if (st === 1) {
    icon = 'clock';
  } else if (st === 3) {
    icon = 'tick2';
  } else if (st === 4 || st === 5) {
    icon = 'tick2';
    cls = 'chat-tick read';
  }
  if (tickEl.className !== cls) tickEl.className = cls;
  if (tickEl.dataset.icon !== icon) {
    tickEl.dataset.icon = icon;
    tickEl.innerHTML = iconHtml(icon);
  }
}

function patchChatRow(entry, c) {
  entry.data = c;
  const active = c.jid === state.currentJid;
  const unread = Number(c.unread) || 0;

  entry.item.classList.toggle('active', active);
  entry.item.classList.toggle('has-unread', unread > 0);
  entry.item.classList.toggle('is-blocked', !!c.blocked);

  const rawName = String(c.name || '');
  const hasVisibleName = rawName.replace(INVISIBLE_NAME_RE, '').length > 0;
  const displayName = hasVisibleName ? rawName : (c.number || c.jid.split('@')[0]);
  updateAvatar(entry.av, c.jid, displayName);
  entry.av.classList.toggle('has-status', !!c.hasStatus);
  entry.av.classList.toggle('status-viewed', !!(c.hasStatus && c.statusViewed));
  if (c.hasStatus) {
    entry.av.setAttribute('role', 'button');
    entry.av.setAttribute('aria-label', `View ${displayName}'s status`);
    entry.av.title = `View ${displayName}'s status`;
  } else {
    entry.av.removeAttribute('role');
    entry.av.removeAttribute('aria-label');
    entry.av.removeAttribute('title');
  }
  if (entry.nameEl.textContent !== displayName) entry.nameEl.textContent = displayName;

  const tStr = fmtChatTime(c.lastTs);
  if (entry.timeEl.textContent !== tStr) entry.timeEl.textContent = tStr;

  patchTick(entry.tickEl, c);

  const prev = formatPreviewForRow(c);
  const showSender = Boolean(c.isGroup && !c.lastFromMe && !c.isReactionPreview && !c.blocked && !c.suspended && c.lastSender && prev.text);
  entry.senderEl.hidden = !showSender;
  if (showSender) {
    const senderTxt = `${c.lastSender}:`;
    if (entry.senderEl.textContent !== senderTxt) entry.senderEl.textContent = senderTxt;
  }
  if (prev.icon) {
    entry.mediaEl.hidden = false;
    entry.mediaEl.classList.toggle('is-missed-call', prev.icon === 'mediaCall' && /\b(missed|declined|unanswered)\b/i.test(prev.text));
    if (entry.mediaEl.dataset.icon !== prev.icon) {
      entry.mediaEl.dataset.icon = prev.icon;
      entry.mediaEl.innerHTML = iconHtml(prev.icon);
    }
  } else {
    entry.mediaEl.hidden = true;
    entry.mediaEl.classList.remove('is-missed-call');
  }
  entry.previewEl.classList.toggle('is-italic', !!prev.italic);
  if (entry.previewEl.textContent !== prev.text) entry.previewEl.textContent = prev.text;

  entry.muteEl.hidden = !c.muted;
  entry.pinEl.hidden = !c.pinned;
  entry.mentionEl.hidden = !(Number(c.unreadMentions) > 0 && unread > 0);
  entry.unreadEl.hidden = unread <= 0;
  if (unread > 0) {
    const label = unread > 99 ? '99+' : String(unread);
    if (entry.unreadEl.textContent !== label) entry.unreadEl.textContent = label;
  }

  // Keep swipe action button labels fresh
  const archBtn = entry.leftAct.querySelector('.archive');
  if (archBtn) archBtn.textContent = c.archived ? 'Unarchive' : 'Archive';
  const unrdBtn = entry.rightAct.querySelector('.unread');
  if (unrdBtn) unrdBtn.textContent = unread > 0 ? 'Read' : 'Unread';
  const pinBtn = entry.rightAct.querySelector('.pin');
  if (pinBtn) pinBtn.textContent = c.pinned ? 'Unpin' : 'Pin';
}

function buildSwipeActions(c, side, wrap) {
  const box = el('div', 'swipe-actions ' + side);
  const defs = side === 'left'
    ? [
        { cls: 'more', label: 'Open', run: () => { const cur = rowCache.get(c.jid)?.data || c; callbacks.onOpenChat(cur.jid, cur.name, cur.isGroup); } },
        { cls: 'archive', label: c.archived ? 'Unarchive' : 'Archive', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.archived ? 'unarchive' : 'archive'); } },
      ]
    : [
        { cls: 'unread', label: c.unread > 0 ? 'Read' : 'Unread', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.unread > 0 ? 'markRead' : 'markUnread'); } },
        { cls: 'pin', label: c.pinned ? 'Unpin' : 'Pin', run: () => { const cur = rowCache.get(c.jid)?.data || c; doChatAction(cur, cur.pinned ? 'unpin' : 'pin'); } },
      ];
  for (const d of defs) {
    const btn = el('button', 'swipe-btn ' + d.cls, d.label);
    btn.type = 'button';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeSwipe(wrap);
      d.run();
    });
    box.appendChild(btn);
  }
  return box;
}

function closeSwipe(wrap) {
  if (!wrap) return;
  wrap.classList.remove('open-left', 'open-right');
  const item = wrap.querySelector('.chat-item');
  if (item) item.style.transform = '';
}

async function doChatAction(c, action) {
  try {
    await postJson('/api/chat/action', { jid: c.jid, action });
    await loadChats(true);
  } catch (err) {
    toast(err.message || 'Action failed');
  }
}

function attachChatSwipe(wrap, item) {
  const OPEN = 148;
  const SNAP = 76;
  let x0 = null, y0 = null, dx = 0, locked = false, startOpen = 0;

  item.addEventListener('touchstart', (ev) => {
    const t = ev.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; locked = false;
    startOpen = wrap.classList.contains('open-left') ? -OPEN : wrap.classList.contains('open-right') ? OPEN : 0;
    item.style.transition = 'none';
    state.swiping = true;
  }, { passive: true });

  item.addEventListener('touchmove', (ev) => {
    if (x0 == null) return;
    const t = ev.touches[0];
    const mx = t.clientX - x0;
    const my = t.clientY - y0;
    if (!locked) {
      if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { x0 = null; return; }
      if (Math.abs(mx) > 12) locked = true; else return;
    }
    dx = mx;
    const pos = Math.max(-OPEN, Math.min(OPEN, startOpen + dx));
    item.style.transform = `translateX(${pos}px)`;
  }, { passive: true });

  const end = () => {
    state.swiping = false;
    if (x0 == null && !locked) {
      if (state.chatsDirty) renderChats();
      return;
    }
    const pos = startOpen + dx;
    x0 = null; locked = false;
    item.style.transition = '';
    wrap.classList.remove('open-left', 'open-right');
    if (Math.abs(dx) < 12) { closeSwipe(wrap); return; }
    if (pos <= -SNAP) { wrap.classList.add('open-left'); item.style.transform = `translateX(-${OPEN}px)`; }
    else if (pos >= SNAP) { wrap.classList.add('open-right'); item.style.transform = `translateX(${OPEN}px)`; }
    else item.style.transform = '';
    dx = 0;
    if (state.chatsDirty && !document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) {
      state.chatsDirty = false;
      renderChats();
    }
  };
  item.addEventListener('touchend', end);
  item.addEventListener('touchcancel', end);
}

/* ── Load & Render Chats ────────────────────────────────────────────────── */
let lastChatsSig = '';
let loadChatsInFlight = null;
let queuedChatsReload = false;
let queuedChatsForce = false;

export function applyLiveChatStatus(jid, msgId, nextStatus) {
  if (!jid || typeof nextStatus !== 'number' || !Array.isArray(state.chats)) return false;
  const c = state.chats.find((x) => x.jid === jid);
  if (!c || !c.lastFromMe || c.blocked) return false;
  if (msgId && c.lastMsgId && c.lastMsgId !== String(msgId)) return false;
  if (c.lastStatus != null && nextStatus !== 0 && nextStatus <= c.lastStatus) return false;
  c.lastStatus = nextStatus;
  lastChatsSig = '';
  if (!state.searchQuery.trim() && !state.swiping && !document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) {
    renderChats();
  }
  return true;
}

export async function loadChats(force = false) {
  if (loadChatsInFlight) {
    queuedChatsReload = true;
    if (force) queuedChatsForce = true;
    return loadChatsInFlight;
  }
  queuedChatsReload = false;
  queuedChatsForce = false;
  loadChatsInFlight = (async () => {
    try {
      const r = await api('/api/chats?limit=250');
      const next = r.chats || [];
      const sig = JSON.stringify(next) + '|' + String(r.unreadChats ?? '');
      const changed = sig !== lastChatsSig;
      state.chats = next;
      updateTotalUnreadBadge(typeof r.unreadChats === 'number' ? r.unreadChats : null);
      if (!changed && !force) return;
      lastChatsSig = sig;
      state.chatsDirty = true;
      if (state.searchQuery.trim()) return;
      if (state.swiping || document.querySelector('.swipe-wrap.open-left, .swipe-wrap.open-right')) return;
      state.chatsDirty = false;
      renderChats();
    } catch (_) {}
  })().finally(() => {
    loadChatsInFlight = null;
    if (queuedChatsReload) {
      const nextForce = queuedChatsForce;
      queuedChatsReload = false;
      queuedChatsForce = false;
      loadChats(nextForce);
    }
  });
  return loadChatsInFlight;
}

export async function triggerSync() {
  if (state.syncing) return;
  state.syncing = true;
  const btn = $('sync-btn');
  if (btn) btn.classList.add('spinning');
  renderChats();
  try {
    const r = await postJson('/api/sync', {});
    await loadChats(true);
    const g = Number(r.groupsSynced) || 0;
    const c = Number(r.contactsCount) || 0;
    const ch = Number(r.chatsCount) || state.chats.length;
    toast(`Synced ${ch} chats, ${g} groups & ${c} contacts`);
  } catch (err) {
    toast(err.message || 'Sync failed');
  } finally {
    state.syncing = false;
    if (btn && !state.syncInfo?.running) btn.classList.remove('spinning');
    renderChats();
  }
}

function buildSyncHint() {
  const card = el('div', 'sync-hint');
  const head = el('div', 'sync-hint-head');
  const busy = state.syncing || !!state.syncInfo?.running;
  head.appendChild(el('span', 'sync-hint-title', busy ? 'Syncing WhatsApp chats…' : 'Sync your WhatsApp chats'));
  const close = el('button', 'sync-hint-close');
  close.type = 'button';
  close.setAttribute('aria-label', 'Dismiss');
  close.innerHTML = iconHtml('close');
  close.addEventListener('click', () => {
    state.syncHintDismissed = true;
    renderChats();
  });
  head.appendChild(close);
  card.appendChild(head);

  const body = el(
    'div',
    '',
    busy
      ? 'Fetching your groups, saved contact names, and archived/pinned chats…'
      : 'Tap Sync now to pull your groups, saved contacts & archived chats. For full past 1-on-1 message previews & unread counts (like web.whatsapp.com), re-link your session once so your phone pushes initial chat history.'
  );
  card.appendChild(body);

  const actions = el('div', 'sync-hint-actions');
  const btn = el('button', 'sync-hint-btn', busy ? 'Syncing…' : 'Sync now');
  btn.type = 'button';
  btn.disabled = busy;
  btn.addEventListener('click', () => triggerSync());
  actions.appendChild(btn);
  card.appendChild(actions);
  return card;
}

function updateTotalUnreadBadge(serverTotal = null) {
  const localTotal = state.chats.filter((c) => !c.archived && (c.unread || 0) > 0).length;
  const total = typeof serverTotal === 'number' && serverTotal >= localTotal ? serverTotal : localTotal;
  const badge = $('chats-badge');
  if (badge) {
    badge.hidden = total <= 0;
    if (total > 0) badge.textContent = total > 99 ? '99+' : String(total);
  }
  const unreadChip = document.querySelector('#filter-chips .chip[data-filter="unread"]');
  if (unreadChip) {
    unreadChip.textContent = total > 0 ? `Unread ${total}` : 'Unread';
  }
}

export function highlightActiveChat() {
  for (const [jid, entry] of rowCache) {
    entry.item.classList.toggle('active', jid === state.currentJid);
  }
}

export function renderChats() {
  const list = $('chat-list');
  if (!list) return;

  // If user is currently searching, defer to search renderer
  if (state.searchQuery.trim()) return;

  const archived = state.chats.filter((c) => c.archived);
  let active = state.chats.filter((c) => !c.archived);

  if (state.chatFilter === 'unread') active = active.filter((c) => (c.unread || 0) > 0);
  else if (state.chatFilter === 'favorites') active = active.filter((c) => !!c.favorite);
  else if (state.chatFilter === 'groups') active = active.filter((c) => c.isGroup);

  if (state.showArchived && !archived.length) state.showArchived = false;

  const desiredNodes = [];

  if (state.showArchived) {
    const back = el('div', 'archive-row');
    const ic = el('span', 'archive-ico');
    ic.innerHTML = iconHtml('back');
    back.append(ic, el('span', 'archive-label', 'Archived'));
    back.addEventListener('click', () => { state.showArchived = false; renderChats(); });
    desiredNodes.push(back);
  } else if (archived.length && state.chatFilter === 'all') {
    const archRow = el('div', 'archive-row');
    const ic = el('span', 'archive-ico');
    ic.innerHTML = iconHtml('archive');
    archRow.append(ic, el('span', 'archive-label', 'Archived'));
    // Official WhatsApp Web counts archived CHATS with unread messages (not sum of messages).
    const unreadChats = archived.filter((c) => (c.unread || 0) > 0).length;
    if (unreadChats > 0) archRow.appendChild(el('span', 'archive-count', String(unreadChats)));
    archRow.addEventListener('click', () => { state.showArchived = true; renderChats(); });
    desiredNodes.push(archRow);
  }

  const shown = state.showArchived ? archived : active;
  if (!shown.length) {
    const msg = state.showArchived
      ? 'No archived chats'
      : state.chatFilter === 'unread'
        ? 'No unread chats'
        : state.chatFilter === 'favorites'
          ? 'No favorite chats yet'
          : state.chatFilter === 'groups'
            ? 'No group chats yet'
            : 'No conversations yet. Messages appear here as WhatsApp syncs.';
    desiredNodes.push(el('div', 'list-empty', msg));
  } else {
    for (const c of shown) {
      let entry = rowCache.get(c.jid);
      if (!entry) {
        entry = buildChatRow(c);
        rowCache.set(c.jid, entry);
      } else {
        patchChatRow(entry, c);
      }
      desiredNodes.push(entry.wrap);
    }
  }

  if (state.chats.length <= 2 && state.connected && !state.syncHintDismissed && state.chatFilter === 'all' && !state.showArchived) {
    desiredNodes.push(buildSyncHint());
  }

  // Reconcile DOM nodes in-place without destroying unchanged keyed rows
  reconcileChildren(list, desiredNodes);

  // Prune stale cache entries not in state.chats
  const validJids = new Set(state.chats.map((c) => c.jid));
  for (const jid of rowCache.keys()) {
    if (!validJids.has(jid)) rowCache.delete(jid);
  }
  callbacks.onChatsUpdated?.();
}

function reconcileChildren(container, desired) {
  const desiredSet = new Set(desired);
  // Remove obsolete nodes first
  for (const child of Array.from(container.children)) {
    if (!desiredSet.has(child)) child.remove();
  }
  // Insert / move nodes into exact order without re-inserting already-positioned nodes
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const current = container.children[i];
    if (current !== node) {
      container.insertBefore(node, current || null);
    }
  }
}

/* ── Search & Filters ───────────────────────────────────────────────────── */
function bindFilters() {
  const chips = $('filter-chips');
  if (!chips) return;
  chips.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.chip');
    if (!btn) return;
    state.chatFilter = btn.dataset.filter || 'all';
    state.showArchived = false;
    chips.querySelectorAll('.chip').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderChats();
  });
}

let searchTimer = null;
function bindSearch() {
  const input = $('search');
  const clearBtn = $('search-clear');
  if (!input) return;

  input.addEventListener('input', () => {
    const q = input.value;
    state.searchQuery = q;
    if (clearBtn) clearBtn.hidden = !q;
    clearTimeout(searchTimer);
    if (!q.trim()) {
      renderChats();
      return;
    }
    renderLocalSearchPreview(q.trim());
    searchTimer = setTimeout(() => runGlobalSearch(q.trim()), 240);
  });

  clearBtn?.addEventListener('click', () => {
    input.value = '';
    state.searchQuery = '';
    clearBtn.hidden = true;
    renderChats();
    input.focus();
  });
}

function renderLocalSearchPreview(q) {
  const list = $('chat-list');
  const ql = q.toLowerCase();
  const matchingChats = state.chats.filter((c) =>
    (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(ql)
  );
  list.textContent = '';
  if (matchingChats.length) {
    list.appendChild(el('div', 'list-section-head', 'Chats'));
    for (const c of matchingChats.slice(0, 15)) {
      let entry = rowCache.get(c.jid);
      if (!entry) { entry = buildChatRow(c); rowCache.set(c.jid, entry); }
      else patchChatRow(entry, c);
      list.appendChild(entry.wrap);
    }
  }
}

async function runGlobalSearch(q) {
  try {
    const r = await api('/api/search?q=' + encodeURIComponent(q) + '&limit=50');
    if (state.searchQuery.trim() !== q) return;
    const list = $('chat-list');
    renderLocalSearchPreview(q);
    const results = r.results || [];
    list.appendChild(el('div', 'list-section-head', `Messages (${results.length})`));
    if (!results.length) {
      list.appendChild(el('div', 'list-empty', `No messages matching “${q}”`));
      return;
    }
    for (const hit of results) {
      const row = el('div', 'chat-item');
      const av = createAvatar(hit.chatJid, hit.chatName || hit.chatJid.split('@')[0]);
      const col = el('div', 'chat-col');
      const r1 = el('div', 'chat-row1');
      r1.append(el('span', 'chat-name', hit.chatName || hit.chatJid.split('@')[0]), el('span', 'chat-time', fmtChatTime(hit.ts)));
      const r2 = el('div', 'chat-row2');
      r2.appendChild(el('span', 'chat-preview', hit.text || ''));
      col.append(r1, r2);
      row.append(av, col);
      row.addEventListener('click', () => {
        callbacks.onOpenChat(hit.chatJid, hit.chatName, hit.chatJid.endsWith('@g.us'), hit.msgId);
      });
      list.appendChild(row);
    }
  } catch (_) {}
}

/* ── Updates Tab (24h Statuses & Channels) ──────────────────────────────── */
export async function loadUpdates() {
  try {
    const r = await api('/api/updates');
    state.updates = r;
    const unreadStatuses = (r.statuses || []).reduce((n, s) => n + (s.unread || 0), 0);
    const badge = $('updates-badge');
    if (badge) {
      badge.hidden = unreadStatuses <= 0;
      if (unreadStatuses > 0) badge.textContent = unreadStatuses > 99 ? '99+' : String(unreadStatuses);
    }
    if (state.tab === 'updates') renderUpdates();
  } catch (_) {}
}

export function renderUpdates() {
  const box = $('updates-list');
  if (!box) return;
  box.textContent = '';
  const data = state.updates;
  if (!data) {
    box.appendChild(el('div', 'list-empty', 'Loading updates…'));
    return;
  }

  box.appendChild(el('div', 'list-section-head', 'Status'));
  const statuses = data.statuses || [];
  if (!statuses.length) {
    box.appendChild(el('div', 'list-empty', 'No recent status updates in the last 24 hours.'));
  } else {
    const strip = el('div', 'status-strip');
    for (const s of statuses) {
      const btn = el('button', 'status-item' + (s.unread > 0 ? ' unread' : ''));
      btn.type = 'button';
      const ring = el('span', 'status-ring');
      ring.appendChild(createAvatar(s.sender, s.name || s.sender.split('@')[0]));
      btn.append(ring, el('span', 'status-name', s.name || s.sender.split('@')[0]));
      btn.addEventListener('click', () => callbacks.onOpenStatus(s));
      strip.appendChild(btn);
    }
    box.appendChild(strip);
  }

  box.appendChild(el('div', 'list-section-head', 'Channels'));
  const channels = data.channels || [];
  if (!channels.length) {
    box.appendChild(el('div', 'list-empty', 'No WhatsApp channels seen yet.'));
  } else {
    for (const ch of channels) {
      const row = el('div', 'chat-item' + (ch.jid === state.currentJid ? ' active' : ''));
      const av = createAvatar(ch.jid, ch.name || ch.jid.split('@')[0]);
      const col = el('div', 'chat-col');
      const r1 = el('div', 'chat-row1');
      r1.append(el('span', 'chat-name', ch.name || ch.jid.split('@')[0]), el('span', 'chat-time', fmtChatTime(ch.lastTs)));
      const r2 = el('div', 'chat-row2');
      r2.appendChild(el('span', 'chat-preview', ch.preview || ''));
      col.append(r1, r2);
      row.append(av, col);
      row.addEventListener('click', () => callbacks.onOpenChat(ch.jid, ch.name, false));
      box.appendChild(row);
    }
  }
}

/* ── Calls Tab ──────────────────────────────────────────────────────────── */
export async function loadCalls() {
  try {
    const r = await api('/api/calls');
    state.calls = r.calls || [];
    if (state.tab === 'calls') renderCalls();
  } catch (_) {}
}

export function renderCalls() {
  const box = $('calls-list');
  if (!box) return;
  box.textContent = '';
  if (!state.calls.length) {
    box.appendChild(el('div', 'list-empty', 'No recent calls recorded.'));
    return;
  }
  box.appendChild(el('div', 'list-section-head', 'Recent'));
  for (const c of state.calls) {
    const row = el('div', 'call-row');
    const av = createAvatar(c.jid, c.name || c.number);
    if (c.hasStatus && !c.isGroup) {
      av.classList.add('has-status');
      if (c.statusViewed) av.classList.add('status-viewed');
      av.title = `View ${c.name || c.number}'s status`;
      av.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacks.onOpenStatus({ sender: c.jid, name: c.name || c.number });
      });
    }
    row.appendChild(av);
    const meta = el('div', 'call-meta');
    const missed = c.outcome === 'missed' || c.outcome === 'no answer' || c.outcome === 'declined';
    meta.appendChild(el('div', 'call-name' + (missed && c.direction !== 'outgoing' ? ' missed' : ''), c.name || c.number));
    const dirLabel = c.direction === 'outgoing' ? '↗ Outgoing' : '↙ Incoming';
    const kindLabel = c.isVideo ? 'video' : 'voice';
    meta.appendChild(el('div', 'call-sub' + (missed ? ' missed' : ''), `${dirLabel} ${kindLabel} · ${c.outcome}`));
    const right = el('div', 'call-right');
    const typeIco = el('span', 'call-type-ico' + (missed ? ' missed' : ''));
    typeIco.innerHTML = iconHtml(c.isVideo ? 'mediaVideo' : 'mediaCall');
    right.append(el('div', 'call-time', fmtChatTime(c.ts) || fmtTime(c.ts)), typeIco);
    row.append(meta, right);
    row.addEventListener('click', () => callbacks.onOpenChat(c.jid, c.name, !!c.isGroup));
    box.appendChild(row);
  }
}
