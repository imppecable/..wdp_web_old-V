// Keyed Message Thread, Stable Scroll Anchoring, Voice Player, Lightbox, Polls & Gestures

import { api, postJson } from './api.js';
import { $, el, fmtTime, fmtLastSeen, fmtDuration, fmtBytes, dayLabel, senderColor, createAvatar, toast, isInteractiveTarget } from './dom.js';
import { iconHtml } from './icons.js';
import { state, MY_EDIT_MS, MY_DELETE_MS, MEDIA_LABELS, saveLocalSet } from './state.js';

let callbacks = {
  onReply: () => {},
  onEdit: () => {},
  onForward: () => {},
  onInfo: () => {},
  onComposerUpdate: () => {},
  onOpenChat: () => {},
  onOpenStatus: () => {},
  onMessagesChanged: () => {},
  onToggleBlock: () => {},
};

// Keyed DOM cache for the active conversation — zero media flicker on updates!
const rowNodes = new Map(); // key -> { row, sig, mediaKey }
let activeAudio = null; // ensures only one voice note plays at once
let unreadBelowCount = 0;

export function initMessages(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindScrollBehavior();
  bindInChatSearch();
  bindLightbox();
  bindAdminsModal();
  bindJoinRequestsModal();
  bindPinnedBanner();
  bindSelectBar();
  bindReactionsModal();
  bindGlobalDismiss();
}

function bindPinnedBanner() {
  const bar = $('pinned-msg-bar');
  const unpinBtn = $('pinned-msg-unpin');
  if (!bar) return;
  const go = () => {
    if (state.pinnedMessage?.msgId) jumpToMessage(state.pinnedMessage.msgId);
  };
  bar.addEventListener('click', (ev) => {
    if (unpinBtn && unpinBtn.contains(ev.target)) return;
    go();
  });
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); }
  });
  unpinBtn?.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    const pm = state.pinnedMessage;
    if (!pm?.msgId || !state.currentJid) return;
    try {
      await postJson('/api/pin', { jid: state.currentJid, msgId: pm.msgId, pin: false });
      state.pinnedMessage = null;
      renderPinnedBanner();
      toast('Message unpinned');
    } catch (err) {
      toast(err?.message || 'Could not unpin message');
    }
  });
}

function updateSelectBarUI() {
  const n = state.selectedMsgIds.size;
  const countEl = $('select-count');
  if (countEl) countEl.textContent = `${n} selected`;
  for (const id of ['select-star', 'select-fwd', 'select-del']) {
    const b = $(id);
    if (b) b.disabled = n === 0;
  }
}

export function setSelectMode(on) {
  state.selectMode = !!on;
  state.selectedMsgIds.clear();
  const box = $('messages');
  if (box) {
    box.classList.toggle('select-mode', state.selectMode);
    box.querySelectorAll('.msg-row.selected').forEach((r) => r.classList.remove('selected'));
  }
  updateSelectBarUI();
  callbacks.onComposerUpdate();
}

function toggleMessageSelected(id, rowEl) {
  if (!id) return;
  const key = String(id);
  if (state.selectedMsgIds.has(key)) {
    state.selectedMsgIds.delete(key);
    rowEl?.classList.remove('selected');
  } else {
    state.selectedMsgIds.add(key);
    rowEl?.classList.add('selected');
  }
  updateSelectBarUI();
}

function findCurrentMsgById(id) {
  const k = String(id);
  return state.memory.find((m) => String(m.id) === k) || state.history.find((m) => String(m.id) === k) || null;
}

function bindSelectBar() {
  $('select-cancel')?.addEventListener('click', () => setSelectMode(false));

  $('select-star')?.addEventListener('click', async () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length || !state.currentJid) return;
    let ok = 0;
    for (const id of ids) {
      try {
        await postJson('/api/star', { jid: state.currentJid, msgId: id, star: true });
        ok++;
      } catch (_) {}
    }
    setSelectMode(false);
    toast(ok ? `Starred ${ok} message${ok === 1 ? '' : 's'}` : 'Could not star selected messages');
  });

  $('select-fwd')?.addEventListener('click', () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length) return;
    const first = findCurrentMsgById(ids[0]);
    setSelectMode(false);
    if (first) callbacks.onForward(first);
  });

  $('select-del')?.addEventListener('click', async () => {
    const ids = [...state.selectedMsgIds];
    if (!ids.length || !state.currentJid) return;
    if (!confirm(`Delete ${ids.length} selected message${ids.length === 1 ? '' : 's'}?`)) return;
    let ok = 0;
    for (const id of ids) {
      const m = findCurrentMsgById(id);
      const canEvery = !!(m?.fromMe && (Date.now() - (m.ts || 0)) < MY_DELETE_MS);
      try {
        await postJson('/api/delete', { jid: state.currentJid, msgId: id, everyone: canEvery });
        ok++;
      } catch (_) {}
    }
    setSelectMode(false);
    if (ok) {
      toast(`Deleted ${ok} message${ok === 1 ? '' : 's'}`);
      loadMessages(true);
    } else {
      toast('Could not delete selected messages');
    }
  });
}

export function resetThreadDom() {
  rowNodes.clear();
  unreadBelowCount = 0;
  queuedReload = false;
  queuedReloadForce = false;
  lastMemorySig = '';
  stopActiveAudio();
  closeMenus();
  const box = $('messages');
  if (box) box.textContent = '';
  const btn = $('scroll-bottom-btn');
  if (btn) btn.hidden = true;
  const badge = $('scroll-bottom-badge');
  if (badge) badge.hidden = true;
  setHistoryStatus('');
}

function stopActiveAudio() {
  if (activeAudio) {
    try { activeAudio.pause(); } catch (_) {}
    activeAudio = null;
  }
}

export function combinedMessages() {
  const seen = new Set();
  const out = [];
  for (const m of [...state.history, ...state.memory]) {
    if (m.id && seen.has(m.id)) continue;
    if (m.id) seen.add(m.id);
    out.push(m);
  }
  return out;
}

function pendingRows(all) {
  const now = Date.now();
  state.pending = state.pending.filter((p) =>
    now - p.ts < 30000 &&
    !(p.jid === state.currentJid && all.some((m) => m.fromMe && m.text === p.text && m.ts >= p.ts - 15000))
  );
  return state.pending.filter((p) => p.jid === state.currentJid);
}

/* ── Load Messages & Older History ──────────────────────────────────────── */
let lastMemorySig = '';
let queuedReload = false;
let queuedReloadForce = false;
const liveStatuses = new Map(); // msgId -> highest status seen via SSE (overlays stale in-flight fetches)

export function applyLiveStatusUpdate(jid, msgId, nextStatus) {
  if (!msgId || typeof nextStatus !== 'number') return false;
  const id = String(msgId);
  const prevCached = liveStatuses.get(id);
  if (prevCached == null || (nextStatus === 0 && prevCached !== 0) || nextStatus > prevCached) {
    liveStatuses.set(id, nextStatus);
    if (liveStatuses.size > 300) {
      liveStatuses.delete(liveStatuses.keys().next().value);
    }
  }
  if (!state.currentJid) return false;
  let patched = false;
  for (const list of [state.memory, state.history]) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      if (!m || m.id !== id || !m.fromMe) continue;
      if (m.status == null || (nextStatus === 0 && m.status !== 0) || nextStatus > m.status) {
        m.status = nextStatus;
        patched = true;
      }
    }
  }
  if (patched) {
    lastMemorySig = '';
    renderMessages(false);
  }
  return patched;
}

export async function loadMessages(force = false) {
  if (!state.currentJid) return;
  if (state.loadingJid === state.currentJid) {
    // Never drop an SSE receipt/message refresh that arrives while a fetch is in flight;
    // run one trailing refresh as soon as the current request completes.
    queuedReload = true;
    if (force) queuedReloadForce = true;
    return;
  }
  const jid = state.currentJid;
  state.loadingJid = jid;
  queuedReload = false;
  queuedReloadForce = false;
  try {
    const r = await api(`/api/messages?jid=${encodeURIComponent(jid)}&limit=200`);
    if (jid !== state.currentJid) return;

    const msgs = r.messages || [];
    for (const m of msgs) {
      if (!m || !m.fromMe || !m.id) continue;
      const liveSt = liveStatuses.get(m.id);
      if (typeof liveSt === 'number' && (m.status == null || liveSt > m.status)) {
        m.status = liveSt;
      }
    }
    const blocked = !!r.blocked;
    const isBusiness = !!r.isBusiness;
    const suspended = !!r.suspended;
    const groupAnnounce = !!r.groupAccess?.announce;
    const groupAmAdmin = !!r.groupAccess?.amAdmin;
    const groupParticipantsPreview = String(r.groupAccess?.participantsPreview || '');
    const pinnedMessage = r.pinnedMessage && r.pinnedMessage.msgId ? r.pinnedMessage : null;
    const pendingRequestsCount = Number(r.pendingRequestsCount) || 0;
    const sig = `${jid}|${blocked ? 1 : 0}|${isBusiness ? 1 : 0}|${suspended ? 1 : 0}|${groupAmAdmin ? 1 : 0}|${pinnedMessage?.msgId || ''}|` + JSON.stringify(msgs);
    const unchanged = !force && sig === lastMemorySig && !state.pending.length;
    lastMemorySig = sig;
    state.memory = msgs;
    state.currentBlocked = blocked;
    state.currentIsBusiness = isBusiness;
    state.currentSuspended = suspended;
    state.groupAnnounce = groupAnnounce;
    state.groupAmAdmin = groupAmAdmin;
    state.groupParticipantsPreview = groupParticipantsPreview;
    state.pinnedMessage = pinnedMessage;
    state.pendingRequestsCount = pendingRequestsCount;
    if (r.channelInfo?.name && state.readOnly) {
      state.currentName = r.channelInfo.name;
      const titleEl = $('chat-title');
      if (titleEl) titleEl.textContent = state.currentName;
    }
    if (!state.history.length) state.hasMore = !!r.hasMore;
    if (r.groupAccess) state.groupCanSend = r.groupAccess.canSend !== false;
    state.presence = r.presence || null;
    state.lastSeen = r.lastSeen || null;

    renderPresence();
    renderPinnedBanner();
    renderJoinRequestsBanner();
    callbacks.onComposerUpdate();
    callbacks.onBlockSync?.(jid, blocked);
    if (!unchanged) renderMessages(true);
  } catch (_) {} finally {
    if (state.loadingJid === jid) state.loadingJid = null;
    if (queuedReload && state.currentJid === jid) {
      const nextForce = queuedReloadForce;
      queuedReload = false;
      queuedReloadForce = false;
      loadMessages(nextForce);
    }
  }
}

export function renderPresence() {
  const pc = $('chat-presence');
  if (!pc) return;
  let text = '';
  let cls = 'head-sub';
  if (state.currentBlocked) {
    text = state.currentJid && state.currentJid.endsWith('@s.whatsapp.net')
      ? '+' + state.currentJid.split('@')[0]
      : '';
  } else if (state.presence === 'composing') {
    text = 'typing…';
    cls = 'head-sub typing';
  } else if (state.presence === 'recording') {
    text = 'recording audio…';
    cls = 'head-sub typing';
  } else if (state.presence === 'available') {
    text = 'online';
    cls = 'head-sub online';
  } else if (state.lastSeen) {
    text = 'last seen ' + fmtLastSeen(state.lastSeen);
  } else if (state.currentJid && state.currentJid.endsWith('@s.whatsapp.net')) {
    text = '+' + state.currentJid.split('@')[0];
  } else if (state.currentIsGroup) {
    if (state.currentSuspended) text = 'This group is suspended';
    else if (state.groupAnnounce) text = 'only admins can send messages';
    else text = state.groupParticipantsPreview || 'Group conversation';
  } else if (state.readOnly) {
    text = 'WhatsApp Channel';
  }
  if (pc.textContent !== text) pc.textContent = text;
  if (pc.className !== cls) pc.className = cls;
}

export function renderPinnedBanner() {
  const bar = $('pinned-msg-bar');
  const senderEl = $('pinned-msg-sender');
  const txt = $('pinned-msg-text');
  if (!bar || !txt) return;
  const pm = state.pinnedMessage;
  const show = !!(pm && pm.msgId);
  bar.hidden = !show;
  if (!show) return;
  const senderLabel = (state.currentIsGroup && pm.sender) ? `${pm.sender}: ` : '';
  if (senderEl) {
    senderEl.hidden = !senderLabel;
    if (senderEl.textContent !== senderLabel) senderEl.textContent = senderLabel;
  }
  const bodyText = pm.text || 'Pinned message';
  if (txt.textContent !== bodyText) txt.textContent = bodyText;
}

export function renderJoinRequestsBanner() {
  const bar = $('join-requests-bar');
  const txt = $('jr-count-text');
  if (!bar || !txt) return;
  const n = state.pendingRequestsCount || 0;
  const show = state.currentIsGroup && state.groupAmAdmin && !state.currentSuspended && n > 0 && !state.dismissedJoinBanners.has(state.currentJid);
  bar.hidden = !show;
  if (show) {
    txt.textContent = n === 1 ? '1 request to join. ' : `${n} requests to join. `;
  }
}

export function setHistoryStatus(text, isError = false) {
  const pill = $('history-pill');
  if (!pill) return;
  pill.hidden = !text;
  pill.classList.toggle('err', !!isError);
  const span = pill.querySelector('span');
  if (span) span.textContent = text || '';
}

export function loadOlder() {
  if (!state.currentJid || !state.hasMore) return Promise.resolve(false);
  if (state.olderPromise) return state.olderPromise;

  const jid = state.currentJid;
  const gen = state.historyGen;
  const all = combinedMessages();
  const oldest = all[0];
  if (!oldest || !oldest.ts) {
    state.hasMore = false;
    return Promise.resolve(false);
  }
  setHistoryStatus('Loading earlier messages…');
  state.olderPromise = (async () => {
    try {
      const url = `/api/messages?jid=${encodeURIComponent(jid)}&before=${oldest.ts}&beforeId=${encodeURIComponent(oldest.id || '')}&limit=100`;
      const r = await api(url);
      if (gen !== state.historyGen || jid !== state.currentJid) return false;
      const older = r.messages || [];
      state.history = [...older, ...state.history];
      state.hasMore = !!r.hasMore && older.length > 0;
      state.historyFailures = 0;
      setHistoryStatus('');
      if (older.length) renderMessages(false);
      return older.length > 0;
    } catch (_) {
      state.historyFailures++;
      setHistoryStatus('Could not load older messages', true);
      return false;
    } finally {
      state.olderPromise = null;
    }
  })();
  return state.olderPromise;
}

export async function autoLoadInitialHistory() {
  const gen = state.historyGen;
  // Pull up to 2 older pages silently if the initial store only had a few items
  let pages = 0;
  while (gen === state.historyGen && state.hasMore && combinedMessages().length < 60 && pages < 2) {
    const ok = await loadOlder();
    if (!ok) break;
    pages++;
  }
}

async function requestRemoteHistory(btn) {
  if (!state.currentJid || state.fetchingRemoteHistory) return;
  const jid = state.currentJid;
  state.fetchingRemoteHistory = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Requesting from phone…';
  }
  try {
    await postJson('/api/chat/fetch-history', { jid, count: 50 });
    toast('Requested older messages from your phone');
    setTimeout(() => {
      if (state.currentJid === jid) {
        state.hasMore = true;
        loadOlder().finally(() => {
          state.fetchingRemoteHistory = false;
          renderMessages(false);
        });
      } else {
        state.fetchingRemoteHistory = false;
      }
    }, 2500);
  } catch (err) {
    state.fetchingRemoteHistory = false;
    toast(err.message || 'Could not request older messages');
    renderMessages(false);
  }
}

/* ── Keyed Message Reconciliation ───────────────────────────────────────── */
function rowSignature(m, cont) {
  const isJoinReqSys = !!(m.system && /requested to join\.$/i.test(String(m.text || '').trim()));
  return JSON.stringify([
    m.id || '', m.text || '', m.status, m.edited, m.deleted, m.ts, m.sender || '', m.pushName || '',
    !!m.senderIsPush, m.senderPhone || '',
    m.memberLabel || '', m.avatarJid || '', m.mentionMap || null,
    m.reactions || null, m.poll || null, m.quoted?.id || '', m.quoted?.pushName || '',
    m.quoted?.mediaSeconds || 0, m.quoted?.mediaFileName || '',
    !!m.quoted?.viewOnce, cont, !!m.system, m.viewOnce || null,
    m.media?.kind || '', m.media?.size || 0, m.media?.pageCount || 0,
    !!m.forwarded, m.channel?.jid || '',
    m.statusMention ? [m.statusMention.posterLabel, m.statusMention.statusId, !!m.statusMention.thumbnail, !!m.statusMention.hasStatusMedia] : null,
    m.groupInvite ? [m.groupInvite.code, m.groupInvite.name, !!m.groupInvite.urlOnly, !!m.groupInvite.thumbnail] : null,
    isJoinReqSys && state.groupAmAdmin && !state.currentSuspended ? 1 : 0,
  ]);
}

export function renderMessages(scrollToBottomIfNear = true) {
  const box = $('messages');
  if (!box) return;

  const wasEmpty = box.children.length === 0;
  const distFromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
  const nearBottom = wasEmpty || distFromBottom < 100;
  const prevScrollHeight = box.scrollHeight;
  const prevScrollTop = box.scrollTop;

  const all = combinedMessages();
  const pending = pendingRows(all);
  const items = [...all, ...pending];

  // Build ordered list of desired DOM nodes using keyed caching
  const desired = [];
  let e2e = box.querySelector('.e2e-notice');
  if (!e2e) {
    e2e = el('div', 'e2e-notice', '🔒 Messages are end-to-end encrypted through your linked WhatsApp session.');
  }
  desired.push(e2e);

  if (!state.hasMore && items.length > 0 && state.connected && !state.readOnly) {
    let fetchWrap = box.querySelector('.fetch-history-wrap');
    if (!fetchWrap) {
      fetchWrap = el('div', 'fetch-history-wrap');
      const btn = el('button', 'fetch-history-btn', 'Load older messages from phone');
      btn.type = 'button';
      btn.addEventListener('click', () => requestRemoteHistory(btn));
      fetchWrap.appendChild(btn);
    }
    const fbtn = fetchWrap.querySelector('.fetch-history-btn');
    if (fbtn) {
      fbtn.disabled = state.fetchingRemoteHistory;
      fbtn.textContent = state.fetchingRemoteHistory ? 'Requesting from phone…' : 'Load older messages from phone';
    }
    desired.push(fetchWrap);
  }

  if (!items.length) {
    let empty = box.querySelector('.list-empty');
    if (!empty) empty = el('div', 'list-empty', 'No messages yet in this chat.');
    desired.push(empty);
  } else {
    let prev = null;
    let lastDay = null;
    const sepByDay = new Map();
    for (const node of box.querySelectorAll('.date-sep')) {
      sepByDay.set(node.dataset.day, node);
    }

    let appendedNew = 0;
    for (const m of items) {
      const day = m.ts ? new Date(m.ts).toDateString() : null;
      if (day && day !== lastDay) {
        let sep = sepByDay.get(day);
        if (!sep) {
          sep = el('div', 'date-sep', dayLabel(m.ts));
          sep.dataset.day = day;
        }
        desired.push(sep);
        lastDay = day;
      }

      const cont = !!prev && !m.pending && !prev.pending &&
        !m.system && !prev.system &&
        prev.fromMe === m.fromMe &&
        (m.fromMe || (!!m.sender && prev.sender === m.sender)) &&
        !prev.media && !m.media && !prev.poll && !m.poll && !prev.viewOnce && !m.viewOnce &&
        (!m.ts || !prev.ts || m.ts - prev.ts < 10 * 60 * 1000);

      const key = m.id || ('pending-' + m.ts + '-' + (m.text || '').slice(0, 16));
      const sig = rowSignature(m, cont);
      let cached = rowNodes.get(key);

      if (!cached) {
        const row = buildMessageRow(m, cont);
        cached = { row, sig, mediaKey: m.media ? `${m.media.kind}|${m.id}` : '' };
        rowNodes.set(key, cached);
        if (!wasEmpty && !m.fromMe && !m.history) appendedNew++;
      } else if (cached.sig !== sig) {
        // Patch in place if media didn't change (prevents audio/video/img reload!)
        const nextMediaKey = m.media ? `${m.media.kind}|${m.id}` : '';
        if (cached.mediaKey && cached.mediaKey === nextMediaKey && !m.deleted) {
          patchMessageRowMeta(cached.row, m, cont);
          cached.sig = sig;
        } else {
          const fresh = buildMessageRow(m, cont);
          cached.row.replaceWith(fresh);
          cached.row = fresh;
          cached.sig = sig;
          cached.mediaKey = nextMediaKey;
        }
      }
      desired.push(cached.row);
      prev = m;
    }

    if (appendedNew > 0 && !nearBottom) {
      unreadBelowCount += appendedNew;
      updateScrollBottomBtn();
    }
  }

  // WhatsApp parity: show centered "You blocked this person/business. Tap to unblock." pill at bottom of thread.
  if (state.currentBlocked && !state.currentIsGroup && !state.readOnly) {
    const label = state.currentIsBusiness
      ? 'You blocked this business. Tap to unblock.'
      : 'You blocked this person. Tap to unblock.';
    let blockedRow = box.querySelector('.blocked-sys-row');
    if (!blockedRow) {
      blockedRow = el('div', 'sys-row blocked-sys-row');
      const pill = el('button', 'sys-pill clickable', label);
      pill.type = 'button';
      pill.addEventListener('click', () => callbacks.onToggleBlock(false));
      blockedRow.appendChild(pill);
    } else {
      const pill = blockedRow.querySelector('.sys-pill');
      if (pill && pill.textContent !== label) pill.textContent = label;
    }
    desired.push(blockedRow);
  }

  // Reconcile children cleanly
  const desiredSet = new Set(desired);
  for (const child of Array.from(box.children)) {
    if (!desiredSet.has(child)) child.remove();
  }
  for (let i = 0; i < desired.length; i++) {
    const node = desired[i];
    const current = box.children[i];
    if (current !== node) box.insertBefore(node, current || null);
  }

  // Prune removed keys from cache
  const liveKeys = new Set(items.map((m) => m.id || ('pending-' + m.ts + '-' + (m.text || '').slice(0, 16))));
  for (const k of rowNodes.keys()) {
    if (!liveKeys.has(k)) rowNodes.delete(k);
  }

  // Stable scroll positioning — zero unexpected jumps
  if (wasEmpty || (scrollToBottomIfNear && nearBottom)) {
    box.scrollTop = box.scrollHeight;
    unreadBelowCount = 0;
  } else if (!scrollToBottomIfNear) {
    // Older history prepended: keep exact visual anchor
    const delta = box.scrollHeight - prevScrollHeight;
    if (delta > 0) box.scrollTop = prevScrollTop + delta;
  }
  updateScrollBottomBtn();
}

function patchMessageRowMeta(row, m, cont) {
  row.classList.toggle('cont', cont);
  const bubble = row.querySelector('.bubble');
  if (!bubble) return;

  // Update reactions
  const oldRx = bubble.querySelector('.rx-row');
  if (oldRx) oldRx.remove();
  if (m.reactions && m.reactions.length && !m.deleted) {
    const metaEl = bubble.querySelector('.msg-meta');
    bubble.insertBefore(renderReactions(m), metaEl || null);
  }

  // Update ticks & edited tag
  const metaEl = bubble.querySelector('.msg-meta');
  if (metaEl) {
    metaEl.replaceWith(renderMeta(m));
  }
}

/* ── Build a Single Message Bubble ──────────────────────────────────────── */
function buildMessageRow(m, cont) {
  // Group system events ("~ user left.", "X joined", "X requested to join.", etc.) render as compact
  // centered pills in the middle of the chat — matching WhatsApp.
  if (m.system && !m.deleted) {
    const sysRow = el('div', 'sys-row');
    if (m.id) sysRow.dataset.msgId = m.id;
    const pill = el('span', 'sys-pill');
    const txt = String(m.text || '');
    pill.appendChild(document.createTextNode(txt));
    if (state.currentIsGroup && state.groupAmAdmin && !state.currentSuspended && /requested to join\.$/i.test(txt.trim())) {
      pill.appendChild(document.createTextNode(' '));
      const revBtn = el('button', 'sys-inline-link', 'Review request');
      revBtn.type = 'button';
      revBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openJoinRequestsModal();
      });
      pill.appendChild(revBtn);
    }
    sysRow.appendChild(pill);
    return sysRow;
  }

  const hasRealSender = !!m.sender && !String(m.sender).endsWith('@g.us');
  const showGroupAvatar = !m.fromMe && state.currentIsGroup && hasRealSender;
  const showSenderHeader = !m.fromMe && state.currentIsGroup && !cont && (hasRealSender || !!m.pushName);
  const row = el(
    'div',
    `msg-row ${m.fromMe ? 'me' : 'them'}${cont ? ' cont' : ''}${showGroupAvatar ? ' has-group-av' : ''}${m.id && state.selectedMsgIds.has(String(m.id)) ? ' selected' : ''}`
  );
  if (m.id) row.dataset.msgId = m.id;

  // Multi-select checkbox (visible only when #messages.select-mode is active)
  if (m.id && !m.pending) {
    const chk = el('button', 'msg-select-chk');
    chk.type = 'button';
    chk.setAttribute('aria-label', 'Select message');
    chk.innerHTML = iconHtml('check');
    row.appendChild(chk);
    row.addEventListener('click', (ev) => {
      if (!state.selectMode) return;
      ev.preventDefault();
      ev.stopPropagation();
      toggleMessageSelected(m.id, row);
    }, true);
  }

  const isStandaloneSticker = !!(
    m.media && m.media.kind === 'sticker' && !m.viewOnce && !m.text && !m.quoted && !m.forwarded && !m.deleted
  );
  const bubble = el(
    'div',
    'bubble' +
      (m.deleted ? ' deleted' : '') +
      (m.notice ? ' notice-msg' : '') +
      (isStandaloneSticker ? ' sticker-bubble' : '')
  );
  attachSwipeReply(row, bubble, m);

  if (showSenderHeader) {
    const colorKey = (hasRealSender ? (m.avatarJid || m.sender) : m.pushName) || '';
    const color = senderColor(colorKey);
    const senderFallback = hasRealSender
      ? (String(m.sender).endsWith('@s.whatsapp.net') ? '+' + m.sender.split('@')[0] : m.sender.split('@')[0])
      : '';
    const rawLabel = m.pushName || senderFallback;
    const senderLabel = (m.senderIsPush && rawLabel && !rawLabel.startsWith('~') && !rawLabel.startsWith('+'))
      ? `~ ${rawLabel}`
      : rawLabel;
    if (senderLabel) {
      const senderRow = el('div', 'msg-sender-row');
      const senderEl = el('span', 'msg-sender', senderLabel);
      senderEl.style.color = color;
      senderRow.appendChild(senderEl);
      if (m.memberLabel) {
        const tagEl = el('span', 'msg-member-tag', m.memberLabel);
        tagEl.style.setProperty('--tag-color', color);
        senderRow.appendChild(tagEl);
      }
      if (m.senderPhone && !isStandaloneSticker) {
        senderRow.appendChild(el('span', 'msg-sender-phone', m.senderPhone));
      }
      bubble.appendChild(senderRow);
    }
  }

  if (m.forwarded && !m.deleted) {
    const fwdEl = el('div', 'msg-fwd');
    const fwdIco = el('span', 'msg-fwd-ico');
    fwdIco.innerHTML = iconHtml('forwardSmall');
    fwdEl.append(fwdIco, document.createTextNode('Forwarded'));
    bubble.appendChild(fwdEl);
  }

  if (m.quoted) {
    const q = el('div', 'quote-card');
    q.addEventListener('click', (ev) => { ev.stopPropagation(); jumpToMessage(m.quoted.id); });
    const baseQName = m.quoted.pushName || (m.quoted.sender || '').split('@')[0] || 'Message';
    const qNameLabel = m.quoted.statusReply ? `${baseQName} • Status` : baseQName;
    q.appendChild(el('div', 'quote-name', qNameLabel));
    const qText = el('div', 'quote-text');
    if (m.quoted.viewOnce) {
      const voIco = el('span', 'quote-vo-ico');
      voIco.innerHTML = iconHtml('viewOnce');
      qText.appendChild(voIco);
    } else if (m.quoted.mediaKind === 'audio' && !m.quoted.text) {
      const micIco = el('span', 'quote-media-ico');
      micIco.innerHTML = iconHtml('mediaVoice');
      qText.appendChild(micIco);
    } else if (m.quoted.mediaKind === 'document' && !m.quoted.text) {
      const docIco = el('span', 'quote-media-ico');
      docIco.innerHTML = iconHtml('mediaDoc');
      qText.appendChild(docIco);
    } else if (m.quoted.mediaKind === 'image' && !m.quoted.text) {
      const phIco = el('span', 'quote-media-ico');
      phIco.innerHTML = iconHtml('mediaPhoto');
      qText.appendChild(phIco);
    } else if (m.quoted.mediaKind === 'video' && !m.quoted.text) {
      const vdIco = el('span', 'quote-media-ico');
      vdIco.innerHTML = iconHtml('mediaVideo');
      qText.appendChild(vdIco);
    }
    const qBodyText = m.quoted.text
      || (m.quoted.mediaKind === 'audio' && m.quoted.mediaSeconds > 0 ? fmtDuration(m.quoted.mediaSeconds) : '')
      || (m.quoted.mediaKind === 'document' && m.quoted.mediaFileName ? m.quoted.mediaFileName : '')
      || MEDIA_LABELS[m.quoted.mediaKind]
      || (m.quoted.viewOnce ? 'View once' : '');
    qText.appendChild(document.createTextNode(qBodyText));
    q.appendChild(qText);
    bubble.appendChild(q);
  }

  if (m.poll) {
    bubble.appendChild(renderPoll(m));
  } else if (m.callLog && !m.deleted) {
    bubble.appendChild(renderCallLogCard(m));
  } else if (m.statusMention && !m.deleted) {
    bubble.appendChild(renderStatusMentionCard(m));
  } else if (m.groupInvite && !m.deleted) {
    bubble.appendChild(renderGroupInviteCard(m));
    if (!m.groupInvite.urlOnly && m.text) {
      bubble.appendChild(renderBodyText(m.text, m.mentionMap));
    }
  } else if (m.viewOnce && !m.deleted) {
    bubble.appendChild(renderViewOnce(m));
  } else if (m.media && m.media.kind === 'audio' && !m.deleted) {
    bubble.appendChild(renderVoicePlayer(m));
  } else if (m.media && !m.deleted) {
    if (isStandaloneSticker && !m.pending) {
      const stStage = el('div', 'sticker-stage');
      stStage.appendChild(renderMedia(m));
      const fwdBtn = el('button', 'sticker-fwd-btn');
      fwdBtn.type = 'button';
      fwdBtn.title = 'Forward sticker';
      fwdBtn.setAttribute('aria-label', 'Forward sticker');
      fwdBtn.innerHTML = iconHtml('forward');
      fwdBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacks.onForward(m);
      });
      stStage.appendChild(fwdBtn);
      bubble.appendChild(stStage);
    } else {
      bubble.appendChild(renderMedia(m));
    }
    if (m.text) bubble.appendChild(renderBodyText(m.text, m.mentionMap));
  } else {
    bubble.appendChild(renderBodyText(m.deleted ? 'This message was deleted' : (m.text || ''), m.deleted ? null : m.mentionMap));
  }

  bubble.appendChild(renderMeta(m));

  if (m.reactions && m.reactions.length && !m.deleted) {
    row.classList.add('has-reactions');
    bubble.appendChild(renderReactions(m));
  }

  if (m.groupInvite && m.groupInvite.code && !m.deleted) {
    const joinWrap = el('div', 'bubble-action-wrap');
    const joinBtn = el('button', 'bubble-action-btn', 'Join group');
    joinBtn.type = 'button';
    joinBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (joinBtn.disabled) return;
      joinBtn.disabled = true;
      joinBtn.textContent = 'Joining…';
      try {
        const res = await postJson('/api/group/join', { code: m.groupInvite.code });
        joinBtn.textContent = 'Joined';
        toast(`Joined ${res.name || m.groupInvite.name || 'group'}`);
        if (res.jid) {
          callbacks.onOpenChat(res.jid, res.name || m.groupInvite.name || 'Group', true);
        }
      } catch (err) {
        joinBtn.disabled = false;
        joinBtn.textContent = 'Join group';
        toast(err.message || 'Could not join group');
      }
    });
    joinWrap.appendChild(joinBtn);
    bubble.appendChild(joinWrap);
  } else if (m.channel && m.channel.jid && !m.deleted) {
    const chanWrap = el('div', 'bubble-action-wrap');
    const chanBtn = el('button', 'bubble-action-btn', 'View channel');
    chanBtn.type = 'button';
    chanBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacks.onOpenChat(m.channel.jid, m.channel.name || 'Channel', false);
    });
    chanWrap.appendChild(chanBtn);
    bubble.appendChild(chanWrap);
  }

  // Desktop subtle chevron menu trigger
  if (!m.pending) {
    const menuBtn = el('button', 'bubble-hover-btn');
    menuBtn.type = 'button';
    menuBtn.title = 'Message options';
    menuBtn.setAttribute('aria-label', 'Message options');
    menuBtn.innerHTML = iconHtml('chevronDown');
    menuBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openMessageContext(m, bubble);
    });
    bubble.appendChild(menuBtn);
  }

  attachLongPress(row, bubble, m);
  if (showGroupAvatar) {
    if (!cont) {
      const av = createAvatar(m.avatarJid || m.sender, m.pushName || m.sender.split('@')[0], 'xxs');
      av.classList.add('msg-group-av');
      row.appendChild(av);
    } else {
      const spacer = el('div', 'msg-av-spacer');
      spacer.setAttribute('aria-hidden', 'true');
      row.appendChild(spacer);
    }
  }
  row.appendChild(bubble);
  return row;
}

// XSS-safe WhatsApp rich-text renderer: clickable links, > blockquotes,
// ```code blocks```, `inline code`, *bold*, _italic_, ~strike~, and @mentions.
const INLINE_TOKEN_RE = /(https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+)|`([^`\n]+)`|(@\d{6,15})|(?<=^|[\s([{"'.,!?;:\-])(\*([^\s*](?:[^*\n]*[^\s*])?)\*|_([^\s_](?:[^_\n]*[^\s_])?)_|~([^\s~](?:[^~\n]*[^\s~])?)~)(?=$|[\s)\]}"'.,!?;:\-])/g;

function trimUrlTrailing(rawUrl) {
  let url = rawUrl;
  let trail = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if ('.,;:!?'.includes(last)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else if (last === ')' && (url.split('(').length - 1) < (url.split(')').length - 1)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else if (last === ']' && (url.split('[').length - 1) < (url.split(']').length - 1)) {
      trail = last + trail;
      url = url.slice(0, -1);
    } else {
      break;
    }
  }
  return { url, trail };
}

function appendInlineFormatted(parent, text, mentionMap = null, depth = 0) {
  if (!text) return;
  if (depth > 3) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const re = new RegExp(INLINE_TOKEN_RE.source, 'g');
  let lastIdx = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    if (match[1]) {
      const { url, trail } = trimUrlTrailing(match[1]);
      const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
      const a = document.createElement('a');
      a.className = 'msg-link';
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = url;
      a.addEventListener('click', (ev) => ev.stopPropagation());
      parent.appendChild(a);
      if (trail) parent.appendChild(document.createTextNode(trail));
    } else if (match[2] != null) {
      parent.appendChild(el('code', 'wa-code', match[2]));
    } else if (match[3]) {
      const d = match[3].slice(1);
      const info = mentionMap && mentionMap[d];
      const label = info?.name ? `@${info.name}` : match[3];
      parent.appendChild(el('span', info?.isMe ? 'mention mention-me' : 'mention', label));
    } else if (match[5] != null) {
      const strong = document.createElement('strong');
      appendInlineFormatted(strong, match[5], mentionMap, depth + 1);
      parent.appendChild(strong);
    } else if (match[6] != null) {
      const em = document.createElement('em');
      appendInlineFormatted(em, match[6], mentionMap, depth + 1);
      parent.appendChild(em);
    } else if (match[7] != null) {
      const del = document.createElement('del');
      appendInlineFormatted(del, match[7], mentionMap, depth + 1);
      parent.appendChild(del);
    }
    lastIdx = re.lastIndex;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function appendTextBlock(parent, blockText, mentionMap = null) {
  const lines = blockText.split('\n');
  let i = 0;
  let needBreak = false;
  while (i < lines.length) {
    if (/^> /.test(lines[i])) {
      const quoteLines = [];
      while (i < lines.length && /^> /.test(lines[i])) {
        quoteLines.push(lines[i].slice(2));
        i++;
      }
      const qEl = el('div', 'wa-quote');
      quoteLines.forEach((ql, idx) => {
        if (idx > 0) qEl.appendChild(document.createElement('br'));
        appendInlineFormatted(qEl, ql, mentionMap);
      });
      parent.appendChild(qEl);
      needBreak = false;
    } else {
      const normalLines = [];
      while (i < lines.length && !/^> /.test(lines[i])) {
        normalLines.push(lines[i]);
        i++;
      }
      const joined = normalLines.join('\n');
      if (needBreak) parent.appendChild(document.createTextNode('\n'));
      appendInlineFormatted(parent, joined, mentionMap);
      needBreak = true;
    }
  }
}

function renderBodyText(text, mentionMap = null) {
  const wrap = el('div', 'msg-body');
  const s = String(text || '');
  if (!s) return wrap;
  const codeBlockRe = /```([\s\S]*?)```/g;
  let lastIdx = 0;
  let m;
  while ((m = codeBlockRe.exec(s)) !== null) {
    if (m.index > lastIdx) {
      appendTextBlock(wrap, s.slice(lastIdx, m.index), mentionMap);
    }
    const codeText = m[1].replace(/^\n/, '').replace(/\n$/, '');
    wrap.appendChild(el('pre', 'wa-codeblock', codeText));
    lastIdx = codeBlockRe.lastIndex;
  }
  if (lastIdx < s.length) {
    appendTextBlock(wrap, s.slice(lastIdx), mentionMap);
  }
  return wrap;
}

function renderMeta(m) {
  const meta = el('div', 'msg-meta');
  if (m.edited) meta.appendChild(el('span', 'edited-tag', 'edited'));
  meta.appendChild(document.createTextNode(fmtTime(m.ts)));
  if (m.fromMe && !m.deleted) {
    meta.appendChild(renderTicks(m.pending ? 1 : m.status));
  }
  return meta;
}

function renderTicks(status) {
  const span = el('span', 'ticks');
  if (status === 0) { span.classList.add('err'); span.innerHTML = iconHtml('alert'); span.title = 'Failed'; }
  else if (status === 1) { span.innerHTML = iconHtml('clock'); span.title = 'Sending'; }
  else if (status === 2 || status == null) { span.innerHTML = iconHtml('tick1'); span.title = 'Sent'; }
  else if (status === 3) { span.innerHTML = iconHtml('tick2'); span.title = 'Delivered'; }
  else { span.classList.add('read'); span.innerHTML = iconHtml('tick2'); span.title = 'Read'; }
  return span;
}

function renderReactions(m) {
  const row = el('div', 'rx-row');
  const sorted = [...(m.reactions || [])]
    .filter((r) => r && r.emoji && (r.count || 0) > 0)
    .sort((a, b) => (b.count || 0) - (a.count || 0));
  if (!sorted.length) return row;

  const total = sorted.reduce((acc, r) => acc + (Number(r.count) || 0), 0);
  const topEmojis = sorted.slice(0, 3).map((r) => r.emoji);

  const pill = el('button', 'rx-pill');
  pill.type = 'button';
  pill.setAttribute('aria-label', `${total} reaction${total === 1 ? '' : 's'} — tap to view`);

  const emojisSpan = el('span', 'rx-emojis');
  for (const em of topEmojis) {
    emojisSpan.appendChild(el('span', 'rx-em', em));
  }
  pill.appendChild(emojisSpan);

  if (total > 1) {
    pill.appendChild(el('span', 'rx-total', String(total)));
  }

  pill.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openReactionsPopup(m);
  });
  row.appendChild(pill);
  return row;
}

/* ── Reactions Breakdown Popup (Who Reacted + Tap to Remove) ────────────── */
let rxModalState = { jid: null, msgId: null, data: null, tab: 'all', gen: 0 };

export function closeReactionsPopup() {
  const modal = $('rx-list-modal');
  if (modal) modal.hidden = true;
  rxModalState.jid = null;
  rxModalState.msgId = null;
  rxModalState.data = null;
}

function bindReactionsModal() {
  const modal = $('rx-list-modal');
  if (!modal) return;
  $('rx-list-close')?.addEventListener('click', closeReactionsPopup);
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closeReactionsPopup();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !modal.hidden) closeReactionsPopup();
  });
}

async function openReactionsPopup(m) {
  if (!m?.id || !state.currentJid) return;
  const modal = $('rx-list-modal');
  const tabsEl = $('rx-list-tabs');
  const bodyEl = $('rx-list-body');
  if (!modal || !tabsEl || !bodyEl) return;

  const jid = state.currentJid;
  const msgId = String(m.id);
  const gen = ++rxModalState.gen;
  rxModalState = { jid, msgId, data: null, tab: 'all', gen };

  // Render quick preview tabs from bubble summary while fetching full reactor identities
  const previewSorted = [...(m.reactions || [])].sort((a, b) => (b.count || 0) - (a.count || 0));
  const previewTotal = previewSorted.reduce((s, x) => s + (Number(x.count) || 0), 0);
  renderReactionTabs(tabsEl, previewTotal, previewSorted);
  bodyEl.textContent = '';
  bodyEl.appendChild(el('div', 'rx-list-loading', 'Loading reactions…'));
  modal.hidden = false;

  try {
    const res = await api(`/api/reactions?jid=${encodeURIComponent(jid)}&msgId=${encodeURIComponent(msgId)}`);
    if (gen !== rxModalState.gen || modal.hidden) return;
    rxModalState.data = res;
    if (!res.total) {
      closeReactionsPopup();
      return;
    }
    renderReactionsPopupContent();
  } catch (err) {
    if (gen !== rxModalState.gen || modal.hidden) return;
    bodyEl.textContent = '';
    bodyEl.appendChild(el('div', 'rx-list-loading', err?.message || 'Could not load reactions'));
  }
}

function renderReactionTabs(tabsEl, total, counts) {
  tabsEl.textContent = '';
  const allBtn = el('button', 'rx-tab' + (rxModalState.tab === 'all' ? ' active' : ''));
  allBtn.type = 'button';
  allBtn.setAttribute('role', 'tab');
  allBtn.setAttribute('aria-selected', rxModalState.tab === 'all' ? 'true' : 'false');
  allBtn.append(el('span', '', 'All'), el('span', 'rx-tab-n', String(total)));
  allBtn.addEventListener('click', () => {
    rxModalState.tab = 'all';
    if (rxModalState.data) renderReactionsPopupContent();
  });
  tabsEl.appendChild(allBtn);

  for (const c of (counts || [])) {
    const active = rxModalState.tab === c.emoji;
    const btn = el('button', 'rx-tab' + (active ? ' active' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.append(el('span', 'rx-tab-em', c.emoji), el('span', 'rx-tab-n', String(c.count)));
    btn.addEventListener('click', () => {
      rxModalState.tab = c.emoji;
      if (rxModalState.data) renderReactionsPopupContent();
    });
    tabsEl.appendChild(btn);
  }
}

function renderReactionsPopupContent() {
  const tabsEl = $('rx-list-tabs');
  const bodyEl = $('rx-list-body');
  const d = rxModalState.data;
  if (!tabsEl || !bodyEl || !d) return;

  // Reset tab to 'all' if filtered emoji disappeared
  if (rxModalState.tab !== 'all' && !(d.counts || []).some((c) => c.emoji === rxModalState.tab)) {
    rxModalState.tab = 'all';
  }
  renderReactionTabs(tabsEl, d.total, d.counts);

  const list = rxModalState.tab === 'all'
    ? (d.reactors || [])
    : (d.reactors || []).filter((r) => r.emoji === rxModalState.tab);

  bodyEl.textContent = '';
  if (!list.length) {
    bodyEl.appendChild(el('div', 'rx-list-loading', 'No reactions'));
    return;
  }

  for (const r of list) {
    const row = el('button', 'rx-list-row' + (r.fromMe ? ' is-me' : ''));
    row.type = 'button';

    const av = createAvatar(r.jid || (r.fromMe ? 'me' : 'user'), r.name || 'User', 'sm');
    if (r.hasStatus && !r.fromMe && r.jid) {
      av.classList.add('has-status');
      if (r.statusViewed) av.classList.add('status-viewed');
      av.title = `View ${r.name || 'User'}'s status`;
      av.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeReactionsPopup();
        callbacks.onOpenStatus?.({ sender: r.jid, name: r.name });
      });
    }
    row.appendChild(av);

    const col = el('div', 'rx-list-col');
    const title = r.fromMe ? 'You' : (r.isPush && r.name && !r.name.startsWith('~') && !r.name.startsWith('+') ? `~ ${r.name}` : (r.name || 'Participant'));
    col.appendChild(el('div', 'rx-list-name', title));
    if (r.fromMe) {
      col.appendChild(el('div', 'rx-list-sub', 'Tap to remove'));
    } else if (r.phone) {
      col.appendChild(el('div', 'rx-list-sub', r.phone));
    }
    row.appendChild(col);

    row.appendChild(el('span', 'rx-list-emoji', r.emoji));

    if (r.fromMe) {
      row.addEventListener('click', async () => {
        row.disabled = true;
        try {
          await postJson('/api/react', { jid: rxModalState.jid, msgId: rxModalState.msgId, emoji: '' });
          loadMessages(true);
          // Refresh popup or close if no reactions remain
          const updated = await api(`/api/reactions?jid=${encodeURIComponent(rxModalState.jid)}&msgId=${encodeURIComponent(rxModalState.msgId)}`);
          if (!updated.total) {
            closeReactionsPopup();
          } else {
            rxModalState.data = updated;
            renderReactionsPopupContent();
          }
        } catch (err) {
          row.disabled = false;
          toast(err?.message || 'Could not remove reaction');
        }
      });
    } else if (r.jid && r.jid !== 'unknown' && !r.jid.endsWith('@g.us') && r.jid !== state.currentJid) {
      row.addEventListener('click', () => {
        closeReactionsPopup();
        callbacks.onOpenChat?.(r.jid, r.name || r.phone, false);
      });
    }
    bodyEl.appendChild(row);
  }
}

/* ── Media, Lightbox & Custom Voice Note Player ─────────────────────────── */
function renderViewOnce(m) {
  const vo = m.viewOnce || {};
  const opened = !!vo.opened;
  const canView = !!vo.canView && !opened && !!m.media;
  const label = opened
    ? 'Opened'
    : (MEDIA_LABELS[vo.kind] || 'View once');

  const btn = el(
    'button',
    'view-once-pill' + (opened ? ' opened' : '') + (canView ? ' playable' : '')
  );
  btn.type = 'button';
  const ico = el('span', 'view-once-ico');
  ico.innerHTML = iconHtml(opened ? 'viewOnceOpened' : 'viewOnce');
  const txt = el('span', 'view-once-label', label);
  btn.append(ico, txt);

  if (canView) {
    btn.title = `Tap to open view-once ${label.toLowerCase()}`;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const src = mediaUrl(m);
      if (vo.kind === 'video') openLightbox('video', src, '');
      else if (vo.kind === 'audio') {
        const audio = new Audio(src);
        audio.play().catch(() => toast('Could not play view-once voice message'));
      } else {
        openLightbox('image', src, '');
      }
    });
  } else if (!opened) {
    btn.title = 'View once — open on your phone';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      toast('View once messages can only be opened on your phone');
    });
  } else {
    btn.disabled = true;
  }
  return btn;
}

function mediaUrl(m) {
  const jid = m.mediaJid || state.currentJid;
  return `/api/media?jid=${encodeURIComponent(jid)}&id=${encodeURIComponent(m.id)}`;
}

function renderMedia(m) {
  const kind = m.media.kind;
  const wrap = el('div', 'media-wrap' + (kind === 'sticker' ? ' sticker-wrap' : ''));
  const src = mediaUrl(m);

  if (kind === 'image' || kind === 'sticker') {
    const img = el('img', 'media-img' + (kind === 'sticker' ? ' sticker' : ''));
    img.src = src;
    img.alt = m.text || kind;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('load', () => {
      const box = $('messages');
      if (box && (box.scrollHeight - box.scrollTop - box.clientHeight) < 240) {
        box.scrollTop = box.scrollHeight;
      }
    });
    img.addEventListener('error', () => {
      if (img.dataset.failed) return;
      img.dataset.failed = '1';
      const fallback = el('div', 'media-fallback', kind === 'sticker' ? 'Sticker unavailable' : 'Photo unavailable');
      img.replaceWith(fallback);
    });
    if (kind === 'image') {
      img.addEventListener('click', (ev) => { ev.stopPropagation(); openLightbox('image', src, m.text || ''); });
    }
    wrap.appendChild(img);
  } else if (kind === 'video') {
    const v = el('video', 'media-video');
    v.src = src;
    v.controls = true;
    v.playsInline = true;
    v.preload = 'metadata';
    wrap.appendChild(v);
  } else {
    const a = el('a', 'doc-card');
    a.href = src;
    a.target = '_blank';
    a.rel = 'noopener';
    const fileName = m.media.fileName || 'Document';
    const extMatch = fileName.match(/\.([A-Za-z0-9]{1,6})$/);
    let ext = extMatch ? extMatch[1].toUpperCase() : '';
    if (!ext && m.media.mime) {
      if (/wordprocessingml|msword/i.test(m.media.mime)) ext = 'DOCX';
      else if (/pdf/i.test(m.media.mime)) ext = 'PDF';
      else if (/spreadsheetml|excel/i.test(m.media.mime)) ext = 'XLSX';
      else if (/presentationml|powerpoint/i.test(m.media.mime)) ext = 'PPTX';
      else if (/zip/i.test(m.media.mime)) ext = 'ZIP';
    }
    const badgeInfo = (() => {
      if (/^DOCX?$/.test(ext)) return { cls: 'doc-word', label: 'W' };
      if (ext === 'PDF') return { cls: 'doc-pdf', label: 'PDF' };
      if (/^XLSX?$|^CSV$/.test(ext)) return { cls: 'doc-xls', label: 'X' };
      if (/^PPTX?$/.test(ext)) return { cls: 'doc-ppt', label: 'P' };
      return { cls: '', label: '' };
    })();
    const ic = el('span', 'doc-ico' + (badgeInfo.cls ? ` ${badgeInfo.cls}` : ''));
    if (badgeInfo.label) ic.textContent = badgeInfo.label;
    else ic.innerHTML = iconHtml('file');
    const col = el('div', 'doc-col');
    col.appendChild(el('span', 'doc-name', fileName));
    const pageStr = m.media.pageCount > 0 ? `${m.media.pageCount} ${m.media.pageCount === 1 ? 'page' : 'pages'}` : '';
    const subParts = [pageStr, fmtBytes(m.media.size), ext].filter(Boolean);
    col.appendChild(el('span', 'doc-sub', subParts.join(' • ') || m.media.mime || 'Tap to download'));
    const dl = el('span', 'doc-dl');
    dl.innerHTML = iconHtml('download');
    a.append(ic, col, dl);
    wrap.appendChild(a);
  }
  return wrap;
}

function formatCallDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h} hr ${m} min`;
  if (m > 0) return rem > 0 ? `${m} min ${rem} sec` : `${m} min`;
  return `${rem} sec`;
}

function renderCallLogCard(m) {
  const cl = m.callLog || {};
  const missed = !!cl.missed;
  const isVideo = !!cl.isVideo;
  const card = el('div', 'call-log-card' + (missed ? ' is-missed' : ''));
  const ico = el('div', 'call-card-ico' + (missed ? ' is-missed' : ''));
  ico.innerHTML = iconHtml(missed ? (isVideo ? 'callMissedVideo' : 'callMissed') : (isVideo ? 'mediaVideo' : 'calls'));
  const col = el('div', 'call-card-col');

  const kind = isVideo ? 'video' : 'voice';
  let title = '';
  if (cl.outcome === 'answered') {
    title = isVideo ? 'Video call' : 'Voice call';
  } else if (cl.outcome === 'declined') {
    title = `Declined ${kind} call`;
  } else if (cl.outcome === 'no answer') {
    title = `Unanswered ${kind} call`;
  } else {
    title = cl.isGroup ? `Missed group ${kind} call` : `Missed ${kind} call`;
  }
  col.appendChild(el('div', 'call-card-title', title));

  let sub = '';
  if (cl.durationSecs > 0) {
    sub = formatCallDuration(cl.durationSecs);
  } else if (cl.outcome === 'missed') {
    sub = cl.direction === 'outgoing' ? 'No answer' : 'Incoming call';
  } else if (cl.outcome === 'declined') {
    sub = cl.direction === 'outgoing' ? 'Declined' : 'Incoming call';
  } else if (cl.outcome === 'no answer') {
    sub = 'No answer';
  } else {
    sub = cl.direction === 'outgoing' ? 'Outgoing call' : 'Incoming call';
  }
  col.appendChild(el('div', 'call-card-sub', sub));
  card.append(ico, col);
  return card;
}

function renderStatusMentionCard(m) {
  const sm = m.statusMention || {};
  const card = el('div', 'status-mention-card');
  const col = el('div', 'sm-col');
  col.appendChild(el('div', 'sm-title', sm.posterLabel || 'Status update'));
  const sub = el('div', 'sm-sub');
  const atBadge = el('span', 'sm-at', '@');
  const subText = sm.isGroup
    ? 'This group was mentioned.'
    : (m.fromMe ? 'You mentioned them in a status.' : 'Mentioned you in a status.');
  sub.append(atBadge, document.createTextNode(subText));
  col.appendChild(sub);
  card.appendChild(col);

  const thumbSrc = sm.thumbnail
    || (sm.hasStatusMedia && sm.statusId
      ? `/api/media?jid=${encodeURIComponent('status@broadcast')}&id=${encodeURIComponent(sm.statusId)}`
      : '');
  if (thumbSrc) {
    const thumbWrap = el('div', 'sm-thumb-wrap');
    const img = el('img', 'sm-thumb');
    img.src = thumbSrc;
    img.alt = 'Status preview';
    img.loading = 'lazy';
    img.addEventListener('error', () => thumbWrap.remove());
    thumbWrap.appendChild(img);
    card.appendChild(thumbWrap);
  }

  card.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const posterJid = sm.posterJid || m.avatarJid || m.sender;
    const posters = state.updates?.statuses || [];
    const match = posterJid
      ? posters.find((p) => p.sender === posterJid || p.jid === posterJid)
      : null;
    if (match) {
      callbacks.onOpenStatus(match);
    } else if (posterJid) {
      const cleanLabel = String(sm.posterLabel || '').replace(/'s status$/i, '').trim();
      callbacks.onOpenStatus({ sender: posterJid, name: cleanLabel || m.pushName || '' });
    } else {
      toast('Status is no longer available (24h expired)');
    }
  });
  return card;
}

function renderGroupInviteCard(m) {
  const gi = m.groupInvite || {};
  const card = el('div', 'group-invite-card');
  const avWrap = el('div', 'gi-avatar');
  if (gi.thumbnail) {
    const img = el('img', 'gi-thumb');
    img.src = gi.thumbnail;
    img.alt = gi.name || 'Group invite';
    img.addEventListener('error', () => {
      avWrap.textContent = '';
      avWrap.innerHTML = iconHtml('brand');
      avWrap.classList.add('gi-fallback');
    });
    avWrap.appendChild(img);
  } else {
    avWrap.classList.add('gi-fallback');
    avWrap.innerHTML = iconHtml('brand');
  }
  const col = el('div', 'gi-col');
  col.appendChild(el('div', 'gi-title', gi.name || 'WhatsApp Group'));
  col.appendChild(el('div', 'gi-sub', gi.size ? `Group chat invite • ${gi.size} members` : 'Group chat invite'));
  card.append(avWrap, col);
  return card;
}

function renderVoicePlayer(m) {
  const player = el('div', 'voice-player');
  const audio = document.createElement('audio');
  audio.preload = 'none';
  audio.src = mediaUrl(m);

  const playBtn = el('button', 'voice-play-btn');
  playBtn.type = 'button';
  playBtn.setAttribute('aria-label', 'Play voice message');
  playBtn.innerHTML = iconHtml('play');

  const track = el('div', 'voice-track');
  const wave = el('div', 'wave');
  const rawBars = Array.isArray(m.media.waveform) && m.media.waveform.length ? m.media.waveform : null;
  const barCount = 30;
  const bars = [];
  for (let i = 0; i < barCount; i++) {
    const b = el('span');
    let h = 30;
    if (rawBars) {
      const val = rawBars[Math.floor((i / barCount) * rawBars.length)] || 0;
      h = Math.max(15, Math.min(100, val));
    } else {
      h = 20 + ((i * 37 + 13) % 70);
    }
    b.style.height = h + '%';
    wave.appendChild(b);
    bars.push(b);
  }

  const metaRow = el('div', 'voice-meta');
  const durEl = el('span', '', fmtDuration(m.media.seconds || 0));
  metaRow.appendChild(durEl);
  track.append(wave, metaRow);
  player.append(playBtn, track);

  const updateProgress = () => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (m.media.seconds || 0);
    const ratio = dur > 0 ? Math.min(1, audio.currentTime / dur) : 0;
    const lit = Math.round(ratio * bars.length);
    bars.forEach((b, idx) => b.classList.toggle('played', idx < lit));
    durEl.textContent = audio.paused && audio.currentTime === 0 ? fmtDuration(dur) : fmtDuration(audio.currentTime);
  };

  playBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (audio.paused) {
      if (activeAudio && activeAudio !== audio) activeAudio.pause();
      activeAudio = audio;
      audio.play().catch(() => toast('Unable to play audio'));
    } else {
      audio.pause();
    }
  });

  audio.addEventListener('play', () => { playBtn.innerHTML = iconHtml('pause'); });
  audio.addEventListener('pause', () => { playBtn.innerHTML = iconHtml('play'); updateProgress(); });
  audio.addEventListener('ended', () => { audio.currentTime = 0; playBtn.innerHTML = iconHtml('play'); updateProgress(); });
  audio.addEventListener('timeupdate', updateProgress);
  audio.addEventListener('loadedmetadata', updateProgress);

  wave.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const rect = wave.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const seek = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = ratio * audio.duration;
        updateProgress();
      }
    };
    if (audio.readyState >= 1) seek();
    else { audio.addEventListener('loadedmetadata', seek, { once: true }); audio.load(); }
  });

  return player;
}

/* ── Polls ──────────────────────────────────────────────────────────────── */
function renderPoll(m) {
  const box = el('div', 'poll-box');
  box.appendChild(el('div', 'poll-q', m.poll.question || 'Poll'));
  const totalVoters = m.poll.totalVoters || 0;
  for (const opt of m.poll.options || []) {
    const btn = el('button', 'poll-opt' + (opt.mine ? ' mine' : ''));
    btn.type = 'button';
    const pct = totalVoters > 0 ? Math.round(((opt.votes || 0) / totalVoters) * 100) : 0;
    const bar = el('div', 'poll-bar');
    bar.style.width = pct + '%';
    btn.append(bar, el('span', '', opt.name), el('span', '', String(opt.votes || 0)));
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const mine = (m.poll.options || []).filter((o) => o.mine).map((o) => o.name);
      let next;
      if (m.poll.multi) {
        next = mine.includes(opt.name) ? mine.filter((x) => x !== opt.name) : [...mine, opt.name];
      } else {
        next = mine.includes(opt.name) ? [] : [opt.name];
      }
      try {
        await postJson('/api/pollvote', { jid: state.currentJid, pollId: m.id, selected: next });
        loadMessages(true);
      } catch (err) {
        toast(err.message || 'Vote failed');
      }
    });
    box.appendChild(btn);
  }
  const meta = `${totalVoters} vote${totalVoters === 1 ? '' : 's'}${m.poll.multi ? ' · multiple choices' : ''}`;
  box.appendChild(el('div', 'poll-meta', meta));
  return box;
}

/* ── Swipe-to-Reply & Long-Press / Context Menu ─────────────────────────── */
function attachSwipeReply(row, bubble, m) {
  if (m.pending || m.deleted || m.history) return;
  const THRESHOLD = 56;
  const ind = el('span', 'swipe-reply-ind');
  ind.innerHTML = iconHtml('reply');
  row.appendChild(ind);

  let x0 = null, y0 = null, dx = 0, locked = false;
  row.addEventListener('touchstart', (ev) => {
    if (state.readOnly || state.currentBlocked || isInteractiveTarget(ev.target)) { x0 = null; return; }
    const t = ev.touches[0];
    x0 = t.clientX; y0 = t.clientY; dx = 0; locked = false;
  }, { passive: true });

  row.addEventListener('touchmove', (ev) => {
    if (x0 == null) return;
    const t = ev.touches[0];
    const mx = t.clientX - x0;
    const my = t.clientY - y0;
    if (!locked) {
      if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { x0 = null; return; }
      if (mx > 12) locked = true; else return;
    }
    dx = Math.max(0, Math.min(mx, 80));
    bubble.style.transform = `translateX(${dx}px)`;
    const p = Math.min(1, dx / THRESHOLD);
    ind.style.opacity = String(p);
    ind.style.transform = `translateY(-50%) scale(${0.7 + 0.3 * p})`;
  }, { passive: true });

  const end = () => {
    const fire = dx >= THRESHOLD;
    x0 = null; dx = 0; locked = false;
    bubble.style.transition = 'transform 0.14s ease';
    bubble.style.transform = '';
    ind.style.opacity = '0';
    setTimeout(() => { bubble.style.transition = ''; }, 150);
    if (fire) callbacks.onReply(m);
  };
  row.addEventListener('touchend', end);
  row.addEventListener('touchcancel', end);
}

function attachLongPress(row, bubble, m) {
  if (m.pending) return;
  let timer = null, sx = 0, sy = 0;

  bubble.addEventListener('contextmenu', (ev) => {
    if (isInteractiveTarget(ev.target)) return;
    ev.preventDefault();
    openMessageContext(m, bubble);
  });

  bubble.addEventListener('touchstart', (ev) => {
    if (isInteractiveTarget(ev.target)) return;
    const t = ev.touches[0];
    sx = t.clientX; sy = t.clientY;
    timer = setTimeout(() => {
      timer = null;
      openMessageContext(m, bubble);
    }, 440);
  }, { passive: true });

  bubble.addEventListener('touchmove', (ev) => {
    if (!timer) return;
    const t = ev.touches[0];
    if (Math.hypot(t.clientX - sx, t.clientY - sy) > 10) {
      clearTimeout(timer);
      timer = null;
    }
  }, { passive: true });

  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  bubble.addEventListener('touchend', cancel);
  bubble.addEventListener('touchcancel', cancel);
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EXTRA_REACTIONS = ['🔥', '👏', '🎉', '💯', '🤔', '😍', '🤝', '⚡', '👌', '😅'];

export function closeMenus() {
  const rx = $('rx-bar');
  const menu = $('msg-menu');
  if (rx) rx.hidden = true;
  if (menu) menu.hidden = true;
}

function openMessageContext(m, bubble) {
  closeMenus();
  const rect = bubble.getBoundingClientRect();

  // 1. Reaction pill bar (if message is active & not deleted)
  if (!m.deleted && !state.readOnly && !state.currentBlocked && state.connected) {
    const rxBar = $('rx-bar');
    rxBar.textContent = '';
    const fill = (emojis, expanded) => {
      rxBar.textContent = '';
      for (const emo of emojis) {
        const b = el('button', '', emo);
        b.type = 'button';
        b.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          closeMenus();
          try {
            await postJson('/api/react', { jid: state.currentJid, msgId: m.id, emoji: emo });
            loadMessages(true);
          } catch (err) { toast(err.message || 'Reaction failed'); }
        });
        rxBar.appendChild(b);
      }
      if (!expanded) {
        const more = el('button', 'rx-more', '+');
        more.type = 'button';
        more.addEventListener('click', (ev) => {
          ev.stopPropagation();
          fill([...QUICK_REACTIONS, ...EXTRA_REACTIONS], true);
        });
        rxBar.appendChild(more);
      }
    };
    fill(QUICK_REACTIONS, false);
    rxBar.hidden = false;
    const rw = rxBar.offsetWidth || 260;
    const left = Math.max(8, Math.min(window.innerWidth - rw - 8, rect.left + (rect.width - rw) / 2));
    const top = Math.max(12, rect.top - 52);
    rxBar.style.left = left + 'px';
    rxBar.style.top = top + 'px';
  }

  // 2. Context action menu
  const menu = $('msg-menu');
  menu.textContent = '';
  const addItem = (ico, label, fn, danger = false) => {
    const btn = el('button', danger ? 'danger' : '');
    btn.type = 'button';
    const ic = el('span', 'menu-ico');
    ic.innerHTML = iconHtml(ico);
    btn.append(ic, el('span', '', label));
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeMenus();
      fn();
    });
    menu.appendChild(btn);
  };

  if (!m.deleted && !m.history && !state.readOnly && !state.currentBlocked) {
    addItem('reply', 'Reply', () => callbacks.onReply(m));
  }
  if (m.text && !m.deleted) {
    addItem('copy', 'Copy', () => {
      navigator.clipboard?.writeText(m.text).then(() => toast('Copied to clipboard')).catch(() => toast('Copy unavailable'));
    });
  }
  if (!m.deleted && !m.history) {
    addItem('forward', 'Forward', () => callbacks.onForward(m));
  }
  const canEdit = m.fromMe && !m.deleted && !m.media && !m.poll && !m.history && m.ts && (Date.now() - m.ts < MY_EDIT_MS);
  if (canEdit) {
    addItem('edit', 'Edit', () => callbacks.onEdit(m));
  }
  if (!m.deleted && !m.history) {
    const isStarred = state.starred.has(m.id);
    addItem('star', isStarred ? 'Unstar' : 'Star', async () => {
      try {
        await postJson('/api/star', { jid: state.currentJid, msgId: m.id, star: !isStarred });
        if (isStarred) state.starred.delete(m.id); else state.starred.add(m.id);
        saveLocalSet('june_starred', state.starred);
        toast(isStarred ? 'Message unstarred' : 'Message starred');
      } catch (err) { toast(err.message || 'Star failed'); }
    });
  }
  addItem('info', 'Message info', () => callbacks.onInfo(m));
  const canDelete = m.fromMe && !m.deleted && !m.history && m.ts && (Date.now() - m.ts < MY_DELETE_MS);
  if (canDelete) {
    addItem('trash', 'Delete for everyone', async () => {
      try {
        await postJson('/api/delete', { jid: state.currentJid, msgId: m.id });
        toast('Message deleted');
        loadMessages(true);
      } catch (err) { toast(err.message || 'Delete failed'); }
    }, true);
  }

  menu.hidden = false;
  const mw = menu.offsetWidth || 200;
  const mh = menu.offsetHeight || 220;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 8, m.fromMe ? rect.right - mw : rect.left));
  const top = rect.bottom + mh + 12 < window.innerHeight ? rect.bottom + 6 : Math.max(66, rect.top - mh - 6);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function bindGlobalDismiss() {
  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#rx-bar, #msg-menu, .bubble-hover-btn')) closeMenus();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeMenus();
      closeLightbox();
    }
  });
}

/* ── Scroll-to-Bottom Button & Infinite Scroll Up ───────────────────────── */
function updateScrollBottomBtn() {
  const box = $('messages');
  const btn = $('scroll-bottom-btn');
  const badge = $('scroll-bottom-badge');
  if (!box || !btn) return;
  const far = box.scrollHeight - box.scrollTop - box.clientHeight > 180;
  btn.hidden = !far;
  if (!far) unreadBelowCount = 0;
  if (badge) {
    badge.hidden = unreadBelowCount <= 0;
    if (unreadBelowCount > 0) badge.textContent = String(unreadBelowCount);
  }
}

function bindScrollBehavior() {
  const box = $('messages');
  const btn = $('scroll-bottom-btn');
  if (!box) return;
  box.addEventListener('scroll', () => {
    updateScrollBottomBtn();
    if (box.scrollTop < 60 && state.hasMore) loadOlder();
  }, { passive: true });

  btn?.addEventListener('click', () => {
    box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    unreadBelowCount = 0;
    updateScrollBottomBtn();
  });
}

/* ── Jump to Message & In-Chat Search ───────────────────────────────────── */
export async function jumpToMessage(id) {
  if (!id) return;
  const findRow = () => $('messages')?.querySelector(`[data-msg-id="${CSS.escape(String(id))}"]`);
  let row = findRow();
  let tries = 0;
  while (!row && state.hasMore && tries < 6) {
    const ok = await loadOlder();
    if (!ok) break;
    row = findRow();
    tries++;
  }
  if (!row) {
    toast('Message not loaded in recent history');
    return;
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1600);
}

let inSearchTimer = null;
function bindInChatSearch() {
  const btn = $('head-search');
  const bar = $('in-search');
  const input = $('in-search-input');
  const closeBtn = $('in-search-close');
  const resBox = $('in-search-results');

  btn?.addEventListener('click', () => {
    bar.hidden = !bar.hidden;
    if (!bar.hidden) { input.value = ''; resBox.textContent = ''; input.focus(); }
  });
  closeBtn?.addEventListener('click', () => { bar.hidden = true; });
  input?.addEventListener('input', () => {
    clearTimeout(inSearchTimer);
    const q = input.value.trim();
    if (!q) { resBox.textContent = ''; return; }
    inSearchTimer = setTimeout(async () => {
      try {
        const r = await api(`/api/search?q=${encodeURIComponent(q)}&jid=${encodeURIComponent(state.currentJid)}&limit=30`);
        resBox.textContent = '';
        const list = r.results || [];
        if (!list.length) { resBox.appendChild(el('div', 'list-empty', 'No matches')); return; }
        for (const item of list) {
          const sr = el('div', 'sr-item');
          sr.append(el('span', 'sr-text', item.text), el('span', 'sr-ts', fmtTime(item.ts)));
          sr.addEventListener('click', () => { bar.hidden = true; jumpToMessage(item.msgId); });
          resBox.appendChild(sr);
        }
      } catch (_) {}
    }, 220);
  });
}

export function openInChatSearch() {
  const bar = $('in-search');
  const input = $('in-search-input');
  const resBox = $('in-search-results');
  if (!bar) return;
  bar.hidden = false;
  if (input) { input.value = ''; input.focus(); }
  if (resBox) resBox.textContent = '';
}

/* ── Media Lightbox ─────────────────────────────────────────────────────── */
export function openLightbox(kind, src, caption) {
  const lb = $('lightbox');
  const stage = $('lb-stage');
  const dl = $('lb-download');
  const cap = $('lb-caption');
  stage.textContent = '';
  cap.textContent = caption || '';
  dl.href = src;

  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = src; v.controls = true; v.autoplay = true; v.playsInline = true;
    stage.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = src; img.alt = caption || 'Photo';
    stage.appendChild(img);
  }
  lb.hidden = false;
}

export function closeLightbox() {
  const lb = $('lightbox');
  if (!lb || lb.hidden) return;
  lb.hidden = true;
  $('lb-stage').textContent = '';
}

function bindLightbox() {
  $('lb-close')?.addEventListener('click', closeLightbox);
  $('lb-stage')?.addEventListener('click', (ev) => {
    if (ev.target === $('lb-stage')) closeLightbox();
  });
}

/* ── Group Admins Modal (when group is admin-only) ──────────────────────── */
let cachedAdmins = [];
function bindAdminsModal() {
  $('admin-only-link')?.addEventListener('click', openAdminsModal);
  $('admins-close')?.addEventListener('click', () => { $('admins-modal').hidden = true; });
  $('admins-modal')?.addEventListener('click', (ev) => { if (ev.target === $('admins-modal')) $('admins-modal').hidden = true; });
  $('admins-search')?.addEventListener('input', (ev) => renderAdminsList(ev.target.value));
}

async function openAdminsModal() {
  if (!state.currentJid) return;
  $('admins-modal').hidden = false;
  $('admins-search').value = '';
  $('admins-list').textContent = '';
  $('admins-list').appendChild(el('div', 'list-empty', 'Loading admins…'));
  try {
    const r = await api(`/api/groupmembers?jid=${encodeURIComponent(state.currentJid)}`);
    cachedAdmins = (r.members || []).filter((m) => (m.admin || m.isAdmin) && !(m.me || m.isMe));
    renderAdminsList('');
  } catch (err) {
    $('admins-list').textContent = '';
    $('admins-list').appendChild(el('div', 'list-empty', err.message || 'Could not load admins'));
  }
}

function renderAdminsList(q) {
  const box = $('admins-list');
  box.textContent = '';
  const ql = String(q || '').trim().toLowerCase();
  const filtered = cachedAdmins.filter((a) => !ql || (a.name || '').toLowerCase().includes(ql) || (a.number || '').includes(ql));
  if (!filtered.length) {
    box.appendChild(el('div', 'list-empty', 'No admins found'));
    return;
  }
  for (const a of filtered) {
    const btn = el('button', 'pick-row');
    btn.type = 'button';
    btn.appendChild(createAvatar(a.jid, a.name || a.number, 'xs'));
    const col = el('div', 'nc-text');
    col.appendChild(el('div', 'nc-name', a.name || a.number || a.jid.split('@')[0]));
    if (a.number) col.appendChild(el('div', 'nc-sub', '+' + a.number));
    btn.appendChild(col);
    btn.addEventListener('click', () => {
      $('admins-modal').hidden = true;
      callbacks.onOpenChat(a.jid, a.name || a.number, false);
    });
    box.appendChild(btn);
  }
}

/* ── Pending Group Join Requests Modal ──────────────────────────────────── */
let pendingJoinReqs = [];
let jrActionBusy = false;

function bindJoinRequestsModal() {
  $('jr-review-btn')?.addEventListener('click', openJoinRequestsModal);
  $('jr-dismiss-btn')?.addEventListener('click', () => {
    if (state.currentJid) state.dismissedJoinBanners.add(state.currentJid);
    renderJoinRequestsBanner();
  });
  $('jr-modal-close')?.addEventListener('click', () => { $('join-requests-modal').hidden = true; });
  $('join-requests-modal')?.addEventListener('click', (ev) => {
    if (ev.target === $('join-requests-modal')) $('join-requests-modal').hidden = true;
  });
  $('jr-approve-all')?.addEventListener('click', () => handleJoinRequestAction(pendingJoinReqs, 'approve'));
  $('jr-reject-all')?.addEventListener('click', () => handleJoinRequestAction(pendingJoinReqs, 'reject'));
}

function fmtJoinRequestSub(req) {
  const parts = [];
  if (req.phone && req.name !== req.phone) parts.push(req.phone);
  if (req.requestMethod === 'invite_link') parts.push('via invite link');
  else if (req.requestMethod === 'non_admin_add') parts.push('invited by member');
  else if (req.requestMethod === 'linked_group_join') parts.push('via community');
  if (req.requestTime) parts.push(fmtLastSeen(req.requestTime));
  return parts.join(' · ') || 'Requested to join';
}

async function openJoinRequestsModal() {
  if (!state.currentJid || !state.currentIsGroup) return;
  const modal = $('join-requests-modal');
  const list = $('jr-modal-list');
  const bulk = $('jr-modal-bulk');
  if (!modal || !list) return;
  modal.hidden = false;
  if (bulk) bulk.hidden = true;
  list.textContent = '';
  list.appendChild(el('div', 'list-empty', 'Loading pending requests…'));
  try {
    const r = await api(`/api/group/requests?jid=${encodeURIComponent(state.currentJid)}`);
    pendingJoinReqs = r.requests || [];
    state.pendingRequestsCount = pendingJoinReqs.length;
    renderJoinRequestsBanner();
    renderJoinRequestsList();
  } catch (err) {
    list.textContent = '';
    list.appendChild(el('div', 'list-empty', err.message || 'Could not load pending requests'));
  }
}

function renderJoinRequestsList() {
  const list = $('jr-modal-list');
  const bulk = $('jr-modal-bulk');
  if (!list) return;
  list.textContent = '';
  if (bulk) bulk.hidden = pendingJoinReqs.length < 2;
  if (!pendingJoinReqs.length) {
    list.appendChild(el('div', 'list-empty', 'No pending join requests'));
    return;
  }
  for (const req of pendingJoinReqs) {
    const row = el('div', 'jr-row');
    row.appendChild(createAvatar(req.jid, req.name || req.phone, 'xs'));
    const info = el('div', 'jr-info');
    info.appendChild(el('div', 'nc-name', req.name || req.phone || req.jid.split('@')[0]));
    info.appendChild(el('div', 'nc-sub', fmtJoinRequestSub(req)));
    row.appendChild(info);

    const actions = el('div', 'jr-actions');
    const rejBtn = el('button', 'jr-btn jr-btn-reject');
    rejBtn.type = 'button';
    rejBtn.title = 'Reject';
    rejBtn.setAttribute('aria-label', 'Reject');
    rejBtn.innerHTML = iconHtml('close');
    rejBtn.disabled = jrActionBusy;
    rejBtn.addEventListener('click', () => handleJoinRequestAction([req], 'reject'));

    const appBtn = el('button', 'jr-btn jr-btn-approve');
    appBtn.type = 'button';
    appBtn.title = 'Approve';
    appBtn.setAttribute('aria-label', 'Approve');
    appBtn.innerHTML = iconHtml('check');
    appBtn.disabled = jrActionBusy;
    appBtn.addEventListener('click', () => handleJoinRequestAction([req], 'approve'));

    actions.append(rejBtn, appBtn);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

async function handleJoinRequestAction(items, action) {
  if (!state.currentJid || !items.length || jrActionBusy) return;
  const jid = state.currentJid;
  jrActionBusy = true;
  renderJoinRequestsList();
  try {
    const participants = items.map((x) => ({ jid: x.jid, altJid: x.altJid || null }));
    const r = await postJson('/api/group/requests', { jid, participants, action });
    const okCount = (r.results || []).filter((x) => x.ok).length;
    pendingJoinReqs = Array.isArray(r.requests) ? r.requests : [];
    state.pendingRequestsCount = pendingJoinReqs.length;
    renderJoinRequestsBanner();
    renderJoinRequestsList();
    toast(
      okCount > 0
        ? (action === 'approve' ? `Approved ${okCount} request${okCount === 1 ? '' : 's'}` : `Declined ${okCount} request${okCount === 1 ? '' : 's'}`)
        : 'Could not update request'
    );
    if (!pendingJoinReqs.length) {
      $('join-requests-modal').hidden = true;
    }
    loadMessages(true);
  } catch (err) {
    toast(err?.message || 'Request update failed');
  } finally {
    jrActionBusy = false;
    renderJoinRequestsList();
  }
}
