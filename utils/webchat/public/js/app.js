// Main App Bootstrap: Navigation, Mobile Back Button, VisualViewport, Theme & Real-Time SSE

import { api, postJson, createEventStream } from './api.js';
import { $, createAvatar, toast } from './dom.js';
import { hydrateIcons, iconHtml } from './icons.js';
import { state, getTheme, setTheme, isTouchDevice } from './state.js';
import { initChatList, loadChats, renderChats, highlightActiveChat, triggerSync, loadUpdates, renderUpdates, loadCalls, renderCalls, applyLiveChatStatus } from './chatList.js';
import { initMessages, loadMessages, renderMessages, renderPresence, resetThreadDom, autoLoadInitialHistory, jumpToMessage, closeMenus, closeLightbox, openLightbox, openInChatSearch, setSelectMode, closeReactionsPopup, applyLiveStatusUpdate } from './messages.js';
import { initComposer, updateComposerState, setReply, setEditing, stopTyping, cancelRecording, closePopovers } from './composer.js';
import { initModals, openForwardModal, openInfoModal, openStatusViewer, closeNewChat, closeStatusViewer } from './modals.js';
import { initChatInfo, closeChatInfo, closeChatHeadMenu, isChatInfoOpen, syncChatInfoBlocked } from './chatInfo.js';

hydrateIcons(document);
syncThemeIcons();

/* ── Connection Status ──────────────────────────────────────────────────── */
async function loadStatus() {
  try {
    const s = await api('/api/status');
    const prevConnected = state.connected;
    const prevSyncRunning = !!state.syncInfo?.running;
    state.botState = s.botState || 'unknown';
    state.connected = s.botState === 'connected';
    state.myNumber = s.number || null;
    state.syncInfo = s.sync || null;

    const loggedOut = s.loggedOut === true || s.botState === 'logged_out';
    $('logged-out').hidden = !loggedOut;

    const isSyncing = state.syncing || !!s.sync?.running;
    const syncBtn = $('sync-btn');
    if (syncBtn) syncBtn.classList.toggle('spinning', isSyncing);

    const dot = $('conn-dot');
    const txt = $('conn-text');
    if (dot) {
      dot.className = 'conn-dot ' + (loggedOut ? 'offline' : (state.connected ? 'online' : ''));
    }
    if (txt) {
      if (loggedOut) txt.textContent = 'Logged out';
      else if (state.connected && isSyncing) txt.textContent = 'Syncing chats…';
      else if (state.connected) txt.textContent = s.number ? '+' + s.number : 'Connected';
      else if (state.botState === 'connecting') txt.textContent = 'Connecting…';
      else if (state.botState === 'disconnected') txt.textContent = 'Offline';
      else txt.textContent = String(state.botState || 'Connecting…');
    }
    updateComposerState();
    if (state.chats.length <= 2 && (prevConnected !== state.connected || prevSyncRunning !== !!s.sync?.running)) {
      renderChats();
    }
  } catch (_) {}
}

function syncHeadStatusRing() {
  const av = $('head-avatar')?.querySelector('.avatar');
  if (!av || !state.currentJid) return;
  const chatSummary = state.chats.find((c) => c.jid === state.currentJid);
  const hasStatus = !state.currentIsGroup && !!chatSummary?.hasStatus;
  const viewed = hasStatus && !!chatSummary?.statusViewed;
  av.classList.toggle('has-status', hasStatus);
  av.classList.toggle('status-viewed', viewed);
  if (hasStatus) {
    av.title = `View ${state.currentName}'s status`;
    av.setAttribute('aria-label', `View ${state.currentName}'s status`);
  } else {
    av.removeAttribute('title');
    av.removeAttribute('aria-label');
  }
}

/* ── Open / Close Conversation ──────────────────────────────────────────── */
function openChat(jid, name, isGroup, jumpMsgId = null) {
  if (!jid) return;
  const switching = state.currentJid !== jid;
  if (switching) {
    stopTyping();
    cancelRecording();
    closePopovers();
    closeMenus();
    closeReactionsPopup();
    closeChatHeadMenu();
    closeChatInfo();
    if (state.selectMode) setSelectMode(false);
    resetThreadDom();

    state.currentJid = jid;
    state.currentName = name || jid.split('@')[0];
    state.currentIsGroup = !!isGroup;
    const chatSummary = state.chats.find((c) => c.jid === jid);
    state.currentBlocked = !!chatSummary?.blocked;
    state.currentIsBusiness = !!chatSummary?.isBusiness;
    state.currentSuspended = !!chatSummary?.suspended;
    state.readOnly = String(jid).endsWith('@newsletter');
    state.historyGen++;
    state.groupCanSend = null;
    state.groupAnnounce = false;
    state.groupAmAdmin = false;
    state.groupParticipantsPreview = '';
    state.pinnedMessage = null;
    state.pendingRequestsCount = 0;
    state.memory = [];
    state.history = [];
    state.hasMore = false;
    state.olderPromise = null;
    state.presence = null;
    state.lastSeen = null;
    state.mentions.clear();
    setReply(null);
    setEditing(null);
    $('in-search').hidden = true;
    const pinBar = $('pinned-msg-bar');
    if (pinBar) pinBar.hidden = true;
    const jrBar = $('join-requests-bar');
    if (jrBar) jrBar.hidden = true;
  }

  $('empty-state').hidden = true;
  $('chat-view').hidden = false;
  $('app').classList.add('chat-open');
  $('chat-title').textContent = state.currentName;

  const avWrap = $('head-avatar');
  avWrap.textContent = '';
  const headAv = createAvatar(jid, state.currentName, 'sm');
  headAv.addEventListener('click', (ev) => {
    const summary = state.chats.find((c) => c.jid === state.currentJid);
    if (!state.currentIsGroup && summary?.hasStatus) {
      ev.stopPropagation();
      openStatusViewer({ sender: state.currentJid, name: state.currentName });
    }
  });
  avWrap.appendChild(headAv);
  syncHeadStatusRing();

  renderPresence();
  updateComposerState();
  highlightActiveChat();

  // Push mobile browser history state so hardware/gesture Back returns to chat list
  if (isTouchDevice() && history.state?.chat !== jid) {
    try { history.pushState({ chat: jid }, ''); } catch (_) {}
  }

  const gen = state.historyGen;
  loadMessages(true).then(async () => {
    if (gen !== state.historyGen) return;
    if (jumpMsgId) {
      await jumpToMessage(jumpMsgId);
    } else {
      autoLoadInitialHistory();
    }
    loadChats();
  });

  // Never auto-focus composer on touch devices (prevents keyboard pop-up when just reading)
  if (!isTouchDevice() && !state.readOnly && !state.currentBlocked) {
    $('send-text')?.focus();
  }
}

let blockInFlight = false;
async function toggleBlockCurrent(wantBlocked) {
  if (!state.currentJid || state.currentIsGroup || state.readOnly || blockInFlight) return;
  const targetJid = state.currentJid;
  const targetName = state.currentName || targetJid.split('@')[0];
  const nextBlocked = typeof wantBlocked === 'boolean' ? wantBlocked : !state.currentBlocked;
  blockInFlight = true;
  const unblockBtn = $('blocked-unblock-btn');
  const deleteBtn = $('blocked-delete-btn');
  if (unblockBtn) unblockBtn.disabled = true;
  if (deleteBtn) deleteBtn.disabled = true;
  try {
    const r = await postJson('/api/chat/block', { jid: targetJid, blocked: nextBlocked });
    if (state.currentJid === targetJid) {
      state.currentBlocked = !!r.blocked;
      state.currentIsBusiness = !!r.isBusiness;
      renderPresence();
      updateComposerState();
      renderMessages(true);
    }
    loadChats(true);
    toast(r.blocked ? `Blocked ${targetName}` : `Unblocked ${targetName}`);
  } catch (err) {
    toast(err?.message || 'Could not update block status', true);
  } finally {
    blockInFlight = false;
    updateComposerState();
  }
}

async function deleteCurrentChat() {
  if (!state.currentJid || state.readOnly || blockInFlight) return;
  const targetJid = state.currentJid;
  const targetName = state.currentName || targetJid.split('@')[0];
  if (!window.confirm(`Delete chat with ${targetName}?`)) return;
  blockInFlight = true;
  const unblockBtn = $('blocked-unblock-btn');
  const deleteBtn = $('blocked-delete-btn');
  if (unblockBtn) unblockBtn.disabled = true;
  if (deleteBtn) deleteBtn.disabled = true;
  try {
    await postJson('/api/chat/delete', { jid: targetJid });
    if (state.currentJid === targetJid) closeChat(false);
    loadChats(true);
    toast(`Deleted chat with ${targetName}`);
  } catch (err) {
    toast(err?.message || 'Could not delete chat', true);
  } finally {
    blockInFlight = false;
    updateComposerState();
  }
}

function closeChat(fromPopState = false) {
  if (!state.currentJid) return;
  state.historyGen++;
  stopTyping();
  cancelRecording();
  closePopovers();
  closeMenus();
  closeReactionsPopup();
  closeChatHeadMenu();
  closeChatInfo();
  if (state.selectMode) setSelectMode(false);
  resetThreadDom();

  state.currentJid = null;
  state.currentBlocked = false;
  state.currentIsBusiness = false;
  state.currentSuspended = false;
  state.groupAnnounce = false;
  state.groupAmAdmin = false;
  state.pendingRequestsCount = 0;
  $('app').classList.remove('chat-open');
  $('chat-view').hidden = true;
  $('empty-state').hidden = false;
  $('in-search').hidden = true;
  const jrBar = $('join-requests-bar');
  if (jrBar) jrBar.hidden = true;
  highlightActiveChat();

  if (!fromPopState && isTouchDevice() && history.state?.chat) {
    try { history.back(); } catch (_) {}
  }
}

/* ── Tabs (Chats / Updates / Calls) ─────────────────────────────────────── */
function setTab(tab) {
  state.tab = tab;
  const titles = { chats: 'Chats', updates: 'Updates', calls: 'Calls' };
  $('side-title').textContent = titles[tab] || 'Chats';

  for (const id of ['tab-chats', 'tab-updates', 'tab-calls']) {
    const btn = $(id);
    btn?.classList.toggle('active', btn.dataset.tab === tab);
  }
  $('chats-pane').hidden = tab !== 'chats';
  $('updates-list').hidden = tab !== 'updates';
  $('calls-list').hidden = tab !== 'calls';

  if (tab === 'chats') renderChats();
  else if (tab === 'updates') { renderUpdates(); loadUpdates(); }
  else if (tab === 'calls') { renderCalls(); loadCalls(); }
}

document.querySelectorAll('[data-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

$('back-btn')?.addEventListener('click', () => closeChat(false));
$('blocked-delete-btn')?.addEventListener('click', () => deleteCurrentChat());
$('blocked-unblock-btn')?.addEventListener('click', () => toggleBlockCurrent(false));

window.addEventListener('popstate', () => {
  if (!$('rx-list-modal').hidden) { closeReactionsPopup(); return; }
  if (!$('lightbox').hidden) { closeLightbox(); return; }
  if (!$('status-viewer').hidden) { closeStatusViewer(); return; }
  if (!$('new-chat-dialog').hidden) { closeNewChat(); return; }
  if (isChatInfoOpen()) { closeChatInfo(); return; }
  if (state.selectMode) { setSelectMode(false); return; }
  if (state.currentJid && isTouchDevice()) closeChat(true);
});

/* ── Theme Toggle (Official WhatsApp Dark / Light) ──────────────────────── */
function syncThemeIcons() {
  const ico = getTheme() === 'dark' ? 'sun' : 'moon';
  const desk = $('theme-icon');
  const mob = $('mobile-theme-btn');
  if (desk) desk.innerHTML = iconHtml(ico);
  if (mob) mob.innerHTML = iconHtml(ico);
}

function toggleTheme() {
  setTheme(getTheme() === 'dark' ? 'light' : 'dark');
  syncThemeIcons();
}

$('theme-toggle')?.addEventListener('click', toggleTheme);
$('mobile-theme-btn')?.addEventListener('click', toggleTheme);

/* ── Logout & Reload ────────────────────────────────────────────────────── */
async function doLogout() {
  try { await postJson('/api/logout', {}); } catch (_) {}
  window.location.replace('/login');
}

$('logout')?.addEventListener('click', doLogout);
$('mobile-logout-btn')?.addEventListener('click', doLogout);
$('sync-btn')?.addEventListener('click', () => triggerSync());
$('lo-reload')?.addEventListener('click', () => window.location.reload());

/* ── Mobile Keyboard VisualViewport Stability ───────────────────────────── */
if (window.visualViewport) {
  const syncViewport = () => {
    document.documentElement.style.setProperty('--vvh', `${Math.round(window.visualViewport.height)}px`);
  };
  syncViewport();
  window.visualViewport.addEventListener('resize', syncViewport);
}

/* ── Wire Submodules ────────────────────────────────────────────────────── */
initChatList({
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onChatsUpdated: syncHeadStatusRing,
});

initMessages({
  onReply: setReply,
  onEdit: setEditing,
  onForward: openForwardModal,
  onInfo: openInfoModal,
  onComposerUpdate: updateComposerState,
  onBlockSync: syncChatInfoBlocked,
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onToggleBlock: toggleBlockCurrent,
});

initComposer({
  onAfterSend: () => { loadMessages(true); loadChats(); },
  onRenderMessages: renderMessages,
});

initModals({
  onOpenChat: openChat,
  onStatusPosted: () => { loadUpdates(); loadChats(); },
  onStatusViewed: () => { loadUpdates(); loadChats(true); },
});

initChatInfo({
  onOpenChat: openChat,
  onOpenStatus: openStatusViewer,
  onCloseChat: () => closeChat(false),
  onOpenSearch: openInChatSearch,
  onToggleSelectMode: setSelectMode,
  onToggleBlock: toggleBlockCurrent,
  onDeleteChat: deleteCurrentChat,
  onJumpToMessage: jumpToMessage,
  onOpenLightbox: openLightbox,
  onChatsChanged: () => loadChats(true),
  onMessagesChanged: () => loadMessages(true),
});

/* ── Real-Time SSE Event Stream + Light Safety-Net Fallback ─────────────── */
let msgDebounce = null;
let chatDebounce = null;

function scheduleMessagesRefresh() {
  if (!state.currentJid) return;
  clearTimeout(msgDebounce);
  msgDebounce = setTimeout(() => loadMessages(), 80);
}

function scheduleChatsRefresh() {
  clearTimeout(chatDebounce);
  chatDebounce = setTimeout(() => loadChats(), 160);
}

const sse = createEventStream({
  onConnection: (open) => { state.sseConnected = open; },
  message: (payload) => {
    const su = payload?.statusUpdate;
    if (su?.id && typeof su.status === 'number') {
      applyLiveChatStatus(payload.jid, su.id, su.status);
      applyLiveStatusUpdate(payload.jid, su.id, su.status);
    }
    scheduleChatsRefresh();
    if (!state.currentJid || !payload?.jid || payload.jid === state.currentJid) {
      scheduleMessagesRefresh();
    }
  },
  chats: (payload) => {
    const su = payload?.statusUpdate;
    if (su?.id && typeof su.status === 'number') {
      applyLiveChatStatus(payload.jid, su.id, su.status);
      applyLiveStatusUpdate(payload.jid, su.id, su.status);
    }
    scheduleChatsRefresh();
    if (payload?.blocklist && state.currentJid) scheduleMessagesRefresh();
  },
  presence: (payload) => {
    if (state.currentJid && (!payload?.jid || payload.jid === state.currentJid)) {
      scheduleMessagesRefresh();
    }
  },
  calls: () => loadCalls(),
  updates: () => loadUpdates(),
  status: () => loadStatus(),
});
sse.connect();

// Adaptive background sync: quiet when SSE is healthy, fast if SSE drops
setInterval(() => {
  if (document.hidden) return;
  loadStatus();
  loadChats();
  if (state.tab === 'updates') loadUpdates();
  if (state.tab === 'calls') loadCalls();
}, 15000);

setInterval(() => {
  if (document.hidden || !state.currentJid) return;
  if (!state.sseConnected || state.pending.length > 0) loadMessages();
}, 2500);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    loadStatus();
    loadChats();
    if (state.tab === 'calls') loadCalls();
    if (state.currentJid) loadMessages();
  }
});

// Initial boot
loadStatus();
loadChats(true);
loadUpdates();
loadCalls();
