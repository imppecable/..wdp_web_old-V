// Centralized application state & lightweight local preferences

export const MY_EDIT_MS = 15 * 60 * 1000;
export const MY_DELETE_MS = 48 * 3600 * 1000;

export const MEDIA_LABELS = {
  image: 'Photo',
  video: 'Video',
  audio: 'Voice message',
  document: 'Document',
  sticker: 'Sticker',
};

export function loadLocalSet(key) {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) || '[]'));
  } catch (_) {
    return new Set();
  }
}

export function saveLocalSet(key, set) {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch (_) {}
}

export const state = {
  tab: 'chats',
  chatFilter: 'all', // 'all' | 'unread' | 'favorites' | 'groups'
  showArchived: false,
  searchQuery: '',
  swiping: false,
  chatsDirty: false,

  connected: false,
  botState: 'connecting',
  myNumber: null,
  sseConnected: false,
  syncing: false,
  syncInfo: null,
  syncHintDismissed: false,
  fetchingRemoteHistory: false,

  chats: [],
  updates: null,
  calls: [],
  people: null,

  currentJid: null,
  currentName: '',
  currentIsGroup: false,
  currentBlocked: false,
  currentIsBusiness: false,
  currentSuspended: false,
  readOnly: false,
  groupCanSend: null,
  groupAnnounce: false,
  groupAmAdmin: false,
  groupParticipantsPreview: '',
  pinnedMessage: null,
  pendingRequestsCount: 0,
  dismissedJoinBanners: new Set(),

  selectMode: false,
  selectedMsgIds: new Set(),
  infoOpen: false,
  infoData: null,

  memory: [],
  history: [],
  pending: [],
  hasMore: false,
  loadingJid: null,
  historyGen: 0,
  olderPromise: null,
  historyFailures: 0,
  historyRetryAt: 0,

  presence: null,
  lastSeen: null,

  replyTo: null,
  editing: null,
  forwardMsg: null,
  mentions: new Map(),
  members: new Map(),

  rec: null,
  recChunks: [],
  recStart: 0,
  recTimer: null,

  starred: loadLocalSet('june_starred'),
  pinned: loadLocalSet('june_pinned'),
};

export function getTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

export function setTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('june_web_theme', next); } catch (_) {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = next === 'light' ? '#f0f2f5' : '#111b21';
}

export function isTouchDevice() {
  return window.matchMedia('(max-width: 768px)').matches || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
}
