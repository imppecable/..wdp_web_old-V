// Chat Header 3-Dot Menu & Right-Hand Contact Info / Group Info Drawer
import { $, el, fmtTime, fmtBytes, createAvatar, toast } from './dom.js';
import { api, postJson } from './api.js';
import { state } from './state.js';
import { iconHtml } from './icons.js';

let callbacks = {};
let membersExpanded = false;
let memberFilterOpen = false;
let memberQuery = '';
let subView = null; // null | 'media' | 'starred'
let mediaTab = 'media'; // 'media' | 'docs' | 'links'
let cachedMedia = null;
let cachedStarred = null;
let infoGen = 0;

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDisappearing(sec) {
  const n = Number(sec) || 0;
  if (!n) return 'Off';
  if (n <= 86400) return '24 hours';
  if (n <= 604800) return '7 days';
  return '90 days';
}

function formatCreatedDate(tsMs) {
  if (!tsMs) return '';
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '';
  const datePart = d.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: 'numeric' });
  const timePart = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${datePart} at ${timePart}`;
}

function currentChatObj() {
  return state.chats.find((c) => c.jid === state.currentJid) || null;
}

/* ── 3-Dot Header Dropdown Menu ── */
export function closeChatHeadMenu() {
  const menu = $('chat-head-menu');
  if (menu) menu.hidden = true;
  const btn = $('head-menu');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

async function toggleFavorite(jid, nextFav) {
  const action = nextFav ? 'favorite' : 'unfavorite';
  try {
    await postJson('/api/chat/action', { jid, action });
    const c = state.chats.find((x) => x.jid === jid);
    if (c) c.favorite = nextFav;
    if (state.infoData && state.infoData.jid === jid) state.infoData.favorite = nextFav;
    toast(nextFav ? 'Added to Favorites' : 'Removed from Favorites');
    callbacks.onChatsChanged?.();
    if (state.infoOpen && state.infoData?.jid === jid && !subView) renderInfoBody();
  } catch (err) {
    toast(err?.message || 'Could not update Favorites');
  }
}

export function openMuteModal(jid) {
  const modal = $('mute-modal');
  if (!modal) return;
  modal.dataset.jid = jid || state.currentJid || '';
  modal.hidden = false;
}

async function unmuteChat(jid) {
  try {
    await postJson('/api/chat/mute', { jid, durationSec: 0 });
    const c = state.chats.find((x) => x.jid === jid);
    if (c) c.muted = false;
    if (state.infoData && state.infoData.jid === jid) {
      state.infoData.muted = false;
      state.infoData.muteEnd = 0;
    }
    toast('Notifications unmuted');
    callbacks.onChatsChanged?.();
    if (state.infoOpen && state.infoData?.jid === jid && !subView) renderInfoBody();
  } catch (err) {
    toast(err?.message || 'Could not unmute chat');
  }
}

async function clearChat(jid, name) {
  if (!confirm(`Clear all messages in "${name || 'this chat'}"?\n\nThis clears the messages while keeping the chat in your list.`)) {
    return;
  }
  try {
    await postJson('/api/chat/clear', { jid });
    toast('Chat cleared');
    if (state.currentJid === jid) {
      state.memory = [];
      state.history = [];
      state.pinnedMessage = null;
      callbacks.onMessagesChanged?.();
    }
    callbacks.onChatsChanged?.();
    if (state.infoOpen && state.infoData?.jid === jid) openChatInfo(jid, { force: true });
  } catch (err) {
    toast(err?.message || 'Could not clear chat');
  }
}

async function exitGroup(jid, name) {
  if (!confirm(`Exit "${name || 'this group'}"?\n\nYou will no longer receive messages from this group.`)) {
    return;
  }
  try {
    await postJson('/api/group/leave', { jid });
    toast('You exited the group');
    closeChatInfo();
    callbacks.onChatsChanged?.();
    callbacks.onMessagesChanged?.();
  } catch (err) {
    toast(err?.message || 'Could not exit group');
  }
}

export function openChatHeadMenu() {
  if (!state.currentJid) return;
  const menu = $('chat-head-menu');
  const btn = $('head-menu');
  if (!menu || !btn) return;
  if (!menu.hidden) {
    closeChatHeadMenu();
    return;
  }

  const jid = state.currentJid;
  const chat = currentChatObj();
  const isGroup = jid.endsWith('@g.us');
  const isChannel = jid.endsWith('@newsletter');
  const isMuted = !!(state.infoData?.jid === jid ? state.infoData.muted : chat?.muted);
  const isFav = !!(state.infoData?.jid === jid ? state.infoData.favorite : chat?.favorite);
  const isBlocked = !!state.currentBlocked;
  const name = state.currentName || chat?.name || jid.split('@')[0];

  const items = [];
  if (isGroup && !state.currentSuspended) {
    items.push({ label: 'Add member', icon: 'userPlus', fn: () => openAddMemberModal(jid) });
  }
  items.push({
    label: isGroup ? 'Group info' : (isChannel ? 'Channel info' : 'Contact info'),
    icon: 'info',
    fn: () => openChatInfo(jid),
  });
  items.push({ label: 'Search', icon: 'search', fn: () => callbacks.onOpenSearch?.() });
  if (!isChannel) {
    items.push({
      label: state.selectMode ? 'Cancel selection' : 'Select messages',
      icon: 'checkSquare',
      fn: () => callbacks.onToggleSelectMode?.(!state.selectMode),
    });
  }
  items.push({
    label: isMuted ? 'Unmute notifications' : 'Mute notifications',
    icon: isMuted ? 'bell' : 'bellOff',
    fn: () => (isMuted ? unmuteChat(jid) : openMuteModal(jid)),
  });
  items.push({
    label: isFav ? 'Remove from Favorites' : 'Add to Favorites',
    icon: isFav ? 'heartFilled' : 'heart',
    fn: () => toggleFavorite(jid, !isFav),
  });
  items.push({ label: 'Close chat', icon: 'xCircle', fn: () => callbacks.onCloseChat?.() });

  items.push({ divider: true });

  if (!isChannel) {
    items.push({ label: 'Clear chat', icon: 'minusCircle', fn: () => clearChat(jid, name) });
  }
  if (isGroup) {
    items.push({ label: 'Exit group', icon: 'exitGroup', danger: true, fn: () => exitGroup(jid, name) });
  } else if (!isChannel) {
    items.push({
      label: isBlocked ? `Unblock ${name}` : `Block ${name}`,
      icon: 'block',
      danger: !isBlocked,
      fn: () => callbacks.onToggleBlock?.(),
    });
    items.push({ label: 'Delete chat', icon: 'trash', danger: true, fn: () => callbacks.onDeleteChat?.() });
  }

  menu.innerHTML = '';
  for (const item of items) {
    if (item.divider) {
      menu.appendChild(el('div', 'menu-sep'));
      continue;
    }
    const b = el('button', 'menu-item' + (item.danger ? ' danger' : ''));
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `<span class="menu-ico">${iconHtml(item.icon)}</span><span>${esc(item.label)}</span>`;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeChatHeadMenu();
      item.fn();
    });
    menu.appendChild(b);
  }

  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');

  const rect = btn.getBoundingClientRect();
  const mw = menu.offsetWidth || 232;
  const mh = menu.offsetHeight || 340;
  let left = rect.right - mw;
  if (left < 8) left = 8;
  if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 10) top = Math.max(8, window.innerHeight - mh - 10);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/* ── Add Member Modal ── */
let addMemberContacts = [];

export async function openAddMemberModal(jid) {
  const targetJid = jid || state.currentJid;
  if (!targetJid || !targetJid.endsWith('@g.us')) return;
  const modal = $('add-member-modal');
  const input = $('add-member-search');
  if (!modal || !input) return;
  modal.dataset.jid = targetJid;
  input.value = '';
  modal.hidden = false;
  renderAddMemberList('');
  setTimeout(() => input.focus(), 50);

  if (!state.people) {
    try {
      const res = await api('/api/contacts');
      if (res?.ok) state.people = res.contacts || [];
    } catch (_) {}
  }
  addMemberContacts = (state.people || []).filter((c) => c?.jid && !c.jid.endsWith('@g.us') && !c.jid.endsWith('@newsletter'));
  renderAddMemberList(input.value);
}

function renderAddMemberList(query) {
  const list = $('add-member-list');
  const modal = $('add-member-modal');
  if (!list || !modal) return;
  const groupJid = modal.dataset.jid || state.currentJid;
  const q = String(query || '').trim().toLowerCase();
  const digitsOnly = q.replace(/\D/g, '');
  const existing = new Set((state.infoData?.jid === groupJid ? state.infoData.members : []).map((m) => m.jid));

  list.innerHTML = '';

  if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
    const directRow = el('button', 'pick-row add-direct-row');
    directRow.type = 'button';
    directRow.innerHTML = `
      <span class="ci-add-circle">${iconHtml('userPlus')}</span>
      <span class="pick-name">Add +${esc(digitsOnly)}</span>
    `;
    directRow.addEventListener('click', () => addMemberToGroup(groupJid, `${digitsOnly}@s.whatsapp.net`, `+${digitsOnly}`));
    list.appendChild(directRow);
  }

  const matches = addMemberContacts.filter((c) => {
    if (existing.has(c.jid)) return false;
    if (!q) return true;
    return (c.name || '').toLowerCase().includes(q) || (c.number || '').includes(digitsOnly || q);
  }).slice(0, 60);

  if (!matches.length && digitsOnly.length < 7) {
    const empty = el('div', 'empty-list-msg',
      q ? 'No matching contacts. Enter a full phone number with country code to add directly.' : 'Loading contacts…'
    );
    list.appendChild(empty);
    return;
  }

  for (const c of matches) {
    const row = el('button', 'pick-row');
    row.type = 'button';
    row.appendChild(createAvatar(c.jid, c.name || c.number, 'sm'));
    const txt = el('div', 'pick-meta');
    txt.innerHTML = `<div class="pick-name">${esc(c.name || c.number || c.jid)}</div>${c.number ? `<div class="pick-sub">${esc(c.number)}</div>` : ''}`;
    row.appendChild(txt);
    row.addEventListener('click', () => addMemberToGroup(groupJid, c.jid, c.name || c.number));
    list.appendChild(row);
  }
}

async function addMemberToGroup(groupJid, memberJid, label) {
  const modal = $('add-member-modal');
  if (modal) modal.hidden = true;
  toast(`Adding ${label || 'member'}…`);
  try {
    await postJson('/api/group/participants', { jid: groupJid, participants: [memberJid], action: 'add' });
    toast(`Added ${label || 'member'}`);
    if (state.infoOpen && state.infoData?.jid === groupJid) {
      openChatInfo(groupJid, { force: true });
    }
  } catch (err) {
    toast(err?.message || 'Could not add member');
  }
}

/* ── Contact Info / Group Info Right-Hand Drawer ── */
export function isChatInfoOpen() {
  return !!state.infoOpen;
}

export function closeChatInfo() {
  state.infoOpen = false;
  subView = null;
  const drawer = $('chat-info-drawer');
  if (drawer) drawer.hidden = true;
  $('app')?.classList.remove('info-open');
}

export async function openChatInfo(jid, opts = {}) {
  const targetJid = jid || state.currentJid;
  if (!targetJid) return;
  closeChatHeadMenu();

  const drawer = $('chat-info-drawer');
  const titleEl = $('ci-title');
  const body = $('ci-body');
  if (!drawer || !body) return;

  const isGroup = targetJid.endsWith('@g.us');
  const isChannel = targetJid.endsWith('@newsletter');
  subView = null;
  if (!opts.keepExpanded) {
    membersExpanded = false;
    memberFilterOpen = false;
    memberQuery = '';
  }
  cachedMedia = null;
  cachedStarred = null;

  state.infoOpen = true;
  drawer.hidden = false;
  $('app')?.classList.add('info-open');
  if (titleEl) titleEl.textContent = isGroup ? 'Group info' : (isChannel ? 'Channel info' : 'Contact info');

  if (!state.infoData || state.infoData.jid !== targetJid || opts.force) {
    body.innerHTML = `<div class="ci-loading"><span class="spinner"></span><span>Loading info…</span></div>`;
  } else {
    renderInfoBody();
  }

  const gen = ++infoGen;
  try {
    const res = await api(`/api/chat/info?jid=${encodeURIComponent(targetJid)}`);
    if (gen !== infoGen || !state.infoOpen) return;
    state.infoData = res;
    renderInfoBody();
  } catch (err) {
    if (gen !== infoGen || !state.infoOpen) return;
    body.innerHTML = `<div class="ci-loading"><span>${esc(err?.message || 'Could not load chat info')}</span></div>`;
  }
}

function renderSubViewHeader(title) {
  const titleEl = $('ci-title');
  const closeBtn = $('ci-close');
  if (titleEl) titleEl.textContent = title;
  if (closeBtn) {
    closeBtn.dataset.subBack = '1';
    closeBtn.innerHTML = iconHtml('back');
    closeBtn.setAttribute('aria-label', 'Back');
    closeBtn.title = 'Back';
  }
}

function restoreMainDrawerHeader() {
  const d = state.infoData;
  const titleEl = $('ci-title');
  const closeBtn = $('ci-close');
  if (titleEl) {
    titleEl.textContent = d?.isGroup ? 'Group info' : (d?.isChannel ? 'Channel info' : 'Contact info');
  }
  if (closeBtn) {
    delete closeBtn.dataset.subBack;
    closeBtn.innerHTML = iconHtml('close');
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.title = 'Close';
  }
}

async function openMediaSubView(initialTab = 'media') {
  const d = state.infoData;
  if (!d) return;
  subView = 'media';
  mediaTab = initialTab;
  renderSubViewHeader('Media, links and docs');
  const body = $('ci-body');
  if (!cachedMedia) {
    body.innerHTML = `<div class="ci-loading"><span class="spinner"></span><span>Loading media…</span></div>`;
    try {
      const res = await api(`/api/chat/media?jid=${encodeURIComponent(d.jid)}&limit=150`);
      if (subView !== 'media') return;
      cachedMedia = res;
    } catch (_) {
      if (subView !== 'media') return;
      cachedMedia = { media: [], docs: [], links: [] };
    }
  }
  renderMediaSubView();
}

function renderMediaSubView() {
  const body = $('ci-body');
  const data = cachedMedia || { media: [], docs: [], links: [] };
  body.innerHTML = `
    <div class="ci-tabs" role="tablist">
      <button type="button" class="ci-tab ${mediaTab === 'media' ? 'active' : ''}" data-mtab="media">Media (${data.media.length})</button>
      <button type="button" class="ci-tab ${mediaTab === 'docs' ? 'active' : ''}" data-mtab="docs">Docs (${data.docs.length})</button>
      <button type="button" class="ci-tab ${mediaTab === 'links' ? 'active' : ''}" data-mtab="links">Links (${data.links.length})</button>
    </div>
    <div id="ci-media-content" class="ci-media-content"></div>
  `;
  body.querySelectorAll('.ci-tab').forEach((b) => {
    b.addEventListener('click', () => {
      mediaTab = b.dataset.mtab;
      renderMediaSubView();
    });
  });

  const wrap = $('ci-media-content');
  if (mediaTab === 'media') {
    if (!data.media.length) {
      wrap.innerHTML = `<div class="ci-empty">No photos or videos in this chat yet.</div>`;
      return;
    }
    const grid = el('div', 'ci-media-grid');
    for (const item of data.media) {
      const tile = el('button', 'ci-media-tile');
      tile.type = 'button';
      if (item.kind === 'video') {
        tile.innerHTML = `<div class="ci-vid-tile">${iconHtml('play')}<span>Video</span></div>`;
      } else {
        tile.innerHTML = `<img src="${esc(item.url)}" loading="lazy" alt="">`;
      }
      tile.addEventListener('click', () => {
        callbacks.onOpenLightbox?.(item.kind === 'video' ? 'video' : 'image', item.url, item.caption || '');
      });
      grid.appendChild(tile);
    }
    wrap.appendChild(grid);
  } else if (mediaTab === 'docs') {
    if (!data.docs.length) {
      wrap.innerHTML = `<div class="ci-empty">No documents in this chat yet.</div>`;
      return;
    }
    for (const doc of data.docs) {
      const a = document.createElement('a');
      a.className = 'ci-doc-item';
      a.href = doc.url;
      a.download = doc.fileName || 'document';
      const meta = [doc.pageCount ? `${doc.pageCount} pages` : '', doc.size ? fmtBytes(doc.size) : '', doc.ts ? fmtTime(doc.ts) : ''].filter(Boolean).join(' · ');
      a.innerHTML = `
        <span class="ci-doc-ico">${iconHtml('file')}</span>
        <div class="ci-doc-body">
          <div class="ci-doc-name">${esc(doc.fileName || 'Document')}</div>
          ${meta ? `<div class="ci-doc-meta">${esc(meta)}</div>` : ''}
        </div>
      `;
      wrap.appendChild(a);
    }
  } else {
    if (!data.links.length) {
      wrap.innerHTML = `<div class="ci-empty">No links shared in this chat yet.</div>`;
      return;
    }
    for (const l of data.links) {
      const a = document.createElement('a');
      a.className = 'ci-link-item';
      a.href = l.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.innerHTML = `
        <span class="ci-doc-ico">${iconHtml('link')}</span>
        <div class="ci-doc-body">
          <div class="ci-doc-name">${esc(l.host)}</div>
          <div class="ci-doc-meta">${esc(l.text)}</div>
        </div>
      `;
      wrap.appendChild(a);
    }
  }
}

async function openStarredSubView() {
  const d = state.infoData;
  if (!d) return;
  subView = 'starred';
  renderSubViewHeader('Starred messages');
  const body = $('ci-body');
  if (!cachedStarred) {
    body.innerHTML = `<div class="ci-loading"><span class="spinner"></span><span>Loading starred messages…</span></div>`;
    try {
      const res = await api(`/api/chat/starred?jid=${encodeURIComponent(d.jid)}`);
      if (subView !== 'starred') return;
      cachedStarred = res.items || [];
    } catch (_) {
      if (subView !== 'starred') return;
      cachedStarred = [];
    }
  }
  if (!cachedStarred.length) {
    body.innerHTML = `<div class="ci-empty">No starred messages in this chat yet.<br><span class="ci-empty-sub">Star a message from its menu to save it here.</span></div>`;
    return;
  }
  body.innerHTML = '';
  const list = el('div', 'ci-starred-list');
  for (const item of cachedStarred) {
    const row = el('button', 'ci-starred-item');
    row.type = 'button';
    row.innerHTML = `
      <div class="ci-starred-top">
        <span class="ci-starred-sender">${esc(item.senderName || 'Message')}</span>
        <span class="ci-starred-ts">${esc(fmtTime(item.ts))}</span>
      </div>
      <div class="ci-starred-txt">${esc(item.text || 'Media message')}</div>
    `;
    row.addEventListener('click', () => {
      if (window.innerWidth <= 960) closeChatInfo();
      callbacks.onJumpToMessage?.(item.id);
    });
    list.appendChild(row);
  }
  body.appendChild(list);
}

async function promptMemberTag(jid, currentTag) {
  const next = prompt('Set your member tag in this group (leave blank to clear):', currentTag || '');
  if (next === null) return;
  const clean = String(next).trim().slice(0, 30);
  try {
    await postJson('/api/group/member-label', { jid, label: clean });
    toast(clean ? `Member tag set to "${clean}"` : 'Member tag cleared');
    if (state.infoData && state.infoData.jid === jid) {
      state.infoData.myMemberLabel = clean;
      const meRow = (state.infoData.members || []).find((m) => m.me);
      if (meRow) meRow.memberLabel = clean;
      renderInfoBody();
    }
    callbacks.onMessagesChanged?.();
  } catch (err) {
    toast(err?.message || 'Could not update member tag');
  }
}

function showMemberActionMenu(anchorEl, groupJid, member, amAdmin) {
  const menu = $('chat-head-menu');
  if (!menu) return;
  const items = [];
  if (member.jid && !member.me) {
    items.push({
      label: `Message ${member.name}`,
      icon: 'chats',
      fn: () => {
        if (window.innerWidth <= 960) closeChatInfo();
        callbacks.onOpenChat?.(member.jid, member.name, false);
      },
    });
  }
  if (amAdmin && !member.me) {
    items.push({
      label: member.admin ? 'Dismiss as admin' : 'Make group admin',
      icon: 'shield',
      fn: async () => {
        try {
          const act = member.admin ? 'demote' : 'promote';
          await postJson('/api/group/participants', { jid: groupJid, participants: [member.jid], action: act });
          toast(member.admin ? `Dismissed ${member.name} as admin` : `${member.name} is now a group admin`);
          openChatInfo(groupJid, { force: true, keepExpanded: true });
        } catch (err) {
          toast(err?.message || 'Action failed');
        }
      },
    });
    items.push({
      label: `Remove ${member.name}`,
      icon: 'minusCircle',
      danger: true,
      fn: async () => {
        if (!confirm(`Remove ${member.name} from this group?`)) return;
        try {
          await postJson('/api/group/participants', { jid: groupJid, participants: [member.jid], action: 'remove' });
          toast(`Removed ${member.name}`);
          openChatInfo(groupJid, { force: true, keepExpanded: true });
        } catch (err) {
          toast(err?.message || 'Could not remove member');
        }
      },
    });
  }
  if (!items.length) return;

  menu.innerHTML = '';
  for (const item of items) {
    const b = el('button', 'menu-item' + (item.danger ? ' danger' : ''));
    b.type = 'button';
    b.innerHTML = `<span class="menu-ico">${iconHtml(item.icon)}</span><span>${esc(item.label)}</span>`;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeChatHeadMenu();
      item.fn();
    });
    menu.appendChild(b);
  }
  menu.hidden = false;
  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 215;
  const mh = menu.offsetHeight || 140;
  let left = Math.min(r.right - mw, window.innerWidth - mw - 10);
  if (left < 8) left = 8;
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 10) top = Math.max(8, r.top - mh - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function makeInfoRow({ icon, label, sub, rightText, chevron, danger, onClick }) {
  const btn = el('button', 'ci-row' + (danger ? ' danger' : '') + (!onClick ? ' static' : ''));
  btn.type = 'button';
  btn.innerHTML = `
    <span class="ci-row-ico">${iconHtml(icon)}</span>
    <span class="ci-row-text">
      <span class="ci-row-label">${esc(label)}</span>
      ${sub ? `<span class="ci-row-sub">${esc(sub)}</span>` : ''}
    </span>
    ${rightText ? `<span class="ci-row-right">${esc(rightText)}</span>` : ''}
    ${chevron ? `<span class="ci-row-chev">${iconHtml('chevronRight')}</span>` : ''}
  `;
  if (onClick) btn.addEventListener('click', onClick);
  else btn.disabled = true;
  return btn;
}

function renderInfoBody() {
  const d = state.infoData;
  const body = $('ci-body');
  if (!d || !body) return;
  restoreMainDrawerHeader();
  body.innerHTML = '';

  /* 1. Hero section: Large avatar, Name, Phone / Group count, Quick Action Circles */
  const hero = el('section', 'ci-section ci-hero');

  const avWrap = el('div', 'ci-hero-avatar');
  const av = createAvatar(d.jid, d.name, 'xl');
  if (!d.isGroup && !d.isChannel && d.hasStatus) {
    av.classList.add('has-status');
    if (d.statusViewed) av.classList.add('status-viewed');
    av.title = `View ${d.name || d.jid}'s status`;
  }
  av.addEventListener('click', () => {
    if (!d.isGroup && !d.isChannel && d.hasStatus) {
      callbacks.onOpenStatus?.({ sender: d.jid, name: d.name });
      return;
    }
    const img = av.querySelector('img');
    if (img && img.src && img.complete && img.naturalWidth > 0) {
      callbacks.onOpenLightbox?.('image', img.src, d.name);
    }
  });
  avWrap.appendChild(av);
  hero.appendChild(avWrap);

  hero.appendChild(el('h3', 'ci-hero-name', d.name || d.jid));

  let subText = '';
  if (d.isGroup) {
    const count = d.memberCount || (d.members || []).length;
    subText = `Group · ${count} ${count === 1 ? 'member' : 'members'}`;
  } else if (d.phone) {
    subText = d.phone;
  } else if (d.isChannel) {
    subText = 'Channel';
  }
  if (subText) hero.appendChild(el('div', 'ci-hero-sub', subText));

  const actions = el('div', 'ci-hero-actions');
  if (d.isGroup && d.canAddMembers) {
    const addBtn = el('button', 'ci-circle-btn');
    addBtn.type = 'button';
    addBtn.innerHTML = `<span class="ci-circle-ico">${iconHtml('userPlus')}</span><span>Add</span>`;
    addBtn.addEventListener('click', () => openAddMemberModal(d.jid));
    actions.appendChild(addBtn);
  }
  const searchBtn = el('button', 'ci-circle-btn');
  searchBtn.type = 'button';
  searchBtn.innerHTML = `<span class="ci-circle-ico">${iconHtml('search')}</span><span>Search</span>`;
  searchBtn.addEventListener('click', () => {
    if (window.innerWidth <= 960) closeChatInfo();
    callbacks.onOpenSearch?.();
  });
  actions.appendChild(searchBtn);
  hero.appendChild(actions);
  body.appendChild(hero);

  /* 2. About / Group Description */
  if (d.isGroup && d.desc) {
    const descSec = el('section', 'ci-section ci-about');
    descSec.innerHTML = `<div class="ci-label">Description</div><div class="ci-desc-text">${esc(d.desc)}</div>`;
    body.appendChild(descSec);
  } else if (!d.isGroup && !d.isChannel && d.about) {
    const aboutSec = el('section', 'ci-section ci-about');
    aboutSec.innerHTML = `<div class="ci-label">About</div><div class="ci-desc-text">${esc(d.about)}</div>`;
    body.appendChild(aboutSec);
  }

  /* 3. Media, links and docs */
  const mediaSec = el('section', 'ci-section');
  mediaSec.appendChild(makeInfoRow({
    icon: 'folderMedia',
    label: 'Media, links and docs',
    rightText: String(d.mediaCount || 0),
    chevron: true,
    onClick: () => openMediaSubView('media'),
  }));
  if (Array.isArray(d.mediaPreview) && d.mediaPreview.length) {
    const strip = el('div', 'ci-thumb-strip');
    for (const m of d.mediaPreview.slice(0, 6)) {
      const t = el('button', 'ci-thumb');
      t.type = 'button';
      if (m.kind === 'video') {
        t.innerHTML = `<span class="ci-thumb-vid">${iconHtml('play')}</span>`;
      } else {
        t.innerHTML = `<img src="${esc(m.url)}" loading="lazy" alt="">`;
      }
      t.addEventListener('click', () => {
        callbacks.onOpenLightbox?.(m.kind === 'video' ? 'video' : 'image', m.url, m.caption || '');
      });
      strip.appendChild(t);
    }
    mediaSec.appendChild(strip);
  }
  body.appendChild(mediaSec);

  /* 4. Settings rows (Starred, Notifications, Disappearing, Encryption) */
  const setSec = el('section', 'ci-section');
  setSec.appendChild(makeInfoRow({
    icon: 'star',
    label: 'Starred messages',
    rightText: d.starredCount ? String(d.starredCount) : '',
    chevron: true,
    onClick: () => openStarredSubView(),
  }));
  setSec.appendChild(makeInfoRow({
    icon: d.muted ? 'bellOff' : 'bell',
    label: 'Notification settings',
    sub: d.muted ? 'Muted — tap to unmute' : 'On',
    chevron: true,
    onClick: () => (d.muted ? unmuteChat(d.jid) : openMuteModal(d.jid)),
  }));
  setSec.appendChild(makeInfoRow({
    icon: 'timer',
    label: 'Disappearing messages',
    sub: formatDisappearing(d.disappearingDuration),
  }));
  setSec.appendChild(makeInfoRow({
    icon: 'lock',
    label: 'Encryption',
    sub: 'Messages are end-to-end encrypted.',
  }));
  body.appendChild(setSec);

  /* 5A. Group Members Section */
  if (d.isGroup) {
    const members = Array.isArray(d.members) ? d.members : [];
    const totalMembers = d.memberCount || members.length;
    const memSec = el('section', 'ci-section ci-members-sec');

    const memHead = el('div', 'ci-sec-head');
    memHead.innerHTML = `<span class="ci-sec-title">${totalMembers} ${totalMembers === 1 ? 'member' : 'members'}</span>`;
    const mSearchBtn = el('button', 'icon-btn sm');
    mSearchBtn.type = 'button';
    mSearchBtn.title = 'Search members';
    mSearchBtn.setAttribute('aria-label', 'Search members');
    mSearchBtn.innerHTML = iconHtml('search');
    mSearchBtn.addEventListener('click', () => {
      memberFilterOpen = !memberFilterOpen;
      if (!memberFilterOpen) memberQuery = '';
      renderInfoBody();
      if (memberFilterOpen) setTimeout(() => $('ci-member-search')?.focus(), 30);
    });
    memHead.appendChild(mSearchBtn);
    memSec.appendChild(memHead);

    const listWrap = el('div', 'ci-member-list');

    if (memberFilterOpen) {
      const box = el('div', 'ci-member-search-wrap');
      box.innerHTML = `<input id="ci-member-search" type="search" class="ci-member-search" placeholder="Search members…" value="${esc(memberQuery)}" autocomplete="off">`;
      memSec.appendChild(box);
      const inp = box.querySelector('input');
      inp.addEventListener('input', () => {
        memberQuery = inp.value;
        renderMembersList(listWrap, d, members);
      });
    }

    if (d.canAddMembers) {
      const addRow = el('button', 'ci-member-row ci-add-member-row');
      addRow.type = 'button';
      addRow.innerHTML = `
        <span class="ci-add-circle">${iconHtml('userPlus')}</span>
        <span class="ci-member-name">Add member</span>
      `;
      addRow.addEventListener('click', () => openAddMemberModal(d.jid));
      memSec.appendChild(addRow);
    }

    memSec.appendChild(listWrap);
    renderMembersList(listWrap, d, members);
    body.appendChild(memSec);
  }

  /* 5B. Groups in Common (for DMs) */
  if (!d.isGroup && !d.isChannel && Array.isArray(d.commonGroups)) {
    const cgSec = el('section', 'ci-section');
    const n = d.commonGroups.length;
    const head = el('div', 'ci-sec-head');
    head.innerHTML = `<span class="ci-sec-title">${n} ${n === 1 ? 'group' : 'groups'} in common</span>`;
    cgSec.appendChild(head);

    if (!n) {
      cgSec.appendChild(el('div', 'ci-empty-inline', 'No groups in common'));
    } else {
      for (const g of d.commonGroups) {
        const row = el('button', 'ci-member-row');
        row.type = 'button';
        row.appendChild(createAvatar(g.jid, g.name, 'sm'));
        const info = el('div', 'ci-member-info');
        info.innerHTML = `
          <div class="ci-member-top"><span class="ci-member-name">${esc(g.name)}</span></div>
          ${g.participantsPreview ? `<div class="ci-member-sub">${esc(g.participantsPreview)}</div>` : ''}
        `;
        row.appendChild(info);
        row.addEventListener('click', () => {
          if (window.innerWidth <= 960) closeChatInfo();
          callbacks.onOpenChat?.(g.jid, g.name, true);
        });
        cgSec.appendChild(row);
      }
    }
    body.appendChild(cgSec);
  }

  /* 6. Danger / Utility Actions Section */
  const actSec = el('section', 'ci-section');
  actSec.appendChild(makeInfoRow({
    icon: d.favorite ? 'heartFilled' : 'heart',
    label: d.favorite ? 'Remove from Favorites' : 'Add to Favorites',
    onClick: () => toggleFavorite(d.jid, !d.favorite),
  }));
  if (!d.isChannel) {
    actSec.appendChild(makeInfoRow({
      icon: 'minusCircle',
      label: 'Clear chat',
      onClick: () => clearChat(d.jid, d.name),
    }));
  }
  if (d.isGroup) {
    actSec.appendChild(makeInfoRow({
      icon: 'exitGroup',
      label: 'Exit group',
      danger: true,
      onClick: () => exitGroup(d.jid, d.name),
    }));
  } else if (!d.isChannel) {
    actSec.appendChild(makeInfoRow({
      icon: 'block',
      label: d.blocked ? `Unblock ${d.name}` : `Block ${d.name}`,
      danger: !d.blocked,
      onClick: async () => {
        await callbacks.onToggleBlock?.();
        if (state.infoOpen && state.infoData?.jid === d.jid) {
          state.infoData.blocked = !!state.currentBlocked;
          renderInfoBody();
        }
      },
    }));
    actSec.appendChild(makeInfoRow({
      icon: 'trash',
      label: 'Delete chat',
      danger: true,
      onClick: () => callbacks.onDeleteChat?.(),
    }));
  }
  body.appendChild(actSec);

  /* 7. Group Creation Footer */
  if (d.isGroup && (d.createdBy || d.creation)) {
    const byPart = d.createdBy ? `by ${d.createdBy}` : '';
    const onPart = d.creation ? `, on ${formatCreatedDate(d.creation)}` : '';
    body.appendChild(el('div', 'ci-created-foot', `Group created ${byPart}${onPart}`.replace(/\s+,/, ',').trim()));
  }
}

function renderMembersList(container, d, allMembers) {
  container.innerHTML = '';
  const q = memberQuery.trim().toLowerCase();
  const filtered = q
    ? allMembers.filter((m) =>
        (m.name || '').toLowerCase().includes(q)
        || (m.phone || '').toLowerCase().includes(q)
        || (m.memberLabel || '').toLowerCase().includes(q)
      )
    : allMembers;

  const limit = (membersExpanded || q) ? filtered.length : 10;
  const visible = filtered.slice(0, limit);

  for (const m of visible) {
    const row = el('div', 'ci-member-row' + (m.me ? ' is-me' : ''));
    row.setAttribute('role', 'button');
    row.tabIndex = 0;

    const av = createAvatar(m.jid, m.name, 'sm');
    if (m.hasStatus) {
      av.classList.add('has-status');
      if (m.statusViewed) av.classList.add('status-viewed');
      av.title = `View ${m.name}'s status`;
      av.addEventListener('click', (e) => {
        e.stopPropagation();
        callbacks.onOpenStatus?.({ sender: m.jid, name: m.name });
      });
    }
    row.appendChild(av);

    const info = el('div', 'ci-member-info');
    const top = el('div', 'ci-member-top');
    top.appendChild(el('span', 'ci-member-name', m.me ? 'You' : (m.isPush ? `~ ${m.name}` : m.name)));

    if (m.admin) {
      top.appendChild(el('span', 'ci-admin-pill', 'Group admin'));
    }
    info.appendChild(top);

    const sub = el('div', 'ci-member-sub');
    if (m.me) {
      const tagBtn = el('button', 'ci-tag-link', m.memberLabel ? `Tag: ${m.memberLabel}` : 'Add member tag');
      tagBtn.type = 'button';
      tagBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        promptMemberTag(d.jid, m.memberLabel);
      });
      sub.appendChild(tagBtn);
    } else {
      const parts = [];
      if (m.memberLabel) parts.push(m.memberLabel);
      if (m.about) parts.push(m.about);
      else if (m.phone && m.phone !== m.name) parts.push(m.phone);
      sub.textContent = parts.join(' · ');
    }
    if (sub.childNodes.length || sub.textContent) info.appendChild(sub);
    row.appendChild(info);

    if (!m.me) {
      row.addEventListener('click', () => showMemberActionMenu(row, d.jid, m, d.amAdmin));
    } else {
      row.addEventListener('click', () => promptMemberTag(d.jid, m.memberLabel));
    }
    container.appendChild(row);
  }

  if (!q && filtered.length > limit) {
    const more = el('button', 'ci-view-all');
    more.type = 'button';
    more.innerHTML = `<span class="ci-view-ico">${iconHtml('chevronDown')}</span><span>View all (${filtered.length - limit} more)</span>`;
    more.addEventListener('click', () => {
      membersExpanded = true;
      renderMembersList(container, d, allMembers);
    });
    container.appendChild(more);
  }

  if (!visible.length) {
    container.appendChild(el('div', 'ci-empty-inline', 'No matching members'));
  }
}

/* ── Bootstrap Wiring ── */
export function initChatInfo(cbs = {}) {
  callbacks = cbs;

  const profile = $('head-profile');
  if (profile) {
    const trigger = () => {
      if (!state.currentJid) return;
      if (state.infoOpen && state.infoData?.jid === state.currentJid && !subView) {
        closeChatInfo();
      } else {
        openChatInfo(state.currentJid);
      }
    };
    profile.addEventListener('click', trigger);
    profile.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        trigger();
      }
    });
  }

  $('head-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openChatHeadMenu();
  });

  $('ci-close')?.addEventListener('click', () => {
    if (subView) {
      subView = null;
      renderInfoBody();
    } else {
      closeChatInfo();
    }
  });

  // Generic [data-close-modal] buttons & backdrop click for mute/add-member modals
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.closeModal);
      if (target) target.hidden = true;
    });
  });
  for (const id of ['mute-modal', 'add-member-modal']) {
    const m = $(id);
    m?.addEventListener('click', (e) => {
      if (e.target === m) m.hidden = true;
    });
  }

  $('mute-confirm')?.addEventListener('click', async () => {
    const modal = $('mute-modal');
    const jid = modal?.dataset.jid || state.currentJid;
    const picked = modal?.querySelector('input[name="mute-dur"]:checked');
    const durationSec = Number(picked?.value || 28800);
    if (modal) modal.hidden = true;
    if (!jid) return;
    try {
      const res = await postJson('/api/chat/mute', { jid, durationSec });
      const c = state.chats.find((x) => x.jid === jid);
      if (c) c.muted = true;
      if (state.infoData && state.infoData.jid === jid) {
        state.infoData.muted = true;
        state.infoData.muteEnd = res.muteEnd || 0;
      }
      toast('Notifications muted');
      callbacks.onChatsChanged?.();
      if (state.infoOpen && state.infoData?.jid === jid && !subView) renderInfoBody();
    } catch (err) {
      toast(err?.message || 'Could not mute notifications');
    }
  });

  $('add-member-search')?.addEventListener('input', (e) => {
    renderAddMemberList(e.target.value);
  });

  document.addEventListener('click', (e) => {
    const menu = $('chat-head-menu');
    if (menu && !menu.hidden && !menu.contains(e.target) && !$('head-menu')?.contains(e.target)) {
      closeChatHeadMenu();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeChatHeadMenu();
      const mm = $('mute-modal');
      if (mm && !mm.hidden) mm.hidden = true;
      const am = $('add-member-modal');
      if (am && !am.hidden) am.hidden = true;
    }
  });
}

export function syncChatInfoBlocked(jid, blocked) {
  if (!state.infoOpen || !state.infoData || state.infoData.jid !== jid) return;
  const next = !!blocked;
  if (state.infoData.blocked === next) return;
  state.infoData.blocked = next;
  if (!subView) renderInfoBody();
}
