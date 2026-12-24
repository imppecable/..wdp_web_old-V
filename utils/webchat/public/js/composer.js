// Composer: auto-grow textarea, Mic/Send toggle, Reply/Edit, Mentions, Emoji, Attachments, Voice & Polls

import { api, postJson } from './api.js';
import { $, el, fmtDuration, toast } from './dom.js';
import { state, MEDIA_LABELS, isTouchDevice } from './state.js';

let callbacks = {
  onAfterSend: () => {},
  onRenderMessages: () => {},
};

const EMOJI_CATS = [
  { name: 'Smileys', list: ['😀','😂','🤣','😊','😍','🥰','😘','😎','🤔','😅','😭','🥺','😤','😡','🤯','🥳','🤗','😴','🤤','🙄','😬','🫠','🤝','🙏'] },
  { name: 'Gestures', list: ['👍','👎','👏','🙌','🔥','❤️','🧡','💛','💚','💙','💜','🖤','🤍','💔','💯','✨','⚡','🎉','🎊','💪','👌','✌️','🤞','🫶'] },
  { name: 'Objects', list: ['📱','💻','🎧','📸','🎥','🎵','🎙️','📎','📌','📊','📅','⏰','✅','❌','⚠️','🚀','💡','🛠️','🌟','🎁','☕','🍕','🌍','🏠'] },
];

export function initComposer(cbs) {
  callbacks = { ...callbacks, ...cbs };
  buildEmojiPanel();
  bindComposerInput();
  bindAttachments();
  bindVoiceRecorder();
  bindPollModal();
}

export function updateComposerState() {
  const restricted = !!state.currentIsGroup && state.groupCanSend === false;
  const readOnly = !!state.readOnly;
  const blocked = !state.currentIsGroup && !readOnly && !!state.currentBlocked;
  const canSend = state.connected && !!state.currentJid && !restricted && !readOnly && !blocked;

  for (const id of ['send-text', 'send-btn', 'attach-btn', 'emoji-btn', 'mic-btn', 'head-poll']) {
    const node = $(id);
    if (node) node.disabled = !canSend;
  }
  const searchBtn = $('head-search');
  if (searchBtn) searchBtn.disabled = !(state.connected && !!state.currentJid);

  const isOwnChat = !!(state.myNumber && state.currentJid && state.currentJid.startsWith(state.myNumber + '@'));
  const blockBtn = $('head-block');
  if (blockBtn) {
    const showBlockBtn = !!state.currentJid && !state.currentIsGroup && !readOnly && !isOwnChat;
    blockBtn.hidden = !showBlockBtn;
    blockBtn.disabled = !state.connected;
    blockBtn.classList.toggle('is-blocked', blocked);
    const label = blocked ? 'Unblock contact' : 'Block contact';
    blockBtn.title = label;
    blockBtn.setAttribute('aria-label', label);
  }

  $('send-form').hidden = restricted || readOnly || blocked || !!state.rec;
  $('admin-only-bar').hidden = !restricted;
  $('readonly-bar').hidden = !readOnly;
  const blockedBar = $('blocked-bar');
  if (blockedBar) blockedBar.hidden = !blocked;
  const unblockBtn = $('blocked-unblock-btn');
  if (unblockBtn) unblockBtn.disabled = !state.connected;
  syncSendOrMicButton();
}

export function syncSendOrMicButton() {
  const input = $('send-text');
  const sendBtn = $('send-btn');
  const micBtn = $('mic-btn');
  if (!input || !sendBtn || !micBtn) return;
  const hasText = input.value.trim().length > 0 || !!state.editing;
  sendBtn.hidden = !hasText;
  micBtn.hidden = hasText;
}

function autoResizeInput() {
  const ta = $('send-text');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
}

export function setReply(m) {
  state.replyTo = m || null;
  if (m) state.editing = null;
  updateReplyBar();
  if (m) $('send-text')?.focus();
}

export function setEditing(m) {
  state.editing = m || null;
  if (m) {
    state.replyTo = null;
    const ta = $('send-text');
    ta.value = m.text || '';
    autoResizeInput();
    syncSendOrMicButton();
    ta.focus();
  }
  updateReplyBar();
}

function updateReplyBar() {
  const bar = $('reply-bar');
  if (!bar) return;
  if (state.editing) {
    bar.hidden = false;
    $('reply-name').textContent = 'Editing message';
    $('reply-text').textContent = state.editing.text || '';
  } else if (state.replyTo) {
    bar.hidden = false;
    const m = state.replyTo;
    const labelName = m.fromMe
      ? 'You'
      : ((!state.currentIsGroup && state.currentName) || m.pushName || (m.sender || '').split('@')[0] || 'Contact');
    $('reply-name').textContent = labelName;
    const voText = m.viewOnce
      ? (m.viewOnce.opened ? '① Opened' : `① ${MEDIA_LABELS[m.viewOnce.kind] || 'View once'}`)
      : '';
    $('reply-text').textContent = voText || m.text || (m.media ? MEDIA_LABELS[m.media.kind] || 'Media' : '');
  } else {
    bar.hidden = true;
  }
}

/* ── Outgoing Typing Presence ───────────────────────────────────────────── */
let typingActive = false;
let lastTypingAt = 0;
let typingIdleTimer = null;

function sendTyping(composing) {
  if (!state.currentJid || !state.connected || state.readOnly) return;
  const now = Date.now();
  if (composing && typingActive && now - lastTypingAt < 2500) return;
  typingActive = composing;
  lastTypingAt = now;
  postJson('/api/typing', { jid: state.currentJid, composing }).catch(() => {});
}

export function stopTyping() {
  clearTimeout(typingIdleTimer);
  if (typingActive) sendTyping(false);
}

/* ── Input, Send & Mentions ─────────────────────────────────────────────── */
function bindComposerInput() {
  const form = $('send-form');
  const ta = $('send-text');

  $('reply-cancel')?.addEventListener('click', () => {
    const wasEdit = !!state.editing;
    state.replyTo = null;
    state.editing = null;
    if (wasEdit) { ta.value = ''; autoResizeInput(); syncSendOrMicButton(); }
    updateReplyBar();
  });

  ta.addEventListener('input', () => {
    autoResizeInput();
    syncSendOrMicButton();
    if (ta.value.trim()) {
      sendTyping(true);
      clearTimeout(typingIdleTimer);
      typingIdleTimer = setTimeout(() => sendTyping(false), 3200);
    } else {
      stopTyping();
    }
    if (state.currentIsGroup) handleMentionAutocomplete();
  });

  // Official WhatsApp behavior: Enter sends on desktop, inserts newline on mobile touch
  ta.addEventListener('keydown', (ev) => {
    const mList = $('mention-list');
    if (mList && !mList.hidden) {
      if (handleMentionKeydown(ev)) return;
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !isTouchDevice()) {
      ev.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = ta.value.trim();
    if (!text || !state.currentJid || !state.connected) return;

    closePopovers();
    stopTyping();
    ta.value = '';
    autoResizeInput();
    syncSendOrMicButton();

    let pend = null;
    try {
      if (state.editing) {
        const id = state.editing.id;
        state.editing = null;
        updateReplyBar();
        await postJson('/api/edit', { jid: state.currentJid, msgId: id, text });
      } else {
        const body = { jid: state.currentJid, text };
        if (state.replyTo) body.quotedMsgId = state.replyTo.id;
        const mentions = collectMentions(text);
        if (mentions.length) body.mentions = mentions;

        pend = { pending: true, jid: state.currentJid, fromMe: true, text, ts: Date.now(), status: 1 };
        state.pending.push(pend);
        callbacks.onRenderMessages(true);

        const prevReply = state.replyTo;
        state.replyTo = null;
        updateReplyBar();

        try {
          await postJson('/api/send', body);
          state.mentions.clear();
        } catch (err) {
          state.replyTo = prevReply;
          updateReplyBar();
          throw err;
        }
      }
      callbacks.onAfterSend();
    } catch (err) {
      if (pend) state.pending = state.pending.filter((p) => p !== pend);
      callbacks.onRenderMessages(false);
      toast(err.message || 'Message failed to send');
    }
  });
}

/* ── Emoji Picker ───────────────────────────────────────────────────────── */
function buildEmojiPanel() {
  const panel = $('emoji-panel');
  const btn = $('emoji-btn');
  if (!panel || !btn) return;

  for (const cat of EMOJI_CATS) {
    panel.appendChild(el('div', 'emo-cat', cat.name));
    const grid = el('div', 'emo-grid');
    for (const emo of cat.list) {
      const b = el('button', '', emo);
      b.type = 'button';
      b.addEventListener('click', () => {
        insertAtCaret(emo);
        autoResizeInput();
        syncSendOrMicButton();
      });
      grid.appendChild(b);
    }
    panel.appendChild(grid);
  }

  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    $('mention-list').hidden = true;
    panel.hidden = !panel.hidden;
  });

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#emoji-panel, #emoji-btn')) panel.hidden = true;
  });
}

function insertAtCaret(str) {
  const ta = $('send-text');
  const s = ta.selectionStart ?? ta.value.length;
  const e = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + str + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + str.length;
  ta.focus();
}

export function closePopovers() {
  const ep = $('emoji-panel');
  const ml = $('mention-list');
  if (ep) ep.hidden = true;
  if (ml) ml.hidden = true;
}

/* ── Group @Mentions ────────────────────────────────────────────────────── */
let mentionMatches = [];
let mentionIdx = 0;

async function ensureMembers(jid) {
  if (state.members.has(jid)) return state.members.get(jid);
  try {
    const r = await api(`/api/groupmembers?jid=${encodeURIComponent(jid)}`);
    const list = (r.members || []).filter((m) => !m.isMe);
    state.members.set(jid, list);
    return list;
  } catch (_) {
    return [];
  }
}

async function handleMentionAutocomplete() {
  const ta = $('send-text');
  const pos = ta.selectionStart || 0;
  const before = ta.value.slice(0, pos);
  const match = /(?:^|\s)@([^\s@]{0,24})$/.exec(before);
  const listEl = $('mention-list');
  if (!match) { listEl.hidden = true; return; }

  const q = match[1].toLowerCase();
  const members = await ensureMembers(state.currentJid);
  mentionMatches = members.filter((m) =>
    (m.name || '').toLowerCase().includes(q) || (m.number || '').includes(q)
  ).slice(0, 8);
  mentionIdx = 0;

  if (!mentionMatches.length) { listEl.hidden = true; return; }
  renderMentionList();
}

function renderMentionList() {
  const listEl = $('mention-list');
  listEl.textContent = '';
  mentionMatches.forEach((m, idx) => {
    const row = el('div', 'mention-item' + (idx === mentionIdx ? ' sel' : ''));
    row.append(el('span', '', m.name || m.number || m.jid.split('@')[0]), el('small', '', m.number ? '+' + m.number : ''));
    row.addEventListener('click', () => pickMention(m));
    listEl.appendChild(row);
  });
  listEl.hidden = false;
}

function handleMentionKeydown(ev) {
  if (ev.key === 'ArrowDown') { ev.preventDefault(); mentionIdx = (mentionIdx + 1) % mentionMatches.length; renderMentionList(); return true; }
  if (ev.key === 'ArrowUp') { ev.preventDefault(); mentionIdx = (mentionIdx - 1 + mentionMatches.length) % mentionMatches.length; renderMentionList(); return true; }
  if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); pickMention(mentionMatches[mentionIdx]); return true; }
  if (ev.key === 'Escape') { $('mention-list').hidden = true; return true; }
  return false;
}

function pickMention(m) {
  if (!m) return;
  const ta = $('send-text');
  const pos = ta.selectionStart || 0;
  const before = ta.value.slice(0, pos);
  const tag = '@' + (m.number || m.jid.split('@')[0]);
  const replaced = before.replace(/@([^\s@]{0,24})$/, tag + ' ');
  ta.value = replaced + ta.value.slice(pos);
  ta.selectionStart = ta.selectionEnd = replaced.length;
  state.mentions.set(m.jid, tag);
  $('mention-list').hidden = true;
  autoResizeInput();
  syncSendOrMicButton();
  ta.focus();
}

function collectMentions(text) {
  const out = [];
  for (const [jid, tag] of state.mentions) {
    if (text.includes(tag)) out.push(jid);
  }
  return out;
}

/* ── Attachments ────────────────────────────────────────────────────────── */
function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function bindAttachments() {
  const btn = $('attach-btn');
  const inp = $('attach-input');
  btn?.addEventListener('click', () => {
    if (state.currentJid && state.connected) inp.click();
  });
  inp?.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !state.currentJid) return;
    if (file.size > 15 * 1024 * 1024) { toast('File is too large (max 15 MB)'); return; }
    toast(`Sending ${file.name}…`);
    btn.disabled = true;
    try {
      const dataUrl = await readAsDataUrl(file);
      const base64 = String(dataUrl).split(',')[1];
      const body = {
        jid: state.currentJid,
        media: { mime: file.type || 'application/octet-stream', fileName: file.name, data: base64 },
      };
      if (state.replyTo) body.quotedMsgId = state.replyTo.id;
      await postJson('/api/send', body);
      setReply(null);
      callbacks.onAfterSend();
    } catch (err) {
      toast(err.message || 'Upload failed');
    } finally {
      updateComposerState();
    }
  });
}

/* ── Voice Notes ────────────────────────────────────────────────────────── */
function pickRecorderMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  if (!window.MediaRecorder?.isTypeSupported) return '';
  return opts.find((o) => MediaRecorder.isTypeSupported(o)) || '';
}

function bindVoiceRecorder() {
  $('mic-btn')?.addEventListener('click', startRecording);
  $('rec-cancel')?.addEventListener('click', () => stopRecording(false));
  $('rec-send')?.addEventListener('click', () => stopRecording(true));
}

async function startRecording() {
  if (state.rec) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    toast('Voice recording requires HTTPS in your browser');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (_) {
    toast('Microphone permission denied');
    return;
  }
  const mime = pickRecorderMime();
  const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  state.recChunks = [];
  recorder.ondataavailable = (ev) => { if (ev.data?.size) state.recChunks.push(ev.data); };
  recorder.start(250);
  state.rec = { recorder, stream, mime: recorder.mimeType || mime || 'audio/webm' };
  state.recStart = Date.now();
  $('send-form').hidden = true;
  $('rec-bar').hidden = false;
  $('rec-time').textContent = '0:00';
  state.recTimer = setInterval(() => {
    $('rec-time').textContent = fmtDuration((Date.now() - state.recStart) / 1000);
  }, 250);
}

export function cancelRecording() {
  if (state.rec) stopRecording(false);
}

function stopRecording(send) {
  if (!state.rec) return;
  const { recorder, stream, mime } = state.rec;
  state.rec = null;
  clearInterval(state.recTimer);
  $('rec-bar').hidden = true;
  updateComposerState();

  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    if (!send || !state.recChunks.length || !state.currentJid) { state.recChunks = []; return; }
    const blob = new Blob(state.recChunks, { type: mime });
    state.recChunks = [];
    toast('Sending voice note…');
    try {
      const dataUrl = await readAsDataUrl(blob);
      const body = { jid: state.currentJid, audio: String(dataUrl).split(',')[1] };
      if (state.replyTo) body.quotedMsgId = state.replyTo.id;
      await postJson('/api/voice', body);
      setReply(null);
      callbacks.onAfterSend();
    } catch (err) {
      toast(err.message || 'Voice note failed');
    }
  };
  if (recorder.state !== 'inactive') recorder.stop();
  else recorder.onstop();
}

/* ── Poll Modal ─────────────────────────────────────────────────────────── */
function renderPollInputs(count) {
  const box = $('poll-opts');
  box.textContent = '';
  for (let i = 0; i < count; i++) {
    const inp = el('input', 'modal-input');
    inp.placeholder = `Option ${i + 1}`;
    inp.maxLength = 100;
    box.appendChild(inp);
  }
}

function bindPollModal() {
  const close = () => { $('poll-modal').hidden = true; };
  $('head-poll')?.addEventListener('click', () => {
    $('poll-q').value = '';
    $('poll-multi').checked = false;
    renderPollInputs(2);
    $('poll-modal').hidden = false;
    $('poll-q').focus();
  });
  $('poll-cancel')?.addEventListener('click', close);
  $('poll-cancel-x')?.addEventListener('click', close);
  $('poll-modal')?.addEventListener('click', (ev) => { if (ev.target === $('poll-modal')) close(); });
  $('poll-add')?.addEventListener('click', () => {
    const n = $('poll-opts').children.length;
    if (n >= 12) return;
    const inp = el('input', 'modal-input');
    inp.placeholder = `Option ${n + 1}`;
    inp.maxLength = 100;
    $('poll-opts').appendChild(inp);
    inp.focus();
  });
  $('poll-create')?.addEventListener('click', async () => {
    const name = $('poll-q').value.trim();
    const options = Array.from($('poll-opts').children).map((i) => i.value.trim()).filter(Boolean);
    if (!name) { toast('Add a poll question'); return; }
    if (options.length < 2) { toast('Add at least two options'); return; }
    try {
      await postJson('/api/poll', {
        jid: state.currentJid,
        name,
        options,
        selectableCount: $('poll-multi').checked ? 0 : 1,
      });
      close();
      callbacks.onAfterSend();
    } catch (err) {
      toast(err.message || 'Could not create poll');
    }
  });
}
