import { wireViewer } from './ui-controls.js';
import { releaseWindows } from './runtime.js';
import { installCustomOrderFetchHook, wireGallery } from './gallery-controls.js';
import { isGalleryEnabled } from './settings.js';
import { getContext } from '/scripts/st-context.js';
import { createLifecycleScope } from '../lifecycle-scope.js';

const PERFORMANCE_NOTICE = 'Open the full gallery in Character Library for better performance';
const TOPBAR_BUTTON_ID = 'stplus-gallery-topbar-button';
let performanceNoticeShown = false;
let galleryFolderOpenInProgress = false;
let observerScope = null;
let queuedWorkFrame = 0;
const queuedGalleryRoots = new Set();
const queuedViewers = new Set();
let topbarSyncQueued = false;
let noticeElementSeen = false;

function isPerformanceNotice(value) {
  return String(value ?? '').includes(PERFORMANCE_NOTICE);
}

function installPerformanceNoticeDeduper(attempt = 0) {
  const toaster = window.toastr;
  if (!toaster || typeof toaster !== 'object') {
    if (attempt < 20) setTimeout(() => installPerformanceNoticeDeduper(attempt + 1), 250);
    return;
  }

  ['info', 'warning', 'success', 'error'].forEach((method) => {
    const original = toaster[method];
    if (typeof original !== 'function' || original._stplusGalleryPerformanceNoticeDeduper) return;
    const wrapped = function (...args) {
      if (isPerformanceNotice(args[0])) {
        if (performanceNoticeShown) return undefined;
        performanceNoticeShown = true;
      }
      return original.apply(this, args);
    };
    wrapped._stplusGalleryPerformanceNoticeDeduper = true;
    toaster[method] = wrapped;
  });
}

function applyGalleryTitle() {
  if (!isGalleryEnabled()) return;
  const t = document.querySelector('#gallery .dragTitle span');
  if (t && t.textContent !== 'Image Gallery') {
    t.textContent = 'Image Gallery';
  }
}

function hasActiveGalleryTarget() {
  const context = getContext();
  const characterId = Number(context?.characterId);
  return Boolean(String(context?.groupId || '').trim()) || Number.isInteger(characterId) && characterId >= 0;
}

function notifyGalleryTargetRequired() {
  const message = 'Select a character or group chat before opening its gallery.';
  if (typeof window.toastr?.info === 'function') window.toastr.info(message);
  else console.info(`[SillyTavernPlus Gallery] ${message}`);
}

function getActiveGalleryFolder() {
  const context = getContext();
  if (!context) return '';
  if (String(context.groupId || '').trim()) return String(context.groupId);
  const characterId = Number(context.characterId);
  const character = Number.isInteger(characterId) && characterId >= 0 ? context.characters?.[characterId] : null;
  if (!character) return '';
  return String(context.extensionSettings?.gallery?.folders?.[character.avatar] || character.name || '');
}

function getRequestHeaders() {
  return getContext()?.getRequestHeaders?.() ?? { 'Content-Type': 'application/json' };
}

async function requestGalleryFolder(action, folder) {
  const response = await fetch(`/api/plugins/stplus-gallery/storage/${action}`, {
    method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ folder }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || 'Could not check the gallery folder.');
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function confirmExternalGalleryFolder() {
  const folder = getActiveGalleryFolder();
  if (!folder) return true;
  try {
    const status = await requestGalleryFolder('folder-status', folder);
    if (!status.external || status.exists) return true;
    return window.confirm(`The external gallery folder "${folder}" does not exist. Create it now?`)
      ? (await requestGalleryFolder('create-folder', folder)).exists
      : false;
  } catch (error) {
    // An unavailable/outdated optional server plugin must never block native Gallery.
    if (error?.status === 404) {
      console.warn('[SillyTavernPlus Gallery] Folder preflight unavailable', error);
      return true;
    }
    const message = error?.message || 'Could not create the external gallery folder.';
    if (typeof window.toastr?.error === 'function') window.toastr.error(message);
    else console.error(`[SillyTavernPlus Gallery] ${message}`);
    return false;
  }
}

async function openGalleryFromTopbar() {
  // Native Gallery calls /api/images/list with an undefined folder while on
  // the welcome page. The server correctly returns an error object, but core
  // Gallery assumes an array and crashes trying to iterate it.
  if (!hasActiveGalleryTarget()) {
    notifyGalleryTargetRequired();
    return;
  }

  if (galleryFolderOpenInProgress) return;
  galleryFolderOpenInProgress = true;
  try {
    if (!await confirmExternalGalleryFolder()) return;

    // The core Gallery extension owns the actual gallery-opening routine. Use
    // its existing action so the toolbar button stays compatible with ST.
    const galleryAction = document.querySelector('#show_gallery_wand_button');
    if (galleryAction instanceof HTMLElement) {
      galleryAction.click();
      return;
    }

    // Older ST builds expose the same action through the character-management
    // dropdown instead of the extensions menu.
    const management = document.querySelector('#char-management-dropdown');
    const galleryOption = management?.querySelector('#show_char_gallery');
    if (!(management instanceof HTMLSelectElement) || !galleryOption) return;
    const previous = management.value;
    management.value = 'show_char_gallery';
    management.dispatchEvent(new Event('change', { bubbles: true }));
    if (previous && previous !== 'show_char_gallery') {
      setTimeout(() => { management.value = previous; }, 0);
    }
  } finally {
    galleryFolderOpenInProgress = false;
  }
}

function installTopbarGalleryButton() {
  if (!isGalleryEnabled()) {
    document.getElementById(TOPBAR_BUTTON_ID)?.remove();
    return;
  }
  // ST's main icon row is #top-settings-holder. Use the same drawer structure
  // as native icons and as Character Library so extensions can coexist in the
  // same flex row without introducing a differently sized/block-level button.
  const host = document.querySelector('#top-settings-holder') || document.querySelector('#top-bar');
  if (!(host instanceof HTMLElement)) return;

  let button = document.getElementById(TOPBAR_BUTTON_ID);
  if (!(button instanceof HTMLElement)) {
    button = document.createElement('div');
    button.id = TOPBAR_BUTTON_ID;
    button.title = 'Open image gallery';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.addEventListener('click', openGalleryFromTopbar);
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      openGalleryFromTopbar();
    });
  }

  button.className = 'drawer stplus-gallery-topbar-gallery-button';
  if (!button.querySelector('.stplus-gallery-topbar-gallery-icon')) {
    button.replaceChildren();
    const toggle = document.createElement('div');
    toggle.className = 'drawer-toggle drawer-header';
    const icon = document.createElement('div');
    icon.className = 'drawer-icon fa-solid fa-image fa-fw closedIcon stplus-gallery-topbar-gallery-icon';
    icon.title = button.title;
    icon.setAttribute('aria-hidden', 'true');
    toggle.appendChild(icon);
    button.appendChild(toggle);
  }

  // Append only when absent. Re-moving the button after every toolbar change
  // can ping-pong with other extensions that also place their icon last.
  if (button.parentElement !== host) {
    host.appendChild(button);
  }
}

function queueFrame(callback) {
  if (typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(callback);
  return window.setTimeout(callback, 0);
}

function collectMatches(node, selector, target) {
  if (!(node instanceof HTMLElement)) return;
  if (node.matches(selector)) target.add(node);
  node.querySelectorAll(selector).forEach(element => target.add(element));
}

function processPerformanceNoticeNode(node) {
  if (!(node instanceof HTMLElement)) return;
  const candidates = [
    ...(node.matches('.toast, .popup, .dialogue_popup') ? [node] : []),
    ...node.querySelectorAll('.toast, .popup, .dialogue_popup'),
  ];
  candidates.forEach((candidate) => {
    if (!isPerformanceNotice(candidate.textContent)) return;
    if (noticeElementSeen) candidate.remove();
    else noticeElementSeen = true;
  });
}

function isTopbarMutation(mutation, node) {
  const selector = '#top-settings-holder, #top-bar';
  const target = mutation.target instanceof Element ? mutation.target : null;
  if (target?.matches(selector) || target?.closest(selector)) return true;
  return node instanceof Element && (node.matches(selector) || Boolean(node.querySelector(selector)));
}

function flushQueuedDomWork() {
  queuedWorkFrame = 0;
  if (!isGalleryEnabled()) {
    queuedGalleryRoots.clear();
    queuedViewers.clear();
    topbarSyncQueued = false;
    return;
  }
  if (topbarSyncQueued) installTopbarGalleryButton();
  topbarSyncQueued = false;

  const galleries = [...queuedGalleryRoots];
  const viewers = [...queuedViewers];
  queuedGalleryRoots.clear();
  queuedViewers.clear();
  if (galleries.length) applyGalleryTitle();
  galleries.filter(root => root.isConnected).forEach(wireGallery);
  viewers.filter(root => root.isConnected).forEach(wireViewer);
}

function scheduleQueuedDomWork() {
  if (queuedWorkFrame) return;
  queuedWorkFrame = queueFrame(flushQueuedDomWork);
}

function handleDomMutations(mutations) {
  if (mutations.some(record => record.removedNodes.length)) releaseWindows();
  if (!isGalleryEnabled()) return;
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (!(node instanceof HTMLElement)) continue;
      processPerformanceNoticeNode(node);
      collectMatches(node, '#gallery', queuedGalleryRoots);
      collectMatches(node, '.draggable.galleryImageDraggable', queuedViewers);
      if (isTopbarMutation(mutation, node)) topbarSyncQueued = true;
    }
  }
  if (topbarSyncQueued || queuedGalleryRoots.size || queuedViewers.size) scheduleQueuedDomWork();
}

function startObserver() {
  if (observerScope || !document.body) return;
  observerScope = createLifecycleScope();
  observerScope.observe(document.body, { childList: true, subtree: true }, handleDomMutations);
}

export function disposeObservers() {
  releaseWindows(true);
  observerScope?.dispose();
  observerScope = null;
  queuedGalleryRoots.clear();
  queuedViewers.clear();
  topbarSyncQueued = false;
}

export function initObservers() {
  installPerformanceNoticeDeduper();
  installCustomOrderFetchHook();
  startObserver();
  refreshObservers({ full: true });
}

// Full queries are intentionally limited to startup/re-enable. Mutation
// handling wires only the newly-created root/viewer, avoiding repeated scans
// of every thumbnail and slideshow window during normal UI rendering.
export function refreshObservers({ full = false } = {}) {
  installTopbarGalleryButton();
  if (!isGalleryEnabled()) return;
  applyGalleryTitle();
  if (!full) return;
  document.querySelectorAll('#gallery').forEach(wireGallery);
  document.querySelectorAll('.draggable.galleryImageDraggable').forEach(wireViewer);
}

