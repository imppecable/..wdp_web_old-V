// Modals & Sheets: New Chat (A-Z jump), Forward, Message Info, Status Viewer & Camera Editor

import { api, postJson } from './api.js';
import { $, el, fmtTime, fmtLastSeen, createAvatar, toast } from './dom.js';
import { state, MEDIA_LABELS, isTouchDevice } from './state.js';

let callbacks = {
  onOpenChat: () => {},
  onStatusPosted: () => {},
  onStatusViewed: () => {},
};

export function initModals(cbs) {
  callbacks = { ...callbacks, ...cbs };
  bindNewChat();
  bindForwardModal();
  bindInfoModal();
  bindStatusViewer();
  bindStatusCamera();
}

/* ── New Chat Sheet (with A-Z jump bar & direct number) ─────────────────── */
async function loadPeople() {
  try {
    state.people = await api('/api/people');
  } catch (_) {
    state.people = { frequent: [], saved: [] };
  }
}

function bindNewChat() {
  $('new-chat-open')?.addEventListener('click', openNewChat);
  $('new-chat-close')?.addEventListener('click', closeNewChat);
  $('new-chat-dialog')?.addEventListener('click', (ev) => {
    if (ev.target === $('new-chat-dialog')) closeNewChat();
  });
  $('new-chat-input')?.addEventListener('input', renderNewChatList);
}

export async function openNewChat() {
  $('new-chat-input').value = '';
  $('new-chat-dialog').hidden = false;
  renderNewChatList();
  await loadPeople();
  renderNewChatList();
}

export function closeNewChat() {
  $('new-chat-dialog').hidden = true;
}

function personRow(c) {
  const row = el('div', 'nc-row');
  row.appendChild(createAvatar(c.jid, c.name || c.number, 'sm'));
  const col = el('div', 'nc-text');
  col.appendChild(el('div', 'nc-name', c.name || c.number || c.jid.split('@')[0]));
  if (c.number) col.appendChild(el('div', 'nc-sub', '+' + c.number));
  row.appendChild(col);
  row.addEventListener('click', () => {
    closeNewChat();
    callbacks.onOpenChat(c.jid, c.name || c.number, false);
  });
  return row;
}

function renderNewChatList() {
  const body = $('nc-body');
  const idxBox = $('nc-index');
  if (!body) return;
  body.textContent = '';
  idxBox.textContent = '';

  const q = ($('new-chat-input').value || '').trim();
  const ql = q.toLowerCase();
  const digitsOnly = q.replace(/\D/g, '');

  // Direct phone number launch
  if (digitsOnly.length >= 7 && digitsOnly.length <= 15) {
    const jid = `${digitsOnly}@s.whatsapp.net`;
    body.appendChild(el('div', 'nc-label', 'Start chat with number'));
    body.appendChild(personRow({ jid, name: '+' + digitsOnly, number: digitsOnly }));
  }

  // Merge frequent + saved + active DMs
  const byJid = new Map();
  for (const c of state.chats) {
    if (!c.isGroup && !c.jid.endsWith('@newsletter')) {
      byJid.set(c.jid, { jid: c.jid, name: c.name || c.number, number: c.number || c.jid.split('@')[0] });
    }
  }
  for (const c of state.people?.saved || []) {
    if (!byJid.has(c.jid)) byJid.set(c.jid, c);
  }

  const matches = (c) => !ql || (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(digitsOnly || ql);

  const frequent = (state.people?.frequent || []).filter(matches).slice(0, 6);
  if (frequent.length && !ql) {
    body.appendChild(el('div', 'nc-label', 'Frequently contacted'));
    for (const c of frequent) body.appendChild(personRow(c));
  }

  const allContacts = [...byJid.values()]
    .filter(matches)
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  const groups = new Map();
  for (const c of allContacts) {
    const ch = (c.name || '#').trim().charAt(0).toUpperCase();
    const letter = /[A-Z]/.test(ch) ? ch : '#';
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(c);
  }

  for (const [letter, list] of groups) {
    const lbl = el('div', 'nc-label', letter);
    lbl.dataset.letter = letter;
    body.appendChild(lbl);
    for (const c of list) body.appendChild(personRow(c));
  }

  if (!allContacts.length && digitsOnly.length < 7) {
    body.appendChild(el('div', 'list-empty', 'Type a name or international phone number (e.g. 2348012345678).'));
  }

  // A-Z jump strip
  if (!ql && groups.size > 3) {
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#') {
      const btn = el('button', '', ch);
      btn.type = 'button';
      btn.disabled = !groups.has(ch);
      btn.addEventListener('click', () => {
        const target = body.querySelector(`[data-letter="${ch}"]`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      idxBox.appendChild(btn);
    }
  }
}

/* ── Forward Modal ──────────────────────────────────────────────────────── */
export function openForwardModal(m) {
  state.forwardMsg = m;
  $('fwd-search').value = '';
  renderForwardList('');
  $('fwd-modal').hidden = false;
  $('fwd-search').focus();
}

function bindForwardModal() {
  const close = () => { $('fwd-modal').hidden = true; state.forwardMsg = null; };
  $('fwd-cancel')?.addEventListener('click', close);
  $('fwd-modal')?.addEventListener('click', (ev) => { if (ev.target === $('fwd-modal')) close(); });
  $('fwd-search')?.addEventListener('input', (ev) => renderForwardList(ev.target.value));
}

function renderForwardList(q) {
  const box = $('fwd-list');
  box.textContent = '';
  const ql = String(q || '').trim().toLowerCase();
  const list = state.chats.filter((c) => !ql || (c.name || '').toLowerCase().includes(ql) || (c.number || '').includes(ql));
  if (!list.length) { box.appendChild(el('div', 'list-empty', 'No chats found')); return; }
  for (const c of list) {
    const btn = el('button', 'pick-row');
    btn.type = 'button';
    btn.appendChild(createAvatar(c.jid, c.name || c.number, 'xs'));
    btn.appendChild(el('span', 'nc-name', c.name || c.number));
    btn.addEventListener('click', async () => {
      const msg = state.forwardMsg;
      $('fwd-modal').hidden = true;
      state.forwardMsg = null;
      if (!msg) return;
      try {
        await postJson('/api/forward', { fromJid: state.currentJid, msgId: msg.id, toJid: c.jid });
        toast(`Forwarded to ${c.name || c.number}`);
      } catch (err) {
        toast(err.message || 'Forward failed');
      }
    });
    box.appendChild(btn);
  }
}

/* ── Message Info Modal ─────────────────────────────────────────────────── */
export function openInfoModal(m) {
  const body = $('info-body');
  body.textContent = '';
  const statusLabels = { 0: 'Failed', 1: 'Pending', 2: 'Sent', 3: 'Delivered', 4: 'Read', 5: 'Played' };
  const rows = [
    ['Sender', m.fromMe ? 'You' : (m.pushName || m.sender || 'Contact')],
    ['Time', m.ts ? new Date(m.ts).toLocaleString() : 'Unknown'],
    ['Type', m.media ? (MEDIA_LABELS[m.media.kind] || m.media.kind) : (m.poll ? 'Poll' : 'Text')],
  ];
  if (m.fromMe && m.status != null) rows.push(['Status', statusLabels[m.status] || String(m.status)]);
  if (m.edited) rows.push(['Edited', 'Yes']);
  if (m.id) rows.push(['Message ID', m.id]);

  for (const [k, v] of rows) {
    const r = el('div', 'info-row');
    r.append(el('span', 'info-k', k), el('span', 'info-v', v));
    body.appendChild(r);
  }
  $('info-modal').hidden = false;
}

function bindInfoModal() {
  const close = () => { $('info-modal').hidden = true; };
  $('info-close')?.addEventListener('click', close);
  $('info-modal')?.addEventListener('click', (ev) => { if (ev.target === $('info-modal')) close(); });
}

/* ── Status Story Viewer ────────────────────────────────────────────────── */
let svItems = [];
let svIdx = 0;
let svTimer = null;
let svSender = null;
let svDidView = false;

function svAvatarFallbackDataUri(name) {
  const letters = String(name || '?').trim().replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || '?';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="32" fill="#2a3942"/><text x="32" y="39" text-anchor="middle" fill="#e9edef" font-family="system-ui,sans-serif" font-size="24" font-weight="600">${letters}</text></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function bindStatusViewer() {
  $('sv-close')?.addEventListener('click', closeStatusViewer);
  document.querySelector('.sv-prev')?.addEventListener('click', () => stepStatus(-1));
  document.querySelector('.sv-next')?.addEventListener('click', () => stepStatus(1));
  document.addEventListener('keydown', (ev) => {
    const viewer = $('status-viewer');
    if (!viewer || viewer.hidden) return;
    if (ev.key === 'Escape') { ev.preventDefault(); closeStatusViewer(); }
    else if (ev.key === 'ArrowRight' || ev.key === ' ') { ev.preventDefault(); stepStatus(1); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); stepStatus(-1); }
  });
}

export async function openStatusViewer(poster) {
  const rawSender = poster?.sender || poster?.jid || '';
  if (!rawSender) { toast('No active status items'); return; }
  try {
    const r = await api(`/api/updates/status?sender=${encodeURIComponent(rawSender)}`);
    svItems = r.items || [];
    if (!svItems.length) { toast('No active status items'); return; }
    svSender = r.sender || rawSender;
    svDidView = false;
    const startIdx = Number(r.firstUnreadIndex);
    svIdx = (Number.isInteger(startIdx) && startIdx >= 0 && startIdx < svItems.length) ? startIdx : 0;
    const displayName = poster?.name || r.name || svSender.split('@')[0];
    $('sv-name').textContent = displayName;
    const avImg = $('sv-avatar');
    if (avImg) {
      const fallback = svAvatarFallbackDataUri(displayName);
      avImg.onerror = () => { avImg.onerror = null; avImg.src = fallback; };
      avImg.src = `/api/avatar?jid=${encodeURIComponent(svSender)}`;
    }
    $('status-viewer').hidden = false;
    if (isTouchDevice() && history.state?.status !== svSender) {
      try { history.pushState({ status: svSender }, ''); } catch (_) {}
    }
    showStatusSlide();
  } catch (err) {
    toast(err.message || 'Could not load status');
  }
}

function showStatusSlide() {
  clearTimeout(svTimer);
  const item = svItems[svIdx];
  if (!item) { closeStatusViewer(); return; }

  const prog = $('sv-progress');
  prog.textContent = '';
  const defaultMs = item.media?.kind === 'video' ? 15000 : (item.media?.kind === 'audio' ? 30000 : 6000);
  let activeSeg = null;
  svItems.forEach((_, i) => {
    const seg = el('div', 'sv-seg' + (i < svIdx ? ' done' : i === svIdx ? ' active' : ''));
    seg.style.setProperty('--sv-ms', defaultMs + 'ms');
    seg.appendChild(document.createElement('i'));
    if (i === svIdx) activeSeg = seg;
    prog.appendChild(seg);
  });

  const scheduleAdvance = (ms) => {
    clearTimeout(svTimer);
    if (activeSeg) {
      activeSeg.classList.remove('active');
      void activeSeg.offsetWidth;
      activeSeg.style.setProperty('--sv-ms', ms + 'ms');
      activeSeg.classList.add('active');
    }
    svTimer = setTimeout(() => stepStatus(1), ms);
  };

  $('sv-time').textContent = item.ts ? fmtLastSeen(item.ts) : '';
  const stage = $('sv-content');
  stage.textContent = '';
  const cap = $('sv-caption');
  cap.textContent = '';

  const showUnavailable = () => {
    stage.textContent = '';
    const box = el('div', 'sv-text', item.text || 'Media unavailable');
    if (item.bgColor) box.style.background = item.bgColor;
    stage.appendChild(box);
  };

  if (item.media) {
    const src = `/api/media?jid=status%40broadcast&id=${encodeURIComponent(item.id)}`;
    if (item.media.kind === 'video') {
      const v = document.createElement('video');
      v.src = src;
      v.autoplay = true;
      v.playsInline = true;
      v.controls = false;
      v.onloadedmetadata = () => {
        if (Number.isFinite(v.duration) && v.duration > 0) {
          const durMs = Math.min(Math.max(Math.ceil(v.duration * 1000) + 400, 3000), 65000);
          scheduleAdvance(durMs);
        }
      };
      v.onended = () => stepStatus(1);
      v.onerror = showUnavailable;
      stage.appendChild(v);
      const p = v.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          v.muted = true;
          v.controls = true;
          v.play().catch(() => {});
        });
      }
    } else if (item.media.kind === 'audio') {
      const card = el('div', 'sv-audio-card');
      if (item.bgColor) card.style.background = item.bgColor;
      const badge = el('div', 'sv-audio-label', 'Voice status');
      const a = document.createElement('audio');
      a.src = src;
      a.controls = true;
      a.autoplay = true;
      a.onloadedmetadata = () => {
        if (Number.isFinite(a.duration) && a.duration > 0) {
          const durMs = Math.min(Math.max(Math.ceil(a.duration * 1000) + 500, 4000), 65000);
          scheduleAdvance(durMs);
        }
      };
      a.onended = () => stepStatus(1);
      a.onerror = showUnavailable;
      card.append(badge, a);
      stage.appendChild(card);
    } else {
      const img = document.createElement('img');
      img.src = src;
      img.alt = 'Status';
      img.onerror = showUnavailable;
      stage.appendChild(img);
    }
    cap.textContent = item.text || '';
  } else {
    const box = el('div', 'sv-text', item.text || '');
    if (item.bgColor) box.style.background = item.bgColor;
    if (item.textColor) box.style.color = item.textColor;
    stage.appendChild(box);
  }

  if (svSender) {
    svDidView = true;
    postJson('/api/updates/viewed', { sender: svSender, id: item.id, ts: item.ts }).catch(() => {});
  }
  svTimer = setTimeout(() => stepStatus(1), defaultMs);
}

function stepStatus(delta) {
  svIdx += delta;
  if (svIdx < 0) svIdx = 0;
  if (svIdx >= svItems.length) closeStatusViewer();
  else showStatusSlide();
}

export function closeStatusViewer() {
  clearTimeout(svTimer);
  const viewer = $('status-viewer');
  const wasOpen = viewer && !viewer.hidden;
  if (viewer) viewer.hidden = true;
  const stage = $('sv-content');
  if (stage) stage.textContent = '';
  if (wasOpen && svDidView) {
    svDidView = false;
    callbacks.onStatusViewed?.();
  }
}

/* ── Status Camera / Gallery / Photo Editor / Share ─────────────────────── */
let capStream = null;
let capFacing = 'environment';
let capMode = 'photo';
let capRecorder = null;
let capChunks = [];
let capBlob = null;
let capKind = 'image';
let shareTargets = new Set();

function bindStatusCamera() {
  $('status-camera')?.addEventListener('click', openCamDialog);
  $('cam-close')?.addEventListener('click', closeCamDialog);
  $('cam-dialog')?.addEventListener('click', (ev) => { if (ev.target === $('cam-dialog')) closeCamDialog(); });
  $('cam-search')?.addEventListener('input', renderCamList);
  $('share-send')?.addEventListener('click', sendSharedMedia);

  $('cap-close')?.addEventListener('click', closeCapture);
  $('cap-gallery')?.addEventListener('click', () => $('cap-file-gallery').click());
  $('cap-flip')?.addEventListener('click', () => { capFacing = capFacing === 'environment' ? 'user' : 'environment'; startCapStream(); });
  $('mode-photo')?.addEventListener('click', () => setCapMode('photo'));
  $('mode-video')?.addEventListener('click', () => setCapMode('video'));
  $('cap-shutter')?.addEventListener('click', () => { if (capMode === 'photo') takePhoto(); else toggleRecord(); });

  $('cap-retake')?.addEventListener('click', () => { $('cap-preview').hidden = true; capBlob = null; });
  $('cap-send')?.addEventListener('click', () => {
    $('cap-preview').hidden = true;
    openCamDialog();
  });

  const handleFile = (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;
    closeCapture();
    showPreview(file, file.type.startsWith('video/') ? 'video' : 'image');
  };
  $('cap-file-camera')?.addEventListener('change', handleFile);
  $('cap-file-gallery')?.addEventListener('change', handleFile);

  // Photo editor shortcuts
  document.querySelectorAll('[data-edit-tool]').forEach((btn) => {
    btn.addEventListener('click', () => openPhotoEditor(btn.dataset.editTool));
  });
  $('edit-cancel')?.addEventListener('click', () => { $('cap-edit').hidden = true; });
  $('edit-undo')?.addEventListener('click', edUndo);
  $('cap-done')?.addEventListener('click', commitPhotoEdit);
  document.querySelectorAll('.edit-tabs [data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setEditTool(btn.dataset.tool));
  });
}

async function openCamDialog() {
  $('cam-search').value = '';
  if (!capBlob) shareTargets = new Set(['status']);
  $('cam-dialog').hidden = false;
  renderCamList();
  await loadPeople();
  renderCamList();
}

function closeCamDialog() {
  $('cam-dialog').hidden = true;
}

function renderCamList() {
  const body = $('cam-body');
  if (!body) return;
  body.textContent = '';

  if (!capBlob) {
    body.appendChild(el('div', 'nc-label', 'Capture or pick media'));
    const addAction = (title, sub, fn) => {
      const row = el('div', 'nc-row');
      const col = el('div', 'nc-text');
      col.append(el('div', 'nc-name', title), el('div', 'nc-sub', sub));
      row.appendChild(col);
      row.addEventListener('click', fn);
      body.appendChild(row);
    };
    addAction('📷 Open camera', 'Take a photo or record video', () => { closeCamDialog(); openCapture(); });
    addAction('🖼️ Choose from gallery', 'Pick a photo or video from device', () => { closeCamDialog(); $('cap-file-gallery').click(); });
    addAction('👁️ View my posted statuses', 'See statuses you posted in the last 24h', openOwnStatuses);
    $('share-bar').hidden = true;
    return;
  }

  const q = ($('cam-search').value || '').trim().toLowerCase();
  const toggleRow = (key, title, sub, jid) => {
    const row = el('div', 'nc-row');
    if (jid) row.appendChild(createAvatar(jid, title, 'xs'));
    const col = el('div', 'nc-text');
    col.append(el('div', 'nc-name', title), el('div', 'nc-sub', sub));
    const radio = el('span', 'nc-radio' + (shareTargets.has(key) ? ' on' : ''));
    row.append(col, radio);
    row.addEventListener('click', () => {
      if (shareTargets.has(key)) shareTargets.delete(key);
      else shareTargets.add(key);
      radio.classList.toggle('on', shareTargets.has(key));
      updateShareBar();
    });
    body.appendChild(row);
  };

  body.appendChild(el('div', 'nc-label', 'Share to'));
  if (!q || 'my status'.includes(q)) toggleRow('status', 'My status', 'Visible to your WhatsApp contacts', null);

  const chats = state.chats.filter((c) => !c.jid.endsWith('@newsletter') && (!q || (c.name || '').toLowerCase().includes(q)));
  if (chats.length) {
    body.appendChild(el('div', 'nc-label', 'Recent chats'));
    for (const c of chats.slice(0, 30)) toggleRow(c.jid, c.name || c.number, c.isGroup ? 'Group' : '+' + c.number, c.jid);
  }
  updateShareBar();
}

function updateShareBar() {
  const bar = $('share-bar');
  const count = shareTargets.size;
  bar.hidden = count === 0 || !capBlob;
  $('share-count').textContent = `${count} destination${count === 1 ? '' : 's'} selected`;
}

async function openOwnStatuses() {
  try {
    const r = await api('/api/status/mine');
    const items = r.items || [];
    if (!items.length) { toast('You have not posted any status in the last 24h'); return; }
    closeCamDialog();
    svItems = items;
    svSender = null;
    svIdx = 0;
    $('sv-name').textContent = 'My Status';
    $('sv-avatar').src = '';
    $('status-viewer').hidden = false;
    showStatusSlide();
  } catch (err) {
    toast(err.message || 'Could not load your statuses');
  }
}

function readAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1]);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

async function sendSharedMedia() {
  if (!capBlob || !shareTargets.size) return;
  const targets = [...shareTargets];
  const caption = ($('cap-caption').value || '').trim();
  const mime = capBlob.type || (capKind === 'video' ? 'video/mp4' : 'image/jpeg');
  $('share-send').disabled = true;
  toast('Sending…');
  try {
    const data = await readAsBase64(capBlob);
    for (const t of targets) {
      if (t === 'status') {
        await postJson('/api/status', { media: { mime, data }, text: caption });
      } else {
        await postJson('/api/send', { jid: t, text: caption, media: { mime, data, fileName: capKind === 'video' ? 'video.mp4' : 'photo.jpg' } });
      }
    }
    capBlob = null;
    shareTargets.clear();
    $('cap-caption').value = '';
    closeCamDialog();
    toast('Sent successfully');
    callbacks.onStatusPosted();
  } catch (err) {
    toast(err.message || 'Failed to send');
  } finally {
    $('share-send').disabled = false;
  }
}

async function openCapture() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $('cap-file-camera').click();
    return;
  }
  $('cap-capture').hidden = false;
  setCapMode('photo');
  await startCapStream();
}

function closeCapture() {
  stopCapStream();
  $('cap-capture').hidden = true;
}

function setCapMode(mode) {
  capMode = mode;
  $('mode-photo').classList.toggle('on', mode === 'photo');
  $('mode-video').classList.toggle('on', mode === 'video');
}

async function startCapStream() {
  stopCapStream();
  try {
    capStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: capFacing } },
      audio: capMode === 'video',
    });
    $('cap-video').srcObject = capStream;
  } catch (_) {
    closeCapture();
    $('cap-file-camera').click();
  }
}

function stopCapStream() {
  if (capStream) { capStream.getTracks().forEach((t) => t.stop()); capStream = null; }
  const v = $('cap-video');
  if (v) v.srcObject = null;
}

function takePhoto() {
  const v = $('cap-video');
  if (!v.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  c.toBlob((blob) => {
    if (!blob) return;
    closeCapture();
    showPreview(blob, 'image');
  }, 'image/jpeg', 0.9);
}

function toggleRecord() {
  const shutter = $('cap-shutter');
  if (capRecorder && capRecorder.state === 'recording') {
    capRecorder.stop();
    shutter.classList.remove('rec');
    return;
  }
  if (!capStream) return;
  capChunks = [];
  capRecorder = new MediaRecorder(capStream);
  capRecorder.ondataavailable = (ev) => { if (ev.data?.size) capChunks.push(ev.data); };
  capRecorder.onstop = () => {
    const blob = new Blob(capChunks, { type: capRecorder.mimeType || 'video/webm' });
    closeCapture();
    showPreview(blob, 'video');
  };
  capRecorder.start(250);
  shutter.classList.add('rec');
}

function showPreview(blob, kind) {
  capBlob = blob;
  capKind = kind;
  shareTargets = new Set(['status']);
  const box = $('cap-media');
  box.textContent = '';
  const url = URL.createObjectURL(blob);
  if (kind === 'video') {
    const v = document.createElement('video');
    v.src = url; v.controls = true; v.playsInline = true;
    box.appendChild(v);
  } else {
    const img = document.createElement('img');
    img.src = url; img.alt = 'Preview';
    box.appendChild(img);
  }
  document.querySelectorAll('[data-edit-tool]').forEach((b) => { b.hidden = kind !== 'image'; });
  $('cap-preview').hidden = false;
}

/* ── Lightweight Canvas Photo Editor ────────────────────────────────────── */
let edImg = null, edStrokes = [], edItems = [], edHistory = [], edTool = 'draw', edColor = '#00a884', edDrawing = null;

function openPhotoEditor(tool) {
  if (!capBlob || capKind !== 'image') return;
  const img = new Image();
  img.onload = () => {
    edImg = img; edStrokes = []; edItems = []; edHistory = [];
    $('cap-edit').hidden = false;
    fitEditCanvas();
    setEditTool(tool || 'draw');
  };
  img.src = URL.createObjectURL(capBlob);
}

function fitEditCanvas() {
  const c = $('edit-canvas');
  const stage = $('edit-stage');
  const sw = stage.clientWidth - 16;
  const sh = stage.clientHeight - 16;
  const r = Math.min(sw / edImg.width, sh / edImg.height, 1);
  c.width = Math.round(edImg.width * r);
  c.height = Math.round(edImg.height * r);
  redrawEditCanvas();
  bindCanvasPointer(c);
}

function redrawEditCanvas() {
  const c = $('edit-canvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.drawImage(edImg, 0, 0, c.width, c.height);
  for (const s of edStrokes) {
    ctx.strokeStyle = s.color; ctx.lineWidth = 4; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    s.pts.forEach((p, i) => i ? ctx.lineTo(p.x * c.width, p.y * c.height) : ctx.moveTo(p.x * c.width, p.y * c.height));
    ctx.stroke();
  }
  for (const it of edItems) {
    ctx.font = `${it.size}px -apple-system, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = it.color || '#fff';
    ctx.fillText(it.text, it.x * c.width, it.y * c.height);
  }
}

let pointerBound = false;
function bindCanvasPointer(c) {
  if (pointerBound) return;
  pointerBound = true;
  const pt = (ev) => {
    const r = c.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height };
  };
  c.addEventListener('pointerdown', (ev) => {
    if (edTool !== 'draw') return;
    c.setPointerCapture(ev.pointerId);
    edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
    edDrawing = { color: edColor, pts: [pt(ev)] };
    edStrokes.push(edDrawing);
    redrawEditCanvas();
  });
  c.addEventListener('pointermove', (ev) => {
    if (!edDrawing) return;
    edDrawing.pts.push(pt(ev));
    redrawEditCanvas();
  });
  c.addEventListener('pointerup', () => { edDrawing = null; });
}

function edUndo() {
  if (!edHistory.length) return;
  const prev = JSON.parse(edHistory.pop());
  edStrokes = prev.s; edItems = prev.i;
  redrawEditCanvas();
}

function setEditTool(tool) {
  edTool = tool;
  document.querySelectorAll('.edit-tabs [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  const panel = $('edit-panel');
  panel.textContent = '';
  if (tool === 'draw') {
    for (const col of ['#ffffff', '#00a884', '#ef4444', '#facc15', '#3b82f6', '#000000']) {
      const sw = el('button', 'sw' + (col === edColor ? ' on' : ''));
      sw.type = 'button'; sw.style.background = col;
      sw.addEventListener('click', () => { edColor = col; setEditTool('draw'); });
      panel.appendChild(sw);
    }
  } else if (tool === 'text') {
    const inp = el('input'); inp.placeholder = 'Type overlay text…';
    const add = el('button', 'chip', 'Add'); add.type = 'button';
    add.addEventListener('click', () => {
      const txt = inp.value.trim(); if (!txt) return;
      edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
      edItems.push({ text: txt, x: 0.5, y: 0.5, size: 28, color: edColor });
      inp.value = '';
      redrawEditCanvas();
    });
    panel.append(inp, add);
  } else if (tool === 'emoji') {
    for (const emo of ['😂', '❤️', '🔥', '😎', '🎉', '💯', '🙏', '✨']) {
      const b = el('button', 'emo', emo); b.type = 'button';
      b.addEventListener('click', () => {
        edHistory.push(JSON.stringify({ s: edStrokes, i: edItems }));
        edItems.push({ text: emo, x: 0.5, y: 0.5, size: 42 });
        redrawEditCanvas();
      });
      panel.appendChild(b);
    }
  } else if (tool === 'crop') {
    panel.appendChild(el('span', 'hint', 'Image fits automatically — draw, add text, or tap ✓'));
  }
}

function commitPhotoEdit() {
  const c = $('edit-canvas');
  c.toBlob((blob) => {
    $('cap-edit').hidden = true;
    if (blob) showPreview(blob, 'image');
  }, 'image/jpeg', 0.92);
}
