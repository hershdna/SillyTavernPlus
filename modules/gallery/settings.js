const EXT_ID = 'SillyTavernPlus';
const GALLERY_KEY = 'gallery';

export const FAVORITES_CHANGED_EVENT = 'stplus-gallery:favorites-changed';
export const RESUME_SESSION_CHANGED_EVENT = 'stplus-gallery:resume-session-changed';
const RESUME_STORAGE_KEY = 'SillyTavernPlus.gallery.resumeSessions.v1';
let resumeSessionMemory = {};
// Playback replaces the list when order changes. A weak key doesn't retain
// lists after their viewers close, and the token distinguishes sibling viewers.
const orderTokens = new WeakMap();
const orderKey = key => RESUME_STORAGE_KEY + '.order.' + key;
let pendingResumeRequest = null;

const DEFAULTS = {
  diag: Date.now(),
  openHeight: 800,
  hoverZoom: false,
  hoverZoomScale: 1.08,
  zoomLock: false,
  viewerRect: null,
  masonryDense: false,
  showCaptions: true,
  webpOnly: false,
  slideshowSpeedSec: 3,
  slideshowTransition: 'fade',
  videoMuted: false,
  videoControlsVisible: true,
  videoLoopTimeSec: 10,
  autoHideControls: false,
  presentationMode: 'all',
  favoritesByGallery: {},
  externalSources: {},
  groupGalleryFolders: {},
  fileTypeFilters: {},
  customOrders: {},
};

function ctx() {
  try {
    return window.SillyTavern?.getContext?.();
  } catch {
    return null;
  }
}

function _settingsBag() {
  const c = ctx();
  if (c?.extensionSettings) {
    const extensionSettings = c.extensionSettings[EXT_ID] ??= {};
    if (!extensionSettings[GALLERY_KEY] || typeof extensionSettings[GALLERY_KEY] !== 'object') {
      extensionSettings[GALLERY_KEY] = { ...DEFAULTS };
    }
    return extensionSettings[GALLERY_KEY];
  }
  const raw = localStorage.getItem('STPLUS_GALLERY_SETTINGS');
  if (!raw) {
    const init = { ...DEFAULTS };
    localStorage.setItem('STPLUS_GALLERY_SETTINGS', JSON.stringify(init));
    return init;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const init = { ...DEFAULTS };
    localStorage.setItem('STPLUS_GALLERY_SETTINGS', JSON.stringify(init));
    return init;
  }
}

export function stplusGallerySettings() {
  return _settingsBag();
}

export function stplusGallerySaveSettings(partial = {}) {
  const c = ctx();
  if (c?.extensionSettings) {
    c.extensionSettings[EXT_ID][GALLERY_KEY] = { ..._settingsBag(), ...partial };
    c.saveSettingsDebounced?.();
  } else {
    const merged = { ..._settingsBag(), ...partial };
    localStorage.setItem('STPLUS_GALLERY_SETTINGS', JSON.stringify(merged));
  }
}

export function isGalleryEnabled() {
  return ctx()?.extensionSettings?.[EXT_ID]?.galleryEnabled !== false;
}

export function stplusGalleryGetGroupGalleryFolder(groupId = '') {
  const key = String(groupId || '').trim();
  if (!key) return '';
  const stored = stplusGallerySettings().groupGalleryFolders;
  const folder = stored && typeof stored === 'object' ? stored[key] : '';
  return typeof folder === 'string' ? folder.trim() : '';
}

export function stplusGallerySetGroupGalleryFolder(groupId, folder = '') {
  const key = String(groupId || '').trim();
  if (!key) return;

  const stored = stplusGallerySettings().groupGalleryFolders;
  const groupGalleryFolders = stored && typeof stored === 'object' ? { ...stored } : {};
  const value = String(folder || '').trim();
  if (value) groupGalleryFolders[key] = value;
  else delete groupGalleryFolders[key];

  stplusGallerySaveSettings({ groupGalleryFolders });
}

export function stplusGalleryClearGroupGalleryFolder(groupId) {
  stplusGallerySetGroupGalleryFolder(groupId, '');
}

export function stplusGalleryFavoriteGalleryKey(folder = '') {
  return String(folder || '') || '__default__';
}

export function stplusGalleryFavoriteIdentity(source) {
  try {
    const url = new URL(String(source), location.href);
    return `${url.pathname}${url.search}`;
  } catch {
    return String(source || '');
  }
}

export function stplusGalleryGetFavoriteSet(folder = '') {
  const favorites = stplusGallerySettings().favoritesByGallery;
  const entries = favorites && typeof favorites === 'object'
    ? favorites[stplusGalleryFavoriteGalleryKey(folder)]
    : null;
  return new Set(Array.isArray(entries) ? entries.map(String) : []);
}

export function stplusGalleryToggleFavorite(folder, source) {
  const identity = stplusGalleryFavoriteIdentity(source);
  if (!identity) return false;

  const galleryKey = stplusGalleryFavoriteGalleryKey(folder);
  const stored = stplusGallerySettings().favoritesByGallery;
  const favoritesByGallery = stored && typeof stored === 'object' ? { ...stored } : {};
  const favorites = new Set(Array.isArray(favoritesByGallery[galleryKey])
    ? favoritesByGallery[galleryKey].map(String)
    : []);
  const favorite = !favorites.has(identity);
  if (favorite) favorites.add(identity);
  else favorites.delete(identity);
  favoritesByGallery[galleryKey] = [...favorites];
  stplusGallerySaveSettings({ favoritesByGallery });
  document.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT, {
    detail: { galleryKey, identity, favorite },
  }));
  return favorite;
}

function readResumeSessions() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RESUME_STORAGE_KEY) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      resumeSessionMemory = parsed;
    }
  } catch {
    // Use the in-memory copy if storage is unavailable or corrupt.
  }
  return resumeSessionMemory;
}

function writeResumeSessions(sessions) {
  resumeSessionMemory = sessions;
  try {
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(sessions));
  } catch (error) {
    console.warn('[SillyTavernPlus Gallery] Could not persist the complete resume session', error);
  }
}

export function stplusGalleryGetResumeSession(folder = '') {
  const key = stplusGalleryFavoriteGalleryKey(folder);
  const session = readResumeSessions()[key];
  if (!session || typeof session !== 'object') return null;
  if (!session.orderToken) return session;
  // Toolbar and geometry reads need only the small checkpoint.
  let order;
  return {
    ...session,
    get order() {
      if (!order) {
        order = [];
        try {
          const saved = JSON.parse(localStorage.getItem(orderKey(key)));
          if (saved?.token === session.orderToken && Array.isArray(saved.order)) order = saved.order;
        } catch { /* Position and source remain usable without an order. */ }
      }
      return order;
    },
  };
}

export function stplusGallerySaveResumeSession(folder, session) {
  const galleryKey = stplusGalleryFavoriteGalleryKey(folder);
  const sessions = readResumeSessions();
  const { order, ...checkpoint } = session;
  const previous = sessions[galleryKey]?.orderToken;
  if (session.randomized && order?.length) {
    let token = orderTokens.get(order);
    if (!token) {
      token = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      orderTokens.set(order, token);
    }
    try {
      if (previous !== token) localStorage.setItem(orderKey(galleryKey), JSON.stringify({ token, order }));
      checkpoint.orderToken = token;
    } catch {
      // Keep a working checkpoint even when browser storage is nearly full.
      console.warn('[ST+ Gallery] Unable to store shuffle order.');
    }
  } else if (previous) {
    try { localStorage.removeItem(orderKey(galleryKey)); } catch { /* storage unavailable */ }
  }
  writeResumeSessions({ ...sessions, [galleryKey]: checkpoint });
  document.dispatchEvent(new CustomEvent(RESUME_SESSION_CHANGED_EVENT, {
    detail: { galleryKey, session },
  }));
}

export function stplusGalleryClearResumeSession(folder = '') {
  const galleryKey = stplusGalleryFavoriteGalleryKey(folder);
  const sessions = { ...readResumeSessions() };
  delete sessions[galleryKey];
  try { localStorage.removeItem(orderKey(galleryKey)); } catch { /* storage unavailable */ }
  writeResumeSessions(sessions);
  document.dispatchEvent(new CustomEvent(RESUME_SESSION_CHANGED_EVENT, {
    detail: { galleryKey, session: null },
  }));
}

export function stplusGalleryQueueResumeRequest(folder, autoPlay = false) {
  pendingResumeRequest = {
    galleryKey: stplusGalleryFavoriteGalleryKey(folder),
    autoPlay: Boolean(autoPlay),
    expiresAt: Date.now() + 5000,
  };
}

export function stplusGalleryConsumeResumeRequest(folder) {
  const request = pendingResumeRequest;
  pendingResumeRequest = null;
  if (!request || request.expiresAt < Date.now()) return null;
  return request.galleryKey === stplusGalleryFavoriteGalleryKey(folder) ? request : null;
}
