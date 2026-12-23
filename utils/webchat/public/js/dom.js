// DOM utilities, deterministic avatars (zero flicker), formatters, toasts

import { iconHtml } from './icons.js';

export const $ = (id) => document.getElementById(id);

export function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== '' && text != null) node.textContent = String(text);
  return node;
}

export function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function fmtChatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return fmtTime(ts);
  if (ts >= startToday - 86400000) return 'Yesterday';
  if (now.getTime() - ts < 6 * 86400000) {
    return d.toLocaleDateString([], { weekday: 'short' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function fmtLastSeen(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return `today at ${fmtTime(ts)}`;
  if (ts >= startToday - 86400000) return `yesterday at ${fmtTime(ts)}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${fmtTime(ts)}`;
}

export function dayLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startToday) return 'Today';
  if (ts >= startToday - 86400000) return 'Yesterday';
  return d.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtBytes(bytes) {
  if (!bytes) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

// Deterministic muted avatar palette (like WhatsApp contact colors)
const AVATAR_COLORS = [
  '#00a884', '#1d9bf0', '#8b5cf6', '#e05a7a',
  '#d97706', '#0d9488', '#4f46e5', '#db2777',
  '#059669', '#2563eb', '#9333ea', '#ca8a04',
];

const SENDER_COLORS = [
  '#35cd96', '#53bdeb', '#e542a3', '#fea94d',
  '#9c88ff', '#fd79a8', '#00cec9', '#fab1a0',
];

function hashString(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function avatarColor(key) {
  return AVATAR_COLORS[hashString(key) % AVATAR_COLORS.length];
}

export function senderColor(key) {
  return SENDER_COLORS[hashString(key) % SENDER_COLORS.length];
}

export function avatarInitial(name) {
  const clean = String(name || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  if (!clean || /^\d+$/.test(clean)) return '';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 1).toUpperCase();
}

// Track known-missing avatars so we never repeatedly hit 404 or flash placeholders
const failedAvatars = new Set();
const loadedAvatars = new Set();

export function createAvatar(jid, name, sizeClass = '') {
  const box = el('div', `avatar${sizeClass ? ' ' + sizeClass : ''}`);
  updateAvatar(box, jid, name);
  return box;
}

export function updateAvatar(box, jid, name) {
  const key = String(jid || '');
  const isGroup = key.endsWith('@g.us');
  const label = isGroup ? '' : avatarInitial(name);

  if (box.dataset.jid === key && box.dataset.label === label && box.dataset.isGroup === (isGroup ? '1' : '0')) {
    return; // Already rendered identically — zero DOM churn!
  }
  box.dataset.jid = key;
  box.dataset.label = label;
  box.dataset.isGroup = isGroup ? '1' : '0';
  box.style.background = avatarColor(key || name);
  box.textContent = '';

  if (label) {
    box.appendChild(document.createTextNode(label));
  } else {
    const ic = el('span');
    ic.innerHTML = iconHtml(isGroup ? 'group' : 'chats');
    ic.style.opacity = '0.9';
    box.appendChild(ic);
  }

  if (!key || failedAvatars.has(key)) return;

  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  if (loadedAvatars.has(key)) img.classList.add('loaded');
  img.onload = () => {
    loadedAvatars.add(key);
    img.classList.add('loaded');
  };
  img.onerror = () => {
    failedAvatars.add(key);
    img.remove();
  };
  img.src = `/api/avatar?jid=${encodeURIComponent(key)}`;
  box.appendChild(img);
}

let toastTimer = null;
export function toast(message, durationMs = 2400) {
  const node = $('toast');
  if (!node) return;
  node.textContent = String(message || '');
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, durationMs);
}

export function isInteractiveTarget(target) {
  return !!(target && target.closest && target.closest('button, a, input, textarea, video, audio, .wave, .quote-card, .rx-pill'));
}
